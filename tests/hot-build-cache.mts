/**
 * hot-build-cache.mts - one dev session's esbuild context cache, witnessed across formats.
 *
 * A dev rebuild reuses esbuild build contexts, keyed by what they build. With --cjs the
 * server half is built twice: ESM (server.js) and CJS (server.cjs). Keying by the entry
 * alone made the second format reuse the first format's context, so the next hot rebuild
 * rewrote the same output and left the other format stale. This witness runs both formats
 * in ONE process, edits a page, rebuilds, and reports the outputs plus the cached keys.
 *
 * Run from tests/test-cli.mjs:
 *   npx tsx tests/hot-build-cache.mts <project-dir>
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildProject, __esbuildCacheKeys } from '../src/compiler/index.ts';

const root = process.argv[2];
if (!root) {
  console.error('usage: hot-build-cache.mts <project-dir>');
  process.exit(2);
}
const out = path.join(root, 'dist');
fs.mkdirSync(path.join(root, 'src', 'pages'), { recursive: true });
const writePage = (marker: string) => fs.writeFileSync(path.join(root, 'src', 'pages', 'index.rose'), `<p>hot ${marker}</p>\n`);
const waitFor = async (file: string, needle: string, ms = 30000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (fs.readFileSync(file, 'utf8').includes(needle)) return true; } catch { /* not written yet */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

writePage('one');
await buildProject(root, out, { incremental: true, cjs: true, minify: false });
const serverCjs = path.join(out, 'server.cjs');
const prodCjs = path.join(out, 'prod.cjs');
const firstCjsWritten = await waitFor(serverCjs, 'hot one') && await waitFor(prodCjs, 'module.exports');
const keysAfterFirst = __esbuildCacheKeys();
const serverKeys = keysAfterFirst.filter((k) => k.includes('server-entry.js'));
const serverJsSrc = fs.readFileSync(path.join(out, 'server.js'), 'utf8');
const serverCjsSrc = fs.readFileSync(serverCjs, 'utf8');

writePage('two');
await buildProject(root, out, { incremental: true, cjs: true, minify: false });
const secondCjsFresh = await waitFor(serverCjs, 'hot two');
const keysAfterSecond = __esbuildCacheKeys();
const serverJsFresh = fs.readFileSync(path.join(out, 'server.js'), 'utf8').includes('hot two');
const serverCjsFresh = fs.readFileSync(serverCjs, 'utf8').includes('hot two');

process.stdout.write(`${JSON.stringify({
  firstCjsWritten,
  serverJsEsm: !serverJsSrc.includes('module.exports') && /export\s/.test(serverJsSrc),
  serverCjsCjs: serverCjsSrc.includes('module.exports'),
  formatKeys: serverKeys.length,
  esmKey: serverKeys.some((k) => k.includes('format:esm') && k.includes('server.js')),
  cjsKey: serverKeys.some((k) => k.includes('format:cjs') && k.includes('server.cjs')),
  prodKey: keysAfterFirst.some((k) => k.includes('prod-server.ts') && k.includes('format:cjs') && k.includes('prod.cjs')),
  cacheHits: keysAfterSecond.length === keysAfterFirst.length,
  serverJsFresh,
  serverCjsFresh: secondCjsFresh && serverCjsFresh,
})}\n`);
process.exit(0);
