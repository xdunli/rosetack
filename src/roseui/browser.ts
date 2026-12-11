/**
 * roseui browser engine - the web shell's layout engine.
 *
 * The browser runs the SAME pipeline as every native shell:
 * buildScene -> layoutScene -> paintScene -> encodeDisplayList. Nothing here
 * reimplements layout or paint; the browser only owns the two things a shell
 * owns - the viewport and the text metrics.
 *
 * No node builtins: the wire codec (encode) and the metric table (host.ts)
 * are browser-safe, and hashing (node:crypto) lives in hash.ts, which this
 * module never imports - a browser frame carries no sha256.
 *
 * The scene is built ONCE (the authored tree and the theme are fixed) and
 * reused for every relayout, so a resize costs one layout + one paint + one
 * encode and no tree rebuild. The output is byte-deterministic for a given
 * (tree, theme, width, height).
 */
import { W } from './contract.js';
import type {
  RoseLayout, RoseProps, RoseScene, RoseStyle, RoseTheme, RoseTypeScale, RoseViewport, RoseWidget,
  TextMeasurer, WidgetKind,
} from './contract.js';
import { buildScene } from './scene.js';
import { layoutScene } from './layout.js';
import { paintScene } from './paint.js';
import { RoseTimeline } from './animation.js';
import type { RoseAnimationSpec } from './animation.js';
import { nativeSlots as slotsOf } from './native.js';
import type { RoseNativeHost, RoseNativeSlot } from './native.js';
import { encodeDisplayList } from './wire.js';
import { measureText as hostMeasureText } from './host.js';
import { roseTheme } from './theme.js';

/** A monotonic millisecond clock that also exists in hosts without
 *  `performance` (the native JSC shells). Only used for reported timings. */
const monotonicNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

/* --------------------------------------------------------------- serialized */

/** The JSON widget tree the shell injects (plain data, no builder objects). */
export interface RoseSerializedWidget {
  readonly kind: number;
  readonly props?: Readonly<Record<string, unknown>> | null;
  readonly children?: readonly RoseSerializedWidget[] | null;
}

/** The JSON theme the shell injects (the RoseTheme shape, untyped). */
export type RoseSerializedTheme = Readonly<Record<string, unknown>>;

/**
 * The numbers the dev DevTools panel shows while a page uses RoseUI. The
 * engine reports them through `globalThis.__rosetack_devtools_roseui`, which
 * only a dev document defines - every other host pays one `typeof` check per
 * frame and nothing else.
 */
export interface RoseDevtoolsStats {
  readonly ops: number;
  readonly layoutMs: number;
  readonly animating: boolean;
  readonly nodeCount: number;
  readonly frameBytes: number;
}

export interface RoseBrowserEngineOptions {
  /** Engine clock in milliseconds; defaults to `performance.now`. */
  readonly now?: () => number;
  /** Serialized widget tree. Defaults to `globalThis.ROSE_SCENE`. */
  readonly tree?: RoseSerializedWidget | string;
  /**
   * One tree per width breakpoint. A resize picks the nearest breakpoint at
   * or below the window width (the structural change, e.g. column count) and
   * then lays THAT tree out at the exact width, so everything between
   * breakpoints genuinely reflows.
   */
  readonly trees?: readonly { readonly minWidth: number; readonly tree: RoseSerializedWidget | string }[];
  /** Serialized theme. Defaults to `globalThis.ROSE_THEME`. */
  readonly theme?: RoseSerializedTheme | string;
  /** Injectable text measurer (the shell may pass a canvas-backed one). */
  readonly measure?: TextMeasurer;
  /** Font family for the built-in canvas measurer; defaults to the theme's. */
  readonly fontFamily?: string;
  /** Viewport density (logical pixels are unaffected; kept for the shells). */
  readonly density?: number;
}

