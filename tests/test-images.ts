/**
 * test-images.ts - the web image optimization pipeline.
 *
 *   build: content-hashed responsive variants (only widths <= the source),
 *          manifest (dimensions/format/hash), format fallback without an encoder,
 *          injected encoder output, original files untouched, stale-variant cleanup
 *   compile: srcset order, sizes, width/height, lazy/decoding, priority/fetchpriority,
 *            <Img> lowering, author-set srcset wins
 *   non-web: the exporter IR keeps the original <img> untouched
 *   kill switch: images: false emits no variants and rewrites nothing
 *
 * Run: npx tsx tests/test-images.ts   (from the repo root)   |   npm run test:images
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
}

// ------------------------------------------------------------ compile: rewrite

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
  const img = rewriteImgTags(`<Img src="/hero.png" width="300" height="150" alt="explicit" />`, ctx);
  assert(img.startsWith("<img ") && !img.includes("<Img"), "<Img> lowers to <img>");
  assert(/width="300" height="150"/.test(img) && /srcset="/.test(img), "<Img> keeps author dims and gets srcset");
  assert(lowerImgTags(`<Img src="/a.png" />`) === `<img src="/a.png" />`, "lowerImgTags works without the pipeline");
  const off = rewriteImgTags(`<img src="/hero.png" alt="x">`, { ...ctx, config: { ...cfg, enabled: false } });
  assert(off === `<img src="/hero.png" alt="x">`, "disabled config rewrites nothing");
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

cleanupTmp(tmp, "test-images");
console.log(`\n${checks} checks passed`);
