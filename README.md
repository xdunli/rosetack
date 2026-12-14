<div align="center">

<img src="assets/icon.png" width="170" alt="RoseTack logo">

# RoseTack

**Zero-hydration full-stack web framework with compile-time reactivity and zero-JS content routes.**

The server writes a complete document, the browser adopts the existing DOM; compile-time signals update only changed nodes, content routes can ship without JavaScript, and one source tree exports to multiple runtime targets.

[![npm](https://img.shields.io/npm/v/rosetack?style=for-the-badge&color=CB3837&labelColor=000000&logo=npm&logoColor=white)](https://www.npmjs.com/package/rosetack) ![Node.js](https://img.shields.io/badge/Node.js-runtime-339933?style=for-the-badge&logo=node.js&logoColor=white&labelColor=000000) ![TypeScript](https://img.shields.io/badge/TypeScript-language-3178C6?style=for-the-badge&logo=typescript&logoColor=white&labelColor=000000) ![Go](https://img.shields.io/badge/Go-single%20binary-00ADD8?style=for-the-badge&logo=go&logoColor=white&labelColor=000000) ![Web](https://img.shields.io/badge/Web-SSR-097FEB?style=for-the-badge&logo=html5&logoColor=white&labelColor=000000) ![Edge](https://img.shields.io/badge/Edge-runtime-654FF0?style=for-the-badge&logo=cloudflare&logoColor=white&labelColor=000000) [![License](https://img.shields.io/github/license/xdunli/rosetack?style=for-the-badge&color=3DA639&labelColor=000000)](https://github.com/xdunli/rosetack/blob/main/LICENSE)

**[GitHub](https://github.com/xdunli/rosetack)** &nbsp;·&nbsp; **[Overview](#overview)** &nbsp;·&nbsp; **[Page lifecycle](#page-lifecycle)** &nbsp;·&nbsp; **[Design model](#design-model)** &nbsp;·&nbsp; **[Quick start](#quick-start)** &nbsp;·&nbsp; **[中文](README.zh-CN.md)** &nbsp;·&nbsp; **English**

</div>

<br>

<div align="center">

![RoseTack example application home page](assets/home-desktop.png)

</div>

<br>

## Overview

RoseTack splits a page into compiled render functions, a state snapshot, and update closures. A request produces a complete document; the browser binds events and signals to the existing nodes instead of rebuilding the page or replaying a render.

This README follows the core: single-request documents, zero-hydration resume, compile-time reactivity, streaming SSR, zero-JavaScript pages, prefetch, server actions, middleware, ISR, caching, security headers, post-quantum envelopes, progressive web app output (manifest, service worker, offline page, Web Push - see [docs/pwa.md](docs/pwa.md)), build-time image optimization (responsive variants, content hashes, `srcset` - see [docs/images.md](docs/images.md)), per-route rendering strategies with `routeRules` or `export const render` (SSR, SSG, ISR, streaming, buffered, CSP nonce, zero-JS, plus rule headers, cache tags and redirects - see [docs/route-rules.md](docs/route-rules.md)), partial prerendering (`ppr = true`: a baked static shell whose dynamic holes render per request - see [docs/ppr.md](docs/ppr.md)), runtime targets, and a built-in zero-dependency data layer (SQLite/memory, migrations, typed queries, `$schema` validation - see [docs/data-layer.md](docs/data-layer.md)). The RoseUI display-list engine is an additional subsystem described separately at the end.

## Design model

<p align="center"><img src="assets/build-report.png" alt="RoseTack build output" width="760"><br><sub>The per-route verdict from a real build</sub></p>

RoseTack splits a page into four compile-time objects:

| Object | Source | Build output | Runtime role |
|--------|--------|--------------|--------------|
| Route | `src/pages/` | Route table, prerender rules, dynamic segments | Selects the page to render |
| Component | `.rose` files | Server and client render functions | Produces HTML and update logic |
| State | `$state` / `$data` | State snapshot and signal initialisers | Holds page data and notifies nodes |
| Action | exported `async function` | Server-only handler | Receives requests and returns deltas |

A conventional SSR app sends a client application to the browser and renders it once more to match server HTML. RoseTack removes that duplicate pass. The server writes markers into HTML while rendering; the browser binds those markers to existing nodes and update closures.

The minimum reactive path is:

```text
component source
  -> compiler finds expressions and events
  -> SSR render function writes marked HTML
  -> client receives state snapshot and update closures
  -> wire() binds DOM
  -> an event changes a signal
  -> only marked nodes subscribed to that signal update
```

Everything else follows from this path: no virtual DOM, no full-tree diff, and no hydration scheduler.

## Page lifecycle

A RoseTack page has four stages:

1. **Build**: scan routes and components, compile server and client functions, generate state scripts, styles, precompressed files, and security headers.
2. **Request**: Node.js or Edge runs the server render function; `$data` results enter the first response; middleware can short-circuit a request or write context.
3. **Adoption**: the browser parses the document, `wire()` binds existing nodes to closures, and `onMount` runs after binding.
4. **Interaction**: events call local closures or server actions; navigation paints from prefetch caches; cleanup runs when a route is disposed.

```rose
<script>
  let name = $state('Rose');
  let greeting = $data(async () => `hello, ${name()}`);

  onMount(() => {
    console.log('route wired');
  });

  onCleanup(() => {
    console.log('route disposed');
  });
</script>

<h1>{greeting()}</h1>
<input value={name()} on:input={(e) => name(e.target.value)} />
```

## Single-request documents

The default `inline` mode merges styles, state, route table, and client runtime into the document. The first paint waits for neither a separate JavaScript nor a CSS request. Larger documents are the explicit trade: network round trips stay fixed while bytes grow.

A document contains:

- server-rendered content in `#app`;
- `#__rosetack_state`, the current route state snapshot;
- inline `<style>` output from the page and layout chain;
- an inline module script with resume logic, update closures, routes, and action dispatch;
- a CSP hash computed from the exact inline script bytes.

The root layout can change packaging:

```rose
<script>
  export const bundle = 'split';
</script>
```

| Mode | Behaviour | Use case |
|------|-----------|----------|
| `inline` | All routes and the runtime are inlined into each document | Small and medium apps, strict single request |
| `split` | Stable entry plus content-hashed route chunks | Many routes, sensitive first-paint size |
| `sliced` | Runtime plus the current route chain inline; other routes share a nav chunk | A single-request start with bounded total size |

`split` and `sliced` introduce on-demand requests. That is an explicit trade for smaller documents; neither mode changes zero-hydration semantics.

<div align="center">

![The same document adapts to a narrow viewport](assets/home-mobile.png)

</div>

## Zero-hydration resume

During server rendering, each dynamic fragment is written with comment markers. In the browser, `wire()` finds those markers, binds adjacent DOM nodes to update closures, and attaches delegated events.

```text
server: expression -> marker + rendered value
browser: marker -> node + update closure
```

Consequences:

- nodes are not rebuilt through `innerHTML`;
- `$data` results are not replayed through a second render;
- state is injected only as signal initial values;
- an event notifies only the markers subscribed to that signal;
- first paint pixels match the server response.

Tests compare the DOM after adoption with the server document to verify identical content and preserved nodes. Browser-only code belongs in `onMount`; otherwise the server render stage has no corresponding environment.

The example About page shows resumed state, `$data` counting, `onMount` heartbeat, nested layouts, and scoped styles after adoption:

<div align="center">

![State, lifecycle, and reactive updates on the About page](assets/about-interactions.png)

</div>

## Compile-time reactivity

<p align="center"><img src="assets/about-interactions.png" alt="Compile-time reactivity example" width="760"><br><sub>State changes reach only subscribing nodes</sub></p>

`{expr}`, `attr={expr}`, `{#if}`, and `{#each}` compile into update closures. The compiler knows which state each expression reads, so an event notifies only the relevant subscribers.

```rose
<script>
  let count = $state(0);
  let doubled = () => count() * 2;
</script>

<button on:click={() => count(count() + 1)}>increment to {count()}</button>
<p>twice: {doubled()}</p>
```

Clicking the button updates only the button text and the paragraph. `doubled` reads `count`, so the compiler includes it in the same dependency chain. Unrelated nodes do not participate.

The runtime maintains only:

- a signal table;
- subscriber sets for each signal;
- a marker-to-closure map;
- the current render scope and cleanup functions.

## Template language

Beyond `{#if}` and `{#each}`, the template supports the blocks and directives below. They compile to the same update closures; none of them require a hydration step.

```rose
{#island name="comments" hydrate="visible"}<Comments post={id()} />{/island}

{#defer hold=200}
  <ExpensiveChart data={rows()} />
{/defer}

{#await posts}
  <p>loading…</p>
{:then rows}
  <ul>{#each rows as row (row.id)}<li>{row.title}</li>{/each}</ul>
{:catch err}
  <p>{err.message}</p>
{/await}
```

| Construct | What it does |
|-----------|--------------|
| `{#island name="x" hydrate="visible"}` | Hydration boundary: the subtree wires on its own; `visible` / `idle` defer until it scrolls into view or the browser is idle, `media` (with `media="(max-width: 600px)"`) loads only when the query matches, `only` skips SSR and mounts on the client (`fallback` is its noscript text), `server` streams a server-rendered region after the shell and adopts it in place (see [docs/server-islands.md](docs/server-islands.md)); `client:*` aliases work too |
| `{#defer hold=N}` | Leaves a `.rv-defer-loading` placeholder in the SSR document and swaps the body in after mount; `hold` keeps the placeholder for at least `N` ms |
| `{#await p}…{:then v}…{:catch e}…{/await}` | Server renders the pending branch; the client flips to the resolved value or the error |
| `{#key expr}` | Re-creates the body whenever `expr` changes |
| `{#ifdef web}…{:elif desktop}…{/ifdef}` / `#if web` | Conditional compilation: keeps a branch only on the named targets or families, in template text, script, and style; resolved at compile time. See [docs/conditional-compilation.md](docs/conditional-compilation.md) |
| `{#boundary}…{:fallback}…{/boundary}` | Catches a throw in the subtree and renders the fallback; `$boundaryError()` reads the error |
| `{#snippet name(a, b)}` / `{@render name(x, y)}` | Parameterized fragment, inlined at the call site |
| `{@html expr}` | Trusted-HTML escape hatch (everything else is escaped) |
| `{@const name = expr}` | Template-level binding, visible to later expressions in the same scope |
| `{@debug a, b}` | Logs values at that point in the render without emitting markup |
| `transition:fade` / `in:` / `out:` | Enter/leave transitions; built-ins include fade, slide, fly, zoom, scale, spin, blur, stagger |
| `animate:flip={300}` | FLIP animation for keyed list reorders |
| `bind:value` / `bind:checked` / `bind:group` / `bind:this` / `bind:files` / `bind:clientWidth` / `bind:clientHeight` / `bind:offsetWidth` / `bind:offsetHeight` / `bind:scrollTop` / `bind:scrollLeft` / `bind:innerHTML` / `bind:textContent` | Two-way bindings; `bind:this` captures the element into a `$state` slot, `bind:files` writes a file input's FileList into one (one-way out: the DOM owns the input), `bind:clientWidth` / `bind:clientHeight` / `bind:offsetWidth` / `bind:offsetHeight` mirror an element's measured size through a ResizeObserver (several kinds may share one element), and `bind:scrollTop` / `bind:scrollLeft` keep a scroll position in two-way sync, and `bind:currentTime` / `bind:duration` / `bind:volume` / `bind:muted` / `bind:playbackRate` / `bind:indeterminate` mirror a media or checkbox property, and `bind:innerHTML` / `bind:textContent` own a contenteditable's content |
| `use:action={param}` | Element action with `update` / `destroy`; a reactive parameter re-runs `update` |
| `class:name={expr}` / `style:prop={expr}` | Conditional class/style merged into one reactive attribute |
| `on:event\|modifier` | Any event; modifiers: `preventDefault`, `stopPropagation`, `self`, `once`; `\|window` / `\|document` bind globally |

`export const vitals = true` opts a route into the Web Vitals hook. Keyed `{#each}` reconciles by key so unchanged rows keep their DOM nodes.

## Routing and layouts

<p align="center"><img src="assets/blog-param.png" alt="Parameterized route" width="760"><br><sub>Dynamic path parameters are seeded into state before rendering</sub></p>

Routes come from the file system:

```text
src/pages/
├── _layout.rose
├── _middleware.rose
├── index.rose                  -> /
├── about.rose                  -> /about
├── blog/[id].rose              -> /blog/:id
└── api/hello.rose              -> /api/hello
```

`_layout.rose` wraps child pages through `<slot />`. `<head>` blocks from the layout chain merge with page-first precedence, and component styles are collected into the document at build time.

Dynamic segments render live by default and can be baked:

```rose
<script>
  export const params = { id: ['1', '2', '3'] };
  let id = $state('1');
</script>

<p>current post: {id()}</p>
```

`params` bakes one document per listed value. Unlisted values remain available through live Node.js or Edge rendering.

<div align="center">

![Nested layouts and dynamic fragments in the example app](assets/nested-layout.png)

</div>

## Data and state

`$state` holds browser-updatable state. `$data` holds server-resolved data. Both are serialised into the state snapshot, with different responsibilities.

```rose
<script>
  let query = $state('');
  let posts = $data(async () => {
    const r = await fetch(`/api/posts?q=${encodeURIComponent(query())}`);
    return r.json();
  });
</script>

<input value={query()} on:input={(e) => query(e.target.value)} />
{#each posts().posts as post}
  <article>{post.title}</article>
{/each}
```

`$data` calls are deduplicated within a request and serialised into the first document. Client navigation reruns data functions; it does not issue a separate request to obtain data already shipped with route code.

`refresh()` reruns the current route's `$data` and applies its state patch in place, with no navigation or scroll jump.

Other state helpers:

- `let theme = $persist('light')` persists one state key in browser storage;
- `$setState('key', value)` updates a named signal across component boundaries;
- `$store()` provides server-side shared state for dynamic runtimes;
- `$shared(initial)` shares one reactive store across every island on a page (see [docs/shared-store.md](docs/shared-store.md));
- `$job` / `$dispatch` / `$cron` register and enqueue durable background work, run by the worker in `rosetack serve`/`preview` (see [docs/jobs.md](docs/jobs.md)).
- `$kv(compute, ttl)` memoizes one server computation for a TTL, answering the stale value while a single refresh runs (see [docs/kv.md](docs/kv.md));
- `$seal.seal/unseal` authenticated-encrypts a token that leaves the server, and `$sealCookie`/`$unsealCookie` wrap a cookie (see [docs/seal.md](docs/seal.md)).

The server data layer (`$db`) is a full SQL toolkit over SQLite with no native module: typed tables, transactions, eager-loaded relations (`include`, no N+1), aggregates, `upsert`, literal `contains` search, and a raw `query`/`execute` escape hatch. The `rosetack db` command migrates, inspects (`tables`, `schema`, ad-hoc `query`) and backs up (`dump`/`restore`) a database. See [docs/data-layer.md](docs/data-layer.md).

## Authentication

`$auth` signs sessions with HMAC-SHA256 and writes/reads them through an
HttpOnly cookie (`$auth.signSession` / `verifySession` / `login` /
`logout` / `user` / `requireUser`), keyed on `ROSETACK_AUTH_SECRET` with a
dev temporary-key fallback. See [docs/auth.md](docs/auth.md).

### Content collections

Markdown under `src/content/<collection>/` is scanned at build time and read from any page with zero imports:

```rose
<script>
  const posts = globalThis.__rosetackContent.list('posts');
  const post = globalThis.__rosetackContent.get('posts', 'hello');
</script>

<ul>{#each posts as p}<li>{p.title}</li>{/each}</ul>
<div>{@html post.html}</div>
```

`list` returns `{ slug, ...frontmatter }` (date-descending, optional tag filter), `get` adds rendered `html`, `toc`, reading time and excerpt, and `rss` builds a feed. A collection can opt into a chainable schema at `src/content/<collection>/_schema.ts`:

```ts
import { s } from 'rosetack/content';

export default s.object({
  title: s.string(),
  date: s.string().optional(),
  tags: s.array(s.string()).default([]),
});
```

Every entry is validated at build time - a failure names the file, the field and the reason - and the inferred collection types are written to `src/.rosetack/content.ts`, so `list('posts')` is typed in page scripts. `draft: true` skips an entry and the filename is the slug. See `docs/content.md` for the full API.

<div align="center">

![Browser-persisted state in the example app](assets/persist-demo.png)

</div>

## Interactions and server actions

<p align="center"><img src="assets/sign-route.png" alt="Dynamic interactive page" width="760"><br><sub>Forms, state, and server actions on a dynamic route</sub></p>

Every exported `async function` is a server action. It never enters the client bundle; the browser receives a proxy that calls it by name.

```rose
<script>
  export const store = { likes: 0 };

  export async function like() {
    store.likes += 1;
    return { likes: store.likes };
  }

  let likes = $state(store.likes);
</script>

<button on:click={like}>🌹 {likes()}</button>
```

A click sends one request. The server runs `like()` and returns a state patch; the client applies it to the existing DOM. The page does not reload, the URL does not change, and only nodes subscribed to `likes` update.

Actions can return incremental structures:

- `$append(row)` adds a row;
- `$prepend(row)` inserts a row first;
- `$merge({ ... })` merges a state patch.

Business failures are thrown as `ActionError`:

```rose
<script>
  export async function save(form) {
    const title = String(form.get('title') ?? '').trim();
    if (!title) throw new ActionError('A title is required', 422, 'title');
    return { title };
  }
</script>
```

`$actionError()` reads the error state, and `{#boundary}` contains it locally. A page can export `beforeAction(name, form)` as a per-page guard that vetoes an action.

## Forms and progressive enhancement

<p align="center"><img src="assets/search-route.png" alt="Native form driven search route" width="760"><br><sub>A native GET form still works without JavaScript</sub></p>

Forms and server actions share one server handler:

```rose
<script>
  export const messages = [];

  export async function action(form) {
    const text = String(form.get('text') ?? '').trim();
    if (text) messages.unshift(text);
    return { messages: [...messages] };
  }
</script>

<form method="POST">
  <input name="text" required>
  <button type="submit">send</button>
</form>
```

Without JavaScript, the browser performs a native POST, the server runs `action(form)`, and a full page comes back. With JavaScript, the script intercepts the submit, sends one `fetch`, and adopts the response in place. Both paths share server logic; the client path avoids a document reload.

`<form on:submit={fn}>` is a zero-request client path: the handler stays in the client, updates `$state`, and sends no network request.

## API routes

Files under `src/pages/api/` export HTTP method handlers:

```rose
<script>
  export const prerender = true;

  export function GET() {
    return { hello: 'RoseTack' };
  }

  export async function POST(req) {
    const form = await req.formData();
    return { hello: String(form.get('name') ?? 'world') };
  }
</script>
```

Handlers return a plain object, a standard `Response`, or nothing for `204`. The `/api` namespace is JSON end-to-end: unknown paths produce JSON 404, unsupported methods produce `405` with `Allow`, and no request falls through to the HTML shell.

`prerender = true` bakes the `GET` body into `dist/api/<route>.json`, which the Go binary can serve without Node.js. Dynamic API handlers run on Node.js and Edge.

Server-sent events are a `Response` too: `$sse((sse) => { sse.event('progress', { step: 1 }); })` answers `text/event-stream` with no buffering, a heartbeat, `Last-Event-ID`, and a disconnect signal. The handler can `await` `sse.onClose()` to stay open until the client leaves; every write returns `false` once it is gone.

<div align="center">

![A baked API route returning a JSON response](assets/api-json.png)

</div>

## Streaming SSR and boundaries

<p align="center"><img src="assets/error-boundary.png" alt="500 page rendered by the error boundary" width="760"><br><sub>A failing route is handled while the rest of the site keeps serving</sub></p>

Dynamic routes stream in this order:

```text
document shell -> route content -> state and runtime -> </html>
```

The first byte does not wait for `$data`. Routes known to fail use the buffered path so the status code can still be changed. A page can also export `buffer = true` to opt out explicitly.

Component-level boundaries are template blocks:

```rose
{#boundary}
  <Weather />
{/boundary}
```

A throw inside the boundary replaces only that segment. Route-level errors are handled by `pages/500.rose`; unknown paths use `pages/404.rose`. The same pages are used on the server and during client navigation.

Server islands (`{#island hydrate="server"}` or `<Island server>`) stream a slow server-rendered region after the shell and adopt its markup in place - see [docs/server-islands.md](docs/server-islands.md).

## Zero-JavaScript pages

The compiler analyses the whole chain: page, layouts, and imported components. It marks a route as needing JavaScript if it contains event wiring, a `<form>`, `onMount` / `onCleanup`, `refresh()`, `$action`, `$setState`, or a server action.

A content-only route becomes a zero-JavaScript document automatically: no script tag, no state script, and no hydration runtime. In the example app, `/garden`, `/blog/:id`, `/fresh`, and localised pages are zero-JavaScript documents.

<div align="center">

![A zero-JavaScript content page](assets/zero-js-garden.png)

</div>

Exports override the decision:

```rose
<script>
  export const csr = false;
</script>
```

`csr = false` is an assertion: if anything in the chain needs the client bundle, the build fails and names the reason. `csr = true` forces the runtime.

The build prints a per-route report explaining why each route ships JavaScript. Zero-JavaScript routes are scanned for inline `onclick=`, `javascript:` URLs, `eval`, and browser-only globals, with warnings that prevent a page that looks interactive from silently shipping no runtime.

## Prefetch and navigation

<p align="center"><img src="assets/search-route.png" alt="Dynamic query route" width="760"><br><sub>Query parameters enter the render while navigation can adopt a prefetch</sub></p>

RoseTack prefetches a full render, not just data. Hover, focus, touch, or viewport entry renders the target route in an isolated signal map; a click paints from the cached HTML and closures.

The root layout selects a strategy:

```rose
<script>
  export const prefetch = 'all';
</script>
```

| Value | Behaviour |
|-------|-----------|
| `off` | No prefetch |
| `hover` | Hover, focus, and touch |
| `viewport` | Viewport entry plus browser idle time |
| `all` | Both trigger families |

The pending queue and cache are bounded, oldest entries are evicted first, and a cached entry expires after 30 seconds so a click never paints stale `$data`. `navigator.connection.saveData` or a `2g` / `slow-2g` link disables prefetch. A link, or any ancestor, can opt out with `data-no-prefetch`. `window.__rosetack.prefetch()` reports cache size, pending count, mode, and the network decision.

Client navigation uses `document.startViewTransition` where available. Reduced-motion preferences disable the transition; browsers without the API navigate normally.

## Components, styles, and lifecycle

Components are imported from `.rose` files and compiled separately for server and client:

```rose
<script>
  import Card from '../components/Card.rose';
</script>

<Card title="Rose">
  <p>Content is passed through the slot</p>
</Card>
```

A component `<style>` block is rewritten with a scope attribute and merged into the document at build time:

```rose
<style>
  .card { color: #96274f; }
</style>

<div class="card">Rose</div>
```

`@media` and `@supports` are scoped recursively. `@keyframes` stay global because the animation name is already a namespace.

<div align="center">

![Scoped component styles in the example app](assets/scoped-styles.png)

</div>

Lifecycle helpers:

```rose
<script>
  let tick = $state(0);

  onMount(() => {
    const id = setInterval(() => $setState('tick', tick() + 1), 1000);
    onCleanup(() => clearInterval(id));
  });
</script>
```

`onMount` runs after adoption, navigation, prefetch-cache paint, and action adoption. `onCleanup` runs when a route is disposed or a scope is replaced, preventing timer and subscription leaks.

Props are `export let` declarations; the template reads them as plain identifiers:

```rose
<script>
  export let value: number;
  export let label = 'views';
</script>

<div class="card"><b>{value}</b><span>{label}</span></div>
```

`rosetack check` names only what it can prove. A name that the script declares, a block binds (`{#each … as item}`), a snippet or `{@const}` introduces, or the framework provides is known. So is an attribute a call site passes to a component, and a `<slot prop={…}>` an ancestor layout injects. A spelling one edit away from a known name, or an unbound `on:click={handler}`, is an error (`E-TMPL`, exit 1); an identifier it cannot place is a warning (`W-TMPL`, exit 0) that names the fix instead of failing the build. A component called with a spread (`<Card {...bag}/>`) has no enumerable scope at all, so its template is not name-checked.

## Middleware and request context

<p align="center"><img src="assets/middleware-redirect.png" alt="Middleware redirect headers" width="760"><br><sub>A protected route returns 302 and Location from the production server</sub></p>

`src/pages/_middleware.rose` runs before routing:

```rose
<script>
  export async function handle(request) {
    const { pathname } = new URL(request.url);
    const session = request.headers.get('cookie')?.match(/(?:^;\s*)session=([^;]+)/)?.[1];

    if (pathname === '/admin' && !session) {
      return new Response(null, { status: 302, headers: { location: '/sign' } });
    }

    getContext().user = session ? { name: session } : null;
  }
</script>
```

Returning a `Response` short-circuits the request. Returning nothing continues. `getContext()` values flow into `$data`, server actions, and API handlers. A route that reads context is marked dynamic and never baked, preventing user-specific content from entering static files.

Server helpers include:

- `$cookies(request)` to parse request cookies;
- `$sessionCookie(name, value)` to construct a Set-Cookie value with safe defaults;
- `$store()` for server-side shared state;
- `bestLocale(acceptLanguage)` for language negotiation.

## ISR and caching

`export const revalidate = N` gives a baked route a freshness window:

```rose
<script>
  export const revalidate = 60;
  export const renders = { n: 0 };

  let stamp = $data(async () => {
    renders.n += 1;
    return `render #${renders.n}`;
  });
</script>

<p>this document is {stamp()}</p>
```

Inside the window the file is read from disk. After expiry, the next request immediately returns stale content while a background pass re-renders and replaces the file. A failed revalidation keeps the last good document. The response uses `Cache-Control: public, max-age=0, s-maxage=N, stale-while-revalidate=N, stale-if-error=N` (the browser always revalidates; a shared CDN may cache the whole window) plus an `Age` header. The hot render cache keeps serving the last good page when its refresh fails, too.

On-demand invalidation by tag or path (`revalidateTag`, `revalidatePath`, `POST /__rosetack/revalidate`) is covered in [docs/cache-invalidation.md](docs/cache-invalidation.md): pages declare `export const tags = ['posts', 'post:' + id]`, the build and the ISR/hot caches index path → tags under `dist/.rosetack/cache-index.json`, and one call drops every matching document so its next GET re-renders.

A burst of identical cold requests renders once: the production server coalesces in-flight renders per representation key plus query (never a session-carrying request), every waiter replays the same buffered bytes, failures reject every waiter and clear the slot at once, the 30 s waiter bound is measured from the render's start (`ROSETACK_COALESCE_TIMEOUT_MS`), and a request that saw an invalidation never rides a render started before it. See [docs/request-coalescing.md](docs/request-coalescing.md).

<div align="center">

![ISR document timestamp and background refresh](assets/isr-fresh.png)

</div>

Node servers compute weak ETags for static files and dynamic documents and handle `If-None-Match` and `304`. `Vary` merges `Accept-Encoding` with app-declared dimensions so compressed and localised representations cannot be confused.

The build writes `.br` siblings for text files. The Go binary embeds those bytes and negotiates Brotli, gzip, or raw content without first-request compression.

## Internationalisation

Every JSON file under `src/locales/` is a language:

```json
{
  "about.heading": "This page speaks your language",
  "about.plural": "{count} messages"
}
```

A `[lang]` route segment selects the dictionary:

```rose
<script>
  export const params = { lang: ['en', 'zh'] };
  let lang = $state('en');
</script>

<h1>{$t('about.heading')}</h1>
```

Dictionaries ship with the client route table, so switching language is client-side navigation without another language download. Unknown locales answer 404 rather than rendering fallback strings under a false language.

Numbers, dates, and relative time format through the same locale:

```rose
<script>
  let created = $state('2026-01-02T03:04:05Z');
  function day() { return $date(created(), { dateStyle: 'medium' }); }
</script>

<p>{$num(1234.5)}</p>
<p>{day()}</p>
<p>{$rel(created())}</p>
```

`$num` and `$date` take the `Intl.NumberFormat` / `Intl.DateTimeFormat` options. `$plural(count, { one, other, few, ... })` selects the CLDR plural form for the active locale (a language with `few`/`many` like Polish is honoured), and `$list(items)` joins a list with the locale's conjunction ("a and b", "甲和乙"). `$date` defaults to UTC so the server render and the client resume print the same string; pass `timeZone` to format a specific zone. `$rel` defaults to the current instant and accepts a second reference argument, which keeps tests and SSR deterministic. Native exports freeze a constant `$date`/`$rel` into the same readable string instead of a raw epoch, using en-US (the export has no visitor locale); dynamic values still resolve through the target's own helper. `$slugify(text)` folds accents and collapses punctuation into a URL-safe slug while keeping any-script letters, and `$truncate(text, max)` cuts to at most `max` code points with an ellipsis, never splitting an emoji or a CJK glyph.

<div align="center">

![English and Chinese pages on the same route](assets/i18n-bilingual.png)

</div>

Middleware can negotiate `Accept-Language`:

```rose
const best = bestLocale(request.headers.get('accept-language'));
if (pathname === '/about' && best) {
  return new Response(null, {
    status: 302,
    headers: { location: `/${best}/about`, vary: 'Accept-Language' },
  });
}
```

`bestLocale` returns only a real preference; it does not treat a wildcard as a user choice.

## Security headers

<p align="center"><img src="assets/response-headers.png" alt="CSP and response headers" width="760"><br><sub>Security headers returned by the production server</sub></p>

<p align="center"><img src="assets/security-thorn.png" alt="Strict CSP zero-script page" width="760"><br><sub>A zero-JavaScript page under a per-route CSP</sub></p>

Every document with an inline script needs a CSP that permits those exact bytes. RoseTack computes `sha256` from the bytes actually written, not from a separately maintained template. Tests rehash the served response and verify the policy.

Routes can declare additional headers:

```rose
<script>
  export const headers = {
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    'x-robots-tag': 'noindex',
  };
</script>
```

Framework defaults merge first and route declarations last; names are normalised to lowercase.

The whole app can add or drop a baseline header from `rosetack.config.js`, e.g. to opt into
cross-origin isolation (`SharedArrayBuffer`, high-resolution timers) or to relax HSTS in a
staging deploy. A `null` value removes a baseline header:

```js
export default [];
export const securityHeaders = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'strict-transport-security': null,       // staging over plain HTTP
};
``` Assets do not carry page CSP, while `304` responses keep the same headers.

If a CDN or WAF rewrites documents, a hash can no longer match. Routes can opt into a nonce:

```rose
<script>
  export const csp = { nonce: true };
