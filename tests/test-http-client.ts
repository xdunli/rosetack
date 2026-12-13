/**
 * The server-side HTTP client.
 *
 * fetch alone has no timeout, no retries and no concurrency bound - the things
 * Go's http.Client gives for free. This client adds them on top of fetch, with
 * the safety rules that matter:
 *   1. an idempotent request retries on 5xx and eventually succeeds;
 *   2. a POST is never retried (a side effect must not double-fire);
 *   3. the timeout is a total budget, not per attempt;
 *   4. concurrency is bounded;
 *   5. a caller's AbortSignal cancels the request.
 *
 * It runs against a real local http server so the retry sees real responses.
 *
 * Run: npx tsx tests/test-http-client.ts  (from the repo root)
 */
import { createServer, type Server } from 'node:http';
import { HttpClient } from '../src/cli/http-client.ts';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

let hits = 0;
let posts = 0;
let concurrent = 0;
let maxConcurrent = 0;
const flaky = new Map<string, number>();
const server: Server = createServer((req, res) => {
  hits++;
  concurrent++;
  maxConcurrent = Math.max(maxConcurrent, concurrent);
  const key = req.url ?? '/';
  const seen = (flaky.get(key) ?? 0) + 1;
  flaky.set(key, seen);
  if (req.method === 'POST') posts++;
  const finish = (): void => { concurrent--; };
  if (key === '/flaky' && seen < 3) { res.statusCode = 503; res.on('finish', finish); res.end('busy'); return; }
  if (key === '/json') { res.statusCode = 200; res.setHeader('content-type','application/json'); res.on('finish', finish); res.end(JSON.stringify({ hello: 'world' })); return; }
  if (key === '/boom') { res.statusCode = 500; res.on('finish', finish); res.end('nope'); return; }
  if (key === '/slow') {
    setTimeout(() => { res.statusCode = 200; res.on('finish', finish); res.end('late'); }, 2000);
    return;
  }
  res.statusCode = 200;
  res.on('finish', finish);
  res.end('ok');
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const port = (server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}`;

try {
  // 1. idempotent retry
  const client = new HttpClient({ retries: 3, backoff: 10 });
  const flakyRes = await client.get(base + '/flaky');
  assert(flakyRes.status === 200, 'a GET retries through 503 and succeeds');

  // 2. POST is not retried
  const postRes = await client.post(base + '/post', { body: 'x' });
  assert(postRes.status === 200 && posts === 1, 'a POST is sent once, never retried');

  // 3. total timeout budget
  const t0 = Date.now();
  let timedOut = false;
  try { await new HttpClient({ timeout: 300, retries: 2 }).get(base + '/slow'); } catch (err) { timedOut = (err as Error).name === 'AbortError' || /timed out|abort/i.test((err as Error).message); }
  const elapsed = Date.now() - t0;
  assert(timedOut && elapsed < 1500, `the timeout is a total budget, not per attempt (${elapsed}ms)`);

  // 4. concurrency bound
  maxConcurrent = 0;
  const bounded = new HttpClient({ concurrency: 2 });
  await Promise.all(Array.from({ length: 6 }, () => bounded.get(base + '/ok')));
  assert(maxConcurrent <= 2, `at most 2 requests ran at once (saw ${maxConcurrent})`);

  // 5. caller cancellation
  const ac = new AbortController();
  const cancelled = new HttpClient({ timeout: 5000 }).get(base + '/slow', { signal: ac.signal });
  setTimeout(() => ac.abort(), 50);
  let aborted = false;
  try { await cancelled; } catch (err) { aborted = (err as Error).name === 'AbortError'; }
  assert(aborted, "a caller's AbortSignal cancels the request");
  // 6. json() parses a 2xx and throws a typed HttpError on 5xx
  const jsonClient = new HttpClient({ retries: 0 });
  const parsed = await jsonClient.json<{ hello: string }>(base + '/json');
  assert(parsed.hello === 'world', 'json() parses a 2xx body');
  let httpErr: any;
  try { await jsonClient.json(base + '/boom'); } catch (err) { httpErr = err; }
  assert(httpErr?.name === 'HttpError' && httpErr.status === 500 && httpErr.body === 'nope',
    'json() throws an HttpError carrying the status and body');
} finally {
  server.close();
}

console.log(`\nAll HTTP client checks passed - ${checks} assertions.`);
