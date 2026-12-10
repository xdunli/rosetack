/**
 * paintScene: one preorder pass over visible nodes -> a deterministic display
 * list. A sizing pre-pass fixes the exact op capacity, so the main emit pass
 * writes into preallocated typed arrays and allocates nothing.
 */
import { OP, W, NO_STRING } from './contract.js';
import type {
  RoseScene, RoseLayout, RoseTheme, RoseDisplayList,
} from './contract.js';
import {
  encodeDisplayList, frameBytes, opName,
} from './wire.js';

type Emit = (
  op: number, node: number, x: number, y: number, w: number, h: number,
  color: number, p0: number, p1: number, text: number,
) => void;

// Mirrors tokens.withAlpha/pack (replace alpha byte, keep RGB exactly), inlined
// so paint.ts honors the import whitelist (no tokens.js dependency).
const withAlpha = (c: number, a: number): number => {
  const t = a < 0 ? 0 : a > 1 ? 1 : a;
  return (((Math.round(t * 255) & 0xff) << 24) | (c & 0x00ffffff)) >>> 0;
};

/** Scale a color's alpha by a 0..1 factor, keeping RGB exactly. This is how a
 *  node's authored `opacity` reaches the wire: every op the node emits takes its
 *  own alpha, so one shell-side painter draws the fade on every platform. */
const scaleAlpha = (c: number, factor: number): number => {
  if (factor >= 1) return c >>> 0;
  const k = factor <= 0 ? 0 : factor;
  const a = Math.round(((c >>> 24) & 0xff) * k) & 0xff;
  return ((a << 24) | (c & 0x00ffffff)) >>> 0;
};

/** Mix two packed colors in RGB space; used only for hover/pressed tints. */
const blend = (a: number, b: number, t: number): number => {
  const k = t < 0 ? 0 : t > 1 ? 1 : t;
  const ar = (a >>> 16) & 0xff, ag = (a >>> 8) & 0xff, ab = a & 0xff;
  const br = (b >>> 16) & 0xff, bg = (b >>> 8) & 0xff, bb = b & 0xff;
  const r = Math.round(ar + (br - ar) * k);
  const g = Math.round(ag + (bg - ag) * k);
  const bl = Math.round(ab + (bb - ab) * k);
  return (((a >>> 24) & 0xff) << 24 | r << 16 | g << 8 | bl) >>> 0;
};

/** Resolve variant + interaction state into the concrete pixels of a node.
 *  Deterministic: no randomness, no time, no palette key iteration. */
function stateColors(rawBg: number, rawFg: number, state: number, variant: number,
                     palette: RoseTheme['palette']): { bg: number; fg: number; border: number } {
  let bg = rawBg, fg = rawFg;
  switch (variant) {
    case 1: bg = palette.surfaceAlt; fg = palette.onSurface; break;   // neutral
    case 2: bg = palette.danger; fg = palette.onBrand; break;
    case 3: bg = palette.success; fg = palette.onBrand; break;
    case 4: bg = palette.warning; fg = palette.onBrand; break;
    case 5: bg = palette.info; fg = palette.onBrand; break;
    case 6: bg = withAlpha(rawBg, 0); break;                           // outline
    case 7: bg = withAlpha(rawBg, 0); break;                           // ghost
    default: break;                                                    // brand
  }
  const outlineish = variant === 6;
  let border = outlineish ? palette.outline : 0;
  let borderWidth = 0;
  switch (state) {
    case 1: bg = blend(bg, palette.onBrand, 0.14); break;              // hover
    case 2: bg = blend(bg, palette.shadow, 0.26); break;               // pressed
    case 3: border = palette.info; borderWidth = 2; break;             // focus ring
    case 4: bg = withAlpha(bg, 0.42); fg = withAlpha(fg, 0.45); break; // disabled
    default: break;
  }
  if (outlineish) { border = blend(border, palette.brand, 0.35); borderWidth = Math.max(borderWidth, 1); }
  return { bg, fg, border: borderWidth > 0 ? border : 0 };
}