</script>
```

The route becomes dynamic because a nonce is minted per response. The Node server, Edge adapter, and Go binary read the same build-time header configuration. A CSRF guard checks the origin of state-changing requests before middleware runs. Opt-in middleware factories (`corsMiddleware`, `csrfMiddleware`, `rateLimitMiddleware`) are exported from `rosetack/edge` for `rosetack.config.js` when a project needs CORS headers, signed tokens, or a per-key request budget beyond the per-route `limit`.

## Post-quantum cryptography

`rosetack/pqc` seals application data and signs artifacts with a versioned envelope designed for migration. Three modes share one format:

| mode | KEM | signature |
| --- | --- | --- |
| `classic` | X25519 | Ed25519 |
| `hybrid` | X25519 + ML-KEM-768 | Ed25519 + ML-DSA-65 |
| `pqc` | ML-KEM-768 | ML-DSA-65 |

`classic` reads data written before the migration; `hybrid` keeps a classical and a post-quantum primitive together; `pqc` is the post-migration target. `hybrid` is the default for new keys.

```ts
import { generateKeyPair, publicKey, seal, open, migrateSealed } from 'rosetack/pqc';

const current = generateKeyPair('kem', 'hybrid');
const share = publicKey(current);
const row = seal(JSON.stringify({ sub: 'u_1' }), share);
const payload = JSON.parse(open(row, current).toString());

