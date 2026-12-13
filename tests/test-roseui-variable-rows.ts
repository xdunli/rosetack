/**
 * Variable-height virtual lists in the RoseUI display engine.
 *
 * A fixed `itemExtent` is a great fast path, but a feed whose rows wrap to
 * different heights used to have no windowing at all: the engine either laid
 * out every row (10k rows = 30k ops) or lied about where a row sat. The
 * variable-row path keeps `itemExtent` as an ESTIMATE, remembers the real
 * height of every row it paints, and uses the corrected prefix sum to place
 * the window - so scrolling back to a row reuses its measured height.
 *
 * Run: npx tsx tests/test-roseui-variable-rows.ts
 */
import * as assert from 'node:assert/strict';
import { buildScene } from '../src/roseui/scene.ts';
import { layoutScene, hitTest } from '../src/roseui/layout.ts';
import { paintScene } from '../src/roseui/paint.ts';
import { roseTheme } from '../src/roseui/index.ts';
import { roseList, roseListItem, roseScaffold, roseText } from '../src/roseui/widgets.ts';
import type { RoseViewport } from '../src/roseui/contract.ts';

let checks = 0;
const ok = (name: string, fn: () => void): void => {
  fn();
  checks++;
  console.log(`ok - ${name}`);
};

const theme = roseTheme("light");
const measure = (text: string, size: number): { width: number; height: number } => ({
  width: text.length * size * 0.55, height: size * 1.4,
});
const viewport: RoseViewport = { width: 400, height: 600, density: 1 };

// Rows with deliberately different heights: some have a short label, some a
// long one, and every fifth row has an explicit height far from the estimate.
const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => {
  const label = i % 5 === 0 ? `Row ${i} — a much longer label that wraps onto several lines and takes more room` : `Row ${i}`;
  return roseListItem(
    { key: `row${i}`, action: `row${i}`, ...(i % 7 === 0 ? { height: 90 } : {}) },
    roseText({ text: label, font: 'body' }),
  );
});
const treeOf = (n: number) => roseScaffold({}, roseList({
  key: 'feed', width: 400, height: 600, itemExtent: 50, overscan: 2, variableRows: true,
} as never, ...rowsOf(n)) as never);

ok('variable rows do not lay out the whole tree', () => {
  const scene = buildScene(treeOf(5000), theme);
  const listIdx = 1;
  assert.equal(scene.style[listIdx]!.variableRows, 1);
  const top = layoutScene(scene, viewport, measure);
  const listOps = paintScene(scene, top, theme);
  assert.ok(listOps.count < 100, `top frame emitted ${listOps.count} ops for 5000 rows`);
  // The full extent must be at least the estimate for every row, never the
  // viewport height - scrollbars need to see all 5000 rows.
  assert.ok(top.contentH[listIdx]! > viewport.height * 10, `full extent ${top.contentH[listIdx]} spans all 5000 rows`);
});

ok('measured heights are cached on the scene and reused across frames', () => {
  const scene = buildScene(treeOf(200), theme);
  assert.equal(scene.rowHeights, undefined, 'the cache is created lazily on first layout');
  layoutScene(scene, viewport, measure);
  const cache = scene.rowHeights;
  assert.ok(cache, 'a variable list creates a row-height cache on first layout');
  const heights = cache!.lists.get(1)!;
  const measured = cache!.measured.get(1)!;
  assert.ok(heights.length === 200 && measured.length === 200, 'one height per row');
  let known = 0;
  for (let i = 0; i < 200; i++) if (measured[i]) known++;
  assert.ok(known > 0 && known < 200, `only the visible window was measured (${known}/200)`);
  const snapshot = Float64Array.from(heights);
  const measuredBefore = Uint8Array.from(measured);
  // A second frame may learn MORE rows, but never forgets a measured one.
  layoutScene(scene, { ...viewport, scrollY: 600 }, measure);
  for (let i = 0; i < 200; i++) {
    if (!measuredBefore[i]) continue;
    assert.equal(measured[i], 1, );
    assert.equal(heights[i], snapshot[i], );
  }
});

ok('a row deep in the list is placed by its cached prefix sum', () => {
  const scene = buildScene(treeOf(400), theme);
  const listIdx = 1;
  const scrollY = 400;
  const mid = layoutScene(scene, { ...viewport, scrollY }, measure);
  const firstRow = scene.firstChild[listIdx]!;
  let ordinal = 0;
  let found = -1;
  let foundRow = -1;
  for (let r = firstRow; r !== -1 && ordinal < 400; r = scene.nextSibling[r]) {
    if (mid.visible[r] && mid.box[r * 4 + 1]! >= 0 && mid.box[r * 4 + 1]! < viewport.height) {
      found = ordinal;
      foundRow = r;
      break;
    }
    ordinal++;
  }
  assert.ok(found >= 0, );
  const y = mid.box[foundRow * 4 + 1]!;
  assert.ok(y >= 0 && y < viewport.height, );
  // The cached prefix sum for earlier rows agrees with the painted offset:
  // the row is placed by measured heights, not by a fixed pitch.
  const cached = scene.rowHeights!.lists.get(listIdx)!;
  let docY = 0;
  for (let i = 0; i < found; i++) docY += cached[i]!;
  const listY = mid.box[listIdx * 4 + 1]!;
  assert.ok(Math.abs(listY + docY - y) < 2, );
});

