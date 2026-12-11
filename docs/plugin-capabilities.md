# Plugin capabilities

`rosetack.config.js` plugins run with **least privilege**: a plugin starts with
no capabilities, declares what it needs on its own object, and the framework
only hands it the matching APIs. An undeclared API is not silently
`undefined`: using it throws an error that names the plugin, the missing
capability and the declaration that fixes it.

```js
// rosetack.config.js
export default [
  {
    name: 'thorn',
    capabilities: ['compiler:transform'],
    transform(code, filePath, ctx) {
      return code.replaceAll('@thorn', '🌹');
    },
  },
];
```

## Capabilities

| Capability | Unlocks |
| --- | --- |
| `fs:read` | Read methods on `ctx.fs`: `readFile`, `readdir`, `stat`, `existsSync`, `fs.promises.*` read methods, ... |
| `fs:write` | Write methods on `ctx.fs`: `writeFile`, `mkdir`, `rm`, `rename`, `fs.promises.*` write methods, ... |
| `net` | `ctx.fetch` (the platform `fetch`) |
| `compiler:transform` | `transform(code, filePath, ctx)` |
| `hooks:build` | `onBuild(info, ctx)` |
| `hooks:serve` | `onServe(meta, ctx)` and `onShutdown(ctx)` |
| `hooks:request` | `onRequest(reqCtx, ctx)` and `onResponse(reqCtx, res, ctx)` |

A hook without its capability is a configuration error, not a no-op:

```
plugin "thorn" defines transform() but does not declare the "compiler:transform" capability.
Plugins start with no capabilities; declare what this one needs in rosetack.config.js:
export default [{ name: 'thorn', capabilities: ['compiler:transform'], transform(...) { ... } }].
```

## The plugin context

Every hook receives a capability-scoped context as its last argument:

```js
{
  name: 'thorn',                    // the plugin name
  capabilities: ['fs:read', ...],   // frozen: exactly what was declared
  fs: { ... },                      // only the fs methods the capabilities allow
  fetch: globalThis.fetch,          // only with `net`
}
```

`ctx.fs` is a proxy over `node:fs`: a read method without `fs:read` (or a write
method without `fs:write`) throws instead of running, and `ctx.fs.promises`
obeys the same split. `ctx.fetch` is only reachable with `net`.

## Defaults and modes

- **No declaration means no capabilities.** `capabilities: []` and an absent
  field behave the same; a plugin that defines a hook anyway fails at config
  load time.
- **Production is strict**: the error above, with no extra text.
- **Development adds a hint** pointing back to this page, because a missing
  capability is usually a five-second fix and not a mystery.
- **Legacy plugins** (written before capabilities existed) fail with the same
  clear error: the message names the plugin, the hook, the capability and the
  exact `capabilities: [...]` line to add.

## Compatibility

Hooks keep their old arguments; the context is appended, so existing plugins
that ignore it keep working once they declare their capabilities:

```js
{ name: 'old', capabilities: ['compiler:transform'], transform(code, file) { ... } }
```

The `rosetack/edge` middleware factories (`corsMiddleware`, `csrfMiddleware`,
`rateLimitMiddleware`) declare `hooks:request` themselves, so using one needs
no extra declaration.

## What this model is (and is not)

It is a declaration-and-injection model: the framework never gives a plugin an
API it did not declare, and a mistake fails loudly. It is **not a sandbox** -
`rosetack.config.js` is ordinary Node code and can still `import node:fs`
itself. The capability model makes a plugin's needs explicit and reviewable;
run untrusted plugins in a separate process if you need isolation.