const next = generateKeyPair('kem', 'pqc');
const rotated = migrateSealed(row, current, next);
```

Envelopes are self-describing JSON (`v`, `type`, `mode`, `alg`, `kid`). The `kid` selects the right key; `open` authenticates the header as AES-GCM AAD and rejects a different key or a tampered tag. Keep `secretKey` out of envelopes and logs.

```ts
const signer = generateKeyPair('sign', 'hybrid');
const signature = sign('release-notes', signer);
verify('release-notes', signature, publicKey(signer)); // true
```

From a deploy script:

```bash
rosetack pqc keygen --kind kem --mode hybrid --out kem.json
rosetack pqc pub --key kem.json --out kem.pub.json
rosetack pqc seal --key kem.pub.json --in payload.bin --out payload.rtpq.json
rosetack pqc open --key kem.json --in payload.rtpq.json --out payload.bin
rosetack pqc migrate --key kem.json --to-key next.pub.json --in payload.rtpq.json --out payload.next.json
```

`migrate` decrypts the old envelope and re-encrypts it under the new key; it never reuses the old KEM ciphertext. A downgrade (`pqc` to `classic`) is refused unless `--allow-downgrade` is explicit. For signatures, verify the old signature first, then re-sign the same bytes.

The module uses the FIPS 203/204 parameter sets and does not change the framework version or the existing HMAC session format. Existing cookies keep working; applications choose when to issue post-quantum envelopes.

## Build modes

`inline` is the default: all routes and the runtime are inlined into every document. `split` emits a stable client entry plus content-hashed route chunks. `sliced` inlines the runtime and current route chain, loading other route chains on demand.

The root layout declares the mode for the whole application:

```rose
<script>
  export const bundle = 'split';
