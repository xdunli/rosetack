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
| Templates | Identifiers a template reads (`{name}`, `on:click={handler}`) that nothing declares are reported. The pass is conservative: only names the compiler can prove are undeclared are flagged, and `$state`/`$derived`/runtime APIs are known. A component's props are read from its call sites (an attribute is a declaration), and a layout's `slot` props from the layout above it. |

## Diagnostics

Every finding — from the TypeScript program or from the template pass — comes
back in the same shape as a build error:

```
src/pages/about.rose:14:9 E-TMPL  `titel` is not declared in this page or component
  hint: declare it in <script>, or pass it as a prop
```

That means `file:line:column`, the code, a code frame from the real source, and
an optional hint.

## Errors and warnings

A name the pass can *prove* is wrong is an `E-TMPL` and fails the run: a
misspelling one edit away from a declared name (`titel` for `title`), or an
`on:click={handler}` whose handler nothing binds. A name it merely *cannot
prove* - a component that reads a variable from a context this pass does not
model, a layout injected by a host the page is embedded in - is a `W-TMPL` and
does not fail the run, because a check that invents errors gets turned off and
stops catching the real ones.

```sh
rosetack check --strict    # a warning fails the run too
```

`--strict` is for a project that has driven the unproven names to zero and
wants to keep them there; the summary line names the flag, and `--json` adds
`"strict": true` while `ok` flips to false.

## A baseline for a known backlog

A project that already carries findings has two bad options: turn the check off
in CI, or fail every build until the backlog is gone. `--baseline` is the third
one — record what is there today, and fail only on what is new:

```sh
rosetack check --json > .check-baseline.json   # once, and whenever you clear something
rosetack check --baseline .check-baseline.json # in CI: green until something NEW appears
```

The file may be the whole `--json` document or just its `issues` array; both are
read. Matching is by `code` + project-relative `file` + `message`, and it is a
multiset: a second copy of a known finding is new, so a copy-pasted page cannot
ride in on a fixed budget of suppressions. Line and column are deliberately not
part of the key — a finding is the same finding after an edit moves it down a
30k-line page, and a baseline that only matches exact positions is one nobody
keeps up to date.

`--baseline` composes with `--strict`: suppressed warnings do not fail the run,
new ones do. `--json` reports `suppressed` and the full `issues` list (warnings
included) so the same document can seed the next baseline.

## Machine-readable output

`rosetack check --json` prints one document for a CI job or an editor:

```json
{ "ok": false, "checked": 57, "templates": 58, "tsconfig": "/abs/tsconfig.json",
  "typescript": true, "warnings": 2,
  "issues": [{ "code": "E-TMPL", "file": "src/pages/about.rose", "line": 14, "column": 9,
               "message": "`titel` is not declared in this page or component",
               "hint": "declare it in <script>, or pass it as a prop" }],
  "errors": [{ "code": "E-TMPL", "file": "src/pages/about.rose", "line": 14, "column": 9,
               "message": "`titel` is not declared in this page or component",
               "hint": "declare it in <script>, or pass it as a prop" }] }
```

`issues` is everything the run found, warnings included; `errors` is the subset
that fails it (`warnings` is the count). A `--baseline` run adds `suppressed` and
filters both lists down to the findings the baseline did not already have.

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
| 0 | no errors (warnings alone still exit 0, unless `--strict`) |
| 1 | at least one error, a warning under `--strict`, or no TypeScript / no pages to check |

## What it does not do

- It does not type-check the framework's own compiler output (that is the build's
  `assertEmittedJsParseable` gate).
- The template pass does not evaluate expressions: it checks names, not types.
  A type error inside a template expression shows up through the script that
  computes it.