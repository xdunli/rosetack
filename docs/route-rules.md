# Route rules

Route rules are the per-route rendering strategy: whether a path streams,
renders live, bakes to a file, revalidates, ships without JavaScript, or
answers a redirect. The same rule can also carry response `headers` and cache
`tags`.

## Declaring rules

Two places, one vocabulary.

`rosetack.config.js` (an ordered array, first match wins):

```js
export const routeRules = [
  { pattern: '/docs/**', render: 'stream', headers: { 'x-section': 'docs' } },
  { pattern: '/blog/:slug', render: 'isr', cache: { maxAge: 60, tags: ['blog'] } },
  { pattern: '/old', redirect: { to: '/new', status: 302 } },
  { pattern: '/rss.xml', render: 'ssg' },
];
```

A page can override the mode for itself:

```rose
<script>
  export const render = 'buffered';
</script>
```

`render` accepts `'ssr' | 'ssg' | 'isr' | 'stream' | 'buffered' | 'csp' | 'zero-js'`.

## The modes

| mode | meaning |
| --- | --- |
| `ssr` | Render live; may stream unless buffered. With `cache.maxAge` the render is memoized for that many seconds. |
| `ssg` | Bake at build time, serve the file from disk. No per-request state. |
| `isr` | Bake at build time and revalidate in the background after `cache.maxAge` (default 60s) when the file is stale. |
| `stream` | Force the streaming path (shell first, content after). |
| `buffered` | Force the buffered path: the status and headers are decided before the body, so `redirect()`/`notFound()` and response hooks work. |
| `csp` | Per-request nonce policy; the route is dynamic and never baked. |
| `zero-js` | The document ships HTML + CSS only: no runtime, no state script. |

## Patterns and precedence

A rule pattern is a glob or a dynamic pattern:

- an exact string matches that path (`/rss.xml`);
- `:name` matches one segment (`/blog/:slug`);
- `*name` matches the rest of the path (`/files/*rest`);
- `**` / `*` in a plain glob match any run of segments (`/docs/**`).

Rules are tried in declaration order and the **first matching rule** wins.
The page's own `export const render` outranks every config rule for that
page's mode; the rule's `headers`, `cache` and `redirect` still apply, with
page-declared headers merged last (the page wins a header collision).

## Headers, cache and redirect

- `headers` are merged into the route's response headers (and baked into
  `dist/headers.json`, so the production server, the Go binary and the edge
  adapter all send them).
- `cache.maxAge` becomes `Cache-Control: public, max-age=N` on live routes,
  the ISR window on `isr`, and the render-memo TTL on `ssr`.
- `cache.tags` are emitted as `$cacheTag(...)` inside the render, so every
  host indexes the document under those tags exactly like
  `export const tags` - `revalidateTag('blog')` then drops it.
- `redirect` (`'/new'` or `{ to, status }`, default 308) answers before the
  render runs. A middleware response and a `redirect()` thrown during the
  render still win: they are the app's own decisions, the rule is a
  config-level default.

## Conflicts are errors

A rule that cannot be honoured fails the build with `E-ROUTE-RULES`
(`E-CONFIG-ROUTE` for a malformed config entry) instead of silently winning:

- `render = 'ssr'` (or `stream`/`buffered`/`csp`) on a route that asserts
  `export const prerender = true` or declares `revalidate`;
- `render = 'ssg'`/`'isr'` on a route with per-request state (`getContext()`,
  `$store()`, `$query()`, `$db`, `csp.nonce`, `buffer = true`, or
  `redirect()`/`notFound()`);
- `zero-js` on a route whose chain needs the client bundle (or `csr = true`);
- any mode that disagrees with `csr = false`, `buffer = true`,
  `csp = { nonce: true }`, or `stream` on a control-signal route.

## Tests

```bash
npm run test:route-rules
```

The suite covers every mode's compiled route class and real preview-server
behaviour (baked SSG files, live SSR headers and indexed tags, streaming,
redirects, zero-JS documents), pattern matching, page-over-rule precedence,
each conflict error, and a rule-free app whose behaviour is unchanged.
