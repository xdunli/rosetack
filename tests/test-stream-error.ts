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
 *      committed), so the failure arrives in-band - status 500 plus the error
 *      notice that flags document.documentElement.dataset.renderError.
 *
 * Run: npx tsx tests/test-stream-error.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProject } from '../src/compiler/index.ts';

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

const root = mkdtempSync(join(tmpdir(), 'rosetack-stream-error-'));
try {
  const pages = join(root, 'src', 'pages');
  mkdirSync(pages, { recursive: true });
  writeFileSync(join(pages, '_layout.rose'), '<div class="app"><slot /></div>\n');
  writeFileSync(join(pages, 'index.rose'), '<h1>normal page</h1>\n');
  writeFileSync(join(pages, 'fail.rose'), `<script>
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
    const chunks: Array<{ chunk: string; t: number }> = [];
    const status = await server.renderPageStream(pathname, (chunk: string) => chunks.push({ chunk, t: Date.now() }), SHELL, '<script type="module"></script>');
    return { status, text: chunks.map((c) => c.chunk).join(''), chunks };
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

  // === 4. Late failure: shell out, failure reported in-band ===
  const late = await collect('/late-fail');
  assert(late.status === 500, `a render failing after the shell returns 500 (got ${late.status})`);
  assert(late.text.includes(SHELL), 'the late failure already flushed the shell');
  assert(late.text.includes('dataset.renderError'), 'the late failure writes the in-band error notice');
  assert(late.text.includes('500'), 'the late failure stream carries an error page');
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nAll streaming-error checks passed - ${checks} assertions`);
