/**
 * rosetack - the frozen cross-platform display-list engine contract (v1).
 *
 * This is the ONLY file every module agrees on. Platform shells do not receive
 * widgets, CSS or a language-specific view tree: they receive the SAME bytes
 * from `encodeDisplayList` and draw them. That single decision is what makes
 * the UI identical on Android, iOS, HarmonyOS, HarmonyOS PC, desktop and web.
 *
 * Invariants (tests enforce every one):
 *  1. Determinism: identical (widget tree, theme, viewport) produces a
 *     byte-identical wire buffer on every host, every run. No Date.now(),
 *     Math.random(), object-key iteration order or locale-dependent formatting
 *     may influence layout, paint or encoding.
 *  2. The wire is little-endian, fixed-width, with no floating text numbers.
 *     A shell decodes it with a DataView and nothing else - no parser, no DOM,
 *     no platform layout system, no CSS engine.
 *  3. Layout runs once per scene in a single pass over a flat SoA tree; paint
 *     reads layout boxes and appends ops into typed arrays. The hot path
 *     allocates nothing after `buildScene`.
 *  4. A widget outside the closed set W does not exist. The set is finite so
 *     every shell can implement every widget, and a new target costs a decoder,
 *     not a dialect.
 *
 * Repo conventions: relative imports use the `.js` suffix (tsx/esbuild map it
 * back to `.ts`), `import type` for types (verbatimModuleSyntax), strict TS,
 * no dependencies outside node builtins. No markdown files are added anywhere.
 */

/* ------------------------------------------------------------------ identity */

export const ROSE_MAGIC = 0x524f5345; // 'ROSE'
export const ROSE_WIRE_VERSION = 1;
export const ROSE_HEADER_BYTES = 32;
export const ROSE_OP_BYTES = 40;
export const NO_STRING = 0xffffffff;

export type RoseTarget =
  | 'android' | 'ios' | 'harmony' | 'harmony-pc' | 'desktop'
  | 'mac' | 'linux' | 'win'
  | 'weapp' | 'alipay' | 'qq'
  | 'web' | 'host';

/** Platforms that ship a full native window (adaptive width at runtime). */
export const DESKTOP_TARGETS: readonly RoseTarget[] = ['mac', 'linux', 'win', 'desktop'];
/** Mini-program dialects, all driven by the same display list. */
export const MINI_TARGETS: readonly RoseTarget[] = ['weapp', 'alipay', 'qq'];

/** Closed widget set. A number, so the wire and every shell share one table. */
export const W = {
  Scaffold: 1, AppBar: 2, Surface: 3, Card: 4, Text: 5, Button: 6, Icon: 7,
  Image: 8, Row: 9, Column: 10, Stack: 11, Grid: 12, List: 13, ListItem: 14,
  Divider: 15, Spacer: 16, Input: 17, Switch: 18, Slider: 19, Progress: 20,
  Badge: 21, Avatar: 22, Tabs: 23, Dialog: 24, Chart: 25, Table: 26,
  Tooltip: 27, Menu: 28,
  /** NativeSlot: a rect reserved for an embedded native view. The display list
   *  emits one Native op per visible node; hosts attach/overlay native content.
   *  `id` (stable host key) and `params` (optional `key=value` lines) are
   *  interned strings. Layout uses explicit w/h or minWidth/minHeight hints. */
  Native: 29,
} as const;
export type WidgetKind = (typeof W)[keyof typeof W];

/** Display-list opcodes. Fixed record width: see ROSE_OP_BYTES. */
export const OP = {
  Rect: 1, RoundedRect: 2, Text: 3, Circle: 4, Line: 5, Image: 6, Shadow: 7,
  Gradient: 8, Clip: 9, Restore: 10, Border: 11,
  /** NativeSlot: embed a native view. node = originating scene node index;
   *  rect = node rect (viewport space; enclosing Clip scopes still clip);
   *  text = payload string `id` or `id + NATIVE_PAYLOAD_SEP + params`
   *  (NO_STRING when unset), params being newline-joined `key=value` lines;
   *  param0/param1 = 0; color = 0. No other slots. */
  Native: 12,
} as const;
/** Separates a NativeSlot id from its optional params inside the op's one
 *  string-table payload (`id + NATIVE_PAYLOAD_SEP + "key=value\n..."`). */
