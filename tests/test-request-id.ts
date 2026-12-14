/**
 * X-Request-Id propagation.
 *
 * A request id ties a client error report to a server log line. The server
 * accepts an upstream id (a proxy or the client may send one), generates one
 * otherwise, exposes it as getContext().requestId, and echoes it on the
 * response. This suite proves:
 *   1. a request with no id gets one generated and echoed;
 *   2. a sane upstream id is reused verbatim;
 *   3. an id with unsafe characters is replaced, never echoed raw.
 *
 * Run: npx tsx tests/test-request-id.ts  (from the repo root)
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
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'request-id-out-'));

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

function run(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { cwd: REPO });
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { out += c; });
    p.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

type Fetcher = (pathName: string, headers?: Record<string, string>) => Promise<{ status: number; headers: Record<string, any>; body: string }>;

async function withServer(fn: (get: Fetcher) => Promise<void>): Promise<void> {
  const p = spawn(process.execPath, [...TSX, 'preview', 'example', '--out', OUT], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const base = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('preview never printed a URL:\n' + out)), 60_000);
    const onData = (c: Buffer): void => {
      out += c;
      const m = out.match(/preview at http:\/\/(localhost|127\.0\.0\.1):(\d+)/);
      if (m) { clearTimeout(timer); resolve(`http://127.0.0.1:${m[2]}`); }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
  });
  const get: Fetcher = (pathName, headers = {}) => new Promise((resolve, reject) => {
    const req = request(base + pathName, { headers }, (res) => {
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
    p.kill('SIGKILL');
  }
}

await run([...TSX, 'build', 'example', '--out', OUT]);

await withServer(async (get) => {
  const page = await get('/buffered');
  assert(page.status === 200, 'the page renders');
  const id = String(page.headers['x-request-id'] ?? '');
  assert(id.length > 0, `a request id is generated and echoed (${id})`);

  const reused = await get('/buffered', { 'x-request-id': 'trace-abc-123' });
  assert(reused.headers['x-request-id'] === 'trace-abc-123', 'a sane upstream id is reused verbatim');

  const unsafeInput = 'bad/id with spaces<>';
  const unsafe = await get('/buffered', { 'x-request-id': unsafeInput });
  const unsafeId = String(unsafe.headers['x-request-id'] ?? '');
  assert(unsafeId.length > 0 && unsafeId !== unsafeInput, 'an unsafe id is replaced, not echoed raw');
});

console.log(`\nAll X-Request-Id checks passed - ${checks} assertions.`);
