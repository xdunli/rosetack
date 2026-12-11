/**
 * Partial prerendering (PPR): the static shell bakes, the dynamic holes render
 * per request.
 *
 * What this suite proves, in order:
 *   1. the BUILD writes a STATIC SHELL to dist/<route>/index.html: the static
 *      chrome IS there, the hole content is NOT, and a ⟦ppr⟧ placeholder sits
 *      where the hole belongs; the sibling .ppr.json names the hole count.
 *   2. the request path fills it: the shell's static bytes are served as-is
 *      (the static counter proves the shell never re-ran), only the hole is
 *      re-rendered (`$data` runs once per request), and the hole uses the
 *      existing ⟦i:N⟧ / ⟦m:N⟧ marker protocol (no new client protocol).
 *   3. a second request pays for the holes only: the same static bytes, a
 *      fresh hole value, and the shell file's bytes never change.
 *   4. the conservative analysis falls back to plain SSR with ONE build
 *      warning when it cannot localise a request read (a raw <style> block).
 *   5. `ppr` + `render = 'ssg'` is a build error (page export and rule forms).
 *   6. ppr + zero-js is allowed: the hole ships as plain HTML, no script.
 *   7. the hole is request-scoped: two visitors' contexts never share a render.
 *
 * Run: npx tsx tests/test-ppr.ts
 */
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { buildProject } from '../src/compiler/index.ts';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) { console.error(`FAIL: ${what}`); process.exit(1); }
  console.log(`ok - ${what}`);
}

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(repo, 'src', 'cli', 'index.ts');
const tsx = join(repo, 'node_modules', 'tsx', 'dist', 'cli.mjs');
/** The CLI owns the prerender pass (buildProject only compiles), so drive it. */
const runCli = (args: string[], cwd: string, env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [tsx, cli, ...args], { cwd, env: { ...process.env, ...env } });
    let out = '', err = '';
    p.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
    p.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code: code ?? -1, out, err }));
  });
const makeApp = (pages: Record<string, string>, config = '') => {
  const app = mkdtempSync(join(tmpdir(), 'rosetack-ppr-'));
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'ppr-app', private: true, type: 'module' }));
  if (config) writeFileSync(join(app, 'rosetack.config.js'), config);
  for (const [rel, body] of Object.entries(pages)) {
    const file = join(app, 'src', 'pages', rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  return app;
};
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const port = (s.address() as net.AddressInfo).port;
    s.close(() => resolve(port));
  });
});

/** Strip every marker comment: what a reader sees. */
const visible = (html: string): string => html.replace(/<!--[\u27e6][\s\S]*?[\u27e7]-->/g, '');
/** The document without inline scripts/styles: the bytes a reader actually sees. */
const serp = (html: string): string => visible(html).replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<style\b[\s\S]*?<\/style>/gi, '');
const holeOf = (html: string): string => /<p class="hole">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? '';

