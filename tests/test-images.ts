/**
 * test-images.ts - the web image optimization pipeline.
 *
 *   build: content-hashed responsive variants (only widths <= the source),
 *          manifest (dimensions/format/hash), format fallback without an encoder,
 *          injected encoder output, original files untouched, stale-variant cleanup,
 *          content-hash cache keys, staging-variant existence on a cache hit,
 *          tRNS PNG transparency, animated GIFs kept intact
 *   compile: srcset order, sizes, width/height, lazy/decoding, priority/fetchpriority,
 *            <Img> lowering, author-set srcset wins, quote/`{}`-aware rewriting,
 *            relative src left alone, public/-escape rejection
 *   non-web: the exporter IR keeps the original <img> untouched
 *   kill switch: images: false emits no variants and rewrites nothing
 *
 * Run: npx tsx tests/test-images.ts   (from the repo root)   |   npm run test:images
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { deflateSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cleanupTmp } from "./cleanup.mjs";
import {
  __resetImageWarnings, decodePng, encodePng, lowerImgTags, processPublicImages,
  readImageDims, resolveImagesConfig, resizeRgba, rewriteImgTags, type RgbaImage,
} from "../src/cli/images.ts";
import { buildProject } from "../src/compiler/index.ts";
import { parseTemplate } from "../src/export/ir.ts";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let checks = 0;
function assert(cond: boolean, msg: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rosetack-images-"));

function gradient(w: number, h: number): RgbaImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      data[i] = x % 256; data[i + 1] = y % 256; data[i + 2] = (x * 7 + y * 3) % 256; data[i + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

function writePng(file: string, w: number, h: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, encodePng(gradient(w, h)));
}

// ------------------------------------------------------------ PNG builder (tRNS cases)

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return crc ^ 0xffffffff;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

interface PngSpec {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  rows: Buffer[];
  palette?: Buffer;
  trns?: Buffer;
}

function buildPng(spec: PngSpec): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(spec.width, 0); ihdr.writeUInt32BE(spec.height, 4);
  ihdr[8] = spec.bitDepth; ihdr[9] = spec.colorType;
  const raw = Buffer.concat(spec.rows.map((row) => Buffer.concat([Buffer.from([0]), row])));
  const chunks = [pngChunk("IHDR", ihdr)];
  if (spec.palette) chunks.push(pngChunk("PLTE", spec.palette));
  if (spec.trns) chunks.push(pngChunk("tRNS", spec.trns));
  chunks.push(pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks]);
}

/** Write `bytes` padded to `total` with trailing zeros (bytes after IEND are ignored). */
function padPng(bytes: Buffer, total: number): Buffer {
  if (bytes.length > total) throw new Error(`padPng: ${bytes.length} > ${total}`);
  return Buffer.concat([bytes, Buffer.alloc(total - bytes.length)]);
}

/** Put `type` (with `body`) right before IEND, rewriting the file to `total`
 *  bytes. A length mismatch means the filler size was computed wrong. */
function insertChunk(png: Buffer, type: string, body: Buffer, total: number): Buffer {
  const iendAt = png.length - 12;
  const out = Buffer.concat([png.subarray(0, iendAt), pngChunk(type, body), png.subarray(iendAt)]);
  if (out.length !== total) throw new Error(`insertChunk: ${out.length} != ${total}`);
  return out;
}

// ------------------------------------------------------------ unit: config

{
  const d = resolveImagesConfig(undefined);
  assert(d.enabled && d.widths.join(",") === "320,640,960,1280,1920", "default widths");
  assert(d.quality === 82, "default quality");
  assert(resolveImagesConfig(false).enabled === false, "images: false disables");
  assert(resolveImagesConfig({ enabled: false }).enabled === false, "images.enabled: false disables");
  const c = resolveImagesConfig({ widths: [960, 320, 320, -1, 0, 640.4], formats: ["webp", "nope" as never], quality: 500 });
  assert(c.widths.join(",") === "320,640,960", "widths are sorted, deduped, positive integers");
  assert(c.formats.join(",") === "webp", "unknown formats are dropped");
  assert(c.quality === 100, "quality clamps to 100");
}

// ------------------------------------------------------------ unit: PNG codec

