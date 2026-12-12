/**
 * roseui - the layout engine. TWO LINEAR PASSES over the flat SoA tree, zero
 * allocation in either.
 *
 * Pass 1 (reverse preorder = children before parents) measures every node's
 * intrinsic size, so a container hugs its content and a text run can never
 * overflow the box that owns it. Pass 2 places boxes top-down under the
 * viewport constraints, distributing only genuinely free space to `grow`
 * children and wrapping when a row runs out of width.
 *
 * No recursion, no per-node allocation, no second parse. This is the hot path
 * the performance claim rests on.
 */
import { W } from './contract.js';
import type {
  RoseScene, RoseViewport, TextMeasurer, RoseLayout, RoseRowHeights,
} from './contract.js';

const f = (v: number): number => (Number.isFinite(v) ? v : 0);
const nonNeg = (v: number): number => (v > 0 ? v : 0);

/**
 * Per-call scratch, reused across frames. Only temporaries live here; the
 * returned layout (box/visible/content/textW) is always freshly allocated, so
 * a caller may keep a result while later frames reuse the pool.
 */
interface LayoutScratch {
  capacity: number;
  kids: Int32Array; sizes: Float64Array; positions: Float64Array;
  crosses: Float64Array; crossPos: Float64Array; autoCross: Uint8Array;
  intrinsicW: Float64Array; intrinsicH: Float64Array; lineOf: Int32Array;
  shrunk: Uint8Array; lineStart: Int32Array; lineFrom: Int32Array;
  lineTo: Int32Array; lineHeights: Float64Array; crossBase: Float64Array;
  skipped: Uint8Array;
  listHint: Uint8Array; listSpan: Float64Array; listEnd: Int32Array;
  listStride: Float64Array;
  prefixOffsets: Float64Array;
}
let pooled: LayoutScratch | null = null;

function scratchFor(n: number): LayoutScratch {
  if (pooled !== null && pooled.capacity >= n) return pooled;
  const capacity = Math.max(n, 64);
  pooled = {
    capacity,
    kids: new Int32Array(capacity),
    sizes: new Float64Array(capacity),
    positions: new Float64Array(capacity),
    crosses: new Float64Array(capacity),
    crossPos: new Float64Array(capacity),
    autoCross: new Uint8Array(capacity),
    intrinsicW: new Float64Array(capacity),
    intrinsicH: new Float64Array(capacity),
    lineOf: new Int32Array(capacity),
    shrunk: new Uint8Array(capacity),
    lineStart: new Int32Array(capacity + 1),
    lineFrom: new Int32Array(capacity),
    lineTo: new Int32Array(capacity),
    lineHeights: new Float64Array(capacity),
    crossBase: new Float64Array(capacity),
    skipped: new Uint8Array(capacity),
    listHint: new Uint8Array(capacity),
    listSpan: new Float64Array(capacity),
    listEnd: new Int32Array(capacity),
    listStride: new Float64Array(capacity),
    prefixOffsets: new Float64Array(capacity + 1),
  };
  return pooled;
}

/** Get or create the cross-frame row-height cache for a variable list. */
function rowCacheFor(scene: RoseScene, listIndex: number, rows: number, estimate: number): { heights: Float64Array; measured: Uint8Array } {
  let cache = scene.rowHeights;
  if (!cache) {
    cache = { lists: new Map(), measured: new Map() };
    scene.rowHeights = cache;
  }
  let heights = cache.lists.get(listIndex);
  let measured = cache.measured.get(listIndex);
  if (!heights || heights.length !== rows) {
    heights = new Float64Array(rows);
    heights.fill(estimate);
    cache.lists.set(listIndex, heights);
  }
  if (!measured || measured.length !== rows) {
    measured = new Uint8Array(rows);
    cache.measured.set(listIndex, measured);
  }
  return { heights, measured };
}

/** Prefix sum over row heights in the cache. Returns the start offset of each
 *  row plus the total span. O(rows) once per frame, no allocation. */
function rowOffsets(
  heights: Float64Array,
  rows: number,
  offsets: Float64Array,
): number {
  let at = 0;
  for (let r = 0; r < rows; r++) {
    offsets[r] = at;
    at += heights[r]!;
  }
  return at;
}

/** First row whose END is past `from` (binary search over the prefix sum). */
function firstRowAt(offsets: Float64Array, heights: Float64Array, rows: number, from: number): number {
  let lo = 0, hi = rows;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! + heights[mid]! <= from) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(lo, Math.max(0, rows - 1));
}

