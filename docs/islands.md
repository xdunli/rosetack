# Islands

An island is a region of a page that wires on its own. Everything around it
stays static HTML with no reactive markers; the island's subtree keeps its
markers and is bound by a scoped `wire()` call. That is the whole point in a
zero-hydration framework: there is no hydration pass, no re-render and no
virtual DOM - the island's existing server DOM is adopted, and only its
closures are created.

```rose
{#island name="comments"}
  <Comments post={id()} />
{/island}
```

The block compiles to a `data-rv-island` wrapper. Content outside every island
on the same template compiles to plain concatenation
(`effMarkers = markers && (!islandsMode || islandDepth > 0)`), so a static
paragraph costs zero client bytes.

## Modes

`hydrate` (or the Astro-style `client:*` aliases) decides when the island's
JavaScript runs:

| Directive | When the island wires |
|-----------|-----------------------|
| *(none)* | Immediately on adoption |
| `hydrate="visible"` / `client:visible` | When an `IntersectionObserver` reports it visible; immediate when the API is missing |
| `hydrate="idle"` / `client:idle` | In `requestIdleCallback`; immediate when the API is missing |
| `hydrate="media" media="(max-width: 600px)"` / `client:media="..."` | The first time the media query matches; never before |
| `hydrate="only"` / `client:only` | Immediately, mounting the body on the client (no SSR body) |
| `hydrate="server"` / `<Island server>` | Server-rendered content, buffered or streamed after the page shell - see [server-islands.md](server-islands.md) |

The SSR document always contains the island's static markup for `visible`,
`idle` and `media`: the content is visible, only its JS is deferred. An
unmatched media island therefore loads **zero JavaScript**: its markers and
event attributes are left untouched until the query matches.

### client:media

```rose
{#island name="mobile-nav" hydrate="media" media="(max-width: 600px)"}
  <MobileNav />
{/island}
```

The runtime calls `matchMedia(query)`. A matching query wires immediately; an
unmatched one subscribes to the `change` event, wires on the first match and
then removes the listener. Pending listeners are cleaned up by
`resetEffects()` on navigation. If `matchMedia` does not exist the island wires
immediately (progressive enhancement), like `visible`/`idle` without their
APIs.

### client:only

```rose
{#island name="chart" hydrate="only" fallback="The chart needs JavaScript"}
  <Chart data={rows()} />
{/island}
```

An `only` island has **no server-rendered body**. The SSR document carries:

```html
<div data-rv-island="chart" data-rv-island-hydrate="only" data-rv-island-body="0">
  <noscript>The chart needs JavaScript</noscript>
</div>
```

The body is compiled into a closure registered on the render's close list; on
the client `wire()` mounts it into the wrapper, then wires it. `fallback`
(alias `noscript`) is escaped text shown when JavaScript is off; it defaults to
empty. The page still ships the bundle because `onlyIsland(...)` counts as
client evidence, even when the island has no event handlers.

## Combining directives

Precedence is explicit and documented: **server > only > media > visible > idle**.
A server island is server data by definition, so it outranks every hydration
schedule. A media query present in any spelling (`media=` or `client:media=`)
means media gating, so `hydrate="visible" media="..."` is media. `client:only`
with `client:visible` is `only` (the body never reaches SSR anyway). Unknown
modes are compile errors, and `hydrate="media"` without a query is a compile
error naming the fix - never a silently immediate island.

## Testing

`tests/test-client.ts` covers adoption, media gating (an unmatched island's
click is inert; the first match wires it and disconnects) and `only` mounting
with a noscript fallback. `tests/test-island-content.ts` covers the compile
errors, the precedence, and island output across three export targets.
`tests/test-server-islands.ts` covers the server-island streaming, adoption and
degradation contract. `docs/zero-hydration.md` (sections 2.7 and 4.6) has the
marker-level details.
