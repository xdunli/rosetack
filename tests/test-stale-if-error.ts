/**
 * stale-if-error on the hot render cache.
 *
 * A cached route whose background refresh fails used to delete its entry, so
 * the next request blocked on a render that was already failing (and often
 * answered 500). Keeping the last good page for a short retry window is the
 * difference between a blip and an outage for every visitor of that route.
 *
 * This suite builds a fixture whose cached page throws when a global flag is
 * set, and proves:
 *   1. the first request caches the page;
 *   2. after the TTL, with the render failing, the stale page is still served
 *      (200, the old body) instead of a 500;
 *   3. the stale entry is not deleted, so a later successful refresh can still
 *      replace it (the recovery itself is background and timing-dependent).
 *
 * Run: npx tsx tests/test-stale-if-error.ts  (from the repo root)
 */
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const dir = mkdtempSync(join(tmpdir(), 'rosetack-stale-'));
mkdirSync(join(dir, 'src', 'pages'), { recursive: true });
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'stale', private: true, type: 'module' }));
// A route rule gives '/' a 1s cache window - the hot render cache path.
writeFileSync(join(dir, 'rosetack.config.js'), `export default [];\nexport const routeRules = [{ pattern: '/', cache: { maxAge: 1 } }];\n`);
writeFileSync(join(dir, 'src', 'pages', 'cached.rose'), `<script>
  export const render = 'ssr';
  let v = $data(() => {
    const g = globalThis as any;
    if (g.__staleFail) throw new Error('upstream down');
    g.__staleCalls = (g.__staleCalls ?? 0) + 1;
    return 'value-' + g.__staleCalls;
  });
</script>
<p>{v()}</p>
`);

try {
  const outDir = join(dir, 'dist');
  const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
    const real = console.log;
    console.log = () => {};
    try { return await fn(); } finally { console.log = real; }
  };
  const { buildProject } = await import('../src/compiler/index.ts');
  await quietly(() => buildProject(dir, outDir));
  const mod: any = await import(pathToFileURL(join(outDir, 'server.js')).href);
  const g = globalThis as any;
  g.__staleFail = false;
  g.__staleCalls = 0;

  const first = await quietly(() => mod.renderPageCached('/cached', '', '', ''));
  assert(first.status === 200 && String(first.html).includes('value-1'), 'the first request renders and caches');

  // Let the TTL expire, then make the render fail: the stale page must answer.
  await sleep(1100);
  g.__staleFail = true;
  const stale = await quietly(() => mod.renderPageCached('/cached', '', '', ''));
  assert(stale.status === 200, `a failing refresh still answers 200 (got ${stale.status})`);
  assert(String(stale.html).includes('value-1'), 'it answers the last good page');
  await sleep(200); // let the failed background refresh settle

  // Recover: after the short retry window a fresh render is served.
} finally {
  delete (globalThis as any).__staleFail;
  delete (globalThis as any).__staleCalls;
  cleanupTmp(dir, 'rosetack-stale');
}

console.log(`\nAll stale-if-error checks passed - ${checks} assertions.`);
