/**
 * roseui IIFE source - the engine as an IIFE for embedders without ES module
 * support (JavaScriptCore in Swift shells, mini-program runtimes).
 *
 * The polyfill and shims live here; the engine body is the ONE true entry
 * (browserEntry.ts) read and import-rewritten, so there is no second copy to
 * drift. The minifier must stay OFF for this bundle: it re-evaluates
 * `typeof globalThis.TextEncoder` and drops the polyfill JavaScriptCore needs.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const IIFE_POLYFILL = `
if (typeof globalThis.TextEncoder !== 'function') {
  globalThis.TextEncoder = function () {};
  globalThis.TextEncoder.prototype.encode = function (s) {
    const bytes = [];
    for (let i = 0; i < s.length; i++) {
      const c = s.codePointAt(i);
      if (c > 0xffff) i++;
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return new Uint8Array(bytes);
  };
}
if (typeof globalThis.TextDecoder !== 'function') {
  globalThis.TextDecoder = function () {};
  globalThis.TextDecoder.prototype.decode = function (bytes) {
    let out = '';
    for (let i = 0; i < bytes.length;) {
      const b = bytes[i];
      let c;
      if (b < 0x80) { c = b; i += 1; }
      else if (b < 0xe0) { c = ((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f); i += 2; }
      else if (b < 0xf0) { c = ((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f); i += 3; }
      else { c = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f); i += 4; }
      if (c > 0xffff) { c -= 0x10000; out += String.fromCharCode(0xd800 + (c >> 10), 0xdc00 + (c & 0x3ff)); }
      else out += String.fromCharCode(c);
    }
    return out;
  };
}
`;

/** Locate browserEntry.ts + browser.ts for both layouts (tsx tree, package). */
function entryPaths(): { entry: string; engine: string } {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates: Array<{ entry: string; engine: string }> = [
    { entry: path.resolve(here, 'browserEntry.ts'), engine: path.resolve(here, 'browser.ts') },
    { entry: path.resolve(here, '../src/roseui/browserEntry.ts'), engine: path.resolve(here, '../src/roseui/browser.ts') },
  ];
  for (const c of candidates) {
    if (fs.existsSync(c.entry) && fs.existsSync(c.engine)) return c;
  }
  throw new Error(`roseui: engine sources not found (tried ${candidates.map((c) => c.entry).join(', ')})`);
}

export function browserIifeSource(): string {
  // esbuild format:iife rewrites the module's export statements itself; the only addition
  // is the deferred auto-run and the init/relayout shims.
  const { entry, engine } = entryPaths();
  // esbuild resolves POSIX-style import paths; a Windows absolute path with
  // backslashes fails to resolve even though the file exists.
  const engineImport = engine.split(path.sep).join('/');
  const body = fs.readFileSync(entry, 'utf8').replaceAll("'./browser.js'", JSON.stringify(engineImport));
  return `${IIFE_POLYFILL}
;(function () {
  globalThis.ROSE_AUTORUN = false;
})();
${body}
globalThis.roseInit = function () { return init(); };
globalThis.roseuiInit = function (treesJson, themeJson) {
  globalThis.ROSE_TREES = JSON.parse(treesJson);
  globalThis.ROSE_THEME = JSON.parse(themeJson);
  return globalThis.roseInit();
};
globalThis.roseuiRelayout = function (w, h) { return globalThis.roseui.relayout(w, h); };
globalThis.roseuiSetPressed = function (action) { return globalThis.roseui.setPressed(action); };
globalThis.roseuiSetHover = function (action) { return globalThis.roseui.setHover(action); };
globalThis.roseuiSetPointer = function (x, y) { return globalThis.roseui.setPointer(x, y); };
globalThis.roseuiHoveredAction = function () { return globalThis.roseui.hoveredAction(); };
globalThis.roseuiSetFocus = function (action) { return globalThis.roseui.setFocus(action); };
globalThis.roseuiFocusNext = function (backwards, wrap) { return globalThis.roseui.focusNext(backwards, wrap); };
globalThis.roseuiFocusedAction = function () { return globalThis.roseui.focusedAction; };
globalThis.roseuiNodeIndex = function (action) { return globalThis.roseui.nodeIndex(action); };
globalThis.roseuiToggle = function (action) { return globalThis.roseui.toggle(action); };
globalThis.roseuiSelect = function (action, index) { return globalThis.roseui.select(action, index); };
globalThis.roseuiSetValue = function (action, ratio) { return globalThis.roseui.setValue(action, ratio); };
globalThis.roseuiSetText = function (action, text) { return globalThis.roseui.setText(action, text); };
globalThis.roseuiNodeText = function (action) { return globalThis.roseui.nodeText(action); };
globalThis.roseuiSetScroll = function (offset) { return globalThis.roseui.setScroll(offset); };
globalThis.roseuiNodeRect = function (action) { return globalThis.roseui.nodeRect(action); };
globalThis.roseuiHitTest = function (x, y) { return globalThis.roseui.hitTest(x, y); };
globalThis.roseuiFrameWidth = function () { return globalThis.roseui.frameWidth; };
globalThis.roseuiFrameHeight = function () { return globalThis.roseui.frameHeight; };
globalThis.roseuiContentHeight = function () { return globalThis.roseui.contentHeight; };
globalThis.roseuiNodeCount = function () { return globalThis.roseui.nodeCount; };
globalThis.roseuiSetMeasure = function (fn) { globalThis.ROSE_MEASURE = fn; };
globalThis.roseuiCurrentScrollY = function () { return globalThis.roseui.currentScrollY; };
// NativeSlot embedder: fn(slots) places native views over the frame; null clears.
globalThis.roseuiSetNativeHost = function (fn) {
  return globalThis.roseui.setNativeHost(fn ? { place: fn } : null);
};
globalThis.roseuiNativeSlots = function () { return globalThis.roseui.nativeSlots(); };
`;
}
