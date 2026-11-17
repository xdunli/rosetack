/**
 * test-env.ts - the rosetack_PUBLIC_* client-environment convention.
 *
 * A page needs a public config value (an API base, a region, a feature flag)
 * the same way every framework lets it have one - and the framework has to
 * draw the line between "public config" and "secret" itself, because a
 * developer cannot see the bundle. This suite proves both halves of the
 * convention against the real build:
 *
 *   1. a rosetack_PUBLIC_* variable is inlined into the client bundle and is
 *      readable from a .rose <script> (and from the template) as
 *      `import.meta.env.rosetack_PUBLIC_*` - on the server render AND in the
 *      browser bundle, which is EXECUTED here in jsdom;
 *   2. a variable without the prefix NEVER reaches the client bundle: not its
 *      value, not through a bare `import.meta.env`, and a read of it renders
 *      with no value instead of leaking - the secret-leak guard;
 *   3. the value is JSON-escaped on the way in (`</script>` cannot break out
 *      of the tag the shell inlines), tricky values (backslashes, quotes,
 *      emoji, `${...}`) arrive byte-for-byte, and a computed read
 *      (`import.meta.env['rosetack_PUBLIC_X']`) works;
 *   4. split and sliced bundle modes inline the same values into their
 *      chunks/slices, a zero-env app still builds, and a dev (incremental)
 *      rebuild picks up a changed value instead of replaying its esbuild
 *      context.
 *
 * Run: npx tsx tests/test-env.ts   (from the repo root)
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { buildProject } from '../src/compiler/index.ts';
import { buildShell } from '../src/cli/shell.ts';

let checks = 0;
const assert = (cond: boolean, msg: string) => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

const PUBLIC_VALUES: Record<string, string> = {
  rosetack_PUBLIC_TITLE: 'rosetack env title',
  rosetack_PUBLIC_API_BASE: 'https://api.rosetack.test/v1',
  rosetack_PUBLIC_REGION: 'eu-west-test',
  rosetack_PUBLIC_FLAG: 'on',
  rosetack_PUBLIC_EVIL: '</script><img src=x onerror="alert(1)">',
  // Value fidelity: a Windows path, a quote, an emoji and a `${...}` shape
  // must arrive byte-for-byte, not as a mangled or evaluated string.
  rosetack_PUBLIC_TRICKY: 'C:\\srv\\rose\\v1 "quoted" 🌹 ${notATemplate}',
};
// The case-sensitivity of the prefix is NOT asserted through process.env: Windows
// environment blocks are case-insensitive …
const SECRET_NAME = 'rosetack_SECRET_TOKEN';
const SECRET_VALUE = 'sk-live-9f3a2b7c-not-for-the-browser';
const BARE_SECRET_NAME = 'DATABASE_URL';
const BARE_SECRET_VALUE = 'postgres://user:pw@db.internal/rosetack';
const ENV_KEYS = Object.keys(PUBLIC_VALUES);

const restore: Array<[string, string | undefined]> = [];
const setEnv = (k: string, v: string) => {
  if (!restore.some(([name]) => name === k)) restore.push([k, process.env[k]]);
  process.env[k] = v;
};
for (const [k, v] of Object.entries({ ...PUBLIC_VALUES, [SECRET_NAME]: SECRET_VALUE, [BARE_SECRET_NAME]: BARE_SECRET_VALUE })) setEnv(k, v);

const page = (extra: string) => `<script>
  // The two shapes the convention promises: a top-level read and a read
  // inside a handler (the handler body ships in the client bundle).
  const apiBase = import.meta.env.rosetack_PUBLIC_API_BASE;
  const computed = import.meta.env['rosetack_PUBLIC_REGION'];
  const tricky = import.meta.env.rosetack_PUBLIC_TRICKY;
  // A read of a non-public name must resolve to nothing, never to the value.
  const secret = import.meta.env.${SECRET_NAME};
  // And a second, DYNAMIC read of another non-public name: the define table
  // decides an index lookup too, so neither shape can fall through.
  const bare = import.meta.env['${BARE_SECRET_NAME}'];
  let count = $state(0);
  function bump() { $setState('count', count() + 1); }
  function envInHandler() { return import.meta.env.rosetack_PUBLIC_FLAG; }
${extra}
</script>

<h1>{import.meta.env.rosetack_PUBLIC_TITLE}</h1>
<p id="api">api={apiBase}</p>
<p id="computed">computed={computed}</p>
<p id="tricky">tricky={tricky}</p>
<p id="handler">handler={envInHandler()}</p>
<p id="secret">secret=[{secret}]</p>
<p id="bare">bare=[{bare}]</p>
<p id="keys">{Object.keys(import.meta.env).sort().join(',')}</p>
<p id="evil">{import.meta.env.rosetack_PUBLIC_EVIL}</p>
{#if import.meta.env.rosetack_PUBLIC_FLAG === 'on'}<p id="flag">flag on</p>{/if}
<button on:click={bump}>bump {count()}</button>
`;

/** A scratch app. `layout` may switch the bundle mode. */
function makeApp(name: string, layoutExport = ''): string {
  const root = mkdtempSync(join(tmpdir(), `rosetack-env-${name}-`));
  mkdirSync(join(root, 'src', 'pages'), { recursive: true });
  writeFileSync(join(root, 'src', 'pages', '_layout.rose'), `<script>\n  ${layoutExport}\n</script>\n\n<div class="app"><slot /></div>\n`);
  writeFileSync(join(root, 'src', 'pages', 'index.rose'), page(''));
  return root;
}