export const NATIVE_PAYLOAD_SEP = '\u0000';
export type OpCode = (typeof OP)[keyof typeof OP];

/* --------------------------------------------------------------------- theme */

/** Packed 0xAARRGGBB. Never a string, never a float. */
export type Color = number;

export interface RosePalette {
  brand: Color; onBrand: Color; brandSoft: Color;
  surface: Color; surfaceAlt: Color; surfaceRaised: Color;
  onSurface: Color; onSurfaceMuted: Color;
  outline: Color; outlineSoft: Color;
  success: Color; warning: Color; danger: Color; info: Color;
  scrim: Color; shadow: Color;
}

export interface RoseTypeLevel {
  size: number; weight: number; lineHeight: number; tracking: number;
}
export interface RoseTypeScale {
  display: RoseTypeLevel; headline: RoseTypeLevel; title: RoseTypeLevel;
  body: RoseTypeLevel; label: RoseTypeLevel; caption: RoseTypeLevel;
}
export interface RoseElevation { blur: number; y: number; alpha: number }
export interface RoseMotion {
  fast: number; normal: number; slow: number;
  /** cubic-bezier control points, x1,y1,x2,y2 */
  ease: readonly [number, number, number, number];
  spring: readonly [number, number, number, number];
}
export interface RoseTheme {
  readonly name: 'light' | 'dark' | 'harmony';
  readonly palette: RosePalette;
  /** 8-step spacing scale, indexes 0..7 (0,2,4,8,12,16,24,32 by convention). */
  readonly space: readonly number[];
  /** 7-step radius scale, indexes 0..6. */
  readonly radius: readonly number[];
  readonly type: RoseTypeScale;
  readonly elevation: readonly RoseElevation[];
  readonly motion: RoseMotion;
  readonly fontFamily: string;
  readonly minTouch: number;
}

/* -------------------------------------------------------------------- widget */

/** Authored props. `rose*` builders resolve these against a theme. */
export interface RoseProps {
  text?: string;
  /** spacing/radius scale index */
  pad?: number; gap?: number; radius?: number;
  width?: number; height?: number;
  minWidth?: number; minHeight?: number;
  grow?: number; shrink?: number;
  dir?: 'row' | 'column';
  justify?: 'start' | 'center' | 'end' | 'between' | 'around' | 'evenly';
  align?: 'start' | 'center' | 'end' | 'stretch';
  wrap?: boolean;
  /** type scale key, or 'caption' | 'label' | ... */
  font?: keyof RoseTypeScale;
  tone?: 'brand' | 'surface' | 'surfaceAlt' | 'danger' | 'success' | 'warning' | 'transparent';
  elevation?: number;
  /** semantic colors override tone; packed 0xAARRGGBB */
  color?: Color; textColor?: Color;
  opacity?: number;
  /** horizontal alignment of this node's own text inside its content box.
   *  Absent means the platform default (left). */
  textAlign?: 'left' | 'center' | 'right';
  /** absolute position inside a Stack */
  x?: number; y?: number; absolute?: boolean;
  clip?: boolean;
  /** stable action id surfaced to shell hit-testing */
  action?: string;
  /** stable key for diffing list children */
  key?: string;
  value?: number; max?: number; active?: boolean; src?: string;
  /** NativeSlot host key (falls back to `src`). */
  id?: string;
  /** NativeSlot params: newline-joined `key=value` lines, or a flat table of
   *  JSON primitives (serialized with sorted keys). */
  params?: string | Readonly<Record<string, string | number | boolean>>;
  columns?: number;
  /** Interaction state, for cataloguing every control's visual states. */
  state?: 'normal' | 'hover' | 'pressed' | 'focus' | 'disabled';
  /** Semantic variant, resolved to the built-in shortcut palette. */
  variant?: 'brand' | 'neutral' | 'danger' | 'success' | 'warning' | 'info' | 'outline' | 'ghost';
  /** Short palette key, e.g. 'brand', 'success', used by swatch galleries. */
  swatch?: string;
  /** Explicit outline, in logical pixels. Light swatches need one to be seen. */
  borderWidth?: number; borderColor?: number;
  /** Linear gradient fill: end ARGB + angle in degrees. */
  gradientTo?: number; gradientAngle?: number;
  [extra: string]: unknown;
}