export interface RoseBrowserEngine {
  /** (Re)build the scene from the tree + theme. Reads the globals by default. */
  init(): void;
  /** Layout + paint + encode at this viewport size; returns the ROSE FRAME. */
  relayout(width: number, height: number): Uint8Array;
  /** Byte length of the last encoded frame. */
  readonly frameBytes: number;
  /** Logical width of the last encoded frame. */
  readonly frameWidth: number;
  /** Logical height of the last encoded frame. */
  readonly frameHeight: number;
  /** Op count of the last encoded frame. */
  readonly opCount: number;
  /** Natural content height at the last relayout width (>= frame height). */
  readonly contentHeight: number;
  /** The clamped document offset the engine actually rendered at. Hosts
   *  accumulate deltas against THIS value, never their own guess. */
  readonly currentScrollY: number;
  /** Mark the node with this action id as pressed; null clears it. The next
   *  relayout repaints it in the pressed colors - one style write, no rebuild. */
  setPressed(action: string | null): void;
  /** Mark the node with this action id as hovered; null clears it. Hover is
   *  momentary like a press: the next relayout paints state 1 on that node,
   *  and clearing it restores the authored state byte-for-byte. Prefer
   *  setPointer: an action id is a snapshot of a moment the geometry may have
   *  moved past. */
  setHover(action: string | null): void;
  /** Put the pointer at this viewport position (or lift it with nulls) and
   *  let the engine resolve the node. The hover is then re-resolved on EVERY
   *  relayout: scroll or reflow slides a different control under a resting
   *  cursor, and a tint pinned to the action id would stay on the row that
   *  scrolled away. Coordinates are viewport px, the same space hitTest takes. */
  setPointer(x: number | null, y: number | null): void;
  /** The action id the pointer currently resolves to, or null. Shells read it
   *  to skip a repaint when the answer did not change. */
  readonly hoveredAction: string | null;
  /** Flip a Switch by action id. Returns the new value or null. */
  toggle(action: string): number | null;
  /** Set a Tabs' active index by action id. */
  select(action: string, index: number): void;
  /** Focus a text field by action id, or clear with null. Focus is momentary
   *  like hover: a theme swap or breakpoint tree change clears it, because the
   *  same action id can name a different control in the rebuilt scene. Only
   *  Input nodes paint focus. Any actionable node can still TAKE focus - it is
   *  the keyboard cursor. */
  setFocus(action: string | null): void;
  /** Move the keyboard cursor to the next (or previous) focusable node in
   *  preorder. Wrap is opt-in; null means "start from the current cursor".
   *  Returns the newly focused action id, or null when nothing is focusable. */
  focusNext(backwards?: boolean, wrap?: boolean): string | null;
  /** The action id carrying the keyboard cursor, or null. */
  readonly focusedAction: string | null;
  /** Scene index of the node carrying this action id, or -1. A keyboard
   *  activation has no pointer position to hit-test, so it resolves its node
   *  through the action id instead. */
  nodeIndex(action: string): number;
  /** Set a Slider's value by action id as a ratio 0..1 of its max. */
  setValue(action: string, ratio: number): void;
  /** Replace an Input's text by action id. The next relayout re-measures and
   *  repaints the field with the new string. */
  setText(action: string, text: string): void;
  /** The current text of the node with this action id (authored or set via
   *  setText). Empty when the node is absent or not an Input. */
  nodeText(action: string): string;
  /** Scroll the document: the next relayout paints only the window at this
   *  offset, culled against the viewport height. */
  setScroll(offset: number): void;
  /** Locate a node's layout box by action id, or null. Lets the shell turn a
   *  pointer position into a control-relative ratio without re-decoding. */
  nodeRect(action: string): { x: number; y: number; w: number; h: number } | null;
  /** Deepest visible interactive node whose box contains the point; returns
   *  its action id and layout box, or null. The shells' hit-test entry. */
  hitTest(x: number, y: number): { node: number; action: string; kind: number; x: number; y: number; w: number; h: number; tabsAction?: string; tabsCount?: number; tabsIndex?: number } | null;
  /** Node count of the scene. */
  readonly nodeCount: number;
  /** Swap the theme and rebuild the scene (the next relayout uses it). */
  setTheme(theme: RoseSerializedTheme | string): void;
  /** Register the native-view embedder (a DOM overlay, a WebView host, ...).
   *  Every relayout reports the visible NativeSlot rects to it, in viewport
   *  coordinates; null clears it (the shell then paints placeholders). */
  setNativeHost(host: RoseNativeHost | null): void;
  /** The NativeSlot rects of the last encoded frame, in painter order. */
  readonly nativeSlots: readonly RoseNativeSlot[];
  /** True while a native host is registered, so a shell can skip its
   *  placeholder painting. */
  readonly nativeHosted: boolean;
  /** Queue a scene-property animation (opacity, translation, radius, color
   *  alpha). Engine state only: the wire stays a per-frame snapshot. */
  animate(spec: RoseAnimationSpec): { readonly id: string; cancel(): void };
  /** Cancel one animation id, or all of them. */
  cancelAnimation(id?: string | null): void;
  /** Engine clock, in milliseconds. */
  readonly animationTime: number;
  /** True while an animation runs or waits for its delay. */
  readonly animating: boolean;
  /** Advance to `time` (injected clock when omitted) and encode that frame. */
  frameAt(time?: number): Uint8Array;
}

/* ------------------------------------------------------------------ helpers */

const VALID_KINDS = new Set<number>(Object.values(W));

const num = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const numList = (value: unknown, fallback: readonly number[]): number[] => {
  if (!Array.isArray(value)) return fallback.slice();
  const out: number[] = new Array(value.length);
  for (let i = 0; i < value.length; i++) out[i] = num(value[i], 0);
  return out;
};

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? value as Record<string, unknown> : {};

/** Read a global the shell injects (window.ROSE_SCENE, window.ROSE_THEME). */
function readGlobal(name: string): unknown {
  const g = globalThis as unknown as Record<string, unknown>;
  if (g[name] !== undefined) return g[name];
  const w = g.window as Record<string, unknown> | undefined;
  return w?.[name];
}

function asTree(value: unknown): RoseSerializedWidget {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as RoseSerializedWidget;
    } catch (err) {
      throw new Error(`roseui browser engine: the injected scene is not valid JSON (${(err as Error).message})`);
    }
  }
  return value as RoseSerializedWidget;
}

/* --------------------------------------------------------------- rehydrate */

interface MutableNode {
  kind: WidgetKind;
  props: RoseProps;
  children: MutableNode[];
}

function mutableNode(src: RoseSerializedWidget): MutableNode {
  if (!src || typeof src !== 'object')
    throw new Error('roseui browser engine: a widget node is not an object');
  const kind = src.kind;
  if (typeof kind !== 'number' || !VALID_KINDS.has(kind))
    throw new Error(`roseui browser engine: unknown widget kind ${String(kind)}`);
  const props: RoseProps = {};
  const raw = asObject(src.props);
  for (const key of Object.keys(raw)) {
    if (key === '__proto__') continue;
    const value = raw[key];
    // NativeSlot params are the one structured prop: a flat table of JSON
    // primitives, rebuilt entry by entry so no object sneaks into a style.
    if (key === 'params' && kind === W.Native && value && typeof value === 'object' && !Array.isArray(value)) {
      const table: Record<string, string | number | boolean> = {};
      for (const [pk, pv] of Object.entries(value as Record<string, unknown>)) {
        if (pk === '__proto__') continue;
        if (typeof pv === 'string' || typeof pv === 'number' || typeof pv === 'boolean') table[pk] = pv;
      }
      props.params = table;
      continue;
    }
    // Only JSON primitives reach a style; everything else is dropped, so a
    // hostile payload cannot smuggle objects into the scene.
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
      props[key] = value;
  }
  return { kind: kind as WidgetKind, props, children: [] };
}

/**
 * Rebuild real widget objects from the serialized `{kind, props, children}`
 * tree, so buildScene sees exactly what the `rose*()` builders produce.
 * Iterative: an explicit stack, so a deep authored tree cannot blow the
 * JavaScript call stack.
 */
export function rehydrateWidget(root: RoseSerializedWidget): RoseWidget {
  const rootNode = mutableNode(root);
  const stack: Array<{ node: MutableNode; src: RoseSerializedWidget }> = [
    { node: rootNode, src: root },
  ];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    const kids = Array.isArray(frame.src.children) ? frame.src.children : [];
    for (const child of kids) {
      const node = mutableNode(child);
      frame.node.children.push(node);
      stack.push({ node, src: child });
    }
  }
  return rootNode as unknown as RoseWidget;
}