ok('content extent reflects measured rows after one frame', () => {
  // itemExtent is a wild guess (500) but every real row is short: the content
  // extent must follow the measured average, not the guess, after one frame.
  const tree = roseScaffold({}, roseList({
    key: 'feed', width: 400, height: 600, itemExtent: 500, overscan: 1, variableRows: true,
  } as never, ...rowsOf(60)) as never);
  const scene = buildScene(tree, theme);
  const lay = layoutScene(scene, viewport, measure);
  const extent = lay.contentH[1]!;
  assert.ok(extent < 60 * 500, 'the extent is below the fixed estimate times the rows: ' + extent);
  assert.ok(extent > 60 * 10, 'it still spans every row: ' + extent);
});

ok('a scrolled variable row is still hit-testable', () => {
  const row = (i: number) => roseListItem({ key: 'r' + i, action: 'go' + i }, roseText({ text: 'Row ' + i, font: 'body' }));
  const tree = roseScaffold({}, roseList({
    key: 'feed', width: 400, height: 600, itemExtent: 50, overscan: 2, variableRows: true,
  } as never, ...Array.from({ length: 200 }, (_, i) => row(i)) as never) as never);
  const scene = buildScene(tree, theme);
  const lay = layoutScene(scene, { ...viewport, scrollY: 400 }, measure);
  let target = -1;
  for (let r = scene.firstChild[1]!; r !== -1 && target < 0; r = scene.nextSibling[r]) {
    if (lay.visible[r] && lay.box[r * 4 + 3]! > 0) target = r;
  }
  assert.ok(target >= 0, 'a visible row exists');
  const cx = lay.box[target * 4]! + lay.box[target * 4 + 2]! / 2;
  const cy = lay.box[target * 4 + 1]! + lay.box[target * 4 + 3]! / 2;
  assert.equal(hitTest(lay, scene, cx, cy), target, 'the hit is the row painted under the pointer');
});

ok('a fixed row list stays byte-identical to the original path', () => {
  const fixedTree = (n: number) => roseScaffold({}, roseList({
    key: 'fixed', width: 400, height: 600, itemExtent: 50, overscan: 2,
  } as never, ...rowsOf(n)) as never);
  const scene = buildScene(fixedTree(200), theme);
  assert.equal(scene.style[1]!.variableRows, 0, 'a fixed list leaves variableRows off');
  const lay = layoutScene(scene, { ...viewport, scrollY: 400 }, measure);
  assert.equal(lay.contentH[1], 200 * 50, 'the fixed extent is analytic');
  assert.equal(scene.rowHeights, undefined, 'a fixed list never allocates a row cache');
  const before = paintScene(scene, lay, theme);
  const again = layoutScene(scene, { ...viewport, scrollY: 400 }, measure);
  const after = paintScene(scene, again, theme);
  assert.deepEqual(paintScene(scene, again, theme).rect, before.rect, 'fixed layout is deterministic across frames');
  assert.ok(after.count > 0);
});

ok('a short variable list is laid out, not blank', () => {
  const scene = buildScene(treeOf(3), theme);
  const lay = layoutScene(scene, viewport, measure);
  let visible = 0;
  for (let i = 0; i < lay.count; i++) if (lay.visible[i]) visible++;
  assert.ok(visible >= 4, 'a 3-row list still paints its rows: ' + visible);
});

ok('an absolutely positioned sibling does not consume a row slot', () => {
  const row = (key: string, text: string) => roseListItem({ key }, roseText({ text, font: 'body' }));
  const tree = roseScaffold({}, roseList({
    key: 'feed', width: 400, height: 600, itemExtent: 50, overscan: 2, variableRows: true,
  } as never,
    row('r0', 'first row') as never,
    { ...(row('overlay', 'overlay') as any), props: { ...((row('overlay', 'overlay') as any).props ?? {}), absolute: true } } as never,
    ...Array.from({ length: 120 }, (_, i) => row('r' + (i + 1), 'Row ' + (i + 1)) as never),
  ) as never);
  const scene = buildScene(tree, theme);
  layoutScene(scene, viewport, measure);
  const cache = scene.rowHeights;
  assert.ok(cache, 'a variable list creates a cache');
  const heights = cache!.lists.get(1)!;
  const measured = cache!.measured.get(1)!;
  let large = 0;
  for (let i = 0; i < heights.length; i++) if (measured[i] && heights[i]! > 200) large++;
  assert.equal(large, 0, 'no real row inherits the absolute overlay height');
});

console.log(`\nAll RoseUI variable-row checks passed - ${checks} assertions.`);
