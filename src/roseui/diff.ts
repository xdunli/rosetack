/** Incremental diff over authored widget trees. Indices are preorder positions. */
import type { RoseLayout, RosePatch, RoseWidget } from './contract.js';

interface FlatNode {
  readonly widget: RoseWidget;
  readonly children: number[];
}

function flatten(root: RoseWidget): FlatNode[] {
  const out: FlatNode[] = [];
  const walk = (w: RoseWidget): number => {
    const i = out.length;
    const node: FlatNode = { widget: w, children: [] };
    out.push(node);
    for (const c of w.children) node.children.push(walk(c));
    return i;
  };
  walk(root);
  return out;
}

function subtreeSize(nodes: readonly FlatNode[], i: number): number {
  let n = 1;
  for (const c of nodes[i]!.children) n += subtreeSize(nodes, c);
  return n;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  const p: unknown = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

/** Structural equality with sorted own keys; never JSON.stringify unsorted objects. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i]!;
    if (k !== kb[i] || !Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqual(a[k], b[k])) return false;
  }
  return true;
}

function keyOf(w: RoseWidget): string | undefined {
  const k: unknown = w.props.key;
  return typeof k === 'string' ? k : undefined;
}

export function diffWidgets(prev: RoseWidget, next: RoseWidget, layout?: RoseLayout): RosePatch {
  const P = flatten(prev);
  const N = flatten(next);
  const dirty: number[] = [];
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  let structural = false;

  // unchanged counts matched pairs (frozen semantics), so dirty is a subset of it
  // and prev = unchanged + removed, next = unchanged + added.
  const align = (pi: number, ni: number): void => {
    unchanged++;
    const a = P[pi]!.widget;
    const b = N[ni]!.widget;
    const kindChanged = a.kind !== b.kind;
    const countChanged = a.children.length !== b.children.length;
    if (kindChanged || countChanged || !deepEqual(a.props, b.props)) dirty.push(ni);
    if (kindChanged || countChanged) structural = true;

    const pc = P[pi]!.children;
    const nc = N[ni]!.children;
    const byKey = new Map<string, number[]>();
    for (let j = 0; j < nc.length; j++) {
      const k = keyOf(N[nc[j]!]!.widget);
      if (k === undefined) continue;
      const list = byKey.get(k);
      if (list) list.push(j);
      else byKey.set(k, [j]);
    }
    const used = new Uint8Array(nc.length);
    const paired = new Uint8Array(pc.length);
    const pairs: Array<readonly [number, number]> = [];
    for (let i = 0; i < pc.length; i++) {
      const k = keyOf(P[pc[i]!]!.widget);
      if (k === undefined) continue;
      const candidates = byKey.get(k);
      const j = candidates?.find(c => used[c] === 0);
      if (j === undefined) continue;
      used[j] = 1;
      paired[i] = 1;
      pairs.push([i, j]);
    }
    for (let i = 0; i < pc.length; i++) {
      if (paired[i] === 1 || i >= nc.length || used[i] === 1) continue;
      const pk = keyOf(P[pc[i]!]!.widget);
      const nk = keyOf(N[nc[i]!]!.widget);
      // both keyed but different keys => distinct identities, never a positional match
      if (pk !== undefined && nk !== undefined && pk !== nk) continue;
      used[i] = 1;
      paired[i] = 1;
      pairs.push([i, i]);
    }
    for (const [i, j] of pairs) align(pc[i]!, nc[j]!);
    for (let i = 0; i < pc.length; i++) if (paired[i] === 0) removed += subtreeSize(P, pc[i]!);
    for (let j = 0; j < nc.length; j++) if (used[j] === 0) added += subtreeSize(N, nc[j]!);
  };

  align(0, 0);
  if (added > 0 || removed > 0) structural = true;

  const dirtyArr = Uint32Array.from(dirty.sort((x, y) => x - y));
  const dirtyRect = new Float32Array(4);
  if (layout && dirtyArr.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const i of dirtyArr) {
      const o = i * 4;
      if (o + 3 >= layout.box.length) continue;
      const x = layout.box[o]!;
      const y = layout.box[o + 1]!;
      const w = Math.max(0, layout.box[o + 2]!);
      const h = Math.max(0, layout.box[o + 3]!);
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + w);
      maxY = Math.max(maxY, y + h);
    }
    if (minX <= maxX && minY <= maxY) {
      dirtyRect[0] = minX;
      dirtyRect[1] = minY;
      dirtyRect[2] = maxX - minX;
      dirtyRect[3] = maxY - minY;
    }
  }
  return { dirty: dirtyArr, dirtyRect, added, removed, unchanged, structural };
}

/**
 * A smart renderer clears only the union of dirty boxes and must re-run paint
 * for EVERY node whose box intersects that region (overlapping ops would
 * otherwise vanish), not just patch.dirty.length. The layout must be the NEXT
 * tree's layout, matching the indices in patch.dirty. Boxes are recomputed from
 * layout so the count is exact even when diffWidgets was called without one.
 */
export function applyPatch(
  patch: RosePatch,
  layout: RoseLayout,
): { repaintNodes: number; fullRepaintNodes: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const r = patch.dirtyRect;
  if (r[2]! > 0 && r[3]! > 0) {
    minX = r[0]!;
    minY = r[1]!;
    maxX = r[0]! + r[2]!;
    maxY = r[1]! + r[3]!;
  }
  for (const i of patch.dirty) {
    const o = i * 4;
    if (o + 3 >= layout.box.length) continue;
    const x = layout.box[o]!;
    const y = layout.box[o + 1]!;
    const w = layout.box[o + 2]!;
    const h = layout.box[o + 3]!;
    if (!(w > 0) || !(h > 0)) continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w);
    maxY = Math.max(maxY, y + h);
  }
  const fullRepaintNodes = layout.count;
  let repaintNodes = 0;
  if (minX <= maxX && minY <= maxY) {
    for (let i = 0; i < layout.count; i++) {
      const o = i * 4;
      if (o + 3 >= layout.box.length) break;
      const x = layout.box[o]!;
      const y = layout.box[o + 1]!;
      const w = layout.box[o + 2]!;
      const h = layout.box[o + 3]!;
      if (!(w > 0) || !(h > 0)) continue;
      if (x < maxX && x + w > minX && y < maxY && y + h > minY) repaintNodes++;
    }
  }
  return { repaintNodes, fullRepaintNodes };
}

/** Fraction of total nodes flagged dirty, clamped to [0,1]; total <= 0 => 0. */
export function patchRatio(patch: RosePatch, total: number): number {
  if (!(total > 0)) return 0;
  return Math.min(1, patch.dirty.length / total);
}
