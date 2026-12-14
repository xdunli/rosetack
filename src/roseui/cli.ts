/**
 * roseui CLI - `rosetack ui`: compile one authored scene into ROSE FRAMEs at
 * every responsive breakpoint, then emit every platform shell from the SAME
 * bytes. No platform SDK is required to run this command.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type {
  RoseTarget, RoseTheme, RoseViewport, RoseWidget, RoseAdaptiveFrame,
} from './contract.js';
import { roseTheme } from './theme.js';
import { galleryScene, galleryVariants } from './gallery.js';
import { showcaseScene, showcaseBreakpoints } from './showcase.js';
import {
  buildFrame, benchFrame, ROSETACK_TARGETS, emitShell, capabilitiesOf, type RoseFrame,
} from './index.js';
import { renderSvg } from './host.js';
import { renderPng } from './raster.js';
import { buildTarget, bundleEngineIife, type BuildResult } from './nativeBuild.js';

const THEMES = ['light', 'dark', 'harmony'] as const;
type ThemeName = (typeof THEMES)[number];
const HERE = path.dirname(fileURLToPath(import.meta.url));
// Running from src/roseui/cli.ts, dist-cli/rosetack.mjs and the npm bin all put
// the repo root at a different depth; find the one that actually has our tool.
const REPO = [path.resolve(HERE, '../..'), path.resolve(HERE, '..'), process.cwd()]
  .find((p) => fs.existsSync(path.join(p, 'tools', 'roseui_preview.py')))
  ?? path.resolve(HERE, '../..');

interface UiArgs {
  out: string;
  theme: ThemeName;
  targets: readonly RoseTarget[];
  width: number;
  height: number;
  density: number;
  json: boolean;
  bench: number;
  variant: string;
  scene: 'showcase' | 'gallery';
  section: string;
  typeScale: number;
  build: boolean;
}

function argValue(args: string[], name: string, fallback: string): string {
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
}

function parseArgs(args: string[]): UiArgs {
  const themeRaw = argValue(args, '--theme', 'light');
  const theme: ThemeName = (THEMES as readonly string[]).includes(themeRaw)
    ? themeRaw as ThemeName : 'light';
  const targetRaw = argValue(args, '--target', 'all');
  const targets: readonly RoseTarget[] = targetRaw === 'all'
    ? ROSETACK_TARGETS.filter((t) => t !== 'host')
    : [targetRaw as RoseTarget];
  const num = (name: string, fallback: number): number => {
    const v = Number(argValue(args, name, String(fallback)));
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  return {
    out: path.resolve(argValue(args, '--out', '.roseui')),
    theme,
    targets,
    width: num('--width', 1280),
    height: num('--height', 2200),
    density: num('--density', 2),
    json: args.includes('--json'),
    bench: Math.max(0, Math.floor(num('--bench', 0))),
    variant: argValue(args, '--variant', 'dashboard'),
    scene: argValue(args, '--scene', 'showcase') === 'gallery' ? 'gallery' : 'showcase',
    section: argValue(args, '--section', ''),
    typeScale: num('--type-scale', 1),
    build: args.includes('--build'),
  };
}

/** A larger type ramp for catalogue screenshots: the tokens stay canonical,
 *  the render can ask for a legible one. */
function scaledType(theme: RoseTheme, factor: number): RoseTheme {
  if (!(factor > 1)) return theme;
  const type = { ...theme.type };
  for (const key of Object.keys(type) as Array<keyof RoseTheme['type']>) {
    const level = type[key];
    type[key] = {
      ...level,
      size: Math.round(level.size * factor),
      lineHeight: Math.round(level.lineHeight * factor),
    };
  }
  return { ...theme, type };
}

function sceneFor(
  kind: UiArgs['scene'], theme: RoseTheme, width: number, variant: string,
  section = '',
): RoseWidget {
  if (kind === 'showcase') {
    const only = section.split(',').map((s) => s.trim()).filter(Boolean);
    return showcaseScene(theme, width, only.length > 0 ? only : undefined);
  }
  const variants = galleryVariants(theme, width);
  return variants[variant] ?? galleryScene(theme, width);
}

