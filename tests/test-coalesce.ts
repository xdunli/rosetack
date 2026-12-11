/**
 * Same-request coalescing: a burst of identical cold requests renders once.
 *
 * Run: npx tsx tests/test-coalesce.ts
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KeyedInflight } from '../src/cli/coalesce.ts';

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
  assert(inflight.renders === 1 && inflight.coalesced === 4,
    `the metrics count one render and four joins (${inflight.renders}/${inflight.coalesced})`);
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
  const retried = await inflight.run('bad', async () => { calls++; return 7; });
  assert(retried === 7 && calls === 2, 'the next request after a failure retries');
}

{
  const inflight = new KeyedInflight<number>({ timeoutMs: 20 });
  let finished = 0;
  const slow = async (): Promise<number> => { await sleep(80); finished++; return 1; };
  const outcomes = await Promise.allSettled([inflight.run('slow', slow), inflight.run('slow', slow)]);
  assert(outcomes.every((o) => o.status === 'rejected'),
    'a waiter stops waiting on a render that passes the timeout');
  await sleep(120);
  assert(finished === 1, 'the abandoned render still finishes - it may fill the cache');
  assert(inflight.size === 0, 'the timed-out slot is gone once the render settles');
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
  const inflight = new KeyedInflight<number>();
  const first = inflight.run('seq', async () => { await sleep(20); return 1; });
  await first;
  const second = inflight.run('seq', async () => 2);
  assert((await second) === 2, 'a key is reusable once the previous render settled (no stale share)');
}

// == 2. the server actually uses it ========================================
{
  // The registry only matters if the production server asks it before rendering.
  // This is a source guard on purpose: counting renders in a live server needs a
  // fixture whose render is slow enough for a burst to overlap, and that timing
  // makes the test flaky rather than stronger.
  const src = fs.readFileSync(path.join(REPO, 'src', 'cli', 'prod-server.ts'), 'utf-8');
  assert(/new KeyedInflight</.test(src), 'the production server owns one inflight registry');
  assert(/inflightRenders\.run\(/.test(src), 'the request path renders through the registry');
  assert(/replayable && req\.method === 'GET' && !cookieHeader/.test(src),
    'only the anonymous GET is shared - a cookie render belongs to one visitor');
}

console.log(`\nAll coalesce checks passed - ${checks} assertions.`);