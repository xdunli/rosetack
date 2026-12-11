/**
 * Route rules: config and page-level render strategies that the compiler and
 * every server actually honour.
 */
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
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
const page = (body: string) => `<script>\n${body}\n</script>\n<h1>route-rules</h1>`;
const makeApp = (rules: unknown[], pages: Record<string, string>) => {
  const app = mkdtempSync(join(tmpdir(), 'rosetack-route-rules-'));
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'route-rules-app', private: true, type: 'module' }));
  writeFileSync(join(app, 'rosetack.config.js'), `export const routeRules = ${JSON.stringify(rules)};\n`);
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

// 1. Compiler resolves modes, patterns, precedence, headers, cache tags.
{
  const app = makeApp(
    [
      { pattern: '/docs/**', render: 'stream', headers: { 'x-rule': 'docs-glob' } },
      { pattern: '/docs/:id', render: 'buffered' },
      { pattern: '/spec', render: 'ssr', headers: { 'x-rule': 'spec' }, cache: { maxAge: 42, tags: ['spec'] } },
      { pattern: '/old', redirect: { to: '/spec', status: 302 } },
      { pattern: '/baked', render: 'ssg' },
      { pattern: '/renew', render: 'isr', cache: { maxAge: 60, tags: ['renew'] } },
      { pattern: '/plain', render: 'zero-js' },
    ],
    {
      'index.rose': page(''),
      'docs/[id].rose': page(''),
      'spec.rose': page(''),
      'old.rose': page(''),
      'baked.rose': page(''),
      'renew.rose': page(''),
      'plain.rose': page(''),
      'page-mode.rose': page("export const render = 'buffered';"),
      'page-wins.rose': page("export const render = 'ssr';\nexport const headers = { 'x-rule': 'page' };"),
    },
  );
  // The more specific /docs/:id rule resolves ahead of the glob at the same declaration
  // slot only when both match; here they are separate declarations, so the glob wins
  // by declaration order - which is the documented first-match contract.
  const out = join(app, 'dist');
  const { routes } = await buildProject(app, out, { quiet: true, cache: false });
  assert(routes.length >= 9, 'the build compiles every rule-covered route');
  const server = await import(pathToFileURL(join(out, 'server.js')).href + `?t=${Date.now()}`);
  assert(server.renderModeFor('/spec') === 'ssr', 'config render=ssr is compiled into the route class');
  assert(server.renderModeFor('/docs/1') === 'stream', 'a glob pattern matches a dynamic path');
  assert(server.renderModeFor('/baked') === 'ssg' && server.renderModeFor('/renew') === 'isr', 'ssg/isr modes are compiled');
  assert(server.renderModeFor('/plain') === 'zero-js' && server.isNoJs('/plain'), 'zero-js mode removes the client bundle');
  assert(server.renderModeFor('/page-mode') === 'buffered' && server.isBuffered('/page-mode'), 'a page-level render export sets the mode');
  assert(server.canStream('/page-mode') === false, 'buffered mode disables streaming');
  assert(server.headersFor('/spec')?.['x-rule'] === 'spec', 'rule headers reach headersFor()');
  assert(server.headersFor('/spec')?.['cache-control'] === 'public, max-age=42', 'rule cache.maxAge becomes a response header');
  assert(server.headersFor('/page-wins')?.['x-rule'] === 'page', 'page-level headers outrank config rule headers');
  assert(server.cacheTagsFor('/spec').includes('spec'), 'rule cache.tags are exposed to the server');
  assert(server.redirectFor('/old')?.to === '/spec' && server.redirectFor('/old')?.status === 302, 'rule redirect is compiled');
  assert(server.prerenderSkipRoutes.includes('/docs/1') === false, 'stream routes still bake like any static path');
  assert(server.prerenderSkipRoutes.includes('/baked') === false, 'ssg routes are prerendered');
  assert(server.revalidate.some((r: any) => r.pattern === '/renew' && r.seconds === 60), 'isr mode installs a revalidate window');
  assert(server.routeCaches.some((r: any) => r.pattern === '/spec' && r.seconds === 42), 'ssr mode with cache.maxAge installs a render memo');
  cleanupTmp(app);
}

