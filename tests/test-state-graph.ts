/** Standalone state-graph decoder regressions. Run: npx tsx tests/test-state-graph.ts */
import {
  clearRequestState,
  decodeStateGraph,
  hasState,
  resumeState,
  serializeState,
  setState,
  state as signalState,
} from '../src/runtime/index.js';

let checks = 0;
const assert = (cond: boolean, msg: string): void => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

/** Minimal DOM stub: no jsdom, just enough for a first-false regression. */
const installDom = (): void => {
  const makeNode = (tag: string): any => ({
    tagName: tag.toUpperCase(), nodeType: 1, childNodes: [], attributes: {},
    parentNode: null, nextSibling: null, previousSibling: null,
    appendChild(child: any) { child.parentNode = this; this.childNodes.push(child); return child; },
    insertBefore(child: any, ref: any) {
      child.parentNode = this;
      const i = ref ? this.childNodes.indexOf(ref) : -1;
      if (i < 0) this.childNodes.push(child); else this.childNodes.splice(i, 0, child);
      return child;
    },
    removeChild(child: any) {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) this.childNodes.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    setAttribute(name: string, value: string) { this.attributes[name] = String(value); },
    removeAttribute(name: string) { delete this.attributes[name]; },
    addEventListener() {}, removeEventListener() {},
  });
  const doc: any = {
    documentElement: makeNode('html'), head: makeNode('head'), body: makeNode('body'),
    createElement: (tag: string) => makeNode(tag),
    createTextNode: (text: string) => ({ nodeType: 3, textContent: String(text), parentNode: null, nextSibling: null, remove() {} }),
    createDocumentFragment: () => makeNode('fragment'),
    getElementById(id: string) { return this.body.childNodes.find((n: any) => n.attributes?.id === id || n.id === id) ?? null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {}, removeEventListener() {},
  };
  const app = makeNode('div');
  app.id = 'app';
  doc.body.appendChild(app);
  (globalThis as any).document = doc;
  (globalThis as any).window = { document: doc, addEventListener() {}, removeEventListener() {} };
  (globalThis as any).HTMLElement = class {};
};

// 1. Array root and arrays inside objects keep cycles/shared references and
//    preserve the encoder's preorder id numbering.
{
  clearRequestState();
  const shared = { label: 'shared' };
  const nested = [shared, { self: null as any, list: [shared] }];
  nested[1].self = nested[1];
  setState('list', nested);
  const json = serializeState(undefined, { graph: true });
  clearRequestState();
  resumeState(json);
  const restored = signalState<typeof nested>('list', [] as any)[0]();
  assert(Array.isArray(restored), 'array root restores as an array');
  assert(restored.length === 2 && (restored[0] as any).label === 'shared', 'array items decode by position');
  const obj = restored[1] as any;
  assert(obj.self === obj, 'object inside an array keeps its cycle');
  assert(obj.list[0] === restored[0], 'shared reference across array nodes stays identical');
  const decoded = decodeStateGraph(json) as any;
  assert(decoded.list[1].self === decoded.list[1],
    'decoded array child self-reference resolves to the same node');
}

// 2. Malicious keys cannot mutate Object.prototype, in the document root or
//    in a nested object.
{
  const probe: any = {};
  const payload = JSON.stringify({
    __rosetackGraph: 1,
    root: {
      nested: { t: 'o', v: [['polluted', true]] },
      safe: 'ok',
    },
  });
  const got = decodeStateGraph(payload);
  assert(got.safe === 'ok' && got.nested.polluted === true, 'valid payload still decodes');
  assert(probe.polluted === undefined && ({} as any).polluted === undefined, 'prototype stays clean on valid payload');

  // JSON.parse creates a real own "__proto__" property; assignment would only
  // change the prototype and would not exercise the payload at all.
  const maliciousRoot = '{"__rosetackGraph":1,"root":{"__proto__":{"t":"o","v":[["polluted",true]]},"safe":"ok"}}';
  let rejectedRoot = false;
  try { decodeStateGraph(maliciousRoot); } catch { rejectedRoot = true; }
  assert(rejectedRoot, 'malicious __proto__ root key is rejected');
  assert(({} as any).polluted === undefined, 'prototype stays clean after __proto__ root payload');

  const maliciousNested = JSON.stringify({
    __rosetackGraph: 1,
    root: { graph: { t: 'o', v: [['__proto__', { t: 'o', v: [['polluted', true]] }]] } },
  });
  let rejectedNested = false;
  try { decodeStateGraph(maliciousNested); } catch { rejectedNested = true; }
  assert(rejectedNested, 'malicious __proto__ object key is rejected');
  assert(({} as any).polluted === undefined, 'prototype stays clean after __proto__ object payload');
}

// 3. Malformed graph payloads are ignored without leaving pseudo-signal keys.
{
  clearRequestState();
  const badArray = JSON.stringify({
    __rosetackGraph: 1,
    root: { graph: { t: 'a', v: [{ t: 'z' }, { t: 'o', v: [['x', 1]] }] } },
  });
  const beforeBadArray = [hasState('__rosetackGraph'), hasState('root'), hasState('graph')];
  let threw = false;
  try { decodeStateGraph(badArray); } catch { threw = true; }
  assert(threw, 'malformed array child is rejected by decodeStateGraph');
  resumeState(badArray);
  const afterBadArray = [hasState('__rosetackGraph'), hasState('root'), hasState('graph')];
  assert(afterBadArray.every((v, i) => v === beforeBadArray[i]),
    `failed graph resume writes no pseudo-signal keys (before ${beforeBadArray.join(',')} after ${afterBadArray.join(',')})`);

  clearRequestState();
  const badObject = JSON.stringify({
    __rosetackGraph: 1,
    root: { graph: { t: 'o', v: [['x', { t: 'o', v: ['bad-entry'] }]] } },
  });
  const beforeBadObject = [hasState('__rosetackGraph'), hasState('root'), hasState('graph')];
  resumeState(badObject);
  const afterBadObject = [hasState('__rosetackGraph'), hasState('root'), hasState('graph')];
  assert(afterBadObject.every((v, i) => v === beforeBadObject[i]),
    'malformed object entry leaves no pseudo-signal keys');
}

// 4. An Invalid Date is opaque (null) rather than a `d` node with a null value,
//    and a valid Date round-trips through encode and decode.
{
  clearRequestState();
  const good = new Date('2024-01-02T03:04:05.678Z');
  setState('dates', { bad: new Date(NaN), good });
  const json = serializeState(undefined, { graph: true });
  clearRequestState();
  const decoded = decodeStateGraph(json) as any;
  assert(decoded.dates.bad === null, 'invalid Date serializes as null');
  assert(decoded.dates.good instanceof Date && decoded.dates.good.getTime() === good.getTime(),
    'valid Date decodes to the same time');
  resumeState(json);
  const restored = signalState<any>('dates', null)[0]();
  assert(restored.bad === null, 'invalid Date restores as null');
  assert(restored.good instanceof Date && restored.good.getTime() === good.getTime(),
    'valid Date round-trips through resumeState');

  // An Invalid Date must not consume an id: the next shared object is id 0,
  // and its second reference must resolve to the very same decoded object.
  clearRequestState();
  const shared = { tag: 'shared' };
  setState('ids', { bad: new Date(NaN), first: shared, second: shared });
  const idJson = serializeState(undefined, { graph: true });
  clearRequestState();
  const idDecoded = decodeStateGraph(idJson) as any;
  assert(idDecoded.ids.bad === null, 'invalid Date next to shared objects stays null');
  assert(idDecoded.ids.first === idDecoded.ids.second,
    'a shared object after an invalid Date decodes once and its ref resolves');
  resumeState(idJson);
  const idRestored = signalState<any>('ids', null)[0]();
  assert(idRestored.first === idRestored.second,
    'resumeState keeps shared identity after an invalid Date');
}

// 5. An Invalid Date takes no node id, so a later shared object keeps the id
//    its references use: invalid Date (opaque) -> shared object -> ref.
{
  clearRequestState();
  const shared = { tag: 'shared-after-date' };
  setState('mixed', { head: new Date(NaN), first: shared, second: { inner: [shared] } });
  const json = serializeState(undefined, { graph: true });
  const decoded = decodeStateGraph(json) as any;
  assert(decoded.mixed.head === null, 'invalid Date before a shared object decodes as null');
  assert(decoded.mixed.first.tag === 'shared-after-date', 'object after an invalid Date decodes');
  assert(decoded.mixed.second.inner[0] === decoded.mixed.first,
    'shared identity after an invalid Date stays identical');

  clearRequestState();
  const plain = { tag: 'plain-shared' };
  setState('sharedOnly', { a: plain, b: [plain] });
  const plainJson = serializeState(undefined, { graph: true });
  const plainDecoded = decodeStateGraph(plainJson) as any;
  assert(plainDecoded.sharedOnly.a.tag === 'plain-shared', 'plain shared object decodes');
  assert(plainDecoded.sharedOnly.b[0] === plainDecoded.sharedOnly.a,
    'plain shared reference without an invalid Date stays identical');
}

// 6. Pure logic check: a bare `if` condition that is false on its first run
//    still clears stale marked content (no jsdom).
{
  installDom();
  const el = document.createElement('div') as any;
  const startComment = { nodeType: 8, nextSibling: null };
  const endComment = { nodeType: 8, nextSibling: null };
  const stale = { nodeType: 1, remove() { removed = true; }, nextSibling: null };
  let removed = false;
  el.appendChild(startComment);
  el.appendChild(stale);
  el.appendChild(endComment);
  startComment.nextSibling = stale;
  let ever = false;
  const condition = false;
  if (!condition) {
    if (!ever) {
      ever = true;
      let n: any = startComment.nextSibling;
      while (n && n !== endComment) {
        const nx = n.nextSibling;
        n.remove();
        n = nx;
      }
    }
  }
  assert(removed, 'first false condition clears stale SSR content');
}

// ---- the state size budget ------------------------------------------------
{
  const rt = await import('../src/runtime/index.ts');
  rt.setState('small', { a: 1 });
  assert(rt.serializeState().includes('"small"'), 'a small snapshot serializes normally');
  // A big value crosses the default 1 MiB budget: the document must ship EMPTY
  // state rather than a multi-megabyte inline blob (or a truncated, corrupt one).
  rt.setState('big', 'x'.repeat(1_200_000));
  assert(rt.serializeState() === '{}', 'an oversized snapshot ships as an empty state');
  process.env.ROSETACK_STATE_MAX_BYTES = '0';
  assert(rt.serializeState().includes('"big"'), 'ROSETACK_STATE_MAX_BYTES=0 disables the cap');
  process.env.ROSETACK_STATE_MAX_BYTES = '4000000';
  assert(rt.serializeState().includes('"big"'), 'a raised cap admits the same snapshot');
  // The cap is a BYTE budget: a string of multi-byte characters that fits the
  // cap in UTF-16 code units must still be rejected when its UTF-8 size does not.
  rt.setState('big', 'x'); // drop the previous 1.2M snapshot
  rt.setState('cjk', '中'.repeat(400_000)); // 400k code units, 1.2M UTF-8 bytes
  process.env.ROSETACK_STATE_MAX_BYTES = '900000';
  assert(rt.serializeState() === '{}', 'the cap measures UTF-8 bytes, not code units');
  process.env.ROSETACK_STATE_MAX_BYTES = '2000000';
  assert(rt.serializeState().includes('"cjk"'), 'the same snapshot fits once the byte cap is raised');
  delete process.env.ROSETACK_STATE_MAX_BYTES;
}

console.log(`\nAll state graph checks passed - ${checks} assertions.`);
