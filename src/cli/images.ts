/**
 * rosetack image optimization pipeline (web target only).
 *
 * Zero-dependency by design: Node ships zlib (deflate/inflate) and crypto, which
 * is enough to resize/re-encode PNG losslessly and to hash every file. WebP and
 * AVIF need a real codec (libwebp/libaom); when the project has one installed
 * (`sharp` is detected, never required) we use it, otherwise the original format
 * is kept and a warning says so once per format.
 *
 * Two entry points:
 *   processPublicImages(srcDir, stagingDir, config, encoders?)  - build:
 *     content-hashed responsive variants for every bitmap under public/.
 *   rewriteImgTags(template, ctx)  - compile: srcset/sizes, width/height,
 *     loading/decoding/fetchpriority, and the <Img> element.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import { createRequire } from "node:module";
import { readImageSize } from "./image-size.js";

// ------------------------------------------------------------------ config

export interface ImagesConfig {
  /** Responsive widths to generate, ascending. Defaults 320/640/960/1280/1920. */
  widths?: number[];
  /** Modern formats to try, in preference order. Falls back to the source format. */
  formats?: ("avif" | "webp")[];
  /** Encoder quality, 0..100. Default 82. */
  quality?: number;
  /** Bytes below which an image is inlined as a data: URI. Default 8192. */
  inlineMax?: number;
  /** false: the whole pipeline is off; the web build keeps originals. */
  enabled?: boolean;
  /** Origin prefix for every generated image URL, e.g. 'https://cdn.example.com'.
   *  When set, src/srcset point at the CDN instead of the site root; the files
   *  still land under dist/ so the CDN can pull them from the deploy. */
  cdn?: string;
}

export const IMAGES_DEFAULTS: Required<ImagesConfig> = {
  widths: [320, 640, 960, 1280, 1920],
  // Modern formats are attempted first; without a real encoder (sharp, or an
  // injected one) the pipeline keeps the source format and explains once.
  formats: ["avif", "webp"],
  quality: 82,
  inlineMax: 8192,
  enabled: true,
  cdn: "",
};

/** Normalize user config; `images: false` and `{ enabled: false }` both disable. */
export function resolveImagesConfig(raw: ImagesConfig | boolean | undefined): Required<ImagesConfig> {
  if (raw === false) return { ...IMAGES_DEFAULTS, enabled: false };
  if (raw === true || raw === undefined) return { ...IMAGES_DEFAULTS };
  if (typeof raw !== "object") return { ...IMAGES_DEFAULTS };
  // (the object branch below normalizes cdn with the rest)
  const widths = Array.isArray(raw.widths)
    ? [...new Set(raw.widths.filter((w) => Number.isFinite(w) && w > 0).map((w) => Math.round(w)))].sort((a, b) => a - b)
    : IMAGES_DEFAULTS.widths;
  const formats = Array.isArray(raw.formats)
    ? raw.formats.filter((f): f is "avif" | "webp" => f === "avif" || f === "webp")
    : IMAGES_DEFAULTS.formats;
  const quality = typeof raw.quality === "number" && Number.isFinite(raw.quality)
    ? Math.max(1, Math.min(100, Math.round(raw.quality)))
    : IMAGES_DEFAULTS.quality;
  const inlineMax = typeof raw.inlineMax === "number" && raw.inlineMax >= 0 ? raw.inlineMax : IMAGES_DEFAULTS.inlineMax;
  const cdn = typeof raw.cdn === 'string' ? raw.cdn.trim() : IMAGES_DEFAULTS.cdn;
  return { widths, formats, quality, inlineMax, enabled: raw.enabled !== false, cdn };
}

// ------------------------------------------------------------------ hashing

function shaHex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 12);
}

const BITMAP_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif"]);

/** `dir/name.png` + 640 + `.webp` + hash -> `dir/name.w640.<hash>.webp` (public-relative). */
function variantFile(url: string, width: number, ext: string, hash: string): string {
  // Strip the SOURCE extension: the target format differs when an encoder runs
  // (hero.png -> hero.w640.<hash>.webp), and basename(url, ".webp") would keep
  // "hero.png", lose the directory and emit "herohero.png.w640...".
  const srcExt = path.extname(url);
  const base = path.basename(url, srcExt);
  const dirUrl = url.slice(0, url.length - (base + srcExt).length);
  return `${dirUrl.replace(/^\//, "")}${base}.w${width}.${hash}${ext}`;
}

/**
 * Resolve a public-relative URL to a file inside `publicDir`, or null when the
 * normalized path escapes it (`/../../secret.png`, an absolute drive path).
 * A symlink under public/ can still point outside it, so when both paths
 * exist their real paths are checked too.
 */
export function resolveInside(publicDir: string, rel: string): string | null {
  const root = path.resolve(publicDir);
  const full = path.resolve(root, rel);
  if (!isInside(root, full)) return null;
  try {
    if (!isInside(fs.realpathSync(root), fs.realpathSync(full))) return null;
  } catch { /* not on disk (yet): the lexical check stands */ }
  return full;
}

function isInside(root: string, full: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return full === root || full.startsWith(prefix);
}

// ------------------------------------------------------------------ bitmap codec

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray; // row-major RGBA
}

