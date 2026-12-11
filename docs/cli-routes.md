# `rosetack routes`

Prints what the last build decided for every route. The facts come from
`.rosetack-build/routes.json` (written by the build) and, when `dist/server.js`
is present, from the compiled route classes the server actually uses — so the
table can never disagree with what a request does.

```sh
rosetack routes [dir]            # human table
rosetack routes [dir] --json     # machine-readable, one document
rosetack routes [dir] --diff f   # compare with a saved --json (or - for stdin)
```

## Columns

| column | meaning |
|---|---|
| `MODE` | the compiled render strategy: `ssr`, `ssg`, `isr`, `stream`, `buffered`, `csp`, `zero-js`, or `api`. A page-level `export const render` or a matching `routeRules` entry wins; otherwise a baked document is `ssg`, a route that ships no runtime is `zero-js`, and the rest render live. |
| `PATTERN` | the route pattern (`/blog/:id`). |
| `FILE` | the source `.rose` file, relative to the project root. |
| `FLAGS` | `api` / `csr` / `zero-JS`, the chain's JS bytes, `baked` or `params:…` or `dynamic`, `revalidate:N s`, a rate limit, `layer:…` for a page from a base layer, and `tags:…` for the cache tags the route declares. |

## JSON fields

Each entry carries: `pattern`, `routePath`, `file`, `layer`, `renderMode`,
`isApi`, `isNoJs`, `isBuffered`, `canStream`, `prerender`, `revalidate`,
`headers`, `cacheTags`, plus the manifest's `mode` (bundle), `csr`, `jsBytes`,
`params`, `baked`, and `limit` when the route declares one.

`renderMode`, `isNoJs`, `isBuffered`, `canStream`, `headers` and `cacheTags`
are read from the built server's own predicates (`renderModeFor`, `isNoJs`,
`isBuffered`, `canStream`, `headersFor`, `cacheTagsFor`). Without a build they
fall back to the manifest, and `--json` still prints.

## `--diff`

```sh
rosetack routes --json > routes.before.json
# …edit pages…
rosetack build && rosetack routes --diff routes.before.json
```

It prints added, removed and changed patterns and exits `1` when anything
differed, `0` when the set is unchanged — usable directly as a CI gate on a
route-table change. Without `--json` the human table prints after the diff.

## Exit codes

| code | meaning |
|---|---|
| 0 | printed (or no diff found) |
| 1 | no route manifest — run `rosetack build` first; or `--diff` found changes |