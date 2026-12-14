# `rosetack doctor`

`rosetack doctor` answers one question: what can this machine and this project
do right now? It probes the external toolchain, then checks the project's own
health, and prints one row per item.

```sh
rosetack doctor           # report; exit 0
rosetack doctor --json    # one array of rows
rosetack doctor --strict  # exit 1 when a required tool is missing
```

## What it probes

| row | meaning |
|---|---|
| `node` | always ok; the running version |
| `npm` | needed by `rosetack new` installs |
| `tsc` | the project's local TypeScript; `rosetack check` needs it |
| `javac`, `gradle`, `adb` | Android export / APK build / `--install` |
| `flutter` | Flutter export (it also compiles without it, slower) |
| `dotnet` | the WPF target |
| `go` | the single-binary server |
| `cap`, `cordova`, `ionic` | the store-ready WebView shells |
| `templates` | whether this install ships `templates/` for `new --template` |

A missing optional tool does not fail the command: only the targets that need
it are affected. `--strict` turns any missing tool into exit code 1 for CI.

## What it checks in the project

| row | meaning |
|---|---|
| `pages` | there is at least one `src/pages/*.rose` |
| `routes` | no two pages derive the same URL pattern (route groups dropped, `[param]` folded) |
| `config` | `rosetack.config.js` actually loads through the same loader the build uses |
| `cache` | `dist/.rosetack/cache-index.json` parses |
| `a11y` | the warning count from the static audit; `!` marks warnings, `run rosetack a11y` names the fix |

The `a11y` row is advisory: warnings never change the exit code (use
`rosetack a11y --strict` or `--baseline` for a gate), and a failure to load the
audit module omits the row rather than breaking doctor.

## Output

```
rosetack doctor:
  ✓ node      v22.23.2
  · javac     no JDK - the android gate and its compile check are skipped without it
  ✓ routes    53 distinct route(s)
  ! a11y      2 warning(s) in 1 of 59 template(s) - run rosetack a11y
```

`✓` present, `·` missing, `!` advisory warning. `--json` prints the rows as
objects (`name`, `ok`, `note`, `requiredBy`, and `warn` where relevant).