/** Optional encoders. `bytes` is the original file, `width` the target width. */
export interface ImageEncoders {
  webp?: (bytes: Buffer, width: number, quality: number) => Buffer | null | Promise<Buffer | null>;
  avif?: (bytes: Buffer, width: number, quality: number) => Buffer | null | Promise<Buffer | null>;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a PNG (types 0/2/3/4/6, depths 1/2/4/8/16, non-interlaced) to RGBA. */
export function decodePng(bytes: Buffer): RgbaImage | null {
  if (bytes.length < 29) return null;
  if (bytes.readUInt32BE(0) !== 0x89504e47 || bytes.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  const w = bytes.readUInt32BE(16), h = bytes.readUInt32BE(20);
  const bitDepth = bytes[24], colorType = bytes[25], interlace = bytes[28];
  if (interlace !== 0) return null;
  if ([1, 2, 4, 8, 16].indexOf(bitDepth) < 0) return null;
  if ([0, 2, 3, 4, 6].indexOf(colorType) < 0) return null;
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  if (colorType === 3 && bitDepth > 8) return null;
  if (colorType !== 3 && bitDepth < 8) return null;

  let pos = 8; const idat: Buffer[] = []; let palette: Buffer | null = null; let trns: Buffer | null = null;
  while (pos + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(pos);
    const type = bytes.toString("latin1", pos + 4, pos + 8);
    const body = bytes.subarray(pos + 8, pos + 8 + len);
    if (pos + 12 + len > bytes.length) break;
    if (type === "IDAT") idat.push(body);
    else if (type === "PLTE") palette = body;
    else if (type === "tRNS") trns = body;
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (colorType === 3 && !palette) return null;
  // tRNS: palette alpha table (type 3) or one colour key (types 0/2). Ignored
  // for types that already carry alpha (4/6).
  const paletteAlpha = colorType === 3 && trns && trns.length ? trns : null;
  const grayKey = colorType === 0 && trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
  const keyR = colorType === 2 && trns && trns.length >= 6 ? trns.readUInt16BE(0) : -1;
  const keyG = colorType === 2 && trns && trns.length >= 6 ? trns.readUInt16BE(2) : -1;
  const keyB = colorType === 2 && trns && trns.length >= 6 ? trns.readUInt16BE(4) : -1;
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(idat)); } catch { return null; }

  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const stride = Math.ceil((w * channels * bitDepth) / 8);
  if (raw.length < h * (stride + 1)) return null;
  const scan = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const row = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[y * (stride + 1) + 1 + i];
      const left = i >= bpp ? scan[row + i - bpp] : 0;
      const top = y > 0 ? scan[row - stride + i] : 0;
      const topLeft = y > 0 && i >= bpp ? scan[row - stride + i - bpp] : 0;
      let v: number;
      if (filter === 1) v = (x + left) & 0xff;
      else if (filter === 2) v = (x + top) & 0xff;
      else if (filter === 3) v = (x + ((left + top) >> 1)) & 0xff;
      else if (filter === 4) v = (x + paeth(left, top, topLeft)) & 0xff;
      else v = x;
      scan[row + i] = v;
    }
  }

  const out = new Uint8ClampedArray(w * h * 4);
  const maxVal = (1 << bitDepth) - 1;
  const sample = (row: number, index: number): number => {
    if (bitDepth === 8) return scan[row + index];
    if (bitDepth === 16) return scan[row + index * 2];
    const bit = index * bitDepth;
    const byte = scan[row + (bit >> 3)];
    const shift = 8 - bitDepth - (bit & 7);
    return (byte >> shift) & maxVal;
  };
  // A component at its full stored depth (16-bit tRNS keys compare against this).
  const sampleFull = (row: number, index: number): number =>
    bitDepth === 16 ? scan.readUInt16BE(row + index * 2) : sample(row, index);
  const keyGray = grayKey & maxVal;
  const keyRc = keyR & maxVal, keyGc = keyG & maxVal, keyBc = keyB & maxVal;
  for (let y = 0; y < h; y++) {
    const row = y * stride;
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (colorType === 3) {
        const idx = sample(row, x);
        out[o] = palette![idx * 3] ?? 0;
        out[o + 1] = palette![idx * 3 + 1] ?? 0;
        out[o + 2] = palette![idx * 3 + 2] ?? 0;
        out[o + 3] = paletteAlpha && idx < paletteAlpha.length ? paletteAlpha[idx] : 255;
      } else if (colorType === 0 || colorType === 4) {
        const g = bitDepth === 16 ? sample(row, x * 2) : Math.round((sample(row, x) * 255) / maxVal);
        out[o] = g; out[o + 1] = g; out[o + 2] = g;
        out[o + 3] = colorType === 4
          ? (bitDepth === 16 ? sample(row, x * 2 + 1) : Math.round((sample(row, x + 1) * 255) / maxVal))
          : (grayKey >= 0 && sampleFull(row, x) === keyGray ? 0 : 255);
      } else if (colorType === 2) {
        const r = sample(row, x * 3), g = sample(row, x * 3 + 1), b = sample(row, x * 3 + 2);
        out[o] = r; out[o + 1] = g; out[o + 2] = b;
        out[o + 3] = keyR >= 0 && sampleFull(row, x * 3) === keyRc &&
          sampleFull(row, x * 3 + 1) === keyGc && sampleFull(row, x * 3 + 2) === keyBc ? 0 : 255;
      } else {
        out[o] = sample(row, x * 4);
        out[o + 1] = sample(row, x * 4 + 1);
        out[o + 2] = sample(row, x * 4 + 2);
        out[o + 3] = sample(row, x * 4 + 3);
      }
    }
  }
  return { width: w, height: h, data: out };
}

/** Encode RGBA pixels to a lossless PNG (filter 0; zlib does the compression). */
export function encodePng(image: RgbaImage): Buffer {
  const w = image.width, h = image.height;
  const rowBytes = 1 + w * 4;
  const raw = Buffer.alloc(h * rowBytes);
  let ri = 0;
  for (let y = 0; y < h; y++) {
    raw[ri++] = 0;
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4;
      raw[ri++] = image.data[s]; raw[ri++] = image.data[s + 1]; raw[ri++] = image.data[s + 2]; raw[ri++] = image.data[s + 3];
    }
  }
  const idat = deflateSync(raw);
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0, 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return crc ^ 0xffffffff;
}