{
  const image = gradient(37, 21);
  const png = encodePng(image);
  assert(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "PNG signature");
  const back = decodePng(png);
  assert(!!back && back.width === 37 && back.height === 21, "PNG decode restores dimensions");
  let same = true;
  for (let i = 0; i < image.data.length; i++) if (image.data[i] !== back!.data[i]) { same = false; break; }
  assert(same, "PNG round trip is pixel-exact");
  const half = resizeRgba(back!, 18, 10);
  assert(half.width === 18 && half.height === 10 && half.data.length === 18 * 10 * 4, "resize dimensions");
  assert(decodePng(Buffer.from("not a png")) === null, "garbage is rejected, not thrown");

  // tRNS transparency: palette alpha + colour key (colorTypes 3 / 0 / 2) must
  // decode to alpha, never to opaque pixels.
  const palPng = buildPng({
    width: 2, height: 1, bitDepth: 8, colorType: 3,
    rows: [Buffer.from([0, 1])],
    palette: Buffer.from([255, 0, 0, 0, 255, 0]),
    trns: Buffer.from([0, 128]),
  });
  const pal = decodePng(palPng);
  assert(!!pal && pal.data[3] === 0 && pal.data[7] === 128, "palette tRNS decodes to alpha");
  const grayPng = buildPng({
    width: 2, height: 1, bitDepth: 8, colorType: 0,
    rows: [Buffer.from([7, 9])],
    trns: Buffer.from([0, 7]),
  });
  const gray = decodePng(grayPng);
  assert(!!gray && gray.data[3] === 0 && gray.data[7] === 255, "colorType 0 tRNS colour key decodes to alpha");
  const rgbPng = buildPng({
    width: 2, height: 1, bitDepth: 8, colorType: 2,
    rows: [Buffer.from([1, 2, 3, 4, 5, 6])],
    trns: Buffer.from([0, 1, 0, 2, 0, 3]),
  });
  const rgb = decodePng(rgbPng);
  assert(!!rgb && rgb.data[3] === 0 && rgb.data[7] === 255, "colorType 2 tRNS colour key decodes to alpha");

  // AVIF `ispe` boxes are properties associated with items; only the primary
  // item's (pitm + ipma) box describes the shown image. A thumbnail can have a
  // bigger area than a wide primary image, so neither "first" nor "largest" is
  // a safe guess.
  const isoBox = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0); head.write(type, 4, "latin1");
    return Buffer.concat([head, body]);
  };
  const ispe = (w: number, h: number): Buffer => {
    const body = Buffer.alloc(12);
    body.writeUInt32BE(w, 4); body.writeUInt32BE(h, 8);
    return isoBox("ispe", body);
  };
  const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from("ftypavif", "latin1"), Buffer.from([0, 0, 0, 0])]);
  const avifWith = (primary: number, props: Buffer[], assoc: number[][], extraItems: number[] = [1]): Buffer => {
    const ipco = isoBox("ipco", Buffer.concat(props));
    const entries = [1, ...extraItems].map((id, k) => {
      const count = Buffer.from([assoc[k].length]);
      const bytes = Buffer.concat(assoc[k].map((a) => Buffer.from([a])));
      return Buffer.concat([Buffer.from([0, id]), count, bytes]);
    });
    const ipma = isoBox("ipma", Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from([0, 0, 0, entries.length]), ...entries]));
    const pitm = isoBox("pitm", Buffer.from([0, 0, 0, 0, 0, primary]));
    return Buffer.concat([ftyp, isoBox("meta", Buffer.concat([Buffer.from([0, 0, 0, 0]), pitm, isoBox("iprp", Buffer.concat([ipco, ipma]))]))]);
  };
  // item 1 is primary, associated with property 2 (800x600); item 2 has a
  // bigger-area thumbnail (900x900) it is not shown for.
  const primaryAvif = path.join(tmp, "primary.avif");
  fs.writeFileSync(primaryAvif, avifWith(1, [ispe(32, 32), ispe(800, 600), ispe(900, 900)], [[2], [3]], [2]));
  const avifDims = readImageDims(primaryAvif);
  assert(!!avifDims && avifDims.width === 800 && avifDims.height === 600,
    "AVIF reports the primary item's ispe, not a larger thumbnail's");
  // No pitm/ipma at all and two ispe boxes: ambiguous, so skipped (null), never
  // a guess.
  const ambiguous = path.join(tmp, "ambiguous.avif");
  fs.writeFileSync(ambiguous, Buffer.concat([ftyp, ispe(32, 32), ispe(800, 600)]));
  assert(readImageDims(ambiguous) === null, "an AVIF with several unassociated ispe boxes is skipped");
  // A single ispe with no meta box is still readable (a bare still image).
  const lone = path.join(tmp, "lone.avif");
  fs.writeFileSync(lone, Buffer.concat([ftyp, ispe(640, 480)]));
  const loneDims = readImageDims(lone);
  assert(!!loneDims && loneDims.width === 640 && loneDims.height === 480, "a single-ispe AVIF still reports its size");
}

