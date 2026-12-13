/**
 * Same-request coalescing: one render per key, failures never replay, and a
 * cache invalidation never hands a new request the pre-invalidation bytes.
 *
 * Two halves:
 *   1. the registry itself (deterministic unit checks): coalescing, failure
 *      isolation, retry-after-failure, different keys in parallel, the timeout
 *      measured from the render's start, generation-scoped joining, and the
 *      abandoned-task scope (must not write back);
 *   2. a real production server (dist/prod.mjs) driving a burst of identical
 *      cold requests: N requests, one render; the same around a revalidation;
 *      a failing route's burst all gets 500 and the next request succeeds; and a
 *      timeout route whose abandoned render never becomes a cache HIT.
 *
 * Run: npx tsx tests/test-coalesce.ts
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProject } from '../src/compiler/index.ts';
import { cleanupTmp } from './cleanup.mjs';
import { KeyedInflight, coalesceTimeout, isCoalesceTimeout } from '../src/cli/coalesce.ts';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) { console.error(`FAIL: ${what}`); process.exit(1); }
  console.log(`ok - ${what}`);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// == 1. the registry ========================================================
{
  const inflight = new KeyedInflight<number>();
  let calls = 0;
  const work = async (): Promise<number> => { calls++; await sleep(30); return 42; };
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => inflight.run('k', work)));
  assert(calls === 1, `five concurrent callers render once (${calls} renders)`);
  assert(results.every((v) => v === 42), 'every waiter sees the one result');
  const stats = inflight.stats();
  assert(stats.renders === 1 && stats.coalesced === 4 && stats.failures === 0 && stats.timeouts === 0,
    `the stats count one render and four joins (${stats.renders}/${stats.coalesced})`);
  assert(inflight.size === 0, 'the slot is released when the render settles');
}

{
  const inflight = new KeyedInflight<number>();
  let calls = 0;
  const failing = async (): Promise<number> => { calls++; await sleep(10); throw new Error('boom'); };
  const outcomes = await Promise.allSettled([1, 2, 3].map(() => inflight.run('bad', failing)));
  assert(calls === 1 && outcomes.every((o) => o.status === 'rejected'),
    'a failure reaches every waiter, not just the first');
  assert(inflight.size === 0, 'a failed render leaves no slot behind');
  assert(inflight.stats().failures === 1, 'a failed render is counted once');
  const retried = await inflight.run('bad', async () => { calls++; return 7; });
  assert(retried === 7 && calls === 2, 'the next request after a failure retries');
}

{
  const inflight = new KeyedInflight<number>();
  let n = 0;
  await Promise.all([
    inflight.run('a', async () => { n++; await sleep(20); return 1; }),
    inflight.run('b', async () => { n++; await sleep(20); return 2; }),
  ]);
  assert(n === 2, 'different keys render in parallel and never merge');
}

{
  // The bound belongs to the render, not the waiter: a request that joins late
  // waits only the remaining budget, not a fresh timeout.
  const inflight = new KeyedInflight<number>({ timeoutMs: 250 });
  const startedAt = Date.now();
  let released!: () => void;
  const gate = new Promise<void>((resolve) => { released = resolve; });
  const owner = inflight.run('late', async () => { await gate; return 1; });
  await sleep(160);
  const joiner = inflight.run('late', async () => 2);
  const outcomes = await Promise.allSettled([owner, joiner]);
  const elapsed = Date.now() - startedAt;
  assert(outcomes.every((o) => o.status === 'rejected'), 'both the owner and the late joiner are abandoned past the deadline');
  assert(elapsed < 400, `the late joiner does not restart the clock (waited ${elapsed}ms for a 250ms bound)`);
  released();
  await sleep(10);
}

{
  const inflight = new KeyedInflight<number>({ timeoutMs: 20 });
  let abandonedFinished = 0;
  let abandonedSeenByTask = false;
  const outcomes = await Promise.allSettled([1, 2].map(() => inflight.run('slow', async (scope) => {
    await sleep(80);
    abandonedFinished++;
    abandonedSeenByTask = abandonedSeenByTask || scope.wasAbandoned();
    return 1;
  })));
  assert(outcomes.every((o) => o.status === 'rejected' && isCoalesceTimeout(o.reason)),
    'a waiter stops waiting on a render that passes the timeout, with the timeout error');
  assert(inflight.size === 0, 'the timed-out entry is cleared at once (not at settle)');
  let afterDeadline = 0;
  const immediately = inflight.run('slow', async () => { afterDeadline++; return 9; });
  assert((await immediately) === 9 && afterDeadline === 1,
    'a request after the deadline starts a fresh render instead of joining the abandoned one');
  await sleep(120);
  assert(abandonedFinished === 1, 'the abandoned render still finishes once (it must not be duplicated)');
  assert(abandonedSeenByTask, 'the abandoned task sees wasAbandoned() so it cannot write its result back');
  assert(inflight.stats().timeouts === 2, 'every waiter that gave up is counted as a timeout');
}

{
  // Generation-scoped joining: a request that saw an invalidation never rides a
  // render started before it. The old render may still finish.
  const inflight = new KeyedInflight<number>();
  let oldValue = 0;
  const old = inflight.run('gen', async () => { await sleep(40); oldValue = 1; return 'old'; }, { generation: 'epoch:1' });
  await sleep(10);
  let joined = false;
  const fresh = inflight.run('gen', async () => { joined = true; await sleep(10); return 'fresh'; }, { generation: 'epoch:2' });
  const [a, b] = await Promise.all([old, fresh]);
  assert(a === 'old' && b === 'fresh', 'a newer generation renders its own copy instead of riding the old one');
  assert(joined, 'the newer-generation task actually ran');
  assert(oldValue === 1, 'the old task still completed its own work');
  assert(inflight.size === 0, 'both generations released their slots');
}

{
  // A same-generation join still coalesces (the generation only partitions).
  const inflight = new KeyedInflight<string>();
  let calls = 0;
  const [a, b] = await Promise.all([
    inflight.run('same', async () => { calls++; await sleep(20); return 'one'; }, { generation: 7 }),
    inflight.run('same', async () => { calls++; return 'two'; }, { generation: 7 }),
  ]);
  assert(a === 'one' && b === 'one' && calls === 1, 'requests in the same generation still coalesce');
}

{
  // runWithOwner: a joiner learns it does not own the task, so a private
  // result (a session cookie, a nonce) can never be replayed to it.
  const inflight = new KeyedInflight<string>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const owner = inflight.runWithOwner('own', async () => { await gate; return 'private'; });
  const joiner = inflight.runWithOwner('own', async () => 'own copy');
  assert(owner.owner === true && joiner.owner === false, 'only the creator is the owner of an in-flight task');
  release();
  assert((await owner.promise) === 'private' && (await joiner.promise) === 'private',
    'the joiner rides the owner result and uses its ownership flag to decide what to replay');
}

{
  // 0 means "no bound" (background revalidation must not be abandoned).
  const inflight = new KeyedInflight<number>({ timeoutMs: 0 });
  assert((await inflight.run('bg', async () => { await sleep(10); return 3; })) === 3,
    'timeoutMs: 0 keeps a background render unbounded');
}

assert(coalesceTimeout('1200') === 1200, 'the waiter bound is configurable');
assert(coalesceTimeout('0') === 0, '0 disables the waiter bound');
assert(coalesceTimeout('nonsense') === 30_000, 'an invalid bound falls back to the 30 s default');
assert(coalesceTimeout('') === 30_000, 'an empty bound falls back to the 30 s default');

// == 2. the production server ==============================================
const app = mkdtempSync(join(tmpdir(), 'rosetack-coalesce-'));
try {
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'coalesce-app', private: true, type: 'module' }));
  mkdirSync(join(app, 'src', 'pages', 'p'), { recursive: true });
  writeFileSync(join(app, 'src', 'pages', 'index.rose'), '<h1>home</h1>\n');
  // A per-request route (getContext keeps it unbaked and out of the boot warm
  // list, because its pattern carries a ':'). $query is not read: the coalescing
  // key adds the query, the hot cache keeps dropping it on purpose.
  writeFileSync(join(app, 'src', 'pages', 'p', '[id].rose'), `<script>
  export const renders = { n: 0 };
  export const hangs = { n: 0 };
  // Public so the hot cache may fill: the no-cache default would refuse storage.
  export const headers = { 'cache-control': 'public, max-age=60' };
  let id = $state('ok');
  let value = $data(async () => {
    getContext().touched = true;
    const mode = id();
    if (mode === 'hang') {
      hangs.n += 1;
      const n = hangs.n;
      // Only the FIRST hang render is slow (2s, past the 1.2s bound): a later
      // request must start a fresh, fast render, not inherit the abandoned one.
      if (n === 1) await new Promise((r) => setTimeout(r, 2000));
      return 'hang #' + n;
    }
    if (mode === 'fast') {
      renders.n += 1;
      return 'fast #' + renders.n;
    }
    renders.n += 1;
    const n = renders.n;
    await new Promise((r) => setTimeout(r, 400));
    return 'render #' + n;
  });
</script>
<h1>p</h1>
<p>{value()}</p>
`);

  // A failing route whose FIRST render (200ms) fails: the burst overlaps, so one
  // shared task rejects every waiter; the request after the failure re-renders.
  writeFileSync(join(app, 'src', 'pages', 'flaky.rose'), `<script>
  export const calls = { n: 0 };
  export const headers = { 'cache-control': 'public, max-age=60' };
  let value = $data(async () => {
    calls.n += 1;
    const n = calls.n;
    await new Promise((r) => setTimeout(r, 200));
    if (n === 1) throw new Error('first render fails');
    return 'ok #' + n;
  });
</script>
<h1>flaky</h1>
<p>{value()}</p>
`);

  writeFileSync(join(app, 'src', 'pages', 'moving.rose'), `<script>
  export const hangs = { n: 0 };
  export const headers = { 'cache-control': 'public, max-age=60' };
  let value = $data(async () => {
    hangs.n += 1;
    const n = hangs.n;
    // Only the FIRST render is slow (2s, past the 1.2s bound): after the
    // deadline a fresh, fast render must run - never the abandoned bytes.
    if (n === 1) await new Promise((r) => setTimeout(r, 2000));
    return 'moving #' + n;
  });
</script>
<h1>moving</h1>
<p>{value()}</p>
`);

  const out = join(app, 'dist');
  await buildProject(app, out, { quiet: true, cache: false });

  const freePort = (): Promise<number> => new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
  const port = await freePort();
  const token = 'coalesce-token';
  const child: ChildProcess = spawn(process.execPath, [join(out, 'prod.mjs')], {
    cwd: app,
    env: {
      ...process.env,
      PORT: String(port),
      ROSETACK_REVALIDATE_TOKEN: token,
      ROSETACK_COALESCE_TIMEOUT_MS: '1200',
      ROSETACK_COALESCE_LOG: '1',
      ROSETACK_CACHE_HEADER: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.setEncoding('utf8').on('data', (c) => { log += c; });
  child.stderr?.setEncoding('utf8').on('data', (c) => { log += c; });
  const base = `http://127.0.0.1:${port}`;
  const get = async (p: string): Promise<{ status: number; body: string; cache: string | null; age: string | null }> => {
    const res = await fetch(base + p);
    return { status: res.status, body: await res.text(), cache: res.headers.get('x-rosetack-cache'), age: res.headers.get('age'), rid: res.headers.get('x-request-id') };
  };
  const post = (body: unknown): Promise<Response> =>
    fetch(base + '/__rosetack/revalidate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rosetack-token': token },
      body: JSON.stringify(body),
    });

  try {
    let up = false;
    for (let i = 0; i < 300 && !up; i++) {
      try { up = (await get('/')).status === 200; } catch { await sleep(100); }
    }
    assert(up, 'the production server boots from dist/prod.mjs');
    if (!up) console.error(log.slice(-2000));

    // --- 1. a cold burst: N identical requests, one render -------------------
    const burst = await Promise.all(Array.from({ length: 5 }, () => get('/p/ok')));
    assert(burst.every((r) => r.status === 200), 'every request in the burst answers 200');
    assert(burst.every((r) => r.body.includes('render #1')), 'all five bodies come from the one cold render (#1)');
    assert(new Set(burst.map((r) => r.body)).size === 1, 'every waiter receives the same bytes');
    assert(/coalesce join/.test(log), 'the opt-in log reports coalesced hits');
    const afterBurst = await get('/p/ok');
    assert(afterBurst.cache === 'HIT' && afterBurst.body.includes('render #1'),
      'the owner filled the hot cache from the coalesced render');
    assert(afterBurst.age !== null && Number(afterBurst.age) >= 0,
      `a hot-cache hit reports Age for shared caches (got ${afterBurst.age})`);
    assert(typeof (afterBurst as any).rid === 'string' && (afterBurst as any).rid.length > 0,
      'the production server echoes an X-Request-Id');

    // --- 2. revalidation while a render is in flight -------------------------
    // Clear, start a slow render, invalidate mid-render, then ask again: the new
    // request must not ride the pre-invalidation in-flight render.
    await post({ path: '/p/ok' });
    const oldReq = get('/p/ok');
    await sleep(120);
    const invalidated = await post({ path: '/p/ok' });
    assert(invalidated.status === 200, 'the revalidate endpoint answers 200 mid-render');
    const newReq = get('/p/ok');
    const [oldRes, newRes] = await Promise.all([oldReq, newReq]);
    assert(oldRes.status === 200, 'the pre-invalidation request still receives its own render');
    assert(newRes.status === 200 && newRes.body.includes('render #3'),
      `the post-invalidation request renders fresh bytes, not the old in-flight result (${/render #\d+/.exec(newRes.body)?.[0]})`);
    assert(oldRes.body.includes('render #2'), 'the old in-flight render is exactly the pre-invalidation one (#2)');
    const afterInvalidation = await get('/p/ok');
    assert(afterInvalidation.cache === 'HIT' && afterInvalidation.body.includes('render #3'),
      'the cache holds the post-invalidation bytes; the old render was not written back');

    // --- 3. failure isolation: the burst all fails, then the route retries ----
    const failed = await Promise.all(Array.from({ length: 4 }, () => get('/flaky')));
    assert(failed.every((r) => r.status === 500), `a failing burst answers 500 to every waiter (${failed.map((r) => r.status).join(',')})`);
    const healthy = await get('/p/fast');
    assert(healthy.status === 200 && /fast #\d+/.test(healthy.body),
      'a different key is unaffected by another key\'s failure (different keys stay parallel)');
    const retried = await get('/flaky');
    assert(retried.status === 200 && retried.body.includes('ok #2'),
      'the request after the failure renders again instead of replaying the error');
    const retriedHit = await get('/flaky');
    assert(retriedHit.cache === 'HIT' && retriedHit.body.includes('ok #2'),
      'the recovered render fills the cache normally');

    // --- 4. the timeout: waiters give up, the abandoned render is not cached --
    // A dedicated route with its own counter: the /p route's counters are shared
    // with the earlier sections, so this key must be a separate page.
    const t0 = Date.now();
    const hang = await Promise.all([get('/moving'), get('/moving')]);
    const hangElapsed = Date.now() - t0;
    assert(hang.every((r) => r.status === 500), 'both waiters on a slow render take the error path after the bound');
    assert(hangElapsed >= 1000 && hangElapsed < 1900,
      `the waiters give up at the configured 1200ms bound, from the render's start (${hangElapsed}ms)`);
    assert(/coalesce timeout/.test(log), 'the opt-in log reports the abandoned render');
    // Let the abandoned render (2000ms) finish: it must not fill the cache.
    await sleep(1200);
    // The abandoned render is still running (2s), but its slot is gone: a request
    // now starts a fresh render - and must never be served the old task's bytes.
    const afterDeadline = await get('/moving');
    assert(afterDeadline.status === 200 && afterDeadline.body.includes('moving #2') && afterDeadline.cache === 'MISS',
      `after the deadline a request starts a fresh render, not the abandoned one (got ${afterDeadline.status} ${/moving #\d+/.exec(afterDeadline.body)?.[0]} ${afterDeadline.cache})`);
    // Let the abandoned render (#1, 2s) finish: it must not overwrite the cache.
    await sleep(1000);
    const afterAbandoned = await get('/moving');
    assert(afterAbandoned.cache === 'HIT' && afterAbandoned.body.includes('moving #2'),
      'the abandoned render never became a cache entry; the fresh render did');

    // A HEAD is never coalesced (it is not a replayable body).
    const head = await fetch(base + '/p/fast', { method: 'HEAD' });
    assert(head.status === 200, 'a HEAD still answers its status');
  } finally {
    try {
      if (process.platform === 'win32') {
        const { execSync } = await import('node:child_process');
        execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
      } else {
        child.kill();
      }
    } catch { /* already gone */ }
  }

  // --- 5. the server source keeps the safety rules --------------------------
  const src = fs.readFileSync(path.join(REPO, 'src', 'cli', 'prod-server.ts'), 'utf-8');
  assert(/new KeyedInflight</.test(src), 'the production server owns one inflight registry');
  assert(/inflightRenders\(\)\.runWithOwner\(/.test(src), 'the request path renders through the registry');
  assert(/replayable && req\.method === 'GET' && !cookieHeader/.test(src),
    'only the anonymous GET is shared - a cookie render belongs to one visitor');
  assert(/interface RenderedBuffer/.test(src) && !/KeyedInflight<Response>/.test(src),
    'the shared object is buffered bytes, never a single-use Response body');
  assert(/scope\.wasAbandoned\(\)/.test(src), 'an abandoned shared render never writes the cache');
  assert(/generation: coalesceGen/.test(src), 'joining is scoped to the request generation');
  const isrSrc = fs.readFileSync(path.join(REPO, 'src', 'cli', 'index.ts'), 'utf-8');
  assert(/inflightIsr\.run\(/.test(isrSrc), 'the ISR rebuild lane coalesces through the registry');
} finally {
  cleanupTmp(app);
}

console.log(`\nAll coalesce checks passed - ${checks} assertions.`);
