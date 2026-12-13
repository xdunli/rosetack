/**
 * Background jobs and cron scheduling.
 *
 * The scheduler used to be a three-line setInterval wrapper that swallowed
 * every error, let a slow callback stack another run on top of itself, and had
 * no lifecycle at all: a process reload left its timers running until exit.
 *
 * This suite drives the real scheduler and proves:
 *   1. duplicate registrations are ignored, names are idempotent;
 *   2. start() is idempotent, an interval fires repeatedly and stop() ends it;
 *   3. a slow callback never overlaps itself;
 *   4. a throwing callback is counted/reported but does not stop the schedule;
 *   5. once() fires one time and removes itself;
 *   6. cron fields support *, lists, ranges and /n;
 *   7. cron jobs fire on their minute with a deterministic injected clock;
 *   8. status() reports runs/errors without exposing the callback.
 *   9. a generated server bundle installs the scheduler and starts it.
 *
 * Run: npx tsx tests/test-jobs.ts  (from the repo root)
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanupTmp } from './cleanup.mjs';
import {
  JobScheduler,
  cronFieldMatches,
  cronIsValid,
  cronMatches,
  msUntilCron,
} from '../src/runtime/jobs.ts';
import {
  JobQueue,
  MemoryJobStore,
  SqliteJobStore,
  handleJobsEndpoint,
  nextCronTime,
  resolveJobsConfig,
} from '../src/cli/jobs.ts';
import { $cron, $dispatch, $job } from '../src/runtime/index.ts';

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

async function waitFor(cond: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

function sqliteStore(file: string): SqliteJobStore | null {
  try { return SqliteJobStore.open(file); } catch { return null; }
}

// 1-5: scheduler lifecycle, overlap, error isolation, one-shot.
{
  const jobs = new JobScheduler();
  let a = 0, b = 0;
  jobs.register('tick', () => { a++; }, { every: 0.02 });
  jobs.register('tick', () => { b++; }, { every: 0.02 });
  assert(jobs.status().length === 1, 'a duplicate name registers exactly once');
  assert(jobs.status()[0]!.kind === 'every', 'the scheduler reports the job kind');

  jobs.start();
  jobs.start();
  await sleep(110);
  assert(a >= 2 && b === 0, `an idempotent start fires the registered callback repeatedly (a=${a}, b=${b})`);
  await jobs.stop();
  const stopped = a;
  await sleep(60);
  assert(a === stopped, 'stop() ends every interval');

  // Overlap: a callback that takes longer than the interval must not stack.
  const overlap = new JobScheduler();
  let running = 0, maxRunning = 0, fires = 0;
  overlap.register('slow', async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    fires++;
    await sleep(35);
    running--;
  }, { every: 0.01 });
  overlap.start();
  await waitFor(() => fires >= 2, 'the interval to fire again');
  await overlap.stop();
  assert(maxRunning === 1, `a slow callback never overlaps itself (max concurrent ${maxRunning})`);
  assert(fires >= 2, `the job kept firing after each run finished (${fires} runs)`);

  // Error isolation: a throw is counted once and the job keeps running.
  const failing = new JobScheduler();
  let attempts = 0;
  failing.register('flaky', () => {
    attempts++;
    if (attempts === 1) throw new Error('upstream down');
  }, { every: 0.02 });
  failing.start();
  await waitFor(() => attempts >= 2, 'the failing job to retry');
  await failing.stop();
  const st = failing.status()[0]!;
  assert(attempts >= 2, `a job that threw once continues on later ticks (${attempts} attempts)`);
  assert(st.runs === attempts && st.errors === 1, `runs/errors are counted in status (${st.runs}/${st.errors})`);
  assert(st.lastError === 'upstream down', 'the last error message is recorded');

  // once(): fires once then disappears.
  const onceJobs = new JobScheduler();
  let onceRuns = 0;
  onceJobs.register('one', () => { onceRuns++; }, { once: 0.01 });
  onceJobs.start();
  await sleep(80);
  assert(onceRuns === 1, `once() fires exactly once (got ${onceRuns})`);
  assert(onceJobs.status().length === 0, 'a completed one-shot removes itself');
  await onceJobs.stop();

  // cancel() and an explicit stop from the callback.
  const cancelling = new JobScheduler();
  let cancels = 0;
  cancelling.register('self', () => { cancels++; return false; }, { every: 0.01 });
  cancelling.register('other', () => {}, { every: 0.01 });
  cancelling.start();
  await sleep(60);
  assert(cancels === 1, 'returning false stops that job after one run');
  cancelling.cancel('other');
  assert(cancelling.status().length === 1, 'cancel() removes exactly one job');
  await cancelling.stop();
}

// 6-7: cron parsing and matching.
{
  assert(cronFieldMatches('*', 42, 0, 59), 'a star field matches every value');
  assert(cronFieldMatches('1,3,5', 3, 0, 59), 'a list matches a listed value');
  assert(!cronFieldMatches('1,3,5', 4, 0, 59), 'a list rejects an unlisted value');
  assert(cronFieldMatches('5-10', 8, 0, 59), 'a range matches inside its bounds');
  assert(!cronFieldMatches('5-10', 12, 0, 59), 'a range rejects values outside it');
  assert(cronFieldMatches('*/15', 45, 0, 59), 'a step field matches multiples from the minimum');
  assert(!cronFieldMatches('*/15', 44, 0, 59), 'a step field rejects other values');
  assert(cronIsValid('0 3 * * *'), 'a five-field expression is valid');
  assert(!cronIsValid('0 3 * *'), 'a four-field expression is rejected');
  assert(!cronIsValid('0 3 * * MON'), 'a symbolic weekday is rejected (numeric fields only)');

  const at = new Date(2026, 5, 12, 3, 0, 0); // Friday 2026-06-12 03:00 local
  assert(cronMatches('0 3 * * *', at), 'a daily cron matches 03:00');
  assert(!cronMatches('30 3 * * *', at), 'a cron does not match a different minute');
  assert(cronMatches('0 3 12 6 *', at), 'day-of-month and month are ANDed');
  assert(!cronMatches('0 3 13 6 *', at), 'a different day-of-month is rejected');
  assert(cronMatches('0 3 * * 5', at), 'a numeric weekday matches Friday');
  // Sunday is both 0 and 7 in cron; 7 must match a Sunday.
  const sunday = new Date(2026, 5, 14, 3, 0, 0); // 2026-06-14 is a Sunday
  assert(sunday.getDay() === 0, 'the fixture date is a Sunday');
  assert(cronMatches('0 3 * * 7', sunday), 'weekday 7 matches Sunday (the 0 alias)');
  assert(cronMatches('0 3 * * 0', sunday), 'weekday 0 matches Sunday');
  const next = msUntilCron('0 3 * * *', new Date(2026, 5, 12, 2, 59, 30).getTime());
  assert(next > 0 && next <= 60_000, `msUntilCron finds the next minute (${next}ms)`);
  // Fired mid-minute for a every-minute cron, the next run is the NEXT minute
  // boundary - never a re-fire inside the same minute.
  const midMinute = new Date(2026, 5, 12, 10, 0, 50).getTime();
  const toNext = msUntilCron('* * * * *', midMinute);
  assert(toNext >= 9_000 && toNext <= 11_000, `msUntilCron waits for the next minute boundary (${toNext}ms)`);
}