/** Downscale by nearest-neighbour; only called with width <= source width. */
export function resizeRgba(src: RgbaImage, width: number, height: number): RgbaImage {
  const out = new Uint8ClampedArray(width * height * 4);
  const xScale = src.width / width, yScale = src.height / height;
  for (let y = 0; y < height; y++) {
    const sy = Math.min(Math.floor(y * yScale), src.height - 1);
    for (let x = 0; x < width; x++) {
      const sx = Math.min(Math.floor(x * xScale), src.width - 1);
      const s = (sy * src.width + sx) * 4;
      const o = (y * width + x) * 4;
      out[o] = src.data[s]; out[o + 1] = src.data[s + 1]; out[o + 2] = src.data[s + 2]; out[o + 3] = src.data[s + 3];
    }
  }
  return { width, height, data: out };
}

/**
 * AVIF dimensions (ISO-BMFF). The `ispe` boxes live in `meta`/`iprp`/`ipco`
 * as properties, associated with items through `ipma`; only the primary
 * item's (`pitm`) ispe describes the image the browser shows - a thumbnail
 * property can be larger in area than a wide primary image, so "the first" or
 * "the largest" ispe is a guess that can be wrong. When the primary item's
 * association cannot be read, a file with several ispe boxes is skipped
 * (null: no width/height attributes, never wrong ones) rather than guessed.
 */
function readAvifSize(filePath: string): { width: number; height: number } | null {
  let fd: number;
  try { fd = fs.openSync(filePath, "r"); } catch { return null; }
  try {
    const buf = Buffer.alloc(1024 * 1024);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    if (read < 32) return null;
    if (buf.toString("latin1", 4, 8) !== "ftyp") return null;
    let fileSize = read;
    try { fileSize = fs.fstatSync(fd).size; } catch { /* keep the read length */ }
    const primary = avifPrimaryIspe(buf, read, fileSize);
    if (primary) return primary;
    // No primary-item association: accept exactly one plausible ispe, and
    // skip when several compete (one of them is a thumbnail we cannot tell
    // apart from the main image).
    const all: Array<{ width: number; height: number }> = [];
    for (const b of readBoxes(buf, 0, Math.min(read, fileSize))) {
      if (b.type !== "ispe" || b.bodyStart + 12 > b.end) continue;
      const width = buf.readUInt32BE(b.bodyStart + 4);
      const height = buf.readUInt32BE(b.bodyStart + 8);
      if (width > 0 && height > 0) all.push({ width, height });
    }
    return all.length === 1 ? all[0] : null;
  } catch { return null; } finally { fs.closeSync(fd); }
}

interface IsoBox {
  type: string;
  /** first byte of the payload */
  bodyStart: number;
  /** exclusive end of the box */
  end: number;
}

/** Walk the sibling boxes in `[start, end)`; a malformed box stops the walk. */
function* readBoxes(buf: Buffer, start: number, end: number): Generator<IsoBox> {
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) return;
      size = buf.readUInt32BE(pos + 8) * 0x100000000 + buf.readUInt32BE(pos + 12);
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) return;
    yield { type, bodyStart: pos + header, end: pos + size };
    pos += size;
  }
}

/** The ispe associated with `meta`'s primary item, or null. */
function avifPrimaryIspe(buf: Buffer, read: number, fileSize: number): { width: number; height: number } | null {
  let meta: IsoBox | null = null;
  for (const b of readBoxes(buf, 0, Math.min(read, fileSize))) if (b.type === "meta") { meta = b; break; }
  if (!meta || meta.end > read) return null;
  let pitmId = -1;
  let ipco: IsoBox | null = null;
  let ipma: IsoBox | null = null;
  // meta is a FullBox: 4 bytes of version/flags before its children.
  for (const b of readBoxes(buf, meta.bodyStart + 4, meta.end)) {
    if (b.type === "pitm") {
      pitmId = buf[b.bodyStart] === 0 ? buf.readUInt16BE(b.bodyStart + 4) : buf.readUInt32BE(b.bodyStart + 4);
    } else if (b.type === "iprp") {
      for (const p of readBoxes(buf, b.bodyStart, b.end)) {
        if (p.type === "ipco") ipco = p;
        else if (p.type === "ipma") ipma = p;
      }
    }
  }
  if (pitmId < 0 || !ipco || !ipma) return null;
  // ipco properties are numbered from 1 in file order.
  const props: Array<{ width: number; height: number } | null> = [null];
  for (const p of readBoxes(buf, ipco.bodyStart, ipco.end)) {
    props.push(p.type === "ispe" && p.bodyStart + 12 <= p.end
      ? { width: buf.readUInt32BE(p.bodyStart + 4), height: buf.readUInt32BE(p.bodyStart + 8) }
      : null);
  }
  // ipma: FullBox; per entry item_ID, association_count, then each association
  // (1 byte, or 2 when flags bit 0 is set; the top bit marks "essential").
  const version = buf[ipma.bodyStart];
  const wide = (buf.readUIntBE(ipma.bodyStart + 1, 3) & 1) !== 0;
  let pos = ipma.bodyStart + 4;
  const entries = buf.readUInt32BE(pos);
  pos += 4;
  for (let e = 0; e < entries && pos < ipma.end; e++) {
    const itemId = version < 1 ? buf.readUInt16BE(pos) : buf.readUInt32BE(pos);
    pos += version < 1 ? 2 : 4;
    const count = buf[pos++];
    for (let a = 0; a < count && pos < ipma.end; a++) {
      const assoc = wide ? buf.readUInt16BE(pos) : buf[pos];
      pos += wide ? 2 : 1;
      const index = assoc & (wide ? 0x7fff : 0x7f);
      if (itemId === pitmId && props[index]) return props[index];
    }
  }
  return null;
}

/** Dimensions for any supported bitmap (AVIF has no header reader in image-size). */
export function readImageDims(filePath: string): { width: number; height: number } | null {
  const size = readImageSize(filePath);
  if (size) return size;
  if (path.extname(filePath).toLowerCase() === ".avif") return readAvifSize(filePath);
  return null;
}

// ------------------------------------------------------------------ encoders

const encoderCache = new Map<string, ImageEncoders>();