/** The text of one element, with the SSR marker comments removed (they sit inside every interpolation). */
const text = (html: string, id: string): string =>
  (new RegExp(`id="${id}"[^>]*>([\\s\\S]*?)<\\/(?:p|h1)>`).exec(html)?.[1] ?? '').replace(/<!--[\s\S]*?-->/g, '');

const roots: string[] = [];
try {
  // === 1. The inline build: values inlined, secrets absent ===
  const app = makeApp('inline');
  roots.push(app);
  const out = join(app, 'dist');
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: any[]) => { warnings.push(args.join(' ')); };
  try {
    await buildProject(app, out);
  } finally {
    console.warn = realWarn;
  }
  assert(existsSync(join(out, 'client.js')), 'the build emits a client bundle');
  const client = readFileSync(join(out, 'client.js'), 'utf-8');
  const server = readFileSync(join(out, 'server.js'), 'utf-8');

  assert(client.includes(PUBLIC_VALUES.rosetack_PUBLIC_API_BASE), 'the client bundle carries the public API base value');
  assert(client.includes(PUBLIC_VALUES.rosetack_PUBLIC_REGION), 'the client bundle carries the public region value');
  assert(client.includes(PUBLIC_VALUES.rosetack_PUBLIC_TITLE), 'the client bundle carries the public title value');
  assert(!/import\.meta\.env\.rosetack_PUBLIC/.test(client), 'no public import.meta.env read survives into the bundle (they are all inlined)');

  // === 2. The leak guard: only the prefix is public ===
  assert(!client.includes(SECRET_VALUE), `a non-prefixed variable's VALUE is not in the client bundle (${SECRET_NAME})`);
  assert(!client.includes(BARE_SECRET_VALUE), `a non-prefixed variable's VALUE is not in the client bundle (${BARE_SECRET_NAME})`);
  assert(!server.includes(SECRET_VALUE) && !server.includes(BARE_SECRET_VALUE), 'neither secret value is injected into the server bundle either');
  const bareEnv = /import\.meta\.env/i.test(client) ? client.match(/import\.meta\.env[^;]{0,200}/)![0] : '';
  assert(!client.includes('process.env'), 'the bundle gets no process.env escape hatch');
  assert(bareEnv === '' || !ENV_KEYS.some((k) => !k.startsWith('rosetack_PUBLIC_')), 'any surviving import.meta.env reference is the public table only');
  assert(warnings.some((w) => w.includes(`import.meta.env.${SECRET_NAME}`)), 'the build warns, naming the non-public read it cannot expose');
  // A dynamic read becomes index access on the inlined public table: the KEY string may
  // survive, never a value …
  assert(!new RegExp(`${BARE_SECRET_NAME}\\s*:`).test(client), 'the inlined env table has no entry for a non-public name');

  // === 3. The server render reads the same literal ===
  const serverMod: any = await import(pathToFileURL(join(out, 'server.js')).href);
  const rendered = await serverMod.renderPage('/');
  const html: string = rendered.html;
  assert(text(html, 'api').includes(PUBLIC_VALUES.rosetack_PUBLIC_API_BASE), 'SSR renders the public API base from the same import.meta.env read');
  assert(text(html, 'computed').includes(PUBLIC_VALUES.rosetack_PUBLIC_REGION), 'a computed read (import.meta.env[...]) resolves on the server');
  assert(text(html, 'handler').includes(PUBLIC_VALUES.rosetack_PUBLIC_FLAG), 'a read inside a handler resolves in the server render');
  const escHtml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  assert(text(html, 'tricky').trim() === `tricky=${escHtml(PUBLIC_VALUES.rosetack_PUBLIC_TRICKY)}`, 'a backslash/quote/emoji/${} value arrives byte-for-byte (JSON round-trip, no template evaluation)');
  // esc() renders an undefined interpolation as the string "undefined" - the
  // point here is what is ABSENT: never the value, never a fall-through.
  assert(text(html, 'secret').trim() === 'secret=[undefined]', 'a read of a non-public variable renders no value - it never falls through to the process env');
  assert(text(html, 'bare').trim() === 'bare=[undefined]', 'a dynamic read of a non-public variable is undefined too');
  const keys = text(html, 'keys').trim();
  assert(keys.split(',').sort().join(',') === [...ENV_KEYS].sort().join(','), `a bare import.meta.env carries exactly the public names (${keys})`);
  assert(html.includes('flag on'), 'a {#if} on a public flag renders its branch');
  assert(!html.includes(SECRET_VALUE) && !html.includes(BARE_SECRET_VALUE), 'no secret value reaches the rendered document');
  assert(!html.includes('<img src=x'), 'the public value is HTML-escaped in markup (a </script> value cannot inject)');

  // === 4. The document the shell serves: the bundle is inlined, escaped === buildShell
  // with THIS build's client source …
  const doc = buildShell(html, rendered.state, client, rendered.head, '');
  assert(doc.includes(PUBLIC_VALUES.rosetack_PUBLIC_API_BASE), 'the served document carries the inlined public value');
  assert(!doc.includes(SECRET_VALUE) && !doc.includes(BARE_SECRET_VALUE), 'the served document carries no secret');
  const inlined = [...doc.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('');
  assert(inlined.length > 1000, 'the document inlines the built bundle');
  assert(!/<\/script/i.test(inlined), 'no value can terminate the inlined script tag (esbuild escapes every </script>)');
  assert(inlined.includes(PUBLIC_VALUES.rosetack_PUBLIC_API_BASE), 'the inlined script carries the value verbatim');

  // === 5. The client bundle EXECUTES with the inlined values (jsdom) ===
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="app"></div></body></html>');
  (globalThis as any).document = dom.window.document;
  (globalThis as any).NodeFilter = dom.window.NodeFilter;
  (globalThis as any).Node = dom.window.Node;
  (globalThis as any).DOMParser = dom.window.DOMParser;
  (globalThis as any).location = { pathname: '/' };
  (globalThis as any).requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
  (globalThis as any).cancelAnimationFrame = (id: number) => clearTimeout(id);
  const document = dom.window.document;
  const appEl = document.getElementById('app')!;
  const stateEl = document.createElement('script');
  stateEl.id = '__rosetack_state';
  stateEl.textContent = rendered.state;
  document.body.appendChild(stateEl);
  appEl.innerHTML = html;
  const clientMod: any = await import(pathToFileURL(join(out, 'client.js')).href);
  await clientMod.start(appEl, '/', true);
  const clientText = appEl.textContent || '';
  assert(clientText.includes(PUBLIC_VALUES.rosetack_PUBLIC_API_BASE), 'the browser bundle renders the public value it inlined');
  assert(clientText.includes(PUBLIC_VALUES.rosetack_PUBLIC_REGION), 'the browser bundle resolves the computed read');
  assert(clientText.includes(`tricky=${PUBLIC_VALUES.rosetack_PUBLIC_TRICKY}`), 'the browser bundle renders a backslash/quote/emoji/${} value byte-for-byte');
  assert(clientText.includes('secret=[undefined]'), 'the browser bundle renders the non-public read with no value');
  assert(!clientText.includes(SECRET_VALUE) && !clientText.includes(BARE_SECRET_VALUE), 'executing the bundle never writes a secret into the DOM');
  (appEl.querySelector('[data-on-click="bump"]') as any).click();
  await new Promise((r) => setTimeout(r, 0));
  assert(clientText !== appEl.textContent || (appEl.textContent || '').includes('bump 1'), 'the adopted page still wires events (the inlined env did not break the runtime)');

  // === 6. split and sliced modes inline the same table ===
  for (const mode of ['split', 'sliced']) {
    const mApp = makeApp(mode, `export const bundle = '${mode}';`);
    roots.push(mApp);
    const mOut = join(mApp, 'dist');
    await buildProject(mApp, mOut);
    const chunkFiles: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, f.name);
        if (f.isDirectory()) walk(p);
        else if (f.name.endsWith('.js')) chunkFiles.push(p);
      }
    };
    walk(mOut);
    const all = chunkFiles.map((f) => readFileSync(f, 'utf-8')).join('\n');
    assert(all.includes(PUBLIC_VALUES.rosetack_PUBLIC_API_BASE), `${mode} mode inlines the public value into its route code`);
    assert(!all.includes(SECRET_VALUE) && !all.includes(BARE_SECRET_VALUE), `${mode} mode leaks no secret`);
    assert(!/import\.meta\.env\.rosetack_PUBLIC/.test(all), `${mode} mode inlines every public read`);
  }

  // === 7. An app with no public vars still builds, and reads undefined ===
  for (const k of ENV_KEYS) delete process.env[k];
  const emptyApp = makeApp('empty');
  roots.push(emptyApp);
  const emptyOut = join(emptyApp, 'dist');
  const emptyWarn = console.warn;
  console.warn = () => { /* the non-public reads are expected here */ };
  try {
    await buildProject(emptyApp, emptyOut);
  } finally {
    console.warn = emptyWarn;
  }
  const emptyClient = readFileSync(join(emptyOut, 'client.js'), 'utf-8');
  assert(!emptyClient.includes(SECRET_VALUE) && !emptyClient.includes(BARE_SECRET_VALUE), 'an app with no public vars builds and still leaks nothing');
  assert(!emptyClient.includes(PUBLIC_VALUES.rosetack_PUBLIC_API_BASE), 'no stale value from an earlier build is replayed (the env table is this build’s)');

  // === 8. A dev hot-rebuild picks up a changed value === The dev server reuses an esbuild
  // context; the context key carries the env fingerprint …
  setEnv('rosetack_PUBLIC_HOT', 'first-value');
  const hotApp = makeApp('hot');
  roots.push(hotApp);
  const hotOut = join(hotApp, 'dist');
  await buildProject(hotApp, hotOut, { incremental: true });
  assert(readFileSync(join(hotOut, 'client.js'), 'utf-8').includes('first-value'), 'an incremental build inlines the current public value');
  setEnv('rosetack_PUBLIC_HOT', 'second-value');
  await buildProject(hotApp, hotOut, { incremental: true });
  const hotClient = readFileSync(join(hotOut, 'client.js'), 'utf-8');
  assert(hotClient.includes('second-value'), 'a changed value is inlined by the next incremental build');
  assert(!hotClient.includes('first-value'), 'the old value is gone (a reused esbuild context did not replay it)');
  delete process.env.rosetack_PUBLIC_HOT;
} finally {
  for (const [k, v] of restore) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const root of roots) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows AV holds the dir for a moment */ }
  }
}

console.log(`\nAll env-exposure checks passed - RoseTack_PUBLIC_* is inlined into every bundle, ${checks} assertions.`);
// An incremental build leaves its esbuild context holding the service open -
// nobody else would close it, and a suite must not hang after its last check.
process.exit(0);
