# Rosetack documentation

One page per feature. Start with the [README](../README.md) for the overview.

## Build and tooling

| doc | what |
|---|---|
| [check.md](check.md) | `rosetack check` - type and template diagnostics |
| [a11y.md](a11y.md) | `rosetack a11y` - static accessibility audit |
| [doc-command.md](doc-command.md) | `rosetack doc` - generate an API reference |
| [fmt.md](fmt.md) | `rosetack fmt` - the conservative formatter |
| [budgets.md](budgets.md) | bundle size budgets that fail a build |
| [release-tooling.md](release-tooling.md) | versioning and release zips |
| [doctor.md](doctor.md) | `rosetack doctor` - toolchain and project health |
| [runtimes.md](runtimes.md) | Node / Bun / Deno runtime presets |
| [plugin-capabilities.md](plugin-capabilities.md) | the plugin capability model |
| [layers.md](layers.md) | project layer inheritance |

## Rendering and routing

| doc | what |
|---|---|
| [zero-hydration.md](zero-hydration.md) | the resume model, markers, state graph |
| [route-rules.md](route-rules.md) | per-route rendering strategies |
| [cli-routes.md](cli-routes.md) | `rosetack routes` |
| [ppr.md](ppr.md) | partial prerendering |
| [islands.md](islands.md) | islands and hydration boundaries |
| [server-islands.md](server-islands.md) | streamed server islands |
| [conditional-compilation.md](conditional-compilation.md) | multi-target pruning |
| [pwa.md](pwa.md) | the PWA pipeline |
| [images.md](images.md) | the responsive image pipeline |

## Data and state

| doc | what |
|---|---|
| [data-layer.md](data-layer.md) | the SQLite data layer and migrations |
| [content.md](content.md) | content collections |
| [kv.md](kv.md) | the server memo and stale-while-revalidate |
| [shared-store.md](shared-store.md) | the shared store across islands |
| [cache-invalidation.md](cache-invalidation.md) | tags, paths and revalidation |
| [request-coalescing.md](request-coalescing.md) | one render for concurrent identical requests |
| [jobs.md](jobs.md) | the scheduler and the durable job queue (`$job`/`$dispatch`/`$cron`) |
| [http-client.md](http-client.md) | the server HTTP client (timeout, retries, concurrency) |

## Security and sessions

| doc | what |
|---|---|
| [auth.md](auth.md) | signed sessions |
| [seal.md](seal.md) | authenticated encryption and sealed cookies |

## Operations

| doc | what |
|---|---|
| [observability.md](observability.md) | metrics, probes and access logs |
| [server-timing.md](server-timing.md) | the Server-Timing header |
| [request-id.md](request-id.md) | X-Request-Id propagation |
| [devtools.md](devtools.md) | the dev-only DevTools panel |

## Native shells

| doc | what |
|---|---|
| [workspace.md](workspace.md) | `rosetack/workspace` - the file system of a desktop shell, with FSA-shaped errors |

## RoseUI

| doc | what |
|---|---|
| [roseui-windowing.md](roseui-windowing.md) | fixed and variable-height virtual lists |