// ------------------------------------------------------------ build: variants + manifest

const project = path.join(tmp, "app");
const publicDir = path.join(project, "public");
const distPublic = path.join(project, "dist", "public");
fs.mkdirSync(path.join(project, "src", "pages"), { recursive: true });
writePng(path.join(publicDir, "hero.png"), 1000, 500);
writePng(path.join(publicDir, "nested", "card.png"), 400, 200);
writePng(path.join(publicDir, "small.png"), 200, 100);
fs.writeFileSync(path.join(project, "src", "pages", "index.rose"), `<h1>Images</h1>
<img src="/hero.png" alt="hero">
<img src="/hero.png" alt="lazy">
<img src="/nested/card.png" alt="card" priority>
<Img src="/hero.png" width="300" height="150" alt="explicit">
`);
fs.writeFileSync(path.join(project, "rosetack.config.js"),
  `export const images = { widths: [320, 640, 960, 1280, 1920] };\nexport default [];\n`);

{
  const before = fs.readFileSync(path.join(publicDir, "hero.png"));
  const manifest = await processPublicImages(project, distPublic, { widths: [320, 640, 960, 1280, 1920] });
  const hero = manifest.filter((v) => v.src === "/hero.png").sort((a, b) => a.width - b.width);
  assert(hero.map((v) => v.width).join(",") === "320,640,960", "only widths <= the source are generated");
  assert(hero.every((v) => v.height === v.width / 2), "variant heights keep the aspect ratio");
  assert(hero.every((v) => /^\/hero\.w\d+\.[0-9a-z]{12}\.png$/.test(v.url)), "variant URLs carry a content hash");
  assert(hero.every((v) => fs.existsSync(path.join(distPublic, v.url.slice(1)))), "variant files exist");
  assert(fs.readFileSync(path.join(publicDir, "hero.png")).equals(before), "the source image is never modified");
  const card = manifest.filter((v) => v.src === "/nested/card.png");
  assert(card.length === 1 && card[0].width === 320, "nested images keep their directory");
  assert(!manifest.some((v) => v.src === "/small.png"), "images smaller than every width get no variants");
  const meta = JSON.parse(fs.readFileSync(path.join(project, "dist", "images.json"), "utf8"));
  assert(meta.length === manifest.length && typeof meta[0].hash === "string" && meta[0].hash.length === 12, "images.json manifest carries size/format/hash");
  assert(typeof meta[0].size === "number" && meta[0].ext === ".png", "manifest records bytes and format");
}

// ------------------------------------------------------------ build: hash stability + stale cleanup

{
  const first = fs.readdirSync(distPublic).filter((f) => f.startsWith("hero.w")).sort();
  const again = await processPublicImages(project, distPublic, { widths: [320, 640, 960, 1280, 1920] });
  const second = again.filter((v) => v.src === "/hero.png").map((v) => v.url.slice(1)).sort();
  assert(first.join(",") === second.join(","), "content hashes are stable across runs");
  // a stale variant from an older build disappears on the next run
  const stale = path.join(distPublic, "hero.w999.0123456789ab.png");
  fs.writeFileSync(stale, "stale");
  await processPublicImages(project, distPublic, { widths: [320, 640, 960, 1280, 1920] });
  assert(!fs.existsSync(stale), "stale variants are pruned");
}

// ------------------------------------------------------------ build: format fallback (no encoder)

