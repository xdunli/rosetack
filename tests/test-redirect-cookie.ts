/**
 * A cookie set during a render that redirects must ride the 3xx.
 *
 * The flash-message pattern - set a cookie, redirect, read it on the next
 * request - only works if the redirect response carries Set-Cookie. The
 * non-redirect path merged the cookies collected during the render; the
 * redirect path used to drop them, so the browser followed the 3xx and never
 * saw the cookie.
 *
 * This suite serves a fixture whose /redir page sets a cookie and then
 * redirects, and proves the 302 carries both Location and Set-Cookie.
 *
 * Run: npx tsx tests/test-redirect-cookie.ts  (from the repo root)
 */
import { spawn } from 'node:child_process';
import * as dns from 'node:dns';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { request } from 'node:http';
import { cleanupTmp } from './cleanup.mjs';

dns.setDefaultResultOrder('ipv4first');

const REPO = process.cwd();
const TSX = [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(REPO, 'src/cli/index.ts')];

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

function run(args: string[], cwd: string): Promise<{ code: number }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { cwd, stdio: 'ignore' });
    p.on('close', (code) => resolve({ code: code ?? 1 }));
  });
}

const dir = mkdtempSync(path.join(tmpdir(), 'rosetack-redir-cookie-'));
mkdirSync(path.join(dir, 'src', 'pages'), { recursive: true });
writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'redir-cookie', private: true, type: 'module' }));
writeFileSync(path.join(dir, 'src', 'pages', 'index.rose'), '<h1>home</h1>\n');
writeFileSync(path.join(dir, 'src', 'pages', 'redir.rose'), `<script>
  $setCookie('flash', 'hello', { maxAge: 30 });
  redirect('/', 302);
</script>
`);
writeFileSync(path.join(dir, 'src', 'pages', 'nf.rose'), `<script>
  $setCookie('seen', 'x', { maxAge: 30 });
  notFound();
</script>
`);

try {
  assert((await run([...TSX, 'build', '.'], dir)).code === 0, 'the fixture builds');

  const p = spawn(process.execPath, [...TSX, 'preview', '.'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('preview never printed a URL:\n' + out)), 60_000);
    const onData = (c: Buffer): void => {
      out += c;
      const m = out.match(/preview at https?:\/\/[^:\s]+:(\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    // wait until it answers
    for (let attempt = 0; attempt < 120; attempt++) {
      const up = await new Promise<boolean>((res) => {
        const probe = request(base + '/', (r) => { r.resume(); res(true); });
        probe.on('error', () => res(false));
        probe.end();
      });
      if (up) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const res = await new Promise<{ status: number; headers: Record<string, any> }>((resolve, reject) => {
      const req = request(base + '/redir', (r) => { r.resume(); resolve({ status: r.statusCode ?? 0, headers: r.headers }); });
      req.on('error', reject);
      req.end();
    });
    assert(res.status === 302, `the redirect answers 302 (got ${res.status})`);
    assert(res.headers.location === '/', 'the redirect names its target');
    const cookie = String(res.headers['set-cookie'] ?? '');
    assert(cookie.includes('flash=hello'), `the cookie set during the render rides the 302 (${cookie})`);

    const nf = await new Promise<{ status: number; headers: Record<string, any> }>((resolve, reject) => {
      const req = request(base + '/nf', (r) => { r.resume(); resolve({ status: r.statusCode ?? 0, headers: r.headers }); });
      req.on('error', reject);
      req.end();
    });
    assert(nf.status === 404, `notFound() answers 404 (got ${nf.status})`);
    assert(String(nf.headers['set-cookie'] ?? '').includes('seen=x'), 'a cookie set before notFound() rides the 404');
  } finally {
    if (process.platform === 'win32' && p.pid) {
      const { execSync } = await import('node:child_process');
      try { execSync(`taskkill /pid ${p.pid} /T /F`, { stdio: 'ignore' }); } catch { /* gone */ }
    } else {
      p.kill('SIGKILL');
    }
  }
} finally {
  cleanupTmp(dir, 'rosetack-redir-cookie');
}

console.log(`\nAll redirect-cookie checks passed - ${checks} assertions.`);
