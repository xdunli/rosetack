/**
 * test-stream-error.ts - what a streamed render reports when it fails.
 *
 * The streaming contract used to hide every failure: the shell (and with it
 * the 200) was written before the render even started, so a page whose $data
 * throws answered 200 with an error page inside - and the caller never knew.
 * This suite builds a real app and drives the generated server bundle:
 *
 *   1. a fast-failing page: no shell chunk at all, renderPageStream returns 500
 *      (the caller can still send a real 500 status line);
 *   2. a normal page: 200, shell first, then the page content;
 *   3. a slow-but-successful page: the shell is flushed after the hold window
 *      (before $data resolves), the content follows, status 200;
 *   4. a page that fails AFTER the hold window: the shell is out (a 200 is
 *      committed), so the failure arrives in-band - status 500, the error page
 *      and the dev detail stay in the document, and the script only flags
 *      document.documentElement.dataset.renderError (it never rewrites body);
 *   5. the hold window is configurable: 0 flushes the shell immediately, the
 *      default still waits;
 *   6. over the Node HTTP server, a fast-failing stream answers a real 500
 *      with a complete error document (not a bare fragment).
 *
 * Run: npx tsx tests/test-stream-error.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { buildProject } from '../src/compiler/index.ts';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
const assert = (cond: boolean, msg: string) => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A port that is free right now (the serve process below binds it). */
const takePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, () => {
    const { port } = s.address() as AddressInfo;
    s.close(() => resolve(port));
  });
});

async function stopChild(p: ChildProcess): Promise<void> {
  if (p.exitCode !== null || p.signalCode !== null) return;
  p.kill();
  await Promise.race([new Promise((r) => p.once('close', r)), sleep(2000)]);
}

