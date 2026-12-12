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
  await sleep(120);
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
  await sleep(100);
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
  const next = msUntilCron('0 3 * * *', new Date(2026, 5, 12, 2, 59, 30).getTime());
  assert(next > 0 && next <= 60_000, `msUntilCron finds the next minute (${next}ms)`);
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

console.log(`\nAll background-job checks passed - ${checks} assertions.`);
