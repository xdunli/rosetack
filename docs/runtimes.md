# Runtimes: Node, Bun and Deno

RoseTack's CLI and servers are written against Node's standard library. Bun
and Deno run them through their Node compatibility layers, and this page
records what works, what degrades, and how to select a preset.

## Quick reference

| Runtime | `build` | `dev` | `preview` | `serve` | Data layer |
|---------|---------|-------|-----------|---------|------------|
| Node 22+ | yes | yes | yes | yes (cluster) | SQLite (`node:sqlite`) or memory |
| Bun | yes | yes | yes | yes (single process) | memory only |
| Deno | via `rosetack build` on Node/Bun | not provided | `--preset deno` | `--preset deno` | memory only |

The CLI prints the detected runtime at the start of every command:

```text
rosetack: runtime bun 1.2.3 (preset bun)
```

## Detection and presets

Detection reads `process.versions.bun`, `process.versions.deno`, then the
`Bun` / `Deno` globals, and falls back to Node. Bun also carries a Node
version (the compatibility target), so the Bun marker is checked first.

A preset can be selected in two places:

```js
// rosetack.config.js
export const runtime = 'bun';
```

```bash
rosetack serve --preset deno
```

`--preset` wins over the config. Values are `node`, `bun`, `deno` or `auto`
(the default: use the running runtime). An unknown value is refused with the
list of valid names.

A preset never pretends: capabilities are the intersection of what the
running runtime has and what the preset promises. Running Node with
`--preset bun` therefore disables the cluster (Bun does not support it), and
`--preset node` under Bun cannot promise a cluster Bun lacks. A mismatch is
announced, not silently ignored.

## Node

The reference runtime. `serve` forks one worker per CPU through
`node:cluster`, applies the transport timeouts from `server-options.ts`, and
drains gracefully. `dev` uses recursive `fs.watch`. The SQLite driver uses
`node:sqlite` (Node 22.5+).

## Bun

`rosetack dev`, `build`, `preview` and `serve` run directly under Bun:

```bash
bun run --bun dev        # package.json "dev": "rosetack dev"
bun src/cli/index.ts dev example   # from a framework checkout
```

`bun run --bun <script>` forces the script's runtime to Bun; without it Bun
may still resolve the `rosetack` bin's `#!/usr/bin/env node` shebang to Node.

What changes:

- **No cluster.** Bun's `node:cluster` is not used; `serve` runs a single
  process (one worker's worth of code). Graceful shutdown, bounded bodies and
  the access log still apply.
- **No `node:sqlite`.** The SQLite driver refuses with a clear message that
  names the runtime and recommends the memory driver. Use
  `ROSETACK_DB=:memory:` or `driver: 'memory'` in `data.config.js`.
- **Worker pool.** Build-time Brotli precompression falls back to the
  in-process pool if `worker_threads` is unavailable.
- **Watch.** Recursive `fs.watch` is used when Bun provides it; otherwise dev
  polls the source tree every 500 ms.

## Deno

`serve` and `preview` accept the Deno preset:

```bash
rosetack build                 # Node or Bun; the build is runtime-agnostic
rosetack serve --preset deno
```

The command writes `dist/deno-serve.mjs` and, when `deno` is on `PATH`,
starts it with:

```bash
deno run --allow-net --allow-read --allow-env dist/deno-serve.mjs
```

Without Deno installed the wrapper is still written and the command is
printed. The wrapper is a `Deno.serve` entry that reuses the public
`rosetack/edge` fetch handler plus a small static-file lane for `dist/`. It
honours `PORT` and `ROSETACK_HOST`. If Deno cannot resolve the package from
the project's `node_modules`, add `--node-modules-dir=auto` to the `deno run`
line.

Limitations of the Deno preset:

- no cluster, no Node worker lifecycle, no `rosetack dev` watcher - the
  preset is a serving entry, not a development server;
- TLS is not wired into the generated wrapper: terminate TLS at a proxy, or
  use the Node server for `--tls`;
- `node:sqlite` is not relied on: use the memory driver;
- Deno's `node:fs` recursive watch is platform-dependent, so the CLI's dev
  watcher falls back to polling when a preset disables it.

## Data layer

The SQLite driver needs `node:sqlite` (Node 22.5+). On Bun and Deno it fails
with:

```text
RoseTack data: the SQLite driver needs node:sqlite (Node 22.5+), which bun
does not provide; use the memory driver instead (ROSETACK_DB=:memory: or
data.config.js driver: "memory"), or run on Node (...)
```

The memory driver implements the same query surface, so an app can run on
Bun/Deno unchanged when its data fits in memory or is injected through
`setDataDriver`.

## Capability matrix

| Capability | Node | Bun | Deno |
|------------|------|-----|------|
| `node:http` / `node:https` | yes | yes | yes |
| `node:fs` | yes | yes | yes |
| `node:url` | yes | yes | yes |
| recursive `fs.watch` | yes | yes | no (poll fallback) |
| `node:cluster` | yes | no | no |
| `node:worker_threads` | yes | yes | yes |
| `node:sqlite` | yes | no | no |
| `Buffer` global | yes | yes | yes |
| `SIGINT` / `SIGTERM` | yes | yes | yes |
| native `serve` entry | no | `Bun.serve` | `Deno.serve` |

The table lives in `src/runtime-env.ts` and is covered by
`npm run test:runtime-env`, which fakes `process.versions` and injects
capabilities; when Bun or Deno is installed, the suite also runs a
conditional smoke that executes the detection module under it.

## Troubleshooting

- **`the cluster is not available on bun`** - a code path asked for a
  capability the preset does not provide. `serve` already degrades to one
  process; a plugin that forks should check `runtimeEnv().capabilities`.
- **SQLite refuses** - switch to the memory driver, or run on Node.
- **The port is ignored under the Deno preset** - the wrapper reads `PORT`
  from the environment; export it before starting, or pass it in the
  `deno run` invocation.