/* -------------------------------------------------------------------- theme */

/** Rebuild a RoseTheme from the serialized JSON, filling every gap from the
 *  built-in light theme. Wrong types never reach a style: a bad number
 *  becomes the theme's own value. */
export function normalizeTheme(input: RoseSerializedTheme | string): RoseTheme {
  const raw = typeof input === 'string' ? asObject(parseJson(input, 'theme')) : asObject(input);
  const base = roseTheme('light');
  const name = raw.name === 'dark' || raw.name === 'harmony' ? raw.name : 'light';
  const paletteRaw = asObject(raw.palette);
  const palette = { ...base.palette };
  for (const key of Object.keys(base.palette) as (keyof typeof palette)[]) {
    const value = paletteRaw[key];
    if (typeof value === 'number' && Number.isFinite(value)) palette[key] = value >>> 0;
  }
  const typeRaw = asObject(raw.type);
  const type = {} as RoseTypeScale;
  for (const key of Object.keys(base.type) as (keyof RoseTypeScale)[]) {
    const level = asObject(typeRaw[key]);
    const b = base.type[key];
    type[key] = {
      size: num(level.size, b.size),
      weight: num(level.weight, b.weight),
      lineHeight: num(level.lineHeight, b.lineHeight),
      tracking: num(level.tracking, b.tracking),
    };
  }
  const elevationRaw = Array.isArray(raw.elevation) ? raw.elevation : base.elevation;
  const elevation = elevationRaw.map((e) => {
    const level = asObject(e);
    const b = base.elevation[0];
    return {
      blur: num(level.blur, b.blur),
      y: num(level.y, b.y),
      alpha: num(level.alpha, b.alpha),
    };
  });
  const motionRaw = asObject(raw.motion);
  const motionBase = base.motion;
  const ease = numList(motionRaw.ease, motionBase.ease);
  const spring = numList(motionRaw.spring, motionBase.spring);
  return {
    name,
    palette,
    space: numList(raw.space, base.space),
    radius: numList(raw.radius, base.radius),
    type,
    elevation,
    motion: {
      fast: num(motionRaw.fast, motionBase.fast),
      normal: num(motionRaw.normal, motionBase.normal),
      slow: num(motionRaw.slow, motionBase.slow),
      ease: [ease[0] ?? 0, ease[1] ?? 0, ease[2] ?? 0, ease[3] ?? 1] as typeof motionBase.ease,
      spring: [spring[0] ?? 0, spring[1] ?? 0, spring[2] ?? 0, spring[3] ?? 1] as typeof motionBase.spring,
    },
    fontFamily: typeof raw.fontFamily === 'string' ? raw.fontFamily : base.fontFamily,
    minTouch: num(raw.minTouch, base.minTouch),
  };
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`roseui browser engine: the injected ${what} is not valid JSON (${(err as Error).message})`);
  }
}

/* ---------------------------------------------------------------- measurer */

/**
 * A measurer backed by the real font metrics of the browser, through
 * CanvasRenderingContext2D.measureText. Returns null when there is no
 * canvas (a worker, a server, a test), so the caller can fall back.
 */
/** Upper bound of the canvas metric cache: a long document with many font
 *  sizes and weights cannot grow the map without limit. */
const METRIC_CACHE_LIMIT = 4096;

export function roseCanvasMeasurer(fontFamily?: string): TextMeasurer | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const family = fontFamily && fontFamily.trim().length > 0 ? fontFamily : 'sans-serif';
  // Bounded cache keyed by the full measurement input. Map keeps insertion
  // order, so deleting the first key evicts the oldest entry.
  const cache = new Map<string, { width: number; height: number }>();
  return (text: string, fontSize: number, fontWeight: number) => {
    const fs = Number.isFinite(fontSize) ? fontSize : 0;
    const weight = Number.isFinite(fontWeight)
      ? Math.max(100, Math.min(900, fontWeight)) : 400;
    const value = String(text ?? '');
    const key = `${family}\u0000${fs}\u0000${weight}\u0000${value}`;
    const hit = cache.get(key);
    if (hit) return hit;
    // Same line splitting as the host metric table: CRLF -> LF, then split.
    const lines = value.replace(/\r\n?/g, '\n').split('\n');
    let width = 0;
    if (fs > 0) {
      ctx.font = `${weight} ${fs}px ${family}`;
      for (const line of lines) {
        const w = ctx.measureText(line).width;
        if (w > width) width = w;
      }
    }
    // Same line box as the host metric table (fs * 1.25 per line), so a
    // browser frame and a native frame agree on the text box height.
    const metric = { width, height: fs * 1.25 * lines.length };
    if (cache.size >= METRIC_CACHE_LIMIT) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(key, metric);
    return metric;
  };
}

/* ------------------------------------------------------------------ engine */