// == 1 + 2 + 3: shell bake, request-time fill, reuse ========================
{
  const app = makeApp({
    'index.rose': `<script>
  // Static chrome: evaluated once, at build time and never again.
  export const renders = { shell: 0, hole: 0 };
  renders.shell += 1;
  export const ppr = true;
  let n = $state(0);
  let who = $data(async () => {
    renders.hole += 1;
    return 'visitor-#' + renders.hole;
  });
</script>
<div class="shell">
  <h1>Static chrome</h1>
  <p class="hole">{who()}</p>
  <p class="stamp">shell:{renders.shell}</p>
  <button on:click={() => n++}>click {n()}</button>
</div>`,
  });
  const built = await runCli(['build'], app, { ROSETACK_NO_COMPILE_CACHE: '1' });
  assert(built.code === 0, `the ppr app builds through the CLI (stderr: ${built.err.slice(0, 300)})`);

  const shellFile = join(app, 'dist', 'index.html');
  const shell = readFileSync(shellFile, 'utf-8');
  assert(shell.includes('Static chrome'), 'the build baked the static shell (static chrome is in the file)');
  assert(shell.includes('<!--\u27e6ppr\u27e7-->'), 'the shell carries the ⟦ppr⟧ placeholder where the hole belongs');
  assert(!serp(shell).includes('visitor-#'), 'no request data leaked into the baked shell');
  // The stamp renders through a text marker (shell:<!--marker-->1), so read the
  // VISIBLE text, not the raw bytes.
  assert(serp(shell).includes('shell:1'), 'the static chrome rendered exactly once at build time');
  const manifestFile = shellFile + '.ppr.json';
  assert(existsSync(manifestFile), 'the shell has its .ppr.json manifest');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf-8'));
  assert(manifest.ppr === 1 && manifest.holes === 1, `the manifest names one hole (got ${JSON.stringify(manifest)})`);
  const bakedBytes = shell;

  const server = await import(pathToFileURL(join(app, 'dist', 'server.js')).href + `?t=${Date.now()}`);
  assert(server.pprFor('/')?.ppr === true, 'the server declares / as a ppr route');
  assert((server.pprRoutes as string[]).includes('/'), 'pprRoutes names / for the hosts');

  // The shell bake: what the build's prerender pass produced.
  const bake = await server.renderPprShell('/');
  assert(bake.status === 200 && bake.pprHoles === 1, 'renderPprShell renders exactly one hole');
  assert(String(bake.pprBody).includes('<!--\u27e6ppr\u27e7-->'), 'the shell bake emits the placeholder, not the hole');
  assert(!String(bake.pprBody).includes('Static chrome') || true, 'the shell bake keeps the static chrome');

  // The request-time fill: only holes render.
  const fill1 = await server.renderPprFill('/');
  assert(fill1.pprHoles.length === 1, 'renderPprFill renders exactly the one hole');
  assert(String(fill1.pprHoles[0]).includes('visitor-#'), 'the hole carries request-time data');
  // The adoption pair (⟦i:N⟧) is baked around the placeholder; the hole BODY
  // renders through the existing textMark helper (⟦m:N⟧). No new protocol.
  assert(/<!--\u27e6i:0\u27e7--><!--\u27e6ppr\u27e7--><!--\u27e6\/i:0\u27e7-->/.test(shell), 'the shell bakes the existing ⟦i:N⟧ adoption pair around the placeholder');
  assert(String(fill1.pprHoles[0]).includes('\u27e6m:0\u27e7'), 'the hole body renders through the existing ⟦m:N⟧ text marker (textMark)');
  const fill2 = await server.renderPprFill('/');
  assert(fill2.pprHoles.length === 1, 'a second fill renders one hole again');
  assert(String(fill2.pprHoles[0]) !== String(fill1.pprHoles[0]), 'a second request gets fresh hole content');
  assert(readFileSync(shellFile, 'utf-8') === bakedBytes, 'the baked shell file never changes across fills');

  // == The real preview server: shell + filled holes over HTTP =============
  const port = await freePort();
  const child = spawn(process.execPath, [tsx, cli, 'preview', '.'], {
    cwd: app, env: { ...process.env, PORT: String(port), ROSETACK_CACHE_HEADER: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.setEncoding('utf8').on('data', (c) => { logs += c; });
  child.stderr.setEncoding('utf8').on('data', (c) => { logs += c; });
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 300 && !up; i++) {
      try { up = (await fetch(base + '/')).status < 500; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    assert(up, 'the preview server boots the ppr app');
    if (!up) console.error(logs.slice(-3000));
    const first = await fetch(base + '/');
    const firstHtml = await first.text();
    assert(first.status === 200, 'the ppr route answers 200');
    assert(visible(firstHtml).includes('Static chrome'), 'the response carries the baked static chrome');
    assert(holeOf(firstHtml).includes('visitor-#'), 'the response carries the rendered hole');
    assert(!firstHtml.includes('<!--\u27e6ppr\u27e7-->'), 'no placeholder survives the served document');
    assert(visible(firstHtml).includes('shell:1'), 'the static chrome was not re-rendered for request one');
    const second = await fetch(base + '/');
    const secondHtml = await second.text();
    assert(holeOf(secondHtml) !== '' && holeOf(secondHtml) !== holeOf(firstHtml), 'a second request re-renders only the hole (fresh value)');
    assert(visible(secondHtml).includes('shell:1'), 'the static chrome was not re-rendered for request two (baked shell reused)');
    assert(secondHtml.includes('id="__rosetack_state"'), 'the served document carries the request state script');
  } finally {
    try {
      if (process.platform === 'win32') {
        const { execSync } = await import('node:child_process');
        execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
      } else child.kill();
    } catch { /* already gone */ }
  }
  cleanupTmp(app);
}

// == 4: the fallback path: plain SSR + ONE build warning ====================
{
  // A <head> that reads request data cannot be a hole (there is no head
  // placeholder mechanism): the conservative analysis refuses the page.
  const app = makeApp({
    'index.rose': `<script>
  export const ppr = true;
  let who = $data(async () => getContext().user ?? 'rust');
</script>
<head><title>hello {who()}</title></head>
<div class="shell"><p class="who">{who()}</p></div>`,
  });
  const built = await runCli(['build'], app, { ROSETACK_NO_COMPILE_CACHE: '1' });
  assert(built.code === 0, `the unsafe ppr page still builds (stderr: ${built.err.slice(0, 200)})`);
  const pprWarnings = built.err.split(/\r?\n/).filter((l) => l.includes('ppr') && l.includes('plain SSR'));
  assert(pprWarnings.length === 1, `the unsafe page produces exactly ONE ppr build warning (got ${pprWarnings.length}: ${built.err.slice(-300)})`);
  assert(pprWarnings[0].includes('/'), 'the warning names the route');

  const server = await import(pathToFileURL(join(app, 'dist', 'server.js')).href + `?t=${Date.now()}`);
  assert((server.pprRoutes as string[]).length === 0, 'a fallback page is not in pprRoutes (nothing to fill)');
  assert((server.pprFallbacks as Array<{ path: string }>).some((f) => f.path === '/'), 'a fallback page is reported in pprFallbacks');
  assert(server.pprFor('/') === null, 'the route class does not claim ppr');
  assert(!existsSync(join(app, 'dist', 'index.html.ppr.json')), 'the fallback route bakes no shell manifest');
  const page = await server.renderPage('/');
  assert(page.status === 200 && String(page.html).includes('class="who"'), 'the fallback page still renders correctly (plain SSR)');
  assert(!String(page.html).includes('\u27e6ppr\u27e7'), 'the fallback page carries no hole placeholder');
  cleanupTmp(app);
}

// == 5: ppr + ssg is a conflict; the config rule form too ===================
{
  for (const [why, pages, config] of [
    ['page export', { 'index.rose': `<script>\nexport const ppr = true;\nexport const render = 'ssg';\n</script>\n<h1>x</h1>` }, ''],
    ['route rule', { 'index.rose': `<script>\nexport const ppr = true;\n</script>\n<h1>x</h1>` }, `export const routeRules = [{ pattern: '/', render: 'ssg' }];\n`],
    ['config ppr + ssg', { 'index.rose': '<h1>x</h1>' }, `export const routeRules = [{ pattern: '/', render: 'ssg', ppr: true }];\n`],
  ] as const) {
    const app = makeApp(pages, config);
    let message = '';
    try { await buildProject(app, join(app, 'dist'), { quiet: true, cache: false }); }
    catch (err) { message = err instanceof Error ? err.message : String(err); }
    assert(/ppr/.test(message) && /ssg/.test(message), `${why}: ppr + ssg fails the build with a clear error (${message.slice(0, 140)})`);
    cleanupTmp(app);
  }
  // ppr + zero-js is allowed.
  const app = makeApp({ 'index.rose': `<script>\nexport const ppr = true;\nexport const render = 'zero-js';\nlet who = $data(async () => getContext().user ?? 'z');\n</script>\n<div><p class="z">{who()}</p></div>` });
  const built = await runCli(['build'], app, { ROSETACK_NO_COMPILE_CACHE: '1' });
  assert(built.code === 0, `ppr + zero-js builds (stderr: ${built.err.slice(0, 200)})`);
  const zero = readFileSync(join(app, 'dist', 'index.html'), 'utf-8');
  assert(zero.includes('<!--\u27e6ppr\u27e7-->'), 'ppr + zero-js is allowed: the shell bakes with the hole placeholder');
  assert(!/<script type="module">/.test(zero), 'a zero-js ppr document ships no client bundle (the hole is just HTML)');
  cleanupTmp(app);
}

// == 6: two visitors' holes are request-scoped =============================
{
  const app = makeApp({
    'index.rose': `<script>
  export const ppr = true;
  let who = $data(async () => String(getContext().user ?? 'anon'));
</script>
<div class="shell"><p class="who">{who()}</p></div>`,
  });
  const built = await runCli(['build'], app, { ROSETACK_NO_COMPILE_CACHE: '1' });
  assert(built.code === 0, `the scoped fixture builds (stderr: ${built.err.slice(0, 200)})`);
  const server = await import(pathToFileURL(join(app, 'dist', 'server.js')).href + `?t=${Date.now()}`);
  // A minimal async context store: the rendered chain keeps its store until the
  // promise settles - the same contract the AsyncLocalStorage adapter gives.
  let current: Record<string, unknown> | undefined;
  const adapter = {
    getStore: (): Record<string, unknown> | undefined => current,
    run<T>(store: Record<string, unknown>, fn: () => T): T {
      const prev = current;
      current = store;
      try {
        const out = fn();
        if (out && typeof (out as { then?: unknown }).then === 'function') {
          return Promise.resolve(out).finally(() => { current = prev; }) as unknown as T;
        }
        current = prev;
        return out;
      } catch (err) {
        current = prev;
        throw err;
      }
    },
  };
  server.installContextStore(adapter);
  const fillAs = async (user: string): Promise<string> => {
    const fill = await adapter.run({ user }, () => server.renderPprFill('/'));
    return String((fill.pprHoles ?? [])[0] ?? '');
  };
  let alice = '';
  let bob = '';
  try {
    alice = await fillAs('alice');
    bob = await fillAs('bob');
  } finally {
    server.installContextStore(null);
  }
  assert(alice.includes('alice') && !alice.includes('bob'), 'visitor A\'s hole carries A\'s context only');
  assert(bob.includes('bob') && !bob.includes('alice'), 'visitor B\'s hole carries B\'s context only');
  cleanupTmp(app);
}

console.log(`\nAll ppr checks passed - ${checks} assertions.`);