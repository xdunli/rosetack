# The server memo (`$kv`) and stale-while-revalidate

`$kv` caches one expensive computation on the server for a TTL. Inside the TTL
every request reads the cached value; past it the value used to be thrown away,
which meant the next reader paid the full compute again - and, worse, every
request that arrived during that recompute waited on it.

```
let posts = $kv(() => fetchFeed(), 300)   // page declaration form
```

## What the cache does now

| state | what a reader gets | what happens behind it |
|---|---|---|
| fresh (inside the TTL) | the cached value, immediately | nothing |
| expired | **the stale value, immediately** | ONE background recompute refreshes the entry |
| cold (no entry) | waits for the compute | concurrent readers share that one compute |

So a warm key never stalls a render on its own refresh: the response carries the
value from a moment ago and the next request sees the fresh one. That is
stale-while-revalidate, and it is the whole point - a hot key whose TTL expires
is exactly when the compute is most expensive to repeat in the request path.

## API

The page declaration form is unchanged:

```rose
<script>
  let feed = $kv(() => fetchFeed(), 300);
</script>
<p>{feed}</p>
```

The compiled key carries the request fingerprint (cookie, query, language), so
two visitors never share an entry whose compute read the request.

The store itself is available on the server bundle:

```ts
kv.get(key)      // the value while fresh, undefined once expired
kv.peek(key)     // { v, exp, stale? } - the raw entry, for a caller that must inspect it
kv.set(key, v, ttlSeconds)
kv.del(key)
kv.has(key)      // true only inside the TTL
await $kv(key, compute, ttlSeconds, { fresh: true })  // skip the stale answer, wait for the recompute
```

`{ fresh: true }` is for the caller that cannot serve a stale value at all, such
as a write path that must observe its own change. It waits for the recompute
instead of answering from the expired entry.

## Failure behaviour

- A background refresh that throws leaves the stale value serving; the key is
  freed so the next reader retries. A refresh error never empties the cache and
  never leaves a key permanently in-flight.
- `kv.get` and `kv.has` agree on expiry: both answer only a fresh entry
  (`get` returns `undefined` and `has` returns `false` once the TTL passes).
  The stale value is still in the store and is what `kv.peek` and the
  `$kv` memo read while the background refresh runs.
- A hand-set key (`kv.set('x', v)`) reads back verbatim; the request fingerprint
  is only appended to keys the compiler generates for a page declaration.

## Concurrent cold readers

The in-flight map is unchanged: N simultaneous misses on a cold key share ONE
compute. Stale-while-revalidate extends the same rule to the refresh - many
readers arriving while a refresh runs all answer from the stale value, and
exactly one recompute is started.

## Storage

The store is per-worker in-memory, keyed by string, with a TTL per entry. It
prunes expired entries when it grows past 1000 keys and clears at 2000, so an
unbounded key space cannot grow the worker without limit.

## Tests

`tests/test-kv-isolation.ts` covers the per-request fingerprinting;
`tests/test-kv-swr.ts` covers the stale answer, the single background refresh,
the refreshed value, `{ fresh: true }`, a failing refresh, and the cold-reader
merge.