class BrowserEngine implements RoseBrowserEngine {
  private readonly opts: RoseBrowserEngineOptions;
  private readonly density: number;
  private readonly trees: readonly { readonly minWidth: number; readonly tree: RoseWidget }[];
  private tree: RoseWidget | null = null;
  private activeMinWidth = -1;
  private theme: RoseTheme | null = null;
  private scene: RoseScene | null = null;
  private measure: TextMeasurer | null = null;
  private bytes = 0;
  private width = 0;
  private height = 0;
  private ops = 0;
  private content = 0;
  private pressedAction: string | null = null;
  /** The node under the pointer. Every shell writes it through setHover, so a
   *  hover looks the same whether the pointer is a DOM event, an NSEvent or an
   *  ArkUI MouseEvent. */
  private hoverAction: string | null = null;
  /** The pointer position the hover was resolved from, when the shell gave
   *  one. It re-resolves on every relayout, so a scroll moves the hover with
   *  the document instead of leaving it on the row that slid away. */
  private pointerX: number | null = null;
  private pointerY: number | null = null;
  /** True while the hover came from setHover (an explicit action id) rather
   *  than a position, so a relayout must not overwrite it with a stale point. */
  private hoverPinned = false;
  private focusAction: string | null = null;
  private pristineState: (number | undefined)[] = [];
  /** The keyboard cursor: the action id a Tab/arrow press moved to. Distinct
   *  from focusAction only in what it PAINTS - a Button carries a hover-style
   *  cursor tint, an Input additionally paints the focus ring. */
  private cursorAction: string | null = null;
  /** Interaction values keyed by action id, applied to every relayout:
   *  switches { on: 0|1 }, tabs { index }. Survives structural tree swaps. */
  private switches = new Map<string, number>();
  private tabSelections = new Map<string, number>();
  /** Slider values keyed by action id, stored as ratios 0..1 (value = ratio*max). */
  private sliders = new Map<string, number>();
  /** Input text keyed by action id; applied by mutating the widget tree. */
  private inputs = new Map<string, string>();
  /** True when text changes have not been rebuilt into the scene yet. */
  private setTextDirty = false;
  private scrollY = 0;
  /** The action id whose text changes, kept alongside the map for the walk. */
  private inputActions: string[] = [];
  private lastLayout: RoseLayout | null = null;
  /** Monotonic counter of every state change that can alter the encoded
   *  frame. A relayout whose viewport, scroll offset and revision all match
   *  the last encoded frame returns those bytes instead of redoing the
   *  pipeline. */
  private revision = 0;
  /** The last encoded frame and the exact key it was encoded from. */
  private encoded: Uint8Array | null = null;
  private encodedWidth = Number.NaN;
  private encodedHeight = Number.NaN;
  private encodedScrollY = Number.NaN;
  private encodedRevision = -1;
  /** Viewport of the last relayout request, even when its frame was idle. */
  private viewWidth = 0;
  private viewHeight = 0;
  private timeline: RoseTimeline | null = null;
  /** Duration of the last layout pass, surfaced to the dev DevTools panel. */
  private layoutMs = 0;
  /** Native-view embedder and the slots of the last encoded frame. */
  private nativeHost: RoseNativeHost | null = null;
  private slots: RoseNativeSlot[] = [];

  constructor(opts: RoseBrowserEngineOptions = {}) {
    this.opts = opts;
    this.density = num(opts.density, 1);
    this.trees = Array.isArray(opts.trees) && opts.trees.length > 0
      ? opts.trees.map((t) => ({
        minWidth: num(t.minWidth, 0),
        tree: rehydrateWidget(asTree(t.tree as never)),
      }))
      : [];
  }

  init(): void {
    this.invalidate();
    if (this.trees.length > 0) {
      // Breakpoint mode: the tree swaps at structural breakpoints; widths in
      // between relayout the same tree continuously.
      this.theme = normalizeTheme(
        (this.opts.theme ?? readGlobal('ROSE_THEME')) as RoseSerializedTheme | string);
      this.measure = null;
      // Force selectTree() to rebuild: a second init() must refresh both the
      // scene and the measurer even when the active breakpoint did not change.
      this.activeMinWidth = -1;
      this.selectTree(Number.NaN);
      return;
    }
    const treeInput = this.opts.tree ?? readGlobal('ROSE_SCENE');
    const themeInput = this.opts.theme ?? readGlobal('ROSE_THEME');
    if (treeInput === undefined || treeInput === null)
      throw new Error('roseui browser engine: no scene - inject window.ROSE_SCENE (the JSON widget tree) or pass options.tree');
    if (themeInput === undefined || themeInput === null)
      throw new Error('roseui browser engine: no theme - inject window.ROSE_THEME (the JSON theme) or pass options.theme');
    this.tree = rehydrateWidget(asTree(treeInput));
    this.theme = normalizeTheme(themeInput as RoseSerializedTheme | string);
    this.scene = buildScene(this.tree, this.theme);
    this.timeline = new RoseTimeline(this.scene, this.opts.now);
    this.measure = this.resolveMeasure(this.theme);
    this.bytes = 0;
    this.width = 0;
    this.height = 0;
    this.ops = 0;
  }

  /** Measurer precedence: host-injected opts.measure > the host-native
   *  ROSE_MEASURE global (JSC hosts without a canvas) > the canvas
   *  measurer > the fixed em table. */
  private resolveMeasure(theme: RoseTheme): TextMeasurer {
    if (this.opts.measure) return this.opts.measure;
    const g = globalThis as { ROSE_MEASURE?: TextMeasurer };
    if (typeof g.ROSE_MEASURE === 'function') return g.ROSE_MEASURE;
    return roseCanvasMeasurer(this.opts.fontFamily ?? theme.fontFamily)
      ?? hostMeasureText;
  }

  setTheme(theme: RoseSerializedTheme | string): void {
    this.invalidate();
    this.theme = normalizeTheme(theme);
    // The canvas measurer closes over the theme's font family. Re-resolve it
    // so a theme switch cannot measure with the previous theme's font.
    this.measure = this.resolveMeasure(this.theme);
    if (this.tree) {
      this.scene = buildScene(this.tree, this.theme);
      this.timeline = new RoseTimeline(this.scene, this.opts.now);
      this.bytes = 0;
      this.width = 0;
      this.height = 0;
      this.ops = 0;
      // A theme swap rebuilds the scene but is not a navigation: preserve user data, drop
      // the momentary highlights, and replay stored inputs into the fresh scene.
      this.resetMomentary();
      this.inputActions = [...this.inputs.keys()];
      this.setTextDirty = this.inputActions.length > 0;
    }
  }

  /** Register (or clear) the native-view embedder. The previous host is told
   *  to clear its views immediately, and the next relayout reports the new
   *  frame's slots even when nothing else changed. */
  setNativeHost(host: RoseNativeHost | null): void {
    const next = host && typeof host.place === 'function' ? host : null;
    if (this.nativeHost && this.nativeHost !== next) this.nativeHost.place([]);
    this.nativeHost = next;
    this.invalidate();
    if (next) next.place(this.slots);
  }

  get nativeSlots(): readonly RoseNativeSlot[] { return this.slots; }
  get nativeHosted(): boolean { return this.nativeHost !== null; }

