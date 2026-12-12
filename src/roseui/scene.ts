/**
 * roseui - scene builder. One preorder pass flattens the authored widget tree
 * into a structure-of-arrays tree with every prop already resolved against the
 * theme, so layout and paint never read an optional field again.
 */
import { W } from './contract.js';
import type {
  RoseWidget, RoseTheme, RoseScene, RoseStyle, RoseProps, Color,
} from './contract.js';
import { nativeParams, nativePayload } from './native.js';

const JUSTIFY: Readonly<Record<string, number>> = {
  start: 0, center: 1, end: 2, between: 3, around: 4, evenly: 5,
};
const ALIGN: Readonly<Record<string, number>> = {
  start: 0, center: 1, end: 2, stretch: 3,
};
/** 0 left, 1 center, 2 right - the frozen RoseStyle.textAlign enum. */
const TEXT_ALIGN: Readonly<Record<string, number>> = {
  left: 0, center: 1, right: 2,
};

const clampIndex = (i: number, len: number): number => {
  if (len <= 0) return 0;
  const n = Number.isFinite(i) ? Math.trunc(i) : 0;
  return n < 0 ? 0 : n >= len ? len - 1 : n;
};
const finite = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const bool01 = (v: unknown): 0 | 1 => (v === true ? 1 : 0);

export function sceneNodeCount(scene: RoseScene): number {
  return scene.count;
}

/** Depth of the deepest node (root = 0). Iterative: no recursion, no stack of
 *  objects - a deep authored tree cannot blow the JS call stack. */
export function sceneDepth(scene: RoseScene): number {
  const depth = new Int32Array(scene.count);
  let max = 0;
  for (let i = 0; i < scene.count; i++) {
    const p = scene.parent[i];
    const d = p >= 0 ? depth[p] + 1 : 0;
    depth[i] = d;
    if (d > max) max = d;
  }
  return max;
}

