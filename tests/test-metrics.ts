/**
 * Prometheus metrics on the Node server.
 *
 * The Go server has always answered /metrics; the Node serve did not, so the
 * same app on two runtimes exposed different observability. This suite proves
 * the Node server now matches:
 *   1. GET /metrics answers the Prometheus text format with the rosetack_*
 *      series (requests by code, duration sum/count, in-flight, uptime);
 *   2. serving pages increments the request counter and the duration count;
 *   3. ROSETACK_METRICS=0 turns the endpoint off (it falls through to 404).
 *
 * Run: npx tsx tests/test-metrics.ts  (from the repo root)
 */
import { spawn } from 'node:child_process';
import * as dns from 'node:dns';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { request } from 'node:http';

dns.setDefaultResultOrder('ipv4first');

const REPO = process.cwd();
const TSX = [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(REPO, 'src/cli/index.ts')];
// Its own output dir: the example is built and served while other suites do the same.
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'metrics-out-'));

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

function run(args: string[]): Promise<{ code: number }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { cwd: REPO, stdio: 'ignore' });
    p.on('close', (code) => resolve({ code: code ?? 1 }));
  });
}

let logLines: string[] = [];
type Fetcher = (pathName: string) => Promise<{ status: number; headers: Record<string, any>; body: string }>;

async function withServe(env: Record<string, string>, fn: (get: Fetcher) => Promise<void>): Promise<void> {
  const p = spawn(process.execPath, [...TSX, 'serve', 'example', '--out', OUT], { cwd: REPO, env: { ...process.env, rosetack_WORKERS: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  logLines = [];
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('serve never printed a URL:\n' + out)), 60_000);
    const onData = (c: Buffer): void => {
      out += c;
      const m = out.match(/listening on https?:\/\/[^:\s]+:(\d+)/) ?? out.match(/(?:serve|preview)[^\n]*?:(\d{2,5})\b/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.stdout.on('data', (c: Buffer) => { for (const l of c.toString().split(String.fromCharCode(10))) if (l.trim()) logLines.push(l); });
  });
  const base = `http://127.0.0.1:${port}`;
  // The URL is printed before the socket accepts; wait until it answers.
  for (let attempt = 0; attempt < 120; attempt++) {
    const up = await new Promise<boolean>((res) => {
      const probe = request(base + '/', (r) => { r.resume(); res(true); });
      probe.on('error', () => res(false));
      probe.end();
    });
    if (up) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const get: Fetcher = (pathName) => new Promise((resolve, reject) => {
    const req = request(base + pathName, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    await fn(get);
  } finally {
    if (process.platform === 'win32' && p.pid) {
      const { execSync } = await import('node:child_process');
      try { execSync(`taskkill /pid ${p.pid} /T /F`, { stdio: 'ignore' }); } catch { /* gone */ }
    } else {
      p.kill('SIGKILL');
    }
  }
}

await run([...TSX, 'build', 'example', '--out', OUT]);

await withServe({}, async (get) => {
  // Traffic first, so the counters are not empty.
  await get('/');
  await get('/garden');
  const m = await get('/metrics');
  assert(m.status === 200, 'GET /metrics answers 200');
  assert(String(m.headers['content-type'] ?? '').includes('text/plain'), 'it is served as text/plain');
  assert(/# TYPE rosetack_http_requests_total counter/.test(m.body), 'the request counter is declared');
  assert(/rosetack_http_requests_total\{code="200"\} \d+/.test(m.body), 'a 200 request is counted');
  assert(/# TYPE rosetack_http_request_duration_seconds summary/.test(m.body), 'the duration summary is declared');
  assert(/rosetack_http_request_duration_seconds_count [1-9]\d*/.test(m.body), 'the duration count is non-zero after traffic');
  assert(/rosetack_http_requests_in_flight \d+/.test(m.body), 'the in-flight gauge is present');
  assert(/rosetack_uptime_seconds [\d.]+/.test(m.body), 'the uptime gauge is present');
  assert(/# TYPE rosetack_jobs_queued gauge/.test(m.body), 'the durable job queue exports its gauges');
  assert(/rosetack_jobs_dead \d+/.test(m.body), 'the dead-job gauge is present');

  const health = await get('/healthz');
  assert(health.status === 200 && health.body === 'ok', 'GET /healthz answers ok');
  assert(health.headers['cache-control'] === 'no-store', 'a probe is never cached');
  const ready = await get('/readyz');
  assert(ready.status === 200 && ready.body === 'ready', 'GET /readyz answers ready once the app is loaded');
});

await withServe({ ROSETACK_METRICS: '0' }, async (get) => {
  const m = await get('/metrics');
  assert(m.status !== 200, 'ROSETACK_METRICS=0 turns the endpoint off');
});

// JSON access log: one object per request, carrying the request id.
await withServe({ ROSETACK_LOG_FORMAT: 'json' }, async (get) => {
  await get('/buffered');
  await new Promise((r) => setTimeout(r, 100)); // let the finish event flush
  const line = logLines.find((l) => l.includes('"url":"/buffered"'));
  assert(!!line, 'a JSON access line is emitted for the request');
  const obj = JSON.parse(line!);
  assert(obj.method === 'GET' && obj.status === 200 && typeof obj.ms === 'number', 'the JSON line carries method, status and duration');
  assert(typeof obj.requestId === 'string' && obj.requestId.length > 0, 'the JSON line carries the request id');
});

console.log(`\nAll metrics checks passed - ${checks} assertions.`);