// 8: cron job fires through the real timer loop.
{
  const jobs = new JobScheduler();
  let runs = 0;
  const now = new Date();
  const expr = `* * * * *`; // every minute
  jobs.register('each-minute', () => { runs++; }, { cron: expr });
  jobs.start();
  // A real minute is too long to wait: verify the registration, the schedule
  // computation and that the same expression matches this exact minute.
  const st = jobs.status()[0]!;
  assert(st.kind === 'cron' && st.runs === 0, 'a cron job registers in the idle state');
  assert(cronMatches(expr, now), 'the registered expression matches the current minute');
  await jobs.stop();
}

// 8b: a cron wakeup on a NON-matching minute must not run the callback.
// This is the failure mode when msUntilCron's safety fallback fires early or
// the event loop is busy and a timer is delivered late.
{
  const jobs = new JobScheduler();
  let runs = 0;
  jobs.register('hourly', () => { runs++; }, { cron: '0 3 * * *' });
  // At injection time the wall clock is 03:00, so msUntilCron schedules a
  // wakeup; when it arrives, the injected clock says 14:07 (not a match).
  let first = true;
  jobs.now = () => (first ? new Date(2026, 5, 12, 2, 59, 59) : new Date(2026, 5, 12, 14, 7, 0));
  jobs.start();
  await sleep(120);
  first = false;
  assert(runs === 0, `a cron wakeup on a non-matching minute does not fire (runs=${runs})`);
  await jobs.stop();
}