  /** Pick the breakpoint tree for this width; rebuild the scene on change. */
  private selectTree(width: number): void {
    let chosen = this.trees[0]!;
    for (const t of this.trees) {
      if (t.minWidth <= width && t.minWidth >= chosen.minWidth) chosen = t;
    }
    if (chosen.minWidth !== this.activeMinWidth || !this.scene) {
      this.invalidate();
      this.tree = chosen.tree;
      this.activeMinWidth = chosen.minWidth;
      this.scene = buildScene(this.tree!, this.theme!);
      this.timeline = new RoseTimeline(this.scene, this.opts.now);
      this.measure = this.resolveMeasure(this.theme!);
      // A structural swap drops the momentary highlights, but switch/tab/input VALUES
      // survive: they are the user's data, not a gesture.
      this.resetMomentary();
      this.inputActions = [...this.inputs.keys()];
      this.setTextDirty = this.inputActions.length > 0;
    }
  }

  /**
   * Drop the momentary gesture state before a rebuilt scene takes over.
   *
   * The new tree can reuse an action id for a DIFFERENT control, so a hover,
   * keyboard cursor, focus ring or press pinned to the old tree would paint
   * the wrong node. The pointer position goes too: relayout resolves the
   * pointer after the swap, and a remembered point would immediately re-hover
   * whatever now sits under it. User data (switch/tab/slider/input values) is
   * not momentary and is kept by the caller.
   */
  private resetMomentary(): void {
    this.pressedAction = null;
    this.hoverAction = null;
    this.cursorAction = null;
    this.focusAction = null;
    this.hoverPinned = false;
    this.pointerX = null;
    this.pointerY = null;
    this.pristineState = [];
  }

  /** Drop the encoded frame: the next relayout must run the full pipeline.
   *  Every public method that can change what is painted calls this (or
   *  bumps the revision through setPressed), so a stale frame is never
   *  returned. */
  private invalidate(): void {
    this.revision++;
    this.encoded = null;
  }

  /**
   * Interaction state, Flutter's setState in miniature: mark the node whose
   * action id matches as pressed (or clear it), then relayout repaints it in
   * the pressed colors. No tree rebuild - a state change is one style write.
   */
  setPressed(action: string | null): void {
    this.invalidate();
    this.pressedAction = action;
    this.applyPressed();
  }

  /** The pointer moved onto (or off) a control. Same mechanism as
   *  setPressed: one style write, reverted exactly on clear. An action id is
   *  only a snapshot - setPointer is the durable form. */
  setHover(action: string | null): void {
    const next = typeof action === 'string' ? action : null;
    // An explicit action clears the remembered position: the caller knows the
    // node, and a stale point would immediately overrule it.
    this.pointerX = null;
    this.pointerY = null;
    this.hoverPinned = true;
    if (next === this.hoverAction) return;
    this.invalidate();
    this.hoverAction = next;
    this.applyPressed();
  }

  /** Park the pointer at a viewport point. The node is resolved now and again
   *  after every layout, so scrolling under a resting cursor keeps the tint on
   *  whatever is actually beneath it. */
  setPointer(x: number | null, y: number | null): void {
    const hasPoint = typeof x === 'number' && Number.isFinite(x)
      && typeof y === 'number' && Number.isFinite(y);
    this.invalidate();
    this.pointerX = hasPoint ? x : null;
    this.pointerY = hasPoint ? y : null;
    this.hoverPinned = false;
    this.resolvePointer();
  }

  /** Re-hit-test the remembered point against the CURRENT layout. Silent when
   *  no pointer was ever reported, so an authored hover is never disturbed. */
  private resolvePointer(): void {
    const x = this.pointerX;
    const y = this.pointerY;
    if (x === null || y === null) {
      // The pointer left with no explicit action to fall back on: clear the
      // hover instead of letting the last resolved node keep its tint.
      if (this.hoverAction !== null && !this.hoverPinned) {
        this.invalidate();
        this.hoverAction = null;
        this.applyPressed();
      }
      return;
    }
    const hit = this.hitTest(x, y);
    const next = hit ? hit.action : null;
    if (next === this.hoverAction) return;
    this.invalidate();
    this.hoverAction = next;
    this.applyPressed();
  }

  /** The action id the pointer resolves to right now. */
  get hoveredAction(): string | null { return this.hoverAction; }

  /** Flip a Switch (active 0<->1) whose action id matches. Returns the new
   *  value, or null when no such switch exists. */
  toggle(action: string): number | null {
    const current = this.switches.get(action);
    const scene = this.scene;
    let next: number;
    if (current === undefined) {
      // Read the authored value from the live scene once, then flip it.
      const st = scene ? this.findStyle(scene, action) : null;
      if (!st) return null;
      next = st.active === 1 ? 0 : 1;
    } else {
      next = current === 1 ? 0 : 1;
    }
    this.invalidate();
    this.switches.set(action, next);
    return next;
  }

  /** Set a Tabs' active index (style.value) by action id. Out-of-range and
   *  disabled bands are inert: only a real enabled child can be selected. */
  select(action: string, index: number): void {
    if (!Number.isFinite(index) || index < 0) return;
    const idx = Math.trunc(index);
    const scene = this.scene;
    if (scene) {
      let tabs = -1;
      for (let i = 0; i < scene.count; i++) {
        if (scene.kind[i] !== W.Tabs) continue;
        const a = scene.style[i].actionIdx;
        if (a >= 0 && scene.strings[a] === action) { tabs = i; break; }
      }
      if (tabs >= 0) {
        let child = scene.firstChild[tabs];
        let pos = 0;
        let target = -1;
        while (child !== -1 && child < scene.count) {
          if (pos === idx) { target = child; break; }
          child = scene.nextSibling[child];
          pos++;
        }
        if (target < 0 || scene.style[target]!.state === 4) return;
      }
    }
    this.invalidate();
    this.tabSelections.set(action, idx);
  }

  private findStyle(scene: RoseScene, action: string): RoseStyle | null {
    for (let i = 0; i < scene.count; i++) {
      const st = scene.style[i];
      if (st.actionIdx >= 0 && scene.strings[st.actionIdx] === action) return st;
    }
    return null;
  }

  /** Focus an Input by action id. Non-Input actions never paint focus, but
   *  they DO carry the keyboard cursor, so a Tab move over a Button is
   *  visible and the next Tab continues from it. */
  setFocus(action: string | null): void {
    const next = typeof action === 'string' ? action : null;
    this.invalidate();
    this.focusAction = next;
    this.cursorAction = next;
    // Paint the cursor on the live scene now, the way setPressed does, so a
    // host that forgets to relayout still shows where the keyboard went.
    this.applyPressed();
  }