{
  __resetImageWarnings();
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (msg: string) => { warnings.push(String(msg)); };
  try {
    const out = path.join(tmp, "fallback", "public");
    const missing = await processPublicImages(path.join(tmp, "no-such-project"), out, {});
    assert(missing.length === 0, "a project without public/ emits nothing");
    const disabled = await processPublicImages(path.join(tmp, "no-such-project"), out, false);
    assert(disabled.length === 0, "disabled config emits nothing");
    fs.mkdirSync(path.join(tmp, "fallback-src", "public"), { recursive: true });
    writePng(path.join(tmp, "fallback-src", "public", "photo.png"), 700, 350);
    const m = await processPublicImages(path.join(tmp, "fallback-src"), out, { widths: [320, 640], formats: ["webp"] });
    assert(m.length === 2 && m.every((v) => v.ext === ".png"), "no WebP encoder -> original format kept");
    assert(warnings.some((w) => w.includes("no WEBP encoder")), "the fallback is explained once");
  } finally {
    console.warn = original;
  }
}

// ------------------------------------------------------------ build: injected encoder

{
  __resetImageWarnings();
  const out = path.join(tmp, "encoded", "public");
  const m = await processPublicImages(path.join(tmp, "fallback-src"), out, { widths: [320, 640], formats: ["webp"] }, {
    webp: (_bytes, width) => Buffer.from(`WEBP:${width}:${_bytes.length}`),
  });
  assert(m.length === 2 && m.every((v) => v.ext === ".webp"), "an available encoder emits WebP variants");
  assert(m.every((v) => fs.readFileSync(path.join(out, v.url.slice(1))).toString().startsWith("WEBP:")), "encoded bytes are written");
  // The variant name keeps the source's directory and stem: hero.png encoded
  // to WebP is hero.w320.<hash>.webp, never herohero.png.w320... (basename with
  // the TARGET extension) moved to the public root.
  assert(m.every((v) => /^\/photo\.w\d+\.[0-9a-z]{12}\.webp$/.test(v.url)), "a cross-format variant keeps its stem and directory");
  const nestedRoot = path.join(tmp, "encoded-nested");
  fs.mkdirSync(path.join(nestedRoot, "public", "icons"), { recursive: true });
  fs.writeFileSync(path.join(nestedRoot, "public", "icons", "star.png"), encodePng(gradient(100, 50)));
  const nm = await processPublicImages(nestedRoot, path.join(tmp, "encoded-nested-out", "public"),
    { widths: [64], formats: ["webp"] }, { webp: () => Buffer.from("WEBP") });
  assert(nm.length === 1 && /^\/icons\/star\.w64\.[0-9a-z]{12}\.webp$/.test(nm[0].url),
    "a nested cross-format variant stays in its directory");
}

// ------------------------------------------------------------ build: content-hash cache keys + staging check

{
  const root = path.join(tmp, "cache-src");
  const out = path.join(tmp, "cache-out", "public");
  fs.mkdirSync(path.join(root, "public"), { recursive: true });
  const file = path.join(root, "public", "photo.png");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The two versions are padded to one common length, so replacing the source
  // keeps size and mtime while changing the bytes: only a content hash notices.
  const plain = encodePng(gradient(700, 350));
  const swapped = gradient(700, 350);
  for (let pixel = 0; pixel < 64; pixel++) swapped.data[pixel * 4] = 255 - swapped.data[pixel * 4];
  const edited = encodePng(swapped);
  const common = Math.max(plain.length, edited.length) + 32;
  const padTo = (png: Buffer): Buffer =>
    insertChunk(png, "prVt", Buffer.alloc(common - png.length - 12, 0x20), common);
  const original = padTo(plain);
  const other = padTo(edited);
  fs.writeFileSync(file, original);
  const cfg = { widths: [320, 640] };
  const first = await processPublicImages(root, out, cfg);
  const stat = fs.statSync(file);
  assert(other.length === original.length && !other.equals(original),
    `the replaced image keeps the byte length (${other.length} vs ${original.length})`);
  fs.writeFileSync(file, other);
  fs.utimesSync(file, stat.atime, stat.mtime);
  const second = await processPublicImages(root, out, cfg);
  assert(second.map((v) => v.url).join(",") !== first.map((v) => v.url).join(","),
    "a content change with the same mtime/size invalidates the cache");

  // A cache hit whose variant files were deleted (dist/ removed, cache kept)
  // must regenerate them, never publish a URL that 404s.
  const cacheFile = path.join(root, ".rosetack-build", "images-cache.json");
  assert(fs.existsSync(cacheFile), "the cache file is written next to the build");
  fs.rmSync(out, { recursive: true, force: true });
  const third = await processPublicImages(root, out, cfg);
  assert(third.length > 0 && third.every((v) => fs.existsSync(path.join(out, v.url.slice(1)))),
    "a cache hit checks that every staging variant exists");
  assert(third.map((v) => v.url).join(",") === second.map((v) => v.url).join(","),
    "the regenerated variants keep their content hashes");
}

