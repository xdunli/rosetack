# `rosetack/workspace` - files in a desktop shell

The desktop shells (rust-desktop, Electron, the WebView shells) expose the
file system as `fs-*` capabilities. Their answers are not errors: a read that
failed comes back as `{ error: 'notfound' | 'permission' | 'outside-root' |
'io' }`, and a shell older than 0.2.11 answers a bare `null` for every failure.

`rosetack/workspace` turns those answers into the errors the
[File System Access API](https://developer.mozilla.org/docs/Web/API/File_System_API)
names, so an app can tell "this note was deleted" from "the folder's permission
lapsed" instead of guessing from a falsy value:

```ts
import { workspaceFS } from 'rosetack/workspace';

const ws = workspaceFS();

try {
  const text = await ws.read('/notes/a.md');
} catch (err) {
  if (err.name === 'NotFoundError') return create('/notes/a.md');
  if (err.name === 'NotAllowedError') return reauthorize();   // permission, or outside the root
  throw err;                                                  // 'UnknownError' - the shell's own IO failure
}
```

## API

| call | resolves | rejects |
|---|---|---|
| `read(path)` | the UTF-8 text | `NotFoundError`, `NotAllowedError`, `UnknownError`, `NotSupportedError` |
| `list(path)` | `{ name, path, isDir, size?, mtime? }[]` (empty for an empty dir) | same |
| `stat(path)` | one entry's metadata - the file's bytes never cross the bridge | same |
| `exists(path)` | `true` / `false`; **false only for "not there"** - a refused or failed stat throws | same |
| `write(path, text)` | `undefined` | same |
| `mkdir(path)` | `undefined` | same |
| `rename(from, to)` | `undefined` | same |
| `remove(path)` | `undefined` (a directory goes with its tree) | same |
| `pickDirectory()` | the roots the user granted, or `null` when they cancelled | `NotAllowedError` |
| `pickFile()` | the files the user granted, or `null` when they cancelled | `NotAllowedError` |

The error's `name` is the FSA one; `code` keeps the shell's own code
(`notfound`, `permission`, `outside-root`, `io`, `unsupported`), and
`capability` / `path` say what failed and where.

`NotSupportedError` is the one to expect on a target without a file system: a
web build, a mini program, or a shell that never installed the bridge. It is
deliberately *not* `NotFoundError` - "this build cannot read files" must never
be mistaken for "the file is gone".

## Where the call comes from

`workspaceFS()` uses the page's `useNative` global (falling back to the shell
bridge's `__rosetackNative`). A test, or a page holding its own reference, can
inject it:

```ts
import { workspaceFS } from 'rosetack/workspace';
const ws = workspaceFS({ native: myBridge });
```

## Pre-0.2.11 shells

A shell from before 0.2.11 answered `null` for every failure, which the adapter
cannot tell apart from "no such capability": those shells get
`NotSupportedError` instead of the precise codes. Upgrade the shell (or the
`rosetack` version that generated it) to get `NotFoundError` /
`NotAllowedError`.

## Option names (the shells used to disagree)

The capability contract names one option per call: `fs-list` takes `dir`,
`fs-write` takes `content`, `fs-rename` takes `from`/`to`, everything else
`path`, and `fs-stat` is part of the same family (0.2.13+). The OPFS shells
(the WebView family) used to read `path` for a listing and `text` for a write,
so a caller of the documented contract listed the workspace root and wrote an
empty file. Every shell now accepts both spellings; the adapter sends the
contract's.

## Scope

Every `fs-*` call is scoped to the workspace root the user granted: a path
outside it is `NotAllowedError` with `code: 'outside-root'`, not a crash and
not a silent write into the wrong directory.