/** Detect an optional encoder: `sharp` installed in the project (never a dependency). */
export function detectEncoders(root: string): ImageEncoders {
  const key = path.resolve(root);
  const hit = encoderCache.get(key);
  if (hit) return hit;
  const out: ImageEncoders = {};
  try {
    const req = createRequire(path.join(root, "package.json"));
    // A computed specifier keeps bundlers from trying to resolve the optional package.
    const sharp = req("sh" + "arp");
    if (typeof sharp === "function") {
      out.webp = async (bytes, width, quality) => sharp(bytes).resize({ width, withoutEnlargement: true }).webp({ quality }).toBuffer();
      out.avif = async (bytes, width, quality) => sharp(bytes).resize({ width, withoutEnlargement: true }).avif({ quality }).toBuffer();
    }
  } catch { /* no optional encoder: keep the source format */ }
  encoderCache.set(key, out);
  return out;
}

const warnedFormats = new Set<string>();
function warnNoEncoder(fmt: string): void {
  if (warnedFormats.has(fmt)) return;
  warnedFormats.add(fmt);
  console.warn(`rosetack images: no ${fmt.toUpperCase()} encoder available - keeping the source format ` +
    `(install sharp to emit ${fmt.toUpperCase()}; the pipeline stays zero-dependency)`);
}

/** Test seam: warnings are once-per-process; reset them to assert a fresh build's message. */
export function __resetImageWarnings(): void {
  warnedFormats.clear();
}

// ------------------------------------------------------------------ build: public/ -> variants

export interface ImageVariant {
  /** The original public URL, e.g. `/rose.png`. */
  src: string;
  /** The variant public URL, e.g. `/rose.w640.abc123def456.png`. */
  url: string;
  width: number;
  height: number;
  ext: string;
  size: number;
  hash: string;
}

/** A GIF with more than one image descriptor animates; keep its bytes/life intact. */
function isAnimatedGif(bytes: Buffer): boolean {
  if (bytes.length < 13 || bytes.toString("latin1", 0, 3) !== "GIF") return false;
  const packed = bytes[10];
  let pos = 13 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);
  let frames = 0;
  const skipSubBlocks = (): boolean => {
    while (pos < bytes.length) {
      const len = bytes[pos];
      if (len === undefined) return false;
      pos++;
      if (len === 0) return true;
      pos += len;
    }
    return false;
  };
  while (pos < bytes.length) {
    const block = bytes[pos];
    if (block === 0x3b) break;
    if (block === 0x21) {
      pos += 2; // introducer + label
      if (!skipSubBlocks()) break;
    } else if (block === 0x2c) {
      frames++;
      if (frames > 1) return true;
      const desc = bytes[pos + 9] ?? 0;
      pos += 10;
      if (desc & 0x80) pos += 3 * (1 << ((desc & 7) + 1));
      pos++; // LZW minimum code size
      if (!skipSubBlocks()) break;
    } else {
      break;
    }
  }
  return false;
}

interface ManifestCache {
  version: 2;
  entries: Record<string, { size: number; hash: string; key: string; variants: ImageVariant[] }>;
}

function readCache(file: string): ManifestCache {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw && raw.version === 2 && raw.entries) return raw as ManifestCache;
  } catch { /* first build */ }
  return { version: 2, entries: {} };
}

/** The cached entry still describes this file and every variant file is on disk. */
function cacheEntryValid(entry: ManifestCache["entries"][string], size: number, hash: string, cfgKey: string, stagingDir: string): boolean {
  if (entry.size !== size || entry.hash !== hash || entry.key !== cfgKey) return false;
  return entry.variants.every((v) => {
    try { return fs.statSync(path.join(stagingDir, v.url.slice(1))).isFile(); } catch { return false; }
  });
}

/**
 * Transform every bitmap under `<srcDir>/public` into content-hashed responsive
 * variants written into `stagingDir` (mirroring public-relative paths). Returns
 * the manifest; callers copy `stagingDir` into the build's `public/` output.
 *
 * `encoders` is a test seam (and the optional sharp path); without one, PNG is
 * resized losslessly and every other format keeps its original bytes and warns.
 */