  /** The action id carrying the keyboard cursor. */
  get focusedAction(): string | null { return this.cursorAction; }

  /** Every focusable action id in preorder: a node with an action, visible,
   *  and not disabled. Preorder is the reading order the wire already uses,
   *  so the cursor walks the layout the user sees - no second sort, no
   *  geometry pass, and identical order on every shell. */
  private focusables(): string[] {
    const scene = this.scene;
    const layout = this.lastLayout;
    const out: string[] = [];
    if (!scene) return out;
    const seen = new Set<string>();
    for (let i = 0; i < scene.count; i++) {
      const st = scene.style[i];
      if (st.actionIdx < 0) continue;
      // A disabled control is not reachable by keyboard, and neither is a
      // node the viewport culled (scrolled away or clipped out).
      if (st.state === 4) continue;
      if (layout && layout.visible[i] === 0) continue;
      const action = scene.strings[st.actionIdx];
      // One entry per action id: a Tabs band and its parent can share none, but wrappers do
      // repeat an action …
      if (action && !seen.has(action)) {
        seen.add(action);
        out.push(action);
      }
    }
    return out;
  }

  /** Scene index of the node carrying this action id, or -1. The wire has no
   *  action table, so a keyboard activation (which has no pointer position to
   *  hit-test) resolves its node here. */
  nodeIndex(action: string): number {
    const scene = this.scene;
    if (!scene) return -1;
    for (let i = 0; i < scene.count; i++) {
      const st = scene.style[i];
      if (st.actionIdx >= 0 && scene.strings[st.actionIdx] === action) return i;
    }
    return -1;
  }

  /** Advance the keyboard cursor to the next/previous focusable node.
   *  Wrapping is opt-in: a Tab that silently jumps from the last control to
   *  the first is how users lose their place. */
  focusNext(backwards = false, wrap = false): string | null {
    const order = this.focusables();
    if (order.length === 0) return null;
    const at = this.cursorAction === null ? -1 : order.indexOf(this.cursorAction);
    let next: number;
    if (at < 0) next = backwards ? order.length - 1 : 0;
    else {
      next = at + (backwards ? -1 : 1);
      if (next < 0 || next >= order.length) {
        if (!wrap) return this.cursorAction;
        next = next < 0 ? order.length - 1 : 0;
      }
    }
    const action = order[next]!;
    this.setFocus(action);
    return action;
  }
  /** Set a Slider's value by action id as a ratio 0..1 of its max. */
  setValue(action: string, ratio: number): void {
    if (!Number.isFinite(ratio)) return;
    this.invalidate();
    this.sliders.set(action, Math.max(0, Math.min(1, ratio)));
  }

  /** Locate a node's layout box by action id, or null. */
  nodeRect(action: string): { x: number; y: number; w: number; h: number } | null {
    const scene = this.scene;
    if (!scene || !this.lastLayout) return null;
    for (let i = 0; i < scene.count; i++) {
      const st = scene.style[i];
      if (st.actionIdx < 0 || scene.strings[st.actionIdx] !== action) continue;
      const o = i * 4;
      return { x: this.lastLayout.box[o], y: this.lastLayout.box[o + 1],
        w: this.lastLayout.box[o + 2], h: this.lastLayout.box[o + 3] };
    }
    return null;
  }

  /** Deepest visible interactive node containing the point (the shells'
   *  hit-test). Scene indices are preorder, so a reverse scan hits the
   *  topmost node first - the same rule the frame hit-tests use. */
  hitTest(x: number, y: number): { node: number; action: string; kind: number; x: number; y: number; w: number; h: number; tabsAction?: string; tabsCount?: number; tabsIndex?: number } | null {
    const scene = this.scene;
    const layout = this.lastLayout;
    if (!scene || !layout || layout.count === 0) return null;
    if (!(x >= 0 && x < this.frameWidth && y >= 0 && y < this.frameHeight)) return null;
    for (let i = layout.count - 1; i >= 0; i--) {
      if (layout.visible[i] === 0) continue;
      const st = scene.style[i];
      if (st.actionIdx < 0) continue;
      const o = i * 4;
      const bx = layout.box[o], by = layout.box[o + 1];
      const bw = layout.box[o + 2], bh = layout.box[o + 3];
      if (!(x >= bx && x < bx + bw && y >= by && y < by + bh)) continue;
      // Disabled (state 4) controls absorb the hit: never fall through to an
      // actionable ancestor (a Tabs parent, a card) behind them.
      if (st.state === 4) return null;
      // A Tabs child (a button) is not the Tabs: select() needs the PARENT action id AND
      // the child's real ordinal - bands can differ in width, padding and gap …
      let tabsAction: string | undefined;
      let tabsCount: number | undefined;
      let tabsIndex: number | undefined;
      for (let p = scene.parent[i]!; p >= 0; p = scene.parent[p]!) {
        const ps = scene.style[p]!;
        if (scene.kind[p] !== W.Tabs || ps.actionIdx < 0) continue;
        tabsAction = scene.strings[ps.actionIdx];
        tabsCount = Math.max(1, ps.columns | 0);
        let band = i;
        while (band >= 0 && scene.parent[band] !== p) band = scene.parent[band]!;
        if (band >= 0) {
          let ordinal = 0;
          for (let c = scene.firstChild[p]; c !== -1 && c < scene.count; c = scene.nextSibling[c]) {
            if (c === band) { tabsIndex = ordinal; break; }
            ordinal++;
          }
        }
        break;
      }
      const hit = { node: i, action: scene.strings[st.actionIdx], kind: scene.kind[i], x: bx, y: by, w: bw, h: bh };
      if (tabsAction === undefined) return hit;
      return tabsIndex === undefined
        ? { ...hit, tabsAction, tabsCount }
        : { ...hit, tabsAction, tabsCount, tabsIndex };
    }
    return null;
  }