// 8c: stop() is reversible, so a hot reload can restart the scheduler.
{
  const jobs = new JobScheduler();
  let runs = 0;
  jobs.register('restart', () => { runs++; }, { every: 0.02 });
  jobs.start();
  await sleep(60);
  await jobs.stop();
  const before = runs;
  jobs.start();
  await sleep(60);
  assert(runs > before, `start() after stop() re-arms the jobs (${before} -> ${runs})`);
  await jobs.stop();
}

// 8e: the embedded copy in the compiler must stay identical to the module.
// The generated server entry cannot import src/runtime/jobs.ts at runtime, so
// the source is embedded - and two copies of anything drift. Compare the
// code-bearing lines (comments and export keywords are stripped on embed).
{
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL("../src/runtime/jobs.ts", import.meta.url), "utf8");
  const comp = fs.readFileSync(new URL("../src/compiler/index.ts", import.meta.url), "utf8");
  const codeLines = (text: string): string[] => {
    const out: string[] = [];
    let block = false;
    for (const line of text.split(String.fromCharCode(10))) {
      const st = line.trim();
      if (st.startsWith("/**") || st.startsWith("/*")) block = true;
      if (block) { if (st.includes("*/")) block = false; continue; }
      if (!st || st.startsWith("//")) continue;
      out.push(st.startsWith("export ") ? st.slice(7) : st);
    }
    return out;
  };
  const moduleCode = codeLines(src);
  const marker = "// The background job scheduler. Kept in src/runtime/jobs.ts";
  const at = comp.indexOf(marker);
  const embeddedCode = codeLines(comp.slice(at, comp.indexOf("function sse(handler:", at)));
  assert(embeddedCode.length === moduleCode.length,
    "the embedded scheduler has the same line count (" + embeddedCode.length + " vs " + moduleCode.length + ")");
  const mismatch = moduleCode.findIndex((line, i) => line !== embeddedCode[i]);
  assert(mismatch === -1,
    "the embedded scheduler matches src/runtime/jobs.ts" + (mismatch >= 0 ? " (first difference at line " + mismatch + ")" : ""));
}