// 2. Conflict detection: no silent overrides.
{
  const cases: Array<[string, unknown[], Record<string, string>, string]> = [
    ['prerender', [], { 'index.rose': page('export const prerender = true;\nexport const render = "ssr";') }, 'prerender'],
    ['csr', [], { 'index.rose': page('export const csr = false;\nexport const render = "stream";') }, 'csr'],
    ['buffer', [], { 'index.rose': page('export const buffer = true;\nexport const render = "stream";') }, 'buffer'],
    ['signal', [], { 'index.rose': page('export const render = "stream";\nexport function action() { redirect("/x"); }') }, 'stream'],
    ['dynamic-ssg', [], { 'index.rose': page('export const render = "ssg";\nexport function action() { const x = getContext(); return x; }') }, 'getContext'],
    ['invalid', [], { 'index.rose': page('export const render = "magic";') }, 'render must be'],
  ];
  for (const [name, rules, pages, needle] of cases) {
    const app = makeApp(rules, pages);
    let message = '';
    try { await buildProject(app, join(app, 'dist'), { quiet: true, cache: false }); }
    catch (err) { message = err instanceof Error ? err.message : String(err); }
    assert(message.includes(needle), `${name}: the conflicting build fails with a clear error (${message.slice(0, 100)})`);
    cleanupTmp(app);
  }
}

// 3. Real preview server: ssg baked, ssr dynamic with headers, redirect, zero-js document.
{
  const app = makeApp(
    [
      { pattern: '/baked', render: 'ssg' },
      { pattern: '/live', render: 'ssr', headers: { 'x-rule': 'live' }, cache: { maxAge: 60, tags: ['live'] } },
      { pattern: '/stream', render: 'stream' },
      { pattern: '/old', redirect: { to: '/baked', status: 302 } },
      { pattern: '/plain', render: 'zero-js' },
    ],
    {
      'index.rose': page(''),
      'baked.rose': page(''),
      'live.rose': page(''),
      'stream.rose': page(''),
      'old.rose': page(''),
      'plain.rose': page(''),
    },
  );
  const port = await freePort();
  const cli = join(repo, 'src', 'cli', 'index.ts');
  const tsx = join(repo, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const child = spawn(process.execPath, [tsx, cli, 'preview', '.'], {
    cwd: app, env: { ...process.env, PORT: String(port), ROSETACK_CACHE_HEADER: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
  child.stderr.setEncoding('utf8').on('data', (c) => { out += c; });
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 300 && !up; i++) {
      try { up = (await fetch(base + '/')).status < 500; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    assert(up, 'preview boots with route rules (build + listen)');
    if (!up) console.error(out.slice(-3000));
    const baked = await fetch(base + '/baked');
    assert(baked.status === 200 && (await baked.text()).includes('route-rules'), 'ssg route serves a real baked document');
    assert(existsSync(join(app, 'dist', 'baked', 'index.html')), 'ssg route is baked to dist');
    const live = await fetch(base + '/live');
    const liveHtml = await live.text();
    assert(live.status === 200 && live.headers.get('x-rule') === 'live' && liveHtml.includes('route-rules'), 'ssr route renders live with the rule header');
    assert(live.headers.get('cache-control') === 'public, max-age=60', 'ssr route serves the rule cache header');
    const index = JSON.parse(readFileSync(join(app, 'dist', '.rosetack', 'cache-index.json'), 'utf-8'));
    assert(index.entries['/live']?.tags.includes('live'), 'ssr rule cache tags are indexed at runtime');
    const stream = await fetch(base + '/stream');
    assert(stream.status === 200 && (await stream.text()).includes('route-rules'), 'stream route serves a complete document');
    const old = await fetch(base + '/old', { redirect: 'manual' });
    assert(old.status === 302 && old.headers.get('location') === '/baked', 'rule redirect answers before rendering');
    const plain = await fetch(base + '/plain');
    const plainHtml = await plain.text();
    assert(plain.status === 200 && !plainHtml.includes('/client.js'), 'zero-js route ships no client script');
    assert(JSON.parse(readFileSync(join(app, 'dist', 'headers.json'), 'utf-8')).routes.some((r: any) => r.headers['x-rule'] === 'live'), 'rule headers are baked into headers.json');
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

// 4. No rules: the compiler and the server keep their previous behaviour.
{
  const app = makeApp([], { 'index.rose': page(''), 'blog/[id].rose': page('') });
  const { routes } = await buildProject(app, join(app, 'dist'), { quiet: true, cache: false });
  const server = await import(pathToFileURL(join(app, 'dist', 'server.js')).href + `?t=${Date.now()}`);
  assert(routes.length === 2, 'a rule-free build still compiles every route');
  assert(server.renderModeFor('/') === null && server.redirectFor('/') === null, 'no rules means no mode and no redirect');
  assert(server.canStream('/') === true, 'an ordinary route still streams');
  assert(server.routeHeaders.length === 0, 'no rule headers are emitted');
  cleanupTmp(app);
}

console.log(`\nAll route-rules checks passed - ${checks} assertions.`);
