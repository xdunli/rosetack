/**
 * compile-cache.mts - the persistent compile memo is a cache only when a hit is exactly a
 * recompile.
 *
 * buildProject memoizes every compiled .rose file in .rosetack/cache/compile: one JSON entry
 * per memo key, stamped with the compiler fingerprint. This witness builds a tiny project
 * several times in ONE process, clearing the in-process memo between builds so a hit can
 * only come from the disk, and reports what each build did:
 *  - an unchanged rebuild hits every entry and the compiled bytes do not move
 *  - an edited page misses (mtime/size are in the key) and the new text is compiled
 *  - an edited plugin transform misses (the plugin fingerprint is in the key)
 *  - an edited public/ asset misses (the public fingerprint is in the key)
 *  - a corrupted entry is ignored, rebuilt and replaced by valid JSON
 *  - cache:false and ROSETACK_NO_COMPILE_CACHE=1 write nothing
 *
 * Run from tests/test-cli.mjs:
 *   npx tsx tests/compile-cache.mts <scratch-dir>
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildProject, __compileCacheStats, __clearCompileMemo } from '../src/compiler/index.ts';
import { rmTree } from './cleanup.mjs';

const scratch = process.argv[2];
if (!scratch) {
  console.error('usage: compile-cache.mts <scratch-dir>');
  process.exit(2);
}
const project = path.join(scratch, 'project');
const out = path.join(scratch, 'dist');
const cacheDir = path.join(scratch, 'cache');
rmTree(project);
rmTree(cacheDir);
fs.mkdirSync(path.join(project, 'src', 'pages'), { recursive: true });
fs.mkdirSync(path.join(project, 'public'), { recursive: true });
// The config is imported as ESM; outside this repo's package.json the nearest one decides.
fs.writeFileSync(path.join(project, 'package.json'), '{"type":"module"}\n');
const page = path.join(project, 'src', 'pages', 'index.rose');
const about = path.join(project, 'src', 'pages', 'about.rose');
const config = path.join(project, 'rosetack.config.js');
const asset = path.join(project, 'public', 'note.txt');
fs.writeFileSync(about, '<p>about</p>\n');
fs.writeFileSync(asset, 'asset one\n');
fs.writeFileSync(page, '<p>hello one</p>\n');
fs.writeFileSync(config, 'export default [];\n');

// The compiled module bytes of the last build: a hit that returned anything but the stored
// compile would move them.
const compiledBytes = (): string => {
  const base = path.join(project, '.rosetack-build');
  const dir = fs.readdirSync(base).find((d) => d.startsWith(`${process.pid}-`));
  const files = fs.readdirSync(path.join(base, dir!))
    .filter((f) => /^comp-\d+\.(?:ssr|client)\.js$/.test(f)).sort();
  return files.map((f) => `${f}\n${fs.readFileSync(path.join(base, dir!, f), 'utf8')}`).join('\n');
};
const build = async (opts: { cache?: boolean } = {}) => {
  // A new process starts with an empty memo: the disk is the only thing that carries over.
  __clearCompileMemo();
  const started = Date.now();
  await buildProject(project, out, { minify: false, cacheDir, ...opts });
  return { ms: Date.now() - started, ...__compileCacheStats() };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pluginConfig = (marker: string) =>
  `export default [{ name: 'probe', capabilities: ['compiler:transform'], transform(code) { return code.replace('<p>', '<p data-probe="${marker}">'); } }];\n`;
const entries = (): Array<Record<string, any>> =>
  fs.readdirSync(cacheDir).map((name) => JSON.parse(fs.readFileSync(path.join(cacheDir, name), 'utf-8')));

const first = await build();
const bytesFirst = compiledBytes();
const second = await build();
const bytesSecond = compiledBytes();
const entryList = entries();

fs.writeFileSync(page, '<p>hello two, longer</p>\n');
const afterSource = await build();
const sourceCompiled = compiledBytes().includes('hello two, longer');

fs.writeFileSync(config, pluginConfig('v1'));
await sleep(10); // the config import is cache-busted by Date.now(): keep the URLs distinct
const pluginV1 = await build();
const pluginV1Compiled = compiledBytes().includes('data-probe=\\"v1\\"');
const pluginHit = await build();
fs.writeFileSync(config, pluginConfig('v2'));
await sleep(10);
const pluginV2 = await build();
const pluginV2Compiled = compiledBytes().includes('data-probe=\\"v2\\"');

fs.writeFileSync(asset, 'asset two, longer\n');
const afterPublic = await build();

// Corrupt every entry: a half-written or foreign file must be a miss, never a wrong hit.
// Start from a dir holding only the current keys (older compiler/plugin keys are dead
// weight that no build looks up again).
fs.rmSync(cacheDir, { recursive: true, force: true });
await build();
for (const name of fs.readdirSync(cacheDir)) fs.writeFileSync(path.join(cacheDir, name), '{"v":1,"compiler":');
const afterCorrupt = await build();
const rewrittenValid = entries().every((e) =>
  e.v === 1 && typeof e.compiler === 'string' && typeof e.key === 'string' && typeof e.code?.ssr === 'string');

const entriesBeforeOff = fs.readdirSync(cacheDir).length;
const off = await build({ cache: false });
process.env.ROSETACK_NO_COMPILE_CACHE = '1';
const envOff = await build();
delete process.env.ROSETACK_NO_COMPILE_CACHE;
const offUntouched = fs.readdirSync(cacheDir).length === entriesBeforeOff;

process.stdout.write(`${JSON.stringify({
  firstWrites: first.writes,
  secondHits: second.hits,
  secondMisses: second.misses,
  secondWrites: second.writes,
  sameBytes: bytesFirst === bytesSecond && bytesFirst.length > 0,
  entryShape: entryList.length >= 2 && entryList.every((e) => e.v === 1 && /^rosetack@/.test(e.compiler) && (e.key.includes('index.rose') || e.key.includes('about.rose'))),
  afterSourceHits: afterSource.hits,
  afterSourceMisses: afterSource.misses,
  sourceCompiled,
  pluginV1Misses: pluginV1.misses,
  pluginV1Compiled,
  pluginHitHits: pluginHit.hits,
  pluginV2Misses: pluginV2.misses,
  pluginV2Compiled,
  afterPublicHits: afterPublic.hits,
  afterPublicMisses: afterPublic.misses,
  corruptHits: afterCorrupt.hits,
  corruptMisses: afterCorrupt.misses,
  rewrittenValid,
  offDir: off.dir,
  offWrites: off.writes,
  envOffDir: envOff.dir,
  offUntouched,
  firstMs: first.ms,
  secondMs: second.ms,
})}\n`);
process.exit(0);
