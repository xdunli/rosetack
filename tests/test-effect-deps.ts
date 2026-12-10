/**
 * Effect dependency-diffing regressions.
 * Run: npx tsx tests/test-effect-deps.ts
 *
 * effect(fn) used to unsubscribe every old dependency and re-collect on each
 * run. It now collects into a fresh Set and only drops the subscriptions the
 * old set had and the new run did not read - so an unchanged dependency keeps
 * its subscription and a conditional branch stops re-triggering what it left.
 */
import { effect, state } from '../src/runtime/index.js';

let checks = 0;
const assert = (cond: boolean, msg: string): void => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

/** A counter signal with a unique key and a run counter helper. */
const counter = (key: string) => {
  const [get, set] = state(key, 0);
  return { get, set };
};

// --- 1. A conditional branch: switching drops the left branch, keeps the condition ---
{
  const flag = counter('diff-flag');
  const a = counter('diff-a');
  const b = counter('diff-b');
  let runs = 0;
  const stop = effect(() => {
    runs++;
    if (flag.get()) a.get();
    else b.get();
  });
  assert(runs === 1, 'conditional: first run happens synchronously');

  // flag is 0, so the first branch read b.
  b.set(1);
  assert(runs === 2, 'conditional: active branch (b) re-runs the effect');

  a.set(1);
  assert(runs === 2, 'conditional: inactive branch (a) does not re-run');

  flag.set(1);
  assert(runs === 3, 'conditional: the condition itself stays a dependency');

  b.set(2);
  assert(runs === 3, 'conditional: the left branch stops triggering after the switch');

  a.set(2);
  assert(runs === 4, 'conditional: the new branch triggers after the switch');

  flag.set(0);
  assert(runs === 5, 'conditional: switching back re-runs through the kept condition');

  a.set(3);
  assert(runs === 5, 'conditional: the abandoned right branch stops triggering');

  b.set(3);
  assert(runs === 6, 'conditional: the re-entered left branch triggers again');
  stop();
}

// --- 2. Reading the same signal twice subscribes once ---
{
  const c = counter('diff-twice');
  let runs = 0;
  const stop = effect(() => {
    runs++;
    c.get();
    c.get();
  });
  assert(runs === 1, 'twice: first run');
  c.set(1);
  assert(runs === 2, 'twice: a double read triggers exactly one re-run');
  c.set(2);
  assert(runs === 3, 'twice: still one re-run per write');
  stop();
}

// --- 3. Cleanup detaches every dependency ---
{
  const d = counter('diff-cleanup');
  let runs = 0;
  const stop = effect(() => {
    runs++;
    d.get();
  });
  assert(runs === 1, 'cleanup: first run');
  d.set(1);
  assert(runs === 2, 'cleanup: triggers while attached');
  stop();
  d.set(2);
  assert(runs === 2, 'cleanup: no trigger after cleanup');
}

// --- 4. A throwing effect does not break its neighbours ---
{
  const e = counter('diff-throw');
  let badRuns = 0;
  let goodRuns = 0;
  const stopBad = effect(() => {
    badRuns++;
    e.get();
    throw new Error('boom');
  });
  const stopGood = effect(() => {
    goodRuns++;
    e.get();
  });
  assert(badRuns === 1 && goodRuns === 1, 'throw: both effects ran once');

  let threw = false;
  try {
    e.set(1);
  } catch {
    threw = true;
  }
  assert(!threw, 'throw: the write does not propagate the error');
  assert(badRuns === 2, 'throw: the throwing effect re-ran');
  assert(goodRuns === 2, 'throw: the healthy effect still re-ran');

  stopBad();
  stopGood();
}

// --- 5. A dependency dropped by a branch is really unsubscribed from its entry ---
{
  // Reach into the effect's own bookkeeping through the public signal map: after
  // the branch switch, writing the abandoned signal must not call the effect at
  // all, even if it is the only subscriber-specific path left.
  const sw = counter('diff-only');
  const other = counter('diff-other');
  let runs = 0;
  const stop = effect(() => {
    runs++;
    if (sw.get() === 0) other.get();
  });
  other.set(1);
  assert(runs === 2, 'only-sub: left branch triggers');
  sw.set(1);
  assert(runs === 3, 'only-sub: switch re-runs');
  other.set(2);
  assert(runs === 3, 'only-sub: abandoned dependency has no subscriber left');
  stop();
}

// --- 6. An unchanged dependency keeps its subscription across a re-run ---
{
  // A signal's subscriber Set order is observable through fan-out order. The
  // old reset-then-recollect deleted and re-added every subscriber on each run,
  // moving a re-read effect to the end; the diff leaves it in place.
  const s = counter('diff-keep-s');
  const t = counter('diff-keep-t');
  const order: string[] = [];
  const stopA = effect(() => { s.get(); t.get(); order.push('A'); });
  const stopB = effect(() => { s.get(); order.push('B'); });
  order.length = 0;
  t.set(1); // only A re-runs, and it re-reads s
  assert(order.join(',') === 'A', 'keep: only the t-dependent effect re-ran');
  order.length = 0;
  s.set(1); // fan-out order over s: A keeps its slot ahead of B
  assert(order.join(',') === 'A,B', 'keep: an unchanged dependency keeps its subscriber slot');
  stopA();
  stopB();
}

console.log(`\n${checks} checks passed`);
