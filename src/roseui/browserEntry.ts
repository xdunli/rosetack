/**
 * roseui browser entry - the ES module the web shell imports.
 *
 * The shell injects the scene and the theme BEFORE this module loads:
 *
 *   <script>window.ROSE_SCENE = {...}; window.ROSE_THEME = {...};</script>
 *   <script type="module" src="./roseui-engine.js"></script>
 *
 * This module builds the engine, exposes it as `window.roseui`, and
 * re-lays out the frame on every window resize, announcing each new frame
 * with a `roseframe` CustomEvent the shell listens to.
 *
 * Browser only: no node builtin is imported anywhere in this graph.
 */
import { roseBrowserEngine } from './browser.js';
import type { RoseBrowserEngine } from './browser.js';

export { roseBrowserEngine, rehydrateWidget, normalizeTheme, roseCanvasMeasurer } from './browser.js';
export type {
  RoseBrowserEngine, RoseBrowserEngineOptions, RoseSerializedWidget, RoseSerializedTheme,
} from './browser.js';

/** The global the shell injects the scene into. */
const SCENE_GLOBAL = 'ROSE_SCENE';
/** The global the shell injects the theme into. */
const THEME_GLOBAL = 'ROSE_THEME';
/** One listener for the lifetime of the module, always bound to the latest engine. */
let resizeRegistered = false;

function requiredGlobal(name: string): unknown {
  const g = globalThis as unknown as Record<string, unknown>;
  if (g[name] !== undefined) return g[name];
  const w = g.window as Record<string, unknown> | undefined;
  if (w && w[name] !== undefined) return w[name];
  throw new Error(
    `roseui browser engine: window.${name} is missing - inject the JSON ` +
    `${name === SCENE_GLOBAL ? 'widget tree' : 'theme'} before the engine module loads.`);
}

/** Build the engine from the injected globals and wire the resize listener. */
export function init(options: {
  readonly tree?: unknown;
  readonly trees?: unknown;
  readonly theme?: unknown;
} = {}): RoseBrowserEngine {
  const theme = options.theme ?? requiredGlobal(THEME_GLOBAL);
  // Breakpoint trees win: one authored tree per width bucket, laid out at the
  // EXACT window width between breakpoints.
  const trees = options.trees
    ?? (globalThis as unknown as Record<string, unknown>).ROSE_TREES
    ?? ((globalThis as unknown as { window?: Record<string, unknown> }).window?.ROSE_TREES);
  const engineInput = Array.isArray(trees)
    ? { trees, theme }
    : { tree: options.tree ?? requiredGlobal(SCENE_GLOBAL), theme };
  const engine = roseBrowserEngine(engineInput as never);
  engine.init();

  // The shell reads window.roseui.{relayout,frameWidth,...}. The counters are live getters,
  // so they never go stale whichever path relayouts (the facade or the exported engine).
  const g = globalThis as unknown as { roseui?: unknown; addEventListener?: unknown };
  const facade = {
    init: (): void => engine.init(),
    relayout: (width: number, height: number): Uint8Array => engine.relayout(width, height),
    setPressed: (action: string | null): void => engine.setPressed(action),
    setHover: (action: string | null): void => engine.setHover(action),
    setPointer: (x: number | null, y: number | null): void => engine.setPointer(x, y),
    hoveredAction: (): string | null => engine.hoveredAction,
    setFocus: (action: string | null): void => engine.setFocus(action),
    focusNext: (backwards?: boolean, wrap?: boolean): string | null =>
      engine.focusNext(backwards, wrap),
    nodeIndex: (action: string): number => engine.nodeIndex(action),
    toggle: (action: string): number | null => engine.toggle(action),
    select: (action: string, index: number): void => engine.select(action, index),
    setValue: (action: string, ratio: number): void => engine.setValue(action, ratio),
    setText: (action: string, text: string): void => engine.setText(action, text),
    nodeText: (action: string): string => engine.nodeText(action),
    setScroll: (offset: number): void => engine.setScroll(offset),
    nodeRect: (action: string) => engine.nodeRect(action),
    hitTest: (x: number, y: number) => engine.hitTest(x, y),
    setTheme: (theme: never): void => engine.setTheme(theme),
    setNativeHost: (host: never): void => engine.setNativeHost(host),
    nativeSlots: () => engine.nativeSlots,
    animate: (spec: never) => engine.animate(spec),
    cancelAnimation: (id?: string | null): void => engine.cancelAnimation(id),
    frameAt: (time?: number): Uint8Array => engine.frameAt(time),
    // Methods, not getters: the shell bridges these by name across the page.
    animationTime: (): number => engine.animationTime,
    animating: (): boolean => engine.animating,
    get nativeHosted() { return engine.nativeHosted; },
    get frameBytes() { return engine.frameBytes; },
    get frameWidth() { return engine.frameWidth; },
    get frameHeight() { return engine.frameHeight; },
    get opCount() { return engine.opCount; },
    get contentHeight() { return engine.contentHeight; },
    get currentScrollY() { return engine.currentScrollY; },
    get nodeCount() { return engine.nodeCount; },
    // A method, not a getter: every native shell reaches these through a
    // string-keyed bridge call, which cannot read a getter.
    focusedAction: (): string | null => engine.focusedAction,
  };
  g.roseui = facade;

  const listen = g.addEventListener;
  if (typeof listen === 'function') {
    const onResize = (): void => {
      const current = g.roseui as {
        relayout(w: number, h: number): Uint8Array;
        readonly opCount: number;
      } | undefined;
      if (!current) return;
      const w = globalThis as unknown as { innerWidth?: number; innerHeight?: number };
      const width = typeof w.innerWidth === 'number' ? w.innerWidth : 0;
      const height = typeof w.innerHeight === 'number' ? w.innerHeight : 0;
      current.relayout(width, height);
      dispatchFrame(width, height, current);
    };
    if (!resizeRegistered) {
      (listen as (type: string, fn: () => void) => void).call(globalThis, 'resize', onResize);
      resizeRegistered = true;
    }
  }
  return engine;
}

/** Announce a freshly painted frame to the shell. */
function dispatchFrame(width: number, height: number, frame: { readonly opCount: number }): void {
  const g = globalThis as unknown as { dispatchEvent?: (e: unknown) => boolean };
  if (typeof g.dispatchEvent !== 'function') return;
  const CustomEventCtor = (globalThis as unknown as { CustomEvent?: new (type: string, init: { detail: unknown }) => Event })
    .CustomEvent;
  if (!CustomEventCtor) return;
  g.dispatchEvent(new CustomEventCtor('roseframe', {
    detail: { width, height, opCount: frame.opCount },
  }));
}

// The engine module is loaded as a side effect: build it, publish it and paint the first
// frame at the current window size.
const g0 = globalThis as unknown as { ROSE_AUTORUN?: boolean };
let engine: RoseBrowserEngine | null = null;
if (g0.ROSE_AUTORUN !== false) {
  engine = init();
  const view = globalThis as unknown as { innerWidth?: number; innerHeight?: number };
  const facade = (globalThis as unknown as { roseui: { relayout(w: number, h: number): Uint8Array } }).roseui;
  facade.relayout(
    typeof view.innerWidth === 'number' ? view.innerWidth : 0,
    typeof view.innerHeight === 'number' ? view.innerHeight : 0,
  );
  void engine;
}

export default engine;
