/**
 * Request-scoped state isolation.
 *
 * The runtime holds per-request state (the query object) that a page reads while
 * its render is still awaiting. A module-level bag means two concurrent requests
 * in one process see each other's state - `/api/slow?say=a` and `?say=f` both
 * reading `f`. That is a cross-user leak of whatever the query carries (a search
 * term, a token, a tenant id), so it gets its own gate.
 *
 * Run: npx tsx tests/test-query-isolation.ts
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { installContextStore, runWithContext, setRequestQuery, getRequestQuery, $query } from '../src/runtime/index.js';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

// ---- with a context store (the Node server): each request owns its bag --------
{
  const als = new AsyncLocalStorage<Record<string, unknown>>();
  installContextStore({
    getStore: () => als.getStore(),
    run: (store: Record<string, unknown>, fn: () => unknown) => als.run(store, fn),
  } as never);

  const request = (say: string, delay: number): Promise<string> =>
    runWithContext(async () => {
      setRequestQuery({ say });
      // Yield inside the render - this is the window where a shared bag leaks.
      await new Promise((r) => setTimeout(r, delay));
      return getRequestQuery().say;
    });

  const [a, f] = await Promise.all([request('a', 20), request('f', 1)]);
  assert(a === 'a', 'the first request keeps its own query across an await');
  assert(f === 'f', 'the second request keeps its own query');
  assert(a !== f, 'two concurrent requests do not read each other\'s query');

  // $query() is the page-facing read and must use the same scoped bag.
  const viaQuery = await runWithContext(async () => {
    setRequestQuery({ term: 'scoped' });
    await new Promise((r) => setTimeout(r, 5));
    return $query().term;
  });
  assert(viaQuery === 'scoped', '$query() reads the request-scoped bag, not a module-level one');

  // A request that sets nothing must not inherit the previous request's query.
  const empty = await runWithContext(async () => {
    await new Promise((r) => setTimeout(r, 1));
    return getRequestQuery();
  });
  assert(Object.keys(empty).length === 0, 'a fresh request scope starts with no query');

  // The prefetch override is request-scoped too. It used to be a module variable set before
  // an await and cleared after, so two concurrent prefetches overwrote each other …
  const { setPrefetchOverride } = await import('../src/runtime/index.js');
  const prefetch = (q: string, delay: number): Promise<string | undefined> =>
    runWithContext(async () => {
      setPrefetchOverride({ q });
      await new Promise((r) => setTimeout(r, delay));
      const seen = $query().q;
      setPrefetchOverride(null);
      return seen;
    });
  const [cats, dogs] = await Promise.all([prefetch('cats', 20), prefetch('dogs', 1)]);
  assert(cats === 'cats', 'a prefetch keeps its own query across an await');
  assert(dogs === 'dogs', 'a second concurrent prefetch keeps its own query');
  assert(cats === 'cats' && dogs === 'dogs', 'two concurrent prefetches do not overwrite each other');

  const afterPrefetch = await runWithContext(async () => $query().q);
  assert(afterPrefetch === undefined, 'the prefetch override does not leak into a later request');
}

// ---- without a store (edge / client): the old single-bag behaviour is intact --
{
  installContextStore(null);
  setRequestQuery({ say: 'edge' });
  assert(getRequestQuery().say === 'edge', 'without a context store the module-level bag still works (edge/client path)');
  assert($query().say === 'edge' || typeof location !== 'undefined', '$query() falls back to the module bag on a host with no store');
}

console.log(`\nAll query-isolation checks passed - ${checks} assertions.`);
