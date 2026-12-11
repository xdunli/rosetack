# Partial prerendering (PPR)

A `ppr` page has two halves with two different clocks:

- the **static shell** - everything that depends only on the build (chrome,
  headings, copy, layout) - is rendered once, at build time, and shipped as
  bytes;
- the **dynamic holes** - anything that depends on the request (`$data`,
  `getContext()`, `$query`, a request-scoped `$store`) - render per request.

The shell is on disk before the first visitor arrives, so the first byte is a
file read. Only the holes are evaluated per request, and their HTML fills the
shell's placeholders. The client needs nothing new: the hole is wrapped in the
framework's existing `⟦i:N⟧` / `⟦m:N⟧` adoption markers, so `wire()` adopts the
server's nodes in place exactly like any `{#if}` block.

## Opting in

Per page:

```rose
<script>
  export const ppr = true;
  let posts = $data(async () => getContext().db.posts.list());
</script>

<header><h1>Blog</h1></header>   <!-- shell: baked once -->
<ul>
  {#each posts() as post}
    <li>{post.title}</li>
  {/each}
</ul>
```

Or per route rule, for every page under a pattern:

```js
export const routeRules = [
  { pattern: '/blog/**', ppr: true },
  { pattern: '/marketing', ppr: true, render: 'zero-js' },
];
```

## What is a hole

The compiler's rule is conservative and static: it looks for a request read -
`$data(...)`, `getContext(...)`, `$query(...)`, `$cookies(...)`, `$isLocal(...)`,
a page-level `$store(...)` - and marks the nearest **block** around it (an
element, an imported component, an `{#if}`/`{#each}` block) as a hole. A block
that reads request data anywhere becomes a hole whole; a static element only
gets the dynamic child wrapped. The block is what the per-request renderer
skips around, so it is the natural unit.

Anything the analysis cannot localise makes the page fall back:

- a request read in a raw `<style>`/`<script>` block inside the template;
- a request read in the page's `<head>` (there is no head-hole mechanism);
- a request read in a **layout** the page uses (the layout wraps every render,
  and its chrome would otherwise bake one visitor's values);
- markup the splitter cannot pair safely.

A fallback page is **plain SSR** - never a wrong document - and the build prints
one warning naming the route and the reason. `pprFallbacks` in the server
bundle lists every such route.

Inside the page, `{#ppr}...{/ppr}` marks a hole explicitly. Explicit holes are
always kept (they also work without `ppr`, where they render inline), which is
the escape hatch when the automatic analysis is too coarse:

```rose
{#ppr}
  <aside>{getContext().user.name}</aside>
{/ppr}
```

## Build output

`rosetack build` writes the shell to `dist/<route>/index.html` with one
`<!--⟦ppr⟧-->` placeholder per hole, plus a sibling
`dist/<route>/index.html.ppr.json`:

```json
{ "ppr": 1, "holes": 2 }
```

The manifest is the safety boundary. A host only fills a document that has a
manifest; a document without one is an ordinary baked page. A manifest whose
hole count disagrees with the placeholders on disk (a stale build) is refused
and the route falls back to a complete render instead of serving a half-filled
page. `prerenderSkipRoutes` still lists a ppr route (its dynamic half is
per-request), while `pprRoutes` names it for the build pass and the servers.

Request handlers (preview, `serve`, the edge adapter) stream the shell's static
segments, render only the holes through `renderPprFill`, splice each hole's
HTML into its placeholder, and replace the shell's build-time state script with
the request's state. The initial document therefore paints as soon as the shell
bytes go out; the holes follow.

## Interaction with the other modes

| combination | result |
| --- | --- |
| `ppr` + `ssg` | build error (`E-ROUTE-RULES`): ssg bakes the whole document, ppr renders its holes per request. |
| `ppr` + `zero-js` | allowed: the holes are plain HTML, the document ships no script. |
| `ppr` + `isr`/`revalidate` | allowed, but the revalidation window does not apply to the holes (they are already fresh); the shell's static bytes may re-bake on the normal ISR clock. |
| `ppr` + `stream`/`buffered`/`csp` | allowed; the ppr fill is itself a streaming response, so the shell is the first flush. |
| `ppr` + `csrf`/`nonce` | not supported: a per-request nonce cannot be baked into a shared shell. The build leaves the route dynamic (its `csp.nonce` already forces SSR). |

A ppr route never publishes a `cache-control: max-age`: the document's body
differs per request. `dist/headers.json` carries only the app's own headers for
it.

## Limits, stated plainly

- The hole granularity is the nearest block: a page with a dynamic read
  directly at its template's top level (outside any element or block) falls
  back to plain SSR. Wrap it in `{#ppr}` to opt in explicitly.
- A request read inside a **component** makes every usage of that component a
  hole (the component's own template is inspected, transitively).
- The static half's state script carries the build-time state; the request's
  state replaces it in the served document, so `resumeState()` sees the
  request-time values.
- PPR changes *when* work happens, not *what* renders: every hole is the same
  render function it would have been, so `$data` memoization, error boundaries
  and actions behave exactly as before.

## Tests

```bash
npm run test:ppr
```

The suite proves: the baked shell contains the static chrome and a placeholder
but no request data; the request path fills the shell and serves it; the second
request re-renders only the hole (the static stamp stays the build's); the
fallback route serves plain SSR with exactly one build warning; `ppr + ssg`
fails; `ppr + zero-js` builds a script-free document; and two visitors' holes
never share a render.