export async function processPublicImages(
  srcDir: string,
  stagingDir: string,
  config: ImagesConfig | boolean | undefined,
  encoders: ImageEncoders = {},
): Promise<ImageVariant[]> {
  const cfg = resolveImagesConfig(config);
  if (!cfg.enabled) return [];
  const publicDir = path.join(srcDir, "public");
  if (!fs.existsSync(publicDir)) return [];
  const cacheFile = path.join(srcDir, ".rosetack-build", "images-cache.json");
  const cache = readCache(cacheFile);
  const out: ImageVariant[] = [];
  const cfgKey = `${cfg.widths.join(",")}|${cfg.formats.join(",")}|${cfg.quality}|` +
    Object.keys(encoders).filter((k) => encoders[k as keyof ImageEncoders]).sort().join("+");
  let dirty = false;

  const walk = async (dir: string): Promise<void> => {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(full); continue; }
      const ext = path.extname(e.name).toLowerCase();
      if (!BITMAP_EXT.has(ext)) continue;
      // never re-process our own generated variants
      if (/\.w\d+\.[0-9a-z]{12}\./.test(e.name)) continue;
      const rel = path.relative(publicDir, full).replace(/\\/g, "/");
      const url = "/" + rel;
      const stat = await fs.promises.stat(full);
      const cached = cache.entries[rel];
      // The cache key is the file's content hash, so an edit that keeps
      // mtime/size (touch -r, checkout, a generator writing twice) still
      // invalidates; a cache hit also requires every variant file to exist.
      const bytes = await fs.promises.readFile(full);
      const sourceHash = shaHex(bytes);
      if (cached && cacheEntryValid(cached, stat.size, sourceHash, cfgKey, stagingDir)) {
        out.push(...cached.variants);
        continue;
      }
      const dims = readImageDims(full);
      if (!dims || dims.width <= 0 || dims.height <= 0) continue;
      const variants: ImageVariant[] = [];
      const widths = cfg.widths.filter((w) => w <= dims.width);
      const anyEncoder = !!(encoders.webp || encoders.avif);
      if (widths.length && !anyEncoder) for (const fmt of cfg.formats) warnNoEncoder(fmt);
      // A GIF may animate and is never re-encoded (docs/images.md). Without an
      // encoder the original is kept; with one, only the still-frame path could
      // resize it, which would drop the animation.
      const isGif = ext === ".gif";

      // Decode once per image (PNG only; other codecs need an encoder).
      // tRNS transparency is either applied by the decoder or, when the decoder
      // cannot represent it, disables resizing: re-encoding the RGBA pixels
      // would silently paint a transparent colour key opaque.
      const rgba = ext === ".png" ? decodePng(bytes) : null;
      const trnsUnsupported = ext === ".png" && rgba === null && pngHasTrns(bytes);
      const canResize = rgba !== null && !isGif;

      if (isGif && isAnimatedGif(bytes)) {
        if (!warnedFormats.has(ext)) {
          warnedFormats.add(ext);
          console.warn(`rosetack images: animated GIF sources are never re-encoded - keeping the original ` +
            `file (put a PNG/WebP source in public/ for responsive variants)`);
        }
        cache.entries[rel] = { size: stat.size, hash: sourceHash, key: cfgKey, variants };
        out.push(...variants);
        dirty = true;
        continue;
      }
      if (trnsUnsupported) {
        if (!warnedFormats.has(ext)) {
          warnedFormats.add(ext);
          console.warn(`rosetack images: this PNG uses tRNS transparency the lossless decoder does not ` +
            `reproduce - keeping the original file rather than flattening it`);
        }
        cache.entries[rel] = { size: stat.size, hash: sourceHash, key: cfgKey, variants };
        out.push(...variants);
        dirty = true;
        continue;
      }

      for (const w of widths) {
        const h = Math.max(1, Math.round((dims.height * w) / dims.width));
        let emitted = false;
        if (anyEncoder) {
          for (const fmt of cfg.formats) {
            const encode = encoders[fmt];
            if (!encode) { warnNoEncoder(fmt); continue; }
            let encoded: Buffer | null = null;
            try { encoded = await encode(bytes, w, cfg.quality); } catch { encoded = null; }
            if (!encoded) { warnNoEncoder(fmt); continue; }
            const hash = shaHex(encoded);
            const file = variantFile(url, w, extFor(fmt), hash);
            const target = path.join(stagingDir, file);
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            await fs.promises.writeFile(target, encoded);
            variants.push({ src: url, url: "/" + file, width: w, height: h, ext: extFor(fmt), size: encoded.length, hash });
            emitted = true;
            break;
          }
        }
        if (!emitted) {
          if (!canResize) {
            // No decoder for this format: the original file is kept untouched.
            if (!warnedFormats.has(ext)) {
              warnedFormats.add(ext);
              console.warn(`rosetack images: cannot resize ${ext.toUpperCase()} without an encoder - keeping the original ` +
                `file (install sharp, or put a PNG/WebP source in public/)`);
            }
            continue;
          }
          const encoded = encodePng(resizeRgba(rgba!, w, h));
          const hash = shaHex(encoded);
          const file = variantFile(url, w, ext, hash);
          const target = path.join(stagingDir, file);
          await fs.promises.mkdir(path.dirname(target), { recursive: true });
          await fs.promises.writeFile(target, encoded);
          variants.push({ src: url, url: "/" + file, width: w, height: h, ext, size: encoded.length, hash });
        }
      }
      variants.sort((a, b) => a.width - b.width || a.ext.localeCompare(b.ext));
      cache.entries[rel] = { size: stat.size, hash: sourceHash, key: cfgKey, variants };
      out.push(...variants);
      dirty = true;
    }
  };

  // A trNS PNG whose decoded pixels lost their alpha: keep the original.
  const pngHasTrns = (bytes: Buffer): boolean => {
    if (bytes.length < 29 || bytes.readUInt32BE(0) !== 0x89504e47) return false;
    let pos = 8;
    while (pos + 8 <= bytes.length) {
      const len = bytes.readUInt32BE(pos);
      const type = bytes.toString("latin1", pos + 4, pos + 8);
      if (type === "tRNS") return true;
      if (type === "IEND") break;
      pos += 12 + len;
    }
    return false;
  };

  await walk(publicDir);
  // Drop variant files a previous build left behind (content hashes make stale
  // files unreachable, but a long-lived dist/ should not grow forever).
  const live = new Set(out.map((v) => v.url));
  try {
    const walkStaged = async (dir: string): Promise<void> => {
      for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { await walkStaged(full); continue; }
        if (!/\.w\d+\.[0-9a-z]{12}\./.test(e.name)) continue;
        const rel = "/" + path.relative(stagingDir, full).replace(/\\/g, "/");
        if (!live.has(rel)) await fs.promises.rm(full, { force: true });
      }
    };
    if (fs.existsSync(stagingDir)) await walkStaged(stagingDir);
  } catch { /* a concurrent reader holds a file: harmless, it is unreferenced */ }
  if (dirty) {
    try {
      await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true });
      await fs.promises.writeFile(cacheFile, JSON.stringify(cache, null, 2));
    } catch { /* best effort */ }
  }
  out.sort((a, b) => (a.src < b.src ? -1 : a.src > b.src ? 1 : a.width - b.width));
  try {
    // The manifest lives next to public/ (dist/images.json), not inside it, so it
    // is a build artifact rather than a served asset.
    await fs.promises.mkdir(path.dirname(stagingDir), { recursive: true });
    await fs.promises.writeFile(path.join(path.dirname(stagingDir), "images.json"), JSON.stringify(out, null, 2));
  } catch { /* best effort */ }
  return out;
}

function extFor(fmt: string): string { return fmt === "avif" ? ".avif" : ".webp"; }

// ------------------------------------------------------------------ compile-time rewrite