export function layoutScene(
  scene: RoseScene,
  viewport: RoseViewport,
  measure: TextMeasurer,
): RoseLayout {
  const n = scene.count;
  const box = new Float32Array(n * 4);
  const visible = new Uint8Array(n);
  const contentW = new Float32Array(n);
  const contentH = new Float32Array(n);
  const textW = new Float32Array(n);
  if (n === 0) return { count: 0, box, visible, contentW, contentH, textW };

  const styles = scene.style;
  const kinds = scene.kind;
  const strings = scene.strings;
  const vw = Math.max(0, f(viewport.width));
  const vh = Math.max(0, f(viewport.height));
  // Scroll: the document is laid out at its natural size in DOCUMENT space,
  // then shifted into VIEWPORT space; nodes outside the window are culled.
  const scrollY = Math.max(0, f(viewport.scrollY ?? 0));

  // Scratch buffers reused for every node - nothing is allocated per node, and
  // the pool survives across frames (a 10k-row list does not re-allocate 15
  // typed arrays per repaint).
  const {
    kids, sizes, positions, crosses, crossPos, autoCross,
    intrinsicW, intrinsicH, lineOf,
    // Per-line shrink bookkeeping: a child that reached its min size stops absorbing the
    // deficit, and the leftover moves to the children still able to give.
    shrunk,
    // Per-line wrap scratch, sized once for the whole tree (lines <= k <= n).
    lineStart, lineFrom, lineTo, lineHeights, crossBase,
    skipped, listHint, listSpan, listEnd, listStride, prefixOffsets,
  } = scratchFor(n);

  // ---- windowing pre-pass ------------------------------------------------
  // A List with itemExtent > 0 is a fixed-row-height virtual list: row N sits
  // at N * itemExtent, so only the rows overlapping the viewport (plus
  // `overscan` each side) can ever be painted. Mark every other row (and its
  // subtree) so both passes skip it; the List's own extent is then analytic.
  // The FIRST row is kept measured so the List still reports a real cross
  // extent. A list whose rows all fit the viewport is not windowed at all,
  // which keeps small lists byte-identical to before.
  skipped.fill(0, 0, n);
  listHint.fill(0, 0, n);
  for (let i = 0; i < n; i++) {
    const st = styles[i];
    if (kinds[i] !== W.List || !(st.itemExtent > 0)) continue;
    let rows = 0, first = -1;
    for (let c = scene.firstChild[i]; c !== -1 && c < n; c = scene.nextSibling[c]) {
      if (rows === 0) first = c;
      rows++;
    }
    // The span runs along the list's own main axis: `dir === 0` lays children
    // out left-to-right (main axis = width), `dir === 1` top-to-bottom (main =
    // height). Before this the pre-pass compared every List against the
    // viewport HEIGHT, so a long horizontal list (a photo strip, a carousel)
    // was never windowed at all.
    const mainAvail = st.dir === 0 ? vw : vh;
    if (rows === 0 || rows * st.itemExtent <= mainAvail) continue;
    listHint[i] = 1;
    listSpan[i] = rows * st.itemExtent;
    listStride[i] = st.itemExtent;
    let e = scene.nextSibling[i], a = scene.parent[i];
    while (e === -1 && a >= 0) { e = scene.nextSibling[a]; a = scene.parent[a]; }
    listEnd[i] = e === -1 ? n : e;
    // Keep the first row (and its subtree) measurable; hide the rest.
    let c = first;
    let seen = 0;
    while (c !== -1 && c < n) {
      if (seen > 0) skipped[c] = 1;
      seen++;
      c = scene.nextSibling[c];
    }
  }
  // A hidden row hides its subtree: preorder means the parent is earlier.
  for (let i = 0; i < n; i++) {
    const p = scene.parent[i];
    if (p >= 0 && skipped[p] !== 0) skipped[i] = 1;
  }

  // ---- pass 1: bottom-up intrinsic measurement ------------------------- Reverse preorder
  // visits children before their parent, so one linear scan is enough - no stack …
  for (let i = n - 1; i >= 0; i--) {
    if (skipped[i] !== 0) continue;
    const st = styles[i];
    const text = st.textIdx >= 0 ? strings[st.textIdx] : undefined;
    const leaf = scene.firstChild[i] === -1;
    let advance = 0, textBoxW = 0, textH = 0;
    // A container's own text only needs a measurement when something will align
    // it; the pass keeps allocating nothing and measuring only what it uses.
    if (text !== undefined && text.length > 0 && (leaf || st.textAlign !== 0)) {
      const m = measure(text, st.fontSize, st.fontWeight);
      advance = nonNeg(m.width);
      // Only a leaf sizes to its text; a container's own text is painted but
      // never contributes to the box its children were placed in.
      if (leaf) { textBoxW = advance + 4; textH = nonNeg(m.height); } // 4 = side bearing
    }
    textW[i] = advance;
    const padX = f(st.padL) + f(st.padR);
    const padY = f(st.padT) + f(st.padB);
    const ownW = st.w >= 0 ? st.w : Math.max(textBoxW, st.minW);
    const ownH = st.h >= 0 ? st.h : Math.max(textH, st.minH);

    let childMain = 0, childCross = 0;
    let k = 0;
    for (let c = scene.firstChild[i]; c !== -1 && c < n; c = scene.nextSibling[c]) {
      if (styles[c].absolute === 1) continue;
      k++;
      if (st.dir === 0) {
        childMain += intrinsicW[c];
        childCross = Math.max(childCross, intrinsicH[c]);
      } else {
        childMain += intrinsicH[c];
        childCross = Math.max(childCross, intrinsicW[c]);
      }
    }
    if (k > 1) childMain += nonNeg(f(st.gap)) * (k - 1);

    // A windowed List knows its full extent analytically (N rows of
    // itemExtent); its hidden rows were never measured, so only the first
    // measured row contributes the cross extent.
    if (listHint[i] === 1) childMain = listSpan[i];

    // A container with children measures to its content on both axes; an
    // explicit size still wins. A leaf measures to its own text or fixed size.
    const measuredW = k === 0 ? ownW : Math.max(ownW, (st.dir === 0 ? childMain : childCross) + padX);
    const measuredH = k === 0 ? ownH : Math.max(ownH, (st.dir === 0 ? childCross : childMain) + padY);
    intrinsicW[i] = Math.max(st.minW, measuredW);
    intrinsicH[i] = Math.max(st.minH, measuredH);
  }

  // ---- pass 2: top-down placement -------------------------------------
  const root = styles[0];
  box[0] = f(root.marL);
  box[1] = f(root.marT);
  box[2] = nonNeg(vw - f(root.marL) - f(root.marR));
  box[3] = nonNeg(vh - f(root.marT) - f(root.marB));
  visible[0] = box[2] > 0 && box[3] > 0 ? 1 : 0;

  // One node's placement: computes its children's boxes from its own. Called
  // for the ordinary preorder walk, and directly for each rendered row of a
  // windowed List (whose rows the walk skips).
  const placeNode = (i: number): void => {
    const st = styles[i];
    const o = i * 4;
    const x = box[o], y = box[o + 1], w = box[o + 2], h = box[o + 3];
    const selfVisible = visible[i] !== 0;

    const innerX = x + f(st.padL);
    const innerY = y + f(st.padT);
    const innerW = nonNeg(w - f(st.padL) - f(st.padR));
    const innerH = nonNeg(h - f(st.padT) - f(st.padB));

    // ---- windowed List: only rows inside the viewport (+overscan) ----------
    // A List with itemExtent > 0 declares a FIXED row pitch: row N starts at
    // N * itemExtent. Only rows overlapping this list's viewport (plus
    // `overscan` rows each side) are measured, laid out and painted; rows
    // outside get no box and no op. Total content height is derived
    // analytically (N * itemExtent), so scrollbars see the full list. A list
    // whose rows all fit the viewport (or itemExtent <= 0) takes the ordinary
    // path.
    if (kinds[i] === W.List && st.itemExtent > 0) {
      const stride = st.itemExtent;
      let rowCount = 0;
      for (let c = scene.firstChild[i]; c !== -1 && c < n; c = scene.nextSibling[c]) {
        if (styles[c].absolute === 1) continue;
        rowCount++;
      }
      // Same axis rule as the pre-pass: the window is measured against the
      // List's main-axis inner size (`dir === 0` is horizontal).
      const horizontalList = st.dir === 0;
      const mainInner = horizontalList ? innerW : innerH;

    const measureNode = (ii: number): void => {
      const s2 = styles[ii];
      const text = s2.textIdx >= 0 ? strings[s2.textIdx] : undefined;
      const leaf = scene.firstChild[ii] === -1;
      let advance = 0, textBoxW = 0, textH = 0;
      if (text !== undefined && text.length > 0 && (leaf || s2.textAlign !== 0)) {
        const m = measure(text, s2.fontSize, s2.fontWeight);
        advance = nonNeg(m.width);
        if (leaf) { textBoxW = advance + 4; textH = nonNeg(m.height); }
      }
      textW[ii] = advance;
      const padX = f(s2.padL) + f(s2.padR);
      const padY = f(s2.padT) + f(s2.padB);
      const ownW = s2.w >= 0 ? s2.w : Math.max(textBoxW, s2.minW);
      const ownH = s2.h >= 0 ? s2.h : Math.max(textH, s2.minH);
      let childMain = 0, childCross = 0;
      let kk = 0;
      for (let c = scene.firstChild[ii]; c !== -1 && c < n; c = scene.nextSibling[c]) {
        if (styles[c].absolute === 1) continue;
        kk++;
        if (s2.dir === 0) {
          childMain += intrinsicW[c];
          childCross = Math.max(childCross, intrinsicH[c]);
        } else {
          childMain += intrinsicH[c];
          childCross = Math.max(childCross, intrinsicW[c]);
        }
      }
      if (kk > 1) childMain += nonNeg(f(s2.gap)) * (kk - 1);
      const measuredW = kk === 0 ? ownW : Math.max(ownW, (s2.dir === 0 ? childMain : childCross) + padX);
      const measuredH = kk === 0 ? ownH : Math.max(ownH, (s2.dir === 0 ? childCross : childMain) + padY);
      intrinsicW[ii] = Math.max(s2.minW, measuredW);
      intrinsicH[ii] = Math.max(s2.minH, measuredH);
    };

      // ---- variable row heights -----------------------------------------
      // itemExtent is only an ESTIMATE here. The real height of every row
      // we have painted is remembered on the scene, so scrolling back to a
      // row uses its measured size instead of the guess. Two passes keep the
      // window honest: pick rows by the current prefix sum, measure them,
      // then recompute offsets from the updated cache and place with those.
      if (st.variableRows === 1 && rowCount > 0) {
        // A short list is laid out by the ordinary path below - taking the
        // window branch here would return before placing any child and render
        // the list blank.
        const cache = rowCacheFor(scene, i, rowCount, stride);
        // Reuse the pooled buffer: a variable list must not allocate per frame.
        const offsets = prefixOffsets.subarray(0, rowCount + 1);
        let fullSpan = rowOffsets(cache.heights, rowCount, offsets);
        if (fullSpan <= mainInner) {
          // Fall through to the ordinary path: do not return, or no child is placed.
        } else {
        const overscan = Math.max(0, st.overscan | 0);
        const localStart = 0;
        const localEnd = localStart + mainInner;

        // Gather row node indices in ordinal order once (cheap scan).
        let first = firstRowAt(offsets, cache.heights, rowCount, localStart);
        first = Math.max(0, first - overscan);
        // Locate the row node at `first`.
        let node = scene.firstChild[i];
        let ord = 0;
        while (node !== -1 && node < n && ord < first) {
          if (styles[node].absolute !== 1) ord++;
          node = scene.nextSibling[node];
        }

        // Pass A: measure each window row's real main-axis extent and cache it.
        // `measureNode` is the same routine the fixed path uses, hoisted here.
        const measureRow = (ii: number): number => {
          let end = scene.nextSibling[ii], a = scene.parent[ii];
          while (end === -1 && a >= 0 && a !== i) { end = scene.nextSibling[a]; a = scene.parent[a]; }
          const toExclusive = end !== -1 ? end : n;
          for (let j = toExclusive - 1; j >= ii; j--) measureNode(j);
          return horizontalList ? intrinsicW[ii] : intrinsicH[ii];
        };
        let last = first;
        let probe = node;
        let pOrd = first;
        while (probe !== -1 && probe < n && offsets[pOrd]! <= localEnd + stride) {
          if (styles[probe].absolute === 1) { probe = scene.nextSibling[probe]; continue; }
          const measured = measureRow(probe);
          if (measured > 0 && Math.abs(measured - cache.heights[pOrd]!) > 0.5) {
            cache.heights[pOrd] = measured;
            cache.measured[pOrd] = 1;
            fullSpan = rowOffsets(cache.heights, rowCount, offsets);
          }
          last = pOrd;
          pOrd++;
          probe = scene.nextSibling[probe];
        }
        // Overscan on the far edge: a few extra rows keep fast scrolls smooth.
        probe = scene.nextSibling[node];
        pOrd = first + 1;
        for (let extra = 0; extra < overscan && probe !== -1 && probe < n; extra++) {
          if (styles[probe].absolute === 1) { probe = scene.nextSibling[probe]; continue; }
          const measured = measureRow(probe);
          if (measured > 0 && Math.abs(measured - cache.heights[pOrd]!) > 0.5) {
            cache.heights[pOrd] = measured;
            cache.measured[pOrd] = 1;
            fullSpan = rowOffsets(cache.heights, rowCount, offsets);
          }
          last = Math.max(last, pOrd);
          pOrd++;
          probe = scene.nextSibling[probe];
        }

        // Fill every still-unmeasured row with the average of what HAS been
        // measured. A list whose itemExtent is a poor guess otherwise reports a
        // wrong content extent (and scroll mapping) until the last row is seen;
        // the measured flag stays 0, so a row is still re-measured when it
        // enters the window and the estimate never overrides a real height.
        {
          let sum = 0, count = 0;
          for (let r = 0; r < rowCount; r++) if (cache.measured[r]) { sum += cache.heights[r]!; count++; }
          if (count > 0) {
            const avg = sum / count;
            for (let r = 0; r < rowCount; r++) if (!cache.measured[r]) cache.heights[r] = avg;
          }
          fullSpan = rowOffsets(cache.heights, rowCount, offsets);
        }
        // Recompute the window from the corrected prefix sum.
        first = firstRowAt(offsets, cache.heights, rowCount, localStart);
        first = Math.max(0, first - overscan);
        node = scene.firstChild[i];
        ord = 0;
        while (node !== -1 && node < n && ord < first) {
          if (styles[node].absolute !== 1) ord++;
          node = scene.nextSibling[node];
        }
        const finalLast = Math.min(rowCount - 1, firstRowAt(offsets, cache.heights, rowCount, localEnd) + overscan);

        let maxRight = 0;
        let c2 = node;
        let ordinal = first;
        while (c2 !== -1 && c2 < n && ordinal <= finalLast) {
          if (styles[c2].absolute === 1) { c2 = scene.nextSibling[c2]; continue; }
          const co = c2 * 4;
          const along = offsets[ordinal]!;
          const extent = cache.heights[ordinal]!;
          const rowTop = horizontalList ? innerX + along : innerY + along;
          const rowH = horizontalList ? Math.max(0, innerH) : extent;
          const rowW = horizontalList ? extent : Math.max(0, innerW);
          box[co] = rowTop; box[co + 1] = horizontalList ? innerY : rowTop;
          box[co + 2] = rowW; box[co + 3] = rowH;
          const insideClip = st.clip === 0 ||
            (innerX < x + w && innerX + rowW > x && rowTop < y + h && rowTop + rowH > y);
          const insideViewport = innerX + rowW > 0 && rowTop + rowH > 0 && innerX < vw && rowTop < vh;
          visible[c2] = selfVisible && insideClip && insideViewport && rowW > 0 && rowH > 0 ? 1 : 0;
          // The row's subtree is contiguous in preorder: locate its end once.
          let end2 = scene.nextSibling[c2], up = scene.parent[c2];
          while (end2 === -1 && up >= 0 && up !== i) { end2 = scene.nextSibling[up]; up = scene.parent[up]; }
          const toExclusive2 = end2 !== -1 ? end2 : n;
          for (let j = c2; j < toExclusive2; j++) placeNode(j);
          maxRight = Math.max(maxRight, rowW);
          ordinal++;
          c2 = scene.nextSibling[c2];
        }
        contentW[i] = horizontalList ? Math.max(innerW, fullSpan) : Math.max(innerW, maxRight);
        contentH[i] = horizontalList ? Math.max(innerH, maxRight) : Math.max(innerH, fullSpan);
        return;
        }
      }

      const fullSpan = rowCount * stride;
      // Same axis rule as the pre-pass: the window is measured against the
      // List's main-axis inner size (`dir === 0` is horizontal).
      if (rowCount > 0 && fullSpan > mainInner) {
        // One node's intrinsic size, identical to pass-1's measurement, run on
        // demand for the window rows only. Reverse sweep over the row's own
        // contiguous preorder span, children before parents.


        // The List itself is shifted into viewport space by the root's
        // scrollShift, so its rows are laid out in LIST-LOCAL coordinates: row
        // N starts at N * stride. Window by the viewport intersecting that
        // local space; overscan adds rows at each edge.
        const localStart = 0;
        const localEnd = horizontalList ? vw : vh;
        const overscan = Math.max(0, st.overscan | 0);
        let first = Math.floor(localStart / stride) - overscan;
        let last = Math.floor(localEnd / stride) + overscan;
        if (first < 0) first = 0;
        if (last > rowCount - 1) last = rowCount - 1;

        let ordinal = 0;
        let maxRight = 0;
        let c = scene.firstChild[i];
        // Skip hidden sibling runs (cheap scan, no per-row layout or paint).
        while (c !== -1 && c < n && ordinal < first) {
          if (styles[c].absolute !== 1) ordinal++;
          c = scene.nextSibling[c];
        }
        while (c !== -1 && c < n && ordinal <= last) {
          if (styles[c].absolute === 1) { c = scene.nextSibling[c]; continue; }
          const co = c * 4;
          // Locate end of this row's subtree for an on-demand bottom-up
          // measurement of exactly this row.
          let end = scene.nextSibling[c], a = scene.parent[c];
          while (end === -1 && a >= 0 && a !== i) { end = scene.nextSibling[a]; a = scene.parent[a]; }
          let toExclusive: number;
          if (end !== -1) toExclusive = end;
          else {
            let e = scene.nextSibling[i], p = scene.parent[i];
            while (e === -1 && p >= 0) { e = scene.nextSibling[p]; p = scene.parent[p]; }
            toExclusive = e === -1 ? n : e;
          }
          // Fit the row into its slot: inject h = itemExtent - 4 when no height
          // was authored, cap an explicit h at itemExtent - 4, then measure.
          // The caller's style object is restored byte-identically afterwards.
          const FIT = Math.max(0, st.itemExtent - 4);
          const authoredH = styles[c].h;
          const needsInject = authoredH < 0;
          const needsCap = authoredH >= 0 && authoredH > FIT;
          if (needsInject || needsCap) {
            styles[c].h = FIT;
            for (let j = toExclusive - 1; j >= c; j--) measureNode(j);
            styles[c].h = authoredH;
            intrinsicH[c] = Math.min(intrinsicH[c], FIT);
          } else {
            for (let j = toExclusive - 1; j >= c; j--) measureNode(j);
          }

          // Vertical: rows stack top-down, each spanning the inner width.
          // Horizontal: cells sit left-to-right, each spanning the inner height.
          const rowTop = horizontalList ? innerY : innerY + ordinal * stride;
          const rowH = horizontalList ? Math.max(0, innerH) : st.itemExtent;
          const rowW = horizontalList ? st.itemExtent : Math.max(0, innerW);
          box[co] = horizontalList ? innerX + ordinal * stride : innerX; box[co + 1] = rowTop;
          box[co + 2] = rowW; box[co + 3] = rowH;
          const insideClip = st.clip === 0 ||
            (innerX < x + w && innerX + rowW > x && rowTop < y + h && rowTop + rowH > y);
          const insideViewport = innerX + rowW > 0 && rowTop + rowH > 0 && innerX < vw && rowTop < vh;
          visible[c] = selfVisible && insideClip && insideViewport && rowW > 0 && rowH > 0 ? 1 : 0;
          // Place the row's inner subtree now, in preorder: the ordinary walk
          // skips these rows, and placeNode(j) only lays out j's children.
          for (let j = c; j < toExclusive; j++) placeNode(j);
          maxRight = Math.max(maxRight, rowW);
          ordinal++;
          c = scene.nextSibling[c];
        }
        contentW[i] = horizontalList ? Math.max(innerW, fullSpan) : Math.max(innerW, maxRight);
        contentH[i] = horizontalList ? Math.max(innerH, maxRight) : Math.max(innerH, fullSpan);
        return;
      }
    }

    let k = 0;
    for (let c = scene.firstChild[i]; c !== -1 && c < n; c = scene.nextSibling[c]) {
      if (styles[c].absolute === 1) continue;
      kids[k++] = c;
    }

    const horizontal = st.dir === 0;
    const mainInner = horizontal ? innerW : innerH;
    const crossInner = horizontal ? innerH : innerW;
    const gap = nonNeg(f(st.gap));
    // Nodes translate into viewport space once, at placement; culling below
    // then works on the same coordinates the painter consumes.
    const scrollShift = i === 0 ? scrollY : 0;

    for (let j = 0; j < k; j++) {
      const cs = styles[kids[j]];
      const explicit = horizontal ? cs.w : cs.h;
      const crossExplicit = horizontal ? cs.h : cs.w;
      const intrinsicMain = horizontal ? intrinsicW[kids[j]] : intrinsicH[kids[j]];
      const intrinsicCross = horizontal ? intrinsicH[kids[j]] : intrinsicW[kids[j]];
      // Explicit size wins, else the node's own measured size. Only a grow
      // child is allowed to absorb leftover space.
      sizes[j] = explicit >= 0
        ? Math.max(horizontal ? cs.minW : cs.minH, explicit)
        : Math.max(horizontal ? cs.minW : cs.minH, intrinsicMain);
      autoCross[j] = 0;
      if (crossExplicit >= 0) crosses[j] = crossExplicit;
      else {
        crosses[j] = Math.min(crossInner, intrinsicCross);
        autoCross[j] = 1;
      }
    }

    // Grid: a fixed column count that DERIVES each cell's width from the container, so the
    // same tree reflows when the window changes width.
    let maxRight = 0, maxBottom = 0;
    const isGrid = kinds[i] === W.Grid && st.columns > 0 && k > 0;
    if (isGrid) {
      const cols = Math.min(Math.max(1, st.columns | 0), k);
      const cellW = Math.max(0, (mainInner - gap * (cols - 1)) / cols);
      const rows = Math.ceil(k / cols);
      const rowH = rows > 0 ? Math.max(0, (crossInner - gap * (rows - 1)) / rows) : 0;
      for (let j = 0; j < k; j++) {
        const c = kids[j]!;
        const co = c * 4;
        const col = j % cols;
        const row = (j - col) / cols;
        const cx = innerX + col * (cellW + gap);
        const cy = innerY + row * (rowH + gap);
        const cw = cellW;
        const ch = rowH;
        box[co] = cx; box[co + 1] = cy; box[co + 2] = cw; box[co + 3] = ch;
        const insideClip = st.clip === 0 ||
          (cx < x + w && cx + cw > x && cy < y + h && cy + ch > y);
        visible[c] = selfVisible && insideClip && cw > 0 && ch > 0 ? 1 : 0;
        maxRight = Math.max(maxRight, cx + cw - innerX);
        maxBottom = Math.max(maxBottom, cy + ch - innerY);
      }
      contentW[i] = Math.max(innerW, maxRight);
      contentH[i] = Math.max(innerH, maxBottom);
      return;
    }

    // Wrapping: when a row cannot fit all children, flow them onto further
    // lines. Each line is justified independently; the cross extent grows.
    const wrap = st.wrap === 1;
    let lines = 1;
    if (wrap && k > 0) {
      let lineUsed = 0;
      for (let j = 0; j < k; j++) {
        const need = nonNeg(sizes[j]) + (j > 0 && lineOf[kids[j - 1]] === lineOf[kids[j]] ? gap : 0);
        if (lineUsed > 0 && lineUsed + gap + nonNeg(sizes[j]) > mainInner) {
          lines++;
          lineUsed = nonNeg(sizes[j]);
        } else lineUsed += need;
      }
    }
    // Build line membership by a simple greedy walk (linear in k).
    // Reset the shared buffer's live range - a fresh array started zeroed.
    lineStart.fill(0, 0, lines + 1);
    let line = 0;
    let lineUsed = 0;
    lineStart[0] = 0;
    for (let j = 0; j < k; j++) {
      const want = nonNeg(sizes[j]) + (lineUsed > 0 ? gap : 0);
      if (wrap && lineUsed > 0 && lineUsed + want > mainInner) {
        lineStart[line + 1] = j;
        line++;
        lineUsed = nonNeg(sizes[j]);
      } else lineUsed += want;
      lineOf[kids[j]] = line;
    }
    lineStart[lines] = k;
    // Multi-line wrap: each line is as tall as its tallest child. Two phases: 1) grow +
    // cross assignment per line …
    for (let ln = 0; ln < lines; ln++) {
      lineFrom[ln] = lineStart[ln];
      lineTo[ln] = lineStart[ln + 1];
    }
    for (let ln = 0; ln < lines; ln++) {
      const from = lineFrom[ln], to = lineTo[ln];
      let usedMain = 0;
      for (let j = from; j < to; j++) usedMain += nonNeg(sizes[j]);
      const gapTotal = to - from > 1 ? gap * (to - from - 1) : 0;
      // Free space is either positive (grow) or negative (shrink) on one line,
      // never both, so exactly one branch below may touch `sizes`.
      const slack = mainInner - gapTotal - usedMain;
      if (slack < 0) {
        // Shrink: the children that authored a shrink factor give the overflow back,
        // weighted by their own factor and floored at their min size.
        let deficit = -slack;
        for (let pass = 0; pass <= to - from && deficit > 0; pass++) {
          let shrinkSum = 0;
          for (let j = from; j < to; j++) {
            if (shrunk[j] !== 0) continue;
            shrinkSum += Math.max(0, f(styles[kids[j]].shrink));
          }
          if (shrinkSum <= 0) break;
          const perShrink = deficit / shrinkSum;
          let given = 0;
          for (let j = from; j < to; j++) {
            if (shrunk[j] !== 0) continue;
            const factor = Math.max(0, f(styles[kids[j]].shrink));
            if (factor <= 0) continue;
            const floor = horizontal ? styles[kids[j]].minW : styles[kids[j]].minH;
            const room = nonNeg(sizes[j] - nonNeg(floor));
            const take = Math.min(perShrink * factor, room);
            sizes[j] -= take;
            given += take;
            // A child that spent its whole room stops competing; one that was
            // only partially spent keeps absorbing on the next pass.
            if (take >= room) shrunk[j] = 1;
          }
          if (given <= 0) break;
          deficit -= given;
        }
        // Deficit this line could not return (every shrink child floored) is
        // simply left as overflow - the node still paints past its parent,
        // which is the documented floor behaviour, not a silent clip.
      } else {
        let growSum = 0;
        for (let j = from; j < to; j++) growSum += Math.max(0, f(styles[kids[j]].grow));
        const perGrow = growSum > 0 ? slack / growSum : 0;
        for (let j = from; j < to; j++) {
          sizes[j] += perGrow * Math.max(0, f(styles[kids[j]].grow));
        }
      }
      for (let j = from; j < to; j++) {
        // autoCross was seeded with the direction-correct intrinsic size above. Wrapping
        // only changes line membership …
        if (autoCross[j] === 1) {
          crosses[j] = Math.min(crossInner, horizontal ? intrinsicH[kids[j]] : intrinsicW[kids[j]]);
        }
      }
    }
    // Sizes are final for this node, so the per-line shrink flags are reset
    // for the next node that reuses the buffer.
    for (let j = 0; j < k; j++) shrunk[j] = 0;
    for (let ln = 0; ln < lines; ln++) {
      let lineMax = 0;
      const from = lineFrom[ln], to = lineTo[ln];
      for (let j = from; j < to; j++) lineMax = Math.max(lineMax, nonNeg(crosses[j]));
      lineHeights[ln] = lineMax;
    }
    // A container that keeps everything on ONE line owns the whole content box on the cross
    // axis, so that line spans it.
    if (lines === 1) lineHeights[0] = Math.max(crossInner, lineHeights[0]);

    // Cross-axis stretch: an auto-cross child fills its line. An authored cross size is a
    // promise, so only the auto case moves …
    if (st.align === 3) {
      for (let j = 0; j < k; j++) {
        if (autoCross[j] === 0) continue;
        const target = lineHeights[lineOf[kids[j]]];
        if (target !== undefined) crosses[j] = Math.max(nonNeg(crosses[j]), target);
      }
    }
    let crossRun = 0;
    for (let ln = 0; ln < lines; ln++) {
      crossBase[ln] = crossRun;
      crossRun += lineHeights[ln];
    }
    for (let ln = 0; ln < lines; ln++) {
      const from = lineFrom[ln], to = lineTo[ln];
      let usedMain = 0;
      for (let j = from; j < to; j++) usedMain += nonNeg(sizes[j]);
      const gapTotal = to - from > 1 ? gap * (to - from - 1) : 0;
      const free = nonNeg(mainInner - gapTotal - usedMain);

      let cursor = 0;
      let spacing = gap;
      switch (st.justify) {
        case 1: cursor = free / 2; break;
        case 2: cursor = free; break;
        case 3: spacing = to - from > 1 ? gap + free / (to - from - 1) : gap; break;
        case 4: cursor = to > from ? free / (2 * (to - from)) : 0;
                spacing = to > from ? gap + free / (to - from) : gap; break;
        case 5: cursor = to > from ? free / (to - from + 1) : 0;
                spacing = to > from ? gap + free / (to - from + 1) : gap; break;
        default: break;
      }
      for (let j = from; j < to; j++) {
        positions[j] = cursor;
        cursor += nonNeg(sizes[j]) + spacing;
        switch (st.align) {
          case 1: crossPos[j] = crossBase[ln] + (lineHeights[ln] - nonNeg(crosses[j])) / 2; break;
          case 2: crossPos[j] = crossBase[ln] + lineHeights[ln] - nonNeg(crosses[j]); break;
          default: crossPos[j] = crossBase[ln]; break;
        }
      }
    }

    for (let j = 0; j < k; j++) {
      const c = kids[j];
      const cs = styles[c];
      const co = c * 4;
      const mw = nonNeg(sizes[j]);
      const cw = nonNeg(crosses[j]);
      const cx = horizontal ? innerX + positions[j] : innerX + crossPos[j];
      const cy = (horizontal ? innerY + crossPos[j] : innerY + positions[j]) - scrollShift;
      const cWidth = horizontal ? mw : cw;
      const cHeight = horizontal ? cw : mw;
      const bx = cx + f(cs.marL);
      const by = cy + f(cs.marT);
      const bw = nonNeg(cWidth - f(cs.marL) - f(cs.marR));
      const bh = nonNeg(cHeight - f(cs.marT) - f(cs.marB));
      box[co] = bx; box[co + 1] = by; box[co + 2] = bw; box[co + 3] = bh;
      const insideClip = st.clip === 0 ||
        (bx < x + w && bx + bw > x && by < y + h && by + bh > y);
      const insideViewport = bx + bw > 0 && by + bh > 0 && bx < vw && by < vh;
      visible[c] = selfVisible && insideClip && insideViewport && bw > 0 && bh > 0 ? 1 : 0;
      maxRight = Math.max(maxRight, bx + bw - innerX);
      // The box is in viewport space; the scrollable extent is in document
      // space. Add the shift back or scrolling shortens the document itself.
      maxBottom = Math.max(maxBottom, by + bh - innerY + scrollShift);
    }

    // Absolute children: x/y relative to the parent box, no flow space.
    for (let c = scene.firstChild[i]; c !== -1 && c < n; c = scene.nextSibling[c]) {
      const cs = styles[c];
      if (cs.absolute !== 1) continue;
      const co = c * 4;
      const aw = cs.w >= 0 ? cs.w : Math.min(innerW, intrinsicW[c]);
      const ah = cs.h >= 0 ? cs.h : Math.min(innerH, intrinsicH[c]);
      const bx = x + f(cs.x) + f(cs.marL);
      const by = y + f(cs.y) + f(cs.marT) - scrollShift;
      const bw = nonNeg(aw - f(cs.marL) - f(cs.marR));
      const bh = nonNeg(ah - f(cs.marT) - f(cs.marB));
      box[co] = bx; box[co + 1] = by; box[co + 2] = bw; box[co + 3] = bh;
      const insideClip = st.clip === 0 ||
        (bx < x + w && bx + bw > x && by < y + h && by + bh > y);
      visible[c] = selfVisible && insideClip && bw > 0 && bh > 0 ? 1 : 0;
      maxRight = Math.max(maxRight, bx + bw - innerX);
      maxBottom = Math.max(maxBottom, by + bh - innerY + scrollShift);
    }

    // Scrollable extent can exceed the viewport; that is what a scroll view
    // consumes on the native side.
    contentW[i] = Math.max(innerW, maxRight);
    contentH[i] = Math.max(innerH, maxBottom);
  };

  for (let i = 0; i < n; i++) {
    if (skipped[i] !== 0) continue;
    placeNode(i);
  }

  return { count: n, box, visible, contentW, contentH, textW };
}