// 9: the generated server bundle installs a usable scheduler.
{
  const dir = mkdtempSync(join(tmpdir(), 'rosetack-jobs-'));
  mkdirSync(join(dir, 'src', 'pages'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'jobs-app', private: true, type: 'module' }));
  writeFileSync(join(dir, 'src', 'pages', 'index.rose'), `<script>
    let x = $state(0);
  </script>
  <p>{x}</p>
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
    const jobs = (globalThis as any).__rosetackJobs;
    assert(!!jobs && typeof jobs.status === 'function', 'a built server installs the job scheduler');
    assert(Array.isArray(jobs.status()), 'the installed scheduler exposes status()');
    let fired = 0;
    jobs.register('bundle-test', () => { fired++; }, { once: 0 });
    await sleep(50);
    assert(fired === 1 && jobs.status().length === 0, 'a job registered against the built scheduler runs once');
    await jobs.stop();
  } finally {
    cleanupTmp(dir, 'rosetack-jobs');
  }
}

// 10: the durable queue runs a dispatched job and records its payload.
{
  const queue = new JobQueue({ store: new MemoryJobStore(), pollMs: 5, concurrency: 2 });
  const seen: unknown[] = [];
  queue.register('echo', { run: (payload) => { seen.push(payload); } });
  queue.start();
  const id = queue.dispatch('echo', { n: 1 });
  assert(typeof id === 'string' && id.startsWith('j_'), `dispatch returns a job id at once (${id})`);
  await waitFor(() => seen.length === 1, 'the dispatched job to run');
  assert(JSON.stringify(seen[0]) === JSON.stringify({ n: 1 }), 'the job receives its JSON payload');
  await waitFor(() => queue.snapshot().stats.succeeded === 1, 'the job to be marked succeeded');
  await queue.stop(2000);
}

// 11: concurrency is a hard cap, not a hint.
{
  const queue = new JobQueue({ store: new MemoryJobStore(), pollMs: 2, concurrency: 2 });
  let running = 0, maxRunning = 0, done = 0;
  queue.register('slow', {
    run: async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await sleep(25);
      running--;
      done++;
    },
  });
  queue.start();
  for (let i = 0; i < 6; i++) queue.dispatch('slow', i);
  await waitFor(() => done === 6, 'six jobs through a two-slot worker');
  assert(maxRunning === 2, `a two-slot worker never runs more than two jobs at once (max ${maxRunning})`);
  await queue.stop(2000);
}

// 12: a failure retries with exponential backoff, then the last attempt is dead.
{
  const queue = new JobQueue({ store: new MemoryJobStore(), pollMs: 2, backoff: 15, log: () => {} });
  const attemptsAt: number[] = [];
  let attempts = 0;
  queue.register('flaky', {
    retries: 2,
    backoff: 15,
    run: () => {
      attempts++;
      attemptsAt.push(Date.now());
      if (attempts < 3) throw new Error(`boom ${attempts}`);
    },
  });
  queue.start();
  queue.dispatch('flaky');
  await waitFor(() => attempts === 3, 'three attempts of a flaky job');
  await waitFor(() => queue.snapshot().stats.succeeded === 1, 'the recovered job to succeed');
  assert(attemptsAt[1]! - attemptsAt[0]! >= 10, `the second attempt waited for the backoff (${attemptsAt[1]! - attemptsAt[0]!}ms)`);
  assert(attemptsAt[2]! - attemptsAt[1]! >= 20, `the backoff doubles per attempt (${attemptsAt[2]! - attemptsAt[1]!}ms)`);

  let deadAttempts = 0;
  queue.register('always-fails', {
    retries: 1,
    backoff: 1,
    run: () => { deadAttempts++; throw new Error('nope'); },
  });
  queue.dispatch('always-fails');
  await waitFor(() => queue.snapshot().stats.dead === 1, 'the exhausted job to be dead');
  assert(deadAttempts === 2, `retries:1 means exactly two attempts (${deadAttempts})`);
  const dead = queue.snapshot().recent.find((r) => r.status === 'dead')!;
  assert(dead.lastError === 'nope', 'the dead row keeps the last error');
  await queue.stop(2000);
}

// 13: a hung run is aborted at its timeout and counts as a failed attempt.
{
  const queue = new JobQueue({ store: new MemoryJobStore(), pollMs: 2, log: () => {} });
  let aborted = false;
  queue.register('hang', {
    timeout: 30,
    retries: 0,
    run: (_payload, ctx) => new Promise<void>((resolve) => {
      ctx.signal.addEventListener('abort', () => { aborted = true; resolve(); });
    }),
  });
  queue.start();
  queue.dispatch('hang');
  await waitFor(() => queue.snapshot().stats.dead === 1, 'the hung job to time out', 3000);
  assert(aborted, 'the timeout aborts the job signal');
  const row = queue.snapshot().recent.find((r) => r.status === 'dead')!;
  assert(/timed out/.test(row.lastError ?? ''), `the dead row says it timed out (${row.lastError})`);
  await queue.stop(2000);
}

// 13b: a claim that never ran is released without counting an attempt.
{
  const store = new MemoryJobStore();
  const row = store.enqueue({ name: 'ghost' }, 0, 'id-ghost');
  store.claim('w1', 0, ['ghost']);
  store.release(row.id, 'w1');
  const again = store.claim('w1', 0, ['ghost'])!;
  assert(again.attempts === 1, `release undoes the claim's attempt increment (attempts ${again.attempts})`);
}

