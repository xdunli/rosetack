# Zero-hydration and the wire protocol

A RoseTack page is rendered once, on the server. The browser does not render it
again to "hydrate": it binds the already-painted DOM to the same update closures
the server render produced, and resumes the state snapshot those closures read.
This document describes that contract from the source, covering:

- the marker protocol the server writes into HTML and `wire()` consumes;
- the state snapshot format and how `resumeState()` restores it;
- the first-paint adoption flow (markers → rows → events → islands);
- the update model that keeps later writes fine-grained.

Every reference below is to the checkout this document was written against
(commit `54fd659`). Line numbers drift; the function names beside them are the
stable anchor.

The two files that implement the whole mechanism:

| File | Role |
|------|------|
| `src/runtime/index.ts` | marker emitters, `wire()`, the signal graph, state encode/decode/resume |
| `src/compiler/index.ts` | emits calls to the marker emitters, the client entry (`start`, `adopt`, `bindEvents`), and the head extraction |

---

## 1. The contract: one render, one `closes` array, one snapshot

The server render is a plain string build. `compileComponent` emits a
`render(closes, children, __props, __slots, __iid)` function
(`src/compiler/index.ts:5849` in `generateSSR`, `:5932` in `generateClient`).
Every dynamic fragment - a text interpolation, an attribute, an `{#if}`, an
`{#each}` row, a head block - pushes its own update closure into the `closes`
array and writes a marker carrying that closure's index into the HTML.

There is **one `closes` array per document render**, shared by every layout,
page and component instance. `compose()` (`src/compiler/index.ts:6449`) wraps the
page render in its layout renders, passing `closes` straight through:

```js
expr = `(async (closes, children) => await render_${i}(closes, await (${expr})(closes, children)))`;
```

Because the array is appended to in render order, an index is unique across the
whole document, and the server and the client mint the *same* index for the
same fragment: both run the same compiled render function with the same input.
That is the **adopt-by-index contract** the comment at
`src/compiler/index.ts:5808` names: the first render's sequence matches the
server's, so `wire()` can resolve a marker by number alone.

The client never paints the server HTML. In `start()`
(`src/compiler/index.ts:8379`) the initial path runs the render function to
mint the closures and then **discards the returned HTML** - the swap at
`:8470` is guarded by `if (!initial)` - and calls `wire(container, closes)` at
`:8471`. "Zero hydration" means: no second render into the DOM, no virtual
tree, no diff against the server output. Node identity from the server document
is preserved by construction.

> Verify from source
> ```
> grep -n "export function wire" src/runtime/index.ts
> grep -n "const compose = " src/compiler/index.ts
> ```

---

## 2. The marker protocol

### 2.1 Grammar

Markers are HTML comments. In source they are written with the mathematical
white square brackets `⟦` `⟧` (`\u27e6` / `\u27e7`). The runtime recognizes
them with two patterns (`src/runtime/index.ts:572`):

```ts
const MARK_RE = /^\u27e6([milhr]):(\d+)(?::(\d+))?\u27e7$/;
const END_RE  = /^\u27e6\/([milh]):(\d+)\u27e7$/;
```

So a comment is exactly `⟦kind:idx⟧` (opener) or `⟦/kind:idx⟧` (closer), where
`kind` is one of:

| Kind | Meaning | Emitted by |
|------|---------|------------|
| `m` | reactive text value | `textMark` |
| `i` | `{#if}` / `{@html}` / named-slot block | `ifMark`, `rawMark`, `slotBlockMark` |
| `l` | `{#each}` list boundary | `eachMark` |
| `r` | `{#each}` row start (`r:listIndex:rowIndex`) | `eachMark` |
| `h` | `<head>` block | `headMark` |

There are two more marker families that are not comments, because the
positions they mark cannot hold one:

- **attribute markers** `data-b<idx>="<name>"` on the element
  (`attrMark`, `src/runtime/index.ts:426`), including the boolean form
  `data-b<idx>="!<name>"` (`boolAttrMark`, `:439`);
- **event attributes** `data-on-<event>`, `data-onw-<event>`,
  `data-ond-<event>` (`wireEventBindings`, `src/compiler/index.ts:1594`).

The marker body is the *escaped* value for text (`esc` at
`src/runtime/index.ts:397`, applied inside `textMark` at `:406`), and raw for
`{@html}` (`rawMark`, `:545`).

### 2.2 Text: `⟦m:idx⟧`