export interface RoseWidget {
  readonly kind: WidgetKind;
  readonly props: RoseProps;
  readonly children: readonly RoseWidget[];
}

/* --------------------------------------------------------------------- scene */

/** Fully resolved, numeric style. All fields present - no optional reads in
 *  layout/paint. */
export interface RoseStyle {
  dir: 0 | 1; justify: number; align: number; gap: number; wrap: 0 | 1;
  padT: number; padR: number; padB: number; padL: number;
  marT: number; marR: number; marB: number; marL: number;
  w: number; h: number; minW: number; minH: number; grow: number; shrink: number;
  bg: Color; fg: Color; radius: number; borderW: number; borderColor: Color;
  elevation: number; opacity: number;
  fontSize: number; fontWeight: number; lineHeight: number; tracking: number;
  textAlign: 0 | 1 | 2; clip: 0 | 1; absolute: 0 | 1; x: number; y: number;
  value: number; max: number; active: 0 | 1; columns: number;
  /** resolved state/variant enums (0 = normal, 1 = hover, 2 = pressed,
   *  3 = focus, 4 = disabled; variant 0 = brand .. 7 = ghost) */
  state: number; variant: number;
  /** 0 = no gradient; otherwise end ARGB, with gradientAngle in degrees. */
  gradientTo: number; gradientAngle: number;
  srcIdx: number; textIdx: number; actionIdx: number;
  /** Windowing hints (List only). itemExtent <= 0 disables windowing; each
   *  direct child of the List then occupies itemExtent logical pixels on the
   *  main axis and only the rows inside the viewport plus `overscan` on each
   *  side are laid out and painted. A list whose rows all fit is laid out
   *  exactly as before, so windowing never changes small-list geometry. */
  itemExtent: number; overscan: number;
  /** 1 = variable row heights: itemExtent is an ESTIMATE, and the measured
   *  height of each row is remembered in the scene's rowHeights cache. */
  variableRows: 0 | 1;
}

/** Cross-frame cache for variable-height virtual lists. The scene owns it so a
 *  host can keep measurements across frames; layoutScene never allocates one. */
export interface RoseRowHeights {
  /** One entry per List node index; each array is indexed by row ordinal. */
  readonly lists: Map<number, Float64Array>;
  /** Measured flag per row; 0 means the estimate is still in use. */
  readonly measured: Map<number, Uint8Array>;
}

/** Flat structure-of-arrays tree. Index i is a node; parent/children are
 *  indices, never objects, so a frame allocates nothing. */
export interface RoseScene {
  readonly count: number;
  readonly kind: Uint8Array;
  readonly parent: Int32Array;
  readonly firstChild: Int32Array;
  readonly nextSibling: Int32Array;
  readonly flags: Uint8Array;
  readonly style: readonly RoseStyle[];
  readonly strings: readonly string[];
  readonly themeName: RoseTheme['name'];
  /** Optional, created on first use by layoutScene. Persisted on the scene so
   *  variable row measurements survive across frames. */
  rowHeights?: RoseRowHeights;
}

/* -------------------------------------------------------------------- layout */

export interface RoseViewport {
  readonly width: number; readonly height: number; readonly density: number;
  /** Document-space offset the viewport starts at. Boxes are emitted in
   *  VIEWPORT space (y = docY - scrollY) and nodes outside the window are
   *  culled, so a frame only paints what is on screen. Default 0. */
  readonly scrollY?: number;
}
export interface TextMeasurer {
  (text: string, fontSize: number, fontWeight: number): { width: number; height: number };
}
/** 4 floats per node: x, y, w, h - device-independent logical pixels. */
export interface RoseLayout {
  readonly count: number;
  readonly box: Float32Array;
  readonly visible: Uint8Array;
  readonly contentW: Float32Array;
  readonly contentH: Float32Array;
  /** Own text advance per node, measured by the SAME measurer that sized the
   *  box. paint uses it to place a run inside its content box, so horizontal
   *  alignment can never disagree with the measurement. */
  readonly textW: Float32Array;
}

/* --------------------------------------------------------------------- paint */

