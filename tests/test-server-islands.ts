/**
 * tests/test-server-islands.ts - the Server Islands contract, end to end.
 *
 * A server island is a region whose CONTENT is server data: the page shell
 * goes out immediately, the island renders after it and its markup is appended
 * as a <template>. The client adopts that template's DOM in place (no second
 * render, no focus move), then wires the island with its own closed list.
 *
 *   1. the placeholder flushes before the content (streamed chunk order);
 *   2. the content arrives later as a template, and the client adopts it in
 *      place: same node identity, no innerHTML repaint;
 *   3. several islands stream in declaration order;
 *   4. a throwing data source ships that island's error fallback while the rest
 *      of the page completes;
 *   5. a pure server island ships NO client script at all (its content resolves
 *      inline - there is no client to adopt a template);
 *   6. a non-web export degrades the island to plain buffered markup;
 *   7. a server island and a normal client island coexist on one page.
 *
 * Run: npx tsx tests/test-server-islands.ts
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { buildProject } from '../src/compiler/index.ts';
import { exportProject } from '../src/export/index.js';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
const assert = (cond: boolean, msg: string): void => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

const scratch = mkdtempSync(join(tmpdir(), 'rosetack-server-islands-'));

function write(root: string, rel: string, text: string): void {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

// A minimal DOM so the client bundle's bootstrap can run in Node. `wire()` only
// needs document/NodeFilter/Node; the server island adoption needs a real DOM.
const dom = new JSDOM('<!DOCTYPE html><html><body><div id="app"></div></body></html>', { pretendToBeVisual: true });
const g = globalThis as any;
for (const key of ['window', 'document', 'Node', 'NodeFilter', 'Element', 'HTMLElement', 'MutationObserver', 'DOMParser', 'Event', 'CustomEvent', 'MouseEvent']) {
  if (dom.window[key] !== undefined) g[key] = dom.window[key];
}
g.location = { pathname: '/', search: '', href: 'http://localhost/' };
g.requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
g.cancelAnimationFrame = (id: number) => clearTimeout(id);

const SHELL = '<!DOCTYPE html><html><body><div id="app">';

async function collect(server: any, pathname: string): Promise<{ status: number; html: string; chunks: string[] }> {
  const chunks: string[] = [];
  const status = await server.renderPageStream(
    pathname,
    (chunk: string) => chunks.push(chunk),
    SHELL,
    '<script type="module"></script>',
  );
  return { status, html: chunks.join(''), chunks };
}

async function main(): Promise<void> {
  const root = join(scratch, 'app');
  write(root, 'src/pages/_layout.rose', '<div class="app"><slot /></div>\n');
  write(root, 'src/pages/index.rose', '<h1>home</h1>\n');
  // A server island on a page that ships the client (the island channel needs a
  // client to adopt it): the content is server data, the button is ordinary
  // client wiring, kept here only so the route is not auto zero-JS.
  write(root, 'src/pages/stream.rose', `<script>
  let greeting = $data(async () => {
    await new Promise((r) => setTimeout(r, 40));
    return 'Hello from the server';
  });
  let n = $state(0);
  function bump() { $setState('n', n() + 1); }
</script>
<h1>Stream page</h1>
{#island name="plain"}
  <button class="bump" on:click={bump}>count: {n()}</button>
{/island}
{#island name="streamed" hydrate="server" props={{ title: 'Island title' }} fallback="loading..."}
  <p class="stream-body">{greeting()} / {$island().title}</p>
{/island}
`);
  // A pure server island: content is server data, no client at all.
  write(root, 'src/pages/pure.rose', `<script>
  let greeting = $data(async () => 'Hello from the server');
  export const csr = false;
</script>
<h1>Pure page</h1>
{#island name="pure" hydrate="server" props={{ title: 'Island title' }} fallback="loading..."}
  <p class="pure-body">{greeting()} / {$island().title}</p>
{/island}
`);

  const out = join(scratch, 'dist');
  await buildProject(root, out);
  const esmCopy = (file: string): string => {
    const copy = file.replace(/\.js$/, '.import.mjs');
    writeFileSync(copy, readFileSync(file));
    return copy;
  };
  const server: any = await import(pathToFileURL(esmCopy(join(out, 'server.js'))).href);
  const client: any = await import(pathToFileURL(esmCopy(join(out, 'client.js'))).href);

  // === 1. Placeholder flushes first, content arrives in a later template ======
  const streamed = await collect(server, '/stream');
  assert(streamed.status === 200, `the server-island page streams 200 (got ${streamed.status})`);
  const placeholderIdx = streamed.html.indexOf('data-rv-island-hydrate="server"');
  const bodyIdx = streamed.html.indexOf('Hello from the server');
  assert(placeholderIdx >= 0, 'the stream carries the server island placeholder');
  assert(bodyIdx > placeholderIdx, 'the island content arrives after its placeholder');
  assert(streamed.html.includes('data-rv-island-slot="1"'), 'the placeholder names its content slot');
  assert(streamed.html.includes('<template data-rv-island-content="1"'), 'the content travels in a <template>');
  assert(/<div data-rv-island="streamed"[^>]*>loading\.\.\.<\/div>/.test(streamed.html), 'the placeholder carries the configured fallback text first');
  assert(streamed.html.includes('Island title'), 'the island body renders its server-side props');
  const bodyChunk = streamed.chunks.findIndex((c) => c.includes('Hello from the server'));
  const placeholderChunk = streamed.chunks.findIndex((c) => c.includes('data-rv-island-hydrate="server"'));
  assert(placeholderChunk >= 0 && bodyChunk > placeholderChunk, 'the content is a later chunk than the placeholder');

  // === 2. The client adopts the template's DOM in place ========================
  {
    g.location = { pathname: '/stream', search: '', href: 'http://localhost/stream' };
    const stateJson = JSON.stringify({ __route: '/stream' });
    g.document.body.innerHTML = `${streamed.html}<script type="application/json" id="__rosetack_state">${stateJson}</script>`;
    const app = g.document.getElementById('app');
    const wrapperBefore = g.document.querySelector('[data-rv-island="streamed"]');
    assert(wrapperBefore !== null, 'the document carries the island placeholder before boot');
    assert(!wrapperBefore!.textContent!.includes('Hello from the server'), 'before adoption the placeholder holds only its fallback');
    await client.start(app, '/stream', true);
    const wrapperAfter = g.document.querySelector('[data-rv-island="streamed"]');
    assert(wrapperAfter === wrapperBefore, 'the island wrapper element is the SAME node after adoption (no re-render)');
    assert((wrapperAfter as any).getAttribute('data-rv-island-ready') === '1', 'the adopted island is marked ready');
    assert(wrapperAfter!.textContent!.includes('Hello from the server'), 'the adopted DOM carries the server content');
    assert(wrapperAfter!.querySelector('.stream-body') !== null, 'the server body markup is preserved verbatim');
    assert(g.document.querySelector('template[data-rv-island-content]') === null, 'the template is consumed by adoption');
    // The surrounding client island still works: adoption never replaced #app.
    const btn = g.document.querySelector('.bump')!;
    btn.dispatchEvent(new g.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    assert(btn.textContent!.includes('count: 1'), 'the page\'s ordinary client wiring still updates after adoption');
  }

  // === 3. Several islands stream in declaration order =========================
  const multiRoot = join(scratch, 'multi');
  write(multiRoot, 'src/pages/index.rose', `<script>
  let a = $data(async () => 'AAA');
  let b = $data(async () => 'BBB');
  let c = $data(async () => 'CCC');
  let n = $state(0);
  function bump() { $setState('n', n() + 1); }
</script>
<button on:click={bump}>count: {n()}</button>
{#island name="one" hydrate="server"}<p>{a()}</p>{/island}
{#island name="two" hydrate="server"}<p>{b()}</p>{/island}
{#island name="three" hydrate="server"}<p>{c()}</p>{/island}
`);
  const multiOut = join(scratch, 'multi-dist');
  await buildProject(multiRoot, multiOut);
  const multiServer: any = await import(pathToFileURL(esmCopy(join(multiOut, 'server.js'))).href);
  const multi = await collect(multiServer, '/');
  const slotOrder = [...multi.html.matchAll(/data-rv-island-content="(\d+)"/g)].map((m) => Number(m[1]));
  assert(slotOrder.join(',') === '1,2,3', `islands stream in declaration order (got ${slotOrder.join(',')})`);
  assert(multi.html.indexOf('AAA') < multi.html.indexOf('BBB') && multi.html.indexOf('BBB') < multi.html.indexOf('CCC'), 'the contents arrive in the same order');
  assert((multi.html.match(/data-rv-island-hydrate="server"/g) ?? []).length === 3, 'all three placeholders are in the page');

  // === 4. A throwing data source ships the island's error fallback ============
  const errRoot = join(scratch, 'error');
  write(errRoot, 'src/pages/index.rose', `<script>
  let good = $data(async () => 'GOOD_CONTENT');
  // The island's own server-side data source: it runs inside the island body,
  // so its throw is contained there instead of failing the page render.
  function loadUpstream() { throw new Error('the upstream is down'); }
  let n = $state(0);
  function bump() { $setState('n', n() + 1); }
</script>
<button on:click={bump}>count: {n()}</button>
<h1>Error page</h1>
<p>{good()}</p>
{#island name="bad" hydrate="server" fallback="That section is unavailable"}
  <p>{loadUpstream()}</p>
{/island}
{#island name="after" hydrate="server"}<p>STILL_RENDERED</p>{/island}
`);
  const errOut = join(scratch, 'error-dist');
  await buildProject(errRoot, errOut);
  const errServer: any = await import(pathToFileURL(esmCopy(join(errOut, 'server.js'))).href);
  const err = await collect(errServer, '/');
  assert(err.status === 200, `a failing island does not fail the page (got ${err.status})`);
  assert(err.html.includes('GOOD_CONTENT'), 'the page rest still renders');
  assert(err.html.includes('That section is unavailable'), 'the failing island ships its fallback text');
  assert(err.html.includes('STILL_RENDERED'), 'a later island still renders after a failure');
  assert(err.html.includes('data-rv-island-error="1"'), 'the failing island is marked as an error');
  const buffered = await errServer.renderPage('/');
  assert(buffered.status === 200 && buffered.html.includes('That section is unavailable'), 'the buffered render carries the same fallback');

  // === 5. A pure server island ships NO client script =========================
  const pureBuffered = await server.renderPage('/pure');
  assert(pureBuffered.html.includes('Hello from the server'), 'the pure server island renders inline (no client to adopt a template)');
  assert(pureBuffered.html.includes('data-rv-island-ready="1"'), 'the pure server island is marked ready');
  const pureStream = await collect(server, '/pure');
  assert(!pureStream.html.includes('<script type="module">'), 'the pure server-island page ships no client bundle');
  assert(!pureStream.html.includes('__rosetack_state'), 'the pure server-island page ships no state script');
  assert((pureStream.html.match(/<script/g) ?? []).length === 0, 'the pure server-island document carries zero script tags');
  assert(!pureStream.html.includes('<template data-rv-island-content'), 'a zero-JS page resolves islands inline instead of streaming templates');

  // === 6. A non-web target degrades to plain buffered markup ==================
  const exportRoot = join(scratch, 'export');
  write(exportRoot, 'src/pages/index.rose', `<h1>Export page</h1>
<Island server name="card" props={{ title: 'Card' }}>
  <section class="card">EXPORTED_ISLAND_BODY</section>
</Island>
`);
  const exported = await exportProject('weapp', exportRoot, { outRoot: join(scratch, 'weapp') });
  const TEXT = new Set(['.wxml', '.js', '.json', '.dart', '.py', '.html', '.ts', '.vue', '.xml', '.yaml', '.css', '.wxss']);
  const walk = (dir: string): string[] => {
    const files: string[] = [];
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) files.push(...walk(full));
      else files.push(full);
    }
    return files;
  };
  const text = walk(exported.outDir).filter((f) => TEXT.has(extname(f))).map((f) => readFileSync(f, 'utf8')).join('\n');
  assert(text.includes('EXPORTED_ISLAND_BODY'), 'the non-web export carries the island body as plain markup');
  assert(!text.includes('<Island'), 'the <Island> element itself is gone from the export');

  // === 7. A server island and a normal client island coexist ==================
  const mixRoot = join(scratch, 'mix');
  write(mixRoot, 'src/pages/index.rose', `<script>
  let serverValue = $data(async () => 'SERVER_ONLY_DATA');
  let n = $state(0);
  function bump() { $setState('n', n() + 1); }
</script>
<h1>Mix page</h1>
{#island name="server-side" hydrate="server"}<p class="server-body">{serverValue()}</p>{/island}
{#island name="client-side"}
  <p class="client-body">count: {n()}</p>
  <button class="inc" on:click={bump}>inc</button>
{/island}
`);
  const mixOut = join(scratch, 'mix-dist');
  await buildProject(mixRoot, mixOut);
  const mixServer: any = await import(pathToFileURL(esmCopy(join(mixOut, 'server.js'))).href);
  const mix = await collect(mixServer, '/');
  assert(mix.html.includes('SERVER_ONLY_DATA'), 'the server island renders its server data');
  assert(mix.html.includes('data-rv-island="client-side"'), 'the normal island keeps its own wrapper');
  assert((mix.html.match(/data-rv-island-hydrate="server"/g) ?? []).length === 1, 'only the server island is server-marked');
  assert(mix.html.includes('class="inc"') && mix.html.includes('data-on-click'), 'the normal island ships its client wiring');

  // === 8. Buffered renders resolve islands inline =============================
  const inline = await server.renderPage('/stream');
  assert(inline.status === 200, `the buffered server-island render is 200 (got ${inline.status})`);
  assert(inline.html.includes('Hello from the server'), 'the buffered render carries the island content inline');
  assert(inline.html.includes('data-rv-island-ready="1"'), 'the buffered render marks the island ready');
  assert(!inline.html.includes('<template data-rv-island-content'), 'the buffered render emits no template');

  // === 9. Props travel: server body reads them, wrapper carries them =========
  assert(streamed.html.includes('data-rv-island-props='), 'the wrapper carries the serialized props for the client');
  assert(streamed.html.includes('&#123;') === false && streamed.html.includes('&quot;title&quot;:&quot;Island title&quot;'), 'the props JSON is escaped into the attribute');

  // === 10. A non-JSON props value is a compile error ==========================
  const badPropsRoot = join(scratch, 'bad-props');
  write(badPropsRoot, 'src/pages/index.rose', `<h1>bad</h1>
{#island name="bad" hydrate="server" props={{ onClick: () => 1 }}}<p>body</p>{/island}
`);
  let rejected = '';
  try {
    await buildProject(badPropsRoot, join(scratch, 'bad-props-dist'));
  } catch (e) {
    rejected = String((e as Error).message);
  }
  assert(rejected.includes('is not JSON data'), `a function in props is a compile error naming the rule (got ${JSON.stringify(rejected)})`);

  // === 11. Non-JSON props are ALSO a runtime island error, not a page crash ===
  const runtimeBadRoot = join(scratch, 'runtime-bad');
  write(runtimeBadRoot, 'src/pages/index.rose', `<script>
  let p = $data(async () => ({ when: new Date() }));
  let n = $state(0);
  function bump() { $setState('n', n() + 1); }
</script>
<button on:click={bump}>count: {n()}</button>
<h1>runtime bad</h1>
{#island name="dates" hydrate="server" props={{ when: p().when }} fallback="Bad props"}<p>never</p>{/island}
`);
  const runtimeBadOut = join(scratch, 'runtime-bad-dist');
  await buildProject(runtimeBadRoot, runtimeBadOut);
  const runtimeBadServer: any = await import(pathToFileURL(esmCopy(join(runtimeBadOut, 'server.js'))).href);
  const runtimeBad = await collect(runtimeBadServer, '/');
  assert(runtimeBad.status === 200, 'bad runtime props keep the page at 200');
  assert(runtimeBad.html.includes('Bad props'), 'bad runtime props ship the island fallback');
  assert(runtimeBad.html.includes('data-rv-island-error="1"'), 'the bad-props island is marked as an error');

  // === 12. An island inside {#each} closes over the row =====================
  const eachRoot = join(scratch, 'each');
  write(eachRoot, 'src/pages/index.rose', `<script>
  let rows = $data(async () => [{ k: 'a', v: 'A' }, { k: 'b', v: 'B' }]);
  let n = $state(0);
  function bump() { $setState('n', n() + 1); }
</script>
<button on:click={bump}>c</button>
{#each rows as row (row.k)}
  <Island server name="cell" props={{ k: row.k }}>
    <p class="cell">{row.v} / {$island().k}</p>
  </Island>
{/each}
`);
  const eachOut = join(scratch, 'each-dist');
  await buildProject(eachRoot, eachOut);
  const eachServer: any = await import(pathToFileURL(esmCopy(join(eachOut, 'server.js'))).href);
  const each = await collect(eachServer, '/');
  assert(each.html.includes('A / a') && each.html.includes('B / b'), 'an island inside {#each} closes over its row and its props');
  assert((each.html.match(/data-rv-island-hydrate="server"/g) ?? []).length === 2, 'one placeholder per row');
  const eachSlots = [...each.html.matchAll(/data-rv-island-content="(\d+)"/g)].map((m) => Number(m[1]));
  assert(eachSlots.length === 2 && eachSlots[0] !== eachSlots[1], 'each row gets a unique content slot');

  // === 13. An imported component named Island is NOT the element ============
  const componentRoot = join(scratch, 'component');
  write(componentRoot, 'src/components/Island.rose', '<section class="mine">{title}</section>\n<script>\n  export let title = \'\';\n</script>\n');
  write(componentRoot, 'src/pages/index.rose', `<script>
  import Island from '../components/Island.rose';
</script>
<Island title="Component island" />
`);
  const componentOut = join(scratch, 'component-dist');
  await buildProject(componentRoot, componentOut);
  const componentServer: any = await import(pathToFileURL(esmCopy(join(componentOut, 'server.js'))).href);
  const componentPage = await componentServer.renderPage('/');
  assert(componentPage.html.includes('Component island'), 'a component named Island still renders through the component machinery');
  assert(!componentPage.html.includes('data-rv-island-hydrate="server"'), 'a component named Island is not rewritten into a server island');

  // === 14. A nested server island is queued by its parent's body =============
  const nestedRoot = join(scratch, 'nested');
  write(nestedRoot, 'src/pages/index.rose', `<script>
  let n = $state(0);
  function bump() { $setState('n', n() + 1); }
</script>
<button on:click={bump}>c</button>
{#island name="outer" hydrate="server"}
  <section>OUTER_BODY</section>
  {#island name="inner" hydrate="server" fallback="inner-loading"}<p>INNER_BODY</p>{/island}
{/island}
`);
  const nestedOut = join(scratch, 'nested-dist');
  await buildProject(nestedRoot, nestedOut);
  const nestedServer: any = await import(pathToFileURL(esmCopy(join(nestedOut, 'server.js'))).href);
  const nested = await collect(nestedServer, '/');
  assert(nested.status === 200, `a nested server island renders at 200 (got ${nested.status})`);
  assert(nested.html.includes('OUTER_BODY'), 'the outer island body renders');
  assert(nested.html.includes('INNER_BODY'), 'the inner island queued by the outer body also renders');
  assert((nested.html.match(/data-rv-island-hydrate="server"/g) ?? []).length === 2, 'both island placeholders reach the stream');
  const nestedSlots = [...nested.html.matchAll(/data-rv-island-content="(\d+)"/g)].map((m) => Number(m[1]));
  assert(nestedSlots.length === 2 && nestedSlots[0] < nestedSlots[1], 'the inner template streams after its outer template');

  cleanupTmp(scratch);
  dom.window.close();
  console.log(`\nAll server-island checks passed - ${checks} assertions`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});