**Generation.** `textMark` (`src/runtime/index.ts:404`):

```ts
export function textMark(closes: Close[], fn: Close, pair?: boolean, arg?: unknown): string {
  const i = closes.push(fn) - 1;
  return `<!--\u27e6m:${i}\u27e7-->` + esc(fn(arg)) + (pair ? `<!--\u27e6/m:${i}\u27e7-->` : '');
}
```

The compiler calls it from `emitText` (`src/compiler/index.ts:5697`), which is
reached from the interpolation branch of `compileTemplate` (`:5233`-`:5246`,
the call itself at `:5244`). `pair` is set when the value is followed by
literal prose (`:5243`): the closing marker lets `wire()` bound exactly the
value and leave the prose alone.

**Consumption.** The `m` branch of `wireRoots`
(`src/runtime/index.ts:911`-`:929`):

1. take `c.nextSibling`, creating an empty text node if the next node is not
   text (`:912`-`:916`);
2. if a closing marker exists, remove everything between the text node and it
   (`:918`-`:926`);
3. create one effect that assigns the closure's value to `tn.nodeValue`
   (`:927`-`:929`).

The closing `⟦/m:idx⟧` comment is a boundary only - it is not removed.

> Verify from source
> ```
> grep -n "export function textMark" src/runtime/index.ts
> grep -n "function emitText" src/compiler/index.ts
> ```
> In a jsdom render of `textMark(closes, () => get(), true)`, the DOM keeps
> `<!--⟦m:0⟧-->value<!--⟦/m:0⟧-->` and a write to the signal changes only the
> text node.

### 2.3 Conditional: `⟦i:idx⟧` / `⟦/i:idx⟧`

**Generation.** `ifMark` (`src/runtime/index.ts:444`):

```ts
export function ifMark(closes, cond, fn, scope?) {
  let snap: { html: string; closes: Close[] } | null = null;
  const i = closes.push(() => {
    if (!cond()) { snap = null; return null; }
    if (!snap) {
      const html = String(untrack(() => fn(scope, closes)));
      snap = html.includes('\u27e6') ? null : { html, closes };
      return { html, closes };
    }
    return snap;
  }) - 1;
  const r = closes[i]() as { html: string } | null;
  return `<!--\u27e6i:${i}\u27e7-->` + (r ? r.html : '') + `<!--\u27e6/i:${i}\u27e7-->`;
}
```

The body renders inside `untrack()` so the block effect subscribes only to the
condition, not to every signal the body reads (the rationale is on `untrack`,
`src/runtime/index.ts:45`-`:52`). A body that itself contains markers is never
snapshotted (`:460`) because it must re-render.

The compiler emits it for `{#if}` at `src/compiler/index.ts:4958`. When markers
are off (an islands page outside any island, or a head block) the same block
compiles to plain conditional concatenation (`:4960`).

The same `i` marker pair is reused deliberately by two other emitters:

- `rawMark` (`{@html}`) at `src/runtime/index.ts:545` - the "closure" returns
  `{ html, closes }` exactly like an `{#if}` body, so `wire()` needs no new
  branch (reasoning at `:526`-`:544`, call site `src/compiler/index.ts:5194`);
- `slotBlockMark` (named slot content) at `src/runtime/index.ts:559`, so a
  named slot's markers live in the same index space as the rest of the render.

**Consumption.** The `i` branch (`src/runtime/index.ts:930`-`:981`). It records
`__ever` and `__st = { nodes, disp }` on the opening comment. On the first
run it *adopts*: it moves the existing nodes into a fragment, wires it, and
inserts them back before the closing marker (`:964`-`:980`). On later runs it
removes the whole range between the markers and parses fresh HTML
(`:936`-`:947`, `:963`-`:965`); a false condition clears the range
(`:949`-`:961`). The range delete is deliberate - an inner block's effect may
have inserted nodes the recorded list never saw (`:936`-`:938`).

Both `i` comments stay in the DOM as anchors.

### 2.4 List: `⟦l:idx⟧` / `⟦r:idx:row⟧` / `⟦/l:idx⟧`

**Generation.** `eachMark` (`src/runtime/index.ts:508`):