/** Serialize a display list for the real-font preview renderer. */
function opsJson(frame: RoseFrame, theme: RoseTheme): string {
  const d = frame.display;
  const ops = [];
  // param1 carries the Gradient end-ARGB as raw bits (a bit-cast u32->f32).
  // JSON cannot hold that float (it may be NaN), so the raw u32 goes out.
  const p1bits = new Uint32Array(d.param1.buffer, d.param1.byteOffset, d.param1.length);
  for (let i = 0; i < d.count; i++) {
    ops.push({
      op: d.op[i], node: d.node[i],
      rect: [d.rect[i * 4], d.rect[i * 4 + 1], d.rect[i * 4 + 2], d.rect[i * 4 + 3]],
      color: d.color[i], param0: d.param0[i], param1Bits: p1bits[i], text: d.text[i],
    });
  }
  return `${JSON.stringify({
    width: d.width, height: d.height,
    flags: (d.strings.length > 0 ? 1 : 0) | (d.flags & 2),
    background: theme.palette.surface,
    strings: d.strings, ops,
  }, null, 2)}\n`;
}

/** Real TrueType preview when Pillow is available; the dependency-free PNG
 *  rasterizer is always the fallback and is what tests assert on. */
function previewPng(frame: RoseFrame, theme: RoseTheme): { bytes: Uint8Array; renderer: string } {
  const fallback = renderPng(frame.display, theme);
  // Unique per process and per invocation: concurrent `rosetack ui` runs must
  // not share the ops JSON / PNG, otherwise one run can overwrite or unlink
  // another's files (or read a foreign preview and mis-report the renderer).
  const stem = path.join(os.tmpdir(),
    `.roseui-preview-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const tmpJson = `${stem}.json`;
  const tmpPng = `${stem}.png`;
  const tool = path.join(REPO, 'tools', 'roseui_preview.py');
  if (!fs.existsSync(tool)) return { bytes: fallback, renderer: 'builtin' };
  try {
    fs.writeFileSync(tmpJson, opsJson(frame, theme), 'utf8');
    // `python3` is not on PATH on every Windows box; fall back to `python` and
    // `py -3` so the true-type preview is used wherever a Pillow install lives.
    let ok = false;
    for (const [cmd, pre] of [['python3', []], ['python', []], ['py', ['-3']]] as const) {
      // A failed attempt may leave a partial PNG behind; clear it so a later
      // interpreter cannot be mistaken for a success by a stale file.
      try { fs.unlinkSync(tmpPng); } catch { /* best effort */ }
      const r = spawnSync(cmd, [...pre, tool, tmpJson, tmpPng], { encoding: 'utf8', timeout: 180_000 });
      if (r.status === 0 && fs.existsSync(tmpPng)) { ok = true; break; }
      // Not on PATH, missing Pillow, or a crash: try the next candidate
      // instead of abandoning the remaining interpreters.
      continue;
    }
    if (ok) {
      const bytes = fs.readFileSync(tmpPng);
      if (bytes.length > 8) return { bytes, renderer: 'truetype' };
    }
  } catch { /* no python/Pillow: built-in preview is still valid */ }
  finally {
    for (const p of [tmpJson, tmpPng]) { try { fs.unlinkSync(p); } catch { /* best effort */ } }
  }
  return { bytes: fallback, renderer: 'builtin' };
}

/** Bundle the browser engine once per run (24-50 KB), as a string. A failure
 *  degrades to the scaled-frame fallback: emitting must never hard-fail. */
async function bundleBrowserEngine(): Promise<string> {
  try {
    // This module is ESM; createRequire bridges to esbuild's CJS API.
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const { build } = require('esbuild') as typeof import('esbuild');
    // The ONE true entry (browserEntry.ts) via the shared resolver, which finds it for both
    // the tsx tree and the bundled package layout and rewrites imports to absolute paths.
    const { browserEntrySource } = await import('./browserSource.js');
    const result = build({
      stdin: {
        contents: browserEntrySource(),
        resolveDir: path.resolve(HERE),
        sourcefile: 'browserEntry.ts',
        loader: 'ts',
      },
      bundle: true,
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
      minify: true,
      write: false,
      logLevel: 'silent',
      sourcemap: false,
    });
    const outFiles = (result instanceof Promise ? await result : result).outputFiles;
    const out = outFiles?.[0]?.text ?? '';
    if (out.length === 0) throw new Error('esbuild produced an empty engine bundle');
    return out;
  } catch (error) {
    console.error('roseui: browser engine bundle failed, falling back to scaled frames -', error instanceof Error ? error.message : error);
    return '';
  }
}

export async function roseuiCmd(args: string[]): Promise<void> {
  // --help prints usage and stops: without this it fell through and ran the
  // whole multi-target showcase build, which looks like a hang.
  if (args.includes('--help') || args.includes('-h')) {
    console.log([
      'rosetack ui [options] - build the RoseUI showcase for every target',
      '',
      '  --theme <name>       light | dark | harmony (default light)',
      '  --target <name>      one target or all (default all)',
      '  --out <dir>          output directory (default .roseui)',
      '  --width <px>         viewport width (default 1280)',
      '  --height <px>        viewport height (default 2200)',
      '  --density <n>        pixel density (default 2)',
      '  --variant <name>     showcase variant (default dashboard)',
      '  --scene <name>       showcase | gallery (default showcase)',
      '  --bench <n>          run n benchmark iterations',
      '  --json               print the report as JSON',
      '  --help               show this help',
    ].join('\n'));
    return;
  }
  const opts = parseArgs(args);
  const theme = scaledType(roseTheme(opts.theme), opts.typeScale);
  const breakpoints: readonly number[] = showcaseBreakpoints();
  const uniqueWidths = [...new Set(breakpoints.filter((w) => w > 0))].sort((a, b) => a - b);

  fs.mkdirSync(opts.out, { recursive: true });

  // Compile one frame per width breakpoint. Each is a complete, independent
  // ROSE FRAME; a native window picks the right one on resize.
  const compiled: Array<{ width: number; frame: RoseFrame }> = [];
  for (const w of uniqueWidths) {
    const widget = sceneFor(opts.scene, theme, w, opts.variant, opts.section);
    // A catalog is taller than any viewport. Probe the layout once, then
    // compile at the scene's natural content height so no section is cut off.
    const probe = buildFrame(widget, theme,
      { width: w, height: opts.height, density: opts.density });
    const natural = Math.max(opts.height, Math.ceil(probe.layout.contentH[0] + 48));
    const vp: RoseViewport = { width: w, height: natural, density: opts.density };
    const frame = natural === opts.height ? probe : buildFrame(widget, theme, vp);
    compiled.push({ width: w, frame });
  }
  const primary = compiled.find((c) => c.width === opts.width) ?? compiled[compiled.length - 1];
  // A custom --width picks the nearest compiled frame; the report must describe
  // the frame that was actually written, not the number the caller asked for.
  const primaryWidth = primary.frame.display.width;
  const adaptive: RoseAdaptiveFrame[] = compiled.map((c) => ({
    minWidth: c.width, width: c.width,
    height: c.frame.display.height, frame: c.frame.bytes,
  }));

  const svg = renderSvg(primary.frame.display, theme);
  const preview = previewPng(primary.frame, theme);
  fs.writeFileSync(path.join(opts.out, 'frame.bin'), primary.frame.bytes);
  fs.writeFileSync(path.join(opts.out, 'frame.svg'), svg, 'utf8');
  fs.writeFileSync(path.join(opts.out, 'frame.png'), preview.bytes);
  fs.writeFileSync(path.join(opts.out, 'frame.ops.json'), opsJson(primary.frame, theme), 'utf8');
  fs.writeFileSync(path.join(opts.out, 'frame.json'), `${JSON.stringify({
    magic: 'ROSE', version: 1, hash: primary.frame.hash,
    // The compiled height, not the requested one: the catalog is taller than
    // any viewport, and the frame carries its real content height.
    width: primaryWidth, height: primary.frame.display.height,
    requestedWidth: opts.width, requestedHeight: opts.height,
    nodes: primary.frame.scene.count, ops: primary.frame.display.count,
    bytes: primary.frame.bytes.length, theme: opts.theme,
    scene: opts.scene, preview: preview.renderer,
    breakpoints: uniqueWidths,
  }, null, 2)}\n`, 'utf8');

  const shells: Array<{ target: string; files: number; entry: string; capabilities: number }> = [];
  let emittedFrames = 0;
  // The browser engine bundle + the JSON trees/theme: what makes the web shell re-layout in
  // the browser instead of scaling a baked frame.
  const engineJs = await bundleBrowserEngine();
  const engineIife = await bundleEngineIife();
  const trees = compiled.map((c) => ({
    minWidth: c.width,
    tree: JSON.parse(JSON.stringify(c.frame.widget)),
  }));
  const themeJson = JSON.parse(JSON.stringify(theme));
  for (const target of opts.targets) {
    const shell = emitShell(target, {
      appId: 'dev.rosetack.showcase', appName: 'RoseTack', version: '0.1.0',
      frame: primary.frame.bytes,
      viewport: { width: primaryWidth, height: opts.height, density: opts.density },
      frames: adaptive,
      sceneTrees: trees,
      theme: themeJson,
      engineJs: target === 'web' ? engineJs : undefined,
      // Every surface that can run the engine gets it: the same IIFE, the same trees, the
      // same theme.
      engineIife: target === 'mac' || target === 'ios' || target === 'weapp'
        || target === 'alipay' || target === 'qq' || target === 'android'
        || target === 'harmony' || target === 'harmony-pc'
        || target === 'win' || target === 'linux' || target === 'desktop'
        ? engineIife : undefined,
    });
    const dir = path.join(opts.out, target);
    for (const [rel, body] of Object.entries(shell.files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, 'utf8');
    }
    // Every shell ships the identical adaptive frame set.
    const assets = path.join(dir, 'assets');
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, 'frame.bin'), primary.frame.bytes);
    for (const a of adaptive) {
      fs.writeFileSync(path.join(assets, `frame-${a.minWidth}.bin`), a.frame);
      emittedFrames++;
    }
    shells.push({
      target, files: Object.keys(shell.files).length,
      entry: shell.entry, capabilities: capabilitiesOf(target).length,
    });
  }

  const builds: BuildResult[] = [];
  if (opts.build) {
    for (const target of opts.targets) {
      const r = buildTarget(target, opts.out, 'RoseTack');
      builds.push(r);
      if (!opts.json)
        console.log(`  build ${target.padEnd(12)} ${r.status.padEnd(7)} ${r.detail}`);
    }
  }

  const bench = opts.bench > 0
    ? benchFrame(sceneFor(opts.scene, theme, opts.width, opts.variant, opts.section), theme,
      { width: opts.width, height: opts.height, density: opts.density }, opts.bench)
    : null;
  const report = {
    ok: true, out: opts.out, hash: primary.frame.hash, theme: opts.theme,
    scene: opts.scene, preview: preview.renderer,
    viewport: { width: primaryWidth, height: primary.frame.display.height },
    nodes: primary.frame.scene.count, ops: primary.frame.display.count,
    bytes: primary.frame.bytes.length,
    breakpoints: uniqueWidths, framesEmitted: emittedFrames,
    shells, builds, bench,
  };
  if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    console.log(`roseui ${opts.scene} ${primary.frame.hash.slice(0, 12)}  ${primary.frame.scene.count} nodes -> ${primary.frame.display.count} ops -> ${primary.frame.bytes.length} bytes`);
    console.log(`  adaptive: ${uniqueWidths.join(' / ')} px, ${preview.renderer} preview`);
    for (const s of shells) console.log(`  ${s.target.padEnd(12)} ${String(s.files).padStart(3)} file(s)  ${s.capabilities} capability(ies)  ${s.entry}`);
    if (bench) console.log(`  bench: ${bench.framesPerSecond} frames/s, ${bench.msPerFrame} ms/frame, ${bench.savedPercent}% repaint saved`);
  }
}