</script>
```

In `split` mode:

- documents reference `/client.js` instead of inlining the whole app;
- each route module becomes a content-hashed chunk;
- navigation and prefetch load the target chunk;
- first load costs extra requests but document size stops growing with route count.

## Runtimes and deployment

| Entry | Use case | Key properties |
|-------|----------|----------------|
| `npm run dev` | Local development | File watching and instant rebuilds |
| `npm run build` | Build artifacts | Prerender, precompress, compute headers |
| `npm run preview` | Preview built output | Production-like file reads |
| `npm run serve` | Node.js production | Clustering, timeouts, graceful shutdown |
| `rosetack/edge` | Edge runtimes | Web-standard `fetch` handler |
| `npm run build:go` | Single binary | Embedded site and precompressed bytes |
| Static hosting | CDN or object storage | Documents, assets, precompressed files only |

`rosetack build [dir] --out <dir>` overrides the deploy directory, which is
`dist/` beside the directory the command ran in. Giving concurrent builds their
own `--out` keeps them from replacing each other's files; `serve` and `preview`
accept the same flag and read from it.

`serve` uses `cluster` to start one worker per CPU, sets request and keep-alive timeouts, limits body size, and drains in-flight requests on shutdown. `server.timeouts` in `rosetack.config.js` (or `ROSETACK_REQUEST_TIMEOUT`, `ROSETACK_HEADERS_TIMEOUT`, `ROSETACK_WRITE_TIMEOUT`, `ROSETACK_KEEP_ALIVE_TIMEOUT`, `ROSETACK_READ_BODY_TIMEOUT`, `ROSETACK_SHUTDOWN_TIMEOUT`) overrides the safe defaults. TLS is `serve --tls --cert <pem> --key <pem>` or `server.https = { cert, key }`; the production server reads `ROSETACK_TLS_CERT` / `ROSETACK_TLS_KEY`.

The same commands run on Bun through its Node compatibility layer (single process, memory data driver), and `serve --preset deno` writes and starts a `Deno.serve` entry. `--preset node|bun|deno` or `runtime: 'node'|'bun'|'deno'` in `rosetack.config.js` selects the preset; the CLI prints the detected runtime. See [docs/runtimes.md](docs/runtimes.md).

The Go binary provides:

- an embedded static site;
- Brotli / gzip negotiation and `304`;
- Prometheus text metrics at `/metrics`, and `/healthz` + `/readyz` probes;
- access logs;
- reverse proxying for dynamic requests.

The Node server (`rosetack serve`) answers the same `/metrics`, `/healthz` and `/readyz`, plus an optional `Server-Timing` header (`ROSETACK_SERVER_TIMING=1`) and a JSON access log (`ROSETACK_LOG_FORMAT=json`); see [docs/observability.md](docs/observability.md).

Set `UPSTREAM` to forward requests the static half cannot answer:

```bash
UPSTREAM=http://dynamic:3000 ./rosetack-server
```

Without `UPSTREAM`, the binary is purely static: `POST` answers `405`, and unbaked API routes answer JSON `404`.

The `deploy/` directory contains Cloudflare, Netlify, Fly.io, Docker Compose, and Kubernetes configurations. Static and dynamic halves can be deployed separately or joined through `UPSTREAM`.

## Plugins and configuration

`rosetack.config.js` plugins operate on raw source before parsing:

```js
export default [
  {
    name: 'thorn',
    capabilities: ['compiler:transform'],
    transform(code, filePath) {
      return code.replaceAll('@thorn', '🌹');
    },
  },
];
```

`transform` can implement macros, template extensions, and conditional inclusion. It may be synchronous or asynchronous; a throw fails the build naming the plugin and file. Plugins may also declare runtime hooks such as `onRequest` and `onResponse`; only plugins with runtime hooks enter the server bundle.

Plugins are least-privilege: they declare `capabilities` (`fs:read`, `fs:write`, `net`, `compiler:transform`, `hooks:build`, `hooks:serve`, `hooks:request`) and the framework only exposes the matching APIs - see [docs/plugin-capabilities.md](docs/plugin-capabilities.md).

Build options live in the same file:

```js
export default {
  i18n: { preload: ['en', 'zh'] },
  brotli: { quality: 10 },
  viewport: 'width=device-width, initial-scale=1, viewport-fit=cover',
};
```

`brotli.quality` defaults to maximum because static files are compressed once; large sites can lower it to reduce build time.

One project can extend one or more base layers (`export const layers = ['../shared-base', { path: './brand', only: ['pages'] }]`): pages, components, layouts, content, `public/` and config merge by relative path with the project winning, compiled as one source tree - see [docs/layers.md](docs/layers.md).

## Compiler diagnostics

<p align="center"><img src="assets/compiler-diagnostics.png" alt="Compiler test output" width="760"><br><sub>Real output from the compiler pipeline tests</sub></p>

Compiler failures are structured:

```json
{
  "code": "E-TEMPLATE",
  "file": "src/pages/index.rose",
  "line": 12,
  "message": "unclosed tag",
  "hint": "close the <div> before the script block"
}
```

`rosetack build --json` emits this structure directly. Plain output prints the same message, hint, a numbered source excerpt, and a `file:line` locator.

| Code | Meaning |
|------|---------|
| `E-IMPORT` | Unresolvable `.rose` import |
| `E-PLUGIN` | A plugin hook threw or used an undeclared capability |
| `E-NODE-ONLY` | A page or component imports a server-only module |
| `E-EXPORT` | Invalid route export value |
| `E-TEMPLATE` | Unclosed tag or invalid slot placement |
| `E-ROUTE` | No pages found |
| `E-INTERNAL` | Installation or internal processing problem |
| `E-UNKNOWN` | Non-compiler error; rerun without `--json` for a stack |

The build also rejects client-bundle name collisions with runtime exports, which would otherwise make the bundle self-reference and fail at render time.

## Devtools and benchmarks

<p align="center"><img src="assets/benchmark-output.png" alt="Performance benchmark output" width="760"><br><sub>An excerpt of the real npm run benchmark output</sub></p>

The browser exposes `window.__rosetack`:

```js
window.__rosetack.state();
window.__rosetack.routes();
window.__rosetack.prefetch();
```

`state()` returns current signal state, `routes()` the patterns this bundle can navigate to, and `prefetch()` the cache size, pending count, mode, network decision, and the cached paths. The `devtools/` directory contains the browser panel resources: it renders all three, read-only, refreshing once a second.

`rosetack dev` also serves a built-in zero-dependency panel at `http://127.0.0.1:<port>/__rosetack/devtools` (or the floating 🌹 button): route verdicts, recent requests, the serialized state, RoseUI op/layout/animation stats, build history and the HMR log, over the existing dev SSE channel - see [docs/devtools.md](docs/devtools.md).

