# Project layers

A project can extend one or more **base layers**: shared pages, components,
layouts, content, public assets and configuration that several brands, sites or
tenants build from. The layers merge into **one source tree**; nothing is
bundled per layer and nothing is resolved at run time.

```text
shared-base/          brand/                app/
├── src/pages/        ├── src/pages/        ├── src/pages/
│   ├── _layout.rose  │   └── index.rose    │   └── contact.rose
│   ├── index.rose    ├── src/components/   ├── public/
│   └── about.rose    ├── src/content/      └── rosetack.config.js
├── src/content/      └── public/
└── public/
```

```js
// app/rosetack.config.js
export const layers = ['../shared-base', '../brand'];
```

`app` now has `about.rose` from `shared-base`, `index.rose` from `brand`, its
own `contact.rose`, and `shared-base`'s `_layout.rose` (app has none). The last
entry in `layers` has the highest priority among the base layers; the project
itself always wins.

## Declaring layers

`layers` is the config key (the `extends` alias is accepted too, so a config
migrated from a tool that spells it that way keeps working). Each entry is one
of:

```js
export const layers = [
  '../shared-base',                              // a string: the whole layer
  { path: './brand', only: ['pages', 'content'] }, // only part of a layer
];
```

A path is resolved **from the config that declares it**, so a base layer can
extend further bases with paths relative to itself. Layers may be nested
arbitrarily; the flattened priority order is: the project, then each declared
layer in reverse declaration order, each followed by its own layers. A layer
directory reachable twice (a diamond) keeps its first, highest-priority
occurrence; an `only` filter applies to the layer that declares it, not to the
layers it extends.

`only` filters what a layer contributes. Entries are either a category name or
a project-relative path prefix:

| Entry | Contributes |
|-------|-------------|
| `pages` | `src/pages/**` |
| `components` | `src/components/**` |
| `content` | `src/content/**` |
| `assets` | `public/**` |
| `config` | `rosetack.config.js` |
| `layouts` | only `src/pages/**/_layout.rose` |
| `src/pages/blog` | that directory and below (a path prefix works too) |

Without `only` a layer contributes everything it has.

## Merge semantics

Files merge **by relative path**: the same relative path in a later (higher
priority) layer replaces the earlier one.

| Kind | Rule |
|------|------|
| `src/pages/**`, `src/components/**`, `src/app.rose` | same path: the higher layer's file wins. A page only a base has is inherited. |
| `_layout.rose` | inherited like any other page file, so a project with no layout of its own uses the base's; declaring one in the project replaces it. Nested layouts (`src/pages/blog/_layout.rose`) follow the same rule. |
| `src/content/<collection>/*.md` | collections merge by collection name; entries merge by filename (slug). A base-only post stays, a same-slug post is replaced. `_schema.ts` is a file in the collection and is overridden the same way. |
| `public/**` | same path: the higher layer's bytes win; base-only assets are kept. `public/favicon.ico` and `public/manifest.webmanifest` follow the merged result. |
| `src/locales/*.json` | same locale file: the higher layer's dictionary wins. |
| `rosetack.config.js` | see below. |

### Configuration merge

Only the config **exports that are values** merge. The rule is a shallow merge
of the named exports, low priority first, so the project's own value wins and a
key only a base sets is inherited:

```js
// shared-base/rosetack.config.js
export const site = 'https://shared.example';
export const i18n = { preload: ['en'] };
export const server = { timeouts: { requestTimeout: 30_000 } };
export default [{ name: 'analytics' }];
```

```js
// app/rosetack.config.js
export const layers = ['../shared-base'];
export const site = 'https://brand.example';
export default [{ name: 'app' }];
```

`app` builds with `site = 'https://brand.example'`, `i18n.preload = ['en']`,
`server.timeouts` from the base and the plugin list `analytics`, `app`.

- `plugins` (the default export, or a named `plugins` export) **concatenate**:
  base plugins first, the project's last. A plugin whose `name` already exists
  is deduplicated - the higher layer's plugin replaces the lower one.
- Every other named export (`site`, `i18n`, `pwa`, `brotli`, `csp`, `watch`,
  `stream`, `server`, `viewport`, ...) is a shallow override: an object value
  replaces the lower layer's object rather than deep-merging it.
- `layers` / `extends` themselves are not merged - each config declares its own.
- Only the named exports of a config are read; a config whose `only` filter
  excludes `config` contributes nothing.

### Not inherited

These are output, cache or dependency trees, never source:

- `dist/`
- `.rosetack/` (compile cache, and the materialized merge below)
- `.rosetack-build/`, `.rosetack-dev/`
- `node_modules/`
- `.git/`

They are never read from a layer, even if a layer ships one.

## How the build sees it

The compiler resolves the merged tree once per build:

- `.rose` files keep their **real layer paths**. A page inherited from
  `../shared-base` is compiled from `../shared-base/src/pages/about.rose`, so a
  compile or render error names the layer file it came from.
- `public/` and `src/content/` are materialized under `.rosetack/layers/` (the
  winning bytes for every path) because image inlining and the content scanner
  need one directory. The materialized tree is derived output: it is rebuilt on
  every build, not committed, and not a source of truth.
- Everything else is read in place from the layer roots, so there is still one
  source tree to compile - no per-layer bundles, no runtime lookup.

### Provenance

Each route carries the layer that provides it. In development the build prints
inherited pages:

```text
  layer ../shared-base: /about <- ../shared-base/src/pages/about.rose
```

`.rosetack-build/routes.json` carries `layer` next to `file` for every route,
and `rosetack routes` shows it as a `layer:../shared-base` flag, so a multi-brand
tree is debuggable without opening the sources.

## Errors

| Code | When |
|------|------|
| `E-LAYERS-MISSING` | a `layers` entry is not an existing directory. The message names the declaring config and the resolved path. |
| `E-LAYERS-CYCLE` | a layer graph cycles (a -> b -> a, or a layer extends itself). The message names the chain. |
| `E-LAYERS-CONFIG` | a layer's `rosetack.config.js` throws while loading. |
| `E-LAYERS` | a `layers` entry is not a string or `{ path, only? }`, or an `only` entry is malformed. |

A cycle is checked on real paths, so `../shared-base` and a symlink to it are
the same layer.

## Dev server

`rosetack dev` watches the project and every layer root, so editing a shared
layout or a brand page rebuilds the project. Build output stays under the
project (`dist/`, `.rosetack/`); nothing is written into a layer.

## Testing

`tests/test-layers.ts` covers single and multi-layer projects, override
priority, layout inheritance, content and public merging, config merge and
plugin dedupe, cycles, `only`, missing layers, provenance and an error that
names its layer:

```bash
npm run test:layers
```