// ------------------------------------------------------------ build: tRNS + animated GIF

{
  __resetImageWarnings();
  const root = path.join(tmp, "special-src");
  const out = path.join(tmp, "special-out", "public");
  const publicSrc = path.join(root, "public");
  fs.mkdirSync(publicSrc, { recursive: true });
  // A palette PNG with a fully transparent entry: resizing must keep alpha.
  fs.writeFileSync(path.join(publicSrc, "dot.png"), padPng(buildPng({
    width: 40, height: 40, bitDepth: 8, colorType: 3,
    rows: Array.from({ length: 40 }, () => Buffer.from(Array.from({ length: 40 }, (_, x) => (x < 20 ? 0 : 1)))),
    palette: Buffer.from([0, 0, 0, 255, 0, 0]),
    trns: Buffer.from([0, 255]),
  }), 512));
  const m = await processPublicImages(root, out, { widths: [20] });
  const dot = m.filter((v) => v.src === "/dot.png");
  assert(dot.length === 1, "a tRNS PNG still gets responsive variants");
  const decoded = dot.length ? decodePng(fs.readFileSync(path.join(out, dot[0].url.slice(1)))) : null;
  assert(!!decoded && decoded.data[3] === 0 && decoded.data[3 + 4 * 19] === 255,
    "the resized variant preserves palette tRNS alpha");

  // A decoder that cannot represent tRNS must keep the original, not flatten it.
  const interlaced = buildPng({
    width: 40, height: 40, bitDepth: 8, colorType: 3,
    rows: Array.from({ length: 40 }, () => Buffer.from(Array(40).fill(0))),
    palette: Buffer.from([1, 2, 3]),
    trns: Buffer.from([7]),
  });
  // Interlace flag set => decodePng returns null, but tRNS must still block a
  // lossy re-encode.
  interlaced[28] = 1;
  fs.writeFileSync(path.join(publicSrc, "interlaced.png"), interlaced);
  const kept = await processPublicImages(root, out, { widths: [20] });
  assert(!kept.some((v) => v.src === "/interlaced.png"),
    "a trNS PNG the decoder cannot represent is kept, not flattened");

  // An animated GIF keeps its bytes (no re-encode, no still-frame variant).
  const gif = Buffer.concat([
    Buffer.from("GIF89a", "latin1"),
    Buffer.from([10, 0, 10, 0, 0x80, 0, 0]), // 10x10, global palette
    Buffer.from([255, 0, 0, 0, 255, 0]), // two palette colours
    // frame 1
    Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]), // graphics control extension
    Buffer.from([0x2c, 0, 0, 0, 0, 10, 0, 10, 0, 0x00]),
    Buffer.from([2, 2, 0x44, 0x01, 0]),
    // frame 2
    Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]),
    Buffer.from([0x2c, 0, 0, 0, 0, 10, 0, 10, 0, 0x00]),
    Buffer.from([2, 2, 0x44, 0x01, 0]),
    Buffer.from([0x3b]),
  ]);
  fs.writeFileSync(path.join(publicSrc, "anim.gif"), gif);
  const gifManifest = await processPublicImages(root, out, { widths: [8] }, {
    webp: (bytes) => Buffer.concat([Buffer.from("WEBP"), bytes]),
  });
  assert(!gifManifest.some((v) => v.src === "/anim.gif"), "an animated GIF emits no variants (the encoder branch skips it)");
  assert(fs.readFileSync(path.join(publicSrc, "anim.gif")).equals(gif), "the animated GIF source is untouched");
}