export function paintScene(scene: RoseScene, layout: RoseLayout, theme: RoseTheme): RoseDisplayList {
  const n = Math.min(scene.count, layout.count);
  const kinds = scene.kind;
  const styles = scene.style;
  const strings = scene.strings;
  const box = layout.box;
  const visible = layout.visible;
  // Advance widths come from the layout pass, so a run is aligned with the
  // same metrics that sized its box.
  const advanceOf = layout.textW;
  const palette = theme.palette;
  const elev = theme.elevation;

  const strAt = (idx: number): string =>
    idx >= 0 && idx < strings.length ? strings[idx]
      : idx - strings.length < extra.length ? extra[idx - strings.length] : '';

  // Labels synthesized during painting (chart bar values) live here; their
  // string indices start after the scene's own table.
  const extra: string[] = [];
  const internLabel = (label: string): number => {
    extra.push(label);
    return strings.length + extra.length - 1;
  };

  // Scratch for the Gradient end-ARGB bit-cast, reused for every node.
  const gradBits = new Uint32Array(1);
  const gradView = new Float32Array(gradBits.buffer);

  // Effective opacity per node: a container's authored opacity fades its whole subtree, the
  // way a group opacity does everywhere else.
  const fadeOf = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const own = styles[i].opacity;
    const parent = scene.parent[i];
    const inherited = i > 0 && parent >= 0 ? fadeOf[parent]! : 1;
    fadeOf[i] = own >= 1 ? inherited : inherited * Math.max(0, own);
  }
  // The node currently being painted. Its effective opacity is folded into every color it
  // emits by the sink below …
  let activeFade = 1;

  // Single source of truth for one visible node's op sequence (painter order).
  // Node indices are preorder positions, so a linear scan is preorder.
  const forEachOp = (i: number, emit: Emit, sizing = false): void => {
    const s = styles[i];
    const kind = kinds[i];
    const x = box[i * 4], y = box[i * 4 + 1], w = box[i * 4 + 2], h = box[i * 4 + 3];
    const ti = s.textIdx;
    // Variant + state are resolved once here; every shell draws the resulting
    // color, so a disabled button looks disabled on all platforms alike.
    const resolved = stateColors(s.bg, s.fg, s.state, s.variant, palette);
    const bg = resolved.bg;
    const fg = resolved.fg;
    const stateBorder = resolved.border;
    // A pill radius (radius scale index 6 = 999) must never exceed half the
    // shorter side, or a small box draws as a lens instead of a capsule.
    const radius = Math.min(s.radius, Math.min(w, h) * 0.5);
    // Text lives in the CONTENT box, not the padding box - otherwise the first
    // glyph is clipped by the widget's own rounded corner.
    const tx = x + s.padL, ty = y + s.padT;
    const tw = Math.max(0, w - s.padL - s.padR), th = Math.max(0, h - s.padT - s.padB);
    // Disabled nodes also drop their elevation so they read as inactive.
    const elevation = s.state === 4 ? 0 : s.elevation;

    // Shadow: ROSE_ELEVATION[i].alpha is a 0..1 fraction over opaque shadow RGB.
    if (elevation > 0) {
      const ei = elev.length ? Math.min(Math.max(elevation | 0, 0), elev.length - 1) : -1;
      const alpha = ei >= 0 ? elev[ei].alpha : 0;
      const blur = ei >= 0 ? elev[ei].blur : 0;
      const oy = ei >= 0 ? elev[ei].y : 0;
      emit(OP.Shadow, i, x, y, w, h, withAlpha(palette.shadow, alpha), blur, oy, NO_STRING);
    }
    // Clip opens a scope; the matching Restore closes it AFTER this node's children, so a
    // clipped child is actually clipped (an adjacent pair was a no-op in every renderer).
    if (s.clip === 1) emit(OP.Clip, i, x, y, w, h, 0, 0, 0, NO_STRING);
    // Fill when bg alpha > 0: rounded when radius > 0. A gradient replaces the
    // solid fill, so it does not draw both.
    if (s.gradientTo === 0 && ((bg >>> 24) & 0xff) > 0) {
      if (radius > 0) emit(OP.RoundedRect, i, x, y, w, h, bg, radius, 0, NO_STRING);
      else emit(OP.Rect, i, x, y, w, h, bg, 0, 0, NO_STRING);
    }
    // Gradient: param1 carries the end ARGB as raw bits (bit-cast u32->f32).
    if (s.gradientTo !== 0) {
      gradBits[0] = s.gradientTo >>> 0;
      emit(OP.Gradient, i, x, y, w, h, bg, s.gradientAngle, gradView[0], NO_STRING);
    }
    // Image: the src string rides in the text slot, like every other payload.
    if (kind === W.Image && s.srcIdx >= 0)
      emit(OP.Image, i, x, y, w, h, bg, radius, 0, s.srcIdx);
    // Border: the node's own stroke, plus a focus/outline ring from its state.
    if (s.borderW > 0)
      emit(OP.Border, i, x, y, w, h, s.borderColor, radius, s.borderW, NO_STRING);
    if (stateBorder > 0) {
      // A focus halo behind the ring: keyboard focus reads as a soft glow
      // (the same shape the ring traces), not a hard 2px line.
      emit(OP.Shadow, i, x - 1, y - 1, w + 2, h + 2,
        withAlpha(stateBorder, 0.35), 8, 0, NO_STRING);
      emit(OP.Border, i, x - 1, y - 1, w + 2, h + 2, stateBorder,
        radius > 0 ? radius + 1 : 0, 2, NO_STRING);
    }
    // Text (Avatar/Icon text is emitted once by their accent instead).
    if (ti >= 0 && strAt(ti).length > 0 && kind !== W.Avatar && kind !== W.Icon
        && kind !== W.Native && tw > 0 && th > 0) {
      // A Chart keeps its caption in a reserved top band; centring it in the
      // full box would put it straight through the bars.
      const chartLabel = kind === W.Chart
        ? Math.min(th * 0.3, s.lineHeight + 6) : th;
      // A field's typed value can outgrow its box. Scissor the glyphs only:
      // the border and the focus ring sit on (and just outside) the box.
      const clipText = kind === W.Input;
      if (clipText) emit(OP.Clip, i, tx, ty, tw, chartLabel, 0, 0, 0, NO_STRING);
      // Horizontal alignment moves ONLY the run's origin inside the content box; the
      // emitted box keeps its geometry, so hit regions and clipping are unchanged.
      let textX = tx;
      if (s.textAlign !== 0) {
        const slack = Math.max(0, tw - advanceOf[i]!);
        textX = s.textAlign === 1 ? tx + slack * 0.5 : tx + slack;
      }
      emit(OP.Text, i, textX, ty, tw, chartLabel, fg, s.fontSize, s.fontWeight, ti);
      if (clipText) emit(OP.Restore, i, 0, 0, 0, 0, 0, 0, 0, NO_STRING);
    }

    // Kind-specific accents.
    switch (kind) {
      case W.Native:
        // One fixed op: the host embeds the view at this rect. No fill, text or
        // border is painted for the slot itself; params ride in the text slot.
        emit(OP.Native, i, x, y, w, h, 0, 0, 0, s.srcIdx);
        break;
      case W.Progress:
      case W.Slider: {
        const ratio = s.max > 0 ? Math.min(Math.max(s.value / s.max, 0), 1) : 0;
        // The authored box is a touch target; the visual track is a thin band
        // centred inside it. A full-height fill turned sliders into capsules.
        const band = Math.max(3, Math.min(8, h * 0.25));
        const by = y + (h - band) * 0.5;
        const br = Math.min(band * 0.5, 4);
        emit(OP.RoundedRect, i, x, by, w, band, s.bg, br, 0, NO_STRING);
        if (ratio > 0)
          emit(OP.RoundedRect, i, x, by, w * ratio, band, fg, br, 0, NO_STRING);
        if (kind === W.Slider) {
          const knob = Math.max(10, Math.min(22, h * 0.5));
          const kx = x + w * ratio - knob * 0.5;
          emit(OP.Circle, i, kx, y + (h - knob) * 0.5, knob, knob,
            palette.surfaceRaised, 0, 0, NO_STRING);
          emit(OP.Border, i, kx, y + (h - knob) * 0.5, knob, knob,
            fg, knob * 0.5, 2, NO_STRING);
        }
        break;
      }
      case W.Switch: {
        const trackH = Math.max(12, Math.min(h, 28));
        const ty2 = y + (h - trackH) * 0.5;
        const on = s.active === 1;
        emit(OP.RoundedRect, i, x, ty2, w, trackH,
          on ? palette.brand : palette.outlineSoft, trackH * 0.5, 0, NO_STRING);
        const knob = trackH - 4;
        const kx = on ? x + w - knob - 2 : x + 2;
        emit(OP.Circle, i, kx, ty2 + 2, knob, knob,
          palette.onBrand, 0, 0, NO_STRING);
        break;
      }
      case W.Divider:
        emit(OP.Line, i, x, y + h * 0.5, x + w, y + h * 0.5, s.bg, s.h > 0 ? s.h : 1, 0, NO_STRING);
        break;
      case W.Avatar:
      case W.Icon:
        // Author-supplied text is the initials / glyph; NO_STRING draws nothing.
        emit(OP.Text, i, x, y, w, h, fg, s.fontSize, s.fontWeight,
          ti >= 0 && strAt(ti).length > 0 ? ti : NO_STRING);
        break;
      case W.Chart: {
        const bars = Math.max(1, Math.min(16, s.columns > 0 ? (s.columns | 0) : 4));
        const bw = w / bars;
        // Reserve a caption band: the Chart's own text is painted in the
        // content box, so bars must start below it or they cover the label.
        const labelH = ti >= 0 && strAt(ti).length > 0
          ? Math.min(h * 0.3, s.lineHeight + 6) : 0;
        const plotY = y + labelH;
        const plotH = Math.max(0, h - labelH);
        const captionFs = Math.max(8, Math.min(11, s.fontSize));
        for (let b = 0; b < bars; b++) {
          const frac = 0.25 + 0.7 * ((((b * 7 + 3) % 11) / 10));
          const bh = plotH * frac;
          emit(OP.Rect, i, x + b * bw, plotY + plotH - bh, Math.max(0, bw - 1), bh,
            palette.brand, 0, 0, NO_STRING);
          // Value label above each bar: the number the bar represents,
          // painted in the caption size so every bar is readable.
          const pct = Math.round(frac * 100);
          const label = String(pct);
          emit(OP.Text, i, x + b * bw, Math.max(y, plotY + plotH - bh - captionFs - 2),
            Math.max(0, bw - 1), captionFs + 2,
            // The sizing pass ignores the text slot; interning there would
            // add labels that no op references and the remap drops anyway.
            palette.onSurface, captionFs, 400, sizing ? NO_STRING : internLabel(label));
        }
        break;
      }
      case W.Table: {
        const seps = Math.max(1, Math.min(15, Math.floor(h / 32) - 1));
        for (let r = 0; r < seps; r++) {
          const ly = y + ((r + 1) / (seps + 1)) * h;
          emit(OP.Line, i, x, ly, x + w, ly, palette.outlineSoft, 1, 0, NO_STRING);
        }
        break;
      }
      case W.Tabs: {
        // Underline the ACTIVE BAND's real box: authored bands can differ in
        // width, and the parent box includes padding and gaps.
        const active = Math.max(0, s.value | 0);
        let band = -1;
        let ordinal = 0;
        for (let c = scene.firstChild[i]; c !== -1 && c < n; c = scene.nextSibling[c]) {
          if (ordinal === active) { band = c; break; }
          ordinal++;
        }
        if (band >= 0) {
          const co = band * 4;
          emit(OP.Rect, i, box[co]!, y + h - 3, box[co + 2]!, 3, palette.brand, 0, 0, NO_STRING);
        } else {
          const tabs = Math.max(1, s.columns | 0);
          const tw = w / tabs;
          const idx = Math.min(active, tabs - 1);
          emit(OP.Rect, i, x + idx * tw, y + h - 3, tw, 3, palette.brand, 0, 0, NO_STRING);
        }
        break;
      }
    }
  };

  const isVisible = (i: number): boolean => i < visible.length && visible[i] !== 0;

  // Last preorder index of each node's subtree. Reverse preorder visits
  // children before parents, so one backward pass is exact.
  const subtreeEnd = new Int32Array(n);
  for (let i = 0; i < n; i++) subtreeEnd[i] = i;
  for (let i = n - 1; i >= 1; i--) {
    const p = scene.parent[i];
    if (p >= 0 && p < n && subtreeEnd[p] < subtreeEnd[i]) subtreeEnd[p] = subtreeEnd[i];
  }

  // Sizing pass: exact op capacity.
  // A clipped node contributes one extra Restore, emitted after its subtree.
  let cap = 0;
  const countSink: Emit = () => { cap++; };
  for (let i = 0; i < n; i++) if (isVisible(i)) { activeFade = fadeOf[i]!; forEachOp(i, countSink, true); }
  for (let i = 0; i < n; i++) if (isVisible(i) && styles[i].clip === 1) cap++;

  const op = new Uint8Array(cap);
  const node = new Uint32Array(cap);
  const rect = new Float32Array(cap * 4);
  const color = new Uint32Array(cap);
  const param0 = new Float32Array(cap);
  const param1 = new Float32Array(cap);
  const text = new Uint32Array(cap);

  // Main pass: writes into the preallocated arrays, zero allocations.
  let p = 0;
  const writeSink: Emit = (o, nd, x, y, w, h, c, q0, q1, t) => {
    op[p] = o;
    node[p] = nd;
    rect[p * 4] = x; rect[p * 4 + 1] = y; rect[p * 4 + 2] = w; rect[p * 4 + 3] = h;
    color[p] = activeFade >= 1 ? c : scaleAlpha(c, activeFade);
    param0[p] = q0;
    param1[p] = q1;
    text[p] = t;
    p++;
  };
  // Restores: a clipped node's Restore lands right after its last descendant.
  {
    // A clipped node opens a scope that must close after its subtree. Nested
    // scopes close inner-first; sibling scopes close in the order they opened.
    const pending: number[] = [];
    const closeTop = (): void => {
      const top = pending.pop()!;
      writeSink(OP.Restore, top, box[top * 4], box[top * 4 + 1],
        box[top * 4 + 2], box[top * 4 + 3], 0, 0, 0, NO_STRING);
    };
    for (let i = 0; i < n; i++) {
      if (!isVisible(i)) continue;
      // Close every scope whose subtree ended at the PREVIOUS node. A scope
      // must stay open through its own last descendant's ops.
      for (let k = pending.length - 1; k >= 0; k--) {
        if (subtreeEnd[pending[k]!]! < i) closeTop();
        else break;
      }
      activeFade = fadeOf[i]!;
      forEachOp(i, writeSink);
      if (styles[i].clip === 1) {
        pending.push(i);
        // A clipped leaf opens and closes at once.
        if (subtreeEnd[i]! === i) closeTop();
      }
    }
    while (pending.length > 0) closeTop();
  }
  if (p !== cap) throw new Error(`paintScene: op count mismatch (${p} != ${cap})`);

  const width = n > 0 ? box[2] : 0;   // root box = logical viewport
  const height = n > 0 ? box[3] : 0;
  // The scene table also interns every widget key and action id; no op paints
  // those. Drop unreferenced strings so every frame ships only drawn text.
  const all = strings.concat(extra);
  const remap = new Uint32Array(all.length).fill(NO_STRING);
  let kept = 0;
  for (let o = 0; o < cap; o++) {
    const t = text[o]!;
    if (t !== NO_STRING && t < all.length && remap[t] === NO_STRING) {
      remap[t] = kept++;
    }
  }
  const lean = new Array<string>(kept);
  for (let i = 0; i < all.length; i++) {
    const slot = remap[i]!;
    if (slot !== NO_STRING) lean[slot] = all[i]!;
  }
  for (let o = 0; o < cap; o++) {
    const t = text[o]!;
    if (t !== NO_STRING && t < all.length) text[o] = remap[t]!;
  }
  const draft: RoseDisplayList = {
    count: cap, op, node, rect, color, param0, param1, text,
    strings: lean,
    flags: theme.name === 'dark' ? 2 : 0,
    width, height, hash: '',
  };
  // The hash is a build-time identity, not a rendering input: the browser
  // engine paints thousands of frames and never hashes one.
  return draft;
}

export function displayListStats(
  dl: RoseDisplayList,
): { ops: number; byOp: Record<string, number>; bytes: number } {
  const counts = new Uint32Array(256);
  for (let o = 0; o < dl.count; o++) counts[dl.op[o] & 0xff]++;
  // Keys inserted in ascending opcode order -> deterministic key order.
  const byOp: Record<string, number> = {};
  for (let code = 0; code < 256; code++)
    if (counts[code] > 0) byOp[opName(code)] = counts[code];
  return { ops: dl.count, byOp, bytes: frameBytes(dl) };
}
