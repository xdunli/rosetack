# On-demand cache invalidation

`export const revalidate = N` keeps a baked route fresh on a timer. A page whose
content changes because *something else* changed (a post was edited, a product
went out of stock) needs the other half: invalidate it **now**, by tag or by
path, and let the next request rebuild it.

## Declaring tags

A page (or a layout/component in its render chain) declares the tags its
document depends on:

```rose
<script>
  export const revalidate = 60;
  export const params = { id: ['1', '2'] };
  export const tags = ['posts', 'post:' + id];

  let id = $state('1');
</script>

<h1>Post {id()}</h1>
```

`tags` is not a module constant: it is evaluated **inside the render**, after
the route params and `$data` declarations exist, so `'post:' + id` produces
`post:1` for `/posts/1` and `post:2` for `/posts/2`. The expression may read
`$state`, `$data` and route params like any template expression.

App code can add a tag at runtime instead:

```rose
<script>
  $cacheTag('posts');
  $cacheTag('post:' + id);
</script>
```

`$cacheTag()` works in a page, a component, a layout, a `$data` body or
middleware. Every call lands on the request's context bag, and the writer of
the cached bytes reads that bag back when it stores the document.

## The index

Every cached document is indexed as **path → tags**:

- `dist/.rosetack/cache-index.json` for the Node servers and the build;
- written by the build's prerender pass, by the ISR background re-render, and
  by the production server's hot-cache fill;
- keyed by one canonical pathname (decoded, no query, no trailing slash), so
  `/posts/1/`, `/posts/1?from=x` and `/posts/1` name the same entry.

```json
{
  "version": 1,
  "epoch": 7,
  "entries": {
    "/posts/1": { "tags": ["posts", "post:1"], "updatedAt": 1730000000000 }
  }
}
```

The file is build output: do not edit it by hand. A full build resets it and
indexes the routes it bakes; a dev build keeps the runtime entries. The Node
servers and the Go binary refuse to serve it as a static asset.

## `revalidateTag` and `revalidatePath`

Both are server-only runtime helpers, callable from a `$action`, an API route,
middleware, or any server code in the same process:

```rose
<script>
  export async function save(form) {
    await db.posts.update(form.get('id'), { title: form.get('title') });
    revalidateTag('posts');                       // every page tagged posts
    revalidateTag('post:', { prefix: true });     // every post:<id>
    revalidatePath('/posts/1');                   // one exact document
    revalidatePath('/blog', { prefix: true });    // /blog and everything below
  }
</script>
```

Semantics:

| call | matches |
| --- | --- |
| `revalidateTag('posts')` | tags exactly equal to `posts` |
| `revalidateTag('post:', { prefix: true })` | tags starting with `post:` |
| `revalidatePath('/posts/1')` | the pathname `/posts/1` |
| `revalidatePath('/blog', { prefix: true })` | `/blog` and paths below `/blog/` |

Exact match is the default; prefix is always opt-in. A path prefix matches on
path **segments** (`/blog` covers `/blog/x`, never `/blogroll`).

What an invalidation does, in order:

1. moves the index **epoch**;
2. deletes the path's ISR files (`<path>/index.html`, the flat `<path>.html`
   form, their `.br`/`.gz` siblings and the baked state JSON);
3. drops the matching in-memory hot-cache entries and the render memo;
4. persists the index without the invalidated paths.

The next GET re-renders. If the route has a `revalidate` window, that render
also re-bakes the ISR file, so the request after it is a disk HIT again.

An **unknown tag** returns `0` and changes nothing: the epoch does not move,
no file is deleted, the index is untouched. `revalidatePath` on a path that was
never cached still clears any stale in-memory copy and is safe to call.

### Concurrency

Renders overlap with invalidations. A render that started before the
invalidation holds the old epoch; when it tries to write its bytes back (hot
cache fill, ISR background re-render, tag record), the epoch check refuses it.
The pre-invalidation bytes can therefore never overwrite the invalidation, and
a stale render does not re-index a path that was just dropped.

`serve` runs one process per CPU. The worker that answers the invalidation
persists the index and tells the cluster primary, which relays the message;
each sibling reloads the index (its newer epoch is authoritative) and drops its
in-memory copies. A second process that reads the index after the invalidation
also adopts the new epoch.

## HTTP endpoint

`POST /__rosetack/revalidate` is enabled when `rosetack_REVALIDATE_TOKEN` is
set, and always requires the token in `x-rosetack-token`:

```bash
curl -X POST https://example.com/__rosetack/revalidate \
  -H 'content-type: application/json' \
  -H "x-rosetack-token: $rosetack_REVALIDATE_TOKEN" \
  -d '{"tag":"posts"}'
```

Accepted bodies:

```json
{ "all": true }
{ "tag": "posts" }
{ "tag": "post:", "prefix": true }
{ "tags": ["posts", "home"] }
{ "path": "/posts/1" }
{ "paths": ["/posts/1", "/posts/2"] }
{ "path": "/blog", "prefix": true }
```

Responses:

- `200` `{ "revalidated": true, "scope": "tag" | "path" | "all", "tags": [...], "paths": [...], "dropped": N }`
- `403` `{ "error": "invalid token" }`
- `404` when no token is configured (the endpoint does not exist)
- `400` for an unparsable body

`dropped` counts the ISR files (including their compressed siblings) and hot
entries that were removed. `all: true` clears every indexed path, the hot cache
and the render memo even when the index is empty.

## A failed refresh keeps the page

Both cache layers serve the last good page while a refresh runs, and keep it
when that refresh fails: the ISR file stays until a render replaces it, and the
hot render cache holds its entry for a short retry window instead of deleting it.
A downstream outage therefore degrades to slightly stale pages, not to a 500 for
every visitor of a warming route.

## Tests

```bash
npm run test:revalidate
```

The suite covers tag and path invalidation, prefix semantics, build-time and
runtime indexing, ISR deletion and re-bake, hot-cache invalidation, token
authentication, unknown tags with no side effects, persistence across
processes, and the epoch guard that refuses a write-back from a render that
straddled an invalidation.