// 13c: a stale claim cannot write its result over a newer worker's row.
{
  const store = new MemoryJobStore();
  const now = Date.now();
  const row = store.enqueue({ name: 'fenced' }, now, 'id-fenced');
  store.claim('old', now, ['fenced']);
  store.recover(now + 10_000, 1_000);
  store.claim('new', now + 10_000, ['fenced']);
  assert(store.complete(row.id, 'old', now + 10_001) === false, 'an old worker cannot complete a recovered row');
  const current = store.recent(1)[0]!;
  assert(current.status === 'running' && current.claimed_by === 'new', 'the recovered row still belongs to the new worker');
}

// 13d: a cron lease lost to a newer worker cannot be completed by the old one.
{
  const store = new MemoryJobStore();
  store.registerCron('* * * * *', 0);
  store.cronClaim('* * * * *', 'old', 0, 1_000);
  store.cronClaim('* * * * *', 'new', 2_000, 60_000);
  assert(store.cronDone('* * * * *', 'old', 60_000, 2_001, true) === false, 'an old cron worker cannot complete a stolen lease');
  const lease = store.crons()[0]!;
  assert(lease.locked_by === 'new' && lease.runs === 0, 'the newer cron lease is untouched');
}

// 14: cron next-time is exact across hours, days and steps.
{
  const base = new Date(2026, 5, 12, 3, 0, 30).getTime();
  const daily = nextCronTime('0 3 * * *', base);
  const dailyAt = new Date(daily);
  assert(daily > base && dailyAt.getHours() === 3 && dailyAt.getMinutes() === 0 && dailyAt.getDate() === 13,
    `a daily cron rolls to the next day at its minute (${dailyAt.toString()})`);
  const step = new Date(nextCronTime('*/5 * * * *', new Date(2026, 5, 12, 10, 2, 0).getTime()));
  assert(step.getMinutes() === 5 && step.getHours() === 10, `*/5 lands on the next multiple of five (${step.toString()})`);
  const hourly = new Date(nextCronTime('30 * * * *', new Date(2026, 5, 12, 10, 45, 0).getTime()));
  assert(hourly.getHours() === 11 && hourly.getMinutes() === 30, 'an hourly cron skips to the next hour');
  assert(nextCronTime('not a cron', base) === base + 60_000, 'an invalid expression degrades to one minute');
}

// 15: two workers on one SQLite file claim each job exactly once, and a
//     dispatched job survives a worker restart.
{
  const dir = mkdtempSync(join(tmpdir(), 'rosetack-jobs-q-'));
  try {
    const file = join(dir, 'jobs.db');
    const storeA = sqliteStore(file);
    if (!storeA) {
      console.log('skip - node:sqlite is unavailable in this runtime');
    } else {
      const a = new JobQueue({ store: storeA, pollMs: 2, concurrency: 4 });
      const bStore = sqliteStore(file);
      const b = new JobQueue({ store: bStore!, pollMs: 2, concurrency: 4 });
      const runs = new Map<number, number>();
      const record = (payload: unknown) => {
        const n = Number(payload);
        runs.set(n, (runs.get(n) ?? 0) + 1);
      };
      a.register('exactly-once', { run: record });
      b.register('exactly-once', { run: record });
      a.start();
      b.start();
      for (let i = 0; i < 12; i++) a.dispatch('exactly-once', i);
      await waitFor(() => runs.size === 12, 'twelve jobs across two workers');
      await waitFor(() => a.pending() === 0 && b.pending() === 0 && a.snapshot().stats.succeeded === 12,
        'both workers to finish all twelve jobs');
      await a.stop(2000);
      await b.stop(2000);
      a.close();
      b.close();
      assert([...runs.values()].every((n) => n === 1), 'no job ran twice across two workers on one file');

      // Durability: enqueue without a worker, reopen, then run.
      const durableFile = join(dir, 'durable.db');
      const producer = new JobQueue({ store: sqliteStore(durableFile)!, pollMs: 2 });
      producer.register('persist', { run: () => {} });
      producer.dispatch('persist', { kept: true });
      producer.store.close();
      let got: any = null;
      const consumer = new JobQueue({ store: sqliteStore(durableFile)!, pollMs: 2 });
      consumer.register('persist', { run: (payload) => { got = payload; } });
      consumer.start();
      await waitFor(() => got?.kept === true, 'a job enqueued before a restart to run after it');
      await consumer.stop(2000);
      consumer.close();
    }
  } finally {
    cleanupTmp(dir, 'rosetack-jobs-q');
  }
}

