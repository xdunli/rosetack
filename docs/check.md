# `rosetack check`

`rosetack build` strips types with esbuild, which never checks them: a wrong
argument, a typo in an interface, or a template that reads a name nothing
declares still builds and ships. `rosetack check` closes that hole without a
bundler and without a browser.

```sh
rosetack check [dir]        # exit 1 on any diagnostic
rosetack build --no-check   # skip the build hook for one run
```

## What it checks

| check | how |
|---|---|
| Page and component scripts | The exact `<script>` blocks the compiler embeds are extracted **at their true source position**, so a diagnostic names the `.rose` file, line and column — not a synthetic line of a concatenated buffer. |
| The project's TypeScript | `check` resolves the project's own `typescript` (a project without one fails loudly: a check that cannot run must never pass silently). The project's `tsconfig.json` supplies the options when present; without one a conservative strict program is used. |
| Generated declarations | `src/.rosetack` declarations are included, so a template that calls a generated helper is type-checked against the real signature. |
| Templates | Identifiers a template reads (`{name}`, `on:click={handler}`) that nothing declares are reported. The pass is conservative: only names the compiler can prove are undeclared are flagged, and `$state`/`$derived`/runtime APIs are known. |

## Diagnostics

Every finding — from the TypeScript program or from the template pass — comes
back in the same shape as a build error:

```
src/pages/about.rose:14:9 E-TMPL  `titel` is not declared in this page or component
  hint: declare it in <script>, or pass it as a prop
```

That means `file:line:column`, the code, a code frame from the real source, and
an optional hint.

## Machine-readable output

`rosetack check --json` prints one document for a CI job or an editor:

```json
{ "ok": false, "checked": 57, "templates": 58, "tsconfig": "/abs/tsconfig.json",
  "typescript": true,
  "errors": [{ "code": "E-TMPL", "file": "src/pages/about.rose", "line": 14, "column": 9,
               "message": "`titel` is not declared in this page or component",
               "hint": "declare it in <script>, or pass it as a prop" }] }
```

`ok` is the gate; the exit code is 1 whenever `ok` is false, so a pipeline can
branch on either. `typescript: false` means the project has no `typescript`
package — the check could not run and `errors` carries the reason.

## In the build

`rosetack build` runs the type check first when the project has a
`tsconfig.json`; `--no-check` skips it for that run. The hook is skipped
silently when the project has no TypeScript, so a plain JS project's build is
unchanged.

## Exit codes

| code | meaning |
|---|---|
| 0 | no diagnostics |
| 1 | at least one diagnostic, or no TypeScript / no pages to check |

## What it does not do

- It does not type-check the framework's own compiler output (that is the build's
  `assertEmittedJsParseable` gate).
- The template pass does not evaluate expressions: it checks names, not types.
  A type error inside a template expression shows up through the script that
  computes it.