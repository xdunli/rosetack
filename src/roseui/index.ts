/**
 * roseui - the public API of the rosetack display-list engine.
 *
 * One closed widget set, one theme, one two-pass layout, one painter, one byte
 * format. Every platform shell consumes `encodeDisplayList()` output, so the
 * pixels cannot drift between Android, iOS, HarmonyOS, HarmonyOS PC, desktop,
 * web, the three mini-program dialects and the three native desktop OSes.
 */
export {
  ROSE_MAGIC, ROSE_WIRE_VERSION, ROSE_HEADER_BYTES, ROSE_OP_BYTES,
  NO_STRING, W, OP, DESKTOP_TARGETS, MINI_TARGETS, NATIVE_PAYLOAD_SEP,
} from './contract.js';
export type {
  RoseTarget, WidgetKind, OpCode, Color, RosePalette, RoseTypeLevel,
  RoseTypeScale, RoseElevation, RoseMotion, RoseTheme, RoseProps, RoseWidget,
  RoseStyle, RoseScene, RoseViewport, TextMeasurer, RoseLayout,
  RoseDisplayList, RosePatch, RoseShellOptions, RoseShell, RoseAdaptiveFrame,
} from './contract.js';

export {
  ROSE_SPACE, ROSE_RADIUS, ROSE_TYPE, ROSE_ELEVATION, ROSE_MOTION,
  pack, mix, withAlpha, unpack,
} from './tokens.js';
export { roseTheme, lightTheme, darkTheme, harmonyTheme } from './theme.js';

export {
  roseScaffold, roseAppBar, roseSurface, roseCard, roseText, roseButton,
  roseIcon, roseImage, roseRow, roseColumn, roseStack, roseGrid, roseList,
  roseListItem, roseDivider, roseSpacer, roseInput, roseSwitch, roseSlider,
  roseProgress, roseBadge, roseAvatar, roseTabs, roseDialog, roseChart,
  roseTable, roseTooltip, roseMenu, roseNative, WIDGET_NAMES, widgetName, walk,
  cloneWidget,
} from './widgets.js';
export {
  nativePayload, nativeParams, parseNativePayload, nativeSlots,
} from './native.js';
export type { RoseNativeSlot, RoseNativeHost } from './native.js';
export { galleryScene, galleryVariants } from './gallery.js';
export { showcaseScene, showcaseBreakpoints, SHOWCASE_CATEGORIES } from './showcase.js';

export { buildScene, sceneNodeCount, sceneDepth } from './scene.js';
export { RoseTimeline, ease } from './animation.js';
export type {
  RoseAnimEasing, RoseAnimProperty, RoseAnimationSpec, RoseAnimationHandle,
} from './animation.js';
export { layoutScene, hitTest, unionBox } from './layout.js';
export { paintScene, displayListStats } from './paint.js';
export { encodeDisplayList, decodeDisplayList, frameBytes, opName } from './wire.js';
export { frameHash, svgHash } from './hash.js';

/** Decode a frame and stamp its sha256. Node-side: the browser engine uses
 *  the raw decoder (no crypto) because it never needs a frame identity. */
export function decodeFrame(bytes: Uint8Array): RoseDisplayList {
  const dl = decodeDisplayList(bytes);
  return { ...dl, hash: frameHash(bytes) };
}
export { diffWidgets, applyPatch, patchRatio } from './diff.js';
export { renderSvg, opCounts, measureText } from './host.js';
export { renderPng, renderPpm } from './raster.js';
export { ROSETACK_TARGETS, emitShell, capabilitiesOf } from './targets/index.js';

/** Build a complete frame from an authored widget tree. This is the one
 *  pipeline every target shares - callers never re-implement layout or paint. */
import type {
  RoseTheme, RoseWidget, RoseViewport, RoseScene, RoseLayout,
  RoseDisplayList,
} from './contract.js';
import { buildScene } from './scene.js';
import { layoutScene } from './layout.js';
import { paintScene } from './paint.js';
import { encodeDisplayList, decodeDisplayList } from './wire.js';
import { frameHash } from './hash.js';
import { measureText } from './host.js';
import { diffWidgets, applyPatch } from './diff.js';
import { galleryVariants } from './gallery.js';

export interface RoseFrame {
  readonly widget: RoseWidget;
  readonly theme: RoseTheme;
  readonly viewport: RoseViewport;
  readonly scene: RoseScene;
  readonly layout: RoseLayout;
  readonly display: RoseDisplayList;
  readonly bytes: Uint8Array;
  readonly hash: string;
}

export function buildFrame(
  widget: RoseWidget,
  theme: RoseTheme,
  viewport: RoseViewport,
): RoseFrame {
  const scene = buildScene(widget, theme);
  const layout = layoutScene(scene, viewport, measureText);
  const painted = paintScene(scene, layout, theme);
  const bytes = encodeDisplayList(painted);
  const hash = frameHash(bytes);
  // The display list carries its own identity, so a decoded frame matches.
  const display: RoseDisplayList = { ...painted, hash };
  return { widget, theme, viewport, scene, layout, display, bytes, hash };
}

/** Measure this engine's own compile pipeline, in-process. It reports a real
 *  dirty-region saving and never claims a Flutter comparison we did not run. */
export interface RoseBenchmark {
  iterations: number; framesPerSecond: number; msPerFrame: number;
  nodes: number; ops: number; bytes: number;
  fullRepaintNodes: number; repaintNodes: number; savedPercent: number;
}

export function benchFrame(
  widget: RoseWidget, theme: RoseTheme, viewport: RoseViewport, iterations: number,
): RoseBenchmark {
  const frame = buildFrame(widget, theme, viewport);
  // Compare against a genuinely different screen: a same-tree diff would
  // report a fake 100% saving.
  const variants = galleryVariants(theme);
  const names = Object.keys(variants).sort();
  const other = variants[names[names.length - 1]];
  const otherFrame = buildFrame(other, theme, viewport);
  const patch = diffWidgets(widget, other, otherFrame.layout);
  const repaint = applyPatch(patch, otherFrame.layout);
  const started = process.hrtime.bigint();
  for (let i = 0; i < iterations; i++) {
    const scene = buildScene(widget, theme);
    const layout = layoutScene(scene, viewport, measureText);
    const display = paintScene(scene, layout, theme);
    const bytes = encodeDisplayList(display);
    if (bytes.length === 0) throw new Error('roseui bench: encoded an empty frame');
    frameHash(bytes);
  }
  const msPerFrame = Number(process.hrtime.bigint() - started) / 1e6 / iterations;
  return {
    iterations,
    framesPerSecond: Math.round(1000 / msPerFrame),
    msPerFrame: Number(msPerFrame.toFixed(4)),
    nodes: frame.scene.count, ops: frame.display.count, bytes: frame.bytes.length,
    fullRepaintNodes: repaint.fullRepaintNodes,
    repaintNodes: repaint.repaintNodes,
    savedPercent: Number((100 * (1 - repaint.repaintNodes / Math.max(1, repaint.fullRepaintNodes))).toFixed(2)),
  };
}