const root = mkdtempSync(join(tmpdir(), 'rosetack-stream-error-'));
try {
  const pages = join(root, 'src', 'pages');
  mkdirSync(pages, { recursive: true });
  writeFileSync(join(pages, '_layout.rose'), '<div class="app"><slot /></div>\n');
  writeFileSync(join(pages, 'index.rose'), '<h1>normal page</h1>\n');
  // A distinctive error page: the late-failure stream must keep it.
  writeFileSync(join(pages, '500.rose'), '<h1>Custom 500 page</h1><p>The stream failed, the garden is fine.</p>\n');
  writeFileSync(join(pages, 'fail.rose'), `<script>
  // Explicit csr keeps auto zero-JS from routing this through the buffered path.
  export const csr = true;
  let value = $data(async () => { throw new Error('the data source is down'); });
</script>
<p>{value()}</p>
`);
  // Fails only after the shell hold window, so the shell is already out.
  writeFileSync(join(pages, 'late-fail.rose'), `<script>
  let value = $data(async () => { await new Promise((r) => setTimeout(r, 150)); throw new Error('late failure'); });
</script>
<p>{value()}</p>
`);
  // Succeeds only after the hold window: the shell must still come first.
  writeFileSync(join(pages, 'slow.rose'), `<script>
  let value = $data(async () => {
    await new Promise((r) => setTimeout(r, 150));
    globalThis.__streamSlowResolved = Date.now();
    return 'slow content';
  });
</script>
<p>{value()}</p>
`);

  const out = join(root, 'dist');
  await buildProject(root, out);
  const server: any = await import(pathToFileURL(join(out, 'server.js')).href);

  const SHELL = '<!DOCTYPE html><html><body><div id="app">';
  const collect = async (pathname: string) => {
    const startedAt = Date.now();
    const chunks: Array<{ chunk: string; t: number }> = [];
    const status = await server.renderPageStream(pathname, (chunk: string) => chunks.push({ chunk, t: Date.now() }), SHELL, '<script type="module"></script>');
    return { status, text: chunks.map((c) => c.chunk).join(''), chunks, startedAt };
  };

  // === 1. Fast failure: no shell, a real 500 to report ===
  const failed = await collect('/fail');
  assert(failed.status === 500, `a fast-failing render returns 500 (got ${failed.status})`);
  assert(!failed.text.includes(SHELL), 'a fast-failing render writes NO shell - the caller can still answer 500');

  // === 2. Normal page: shell then content, 200 ===
  const normal = await collect('/');
  assert(normal.status === 200, `a normal page streams 200 (got ${normal.status})`);
  assert(normal.text.startsWith(SHELL), 'the normal stream opens with the shell');
  assert(normal.text.includes('normal page'), 'the normal stream carries the page content');
  assert(normal.text.indexOf(SHELL) < normal.text.indexOf('normal page'), 'the shell is written before the content');

  // === 3. Slow success: shell first (after the hold), content later ===
  (globalThis as any).__streamSlowResolved = 0;
  const slow = await collect('/slow');
  const shellChunk = slow.chunks.find((c) => c.chunk.includes(SHELL));
  assert(slow.status === 200, `a slow page still streams 200 (got ${slow.status})`);
  assert(shellChunk !== undefined, 'the slow page streams its shell');
  assert(slow.text.includes('slow content'), 'the slow page content arrives after the shell');
  assert((globalThis as any).__streamSlowResolved > 0 && shellChunk!.t < (globalThis as any).__streamSlowResolved,
    'the shell is flushed before the slow $data resolves (the hold window is a bound, not a wait for the whole render)');
  assert(shellChunk!.t - slow.startedAt >= 30, `the default hold waits before flushing the shell (${shellChunk!.t - slow.startedAt}ms)`);

  // === 4. Late failure: shell out, failure reported in-band and the content kept ===
  process.env.rosetack_DEV = '1';
  const late = await collect('/late-fail');
  delete process.env.rosetack_DEV;
  assert(late.status === 500, `a render failing after the shell returns 500 (got ${late.status})`);
  assert(late.text.includes(SHELL), 'the late failure already flushed the shell');
  assert(late.text.includes('Custom 500 page'), 'the late failure stream keeps the error page content');
  assert(late.text.includes('late failure'), 'the late failure stream keeps the dev detail in dev mode');
  assert(!late.text.includes('innerHTML='), 'the in-band error script never replaces the body');
  assert(late.text.includes("document.documentElement.dataset.renderError='1'"), 'the late failure flags the document element');
  // Execute the script like a browser: the error page and the dev detail must survive it.
  const dom = new JSDOM(late.text, { runScripts: 'dangerously' });
  assert(dom.window.document.documentElement.dataset.renderError === '1', 'the executed script sets dataset.renderError');
  assert(dom.window.document.body.textContent!.includes('Custom 500 page'), 'after the script runs, the body still carries the error page');
  assert(dom.window.document.body.textContent!.includes('late failure'), 'after the script runs, the body still carries the dev detail');
  dom.window.close();

  // === 5. The hold window is configurable: 0 flushes the shell at once ===
  process.env.ROSETACK_STREAM_SHELL_DELAY_MS = '0';
  (globalThis as any).__streamSlowResolved = 0;
  const immediate = await collect('/slow');
  delete process.env.ROSETACK_STREAM_SHELL_DELAY_MS;
  const immediateShell = immediate.chunks.find((c) => c.chunk.includes(SHELL));
  assert(immediate.status === 200, `an immediate-shell page still streams 200 (got ${immediate.status})`);
  assert(immediateShell !== undefined, 'the 0ms hold still writes the shell');
  assert(immediateShell!.t - immediate.startedAt < 50, `0ms flushes the shell immediately (${immediateShell!.t - immediate.startedAt}ms)`);

  // === 6. Node HTTP layer: a fast-failing stream is a real 500 document ===
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const tsxCli = join(repo, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const cli = join(repo, 'src', 'cli', 'index.ts');
  const port = await takePort();
  const child = spawn(process.execPath, [tsxCli, cli, 'serve'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), rosetack_WORKERS: '1', rosetack_DEV: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout!.setEncoding('utf8').on('data', (c: string) => { log += c; });
  child.stderr!.setEncoding('utf8').on('data', (c: string) => { log += c; });
  try {
    const base = `http://localhost:${port}`;
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      try {
        const r = await fetch(base + '/');
        await r.text();
        up = r.status === 200;
      } catch { await sleep(100); }
    }
    assert(up, `the Node server started (${log.slice(-300)})`);
    const nodeRes = await fetch(base + '/fail', { headers: { 'accept-encoding': 'identity' } });
    const nodeBody = await nodeRes.text();
    assert(nodeRes.status === 500, `a fast-failing stream over Node HTTP is a real 500 (got ${nodeRes.status})`);
    assert(nodeBody.startsWith('<!DOCTYPE html>'), 'the Node 500 is a complete document, not a bare fragment');
    assert(nodeBody.includes('<head>') && nodeBody.includes('<body>'), 'the Node 500 carries head and body');
    assert(nodeBody.includes("document.documentElement.dataset.renderError='1'"), 'the Node 500 marks the failed render');
    assert(nodeBody.includes('the data source is down'), 'the Node 500 carries the dev detail');
    await sleep(100);
    assert(log.includes('streaming render failed for /fail'), 'the Node server logs the streaming failure');
  } finally {
    await stopChild(child);
  }
} finally {
  cleanupTmp(root, 'rosetack-stream-error');
}

console.log(`\nAll streaming-error checks passed - ${checks} assertions`);
