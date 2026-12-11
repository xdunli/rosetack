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
}

export const IMAGES_DEFAULTS: Required<ImagesConfig> = {
  widths: [320, 640, 960, 1280, 1920],
  // Modern formats are attempted first; without a real encoder (sharp, or an
  // injected one) the pipeline keeps the source format and explains once.
  formats: ["avif", "webp"],
  quality: 82,
  inlineMax: 8192,
  enabled: true,
};

/** Normalize user config; `images: false` and `{ enabled: false }` both disable. */
export function resolveImagesConfig(raw: ImagesConfig | boolean | undefined): Required<ImagesConfig> {
  if (raw === false) return { ...IMAGES_DEFAULTS, enabled: false };
  if (raw === true || raw === undefined) return { ...IMAGES_DEFAULTS };
  if (typeof raw !== "object") return { ...IMAGES_DEFAULTS };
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
  return { widths, formats, quality, inlineMax, enabled: raw.enabled !== false };
}

// ------------------------------------------------------------------ hashing

function shaHex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 12);
}

const BITMAP_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif"]);

/** `dir/name.png` + 640 + `.png` + hash -> `dir/name.w640.<hash>.png` (public-relative). */
function variantFile(url: string, width: number, ext: string, hash: string): string {
  const base = path.basename(url, ext);
  const dirUrl = url.slice(0, url.length - (base + ext).length);
  return `${dirUrl.replace(/^\//, "")}${base}.w${width}.${hash}${ext}`;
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

  let pos = 8; const idat: Buffer[] = []; let palette: Buffer | null = null;
  while (pos + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(pos);
    const type = bytes.toString("latin1", pos + 4, pos + 8);
    const body = bytes.subarray(pos + 8, pos + 8 + len);
    if (pos + 12 + len > bytes.length) break;
    if (type === "IDAT") idat.push(body);
    else if (type === "PLTE") palette = body;
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (colorType === 3 && !palette) return null;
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
  for (let y = 0; y < h; y++) {
    const row = y * stride;
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (colorType === 3) {
        const idx = sample(row, x) * 3;
        out[o] = palette![idx] ?? 0;
        out[o + 1] = palette![idx + 1] ?? 0;
        out[o + 2] = palette![idx + 2] ?? 0;
        out[o + 3] = 255;
      } else if (colorType === 0 || colorType === 4) {
        const g = bitDepth === 16 ? sample(row, x * 2) : Math.round((sample(row, x) * 255) / maxVal);
        out[o] = g; out[o + 1] = g; out[o + 2] = g;
        out[o + 3] = colorType === 4 ? (bitDepth === 16 ? sample(row, x * 2 + 1) : Math.round((sample(row, x + 1) * 255) / maxVal)) : 255;
      } else if (colorType === 2) {
        out[o] = sample(row, x * 3);
        out[o + 1] = sample(row, x * 3 + 1);
        out[o + 2] = sample(row, x * 3 + 2);
        out[o + 3] = 255;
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

/** AVIF dimensions from the first `ispe` box (ISO-BMFF), when the file has one. */
function readAvifSize(filePath: string): { width: number; height: number } | null {
  let fd: number;
  try { fd = fs.openSync(filePath, "r"); } catch { return null; }
  try {
    const buf = Buffer.alloc(64 * 1024);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    if (read < 32) return null;
    if (buf.toString("latin1", 4, 8) !== "ftyp") return null;
    const at = buf.indexOf("ispe", 0, "latin1");
    if (at < 0 || at + 16 > read) return null;
    const width = buf.readUInt32BE(at + 8);
    const height = buf.readUInt32BE(at + 12);
    return width > 0 && height > 0 ? { width, height } : null;
  } catch { return null; } finally { fs.closeSync(fd); }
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

interface ManifestCache {
  version: 1;
  entries: Record<string, { mtimeMs: number; size: number; key: string; variants: ImageVariant[] }>;
}

function readCache(file: string): ManifestCache {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw && raw.version === 1 && raw.entries) return raw as ManifestCache;
  } catch { /* first build */ }
  return { version: 1, entries: {} };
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
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.key === cfgKey) {
        out.push(...cached.variants);
        continue;
      }
      const dims = readImageDims(full);
      if (!dims || dims.width <= 0 || dims.height <= 0) continue;
      const bytes = await fs.promises.readFile(full);
      const variants: ImageVariant[] = [];
      const widths = cfg.widths.filter((w) => w <= dims.width);
      const anyEncoder = !!(encoders.webp || encoders.avif);
      if (widths.length && !anyEncoder) for (const fmt of cfg.formats) warnNoEncoder(fmt);

      // Decode once per image (PNG only; other codecs need an encoder).
      const rgba = ext === ".png" ? decodePng(bytes) : null;
      const canResize = rgba !== null;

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
      cache.entries[rel] = { mtimeMs: stat.mtimeMs, size: stat.size, key: cfgKey, variants };
      out.push(...variants);
      dirty = true;
    }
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

const IMG_TAG_RE = /<(?:img|Img)\b(?:[^<>]|\{[^{}]*\})*>/gi;

interface TagAttr {
  name: string;
  value: string | null;
  /** source text of the whole attribute (name + `=value`) */
  raw: string;
}

/** Parse the attributes of one `<img ...>` tag, respecting quotes and `{expr}`. */
function parseTagAttrs(tag: string): { name: string; attrs: TagAttr[]; tail: string } {
  const head = /^<([A-Za-z][\w-]*)/.exec(tag);
  if (!head) return { name: "", attrs: [], tail: tag };
  const attrs: TagAttr[] = [];
  let i = head[0].length;
  let tail = "";
  while (i < tag.length) {
    while (i < tag.length && /\s/.test(tag[i])) i++;
    if (i >= tag.length) break;
    if (tag[i] === ">" || tag.startsWith("/>", i)) { tail = tag.slice(i); break; }
    const nameStart = i;
    while (i < tag.length && !/[\s=/>]/.test(tag[i])) i++;
    const name = tag.slice(nameStart, i);
    let j = i;
    while (j < tag.length && /\s/.test(tag[j])) j++;
    let value: string | null = null;
    if (tag[j] === "=") {
      j++;
      while (j < tag.length && /\s/.test(tag[j])) j++;
      const q = tag[j];
      if (q === '"' || q === "'") {
        const close = tag.indexOf(q, j + 1);
        const end = close < 0 ? tag.length : close + 1;
        value = tag.slice(j + 1, end - 1);
        i = end;
      } else if (q === "{") {
        let depth = 0, k = j;
        for (; k < tag.length; k++) {
          if (tag[k] === "{") depth++;
          else if (tag[k] === "}") { depth--; if (depth === 0) { k++; break; } }
        }
        value = tag.slice(j, k);
        i = k;
      } else {
        let k = j;
        while (k < tag.length && !/[\s>]/.test(tag[k])) k++;
        value = tag.slice(j, k);
        i = k;
      }
    }
    if (name) attrs.push({ name, value, raw: tag.slice(nameStart, i) });
  }
  return { name: head[1], attrs, tail };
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
  const out = template.replace(IMG_TAG_RE, (tag, offset: number) => {
    const parsed = parseTagAttrs(tag);
    const src = attrOf(parsed.attrs, "src")?.value ?? "";
    const localAsset = /^\/(?!\/)/.test(src) && !src.includes("{");
    const firstScreen = first && localAsset && ctx.firstScreenEager === true && !insideEach(template, offset);
    if (localAsset) first = false;
    return rewriteOne(tag, ctx, firstScreen);
  });
  // <Img> is void: a matching close tag would be invalid after lowering.
  return ctx.builtinImg === false ? out : out.replace(/<\/Img\s*>/gi, "");
}

/** `<Img ...>` is the explicit web element; without the pipeline it still renders as `<img>`. */
export function lowerImgTags(template: string, builtinImg = true): string {
  if (!builtinImg) return template;
  return template
    .replace(IMG_TAG_RE, (tag) => /^<Img\b/.test(tag) ? tag.replace(/^<Img\b/, "<img") : tag)
    .replace(/<\/Img\s*>/gi, "");
}

function rewriteOne(tag: string, ctx: ImageRewriteContext, firstScreen: boolean): string {
  const parsed = parseTagAttrs(tag);
  const isBuiltinImg = parsed.name.toLowerCase() === "img";
  if (parsed.name === "Img" && ctx.builtinImg === false) return tag; // a user component named Img
  if (!isBuiltinImg && parsed.name !== "Img") return tag;

  const src = attrOf(parsed.attrs, "src")?.value ?? "";
  const hasStaticSrc = !!src && !/^(?:https?:)?\/\//.test(src) && !src.startsWith("data:") && !src.startsWith("#") && !src.includes("{");
  const extM = hasStaticSrc ? /\.([A-Za-z0-9]+)(?:\?|#|$)/.exec(src) : null;
  const ext = extM ? "." + extM[1].toLowerCase() : "";
  const isBitmap = hasStaticSrc && BITMAP_EXT.has(ext);
  const rel = src.replace(/^\/public(?=\/)/, "").replace(/^\//, "");
  const srcKey = "/" + rel;
  const dims = isBitmap ? readImageDims(path.join(ctx.publicDir, rel)) : null;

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
    else attrs.push({ name, value, raw: `${name}="${value}"` });
  };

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
    const variants = hasSS ? [] : (ctx.manifest ?? []).filter((v) => v.src === srcKey).sort((a, b) => a.width - b.width);
    if (variants.length) {
      const entries = variants.map((v) => `${v.url} ${v.width}w`);
      if (!variants.some((v) => v.width === dims.width)) entries.push(`${srcKey} ${dims.width}w`);
      set("srcset", entries.join(", "));
      if (!attrOf(attrs, "sizes")) {
        const boundW = numW ?? dims.width;
        set("sizes", `(max-width: ${boundW}px) 100vw, ${boundW}px`);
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