```bash
npm run benchmark
```

The benchmark reports:

- raw and gzip size of the home and zero-JavaScript pages;
- single-core SSR throughput;
- build and render behaviour with many routes and components;
- differences between `inline`, `split`, and `sliced`;
- script-tag counts for zero-JavaScript routes.

Numbers should be reproduced on the target machine; they are measurements, not promises.

## Export to native runtimes

`rosetack export <target>` compiles the same `.rose` pages to native projects. The
native widget mappings cover the common surface, and every dropped declaration is
named in the export warnings.

The written tree is audited too: a page that calls a `rose*` helper no kit file or
module in that export defines (`roseToastt` for `roseToast`) is named in the
warnings, with the near-miss suggestion — that call compiles as `.rose` source and
fails as Kotlin, Swift or C#, so silence there would be a broken build discovered
by the compiler of another language.

For a DOM/CSS-heavy app that needs the browser rendering exactly, Android, Xcode,
Flutter, ArkTS, WPF, Python, Java, and C++ also accept `--webview`: the built site is staged
into the native app and opened in the platform WebView, while the native project
keeps its icon, manifest, permissions, signing, and API bridge. This is the
pixel-faithful route, not a re-drawing of the page in native widgets.

```bash
rosetack export android --webview --api https://api.example.com
rosetack export xcode   --webview --api https://api.example.com
rosetack export flutter --webview --api https://api.example.com
rosetack export arkts   --webview --api https://api.example.com
rosetack export dotnet  --webview --api https://api.example.com
rosetack export python  --webview --api https://api.example.com
rosetack export java    --webview --api https://api.example.com
rosetack export cpp     --webview --api https://api.example.com
```