/** 4 floats per op: x, y, w, h. Text/image indices index `strings`. */
export interface RoseDisplayList {
  readonly count: number;
  readonly op: Uint8Array;
  readonly node: Uint32Array;
  readonly rect: Float32Array;
  readonly color: Uint32Array;
  readonly param0: Float32Array;
  readonly param1: Float32Array;
  readonly text: Uint32Array;
  readonly strings: readonly string[];
  /** Theme bits for the wire header: bit1 dark theme. The encoder ORs bit0
   *  (string table present) from `strings.length`. */
  readonly flags: number;
  readonly width: number;
  readonly height: number;
  /** sha256 of `encodeDisplayList(this)`, lowercase hex. Set by the node-side
   *  helpers (hash.ts / decodeFrame); the browser decoder leaves it empty. */
  readonly hash: string;
}

/** Incremental update between two authored trees. Node indices are preorder
 *  positions in buildScene; `layout` is optional and only fills dirtyRect. */
export interface RosePatch {
  /** node indices whose box/op changed, ascending */
  readonly dirty: Uint32Array;
  /** union of dirty boxes, x,y,w,h - zeros when no layout was supplied */
  readonly dirtyRect: Float32Array;
  readonly added: number;
  readonly removed: number;
  readonly unchanged: number;
  readonly structural: boolean;
}

