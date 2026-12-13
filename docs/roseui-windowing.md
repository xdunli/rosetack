# RoseUI list windowing

RoseUI windows long `List` widgets on the list's main axis. Two modes are
supported, and both keep the display-list op count proportional to the viewport
instead of the row count.

## Fixed rows

Set `itemExtent` to a positive pitch. Every direct, non-absolute child occupies
exactly that many logical pixels on the main axis (width when `dir: 'row'`,
height otherwise). Only rows overlapping the viewport plus `overscan` on each
side are measured, placed and painted. `contentH` / `contentW` report the full
`rows * itemExtent` extent so native scrollbars stay correct.

## Variable rows

Set `itemExtent` to a positive **estimate** and `variableRows: true`. This is
the mode for chat threads, card feeds and comment streams, where rows wrap and
no single pitch is honest.

```
roseList({
  itemExtent: 56,     // initial estimate, not a contract
  variableRows: true,
  overscan: 2,
}, ...rows)
```

`layoutScene(scene, viewport, measure)` keeps a per-list cache in
`scene.rowHeights`. Each row has a `Float64Array` height and a `Uint8Array`
measured flag:

1. Unmeasured rows start at `itemExtent`; rows measured in a previous frame
   keep their real height and are never re-measured on scroll.
2. A prefix sum over the cached heights plus binary search selects the visible
   window. Rows are measured with the same text measurer as the fixed path, and
   the measured heights replace the estimates before placement.
3. On the first frame only the visible window and overscan rows are measured;
   the rest are skipped while `contentH` / `contentW` still report the complete
   list extent.
4. Unmeasured rows use the nearest measured height as their estimate; if no row
   has been measured, the initial `itemExtent` is used. The average of measured
   rows fills the still-unmeasured tail, so a poor initial estimate cannot make
   the scroll extent wildly wrong.
5. Measured rows are placed strictly by their cached height, so scrolling back
   to a row reproduces the same box and there is no jump in the measured area.

A short list whose estimated extent fits the viewport is not windowed and keeps
the original all-rows layout. A fixed list (`variableRows` unset) never
allocates a row cache and its output is byte-identical to the original path.

## Tests

`tests/test-roseui.ts` covers fixed-row windowing, and the variable-row
assertions cover a 10k-row first layout and incremental scroll. The dedicated
`tests/test-roseui-variable-rows.ts` suite covers cache reuse, prefix-sum
placement, extent correction, absolute siblings and short-list fallback.