`rosetack export java`, `python`, `dotnet`, and `cpp` end by naming the `--webview`
escape hatch when they emitted the native widget tree; the flag is never guessed
for you. The Xcode hybrid saves downloads into the app's `Documents/Downloads`
and enables file sharing, so a downloaded file is visible in Files. The WPF shell uses WebView2 over a virtual `https://app.rosetack.local` origin;
the Python shell starts a loopback HTTP server and opens pywebview. Java follows
the Python shape with a loopback `HttpServer` and a JavaFX WebView, and the site
is served from the jar; its file inputs open a native picker and receive real
`File` objects, its download links open a native Save dialog, including blob
URLs, and `target="_blank"` / `window.open` go to the system browser. Both
JavaFX and Qt bind F5 reload, Alt+Left/Right history, and Ctrl +/-/0 zoom, so the
hybrid reads as a desktop app rather than a page in a frame. C++ uses Qt WebEngine
and compiles the site into the binary through `resources.qrc` under a secure
`rosetack://app` origin; the Qt page implements `chooseFiles` for real file
inputs, `downloadRequested` for a native Save dialog, and a popup page that
forwards `window.open` to the system browser. All four keep the SPA router's real
origin semantics and accept `--route=/path` for a deep start.

### Files in a desktop shell

The desktop shells answer the `fs-*` capabilities with a reason for a failure -
`{ error: 'notfound' | 'permission' | 'outside-root' | 'io' }` - and
`rosetack/workspace` turns those into the errors the File System Access API
names, so an app can act on the difference instead of testing for a falsy value:

