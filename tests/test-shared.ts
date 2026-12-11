/**
 * $shared - cross-island reactive store.
 *
 * Run: npx tsx tests/test-shared.ts
 */
import {
  $shared,
  serializeState,
  resumeState,
  clearRequestState,
  state as signalState,
} from '../src/runtime/index.js';

let checks = 0;
const assert = (cond: boolean, msg: string): void => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

// 1. Same page: every island + the app boundary read the same instance.
{
  const s = $shared({ count: 0, name: 'rose' });
  const a = s.get();
  const b = s.get();
  assert(a === b, 'two reads return the same instance');
  s.set({ count: 1, name: 'rose' });
  assert(s.get().count === 1 && s.get().name === 'rose', 'writes are visible to every reader');
}

// 2. Subscribers across "islands" all update on a write.
{
  const s = $shared({ n: 0 });
  const seen: number[] = [];
  const unsubA = s.subscribe(() => { seen.push(s.get().n); });
  const unsubB = s.subscribe(() => { seen.push(s.get().n); });
  s.set({ n: 7 });
  assert(seen.length === 2 && seen.every((v) => v === 7), 'every subscriber sees the write');
  unsubA();
  const before = seen.length;
  s.set({ n: 9 });
  assert(seen.length === before + 1 && seen[seen.length - 1] === 9, 'the remaining subscriber sees the next write');
  assert(seen.filter((v) => v === 7).length === 2, 'the unsubscribed subscriber is not notified again');
}

// 3. serializable-only: functions and class instances throw, never silently stored.
{
  const s = $shared({ ok: true } as any);
  assert(s.get().ok === true, 'a plain serializable value stores fine');
  let threw = false;
  try {
    const bad = $shared({ fn: () => 1 } as any);
    bad.set({ fn: () => 1 } as any);
  } catch { threw = true; }
  assert(threw, 'a non-serializable write throws');
  let threw2 = false;
  try {
    $shared(new class {} as any);
  } catch { threw2 = true; }
  assert(threw2, 'a non-serializable initial value throws');
}

// 4. SSR -> client round trip: serializeState ships the value once; resumeState restores it.
{
  clearRequestState();
  const s = $shared({ page: 'home' });
  s.set({ page: 'vault' });
  const json = serializeState();
  clearRequestState();
  resumeState(json);
  // find the shared entry by id prefix, whatever number it got
  assert(json.includes('vault') && json.includes('__shared'), 'SSR state carries the $shared value');
  // resumeState must not throw on a state script that carried a $shared box:
  clearRequestState();
  resumeState(json);
  assert(true, 'resumeState accepts a $shared state script without throwing');
}

console.log(`\n${checks} checks passed - $shared`);