function resolveStyle(
  kind: number,
  props: RoseProps,
  theme: RoseTheme,
  intern: (s: string) => number,
  parentAccent = false,
): RoseStyle {
  const p = theme.palette;
  const body = theme.type.body;
  const spaceAt = (i: number): number => theme.space[clampIndex(i, theme.space.length)] ?? 0;
  const radiusAt = (i: number): number => theme.radius[clampIndex(i, theme.radius.length)] ?? 0;

  const st: RoseStyle = {
    dir: 0, justify: 0, align: 0, gap: 0, wrap: 0,
    padT: 0, padR: 0, padB: 0, padL: 0,
    marT: 0, marR: 0, marB: 0, marL: 0,
    w: -1, h: -1, minW: 0, minH: 0, grow: 0, shrink: 0,
    bg: 0, fg: p.onSurface, radius: 0, borderW: 0, borderColor: p.outline,
    elevation: 0, opacity: 1,
    fontSize: body.size, fontWeight: body.weight,
    lineHeight: body.lineHeight, tracking: body.tracking,
    textAlign: 0, clip: 0, absolute: 0, x: 0, y: 0,
    value: 0.6, max: 1, active: 0, columns: 0,
    state: 0, variant: 0,
    gradientTo: 0, gradientAngle: 0,
    srcIdx: -1, textIdx: -1, actionIdx: -1,
    itemExtent: 0, overscan: 2, variableRows: 0,
  };

  const STATE: Readonly<Record<string, number>> = {
    normal: 0, hover: 1, pressed: 2, focus: 3, disabled: 4,
  };
  const VARIANT: Readonly<Record<string, number>> = {
    brand: 0, neutral: 1, danger: 2, success: 3, warning: 4,
    info: 5, outline: 6, ghost: 7,
  };
  st.state = STATE[props.state ?? ''] ?? 0;
  st.variant = VARIANT[props.variant ?? ''] ?? 0;

  // Kind defaults. pad/gap/radius/elevation here are SCALE INDICES, resolved
  // through the theme below; w/h/minH are logical pixels.
  let padIdx = 0, gapIdx = 0, radiusIdx = 0;
  let bg: Color = 0;
  let fontKey: keyof RoseTheme['type'] = 'body';
  switch (kind) {
    case W.Scaffold:  bg = p.surface;        st.dir = 1; padIdx = 5; break;
    case W.AppBar:    bg = p.brand;          st.dir = 0; padIdx = 4; gapIdx = 3; fontKey = 'title'; break;
    case W.Surface:   bg = p.surfaceAlt;     st.dir = 1; padIdx = 4; radiusIdx = 2; break;
    case W.Card:      bg = p.surfaceRaised;  st.dir = 1; padIdx = 4; radiusIdx = 3; st.elevation = 1; break;
    case W.Text:      fontKey = 'body'; break;
    case W.Button:    bg = p.brand;          fontKey = 'label'; radiusIdx = 2; padIdx = 3; st.h = 44; break;
    case W.Icon:      fontKey = 'title';     st.w = 24; st.h = 24; break;
    case W.Image:     radiusIdx = 2;         st.w = 96; st.h = 96; break;
    case W.Row:       st.dir = 0; gapIdx = 3; break;
    case W.Column:    st.dir = 1; gapIdx = 3; break;
    case W.Stack:     st.dir = 0; break;
    case W.Grid:      st.dir = 0; gapIdx = 3; st.columns = 2; break;
    case W.List:      st.dir = 1; gapIdx = 2; break;
    case W.ListItem:  bg = p.surfaceAlt;     st.dir = 0; padIdx = 3; gapIdx = 3; radiusIdx = 2; break;
    case W.Divider:   bg = p.outlineSoft;    st.h = 1; break;
    case W.Spacer:    st.grow = 1; break;
    case W.Input:     bg = p.surfaceAlt;     radiusIdx = 2; st.borderW = 1; st.h = 44; padIdx = 3; fontKey = 'body'; break;
    case W.Switch:    st.w = 52; st.h = 32; break;
    case W.Slider:    st.h = 4; radiusIdx = 2; break;
    case W.Progress:  st.h = 6; radiusIdx = 3; bg = p.outlineSoft; break;
    case W.Badge:     bg = p.brand;          radiusIdx = 6; fontKey = 'caption'; padIdx = 1; break;
    case W.Avatar:    bg = p.brandSoft;      st.w = 40; st.h = 40; radiusIdx = 6; break;
    case W.Tabs:      st.dir = 0; gapIdx = 2; st.h = 48; break;
    case W.Dialog:    bg = p.surfaceRaised;  radiusIdx = 4; st.elevation = 4; padIdx = 5; break;
    case W.Chart:     bg = p.surfaceAlt;     st.h = 160; radiusIdx = 3; break;
    case W.Table:     st.dir = 1; break;
    case W.Tooltip:   bg = p.scrim;          radiusIdx = 2; fontKey = 'caption'; padIdx = 2; break;
    case W.Menu:      bg = p.surfaceRaised;  st.dir = 1; radiusIdx = 3; st.elevation = 2; break;
    default: break;
  }

  // tone overrides the kind's background; an explicit packed color wins over both.
  switch (props.tone) {
    case 'brand': bg = p.brand; break;
    case 'surface': bg = p.surface; break;
    case 'surfaceAlt': bg = p.surfaceAlt; break;
    case 'danger': bg = p.danger; break;
    case 'success': bg = p.success; break;
    case 'warning': bg = p.warning; break;
    case 'transparent': bg = 0; break;
    default: break;
  }
  if (typeof props.color === 'number') bg = props.color >>> 0;
  st.bg = bg;

  // Foreground: onBrand over accent backgrounds, onSurface everywhere else. scrim (the
  // Tooltip's translucent dark bg) reads as an accent: its text must be the light on-brand …
  const accent = bg === p.brand || bg === p.danger || bg === p.success || bg === p.warning
    || bg === p.scrim
    || (bg === 0 && parentAccent);
  st.fg = typeof props.textColor === 'number'
    ? props.textColor >>> 0
    : accent ? p.onBrand : p.onSurface;
  const selfAccent = accent;

  const pad = spaceAt(finite(props.pad, padIdx));
  st.padT = st.padR = st.padB = st.padL = pad;
  st.gap = spaceAt(finite(props.gap, gapIdx));
  st.radius = radiusAt(finite(props.radius, radiusIdx));
  st.elevation = clampIndex(finite(props.elevation, st.elevation), theme.elevation.length + 1);
  if (props.elevation === undefined && kind !== W.Card && kind !== W.Dialog && kind !== W.Menu)
    st.elevation = 0;
  st.borderW = Math.max(0, finite(props.borderWidth, st.borderW));
  if (typeof props.borderColor === 'number') st.borderColor = props.borderColor >>> 0;
  if (typeof props.gradientTo === 'number') st.gradientTo = props.gradientTo >>> 0;
  st.gradientAngle = finite(props.gradientAngle, 0);

  const level = theme.type[fontKey] ?? body;
  st.fontSize = level.size;
  st.fontWeight = level.weight;
  st.lineHeight = level.lineHeight;
  st.tracking = level.tracking;
  if (props.font) {
    const custom = theme.type[props.font];
    if (custom) {
      st.fontSize = custom.size; st.fontWeight = custom.weight;
      st.lineHeight = custom.lineHeight; st.tracking = custom.tracking;
    }
  }

  st.dir = props.dir === 'column' ? 1 : props.dir === 'row' ? 0 : st.dir;
  st.justify = JUSTIFY[props.justify ?? ''] ?? 0;
  st.align = ALIGN[props.align ?? ''] ?? 0;
  st.wrap = bool01(props.wrap);
  st.clip = bool01(props.clip);
  st.absolute = bool01(props.absolute);
  st.textAlign = (TEXT_ALIGN[props.textAlign ?? ''] ?? 0) as RoseStyle['textAlign'];
  st.opacity = Math.max(0, Math.min(1, finite(props.opacity, 1)));

  if (typeof props.width === 'number') st.w = Math.max(-1, finite(props.width, -1));
  if (typeof props.height === 'number') st.h = Math.max(-1, finite(props.height, -1));
  st.minW = Math.max(0, finite(props.minWidth, 0));
  st.minH = Math.max(0, finite(props.minHeight, 0));
  st.grow = Math.max(0, finite(props.grow, st.grow));
  st.shrink = Math.max(0, finite(props.shrink, 0));
  st.x = finite(props.x, 0);
  st.y = finite(props.y, 0);
  st.value = finite(props.value, 0.6);
  st.max = Math.max(0, finite(props.max, 1));
  st.active = bool01(props.active);
  st.columns = Math.max(0, Math.trunc(finite(props.columns, st.columns)));

  // Windowed lists: fixed row height + overscan. Only meaningful on W.List.
  st.itemExtent = Math.max(0, finite(props.itemExtent, 0));
  st.overscan = Math.max(0, Math.trunc(finite(props.overscan, st.overscan)));
  st.variableRows = bool01(props.variableRows);

  // String table: text, src, action and key, interned in preorder so indices
  // are stable for a given tree and identical across platforms.
  if (typeof props.text === 'string' && props.text.length > 0) st.textIdx = intern(props.text);
  if (typeof props.src === 'string' && props.src.length > 0) st.srcIdx = intern(props.src);
  if (typeof props.action === 'string' && props.action.length > 0) st.actionIdx = intern(props.action);
  if (typeof props.key === 'string' && props.key.length > 0) intern(props.key);
  // NativeSlot: the op payload is `id` plus optional params, not a text run.
  // srcIdx is the wire's one free payload slot for this kind.
  if (kind === W.Native) {
    const id = typeof props.id === 'string' && props.id.length > 0
      ? props.id
      : typeof props.src === 'string' ? props.src : '';
    const payload = nativePayload(id, nativeParams(props.params));
    st.srcIdx = payload.length > 0 ? intern(payload) : -1;
  }
  return st;
}