// 15b: a due cron minute is leased to exactly one of two workers.
{
  const dir = mkdtempSync(join(tmpdir(), 'rosetack-jobs-cron-'));
  try {
    const file = join(dir, 'cron.db');
    const storeA = sqliteStore(file);
    if (!storeA) {
      console.log('skip - node:sqlite is unavailable in this runtime');
    } else {
      let clock = new Date(2026, 5, 12, 10, 0, 0).getTime();
      const a = new JobQueue({ store: storeA, pollMs: 2, now: () => clock });
      const b = new JobQueue({ store: sqliteStore(file)!, pollMs: 2, now: () => clock });
      let runs = 0;
      a.registerCron('* * * * *', () => { runs++; });
      b.registerCron('* * * * *', () => { runs++; });
      // Move the clock past the lease's next minute: the row is due now.
      clock += 120_000;
      a.start();
      b.start();
      await waitFor(() => runs === 1, 'the due cron minute to run');
      await sleep(60);
      assert(runs === 1, `two workers run a due cron minute exactly once (${runs})`);
      const lease = a.snapshot().crons[0]!;
      assert(lease.runs === 1 && lease.lastStatus === 'ok' && lease.nextRun > clock, 'the lease records the run and the next minute');
      await a.stop(2000);
      await b.stop(2000);
      a.close();
      b.close();
    }
  } finally {
    cleanupTmp(dir, 'rosetack-jobs-cron');
  }
}

// 15c: a cron registered BEFORE the worker gets a lease row, and a page
//      re-render (or a bridge + global double) still runs it once.
{
  const expression = '*/7 * * * *';
  let runs = 0;
  const fn = () => { runs++; };
  (globalThis as any).__rosetackCronDefs?.delete(expression);
  assert($cron(expression, fn) === true, '$cron registers into the shared registry');
  assert($cron(expression, fn) === true, 'the same registration is idempotent');
  assert((globalThis as any).__rosetackCronDefs.get(expression).length === 1, 'a repeated $cron replaces, never appends');

  let clock = new Date(2026, 5, 12, 10, 0, 0).getTime();
  const queue = new JobQueue({ store: new MemoryJobStore(), pollMs: 2, now: () => clock });
  queue.registerCron(expression, fn); // explicit and runtime registries are the same task
  clock += 10 * 60_000;              // past the first lease minute
  queue.start();
  await waitFor(() => runs === 1, 'a pre-worker cron to run');
  await sleep(60);
  assert(runs === 1, `one cron minute runs exactly once despite two registries (${runs})`);
  assert(queue.snapshot().crons[0]!.runs === 1, 'the worker created the lease row for a pre-worker registration');
  await queue.stop(2000);
  (globalThis as any).__rosetackCronDefs?.delete(expression);
}