export interface ImageTagRange {
  start: number;
  end: number;
}

/**
 * Find `<img>`/`<Img>` open tags while respecting quoted attribute values and
 * `{expr}` blocks (including strings, nested braces and backticks inside an
 * expression). A `>` inside `alt="price > 100"` or `on:click={() => go('}')}`
 * is data, not the end of the tag.
 */
export function scanImageTagRanges(template: string): ImageTagRange[] {
  const out: ImageTagRange[] = [];
  const open = /<(?:img|Img)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = open.exec(template))) {
    const start = m.index;
    let i = start + m[0].length;
    let quote: string | null = null;
    let closed = false;
    while (i < template.length) {
      const c = template[i];
      if (quote) {
        // A `{expr}` inside a quoted value is still an expression: its strings
        // may hold the quote char or `>` (`alt="{a ? ">" : "<"}"`). An
        // unclosed brace is literal text, as it is everywhere else in a Rose
        // template.
        if (c === "{") {
          const end = scanExprEnd(template, i);
          if (end > 0) { i = end; continue; }
        }
        if (c === quote) quote = null;
        i++;
        continue;
      }
      if (c === '"' || c === "'") { quote = c; i++; continue; }
      if (c === "{") {
        const end = scanExprEnd(template, i);
        if (end < 0) break;
        i = end;
        continue;
      }
      if (c === ">") { out.push({ start, end: i + 1 }); open.lastIndex = i + 1; closed = true; break; }
      if (c === "<") break;
      i++;
    }
    if (!closed) open.lastIndex = start + m[0].length;
  }
  return out;
}

/** End (exclusive) of a `{...}` block, string-aware; -1 when unbalanced. */
function scanExprEnd(text: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      const q = c;
      i++;
      while (i < text.length && text[i] !== q) { if (text[i] === "\\") i++; i++; }
      i++;
      continue;
    }
    if (c === "`") {
      i = skipTemplateEnd(text, i);
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    if (c === "/" && exprRegexStart(text, i)) {
      i = skipRegexEnd(text, i);
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return i + 1; }
    i++;
  }
  return -1;
}

/** End (exclusive) of a template literal starting at `` ` ``, including `${...}` holes. */
function skipTemplateEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") { i += 2; continue; }
    if (c === "`") return i + 1;
    if (c === "$" && text[i + 1] === "{") {
      const end = scanExprEnd(text, i + 1);
      i = end < 0 ? text.length : end;
      continue;
    }
    i++;
  }
  return text.length;
}

/** True when the `/` at `i` starts a regex literal (a `}` or quote inside it is data). */
function exprRegexStart(text: string, i: number): boolean {
  if (text[i + 1] === "/" || text[i + 1] === "*") return false;
  let b = i - 1;
  while (b >= 0 && /\s/.test(text[b])) b--;
  if (b < 0) return true;
  if ("(,=:[!&|?{};+-*%~^<>".includes(text[b])) return true;
  let e = b;
  while (e >= 0 && /[\w$]/.test(text[e])) e--;
  return ["return", "typeof", "case", "in", "of", "new", "delete", "void", "do", "else", "instanceof", "yield", "await"].includes(text.slice(e + 1, b + 1));
}

/** End (exclusive) of a regex literal starting at `/`; the caller checked it is one. */
function skipRegexEnd(text: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") { i += 2; continue; }
    if (c === "\n") return i; // not a regex after all: stop at the line end
    if (inClass) { if (c === "]") inClass = false; }
    else if (c === "[") inClass = true;
    else if (c === "/") { i++; break; }
    i++;
  }
  while (i < text.length && /[dgimsuvy]/.test(text[i])) i++;
  return i;
}

interface TagAttr {
  name: string;
  value: string | null;
  /** source text of the whole attribute (name + `=value`) */
  raw: string;
  /** source range of the attribute inside the tag */
  start: number;
  end: number;
}

/** One attribute of a parsed `<img>` tag (source range included). */
export interface ParsedImgAttr {
  name: string;
  value: string | null;
  start: number;
  end: number;
}

/**
 * Parse an `<img>`/`<Img>` tag into its attributes with source ranges.
 * Returns null when the tag cannot be accounted for byte for byte (an
 * unbalanced quote/brace); callers then leave it untouched. This is the one
 * parser for tag rewriting and src inlining: a regex over the raw tag finds
 * `src="..."` inside another attribute's value.
 */
export function parseImgTag(tag: string): { name: string; attrs: ParsedImgAttr[]; valid: boolean } | null {
  const parsed = parseTagAttrs(tag);
  if (!parsed.name) return null;
  return {
    name: parsed.name,
    attrs: parsed.attrs.map((a) => ({ name: a.name, value: a.value, start: a.start, end: a.end })),
    valid: parsed.valid && parsed.rebuilt === tag,
  };
}

/**
 * Parse the attributes of one `<img ...>` tag, respecting quotes and `{expr}`.
 * `valid` is false when the parser could not account for every byte (an
 * unbalanced quote/brace or an empty attribute name); such a tag is returned
 * unchanged instead of being re-serialized into something the author did not
 * write. The caller also verifies `rebuilt === tag`.
 */