export function buildScene(root: RoseWidget, theme: RoseTheme): RoseScene {
  // Pass 1: preorder flatten, mirroring widgets.walk exactly so diff node
  // indices and scene node indices always agree.
  const nodes: RoseWidget[] = [];
  const parents: number[] = [];
  const stack: Array<{ node: RoseWidget; parent: number }> = [{ node: root, parent: -1 }];
  while (stack.length > 0) {
    const f = stack.pop();
    if (f === undefined) break;
    const index = nodes.length;
    nodes.push(f.node);
    parents.push(f.parent);
    for (let i = f.node.children.length - 1; i >= 0; i--) {
      const child = f.node.children[i];
      if (child !== undefined) stack.push({ node: child, parent: index });
    }
  }

  const count = nodes.length;
  const kind = new Uint8Array(count);
  const parent = new Int32Array(count);
  const firstChild = new Int32Array(count).fill(-1);
  const nextSibling = new Int32Array(count).fill(-1);
  const flags = new Uint8Array(count);
  const style: RoseStyle[] = new Array(count);
  const accents: boolean[] = new Array(count).fill(false);
  const strings: string[] = [];
  const interned = new Map<string, number>();
  const intern = (s: string): number => {
    const hit = interned.get(s);
    if (hit !== undefined) return hit;
    const at = strings.length;
    strings.push(s);
    interned.set(s, at);
    return at;
  };
  const lastChild = new Int32Array(count).fill(-1);

  for (let i = 0; i < count; i++) {
    const node = nodes[i];
    const p = parents[i];
    kind[i] = node.kind;
    parent[i] = p;
    if (p >= 0) {
      if (firstChild[p] === -1) firstChild[p] = i;
      else nextSibling[lastChild[p]] = i;
      lastChild[p] = i;
    }
    // bit0 = has action, bit1 = scrollable container
    const hasAction = typeof node.props.action === 'string' && node.props.action.length > 0;
    const scrollable = node.kind === W.List || node.kind === W.Scaffold;
    flags[i] = (hasAction ? 1 : 0) | (scrollable ? 2 : 0);
    style[i] = resolveStyle(node.kind, node.props, theme, intern, accents[parent[i]!] ?? false);
    // A Tabs' authored children ARE the bands; don't paint one band just
    // because columns was omitted. An explicit columns still wins.
    if (node.kind === W.Tabs && node.props.columns === undefined) {
      style[i].columns = node.children.length;
    }
    // Re-derive for children: same expression resolveStyle used.
    const bg0 = style[i].bg;
    const pal = theme.palette;
    accents[i] = bg0 === pal.brand || bg0 === pal.danger || bg0 === pal.success
      || bg0 === pal.warning || bg0 === pal.scrim || bg0 === 0
        ? (style[i].fg === pal.onBrand)
        : false;
  }

  return {
    count, kind, parent, firstChild, nextSibling, flags,
    style, strings, themeName: theme.name,
  };
}