  /** Replace an Input's text by action id. Mutates the widget tree (the
   *  rehydrated nodes are plain objects) and marks the scene stale; the next
   *  relayout rebuilds it - one linear buildScene pass, cheaper than any
   *  layout. */
  setText(action: string, text: string): void {
    const value = String(text ?? '');
    this.invalidate();
    this.inputs.set(action, value);
    if (!this.setTextDirty) this.inputActions = [action];
    else this.inputActions.push(action);
    this.setTextDirty = true;
  }

  /** Document scroll offset; clamped against the last known content height
   *  and viewport so the window never leaves the document. */
  setScroll(offset: number): void {
    if (!Number.isFinite(offset)) return;
    // Before the first layout there is no content height to clamp against;
    // keep the requested offset so the first relayout can apply it.
    if (this.content <= 0 && this.height <= 0) {
      const next = Math.max(0, offset);
      if (next !== this.scrollY) this.invalidate();
      this.scrollY = next;
      return;
    }
    const max = Math.max(0, Math.ceil(this.content - this.height));
    const next = Math.max(0, Math.min(offset, max));
    if (next !== this.scrollY) this.invalidate();
    this.scrollY = next;
  }

  /** The current text of the node with this action id (authored, or whatever
   *  setText last wrote). Empty when absent or not an Input. */
  nodeText(action: string): string {
    const scene = this.scene;
    if (!scene) return '';
    for (let i = 0; i < scene.count; i++) {
      const st = scene.style[i];
      if (scene.kind[i] !== W.Input || st.actionIdx < 0) continue;
      if (scene.strings[st.actionIdx] !== action) continue;
      const pending = this.inputs.get(action);
      if (pending !== undefined) return pending;
      return st.textIdx >= 0 ? scene.strings[st.textIdx] : '';
    }
    return '';
  }

  /** Walk the tree and write the stored texts onto the matching nodes. */
  private applyTextInputs(): void {
    if (!this.setTextDirty || this.inputActions.length === 0) return;
    const wanted = new Set(this.inputActions);
    this.inputActions = [];
    const stack: Array<{ node: { kind: number; props: Record<string, unknown>; children: unknown[] } | null }> = [];
    if (this.tree) stack.push({ node: this.tree as never });
    while (stack.length > 0) {
      const frame = stack.pop()!;
      const node = frame.node;
      if (!node || typeof node !== 'object') continue;
      const props = node.props as Record<string, unknown>;
      const action = typeof props.action === 'string' ? props.action : '';
      if (action !== '' && wanted.has(action) && node.kind === W.Input) {
        props.text = this.inputs.get(action) ?? '';
        wanted.delete(action);
      }
      const kids = Array.isArray(node.children) ? node.children : [];
      for (const child of kids) stack.push({ node: child as never });
      if (wanted.size === 0) break;
    }
    // Rebuild the scene from the mutated tree (other interaction values are
    // re-applied to the fresh scene on this same relayout).
    if (this.tree) {
      this.scene = buildScene(this.tree, this.theme!);
      this.timeline = new RoseTimeline(this.scene, this.opts.now);
    }
    this.setTextDirty = false;
  }

  /** Write the stored switch/tab values into the live scene. */
  private applyInteraction(): void {
    const scene = this.scene;
    if (!scene) return;
    if (this.switches.size === 0 && this.tabSelections.size === 0 && this.sliders.size === 0) return;
    for (let i = 0; i < scene.count; i++) {
      const st = scene.style[i];
      if (st.actionIdx < 0) continue;
      const action = scene.strings[st.actionIdx];
      if (scene.kind[i] === W.Switch && this.switches.has(action))
        st.active = (this.switches.get(action) === 1 ? 1 : 0) as 0 | 1;
      if (scene.kind[i] === W.Tabs && this.tabSelections.has(action)) {
        // A narrower breakpoint can have fewer bands: clamp the remembered index to this
        // tree instead of leaving no band highlighted.
        let count = 0;
        for (let c = scene.firstChild[i]; c !== -1 && c < scene.count; c = scene.nextSibling[c]) count++;
        st.value = count > 0
          ? Math.min(Math.max(0, this.tabSelections.get(action)!), count - 1)
          : 0;
        // Recolor the tab children so the selected band matches the buttons:
        // the selected child reads brand/onBrand, the rest read muted.
        const palette = this.theme!.palette;
        const idx = st.value;
        let child = scene.firstChild[i];
        let pos = 0;
        while (child !== -1 && child < scene.count) {
          const cs = scene.style[child];
          // A disabled band keeps its muted palette even if an older shell
          // asked to select it before this engine hardened select().
          if (cs.state !== 4) {
            const on = pos === idx;
            cs.bg = on ? palette.brand : palette.surfaceAlt;
            cs.fg = on ? palette.onBrand : palette.onSurface;
          }
          child = scene.nextSibling[child];
          pos++;
        }
      }
      if (scene.kind[i] === W.Slider && this.sliders.has(action))
        st.value = this.sliders.get(action)! * st.max;
    }
  }

  private applyPressed(): void {
    const scene = this.scene;
    if (!scene) return;
    // style.state is an ENUM (0 normal, 1 hover, 2 pressed, 3 focus, 4 disabled), not a
    // bitmask.
    for (let i = 0; i < scene.count; i++) {
      const st = scene.style[i];
      if (this.pristineState[i] === undefined) this.pristineState[i] = st.state;
      const action = st.actionIdx >= 0 ? scene.strings[st.actionIdx] : '';
      const base = this.pristineState[i] ?? 0;
      // Fixed precedence: disabled > pressed > focus > cursor > hover. Focus only paints on
      // Input nodes; the cursor and the hover both render as state 1 …
      if (base === 4) st.state = 4;
      else if (action !== '' && action === this.pressedAction) st.state = 2;
      else if (scene.kind[i] === W.Input && action !== '' && action === this.focusAction) st.state = 3;
      // The keyboard cursor is visible on every control, not only on Inputs:
      // a Tab press that changes nothing on screen reads as a broken key.
      else if (action !== '' && action === this.cursorAction) st.state = 1;
      // Hover is the weakest momentary state: a pointer resting on a control
      // must never outrank a press, the keyboard cursor or an authored
      // disabled node.
      else if (action !== '' && action === this.hoverAction) st.state = 1;
      else st.state = base;
    }
  }