function parseTagAttrs(tag: string): { name: string; attrs: TagAttr[]; tail: string; valid: boolean; rebuilt: string } {
  const head = /^<([A-Za-z][\w-]*)/.exec(tag);
  if (!head) return { name: "", attrs: [], tail: tag, valid: false, rebuilt: "" };
  const attrs: TagAttr[] = [];
  let i = head[0].length;
  let rebuilt = head[0];
  let tail = "";
  while (i < tag.length) {
    const gapStart = i;
    while (i < tag.length && /\s/.test(tag[i])) i++;
    rebuilt += tag.slice(gapStart, i);
    if (i >= tag.length) break;
    if (tag[i] === ">" || tag.startsWith("/>", i)) {
      tail = tag.slice(i);
      rebuilt += tail;
      break;
    }
    const nameStart = i;
    while (i < tag.length && !/[\s=/>]/.test(tag[i])) i++;
    const name = tag.slice(nameStart, i);
    if (!name) return { name: head[1], attrs, tail, valid: false, rebuilt };
    let j = i;
    while (j < tag.length && /\s/.test(tag[j])) j++;
    let value: string | null = null;
    if (tag[j] === "=") {
      j++;
      while (j < tag.length && /\s/.test(tag[j])) j++;
      const q = tag[j];
      if (q === '"' || q === "'") {
        // The quoted value may contain `{expr}` holes whose strings hold the
        // same quote char (`alt="{a ? ">" : "<"}"`), so the closing quote is
        // the first one OUTSIDE a balanced brace, not the first one anywhere.
        let close = j + 1;
        while (close < tag.length && tag[close] !== q) {
          if (tag[close] === "{") {
            const end = scanExprEnd(tag, close);
            if (end > 0) { close = end; continue; }
          }
          close++;
        }
        if (close >= tag.length) return { name: head[1], attrs, tail, valid: false, rebuilt };
        value = tag.slice(j + 1, close);
        i = close + 1;
      } else if (q === "{") {
        const end = scanExprEnd(tag, j);
        if (end < 0) return { name: head[1], attrs, tail, valid: false, rebuilt };
        value = tag.slice(j, end);
        i = end;
      } else {
        let k = j;
        while (k < tag.length && !/[\s>]/.test(tag[k])) k++;
        if (k === j) return { name: head[1], attrs, tail, valid: false, rebuilt };
        value = tag.slice(j, k);
        i = k;
      }
    }
    if (name) attrs.push({ name, value, raw: tag.slice(nameStart, i), start: nameStart, end: i });
    rebuilt += tag.slice(nameStart, i);
  }
  return { name: head[1], attrs, tail, valid: rebuilt === tag, rebuilt };
}

function attrOf(attrs: TagAttr[], name: string): TagAttr | undefined {
  return attrs.find((a) => a.name.toLowerCase() === name);
}

export interface ImageRewriteContext {
  publicDir: string;
  config: Required<ImagesConfig>;
  manifest?: ImageVariant[];
  /** First bitmap in a page (not a component) is treated as above the fold. */
  firstScreenEager?: boolean;
  /** Treat `<Img>` as the built-in element (no user component of that name). */
  builtinImg?: boolean;
}

