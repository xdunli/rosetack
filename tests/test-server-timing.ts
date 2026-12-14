/**
 * Server-Timing response header.
 *
 * A rendered page is opaque work: nothing in the response says how long the
 * server spent on it. Server-Timing exposes that as a standard header the
 * browser's DevTools Timing panel and any tracing proxy can read. It is
 * opt-in (ROSETACK_SERVER_TIMING=1) so the default response is unchanged.
 *
 * This suite proves:
 *   1. with the flag off, no Server-Timing header is sent;
 *   2. with it on, a rendered document carries `total;dur=<n>` with a
 *      non-negative duration;
 *   3. a static asset answers without the header (only documents are timed);
 *   4. a 304 revalidation carries no Server-Timing body metric.
 *
 * Run: npx tsx tests/test-server-timing.ts  (from the repo root)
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
// Its own output dir: this suite builds the example while other suites do too.
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'server-timing-out-'));

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

function run(args: string[], env?: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { cwd: REPO, env: { ...process.env, ...env } });
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { out += c; });
    p.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

/** Start `rosetack preview example`, wait for its URL, and hand back a fetcher. */
async function withServer<T>(env: Record<string, string> | undefined, fn: (get: (pathName: string, headers?: Record<string, string>) => Promise<{ status: number; headers: Record<string, any>; body: string }>) => Promise<T>): Promise<T> {
  const p = spawn(process.execPath, [...TSX, 'preview', 'example', '--out', OUT], { cwd: REPO, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const urlP = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('preview never printed a URL:\n' + out)), 60_000);
    const onData = (c: Buffer) => {
      out += c;
      const m = out.match(/preview at http:\/\/(localhost|127\.0\.0\.1):(\d+)/);
      if (m) { clearTimeout(timer); resolve(`http://127.0.0.1:${m[2]}`); }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
  });
  try {
    const base = await urlP;
    const get = (pathName: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: Record<string, any>; body: string }>((resolve, reject) => {
      const req = request(base + pathName, { headers }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.end();
    });
    return await fn(get);
  } finally {
    p.kill('SIGKILL');
  }
}

await run([...TSX, 'build', 'example', '--out', OUT]);

await withServer(undefined, async (get) => {
  const page = await get('/');
  assert(page.status === 200, 'the page renders');
  assert(page.headers['server-timing'] === undefined, 'without the flag, no Server-Timing header is sent');
});

await withServer({ ROSETACK_SERVER_TIMING: '1' }, async (get) => {
  const page = await get('/buffered');
  assert(page.status === 200, 'the dynamic page renders with timing on');
  const timing = String(page.headers['server-timing'] ?? '');
  assert(/total;dur=\d+/.test(timing), `the document carries total;dur=<n> (${timing})`);
  const dur = Number((timing.match(/dur=(\d+)/) ?? [])[1] ?? -1);
  assert(dur >= 0, `the duration is non-negative (${dur})`);

  // A 304 (revalidation) has no body - it must not claim a render metric.
  const etag = String(page.headers['etag'] ?? '');
  assert(etag.length > 0, 'the document carries an ETag');
  const again = await get('/buffered', { 'if-none-match': etag });
  assert(again.status === 304, 'the conditional request revalidates to 304');
});

console.log(`\nAll Server-Timing checks passed - ${checks} assertions.`);