  relayout(width: number, height: number): Uint8Array {
    if (this.trees.length > 0) this.selectTree(width);
    if (!this.scene || !this.theme || !this.measure) this.init();
    const w = Math.max(0, num(width, 0));
    const h = Math.max(0, num(height, 0));
    // Remember the viewport: frameAt re-encodes at exactly this size.
    this.viewWidth = w;
    this.viewHeight = h;
    // Idle-frame fast path: nothing that can change the rendering has moved
    // since the last encode, and the viewport is identical, so the bytes we
    // already produced are still exact. A live animation is part of "nothing":
    // while it runs, frameAt() invalidates before asking for a frame.
    if (this.encoded
        && w === this.encodedWidth && h === this.encodedHeight
        && this.scrollY === this.encodedScrollY
        && this.revision === this.encodedRevision) {
      return this.encoded;
    }
    return this.render(w, h);
  }

  private render(w: number, h: number): Uint8Array {
    this.applyTextInputs();
    this.applyInteraction();
    const scene = this.scene!;
    const theme = this.theme!;
    // One shared measurer: two font tables would place a translated run by a
    // width the layout never used.
    const measure = this.opts.measure ?? this.measure!;
    const viewport: RoseViewport = {
      width: w,
      height: h,
      density: this.density,
      scrollY: this.scrollY,
    };
    const layoutStarted = monotonicNow();
    let layout = layoutScene(scene, viewport, measure);
    this.content = layout.count > 0 ? layout.contentH[0] : 0;
    // A breakpoint swap can shrink the document under an existing scroll.
    // Re-clamp and repaint once so a stale offset never leaves a blank window.
    const maxScroll = Math.max(0, Math.ceil(this.content - viewport.height));
    if (this.scrollY > maxScroll) {
      this.scrollY = maxScroll;
      layout = layoutScene(scene, { ...viewport, scrollY: maxScroll }, measure);
      this.content = layout.count > 0 ? layout.contentH[0] : 0;
    }
    this.layoutMs = monotonicNow() - layoutStarted;
    // The pointer is a position, not a node: resolve it against THIS layout, then paint.
    this.lastLayout = layout;
    this.resolvePointer();
    this.applyPressed();
    // This frame carries every live tween's value at the current instant.
    this.timeline?.markFrame();
    const display = paintScene(scene, layout, theme);
    if (this.timeline) {
      for (let i = 0; i < display.count; i++)
        this.timeline.translateRect(display.node[i]!, display.rect, i);
    }
    // Native slots are part of the frame: collect them after every transform
    // (scroll is already in the boxes, the timeline translated the rects) and
    // hand them to the embedder. With no host the shell paints placeholders.
    this.slots = slotsOf(display);
    this.nativeHost?.place(this.slots);
    const bytes = encodeDisplayList(display);
    this.bytes = bytes.length;
    this.width = display.width;
    this.height = display.height;
    this.ops = display.count;
    this.encoded = bytes;
    this.encodedWidth = w;
    this.encodedHeight = h;
    this.encodedScrollY = this.scrollY;
    this.encodedRevision = this.revision;
    this.reportDevtools();
    return bytes;
  }

  animate(spec: RoseAnimationSpec): { readonly id: string; cancel(): void } {
    // Every schedule, replacement or cancellation starts a new painted state,
    // so the idle frame cache can never answer for it.
    if (!this.timeline) this.init();
    this.invalidate();
    const handle = this.timeline!.animate(spec);
    this.reportDevtools();
    return handle;
  }

  cancelAnimation(id?: string | null): void {
    // Cancellation puts authored values back: the frame must be re-encoded,
    // even though the clock did not move.
    this.invalidate();
    this.encodedRevision = -1;
    this.timeline?.cancel(id ?? undefined);
    this.reportDevtools();
  }

  get animationTime(): number { return this.timeline?.currentTime ?? 0; }
  get animating(): boolean { return (this.timeline?.activeCount ?? 0) > 0; }

  /** Advance the engine clock and encode the frame at that instant. The first
   *  call after an animation settles lands exactly on its target, so the bytes
   *  equal a static frame with that final value; later calls fall back to the
   *  idle byte cache. */
  frameAt(time?: number): Uint8Array {
    if (!this.timeline || !this.scene) this.init();
    const w = this.viewWidth;
    const h = this.viewHeight;
    if (!(w > 0 && h > 0))
      throw new Error('roseui browser engine: relayout before frameAt(time)');
    this.timeline!.advance(time);
    // The cached frame is exact only for the instant the timeline last painted.
    // While a track runs that instant moves every call; once it lands, its
    // target stays painted and is re-encoded here, after which the timeline asks
    // for no more frames and the idle cache answers again.
    if (this.timeline!.frameStale) {
      this.invalidate();
      this.encodedRevision = -1;
    }
    return this.relayout(w, h);
  }

  get frameBytes(): number { return this.bytes; }
  get frameWidth(): number { return this.width; }
  get frameHeight(): number { return this.height; }
  get opCount(): number { return this.ops; }
  /** Natural content height of the scene at the last relayout width. */
  get contentHeight(): number { return this.content; }
  /** The clamped offset actually rendered at. */
  get currentScrollY(): number { return this.scrollY; }
  get nodeCount(): number { return this.scene ? this.scene.count : 0; }

  /** Hand the panel its numbers. The hook exists only in a dev document (the
   *  DevTools script defines it); every other host skips on the `typeof`. */
  private reportDevtools(): void {
    const sink = (globalThis as {
      __rosetack_devtools_roseui?: (stats: RoseDevtoolsStats) => void;
    }).__rosetack_devtools_roseui;
    if (typeof sink !== 'function') return;
    try {
      sink({
        ops: this.ops,
        layoutMs: Number(this.layoutMs.toFixed(3)),
        animating: this.animating,
        nodeCount: this.nodeCount,
        frameBytes: this.bytes,
      });
    } catch {
      // A panel that throws must never perturb the engine.
    }
  }
}

/** Build the browser engine. The scene + theme may arrive as options or as
 *  the `ROSE_SCENE` / `ROSE_THEME` globals the shell injects. */
export function roseBrowserEngine(options: RoseBrowserEngineOptions = {}): RoseBrowserEngine {
  return new BrowserEngine(options);
}
