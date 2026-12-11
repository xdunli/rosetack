# `rosetack fmt`

`rosetack fmt` formats `.rose` source conservatively. It normalizes indentation
for template tags, nested elements, `{#if}` / `{#each}` / `{#await}` /
`{#boundary}` blocks, block branches, comments, and complete elements. It does
**not** rewrite expressions, attribute value bytes, string literals, template
literals, text-node contents, script bodies, or comments.

```bash
rosetack fmt                 # format every .rose file in this project
rosetack fmt src/pages      # format a directory recursively
rosetack fmt src/pages/index.rose src/components/Card.rose
rosetack fmt --check        # check without writing; exits 1 if anything differs
rosetack fmt --write        # write in place (the default)
rosetack fmt --stdin        # read source from stdin, write result to stdout
rosetack fmt --help
```

With no paths, fmt scans the current project for `.rose` files. Explicit paths
may name files or directories. `.git`, `node_modules`, `dist`, and Rosetack
build/cache directories are skipped when scanning directories.

## Semantic safety

Formatting changes whitespace layout, never template meaning. In particular,
`<pre>`, `<textarea>`, `<script>`, `<style>`, `<noscript>`, HTML comments,
strings, template strings, expressions, and ordinary text are preserved. Lines
that cannot be proven safe to re-indent are left unchanged. Script blocks are
checked for TypeScript syntax when a TypeScript parser is available, but are not
rewritten.

Invalid template blocks, mismatched closers, unclosed template expressions, and
clear script syntax errors are reported with a `rosetack fmt:` message. No
successful output is emitted in `--stdin` mode unless formatting succeeds.

Formatting is idempotent: running `rosetack fmt` on an already formatted file,
or piping already formatted source through `rosetack fmt --stdin`, produces no
further changes. `--check` is suitable for CI:

```bash
rosetack fmt --check
```

`--stdin` is useful for editor integrations:

```bash
rosetack fmt --stdin < src/pages/index.rose
```