/** Deepest visible interactive node containing the point, else -1. */
export function hitTest(
  layout: RoseLayout,
  scene: RoseScene,
  x: number,
  y: number,
): number {
  if (layout.count === 0) return -1;
  const vp = 0;
  if (!(x >= 0 && x < layout.box[vp + 2] && y >= 0 && y < layout.box[vp + 3])) return -1;
  for (let i = layout.count - 1; i >= 0; i--) {
    if (layout.visible[i] === 0 || (scene.flags[i] & 1) === 0) continue;
    const o = i * 4;
    const bx = layout.box[o], by = layout.box[o + 1];
    const bw = layout.box[o + 2], bh = layout.box[o + 3];
    if (!(x >= bx && x < bx + bw && y >= by && y < by + bh)) continue;
    // A disabled control absorbs the hit: never fall through to an actionable
    // ancestor (a Tabs parent, a card) behind it.
    if (scene.style[i]!.state === 4) return -1;
    return i;
  }
  return -1;
}

/** Union of the given boxes as [x,y,w,h]; zeros for an empty selection. */
export function unionBox(layout: RoseLayout, indices: Uint32Array): Float32Array {
  const out = new Float32Array(4);
  if (indices.length === 0) return out;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let found = false;
  for (const i of indices) {
    const o = i * 4;
    if (o + 3 >= layout.box.length) continue;
    const w = layout.box[o + 2], h = layout.box[o + 3];
    if (!(w > 0) || !(h > 0)) continue;
    found = true;
    minX = Math.min(minX, layout.box[o]);
    minY = Math.min(minY, layout.box[o + 1]);
    maxX = Math.max(maxX, layout.box[o] + w);
    maxY = Math.max(maxY, layout.box[o + 1] + h);
  }
  if (!found) return out;
  out[0] = minX; out[1] = minY;
  out[2] = nonNeg(maxX - minX); out[3] = nonNeg(maxY - minY);
  return out;
}
