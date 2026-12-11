# `rosetack doc`

`rosetack doc` generates API documentation from a project's own sources. It
never uses a maintained list of names: everything it writes is read from the
files it scans.

```bash
rosetack doc                       # document the current project into docs/api
rosetack doc example               # document another directory
rosetack doc --out docs/reference  # choose the output directory
rosetack doc --json                # print the machine-readable manifest
rosetack doc --help
```

## What it reads

- `src/pages/**/*.rose` and `src/components/**/*.rose`, merged through the
  project's layers (the same scan the compiler uses).
- `src/types/*.d.ts` - the ambient and module type surface.
- `src/runtime/index.ts` - the runtime's exported functions, constants,
  classes and types.

For every `.rose` file it documents:

- **Props** - each `export let`: its name, its `: Type` annotation (kept
  verbatim; marked `(unparsed)` in Markdown and `unparsed: true` in JSON when
  the brackets do not balance) and its default value.
- **Events** - each `on:<event>={...}` (and `on<event>={...}`) attribute in the
  template, with the element and the handler expression.
- **Slots** - each `<slot>` element: its name (`default` when absent) and the
  props it passes.
- **Exports** - exported constants, functions, classes and types, plus async
  functions (actions), with their statements.

For the type surface and the runtime it documents every top-level declaration
with its signature and JSDoc, grouped by the module file it comes from
(`src/types/data.d.ts`, `src/runtime/index.ts`, ...). Entries are sorted by name.

## Output

```
docs/api/
├── index.md          # index: counts and links
├── pages.md          # every page, with props/events/slots/exports
├── components.md     # every component
└── runtime/
    ├── types-rosetack.md
    ├── types-data.md
    └── runtime-index.md
```

The output is deterministic: files, entries and sections are sorted, paths are
relative and POSIX-style, line endings are `\n`, and no timestamp or absolute
path is written. The same input produces the same bytes, so the generated tree
can be committed and diffed in CI.

`--json` prints the same data as the Markdown instead of writing files:

```json
{
  "format": 1,
  "generator": "rosetack doc",
  "files": [
    {
      "file": "src/components/Card.rose",
      "kind": "component",
      "props": [{ "name": "title", "type": null, "default": "'card'" }],
      "events": [],
      "slots": [{ "name": "foot", "props": [{ "name": "note", "value": "tone" }] }],
      "exports": []
    }
  ],
  "api": [
    {
      "module": "src/types/rosetack.d.ts",
      "entries": [
        {
          "name": "$state",
          "kind": "function",
          "signature": "declare function $state<T>(initial: T): Getter<T>;",
          "doc": "Declare reactive state..."
        }
      ]
    }
  ],
  "errors": []
}
```

## Errors

A file that cannot be parsed (an unclosed `<script>` block, an unreadable
file) is reported with its path and reason, and skipped. Every other file is
still documented. The command exits non-zero when anything failed, so CI can
gate on it:

```
rosetack doc: 1 file(s) failed:
  src/pages/broken.rose: unclosed <script> block
```

`rosetack doc --json` includes the same failures in `errors` and also exits
non-zero.

## Where the runtime API comes from

A project may ship its own `src/types` and `src/runtime/index.ts`; when it does
not, `rosetack doc` documents the **framework's** declarations instead, grouped
as `rosetack:types/*.d.ts`. Without that fallback an ordinary app would get a
pages-and-components doc and zero API entries — the API it calls every day would
be missing.
