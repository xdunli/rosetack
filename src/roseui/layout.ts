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
  RoseScene, RoseViewport, TextMeasurer, RoseLayout,
} from './contract.js';

const f = (v: number): number => (Number.isFinite(v) ? v : 0);
const nonNeg = (v: number): number => (v > 0 ? v : 0);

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

  // Scratch buffers reused for every node - nothing is allocated per node.
  const kids = new Int32Array(n);
  const sizes = new Float64Array(n);
  const positions = new Float64Array(n);
  const crosses = new Float64Array(n);
  const crossPos = new Float64Array(n);
  const autoCross = new Uint8Array(n);
  const intrinsicW = new Float64Array(n);
  const intrinsicH = new Float64Array(n);
  const lineOf = new Int32Array(n);
  // Per-line shrink bookkeeping: a child that reached its min size stops absorbing the
  // deficit, and the leftover moves to the children still able to give.
  const shrunk = new Uint8Array(n);
  // Per-line wrap scratch, sized once for the whole tree (lines <= k <= n).
  const lineStart = new Int32Array(n + 1);
  const lineFrom = new Int32Array(n);
  const lineTo = new Int32Array(n);
  const lineHeights = new Float64Array(n);
  const crossBase = new Float64Array(n);

  // ---- pass 1: bottom-up intrinsic measurement ------------------------- Reverse preorder
  // visits children before their parent, so one linear scan is enough - no stack …
  for (let i = n - 1; i >= 0; i--) {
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

  for (let i = 0; i < n; i++) {
    const st = styles[i];
    const o = i * 4;
    const x = box[o], y = box[o + 1], w = box[o + 2], h = box[o + 3];
    const selfVisible = visible[i] !== 0;

    const innerX = x + f(st.padL);
    const innerY = y + f(st.padT);
    const innerW = nonNeg(w - f(st.padL) - f(st.padR));
    const innerH = nonNeg(h - f(st.padT) - f(st.padB));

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
      continue;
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