{
  const cfg = resolveImagesConfig({ widths: [320, 640, 960, 1280, 1920] });
  const manifest = await processPublicImages(project, path.join(tmp, "rewrite-public"), { widths: [320, 640, 960, 1280, 1920] });
  const ctx = { publicDir, config: cfg, manifest };
  const html = rewriteImgTags(`<img src="/hero.png" alt="hero">
<img src="/hero.png" alt="second">
<img src="/hero.png" alt="prio" priority>
<img src="/hero.png" alt="author" srcset="/custom.png 2x" sizes="50vw">
<img src="https://example.com/a.png" alt="remote">
<img src="/missing.png" alt="missing">`, { ...ctx, firstScreenEager: true });
  const lines = html.split("\n");
  assert(/width="1000" height="500"/.test(lines[0]), "intrinsic width/height prevent layout shift");
  assert(/loading="eager"/.test(lines[0]) && /fetchpriority="high"/.test(lines[0]), "the first image is above the fold (eager + high)");
  const srcset = /srcset="([^"]+)"/.exec(lines[0])?.[1] ?? "";
  const widths = [...srcset.matchAll(/ (\d+)w/g)].map((m) => Number(m[1]));
  assert(widths.join(",") === "320,640,960,1000", "srcset is ascending and ends at the intrinsic width");
  assert(/sizes="\(max-width: 1000px\) 100vw, 1000px"/.test(lines[0]), "sizes is filled in");
  assert(/loading="lazy"/.test(lines[1]) && /decoding="async"/.test(lines[1]), "later images are lazy + async");
  assert(/loading="eager"/.test(lines[2]) && /fetchpriority="high"/.test(lines[2]) && !/\spriority[\s=>]/.test(lines[2]), "priority opts out of lazy and is consumed");
  assert(lines[3].includes('srcset="/custom.png 2x"') && lines[3].includes('sizes="50vw"'), "author-set srcset/sizes win");
  assert(lines[4].includes('src="https://example.com/a.png"') && /loading="lazy"/.test(lines[4]), "remote images keep their URL and get lazy");
  assert(lines[5].includes('src="/missing.png"') && !/srcset=/.test(lines[5]), "unknown local images are left alone (still lazy)");
  // `layout` names how the image is DISPLAYED (not the file size): a card grid
  // must not have the browser fetch the biggest variant for every card.
  const layoutHtml = rewriteImgTags(`<img src="/hero.png" alt="half" layout="half">
<img src="/hero.png" alt="third" layout="third">
<img src="/hero.png" alt="fixed" layout="fixed:240">
<img src="/hero.png" alt="full" layout="full">`, ctx);
  const layoutLines = layoutHtml.split('\n');
  assert(/sizes="\(max-width: 640px\) 100vw, 50vw"/.test(layoutLines[0]), "layout=half writes a half-width sizes");
  assert(/sizes="\(max-width: 640px\) 100vw, 33vw"/.test(layoutLines[1]), "layout=third writes a third-width sizes");
  assert(/sizes="240px"/.test(layoutLines[2]), "layout=fixed:N writes an exact sizes");
  assert(/sizes="\(max-width: 1000px\) 100vw, 1000px"/.test(layoutLines[3]), "layout=full keeps the intrinsic sizes");
  assert(layoutLines.every((l) => !/\slayout=/.test(l)), "the layout hint is consumed, never emitted");

  // A CDN origin rewrites src and every srcset entry, but the variants are
  // still generated under the site root for the CDN to pull.
  const cdnCfg = resolveImagesConfig({ widths: [320, 640, 960, 1280, 1920], cdn: 'https://cdn.example.com/' });
  const cdnHtml = rewriteImgTags(`<img src="/hero.png" alt="cdn">`, { ...ctx, config: cdnCfg });
  assert(/src="https:\/\/cdn\.example\.com\/hero\.png"/.test(cdnHtml), "cdn prefixes the src");
  const cdnSrcset = /srcset="([^"]+)"/.exec(cdnHtml)?.[1] ?? "";
  assert(cdnSrcset.length > 0 && cdnSrcset.split(", ").every((e) => e.startsWith("https://cdn.example.com/")), "every srcset entry points at the cdn");
  assert(!/cdn\.example\.com\/\//.test(cdnHtml), "the trailing slash of the cdn origin is not doubled");

  const img = rewriteImgTags(`<Img src="/hero.png" width="300" height="150" alt="explicit" />`, ctx);
  assert(img.startsWith("<img ") && !img.includes("<Img"), "<Img> lowers to <img>");
  assert(/width="300" height="150"/.test(img) && /srcset="/.test(img), "<Img> keeps author dims and gets srcset");
  assert(lowerImgTags(`<Img src="/a.png" />`) === `<img src="/a.png" />`, "lowerImgTags works without the pipeline");
  const off = rewriteImgTags(`<img src="/hero.png" alt="x">`, { ...ctx, config: { ...cfg, enabled: false } });
  assert(off === `<img src="/hero.png" alt="x">`, "disabled config rewrites nothing");
}

// ------------------------------------------------------------ compile: quote/brace-aware rewriting

{
  const cfg = resolveImagesConfig({ widths: [320, 640, 960, 1280, 1920] });
  const manifest = await processPublicImages(project, path.join(tmp, "rewrite-public"), { widths: [320, 640, 960, 1280, 1920] });
  const ctx = { publicDir, config: cfg, manifest };

  // A `>` inside a quoted attribute is data, never the end of the tag.
  const gt = rewriteImgTags(`<img src="/hero.png" alt="price > 100">`, ctx);
  assert(gt.startsWith('<img src="/hero.png" alt="price > 100"'), "a '>' inside a quoted attribute does not end the tag");
  assert(!/alt="price > decoding/.test(gt), "no injected attributes land inside the alt value");
  const gtSingle = rewriteImgTags(`<img src="/hero.png" alt='a > b'>`, ctx);
  assert(gtSingle.startsWith(`<img src="/hero.png" alt='a > b'`), "single-quoted attributes with '>' stay intact");

  // A `}` inside an expression string must not end the `{...}` value early.
  const expr = `<img src="/hero.png" on:click={() => go('}')} alt="x">`;
  const exprOut = rewriteImgTags(expr, ctx);
  assert(exprOut.startsWith(`<img src="/hero.png" on:click={() => go('}')} alt="x"`), "a '}' inside an expression string keeps the handler intact");
  assert(/srcset="/.test(exprOut), "the tag still gets its srcset");

  // A `{expr}` hole inside a quoted value is an expression: its own strings may
  // hold the quote char or `>` without ending the attribute or the tag.
  for (const tag of [
    `<img src="/hero.png" alt="{href("x")}">`,
    `<img src="/hero.png" alt="{a ? ">" : "<"}">`,
    `<img src="/hero.png" alt='{cond ? "y" : "n"}'>`,
    `<img src="/hero.png" on:click={() => { if (x) return \`}\`; }}>`,
  ]) {
    const out = rewriteImgTags(tag, ctx);
    assert(out.startsWith(tag.slice(0, tag.lastIndexOf(">"))), `a nested quote inside a {expr} keeps the tag intact: ${tag}`);
  }

  // Unparseable tags are returned byte-identical (the safety net).
  const odd = `<img src="/hero.png" alt="unbalanced>`;
  assert(rewriteImgTags(odd, ctx) === odd, "a tag the parser cannot rebuild exactly is returned unchanged");

  // A relative src resolves against the page URL: no root-absolute srcset.
  const relative = rewriteImgTags(`<img src="hero.png" alt="relative">`, ctx);
  assert(!/srcset=/.test(relative) && relative.includes('src="hero.png"'), "a relative src never gains a root-absolute srcset");

  // `..` must not escape public/ (it would inline a file outside the tree).
  fs.writeFileSync(path.join(tmp, "secret.png"), encodePng(gradient(10, 10)));
  const escape = rewriteImgTags(`<img src="/../../secret.png" alt="escape">`, ctx);
  assert(!/srcset=/.test(escape) && !/data:/.test(escape), "a public/-escaping src is not resolved or inlined");
}

// ------------------------------------------------------------ non-web target: exporter IR unchanged

{
  const nodes = parseTemplate(`<img src="/hero.png" alt="hero">`);
  const img = nodes.find((n) => n.kind === "element" && n.tag.toLowerCase() === "img");
  const names = img && img.kind === "element" ? img.attrs.map((a) => a.name) : [];
  assert(names.join(",") === "src,alt", "the native exporter IR keeps the original attributes");
  const exportSource = fs.readFileSync(path.join(REPO, "src", "export", "index.ts"), "utf8");
  assert(!/from '\.\.\/cli\/images/.test(exportSource), "the export pipeline does not import the web image pipeline");
}

// ------------------------------------------------------------ full web build + kill switch

{
  const out = path.join(project, "dist");
  await buildProject(project, out, { quiet: true, cache: false });
  const server = await import(pathToFileURL(path.join(out, "server.js")).href);
  const html = (await server.renderPage("/")).html as string;
  assert(/<img width="1000" height="500" src="\/hero.png"[^>]*srcset="[^"]*hero\.w320\.[0-9a-z]{12}\.png 320w/.test(html), "the web build rewrites <img> with a hashed srcset");
  assert(/loading="lazy"/.test(html), "lazy loading lands in the document");
  assert(fs.existsSync(path.join(out, "public", "hero.png")), "the original image still ships");
  assert(fs.existsSync(path.join(out, "images.json")), "the manifest ships with the build");
  const variantFiles = fs.readdirSync(path.join(out, "public")).filter((f) => /^hero\.w\d+\.[0-9a-z]{12}\.png$/.test(f));
  assert(variantFiles.length === 3, "all three qualifying widths ship");

  // kill switch: a separate project with images: false (the config module is
  // cached per path in-process, so toggling it in one process is not a fair test)
  const offProject = path.join(tmp, "app-off");
  fs.mkdirSync(path.join(offProject, "src", "pages"), { recursive: true });
  fs.mkdirSync(path.join(offProject, "public"), { recursive: true });
  fs.copyFileSync(path.join(publicDir, "hero.png"), path.join(offProject, "public", "hero.png"));
  fs.copyFileSync(path.join(project, "src", "pages", "index.rose"), path.join(offProject, "src", "pages", "index.rose"));
  fs.writeFileSync(path.join(offProject, "rosetack.config.js"),
    `export const images = false;\nexport default [];\n`);
  const offOut = path.join(offProject, "dist");
  await buildProject(offProject, offOut, { quiet: true, cache: false });
  const offServer = await import(pathToFileURL(path.join(offOut, "server.js")).href);
  const offHtml = (await offServer.renderPage("/")).html as string;
  assert(!/srcset="[^"]*hero\.w/.test(offHtml), "images: false emits no srcset");
  assert(!fs.existsSync(path.join(offOut, "images.json")), "images: false emits no manifest");
  const offVariants = fs.readdirSync(path.join(offOut, "public")).filter((f) => /^hero\.w\d+\.[0-9a-z]{12}\.png$/.test(f));
  assert(offVariants.length === 0, "images: false emits no variant files");
  assert(fs.existsSync(path.join(offOut, "public", "hero.png")), "images: false keeps the original");
}

// ------------------------------------------------------------ inline: the src attribute is parsed, not regexed

{
  const inlineProject = path.join(tmp, "app-inline");
  const inlinePublic = path.join(inlineProject, "public");
  fs.mkdirSync(path.join(inlineProject, "src", "pages"), { recursive: true });
  fs.mkdirSync(inlinePublic, { recursive: true });
  writePng(path.join(inlinePublic, "tiny.png"), 8, 8);
  writePng(path.join(inlinePublic, "other.png"), 9, 9);
  // The first `src="..."`-shaped text sits inside another attribute's value:
  // only the real src attribute may be read (and inlined).
  fs.writeFileSync(path.join(inlineProject, "src", "pages", "index.rose"), `<img alt='x src="/tiny.png" y' src="/other.png">
<img data-x="src=/tiny.png" src="/other.png">
<img src="/../../secret-inline.png" alt="escape">
`);
  // A file outside public/ that an escaping src would name.
  writePng(path.join(tmp, "secret-inline.png"), 4, 4);
  fs.writeFileSync(path.join(inlineProject, "rosetack.config.js"),
    `export const images = { widths: [320] };\nexport default [];\n`);
  const inlineOut = path.join(inlineProject, "dist");
  await buildProject(inlineProject, inlineOut, { quiet: true, cache: false });
  const inlineServer = await import(pathToFileURL(path.join(inlineOut, "server.js")).href);
  const inlineHtml = (await inlineServer.renderPage("/")).html as string;
  const inlineLines = inlineHtml.split("\n");
  assert(inlineLines[0].includes(`alt='x src="/tiny.png" y'`) && /src="data:image\/png;base64,/.test(inlineLines[0]),
    "a src-shaped string inside another attribute is never inlined");
  assert(inlineLines[1].includes(`data-x="src=/tiny.png"`) && /src="data:image\/png;base64,/.test(inlineLines[1]),
    "an attribute value is never rewritten by the inliner");
  assert(inlineLines.filter((l) => /src="data:image\/png/.test(l)).length === 2,
    "the real src of each tag is the one inlined");
  assert(inlineLines[2].includes(`src="/../../secret-inline.png"`) && !/data:/.test(inlineLines[2]),
    "an escaping src is never inlined");
}

cleanupTmp(tmp, "test-images");
console.log(`\n${checks} checks passed`);
