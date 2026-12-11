# $shared - cross-island store

`$shared(initial)` creates one reactive box every island (and the app
boundary) on the same page reads and writes. SSR serializes it once in the
document state; clients resume it and then keep one live instance. A write in
any island notifies every subscriber - fine-grained, zero-hydration, no
re-render of the whole page.

```rose
<script>
  const cart = $shared({ items: [], total: 0 });
</script>

{#island name="mini-cart"}
  <MiniCart cart={cart} />
{/island}
{#island name="checkout"}
  <Checkout cart={cart} />
{/island}
```

## Runtime API

```ts
import { $shared } from 'rosetack/runtime';

const cart = $shared({ items: [], total: 0 });

cart.get();          // { items: [], total: 0 }
cart.set({ items: ['a'], total: 5 });   // every subscriber re-runs
cart.subscribe(fn => { /* any island's wire() effect */ });
```

`$shared` boxes live in the same signal map `$state`/`$store` use, keyed by a
stable declaration-order id (`__shared:1`, `__shared:2` …), so they serialize
with `serializeState()` and resume with `resumeState()` exactly like any signal.

## Zero-hydration contract

- **No hydration**: the island's server DOM is adopted; `$shared` only adds a
  reactive box read/written by closures - no second render, no virtual DOM,
  no diff.
- **Serialized once**: SSR ships the value in `#__rosetack_state`; clients
  resume it via `resumeState()`, so every island starts from the same value.
- **One instance per page**: the same `$shared()` declaration (imported or
  captured by every island) is one box. Writes fan out to every subscriber.

## Serializable-only

Values must be JSON-serializable - the same limit as `$store`, because the
store rides the document state and any store transport:

- allowed: `null`, booleans, numbers, strings, arrays, plain objects of the
  same;
- rejected explicitly: functions, `Date`, class instances, `Map`/`Set`, DOM
  nodes. Writing or initializing one throws
  `[rosetack] $shared: only JSON-serializable values may be stored`.

## $shared vs $store

| | `$store(name, initial)` | `$shared(initial)` |
|---|---|---|
| Scope | Every request in this process (+ transport workers) | One page: every island + the app boundary |
| Lifetime | Process-wide | Document-wide (resumed per load) |
| Writes fan out | Through the SSE store channel | Through the page's signal graph |
| Seeded by | payload literal on native exports | the document state script |
| Typical use | server-side shared counters, caches | a cart / theme / UI state shared across islands |

See `tests/test-shared.ts` for multi-island sharing, update fan-out, the
serialization limit, and SSR→client consistency.
