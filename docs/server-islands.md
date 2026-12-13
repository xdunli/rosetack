# Server Islands

A server island is a region whose **content is server data**. Its placeholder
ships with the page immediately; the content is rendered on the server once the
data is ready, appended to the document, and adopted into the placeholder by the
client. No second render, no virtual DOM, no hydration - the server's nodes are
moved into place and wired where they stand.

```rose
{#island name="price" hydrate="server" props={{ sku: id() }} fallback="loading…"}
  <Price sku={$island().sku} />
{/island}
```

The element spelling is the same construct:

```rose
<Island server name="price" props={{ sku: id() }} fallback="loading…">
  <Price sku={$island().sku} />
</Island>
```

## Why

A page's shell should not wait for its slowest data source. A plain `$data`
render holds the whole document until it resolves. A server island lets the rest
of the page paint - and stream - while the island's own server render finishes.

The mechanism is the existing streaming path plus one adoption step:

1. The page render writes `<div data-rv-island-hydrate="server" …>` with the
   fallback text and queues the island body.
2. `renderPageStream` flushes the shell and the page HTML, **then** runs the
   island bodies in declaration order, each as its own chunk:
   `<template data-rv-island-content="1">…</template>`.
3. The client bootstrap sees the placeholder. When the template is already in
   the document it adopts its `DocumentFragment` immediately; when it has not
   arrived yet, a `MutationObserver` adopts it the moment it lands.

The island body compiles to **its own close list** (`[data-rv-island-body]`
names it), so its marker indices are local to the island and identical on the
server and client. Adoption moves the server's nodes - the wrapper is the same
element before and after boot, focus and iframes survive - then `wire()` binds
the island's existing DOM to the closures the client minted.

## Props

`props` is an expression:

- **Compile time.** A props expression that can only produce non-JSON data
  (an arrow function, `new X()`, `undefined`, `Symbol`, `BigInt`, `NaN`,
  `Infinity`) is a build error naming the rule. `props={{ sku: id() }}` is
  fine: `id()` is validated at render time, not guessed at compile time.
- **Render time.** The value is deep-checked against JSON data. Functions,
  class instances, `Date`, `Map`, `Set`, cycles and `undefined` are rejected;
  the island's error fallback ships instead of the page failing.
- **Client.** The serialized JSON rides the wrapper as
  `data-rv-island-props`. `$island()` returns it inside the island body, and on
  the server it returns the same value the page passed.

```rose
<script>
  let post = $data(async () => db.post(id()));
</script>
<Island server props={{ title: post().title, tags: post().tags }}>
  <h2>{$island().title}</h2>
  <ul>{#each $island().tags as tag}<li>{tag}</li>{/each}</ul>
</Island>
```

## Errors

An island's data source throwing is **contained**: the island's placeholder is
replaced by its fallback (`fallback="…"`, escaped text; a default
`This section failed to render.` when absent), the island is marked
`data-rv-island-error="1"`, and the rest of the page completes with its normal
status. This is deliberate: the page is still a valid document. In dev
(`rosetack_DEV=1`) the island's error fallback also carries the message.

A page whose `$data` outside every island throws still takes the normal route
error path (`pages/500.rose` or the in-band streaming error).

## Delivery modes

The same island renders correctly on every host:

| Host | Mode | What the document carries |
|------|------|---------------------------|
| `renderPageStream` | `stream` | placeholder, then one `<template>` per island before the client tag |
| `renderPage`, prerender, bake | `buffer` | the rendered content inline in the wrapper, marked `data-rv-island-ready="1"` |
| A zero-JS route (`csr = false`) | `buffer` | content inline; no client exists to adopt a template, so none is streamed |
| Non-web export (mini program, Flutter, Python, desktop) | buffered markup | the `<Island>` body is unwrapped and rendered as plain markup |

A client island on a page that navigates client-side paints the island's body
once (the client entry renders the same body for its own close list); there is
no `$data` re-run on the client.

A server island can contain another server island. The outer body queues the
inner one while it renders, so its `<template>` is streamed after the outer
one's; the client adopts the outer content first and then the inner wrapper it
brought with it. The same wrapper/placeholder pair is used at every level.

## Zero-JS

A **pure** server island - a page with no event wiring, no `onMount`, no other
client evidence - stays a zero-JavaScript document: no bundle, no state script,
no service worker registration. Its island content resolves inline, because
there is no client to adopt a streamed template. Adding any ordinary client
island to the same page turns the streamed form back on.

## Sharing a page with normal islands

Server islands and client islands coexist. A normal island keeps its own
`data-rv-island-hydrate` schedule (`visible`, `idle`, `media`, `only`); only a
server island carries `hydrate="server"`. The server island's content never
re-enters the client island machinery.

## Testing

`tests/test-server-islands.ts` covers chunk order, adoption node identity, island
order, nested islands, error fallback containment, pure-server zero script output,
the non-web buffered degradation, mixing with a normal island, buffered renders,
and the props rules.

```bash
npx tsx tests/test-server-islands.ts   # or: npm run test:server-islands
```