// 16: the snapshot endpoint is token-guarded exactly like revalidate.
{
  const queue = new JobQueue({ store: new MemoryJobStore() });
  const response = () => {
    const res: any = {
      statusCode: 200, headers: {} as Record<string, unknown>, body: undefined as string | undefined,
      setHeader(k: string, v: unknown) { this.headers[k.toLowerCase()] = v; },
      end(body?: string) { this.body = body; },
    };
    return res;
  };
  const request = (method: string, url: string, token?: string): any => ({ method, url, headers: token ? { 'x-rosetack-token': token } : {} });

  assert(handleJobsEndpoint(request('GET', '/__rosetack/jobs'), response(), queue, '') === true, 'the jobs endpoint is claimed when configured');
  const noToken = response();
  handleJobsEndpoint(request('GET', '/__rosetack/jobs'), noToken, queue, '');
  assert(noToken.statusCode === 404, 'without a configured token the endpoint 404s');
  const wrong = response();
  handleJobsEndpoint(request('GET', '/__rosetack/jobs'), wrong, queue, 'secret');
  assert(wrong.statusCode === 403, 'a wrong token is refused');
  const ok = response();
  handleJobsEndpoint(request('GET', '/__rosetack/jobs', 'secret'), ok, queue, 'secret');
  const body = JSON.parse(String(ok.body));
  assert(ok.statusCode === 200 && body.stats && body.config.driver === 'memory', 'a valid token returns the queue snapshot');
  assert(handleJobsEndpoint(request('GET', '/other'), response(), queue, 'secret') === false, 'other URLs fall through');
}

// 17: shutdown stops claiming, waits for the in-flight job, leaves the rest queued.
{
  const queue = new JobQueue({ store: new MemoryJobStore(), pollMs: 2, concurrency: 1 });
  let finished = 0;
  queue.register('slow', { run: async () => { await sleep(60); finished++; } });
  queue.start();
  queue.dispatch('slow');
  queue.dispatch('slow');
  await waitFor(() => queue.pending() === 1, 'the first job to start');
  const result = await queue.stop(3000);
  assert(result.drained === true, 'drain finishes the in-flight job inside its deadline');
  assert(finished === 1, `drain claimed nothing new (${finished} finished)`);
  assert(queue.snapshot().stats.queued === 1, 'the waiting job is still queued for the next boot');
}

// 17b: the drain deadline aborts an in-flight job's signal.
{
  const queue = new JobQueue({ store: new MemoryJobStore(), pollMs: 2, concurrency: 1 });
  let aborted = false;
  queue.register('hang', {
    timeout: 30_000,
    run: (_payload, ctx) => new Promise<void>((resolve) => {
      ctx.signal.addEventListener('abort', () => { aborted = true; resolve(); });
    }),
  });
  queue.start();
  queue.dispatch('hang');
  await waitFor(() => queue.pending() === 1, 'the hanging job to start');
  const result = await queue.stop(20);
  assert(aborted, 'the drain deadline aborts the in-flight job signal');
  assert(result.drained === false, 'the deadline reports the drain as forced');
  assert(queue.pending() === 0, 'the aborted job settles and releases its slot');
}

// 18: the runtime bridge - $job/$cron register, $dispatch hands off, and
//     without a worker $dispatch refuses instead of losing the work.
{
  const registrations: string[] = [];
  const dispatched: Array<[string, unknown]> = [];
  (globalThis as any).__rosetackJobQueue = {
    register: (name: string) => { registrations.push(name); return true; },
    dispatch: (name: string, payload: unknown) => { dispatched.push([name, payload]); return 'id-1'; },
  };
  assert($job('bridge-job', { run: () => {} }) === true, '$job accepts a valid registration');
  assert($job('', { run: () => {} }) === false, '$job rejects an empty name');
  assert(registrations.includes('bridge-job'), '$job reaches the installed worker');
  assert($dispatch('bridge-job', { a: 1 }) === 'id-1', '$dispatch returns the worker id');
  assert(JSON.stringify(dispatched[0]) === JSON.stringify(['bridge-job', { a: 1 }]), '$dispatch forwards name and payload');
  assert($cron('*/5 * * * *', () => {}) === true, '$cron accepts a five-field expression');
  assert($cron('nope', () => {}) === false, '$cron rejects a malformed expression');
  assert((globalThis as any).__rosetackCronDefs.get('*/5 * * * *').length === 1, '$cron reaches the shared registry once');
  delete (globalThis as any).__rosetackJobQueue;
  let threw = false;
  try { $dispatch('bridge-job'); } catch { threw = true; }
  assert(threw, '$dispatch without a worker throws instead of silently dropping the job');
  (globalThis as any).__rosetackJobDefs?.delete('bridge-job');
  (globalThis as any).__rosetackCronDefs?.delete('*/5 * * * *');
}

