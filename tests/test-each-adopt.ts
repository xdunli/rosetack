/**
 * {#each} first-run adoption: the client adopts the server-rendered row DOM
 * instead of deleting it and parsing/wiring every row again.
 * Run: npx tsx tests/test-each-adopt.ts
 */
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!DOCTYPE html><html><body><div id="app"></div></body></html>');
(globalThis as any).document = dom.window.document;
(globalThis as any).NodeFilter = dom.window.NodeFilter;
(globalThis as any).Node = dom.window.Node;

const rt = await import('../src/runtime/index.js');

let checks = 0;
const assert = (cond: boolean, msg: string): void => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

interface Row { id: number; t: string }

const app = dom.window.document.getElementById('app')!;
const rowHtml = (row: Row) => `<li data-row="${row.id}"><input data-in="${row.id}" value="${row.t}"><span>${row.t}</span></li>`;

/** Server-render one {#each} html and return its closes array. */
const ssr = (key: string, rows: Row[], keyed: boolean) => {
  const [get, set] = rt.state(key, rows);
  const closes: any[] = [];
  const html = rt.eachMark(
    closes,
    () => get(),
    (row: Row) => rowHtml(row),
    keyed ? (row: Row) => row.id : undefined,
  );
  return { html, closes, set };
};

// --- a) keyed first screen: the SSR rows are adopted, identity and focus kept ---
{
  const rows: Row[] = [{ id: 1, t: 'a' }, { id: 2, t: 'b' }, { id: 3, t: 'c' }];
  const r = ssr('adopt-keyed', rows, true);
  app.innerHTML = r.html;
  const lisBefore = [...app.querySelectorAll('li')];
  const inputsBefore = [...app.querySelectorAll('input')];
  assert(lisBefore.length === 3 && inputsBefore.length === 3, 'a) the SSR markup carries three keyed rows');
  assert(r.html.includes('\u27e6r:'), 'a) the SSR row html carries row markers');
  (inputsBefore[1] as HTMLInputElement).focus();
  assert(dom.window.document.activeElement === inputsBefore[1], 'a) the second input is focused before hydration');
  rt.wire(app, r.closes);
  const lisAfter = [...app.querySelectorAll('li')];
  const inputsAfter = [...app.querySelectorAll('input')];
  assert(lisAfter.length === 3 && lisAfter.every((li, i) => li === lisBefore[i]), 'a) every keyed row keeps its DOM node (no delete + reparse)');
  assert(inputsAfter.every((inp, i) => inp === inputsBefore[i]), 'a) every input inside the rows keeps its identity');
  assert(dom.window.document.activeElement === inputsBefore[1], 'a) the focused input keeps focus through adoption');
  assert(!app.textContent!.includes('\u27e6'), 'a) no marker text survives the adoption');
  assert(!app.innerHTML.includes('\u27e6r:'), 'a) the row markers were consumed');
}

// --- b) a push after the first run adds one row and keeps the old ones ---
{
  const rows: Row[] = [{ id: 1, t: 'a' }, { id: 2, t: 'b' }, { id: 3, t: 'c' }];
  const r = ssr('adopt-keyed-push', rows, true);
  app.innerHTML = r.html;
  rt.wire(app, r.closes);
  const lisBefore = [...app.querySelectorAll('li')];
  r.set([...rows, { id: 4, t: 'd' }]);
  const lisAfter = [...app.querySelectorAll('li')];
  assert(lisAfter.length === 4, 'b) pushing one item grows the list by exactly one row');
  assert(lisAfter.slice(0, 3).every((li, i) => li === lisBefore[i]), 'b) the three original rows keep their identity');
  assert(lisAfter[3]!.textContent!.includes('d'), 'b) the new row carries its content');
}

// --- c) a stale SSR row count falls back to the rebuild ---
{
  const rendered: Row[] = [{ id: 1, t: 'a' }, { id: 2, t: 'b' }];
  const r = ssr('adopt-mismatch', rendered, true);
  app.innerHTML = r.html;
  const staleLis = [...app.querySelectorAll('li')];
  r.set([{ id: 1, t: 'a' }, { id: 2, t: 'b' }, { id: 3, t: 'c' }]);
  rt.wire(app, r.closes);
  const lis = [...app.querySelectorAll('li')];
  assert(lis.length === 3, 'c) a stale SSR count rebuilds from the items (three rows)');
  assert(lis.every((li, i) => li !== staleLis[i]), 'c) the stale SSR nodes were replaced, not adopted');
  assert(lis.map((li) => li.textContent).join('|') === 'a|b|c', 'c) the rebuilt rows carry the right content');
  assert(!app.textContent!.includes('\u27e6'), 'c) no marker text survives the fallback rebuild');
  assert(!app.innerHTML.includes('\u27e6r:'), 'c) the stale row markers were removed with their rows');
}

console.log(`\nAll each-adoption checks passed - ${checks} assertions.`);
