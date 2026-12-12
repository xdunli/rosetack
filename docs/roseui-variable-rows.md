# RoseUI variable-height virtual lists

A virtual list used to need a fixed `itemExtent` for every row. That is a fast
path when rows really are the same height, but a feed where some labels wrap
had only two bad options: lay out every row (a 10k-row tree emits 30k ops and
blows the display-list budget), or declare a pitch that lies about where a row
sits.

Variable-row windowing keeps the same one-screen op budget and places rows by
their **measured** heights.

```
roseList({
  itemExtent: 50,        // now an ESTIMATE, not a contract
  variableRows: true,
  overscan: 2,
}, ...rows)
```

## How it works

1. `itemExtent` seeds a per-list `Float64Array` of row heights. Rows start at
   the estimate, so a first frame is byte-identical to a fixed list.
2. The window's rows are measured with the same routine the fixed path uses.
   Their real heights replace the estimate in the scene's `rowHeights` cache,
   flagged in a parallel `Uint8Array` so a zero-height row is distinguishable
   from an unmeasured one.
3. A prefix sum over the cached heights locates the window. Two passes are
   enough: pick rows by the current sum, measure them, recompute the sum, then
   place with the corrected offsets.
4. The cache lives on the scene, so scrolling back to a previously painted row
   reuses its measured height. No cache is allocated for a fixed list.

Large scroll offsets behave exactly as in the fixed path: engine-level
scrolling is applied to the document root, and the list window is selected in
list-local coordinates. This keeps the two modes consistent in every shell.

## Guarantees

- A fixed list (`variableRows: false`, the default) is unchanged: no cache, no
  extra measurement, analytic `contentH = rows * itemExtent`.
- A short list whose estimated extent fits the viewport is not windowed.
- Only rows inside the viewport plus `overscan` are measured, laid out and
  painted, independent of the total row count.
- Once a row is measured, later frames never revert it to the estimate.

## Tests

`tests/test-roseui-variable-rows.ts` checks the op budget on a 5000-row list,
lazy cache creation and retention across frames, prefix-sum placement after a
scroll, and byte-identical behaviour of the fixed path.
