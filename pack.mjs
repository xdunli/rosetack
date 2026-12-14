/**
 * pack.mjs - build the PUBLISHED package: the CLI and its library entries as
 * ESM bundles, so `npm i -g rosetack` needs nothing but Node.
 *
 * Why a script and not a shell one-liner: the bin needs a shebang, and '#'
 * is a comment character in two of the three shells npm might run a script
 * through. esbuild's JS API takes it as data instead of as shell text.
 *
 * ONE build, not thirteen: every entry used to be bundled on its own, so the
 * compiler and the emitters were copied into four and two bundles respectively
 * - 52% of the tarball was the same code shipped twice. `splitting: true` with
 * named entries emits the shared modules once, as chunks beside the entries.
 *
 * The chunks MUST stay in dist-cli/ itself, never a subdirectory: every bundle
 * resolves `src/runtime`, the version stamp and the templates relative to its
 * own file location (dist-cli/x.mjs -> ../src). One directory deeper and all of
 * them point at dist-cli/src, which does not exist.
 *
 * esbuild stays EXTERNAL: the compiler drives it at build time (it bundles the
 * app), and its platform binary resolves relative to its own package -
 * bundling it here would break that. It is a runtime dependency for exactly
 * this reason.
 *
 * The bundles resolve two things relative to themselves (src/runtime for the
 * app's bundles, package.json for the version banner), so src/ ships in the
 * tarball beside dist-cli/ - see "files" in package.json.
 */
import { build } from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';

const OUT = 'dist-cli';
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// The .d.ts files ship verbatim ("files" in package.json) and esbuild never reads them, so a
// triple-slash directive that lost a slash - `// / <reference lib="dom" />` - silently degrades
// into a plain comment: downstream projects then lose lib.dom / @types/node and get
// "Cannot find name 'HTMLElement'" inside our own declarations. Nothing else here would notice.
for (const file of fs.readdirSync('src/types').filter((name) => name.endsWith('.d.ts'))) {
  const lines = fs.readFileSync(`src/types/${file}`, 'utf8').split('\n');
  const at = lines.findIndex((line) => /^\/\/\s+\/\s*<reference/.test(line));
  if (at !== -1) {
    console.error(
      `\npack failed: src/types/${file}:${at + 1} is a commented-out directive:\n` +
      `  ${lines[at].trim()}\n` +
      `  Fix: one directive per line, three slashes - /// <reference lib="dom" />\n` +
      ` Re-pack after fixing.`);
    process.exit(1);
  }
}

// An object, not an array: the key IS the published file name, and every entry
// shares one module graph.
const entries = {
  rosetack: 'src/cli/index.ts',
  edge: 'src/cli/edge.ts',
  test: 'src/cli/test.ts',
  'http-client': 'src/cli/http-client.ts',
  content: 'src/cli/content-schema.ts',
  runtime: 'src/runtime/index.ts',
  workspace: 'src/runtime/workspace.ts',
  data: 'src/data/index.ts',
  compiler: 'src/compiler/index.ts',
  export: 'src/export/index.ts',
  pqc: 'src/pqc/index.ts',
  webpush: 'src/webpush.ts',
  roseui: 'src/roseui/index.ts',
};

try {
  await build({
    entryPoints: entries,
    outdir: OUT,
    bundle: true,
    // The whole point: one copy of the compiler, the emitters and the runtime,
    // as chunks every entry imports.
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    external: ['esbuild'],
    minify: true,
    // esbuild's default for a type:module package is .js; every consumer here
    // imports .mjs (the bin, the exports map, the tarball's own docs).
    outExtension: { '.js': '.mjs' },
    // Flat, always: see the header - a chunk in a subdirectory breaks the
    // ../src lookups every bundle does.
    chunkNames: 'chunk-[hash]',
    logLevel: 'warning',
  });
} catch (err) {
  // An unbalanced template literal (a stray backtick in a `///` comment inside a
  // generated-code template) surfaces as "Unexpected end of file" hundreds of lines from
  // the real cause, so name the file esbuild pointed at.
  const lines = (err?.errors ?? []).map((e) => `  ${e.location ? `${e.location.file}:${e.location.line}:${e.location.column} ` : ''}${e.text}`);
  console.error(`\npack failed:\n${lines.join('\n') || `  ${err?.message ?? err}`}`);
  process.exit(1);
}

// Post-build, one file at a time. A banner would stamp the shebang onto every
// chunk as well, and a chunk is never executed.
const bin = path.join(OUT, 'rosetack.mjs');
{
  const text = fs.readFileSync(bin, 'utf8');
  if (!text.startsWith('#!')) fs.writeFileSync(bin, '#!/usr/bin/env node\n' + text, 'utf8');
  // The CLI entry is the published `bin` - esbuild writes 0644, so a fresh pack left
  // `node_modules/.bin/rosetack` unrunnable ("permission denied") until someone noticed.
  fs.chmodSync(bin, 0o755);
}

// esbuild's minifier silently drops the backslash from `\w` inside a character class that
// ALSO contains `$` when it appears in a `new RegExp(\`...\`)` template literal. The damaged
// class can now land in any chunk, so every output file is scanned, not just each entry.
{
  const damaged = fs.readdirSync(OUT).filter((name) => {
    const file = path.join(OUT, name);
    return fs.statSync(file).isFile() && name.endsWith('.mjs') && /\[w\$\]/.test(fs.readFileSync(file, 'utf8'));
  });
  if (damaged.length) {
    console.error(
      `\npack failed: ${damaged.join(', ')} contains [w$] - esbuild minified a [\\w$] class.\n` +
      `  Fix: in src/export/*.ts, inside new RegExp(\`...\`) template literals,\n` +
      `  spell \\w explicitly as 0-9A-Za-z_ when the class also contains $.\n` +
      ` Re-pack after fixing.`);
    process.exit(1);
  }
}

const outputs = fs.readdirSync(OUT)
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => ({ name, size: fs.statSync(path.join(OUT, name)).size }))
  .sort((a, b) => b.size - a.size);
for (const { name, size } of outputs) {
  const chunk = name.startsWith('chunk-');
  const entry = Object.keys(entries).find((key) => `${key}.mjs` === name);
  console.log(`packed ${path.join(OUT, name).padEnd(30)} ${(size / 1024).toFixed(1).padStart(7)} KB  ${chunk ? '<- shared chunk' : `<- ${entry ? entries[entry] : ''}`}`);
}
const total = outputs.reduce((n, out) => n + out.size, 0);
console.log(`\n${Object.keys(entries).length} entries + ${outputs.length - Object.keys(entries).length} shared chunk(s) in ${OUT}/, ${(total / 1024 / 1024).toFixed(2)} MB of JS`);
// The rust-* emitters emit these hand-written Rust runtime shims by reading them from disk
// at export time (they are Rust source, not TS, so esbuild cannot bundle them).
for (const shim of ['rustz-runtime.rs', 'rustz-ops.rs', 'rust-desktop-main.rs', 'rustui-runtime.rs', 'rustz-web.rs', 'dovcore-rules.rs']) {
  const dest = `${OUT}/${shim}`;
  fs.copyFileSync(`src/export/${shim}`, dest);
  console.log(`packed ${dest.padEnd(30)} ${(fs.statSync(dest).size / 1024).toFixed(1).padStart(7)} KB  <- src/export/${shim}`);
}
console.log(`\nthe tarball also ships src/ (the runtime source the compiler feeds esbuild), deploy/, and the docs`);