/* ------------------------------------------------------ frozen semantics */
/*
 * buildScene(root, theme) resolves EVERY prop into a RoseStyle. Missing values
 * take the defaults below. `-1` means "auto" for w/h/srcIdx/textIdx/actionIdx.
 * firstChild / nextSibling / parent are -1 when absent. flags bit0 = has action,
 * bit1 = scrollable (List, Scaffold). strings[] collects text, src, action and
 * key strings in preorder; indices are stable for a given tree.
 *
 * Numeric enums: dir row=0 column=1; justify start=0 center=1 end=2 between=3
 *   around=4 evenly=5; align start=0 center=1 end=2 stretch=3;
 *   textAlign left=0 center=1 right=2.
 *
 * Kind defaults (anything not listed: transparent bg, column? no - dir=0,
 *   pad=0, gap=0, radius=0, elevation=0, borderW=0, fontSize=body):
 *   Scaffold  bg=surface      dir=1 pad=5 gap=0   flags|=2
 *   AppBar    bg=brand        dir=0 pad=4 gap=3   font=title   fg=onBrand
 *   Surface   bg=surfaceAlt   dir=1 pad=4 radius=2
 *   Card      bg=surfaceRaised dir=1 pad=4 radius=3 elevation=1
 *   Text      font=body       fg=onSurface
 *   Button    bg=brand        font=label fg=onBrand radius=2 pad=3 height=44
 *   Icon      font=title      w=24 h=24 fg=onSurface
 *   Image     radius=2        w=96 h=96
 *   Row       dir=0 gap=3
 *   Column    dir=1 gap=3
 *   Stack     dir=0 pad=0
 *   Grid      dir=0 gap=3 columns=2
 *   List      dir=1 gap=2 flags|=2
 *   ListItem  dir=0 pad=3 gap=3 radius=2 bg=surfaceAlt
 *   Divider   bg=outlineSoft h=1
 *   Spacer    w=-1 h=-1 grow=1
 *   Input     bg=surfaceAlt radius=2 borderW=1 height=44 pad=3 font=body
 *   Switch    w=52 h=32 active from props.active
 *   Slider    h=4 radius=2 value/max from props
 *   Progress  h=6 radius=3 bg=outlineSoft value/max from props
 *   Badge     bg=brand radius=6 font=caption fg=onBrand pad=1
 *   Avatar    w=40 h=40 radius=6 bg=brandSoft
 *   Tabs      dir=0 gap=2 height=48
 *   Dialog    bg=surfaceRaised radius=4 elevation=4 pad=5
 *   Chart     h=160 radius=3 bg=surfaceAlt
 *   Table     dir=1 gap=0
 *   Tooltip   bg=scrim radius=2 font=caption pad=2
 *   Menu      bg=surfaceRaised radius=3 elevation=2 dir=1
 *   Native    embedded native view slot; explicit w/h or minW/minH measurement
 *             hints; `id`/`params` interned; emits one Native op, paints nothing
 *   tone overrides bg: brand|surface|surfaceAlt|danger|success|warning map to
 *     the same-named palette slot; transparent = 0. color overrides bg outright;
 *     textColor overrides fg outright; otherwise fg = onBrand when the resolved
 *     bg equals brand/danger/success/warning, else onSurface.
 *   pad/gap/radius/elevation are SCALE INDICES (clamped to the arrays' bounds);
 *     `space[i]` is applied to all four padding edges, `radius[i]` to corners.
 *   font is a RoseTypeScale key; fontSize/weight/lineHeight/tracking come from it.
 *   value defaults to 0.6 and max to 1 when the widget has a value.
 *
 * layoutScene(scene, viewport, measure) - TWO LINEAR PASSES over the flat SoA
 *   tree, zero allocation in either: (1) bottom-up intrinsic measurement, so
 *   a container hugs its content and a text run can never overflow its parent;
 *   (2) top-down placement under the viewport constraints. Root box is
 *   (0,0,viewport.width,viewport.height) minus its margin. A container's inner
 *   box = its box minus padding. Children with w/h >= 0 get that exact size on
 *   that axis (percentages are NOT supported); w/h = -1 uses the node's measured
 *   intrinsic size. Leftover main space goes ONLY to grow children; when a line
 *   needs MORE main space than its content box has, the deficit is given back
 *   by the children that authored `shrink`, weighted by their own factor and
 *   floored at minW/minH, with an unfilled remainder redistributed to the
 *   siblings that can still give. One line is either a grow line or a shrink
 *   line, never both. Rows with wrap=1 flow onto extra lines when the main
 *   axis runs out. justify and align place children on main/cross axes; gap is
 *   space[3] * (props.gap/3) when gap is a scale index (i.e. style.gap holds
 *   the resolved pixel value).
 *   Absolute children use style.x/y inside the parent's box and take no flow
 *   space. A child outside the parent's clip is visible=0 but still boxed.
 *   measure(text, fontSize, fontWeight) must be the host renderer's function,
 *   so text boxes are identical everywhere. contentW/contentH hold the scrollable
 *   extent of each container; textW holds each node's own text advance in those
 *   same metrics, which is the only width paint may align a run against.
 *   Float32 rounding happens ONCE, on write.
 *
 * paintScene(scene, layout, theme) - ONE preorder pass over visible nodes,
 *   appending ops in painter order: Shadow (elevation > 0), then Clip/Restore
 *   pair when style.clip, then RoundedRect/Rect when bg alpha > 0, Border when
 *   borderW > 0, Text when textIdx >= 0 and strings[textIdx] is non-empty
 *   (style.textAlign shifts the run's ORIGIN inside the content box by the
 *   leftover space; the emitted box keeps its geometry so hit regions and
 *   clipping do not move), then
 *   kind-specific accents (Progress/Slider filled portion, Switch knob, Divider,
 *   Avatar initials, Chart bars, Table row separators, Tabs indicator). Buttons
 *   and Cards with elevation get a Shadow before their fill. Every op carries
 *   its node index. hash is sha256 of encodeDisplayList(this) - paint imports
 *   encodeDisplayList from wire.js and uses node:crypto; encode MUST ignore
 *   dl.hash so there is no circular dependency.
 *
 * diffWidgets(prev, next, layout?) - preorder alignment by key when both nodes
 *   carry one, else by position. dirty lists NEXT-tree preorder indices whose
 *   (kind, props, child count) changed, ascending; unchanged counts matched
 *   nodes; added/removed count unmatched ones; structural is true when any
 *   kind or child count changed. When supplied, layout MUST be the NEXT tree's
 *   layout so dirtyRect and applyPatch address the same indices.
 *
 * Shells embed opts.frame as a base64 constant and implement the FULL ROSE
 *   FRAME v1 decoder plus a painter for every opcode on the platform canvas.
 *   HarmonyOS PC differs from HarmonyOS phone by window resize, pointer/hover,
 *   keyboard shortcuts and 2in1/PC device types - not just a renamed file.
 */

/* --------------------------------------------------------------------- shells */