```ts
export function eachMark(closes, items, fn, key?) {
  const i = closes.push(() => {
    const list = items() as unknown[];
    return untrack(() => list.map((v, vi) => {
      return { html: String(fn(v, closes, vi)), closes, scope: v, keyed: !!key, key: key ? String(key(v, vi)) : undefined };
    }));
  }) - 1;
  let h = `<!--\u27e6l:${i}\u27e7-->`;
  let j = 0;
  for (const r of closes[i]() as Array<{ html: string }>) h += `<!--\u27e6r:${i}:${j++}\u27e7-->` + r.html;
  return h + `<!--\u27e6/l:${i}\u27e7-->`;
}
```

Every row renders with the **same** `closes` array, so indices stay unique
across rows; the row-start markers are numbered `0..n-1` per list. The compiler
emits it at `src/compiler/index.ts:5017` (keyed form adds the key function at
`:5011`). Without markers the list is a plain `map(...).join('')` (`:5018`-
`:5023`).

**Consumption, part 1 - row grouping.** Before any marker is wired,
`wireRoots` walks every comment node (`src/runtime/index.ts:802`-`:807`) and
groups `r` markers by their list index into `rowStarts`
(`:809`-`:820`). No nesting bookkeeping is needed: `r:i:j` can only belong to
list `i`.

**Consumption, part 2 - the `l` branch** (`:982`-`:1137`):

