# Same-request coalescing

Under a burst — a launch, a crawler sweep, a client retry storm — every request for
one cold key used to run the same render, and all but the last result were thrown
away. The production server now keeps **one** in-flight render per key and lets every
other request ride it.

## What is shared

Only the **anonymous, replayable GET** is coalesced:

| request | shared? |
|---|---|
| `GET` without a `Cookie` | yes |
| `GET` with a `Cookie` | no — the session is that visitor's |
| `HEAD` | no |
| `POST` and other methods | no |

The key is the same representation key the hot cache uses — pathname plus the
negotiated dimensions (`Accept-Language`, the route's declared `hotVary` headers).
Two different representations never merge.

## What is never shared

- **A failure.** Every waiter sees the same rejection; the slot is dropped at once,
  so the next request retries instead of replaying the error.
- **A result that outlives the timeout** (30 s by default). Waiters take the normal
  error path, and the slot is released when the abandoned render settles.
- **Caching.** Coalescing does not write the hot cache or the tag index. The caller
  still fills them, with its own generation and epoch checks, so an invalidation that
  lands mid-render is respected exactly as before.

## Cost

One extra `Promise` per in-flight key and a `Map` lookup on the request path. No
timers are armed for renders that finish quickly; the timeout timer is unref'd.

## Measuring it

`src/cli/coalesce.ts` exposes counters for a development build:

```ts
inflight.renders    // renders this process actually started
inflight.coalesced  // waiters that rode someone else's render
```

The server does not print them; a deployment that wants them can read them from the
same module in a dev-only branch.