```ts
import { workspaceFS } from 'rosetack/workspace';
const ws = workspaceFS();

try { const text = await ws.read('/notes/a.md'); }
catch (err) {
  if (err.name === 'NotFoundError') return create('/notes/a.md');
  if (err.name === 'NotAllowedError') return reauthorize();  // permission lost, or outside the root
  throw err;
}
```

`read`, `list`, `stat`, `exists`, `write`, `mkdir`, `rename`, `remove`,
`pickDirectory` and `pickFile` are the whole surface; a target without a file
system answers `NotSupportedError`, never an empty file, and `exists` answers
false only for "not there" - a refused stat throws. See
[docs/workspace.md](docs/workspace.md).

## RoseUI display-list engine

<p align="center"><img src="assets/roseui-typography.png" alt="RoseUI typography scale" width="760"><br><sub>1 - Typography: the six-step ramp, specimen texts at real size</sub></p>
<p align="center"><img src="assets/roseui-palette.png" alt="RoseUI palette" width="760"><br><sub>2 - Palette: 16 colour slots with their hex values</sub></p>
<p align="center"><img src="assets/roseui-buttons.png" alt="RoseUI button variants" width="760"><br><sub>3 - Buttons: 8 variants x 5 states, one glance per row</sub></p>
<p align="center"><img src="assets/roseui-inputs.png" alt="RoseUI inputs and selection" width="760"><br><sub>4 - Inputs and selection: fields, switches, sliders, progress, tabs</sub></p>
<p align="center"><img src="assets/roseui-data.png" alt="RoseUI data display" width="760"><br><sub>5 - Data display: chart, table, badges, avatars, icons, image, divider</sub></p>
<p align="center"><img src="assets/roseui-containers.png" alt="RoseUI containers and layout" width="760"><br><sub>6 - Containers and layout: row, column, stack, grid, list, card, scaffold, app bar, menu, dialog</sub></p>
<p align="center"><img src="assets/roseui-feedback.png" alt="RoseUI feedback and overlay" width="760"><br><sub>7 - Feedback and overlay: tooltip, menu, dialog</sub></p>