- *First run, adoption* (`:995`-`:1031`): only when `!st.__ever && !st.__rows`
  and the number of row markers equals the number of items (`:1002`; the rows
  are matched positionally). For each item, the node range from its row marker
  to the next one (or the list's closing marker) is wired **in place** with
  `wireRange` (`:1020`), which never moves the nodes
  (`wireRange`, `:779`) - that is why focus, iframes and scroll survive. The
  row markers are then removed (`:1025`) and the per-row wires are recorded for
  disposal.
- *Keyed reconcile* (`:1032`-`:1117`): a row is reused only when its key is
  unique, its normalized HTML is byte-identical, and its wiring can survive
  reuse (`:1046`, with `EACH_REUSE_FORBID` at `:481`: rows carrying events,
  actions, bindings, transitions, animations, components or islands are
  rebuilt). Rows that leave are disposed before their nodes are removed
  (`:1054`-`:1061`), and the longest increasing subsequence
  (`lisOf`, `:487`) keeps retained rows in place while the rest are moved
  right-to-left (`:1099`-`:1112`).
- *Rebuild* (`:1118`-`:1136`): non-keyed lists (after the first adoption) and
  everything else are removed and re-parsed row by row.

`EACH_HTML_NORM` (`:482`) strips markers and normalizes `data-b<idx>` before the
comparison, so a server row and a client row with different indices still
compare equal.

The `l` open/close comments stay in the DOM; the `r` markers do not.

### 2.5 Head: `⟦h:idx⟧`

**Generation.** `headMark` (`src/runtime/index.ts:521`):

```ts
export function headMark(closes: Close[], fn: Close): string {
  const i = closes.push(fn) - 1;
  return `<!--\u27e6h:${i}\u27e7-->` + fn() + `<!--\u27e6/h:${i}\u27e7-->`;
}
```

The compiler wraps every component's `<head>` block in it: SSR in
`generateSSR` (`src/compiler/index.ts:5825`-`:5830`), client in
`generateClient` (`:5917`-`:5921`). The head body itself is compiled by
`compileHead` (`:4545`), which passes `markers = false` (`:4552`) - head
content is a clean HTML string by design.

**Server consumption.** `extractHead` (`src/compiler/index.ts:7441`) pulls each
`h` block out of the rendered body, pushes its content into the `head` array
for the shell's `<head>`, and leaves an empty marker pair in the body:

```js
rendered.replace(/<!--\u27e6h:(\d+)\u27e7-->([\s\S]*?)<!--\u27e6\/h:\1\u27e7-->/g, ...)
```

It runs for every document render (`:7514`) and for fallback pages (`:7350`).

**Client consumption.** `wire()`'s `h` branch is the only one gated on
`ownsHead` (`src/runtime/index.ts:897`; `ownsHead` is
`root === document.getElementById('app')`, `:766`). It collects the block's
nodes between the markers (`:900`-`:910`), then creates one effect that
concatenates every block's HTML and calls `applyHead`
(`:1141`-`:1148`), and finally removes the block nodes and both markers
(`:1149`-`:1153`).

`applyHead` (`src/runtime/index.ts:657`) is the client half of the server's head
merge. Every element it manages is stamped `data-rosetack-head="<identity>"`
(`:705`), keyed by `name`, `property`, `rel` (+ target for non-canonical links),
`charset`, `id`, or tag position - first occurrence wins, so a page overrides
its layout. A node the server already placed with the same id and identical
content is adopted rather than duplicated (`:695`-`:704`). `clearHead`
(`:721`) removes the managed set on navigation.

A route with no head markers does **not** clear the head on first wire: the
document head is the server's, and clearing it would wipe styles that have no
body marker to rebuild them from (`src/runtime/index.ts:1155`-`:1159`).

### 2.6 Attribute markers: `data-b<idx>`

An attribute position cannot hold a comment, so reactive attributes carry the
marker *on* the element instead. `attrMark` (`src/runtime/index.ts:426`) emits
`name="value" data-b<idx>="name"`; `boolAttrMark` (`:439`) emits the bare
attribute only when truthy plus `data-b<idx>="!name"`, because presence is the
value for boolean attributes. The compiler picks between them in `emitAttr`
(`src/compiler/index.ts:5710`, boolean set at `:5708`), called from the
attribute branch of `compileTemplate` (`:5226`-`:5232`). The regex rewrite at
`:5251`-`:5256` turns an `attr="…{x}…"` interpolation into a single `attrMark`.

**Consumption.** The `data-b*` pass in `wireRoots`
(`src/runtime/index.ts:1162`-`:1212`). Each marker attribute is removed
(`:1170`) and one effect per index is created:

| Attribute value | Effect |
|-----------------|--------|
| `value` | sets the input's `value` property (`:1181`) |
| `data-selmulti` | sets `selected` on the matching options (`:1188`) |
| `!name` | flips the DOM **property**, mirrors the attribute (`:1195`) |
| anything else | sets the attribute (`:1205`) |

### 2.7 Where markers are suppressed

`compileTemplate` takes a `markers` flag (`src/compiler/index.ts:4806`) and
computes `effMarkers = markers && (!islandsMode || islandDepth > 0)`
(`:4822`-`:4823`). So:

- head bodies never carry markers (`compileHead`, `:4552`);
- in a template that contains `{#island}`, content outside every island is
  plain concatenation, while content inside an island keeps markers
  (`:5119` passes `markers` with `islandDepth + 1`).

The island wrapper itself is emitted at `:5111`-`:5122`:

```html
<div data-rv-island="<name>" data-rv-island-hydrate="visible|idle|media|only"
     data-rv-island-media="<query>" data-rv-island-body="<close index>">
```

`media` adds the query, `only` adds the close index of its client-mounted body
(and no body markup). `docs/islands.md` covers the directives themselves.

This suppression is per template: a layout without islands still emits its own
markers on an island page.

> Verify from source
> ```
> grep -n "MARK_RE\|END_RE" src/runtime/index.ts
> grep -n "effMarkers" src/compiler/index.ts
> ```

---

## 3. The state snapshot

### 3.1 The document script

The server serializes the request's signal values into
`<script type="application/json" id="__rosetack_state">` (`buildShell`,
`src/cli/shell.ts:694`, tag at `:714`-`:716`). The content is
`{"__route": pathname, ...signals}` (`src/compiler/index.ts:7560`-`:7561` for
buffered renders, `:7828` for streaming ones, `:7354` for fallbacks). `<` is
escaped as `\u003c` so the JSON can never close its own script element
(`src/cli/shell.ts:714`, `src/compiler/index.ts:7830`).

The default snapshot is the flat form of `serializeState`
(`src/runtime/index.ts:2291`): one JSON object mapping signal key to value via
`JSON.stringify`. It is what every document ships. `JSON.stringify` turns a
`Date` into a string, a `Map`/`Set` into `{}`, and throws on a cycle - which is
why the graph format below exists for state that must round-trip.

A zero-JS route ships no state script at all (`src/compiler/index.ts:7823`-
`:7826`; the shell's `js` flag decides, `src/cli/shell.ts:715`).

### 3.2 The tagged graph format (`__rosetackGraph: 1`)

`serializeState(keys?, { graph: true })` (`src/runtime/index.ts:2291`) opts into
a self-describing document produced by `encodeStateGraph` (`:2186`):

```ts
{ __rosetackGraph: 1, root: { "<signal key>": <node>, ... } }
```

The document format is opt-in - the generated documents call the flat form -
but `resumeState` accepts it, tests drive it, and it is the format that can
round-trip arbitrary state.

Each value is a **tagged node** (`StateGraphTag`, `src/runtime/index.ts:2128`):

| Tag | Shape | Meaning |
|-----|-------|---------|
| `o` | `{ t:'o', v:[[key, node], ...] }` | plain object |
| `a` | `{ t:'a', v:[node, ...] }` | array |
| `m` | `{ t:'m', v:[[node, node], ...] }` | `Map` (key/value pairs) |
| `s` | `{ t:'s', v:[node, ...] }` | `Set` |
| `d` | `{ t:'d', v:number }` | `Date` (epoch ms) |
| `r` | `{ t:'r', v:number }` | reference to the `number`-th container decoded |
| `p` | `{ t:'p', v:null }` | placeholder for `null` |

Primitives (`null`, string, boolean, finite number) are stored bare.
`encodeStateNode` (`:2152`) walks values with an `ids: Map<object, number>`:
the first visit to a container assigns it the next id (preorder) and encodes
its contents; a later visit emits `{ t:'r', v:id }`. That is how **identity**
and **cycles** survive: two references to one object decode back into one
object, and a cycle becomes a ref to an ancestor.

Values the format cannot carry become `null` (opaque):

- non-finite numbers (`:2154`);
- functions, symbols, bigints, `undefined` (`:2156`);
- objects whose prototype is not `Object`, `Array`, `Map`, `Set` or `Date`
  (`:2158`-`:2160`);
- an **Invalid Date** (`:2163`) - and it deliberately takes no id, because the
  decoder only numbers nodes it actually decodes, so a later ref would point
  past them (comment at `:2161`-`:2162`).

Note that the encoder never emits `p`; the decoder accepts it
(`src/runtime/index.ts:2229`, a reserved placeholder). The code is the source
of truth here.

**Decoding is validating.** `decodeStateGraph` (`:2218`) first parses and
checks the envelope (`__rosetackGraph === 1`, `root` is an object), then walks
the root's own property names (`:2282`). Every node is checked by
`isStateGraphNode` (`:2198`) before it is decoded, and the decoder rejects:

- a payload that is not a graph (`:2220`-`:2222`) or has a bad root (`:2224`);
- malformed nodes, entries, map pairs or set values (`:2244`, `:2254`,
  `:2270`, `:2273`);
- a ref pointing at a container that was never decoded (`:2237`);
- an unknown tag (`:2279`);
- the keys **`__proto__`, `constructor` and `prototype`**, both at the root
  (`:2283`) and inside an `o` object (`:2257`).

Objects decode with `Object.create(null)` and are populated with
`Object.defineProperty` (`:2250`, `:2260`), never by assignment, so a payload
key cannot reach a prototype. The decoder's `nodes` array records each
container in decode order - the same preorder the encoder numbered - which is
what makes `r` resolve to the identical object.

`safeStateJson` (`:2141`) escapes `<` after `JSON.stringify`, shared by the
flat and graph forms.

### 3.3 `resumeState`

`resumeState(json)` (`src/runtime/index.ts:2300`):

1. Try `decodeStateGraph(json)`. On success the result is an object of signal
   key → value.
2. On failure, parse the raw JSON. If the payload *was* graph-marked
   (`__rosetackGraph === 1`) it is corrupt, and the function returns without
   writing anything (`:2305`-`:2313`) - it must never write the envelope keys
   `__rosetackGraph` / `root` as signals. Otherwise the parsed value is used
   (legacy forms).
3. Legacy `[keys, values]` array (`:2315`-`:2321`): write each pair.
4. Plain object (`:2322`-`:2327`): write each entry.
5. Every written key is added to the `seeded` set. Writes assign
   `entry(key, value).value` directly, so no subscriber is notified - nothing
   is wired yet at resume time.

The seeded set is what stops `$data` loaders from running again on the client:
the compiled prologue is `const __seeded_x = isSeeded(k); ... if (!__seeded_x)
{ ... await $data(fn) ... markSeeded(k) }` (`src/compiler/index.ts:2430`-
`:2432`).

Call sites: `start()` when `initial` (`src/compiler/index.ts:8388`-`:8391`),
`startNotFound()` (`:8102`-`:8103`), and `adopt()` after a form post (`:8507`).
The bootstrap also reads the script itself before starting, to compare
`__state.__route` with `location.pathname` and to honor the dev resume bridge
`window.__rosetack_resume` (`src/cli/shell.ts:345`-`:358`).

> Verify from source
> ```
> npx tsx tests/test-state-graph.ts
> grep -n "export function resumeState" src/runtime/index.ts
> ```
> The suite covers cycles, shared identity across containers, `Map`/`Set`/`Date`,
> invalid dates, prototype-pollution keys and corrupt graphs that must leave no
> pseudo-signal keys behind. `tests/test-client.ts` also asserts that legacy
> `[keys, values]` snapshots still resume.

---

## 4. First-paint adoption

The flow, end to end:

### 4.1 Bootstrap decides whether to adopt

The generated bootstrap (`src/cli/shell.ts:341`-`:380`) reads
`#__rosetack_state`. If the document's `__route` equals `location.pathname`
(`:368`) it calls `start(__app, pathname, /* initial */ true)`; a document
rendered for a different route (a static server's SPA fallback) renders from
scratch instead (`:378`-`:380`). A not-found document boots its own 404 route
(`:364`-`:365`). With `lazyHydration` the initial `start` is deferred to
`requestIdleCallback` (`:373`-`:374`).

### 4.2 `start()` resumes, re-mints closures, wires

`start()` (`src/compiler/index.ts:8379`):

1. `resumeState(el.textContent)` on the initial document (`:8388`-`:8391`).
2. Match the route, `applyParams` (`:8454`).
3. `closes = []`; `html = await render(closes, '')` (`:8455`-`:8460`) - this is
   the closure-minting pass. On initial the HTML is dropped (`:8470`).
4. `wire(container, closes)` (`:8471`).
5. `bindEvents(container)` (`:8472`) and `flushMounts()` (`:8473`) - `onMount`
   callbacks run only after the DOM is bound.

`wire` (`src/runtime/index.ts:759`) normalizes the root (a document fragment
is wrapped in a div, `:760`-`:765`), calls `wireRoots`
(`:783`) with `ownsHead = root === document.getElementById('app')` and
`includeRoots = false`, and returns the disposer.

### 4.3 `wireRoots()`: the single adoption pass

`wireRoots` (`:783`-`:1719`) does, in order:

1. **Comment collection** (`:802`-`:807`): every comment under the roots, via
   `TreeWalker(SHOW_COMMENT)`.
2. **Row grouping** (`:809`-`:820`): `r` markers into `rowStarts` by list index.
3. **Nesting** (`:822`-`:848`): a stack pairs `i`/`l`/`h` openers with their
   closers; every comment strictly between them is marked `nested`. Nested
   markers are wired later by the enclosing block's own `wire()` call, so the
   top-level pass skips them (`:885`). `h` pairs are excluded from `nested`
   (`:848`) because the head is wired by this same pass.
4. **End markers** (`:850`-`:855`): a map index → closing comment, for
   non-nested closers.
5. **Islands** (`:859`-`:882`, see 4.6).
6. **The marker loop** (`:884`-`:1139`): each opener is dispatched by kind -
   `r` skipped (`:891`), `h` handled (`:900`), `m` (`:911`), `i` (`:930`),
   `l` (`:982`). Each creates its effect through `weff` (`:800`), which
   registers the cleanup in `created`.
7. **Head apply** (`:1141`-`:1160`, see 2.5).
8. **Attribute markers** (`:1162`-`:1212`).
9. **Directives, refs, transitions, animations** (`:1214`-`:1673`).
10. **Events** (`:1675`-`:1716`).
11. Return one disposer for everything (`:1718`).

`wired` is a `WeakSet` of marker comments (`:575`), so a marker is wired once
even if a range is scanned twice. The bookkeeping tables are stored on
`globalThis` through `shared()` (`:29`-`:32`), because a document may run
several copies of the runtime (inline bundles, split chunks) and they must
agree on signal keys, element identity and handler registries.

### 4.4 Events: delegation vs direct binding

The compiler writes event attributes onto the SSR elements
(`wireEventBindings`, `src/compiler/index.ts:1594`; attribute forms at
`:1718`-`:1728`). At runtime:

- **Delegated** (`click`, `input`, `change`, `submit`): one listener per event
  type on the app container, installed by `bindEvents`
  (`src/compiler/index.ts:8228`, list at `:8227`). The listener finds the
  nearest `[data-on-<event>]` ancestor, walks up through nested matches, skips
  subtrees owned by a nested container, and calls `handlers[name]` or the
  `$action` dispatcher (`:8231`-`:8269`). `wire` deliberately skips these
  (`src/runtime/index.ts:1688`): the container listener owns them.
- **Direct**: every other event (`keydown`, `scroll`, ...), plus `|window` and
  `|document` targets, gets a real `addEventListener` in `wire`
  (`src/runtime/index.ts:1709`), with the target chosen at `:1691`. A
  per-element set of already-bound attribute names (`directBound`, `:622`,
  checked `:1693`-`:1698`) prevents double binding across runtime copies and
  re-wires; the disposer removes both listener and bookkeeping (`:1710`-
  `:1714`).

Handlers live in one registry, `handlers` (`src/runtime/index.ts:612`), keyed
by names minted per module/instance (`src/compiler/index.ts:1715`-`:1727`).
Inline handlers inside `{#each}` stay attribute expressions and register
inside the row render closure through `__rhreg` (`:5804`-`:5822`), so they can
close over the row variable.

### 4.5 Slots and components

Component calls share the same `closes` array and mint an instance id from the
template position plus the enclosing row identity (`src/compiler/index.ts:5107`-
`:5110`), which suffixes state keys and handler names per instance. Named slot
content goes through `slotBlockMark` (see 2.3); a plain `<slot/>` inlines the
children HTML (`compileSlot`, `:5726`).

### 4.6 Islands defer their wiring

`{#island}` compiles to a `data-rv-island` wrapper (2.7). When the page owns
the head and contains islands (`src/runtime/index.ts:861`-`:862`), the main
pass sets `islandSkip` and skips every marker and element inside an island
(`:895`, `:1164`, `:1216`, `:1235`, `:1244`, `:1338`, `:1683`) - except head
markers (`:895`), so the document head still updates.

Each island is then wired on its own schedule (`:863`-`:881`):

| `data-rv-island-hydrate` | Behavior |
|--------------------------|----------|
| `visible` | wire when an `IntersectionObserver` reports it visible; immediate if the API is missing |
| `idle` | wire in `requestIdleCallback`; immediate if the API is missing |
| `media` | wire the first time `matchMedia(data-rv-island-media)` matches; immediate if the API is missing. The `change` listener disconnects on the first match |
| `only` | mount `data-rv-island-body`'s closure now (the SSR document carries no body, just the `<noscript>` fallback) |
| absent | wire immediately |

Deferred observers are tracked in `pendingIslandObservers` and media listeners
in `pendingIslandMedia`, both cleaned up by `resetEffects()` on navigation.
Until an island fires it is inert even for the delegated
click/input/change/submit listener: `islandActive(el)` gates the dispatch on
the nearest island being active (a plain island is always active). The example
pages `example/src/pages/island-demo.rose` (immediate) and
`example/src/pages/island-modes.rose` (media + only) exercise the paths.

> Verify from source
> ```
> npm test
> npx tsx tests/test-each-adopt.ts
> ```
> `tests/test-client.ts` asserts node identity before/after `start(...)` for
> the layout, the page heading and every `{#each}` row, and that no marker text
> survives adoption. `tests/test-each-adopt.ts` additionally asserts a focused
> input keeps focus through `{#each}` adoption - the in-place `wireRange`
> path - and that a stale row count falls back to a rebuild.

---

## 5. The update model

### 5.1 Read-time subscription

Signals are entries `{ value, subs }` in a per-render map
(`src/runtime/index.ts:70`-`:76`, `renderMaps` at `:1980`). `state(key, init)`
(`:78`) returns a getter and a setter:

- the **getter** subscribes the currently running effect to the entry
  (`e.subs.add(currentEffect)`, `:83`-`:90`);
- the **setter** skips a write of the value already held (`Object.is`,
  `:96`), stores the new value, and calls every subscriber from a *snapshot*
  of the set with tracking disabled (`:98`-`:108`) - an effect that runs here
  may subscribe another, and the fan-out itself must not hand out
  subscriptions.

`setState` (`:190`) is the same write by key. Nothing subscribes at
declaration time: dependencies are exactly what an effect *reads*.

### 5.2 Effect dependency diffing

`effect(fn)` (`:287`-`:334`) runs `fn` immediately and keeps `__deps`, the set
of entries read during that run. Each re-run collects into a **fresh** set
(`:293`-`:295`); afterwards only the entries the old set had and the new run
did not read are unsubscribed (`:305`-`:309`). Unchanged dependencies keep
their subscription and their position in the subscriber set. The cleanup
(`:324`-`:331`) detaches from every remaining entry.

`$effect` (`:336`-`:386`) is the user-facing variant: it batches through
`queueMicrotask` (`:367`-`:371`), detaches and re-collects on every run
(`:343`-`:346`), and disposes its last cleanup before re-running (`:352`-
`:354`).

`untrack(fn)` (`:53`-`:64`) runs `fn` with tracking suspended; the marker
helpers use it for block bodies (2.3, 2.4) so a block effect depends on the
gate, not on everything inside.

### 5.3 Compile-time precise node updates

There is no runtime diff. Granularity is decided when the template is
compiled: every dynamic text node becomes one `textMark` entry, every dynamic
attribute one `data-b` entry, every block one `i`/`l` entry. At wire time each
gets its **own** effect (`weff`, `:800`; the text effect at `:927`, the `i`
effect at `:935`, the list effect at `:992`, the attribute effect at
`:1171`). A signal write therefore re-runs exactly the closures that read it -
"only the affected node changes" is a consequence of the subscription sets,
not of a comparison.

`$derived` does not add a node: it compiles to a plain thunk
`const name = () => (expr)` (`src/compiler/index.ts:2413`-`:2415`), read inside
whichever marker's closure needs it. `$state` writes written as `count++` are
normalized at compile time to `$setState('count', count() + 1)` by
`rewriteStateWrites` (`src/compiler/state-writes.ts:251`), so every write is one
canonical call.

### 5.4 Server state deltas

An action can return `$append` / `$prepend` / `$merge` values that wrap a
`StateDelta` (`src/runtime/index.ts:3391`-`:3401`). The dispatch records them
instead of applying them (`src/compiler/index.ts:7488`-`:7494`), and each
`render()` applies them after its state declarations (`applyStateDeltas`,
`src/runtime/index.ts:3411`; emitted at `src/compiler/index.ts:5866`). The post-action document's full state is then
serialized and resumed by the client like any other snapshot - the client sees
one merged value, not a delta protocol.

> Verify from source
> ```
> npx tsx tests/test-effect-deps.ts
> grep -n "export function effect" src/runtime/index.ts
> ```
> `tests/test-effect-deps.ts` covers exactly the diff semantics: a branch
> switch drops the abandoned branch's subscription but keeps the condition, a
> double read subscribes once, cleanup detaches all, and an unchanged
> dependency keeps its subscriber slot.

---

## 6. Cheat sheet

| Wire artifact | Written by | Read by | Stays in the DOM? |
|---------------|------------|---------|-------------------|
| `⟦m:i⟧` / `⟦/m:i⟧` | `textMark` (`runtime:404`) | `wireRoots` m branch (`:911`) | yes (both) |
| `⟦i:i⟧` / `⟦/i:i⟧` | `ifMark` (`:444`), `rawMark` (`:545`), `slotBlockMark` (`:559`) | i branch (`:930`) | yes (both, anchors) |
| `⟦l:i⟧` / `⟦/l:i⟧` | `eachMark` (`:508`) | l branch (`:982`) | yes (both) |
| `⟦r:i:j⟧` | `eachMark` (`:517`) | row grouping (`:809`), adoption (`:1001`-`:1025`) | no (removed on adoption) |
| `⟦h:i⟧` / `⟦/h:i⟧` | `headMark` (`:521`) | h branch (`:900`) + head apply (`:1141`) | no (removed after apply) |
| `data-b<i>="attr"` | `attrMark` (`:426`), `boolAttrMark` (`:439`) | attribute pass (`:1162`) | no (removed) |
| `data-on-<ev>` | `wireEventBindings` (`compiler:1594`) | delegation (`compiler:8228`) or direct (`runtime:1681`) | stays (it is the handler name) |
| `data-rv-island` | `compileTemplate` (`compiler:5111`) | islands block (`runtime:859`) | stays |

For a quick end-to-end sanity check of the whole protocol:

```
npm test                      # build example + tests/test-client.ts
npx tsx tests/test-each-adopt.ts
npx tsx tests/test-state-graph.ts
npx tsx tests/test-effect-deps.ts
```

## The state size budget

The document's state script is inline, so an oversized value assigned to
`$state` (a huge table, a base64 blob) would inflate every response and every
ISR file. Past `ROSETACK_STATE_MAX_BYTES` (1 MiB by default) the document ships
with an empty snapshot and the client starts from a fresh render - exactly what
it does when a snapshot is absent. The value is never truncated: a half-written
array would be corrupt. The server logs one warning naming the size. Setting the
variable to `0` disables the cap, and large data belongs in `$data` or `$kv`,
which are fetched rather than inlined.
