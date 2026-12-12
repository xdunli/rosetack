# Bundle size budgets

A performance budget that lives in a wiki page is a wish. Declared in
`rosetack.config.js`, it becomes a build gate: a bundle that grows past its
allowance fails the build, so a regression cannot ship silently.

```js
// rosetack.config.js - options are NAMED exports, `default` is the plugin list
export default [];
export const budget = {
  js: '150kb',        // total client JavaScript
  total: '2mb',       // the whole dist/
  perRoute: '60kb',   // the largest single route's client JS
  enforce: true,      // false downgrades an overrun to a warning
};
```

## Size syntax

A figure is a byte count or a string with a unit: `'150kb'`, `'1.5mb'`,
`'900000'`. Units are binary (`1kb` = 1024 bytes), matching what a bundler
reports.

## What each budget covers

| key | measured over |
|---|---|
| `js` | every `.js` file in `dist/`, summed |
| `total` | every file in `dist/` (`.br`/`.gz`/`.map` siblings excluded - they are the same bytes) |
| `perRoute` | each route's client JS, from the build manifest |

## Enforcement

By default an overrun is an error: the build prints each overrun with its
measured size and the budget, then exits non-zero. `enforce: false` prints the
same lines as warnings and keeps the build green - useful while a team is
ratcheting a large app down.

`budget: false` (or omitting it) disables the gate entirely.

## In CI

The gate needs no extra step: `rosetack build` already runs it. A pull request
that adds 40 KB of JavaScript to a route fails its own build instead of a
reviewer noticing a month later.

## Tests

`tests/test-budget.ts` builds a small project under no budget, an impossible
budget, a generous one, `enforce: false`, and a per-route budget, checking the
exit code and the reported lines each time.