/** True when `index` sits inside an `{#each}` block (the first row would repeat eagerly otherwise). */
function insideEach(template: string, index: number): boolean {
  const before = template.slice(0, index);
  const opens = (before.match(/\{#each\b/g) ?? []).length;
  const closes = (before.match(/\{\/each\}/g) ?? []).length;
  return opens > closes;
}

/** Rewrite every <img>/<Img> in a template for the web target. */
export function rewriteImgTags(template: string, ctx: ImageRewriteContext): string {
  if (!ctx.config.enabled) return lowerImgTags(template, ctx.builtinImg !== false);
  let first = true;
  const ranges = scanImageTagRanges(template);
  let out = "";
  let last = 0;
  for (const range of ranges) {
    const tag = template.slice(range.start, range.end);
    const parsed = parseTagAttrs(tag);
    const src = attrOf(parsed.attrs, "src")?.value ?? "";
    const localAsset = /^\/(?!\/)/.test(src) && !src.includes("{");
    const firstScreen = first && localAsset && ctx.firstScreenEager === true && !insideEach(template, range.start);
    if (localAsset) first = false;
    out += template.slice(last, range.start) + rewriteOne(tag, ctx, firstScreen);
    last = range.end;
  }
  out += template.slice(last);
  // <Img> is void: a matching close tag would be invalid after lowering.
  return ctx.builtinImg === false ? out : stripImgCloseTags(out);
}

/** `<Img ...>` is the explicit web element; without the pipeline it still renders as `<img>`. */
export function lowerImgTags(template: string, builtinImg = true): string {
  if (!builtinImg) return template;
  const ranges = scanImageTagRanges(template);
  let out = "";
  let last = 0;
  for (const range of ranges) {
    const tag = template.slice(range.start, range.end);
    out += template.slice(last, range.start) +
      (/^<Img\b/.test(tag) ? tag.replace(/^<Img\b/, "<img") : tag);
    last = range.end;
  }
  out += template.slice(last);
  return stripImgCloseTags(out);
}

/**
 * Remove `</Img>` close tags that are markup (not inside an `<Img ...>` tag or
 * a `{...}` expression that may contain the text).
 */
function stripImgCloseTags(template: string): string {
  const ranges = scanImageTagRanges(template);
  let inRange = 0;
  let out = "";
  let i = 0;
  while (i < template.length) {
    if (inRange < ranges.length && i === ranges[inRange].start) {
      out += template.slice(ranges[inRange].start, ranges[inRange].end);
      i = ranges[inRange].end;
      inRange++;
      continue;
    }
    if (template[i] === "{") {
      const end = scanExprEnd(template, i);
      if (end > 0) { out += template.slice(i, end); i = end; continue; }
    }
    const m = /^<\/Img\s*>/i.exec(template.slice(i, i + 16));
    if (m) { i += m[0].length; continue; }
    out += template[i];
    i++;
  }
  return out;
}

function rewriteOne(tag: string, ctx: ImageRewriteContext, firstScreen: boolean): string {
  const parsed = parseTagAttrs(tag);
  const isBuiltinImg = parsed.name.toLowerCase() === "img";
  if (parsed.name === "Img" && ctx.builtinImg === false) return tag; // a user component named Img
  if (!isBuiltinImg && parsed.name !== "Img") return tag;
  // The parser must account for every byte: an attribute value that spans a
  // quote or brace oddly (or a tag the scanner saw differently) is returned
  // byte-identical rather than re-serialized into something else.
  if (!parsed.valid || parsed.rebuilt !== tag) return tag;

  const src = attrOf(parsed.attrs, "src")?.value ?? "";
  const hasStaticSrc = !!src && !/^(?:https?:)?\/\//.test(src) && !src.startsWith("data:") && !src.startsWith("#") && !src.includes("{");
  const extM = hasStaticSrc ? /\.([A-Za-z0-9]+)(?:\?|#|$)/.exec(src) : null;
  const ext = extM ? "." + extM[1].toLowerCase() : "";
  // Only a root-relative `src` names a public/ asset. A relative `src`
  // (`hero.png`) resolves against the page URL, so it must never gain a
  // root-absolute srcset.
  const isPublicUrl = hasStaticSrc && src.startsWith("/") && !src.startsWith("//");
  const rel = src.replace(/^\/public(?=\/)/, "").replace(/^\//, "");
  const srcKey = "/" + rel;
  const filePath = isPublicUrl ? resolveInside(ctx.publicDir, rel) : null;
  const isBitmap = isPublicUrl && !!filePath && BITMAP_EXT.has(ext);
  const dims = isBitmap && filePath ? readImageDims(filePath) : null;

  // Build the attribute list once and re-serialize, so injected attributes never
  // duplicate an author's (including `width={expr}`).
  const attrs = parsed.attrs.filter((a) => a.name.toLowerCase() !== "priority");
  const authorLoading = attrOf(parsed.attrs, "loading")?.value?.toLowerCase();
  const priority = !!attrOf(parsed.attrs, "priority") ||
    authorLoading === "eager" ||
    attrOf(parsed.attrs, "fetchpriority")?.value?.toLowerCase() === "high";
  const eager = authorLoading === "lazy" ? false : (priority || firstScreen);

  const set = (name: string, value: string): void => {
    const existing = attrOf(attrs, name);
    if (existing) existing.raw = `${existing.name}="${value}"`;
    else attrs.push({ name, value, raw: `${name}="${value}"`, start: -1, end: -1 });
  };
  // A CDN origin rewrites every generated URL; the file still deploys under
  // dist/ so the CDN can pull it. An empty cdn leaves the URLs untouched.
  const cdnBase = (ctx.config.cdn ?? "").trim().replace(/\/+$/, "");
  const assetUrl = (u: string): string => (cdnBase ? cdnBase + u : u);

  if (isBitmap && dims && dims.width > 0 && dims.height > 0) {
    const widthAttr = attrOf(attrs, "width");
    const heightAttr = attrOf(attrs, "height");
    const numW = widthAttr && widthAttr.value && /^\d+$/.test(widthAttr.value) ? +widthAttr.value : null;
    const numH = heightAttr && heightAttr.value && /^\d+$/.test(heightAttr.value) ? +heightAttr.value : null;
    if (!widthAttr) {
      const w = numH ? Math.max(1, Math.round((dims.width * numH) / dims.height)) : dims.width;
      set("width", String(w));
    }
    if (!heightAttr) {
      const h = numW ? Math.max(1, Math.round((dims.height * numW) / dims.width)) : dims.height;
      set("height", String(h));
    }
    if (!attrOf(attrs, "decoding") && !eager) set("decoding", "async");
    if (!attrOf(attrs, "loading")) set("loading", eager ? "eager" : "lazy");
    if (!attrOf(attrs, "fetchpriority") && eager) set("fetchpriority", "high");
    const hasSS = !!attrOf(attrs, "srcset") || !!attrOf(attrs, "sizes");
    // A CDN origin applies to every public asset, even one with no variants or
    // an author-written srcset: the plain src must not stay site-relative while
    // its siblings move to the CDN.
    if (cdnBase) set("src", assetUrl(srcKey));
    const variants = hasSS ? [] : (ctx.manifest ?? []).filter((v) => v.src === srcKey).sort((a, b) => a.width - b.width);
    if (variants.length) {
      const entries = variants.map((v) => `${assetUrl(v.url)} ${v.width}w`);
      if (!variants.some((v) => v.width === dims.width)) entries.push(`${assetUrl(srcKey)} ${dims.width}w`);
      // The plain src is the fallback for a browser that ignores srcset: it
      // must point where the variants do.
      set("src", assetUrl(srcKey));
      set("srcset", entries.join(", "));
      if (!attrOf(attrs, "sizes")) {
        // `layout` is the page's declaration of how the image is DISPLAYED, not
        // how large the file is: a card grid shows a 1200px source at a third of
        // the row, and the default `100vw` made the browser fetch the biggest
        // variant for every card. The values:
        //   full      the image spans the content column (the old default)
        //   half      two per row
        //   third     three per row
        //   fixed:<n> exactly n CSS pixels
        const layout = (attrOf(attrs, "layout")?.value ?? "").trim();
        const boundW = numW ?? dims.width;
        let sizes: string;
        if (layout === "half") sizes = `(max-width: 640px) 100vw, 50vw`;
        else if (layout === "third") sizes = `(max-width: 640px) 100vw, 33vw`;
        else if (/^fixed:\d+$/.test(layout)) sizes = `${layout.slice(6)}px`;
        else if (layout === "full" || layout === "") sizes = `(max-width: ${boundW}px) 100vw, ${boundW}px`;
        else sizes = `(max-width: ${boundW}px) 100vw, ${boundW}px`;
        set("sizes", sizes);
      }
      // The layout hint is ours, not the document's: it must not reach the HTML.
      for (let i = attrs.length - 1; i >= 0; i--) {
        if (/^\s*layout\s*=/.test(attrs[i].raw)) attrs.splice(i, 1);
      }
    }
  } else {
    if (!attrOf(attrs, "decoding") && !eager) set("decoding", "async");
    if (!attrOf(attrs, "loading")) set("loading", eager ? "eager" : "lazy");
    if (!attrOf(attrs, "fetchpriority") && eager) set("fetchpriority", "high");
  }

  const name = parsed.name === "Img" ? "img" : parsed.name;
  return `<${name}${attrs.length ? " " + attrs.map((a) => a.raw).join(" ") : ""}${parsed.tail}`;
}