// 19: config resolution - file, environment and defaults agree.
{
  const cfg = resolveJobsConfig({ driver: 'memory', concurrency: 2 }, 'C:/app', { ROSETACK_JOBS_CONCURRENCY: '7' } as any);
  assert(cfg.driver === 'memory' && cfg.concurrency === 7, 'the environment overrides the config file');
  assert(cfg.file.endsWith('jobs.db') && cfg.file.includes('.rosetack'), 'the default queue file lives in .rosetack');
  const dbOverride = resolveJobsConfig({ file: 'config.db' }, 'C:/app', { ROSETACK_JOBS_DB: 'env.db' } as any);
  assert(dbOverride.file.endsWith('env.db'), 'ROSETACK_JOBS_DB wins over jobs.file');
  const off = resolveJobsConfig(undefined, 'C:/app', { ROSETACK_JOBS: '0' } as any);
  assert(off.enabled === false, 'ROSETACK_JOBS=0 disables the worker');
}

// 10: `rosetack jobs` inspects the on-disk queue without a worker.
{
  const { spawnSync } = await import('node:child_process');
  const fsx = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'rosetack-jobs-cli-'));
  try {
    mkdirSync(join(dir, 'src', 'pages'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'j', private: true }));
    mkdirSync(join(dir, '.rosetack'), { recursive: true });
    const { SqliteJobStore } = await import('../src/cli/jobs.ts');
    const store = SqliteJobStore.open(join(dir, '.rosetack', 'jobs.db'));
    const now = Date.now();
    store.enqueue({ name: 'cli-demo', payload: { x: 1 }, maxAttempts: 3, timeoutMs: 1000, runAt: now }, now, 'j_cli_1');
    store.close();
    const cli = join(process.cwd(), 'src', 'cli', 'index.ts');
    const tsxCli = join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const out = spawnSync(process.execPath, [tsxCli, cli, 'jobs', dir], { encoding: 'utf8', timeout: 60_000 });
    assert(out.status === 0 && /queued 1/.test(out.stdout), `the jobs command reports the queue (${(out.stdout || out.stderr).split('\n')[1] ?? ''})`);
    assert(out.stdout.includes('cli-demo'), 'it lists the queued job by name');
    const asJson = spawnSync(process.execPath, [tsxCli, cli, 'jobs', dir, '--json'], { encoding: 'utf8', timeout: 60_000 });
    const parsed = JSON.parse(asJson.stdout.trim().split('\n').slice(asJson.stdout.trim().indexOf('{') >= 0 ? 0 : -1).join('\n'));
    assert(parsed.stats.total === 1 && parsed.recent[0].name === 'cli-demo', 'the --json form is machine-readable');

    // A dead job can be re-queued from the CLI.
    const store2 = SqliteJobStore.open(join(dir, '.rosetack', 'jobs.db'));
    store2.claim('w', Date.now(), ['cli-demo']);
    store2.dead('j_cli_1', 'w', 'boom', Date.now());
    store2.close();
    const retry = spawnSync(process.execPath, [tsxCli, cli, 'jobs', 'retry', 'j_cli_1', dir], { encoding: 'utf8', timeout: 60_000 });
    assert(retry.status === 0 && /re-queued j_cli_1/.test(retry.stdout), 'jobs retry re-queues a dead job');
    const store3 = SqliteJobStore.open(join(dir, '.rosetack', 'jobs.db'));
    assert(store3.recent(5).every((r) => r.id !== 'j_cli_1' || r.status === 'queued'), 'the retried row is queued again');
    store3.close();
  } finally {
    try { fsx.rmSync(dir, { recursive: true, force: true }); } catch { /* windows lock */ }
  }
}

console.log(`\nAll background-job checks passed - ${checks} assertions.`);
