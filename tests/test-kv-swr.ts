/**
 * Stale-while-revalidate answers for `$kv`.
 *
 * A memo whose TTL just ran out used to make EVERY concurrent reader wait on
 * the recompute: `kv.get` deleted the expired entry, so the next N requests all
 * missed and joined the same slow compute. The store now keeps the expired
 * value, `$kv` answers with it at once and ONE background recompute refreshes
 * the entry, so a hot key never stalls a response on its own refresh.
 *
 * This suite drives the real bundle (build + import) and proves:
 *   1. a cold key computes once and caches it;
 *   2. an expired key answers immediately with the stale value, and the single
 *      background refresh starts once - not once per reader;
 *   3. after the refresh settles the new value is served;
 *   4. `{ fresh: true }` waits for the recompute instead of serving stale;
 *   5. a failing refresh keeps the stale value serving and does not poison the
 *      cache or leave the key permanently inflight;
 *   6. a cold key's concurrent readers still share ONE compute (the in-flight
 *      merge is unchanged), and `kv.has` still reports expiry.
 *
 * Run: npx tsx tests/test-kv-swr.ts   (from the repo root)
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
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

const dir = mkdtempSync(join(tmpdir(), 'rosetack-kv-swr-'));
mkdirSync(join(dir, 'src', 'pages'), { recursive: true });
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'kv-swr', private: true, type: 'module' }));
writeFileSync(join(dir, 'src', 'pages', 'index.rose'), `<script>
  let demo = $kv(() => 0, 60);
</script>
<h1>kv swr</h1>
`);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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
  const kv = mod.kv;
  const memo = mod.$kv;

  // 1. cold key: one compute, cached.
  {
    let computes = 0;
    const value = await memo('cold', () => { computes++; return 'first'; }, 1);
    assert(value === 'first' && computes === 1, 'a cold key computes once and returns the value');
    assert(kv.peek('cold')?.v === 'first', 'the cold compute is cached');
    assert(kv.has('cold') === true, 'a fresh entry reports has() true');
  }

  // 2. expired entry answers immediately; ONE refresh for many readers.
  {
    await sleep(1100);
    let computes = 0;
    const slow = async (): Promise<string> => { computes++; await sleep(60); return 'second-' + computes; };
    const t0 = Date.now();
    const stale = await memo('cold', slow, 1);
    const elapsed = Date.now() - t0;
    assert(stale === 'first', `an expired key answers with its stale value (got ${String(stale)})`);
    assert(elapsed < 40, `the stale answer did not wait on the recompute (${elapsed}ms)`);
    // Two more readers while the refresh runs must not start another compute.
    const [a, b] = await Promise.all([memo('cold', slow, 1), memo('cold', slow, 1)]);
    assert(a === 'first' && b === 'first', 'readers during the refresh keep serving the stale value');
    await sleep(120);
    assert(computes === 1, `many stale readers started ONE background recompute (got ${computes})`);
  }

  // 3. the refreshed value is served once the background compute settled.
  {
    const now = await memo('cold', async () => 'should-not-run', 60);
    assert(now === 'second-1', `the refresh replaced the stale value (got ${String(now)})`);
  }

  // 4. fresh: true waits for the recompute.
  {
    await sleep(1100);
    const value = await memo('cold', async () => { await sleep(40); return 'forced'; }, 60, { fresh: true });
    assert(value === 'forced', 'fresh: true waits for the recompute instead of serving stale');
    assert(kv.get('cold') === 'forced', 'the forced recompute updated the cache');
  }

  // 5. a failing refresh keeps the stale value and frees the key.
  {
    await memo('boom', async () => 'seed', 1);
    await sleep(1100);
    let attempts = 0;
    const boom = async (): Promise<string> => { attempts++; throw new Error('upstream down'); };
    const stale = await memo('boom', boom, 1);
    assert(stale === 'seed', 'a stale read answers before the failing refresh runs');
    await sleep(80);
    assert(attempts === 1, `the failing refresh ran once (got ${attempts})`);
    assert(kv.peek('boom')?.v === 'seed', 'a failed refresh left the stale value in place');
    // The key must not stay inflight: a later read still reaches the store.
    let recovered = 0;
    const value = await memo('boom', async () => { recovered++; return 'recovered'; }, 60, { fresh: true });
    assert(value === 'recovered' && recovered === 1, 'the key is not stuck inflight after a failed refresh');
  }

  // 6. a cold key's concurrent readers still share one compute.
  {
    let computes = 0;
    const slow = async (): Promise<string> => { computes++; await sleep(25); return 'merged'; };
    const [a, b, c] = await Promise.all([memo('herd', slow), memo('herd', slow), memo('herd', slow)]);
    assert(a === 'merged' && b === 'merged' && c === 'merged', 'three cold readers all get the computed value');
    assert(computes === 1, `three cold readers shared ONE compute (got ${computes})`);
  }

  // 7. kv.has reports expiry, kv.get still answers the stale value.
  {
    kv.set('ttl', 'v', 1);
    assert(kv.has('ttl') === true, 'a fresh key has() true');
    await sleep(1100);
    assert(kv.has('ttl') === false, 'an expired key has() false');
    assert(kv.peek('ttl')?.v === 'v', 'an expired key still keeps its stale value for peek');
    kv.del('ttl');
    assert(kv.get('ttl') === undefined && kv.peek('ttl') === undefined, 'del() removes the entry entirely');
  }

  console.log(`\nAll kv stale-while-revalidate checks passed - ${checks} assertions.`);
} finally {
  cleanupTmp(dir, 'rosetack-kv-swr');
}
