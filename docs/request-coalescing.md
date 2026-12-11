# Same-request coalescing

Under a burst — a launch, a crawler sweep, a client retry storm — every request for
one cold key used to run the same render, and all but the last result were thrown
away. The production server now keeps **one** in-flight render per key and lets every
other request ride it. The in-flight registry itself is
[`src/cli/coalesce.ts`](../src/cli/coalesce.ts).

## What is shared

Only the **anonymous, replayable GET** is coalesced:

| request | shared? |
|---|---|
| `GET` without a `Cookie` | yes |
| `GET` with a `Cookie` | no — the session is that visitor's |
| `HEAD` | no |
| `POST` and other methods | no |

The key is the hot-cache representation key — pathname plus the negotiated
dimensions (`Accept-Language`, the route's declared `hotVary` headers) — **plus the
query string**. The hot cache drops the query on purpose (a `revalidateTag('posts')`
must match `/posts?page=2` by pathname), but a render may read it through `$query()`,
so `/search?q=rose` and `/search?q=thorn` are two different renders and never merge.

## What is shared between waiters

The render is **buffered** first (status, headers, ETag, the render's cache tags and
the body bytes). A Web `Response` body is single-use, so the shared object can never
be the `Response` itself: every waiter replays the same bytes from the shared buffer.

A result is only shareable when it carries no per-response artefact:

- **Set-Cookie** — an anonymous render that sets a cookie is one visitor's session:
  the owner consumes it, a joiner renders its own copy;
- **A CSP nonce** — minted per response, never replayed;
- **An event stream** — one reader, one socket.

The owner is the request that created the in-flight entry (`runWithOwner`). Only
the owner fills the hot cache, and it does so inside its own render, before the
promise resolves.

## What is never shared

- **A failure.** Every waiter sees the same rejection; the slot is dropped at once,
  so the next request retries instead of replaying the error. No retry happens inside
  the shared task — a retry storm is exactly what coalescing exists to absorb.
- **A result that outlives the timeout** (30 s by default,
  `ROSETACK_COALESCE_TIMEOUT_MS`, `0` disables the bound for background work). The
  bound is measured **from the render's start**, not from each waiter's join: a
  request that joins late waits only the remaining budget. The slot is cleared at the
  deadline, so a request arriving after it starts a fresh render instead of joining
  a task that already failed its budget. Waiters take the normal error path; the
  abandoned task keeps running but its scope reports `wasAbandoned()`, and no cache
  write happens for it.
- **Cross-invalidation results.** A request's coalescing generation is its
  `hotGen:epoch` pair at arrival. A request that started **after** an invalidation
  never rides an in-flight render that started before it; it renders its own copy.
  The old task may still finish, and its write-back is refused by the existing
  generation/epoch checks, exactly as before.
- **Caching.** Coalescing does not hand a cache entry to a joiner and never bypasses
  the fill guards. The owner's fill still refuses `no-store`/`private`/nonce
  responses, a 404 past the cache cap, and a stale generation/epoch.

## The ISR rebuild lane

The preview/ISR background rebuild (`revalidateInBackground`) uses the same
registry with no waiter bound: a burst of stale requests rides **one** rebuild per
`(file, epoch)` instead of the old "first wins, the rest re-queue" busy set. Every
write re-checks the epoch, and an abandoned/stale task removes only its own bytes.

## Cost

One extra `Promise` per in-flight key and a `Map` lookup on the request path. The
waiter timer is armed per wait and **not** unref'd: while a waiter is pending, that
timer is the work keeping the process alive.

## Measuring it

`KeyedInflight.stats()` reports `renders`, `coalesced`, `timeouts`, `failures` and
`size`. The production server also accepts:

- `ROSETACK_COALESCE_LOG=1` — one stdout line per join and per timeout. Off by
  default; there is no header, route or public API for it.

## Tests

`npm run test:coalesce` drives both halves: the registry (coalescing, failure
isolation, retry-after-failure, different keys in parallel, the timeout measured
from the start, generation-scoped joining, abandoned-task scope, ownership) and a
real `dist/prod.mjs` server (a cold burst renders once, a revalidation mid-render
never serves the old bytes, a failing burst is all 500 then recovers, an abandoned
render never becomes a cache HIT).