RoseUI is an additional subsystem in the repository: a unified display-list engine. It compiles 28 widgets, 16 colour slots, and 5 widget states into one binary frame format, decoded by each target shell.

Supported targets include web, Android, iOS, macOS, Linux, Windows, HarmonyOS, HarmonyOS PC, WeChat / Alipay / QQ mini programs, and generic desktop. The showcase compiles at multiple breakpoints; wide screens place state rows side by side and narrow screens reflow them, with byte-identical interaction and scroll frames.

```bash
npm run roseui -- --scene showcase --target web --out .roseui --json
npm run roseui -- --scene showcase --target all --out .roseui --json
```

| Option | Description |
|--------|-------------|
| `--theme light\|dark\|harmony` | Select the theme |
| `--target <target>\|all` | Select an output target |
| `--width <px>` / `--height <px>` | Select the primary frame width / set the nominal frame height (breakpoints are fixed) |
| `--scene showcase\|gallery` | Select the preview scene |
| `--build` | Continue to native builds when SDKs are available |

RoseUI does not replace the web page core. It solves a separate problem: one widget definition rendered consistently across many self-painted targets. Long lists can be windowed with fixed rows or variable heights measured once and cached across frames; see [docs/roseui-windowing.md](docs/roseui-windowing.md).

## Quick start

```bash
npm ci
npm run dev
```

Open the local address printed by the dev server to see the example app.

```bash
npm run build
npm run preview
npm run serve
```

Common commands:

| Command | Purpose |
|---------|---------|
| `npm run dev` | Dev server with rebuilds |
| `npm run build` | Build the example app |
| `npm run preview` | Preview built output |
| `npm run serve` | Run built output in production mode |
| `npm run build:go` | Build the Go single binary |
| `npm run roseui` | Generate RoseUI scenes and shells |
| `npm run benchmark` | Run size and throughput benchmarks |
| `npm run test:all` | Run all test suites |
| `rosetack fmt` | Conservatively format `.rose` files ([docs](docs/fmt.md)) |
| `rosetack doc` | Generate API docs for pages, components and the runtime ([docs](docs/doc-command.md)) |
| `rosetack routes` | Print each route's compiled render mode, flags and cache tags; `--json` for machine output, `--diff` as a CI gate ([docs](docs/cli-routes.md)) |
| `rosetack check` | Type-check page/component scripts against the project's own TypeScript, and flag template identifiers nothing declares; `--strict` makes an unproven name fail, `--baseline` suppresses a recorded backlog so CI fails only on new findings ([docs](docs/check.md)) |
| `rosetack a11y` | Static accessibility audit of `.rose` templates: missing alt/title/lang, duplicate ids, positive tabindex, unlabelled input/select/textarea fields, empty buttons and links; `--built` audits rendered `dist/*.html`, `--baseline` ratchets existing findings, `--sarif` feeds code scanning, `--strict` gates CI ([docs](docs/a11y.md)) |
| `rosetack doctor` | Probe the toolchain and project health (routes, config, cache, a11y warnings); `--json` for machine output, `--strict` fails on missing tools ([docs](docs/doctor.md)) |

## Repository layout

```text
rosetack/
├── example/                    # example app
│   ├── public/                 # static assets
│   ├── src/pages/              # routes, layouts, middleware, API handlers
│   └── src/components/         # reusable components
├── src/compiler/               # compiler, route analysis, diagnostics
├── src/cli/                    # dev / build / preview / serve / export
├── src/runtime/                # client signals, DOM binding, resume logic
├── src/roseui/                 # self-painted display-list engine and shells
├── src/pqc/                    # post-quantum envelopes, signatures, migration
├── deploy/                     # Cloudflare, Netlify, Fly, Docker, K8s
├── devtools/                   # browser debugging panel
├── tests/                      # compiler, client, CLI, edge, Go, end-to-end
├── go.mod / main.go            # Go single-binary server
└── example/rosetack.config.js    # plugin and build configuration
```

## Tests

<p align="center"><img src="assets/test-output.png" alt="Test output" width="760"><br><sub>An excerpt of the real client pipeline test output</sub></p>

```bash
npm test
npm run test:all
npm run test:cli
npm run test:e2e
npm run test:edge
npm run test:server
npm run test:go
npm run test:roseui
npm run test:roseui:runtime
npm run test:pqc
npm run test:pwa
```

`test:all` runs build, client, CLI, export, edge, Go, pack, resilience, dev ALS, RoseUI, and post-quantum suites in sequence, stopping on the first failure. Each suite starts its own servers and temp directories so shared state cannot hide a problem.

## License

MIT. See [LICENSE](LICENSE).
