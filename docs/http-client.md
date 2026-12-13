# The server HTTP client

`fetch` has no timeout, no retries and no concurrency bound. Go's
`http.Client` gives all three for free, and server code that calls another
service needs them. `HttpClient` adds them on top of `fetch`, so it runs on
Node, Bun, Deno and edge runtimes alike.

```ts
import { HttpClient } from 'rosetack/http-client';

const api = new HttpClient({ timeout: 5000, retries: 2, backoff: 200, concurrency: 8 });
const res = await api.get('https://api.example.com/items');
```

## Options

| option | default | meaning |
|---|---|---|
| `timeout` | 10000 | total budget in ms across every attempt |
| `retries` | 2 | extra attempts on 5xx / 429 / network errors |
| `backoff` | 200 | base ms, doubled per retry, capped by the remaining budget |
| `concurrency` | 0 (unbounded) | max simultaneous requests |
| `onAttempt` | - | called once per attempt with method, url, status/error and ms |

`json<T>(url, init)` requests and parses JSON, throwing a typed `HttpError`
(carrying the `Response`, status and body) on a non-2xx.

`get` / `post` / `put` / `delete` are shorthands. Per-request overrides
(`timeout`, `retries`, `signal`) go in the init object.

## Safety rules

- Only idempotent methods (GET, HEAD, OPTIONS, PUT, DELETE) are retried. A POST
  is sent once: a retry could double a side effect.
- A body is snapshotted before a retry, because a Request body reads only once.
- The timeout counts from the start of the call, so retries cannot stretch it.
- A caller's `AbortSignal` ends every attempt at once.

## Tests

`tests/test-http-client.ts` runs against a real local server: retry through
503, POST never retried, the total timeout budget, the concurrency bound, and
caller cancellation.