export interface RoseShellOptions {
  readonly target: RoseTarget;
  readonly appId: string;
  readonly appName: string;
  readonly version: string;
  /** the encoded display list shipped as the app's first frame */
  readonly frame: Uint8Array;
  readonly viewport: RoseViewport;
  /**
   * Adaptive frames, one per width breakpoint. A shell picks the frame whose
   * width is <= its current window width and re-decodes on resize, which is
   * the same "layout rebuild on constraint change" Flutter does. When absent
   * the shell uses `frame` alone.
   */
  readonly frames?: readonly RoseAdaptiveFrame[];
  /**
   * Web live-relayout: one serialized widget tree per breakpoint, the
   * serialized theme and the bundled browser engine. When all three are
   * present the web shell re-runs layout in the browser at the exact window
   * width instead of scaling a pre-baked frame.
   */
  readonly sceneTrees?: readonly { readonly minWidth: number; readonly tree: unknown }[];
  readonly theme?: unknown;
  readonly engineJs?: string;
  /** IIFE engine bundle for JS-capable embedders (JavaScriptCore on macOS). */
  readonly engineIife?: string;
}

/** One compiled layout for one width bucket. */
export interface RoseAdaptiveFrame {
  readonly minWidth: number;
  readonly width: number;
  readonly height: number;
  readonly frame: Uint8Array;
}
export interface RoseShell {
  /** path -> complete file contents */
  readonly files: Readonly<Record<string, string>>;
  readonly entry: string;
  readonly capabilities: readonly string[];
}

/* ------------------------------------------------------------- wire layout */
/*
 * ROSE FRAME v1 - all integers little-endian, all floats IEEE-754 binary32 LE.
 * A shell needs only a byte reader; there is no parser, no JSON, no CSS.
 *
 * Header, 32 bytes:
 *   0  u32   magic      0x524F5345 ('ROSE', bytes 45 53 4F 52 on disk)
 *   4  u16   version    1
 *   6  u16   flags      bit0 = string table present, bit1 = dark theme
 *   8  f32   width      logical viewport width
 *   12 f32   height     logical viewport height
 *   16 u32   opCount
 *   20 u32   stringCount
 *   24 u32   reserved   0
 *   28 u32   reserved   0
 *
 * Ops, opCount * 40 bytes, painter's order (back to front):
 *   0  u8    op         OP.*
 *   1  u8    flags      bit0 = clip active, bit1 = antialias
 *   2  u16   reserved   0
 *   4  u32   node       originating scene node index
 *   8  f32   x          12 f32 y          16 f32 w          20 f32 h
 *   24 u32   color      0xAARRGGBB
 *   28 f32   param0     op-specific, see below
 *   32 f32   param1     op-specific, see below
 *   36 u32   text       index into the string table, or NO_STRING
 *
 * Op parameters:
 *   Rect         param0/param1 unused (0)
 *   RoundedRect  param0 = corner radius
 *   Text         param0 = font size, param1 = font weight; text = UTF-8 string;
 *                x/y/w/h = text box, baseline = y + (h + fontSize * 0.72) / 2
 *   Circle       x/y/w/h = bounding box, radius = min(w,h)/2
 *   Line         x/y = start, w = end x, h = end y (absolute), param0 = stroke width
 *   Image        text = source identifier (asset name or data URI)
 *   Shadow       param0 = blur radius, param1 = y offset, color carries alpha
 *   Gradient     color = start ARGB, param1's 32 BITS are the end ARGB
 *                (bit-cast u32 -> f32, not a numeric float), param0 = angle deg
 *   Clip         push clip rect; Restore pops it. Both carry no color.
 *   Border       stroked rounded rect: param0 = radius, param1 = stroke width
 *   Native       embed a native view: text = `id` or `id\0key=value\n...`
 *                payload; x/y/w/h = slot rect in viewport space; other slots 0.
 *                An op record is fixed-width, so a decoder that does not know
 *                an opcode can skip exactly 40 bytes and keep decoding.
 *
 * String table, stringCount entries, immediately after ops:
 *   u32 byteLength + UTF-8 bytes (no terminator). Index order = table order.
 *
 * `hash` = sha256 of the complete encoded buffer, lowercase hex. decode()
 * recomputes it from its input bytes, so a frame is self-verifying.
 */

// ------------------------------------------------- required module exports */ /*
// src/roseui/theme.ts roseTheme(name?), lightTheme(), darkTheme() …
