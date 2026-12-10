/**
 * roseui platform shell: a self-contained, package-free static web app.
 *
 * index.html + rosetack.css + rosetack.js + frame.bin.embed.js. No build step, no
 * npm dependencies. The browser decodes ROSE FRAME v1 with DataView/TextDecoder
 * and paints every opcode on a DPR-aware full-viewport canvas.
 */
import { Buffer } from 'node:buffer';
import type { RoseShell, RoseShellOptions } from '../contract.js';

export const CAPABILITIES: readonly string[] = [
  'browser', 'static-site', 'no-build', 'no-npm', 'full-viewport-canvas',
  'dpr-scaling', 'pointer', 'touch', 'keyboard', 'action-dispatch',
  'decoder-v1', 'sha256-verify',
];

function q(value: string): string {
  return JSON.stringify(value);
}

function html(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function rosetackJs(): string {
  return String.raw`// roseui ROSE FRAME v1: DataView LE decoder + canvas painter. No dependencies.
// The engine (roseui-engine.js) lays the scene out in the browser, so a resize
// RE-LAYS OUT at the new width instead of scaling a pre-baked frame.
import { ROSE_FRAME_B64, ROSE_ADAPTIVE_FRAMES } from './frame.bin.embed.js';
import * as roseuiModule from './roseui-engine.js';
// The module's default export is the LIVE engine instance (it autoruns once
// the injected trees exist); the namespace only carries factory functions, so
// binding it directly silently fell back to the static frames.
const roseui = roseuiModule.default ?? globalThis.roseui ?? roseuiModule;

const MAGIC = 0x524f5345;
const HEADER = 32;
const OP_BYTES = 40;
const NO_STRING = 0xffffffff;
const OP = {
  Rect: 1, RoundedRect: 2, Text: 3, Circle: 4, Line: 5, Image: 6,
  Shadow: 7, Gradient: 8, Clip: 9, Restore: 10, Border: 11, Native: 12,
};

const canvas = document.getElementById('rose');
const ctx = canvas.getContext('2d');
const status = document.getElementById('rose-status');
const images = new Map();
let frame = null;
// Decoded once: { minWidth, width, b64 }. The engine replaces this path when
// it can lay the scene out itself.
const adaptive = (ROSE_ADAPTIVE_FRAMES || []).map(function (item) {
  return { minWidth: item.minWidth, width: item.width,
    decoded: decodeFrame(fromBase64(item.b64)) };
});
let activeWidth = -1;
let dpr = 1;
let cssW = 1;
let cssH = 1;
let scaleX = 1;
let scaleY = 1;

function fromBase64(s) {
  const raw = atob(s);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function decodeFrame(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < HEADER) {
    throw new Error('ROSE: header shorter than 32 bytes');
  }
  if (view.getUint32(0, true) !== MAGIC) {
    throw new Error('ROSE: bad magic');
  }
  if (view.getUint16(4, true) !== 1) {
    throw new Error('ROSE: unsupported wire version');
  }
  const flags = view.getUint16(6, true);
  if ((flags & ~3) !== 0) {
    throw new Error('ROSE: undefined header flags');
  }
  const width = view.getFloat32(8, true);
  const height = view.getFloat32(12, true);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new Error('ROSE: invalid viewport');
  }
  const opCount = view.getUint32(16, true);
  const stringCount = view.getUint32(20, true);
  if (view.getUint32(24, true) !== 0 || view.getUint32(28, true) !== 0) {
    throw new Error('ROSE: reserved header words must be zero');
  }
  const opsEnd = HEADER + opCount * OP_BYTES;
  if (!Number.isSafeInteger(opsEnd) || opsEnd > bytes.byteLength) {
    throw new Error('ROSE: truncated op table');
  }
  const ops = [];
  for (let i = 0; i < opCount; i++) {
    const base = HEADER + i * OP_BYTES;
    const op = view.getUint8(base);
    // Fixed 40-byte records: an opcode this decoder does not know yet is kept
    // and ignored by the painter, never a reason to drop the whole frame.
    if (op < 1) {
      throw new Error('ROSE: unknown op ' + op);
    }
    const opFlags = view.getUint8(base + 1);
    if (view.getUint16(base + 2, true) !== 0) {
      throw new Error('ROSE: op reserved word must be zero');
    }
    const text = view.getUint32(base + 36, true);
    if (text !== NO_STRING && text >= stringCount) {
      throw new Error('ROSE: string index out of range');
    }
    ops.push({
      op: op,
      flags: opFlags,
      node: view.getUint32(base + 4, true),
      x: view.getFloat32(base + 8, true),
      y: view.getFloat32(base + 12, true),
      w: view.getFloat32(base + 16, true),
      h: view.getFloat32(base + 20, true),
      color: view.getUint32(base + 24, true),
      p0: view.getFloat32(base + 28, true),
      p1: view.getFloat32(base + 32, true),
      // Gradient: the end ARGB is bit-cast u32 -> f32, so read the raw bits.
      endColor: op === OP.Gradient ? view.getUint32(base + 32, true) : 0,
      text: text,
    });
  }
  const strings = [];
  const decoder = new TextDecoder('utf-8');
  let pos = opsEnd;
  for (let i = 0; i < stringCount; i++) {
    if (pos + 4 > bytes.byteLength) {
      throw new Error('ROSE: truncated string length');
    }
    const n = view.getUint32(pos, true);
    pos += 4;
    if (n > bytes.byteLength - pos) {
      throw new Error('ROSE: truncated string bytes');
    }
    strings.push(decoder.decode(bytes.subarray(pos, pos + n)));
    pos += n;
  }
  return { width: width, height: height, flags: flags, ops: ops, strings: strings, bytes: bytes };
}

async function sha256Hex(bytes) {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    return '';
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map(function (b) {
    return b.toString(16).padStart(2, '0');
  }).join('');
}

function str(index) {
  if (index === NO_STRING || index < 0 || index >= frame.strings.length) {
    return '';
  }
  return frame.strings[index];
}

function color(c) {
  const a = (c >>> 24) & 255;
  const r = (c >>> 16) & 255;
  const g = (c >>> 8) & 255;
  const b = c & 255;
  return 'rgba(' + r + ',' + g + ',' + b + ',' + (a / 255).toFixed(4) + ')';
}

function roundPath(x, y, w, h, radius) {
  const rr = Math.max(0, Math.min(radius, Math.min(w, h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

function paint() {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.fillStyle = (frame.flags & 2) !== 0 ? '#111318' : '#ffffff';
  ctx.fillRect(0, 0, cssW, cssH);
  ctx.save();
  let depth = 0;
  for (let i = 0; i < frame.ops.length; i++) {
    const op = frame.ops[i];
    const x = op.x * scaleX;
    const y = op.y * scaleY;
    const w = op.w * scaleX;
    const h = op.h * scaleY;
    switch (op.op) {
      case OP.Rect:
        ctx.fillStyle = color(op.color);
        ctx.fillRect(x, y, w, h);
        break;
      case OP.RoundedRect:
        roundPath(x, y, w, h, op.p0 * scaleX);
        ctx.fillStyle = color(op.color);
        ctx.fill();
        break;
      case OP.Text: {
        const size = Math.max(1, op.p0 * scaleY);
        ctx.font = Math.round(op.p1) + ' ' + size.toFixed(2) + 'px sans-serif';
        ctx.textBaseline = 'alphabetic';
        ctx.textAlign = 'left';
        ctx.fillStyle = color(op.color);
        ctx.fillText(str(op.text), x, y + (h + size * 0.72) / 2);
        break;
      }
      case OP.Circle:
        ctx.beginPath();
        ctx.arc(x + w / 2, y + h / 2, Math.max(0, Math.min(w, h) / 2), 0, Math.PI * 2);
        ctx.fillStyle = color(op.color);
        ctx.fill();
        break;
      case OP.Line:
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(op.w * scaleX, op.h * scaleY);
        ctx.lineWidth = Math.max(1, op.p0 * scaleX);
        ctx.strokeStyle = color(op.color);
        ctx.stroke();
        break;
      case OP.Image: {
        const src = str(op.text);
        const img = images.get(src);
        if (img) {
          ctx.save();
          roundPath(x, y, w, h, 0);
          ctx.clip();
          ctx.drawImage(img, x, y, w, h);
          ctx.restore();
        } else {
          ctx.fillStyle = 'rgba(0,0,0,0.06)';
          ctx.fillRect(x, y, w, h);
          ctx.strokeStyle = color(op.color);
          ctx.lineWidth = 1;
          ctx.strokeRect(x, y, w, h);
          ctx.fillStyle = color(op.color);
          ctx.font = '12px sans-serif';
          ctx.fillText(src.slice(0, 28), x + 4, y + 16);
        }
        break;
      }
      case OP.Shadow:
        ctx.shadowBlur = Math.max(0, op.p0 * scaleX);
        ctx.shadowOffsetY = op.p1 * scaleY;
        ctx.shadowColor = color(op.color);
        break;
      case OP.Gradient: {
        const rad = op.p0 * Math.PI / 180;
        const grad = ctx.createLinearGradient(x, y, x + Math.cos(rad) * w, y + Math.sin(rad) * h);
        grad.addColorStop(0, color(op.color));
        grad.addColorStop(1, color(op.endColor));
        ctx.fillStyle = grad;
        ctx.fillRect(x, y, w, h);
        break;
      }
      case OP.Clip:
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, w, h);
        ctx.clip();
        depth += 1;
        break;
      case OP.Restore:
        if (depth > 0) {
          ctx.restore();
          depth -= 1;
        }
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        break;
      case OP.Border:
        ctx.strokeStyle = color(op.color);
        ctx.lineWidth = Math.max(1, op.p1 * scaleX);
        if (op.p0 > 0) {
          roundPath(x, y, w, h, op.p0 * scaleX);
          ctx.stroke();
        } else {
          ctx.strokeRect(x, y, w, h);
        }
        break;
      case OP.Native: {
        // The engine already handed this slot to a registered native host
        // (DOM overlay, WebView, ...); drawing the placeholder underneath
        // would show through it. With no host the pure-canvas path keeps
        // working by framing the reserved rect and naming the slot.
        if (roseui && roseui.nativeHosted) {
          break;
        }
        const payload = str(op.text);
        const cut = payload.indexOf('\u0000');
        const label = cut < 0 ? payload : payload.slice(0, cut);
        ctx.save();
        ctx.strokeStyle = 'rgba(128,128,128,0.85)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(128,128,128,0.9)';
        ctx.font = '11px sans-serif';
        ctx.textBaseline = 'top';
        ctx.fillText('native ' + label, x + 4, y + 4);
        ctx.restore();
        break;
      }
      default:
        break;
    }
  }
  while (depth > 0) {
    ctx.restore();
    depth -= 1;
  }
  ctx.restore();
}

/** Whether the engine still has a live animation. The facade exposes this as a
 *  method (shells bridge by name), so accept both shapes. */
function engineAnimating() {
  if (!roseui) return false;
  return typeof roseui.animating === 'function' ? roseui.animating() : roseui.animating === true;
}

/** One animated frame at the engine clock, painted without re-laying out at a
 *  guessed width. The loop stops as soon as no animation is live, so an idle
 *  page returns to the cached frame path (one comparison per call). */
function animateFrame(now) {
  if (!(roseui && typeof roseui.frameAt === 'function')) return;
  const bytes = roseui.frameAt(now);
  if (bytes && bytes.length) {
    frame = decodeFrame(bytes);
    paint();
    placeFocusedField();
  }
  if (engineAnimating()) requestAnimationFrame(animateFrame);
}

function resize(width, height) {
  dpr = Math.max(1, window.devicePixelRatio || 1);
  cssW = Math.max(1, typeof width === 'number' && width > 0 ? width : window.innerWidth);
  cssH = Math.max(1, typeof height === 'number' && height > 0 ? height : window.innerHeight);
  // Preferred path: the browser engine lays the scene out at THIS width, so
  // the layout reflows instead of being scaled. That is Flutter's behaviour.
  if (roseui && typeof roseui.relayout === 'function') {
    const bytes = roseui.relayout(cssW, cssH);
    if (bytes && bytes.length) {
      frame = decodeFrame(bytes);
      activeWidth = frame.width;
      applyCanvasSize();
      // The live frame is authored at this exact width, but the canvas may
      // still clip/extend its height, so hit-testing must use the same
      // transform paint used. Stale scales sent taps to the wrong node.
      scaleX = cssW / frame.width;
      scaleY = scaleX;
      paint();
      placeFocusedField();
      if (engineAnimating()) requestAnimationFrame(animateFrame);
      return;
    }
  }
  // Fallback: pick the compiled frame whose minWidth fits, and scale it.
  if (adaptive.length > 0) {
    let chosen = adaptive[0];
    for (let i = 0; i < adaptive.length; i++) {
      if (adaptive[i].minWidth <= cssW) { chosen = adaptive[i]; }
    }
    if (chosen.width !== activeWidth) {
      frame = chosen.decoded;
      activeWidth = chosen.width;
    }
  }
  applyCanvasSize();
  scaleX = cssW / frame.width;
  scaleY = scaleX;
  paint();
  placeFocusedField();
}

/** Repaint the viewport the engine last laid out. Interaction handlers use
 *  this instead of resize(): window.innerWidth can differ from the frame's own
 *  viewport (an embedded host, or a window resize the engine has not seen yet),
 *  and relayouting at that width can swap the breakpoint tree - which drops
 *  the very focus or hover the interaction just moved. A real window resize
 *  still goes through resize() from the resize listener. */
function repaint() {
  if (roseui && typeof roseui.relayout === 'function'
      && typeof roseui.frameWidth === 'number' && roseui.frameWidth > 0
      && typeof roseui.frameHeight === 'number' && roseui.frameHeight > 0) {
    resize(roseui.frameWidth, roseui.frameHeight);
    return;
  }
  resize();
}

function applyCanvasSize() {
  // Viewport mode (engine + scroll): the canvas IS the window - the frame
  // carries only the visible window, the engine repaints on scroll.
  // Scaled fallback: keep the frame's logical aspect, never squash it.
  if (roseui && typeof roseui.setScroll === 'function') {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    return;
  }
  const logicalH = Math.max(cssH, Math.round(cssW * frame.height / frame.width));
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(logicalH * dpr);
  canvas.style.width = cssW + 'px';
  canvas.style.height = logicalH + 'px';
}

function hitTest(px, py) {
  const x = px / scaleX;
  const y = py / scaleY;
  // The live engine knows authored action ids; the wire only carries painted
  // text, so the local op scan below is a fallback for prebuilt frames.
  if (roseui && typeof roseui.hitTest === 'function') {
    const hit = roseui.hitTest(x, y);
    if (hit) return { node: hit.node, action: hit.action, text: '', kind: hit.kind, tabsAction: hit.tabsAction, tabsCount: hit.tabsCount, tabsIndex: hit.tabsIndex };
    return null;
  }
  for (let i = frame.ops.length - 1; i >= 0; i--) {
    const op = frame.ops[i];
    if (op.op === OP.Shadow || op.op === OP.Clip || op.op === OP.Restore) {
      continue;
    }
    let inside;
    if (op.op === OP.Line) {
      const pad = Math.max(1, op.p0);
      inside = x >= Math.min(op.x, op.w) - pad && x <= Math.max(op.x, op.w) + pad &&
        y >= Math.min(op.y, op.h) - pad && y <= Math.max(op.y, op.h) + pad;
    } else {
      inside = x >= op.x && x <= op.x + op.w && y >= op.y && y <= op.y + op.h;
    }
    if (inside) {
      const text = str(op.text);
      const isContent = op.op === OP.Text || op.op === OP.Image;
      // shortcut: the wire has no per-node action table; when to upgrade: paint one
      return {
        node: op.node,
        action: !isContent && text ? text : 'node:' + op.node,
        text: isContent ? text : '',
      };
    }
  }
  return null;
}

function dispatch(hit) {
  if (!hit) {
    return;
  }
  canvas.dispatchEvent(new CustomEvent('roseaction', { detail: hit, bubbles: true }));
  if (typeof window.onRoseAction === 'function') {
    window.onRoseAction(hit.node, hit.action);
  }
  status.textContent = 'action ' + hit.action + ' (node ' + hit.node + ')';
  console.info('roseui action ' + hit.action + ' node=' + hit.node);
}

function keyToAction(event) {
  if (event.key >= '1' && event.key <= '9') {
    return { node: Number(event.key), action: 'node:' + event.key };
  }
  if (event.key === 'r' || event.key === 'R') {
    return { node: 0, action: 'action:refresh' };
  }
  return null;
}

async function preloadImages() {
  const sources = new Set();
  for (const op of frame.ops) {
    if (op.op === OP.Image) {
      const src = str(op.text);
      if (src) {
        sources.add(src);
      }
    }
  }
  await Promise.all(Array.from(sources).map(function (src) {
    return new Promise(function (resolve) {
      const img = new Image();
      img.onload = function () { images.set(src, img); resolve(); };
      img.onerror = function () { images.set(src, null); resolve(); };
      img.src = src;
    });
  }));
}

// Full-viewport pointer / touch / keyboard handlers (see index.html).
// The slider currently being dragged (action id), if any.
let draggingSlider = null;
// Current document scroll offset (viewport mode); the engine clamps it.
let scrollY0 = 0;
// The live facade exposes currentScrollY as a getter; older facades exposed it
// as a method. Read both shapes instead of silently falling back to zero.
function currentScroll() {
  const value = roseui && roseui.currentScrollY;
  return typeof value === 'function' ? value()
    : typeof value === 'number' ? value
    : scrollY0;
}
// The focused text field (action id), driven by a hidden <input> so mobile
// keyboards and IMEs work. Typing feeds the engine on every keystroke.
let focusedField = null;
const hiddenInput = document.createElement('input');
hiddenInput.setAttribute('aria-label', 'roseui text field');
hiddenInput.style.position = 'fixed';
hiddenInput.style.opacity = '0';
hiddenInput.style.pointerEvents = 'none';
hiddenInput.style.left = '0';
hiddenInput.style.top = '0';
document.body.appendChild(hiddenInput);
hiddenInput.addEventListener('input', function () {
  if (focusedField && roseui && typeof roseui.setText === 'function') {
    roseui.setText(focusedField, hiddenInput.value);
    resize();
  }
});
function focusField(action, initialText) {
  focusedField = action;
  hiddenInput.value = initialText;
  hiddenInput.focus();
  if (roseui && typeof roseui.setFocus === 'function') roseui.setFocus(action);
}
function placeFocusedField() {
  if (!focusedField || !roseui || typeof roseui.nodeRect !== 'function') return;
  const rect = roseui.nodeRect(focusedField);
  if (!rect) return;
  hiddenInput.style.left = Math.round(rect.x * scaleX) + 'px';
  hiddenInput.style.top = Math.round(rect.y * scaleY) + 'px';
  hiddenInput.style.width = Math.round(rect.w * scaleX) + 'px';
  hiddenInput.style.height = Math.round(rect.h * scaleY) + 'px';
}
function blurField() {
  focusedField = null;
  hiddenInput.blur();
  if (roseui && typeof roseui.setFocus === 'function') roseui.setFocus(null);
  if (roseui && typeof roseui.setPressed === 'function') roseui.setPressed(null);
  resize();
}
canvas.addEventListener('pointerdown', function (event) {
  const hit = hitTest(event.offsetX, event.offsetY);
  // A tap on empty space (or a disabled node) must end text editing too.
  if (focusedField && (!hit || hit.action !== focusedField)) blurField();
  dispatch(hit);
  // Live interaction: Switches flip, Tabs select, Sliders jump to the tap -
  // one style write + relayout each, Flutter's setState in miniature.
  if (roseui && hit) {
    if (typeof roseui.nodeRect === 'function') {
      const rect = roseui.nodeRect(hit.action);
      // A Slider is the only control whose knob fills the full node width at
      // its vertical centre; dragging starts when the tap is inside its band.
      if (rect && event.offsetY / scaleY >= rect.y && event.offsetY / scaleY <= rect.y + rect.h
          // W.Slider = 19; the action id is authored text, not a type tag.
          && hit.kind === 19) {
        draggingSlider = hit.action;
        const ratio = Math.max(0, Math.min(1, (event.offsetX / scaleX - rect.x) / Math.max(1, rect.w)));
        roseui.setValue(draggingSlider, ratio);
        resize();
        return;
      }
    }
    if (typeof roseui.toggle === 'function') roseui.toggle(hit.action);
    if (typeof roseui.select === 'function') {
      // A Tabs child (the band button) is not the Tabs: select() needs the
      // PARENT action id, which the engine reports as tabsAction.
      const tabsAction = hit.tabsAction;
      const tabsIndex = hit.tabsIndex;
      if (tabsAction && tabsIndex != null && tabsIndex >= 0) {
        // The engine reports the real child ordinal (widths/padding can differ).
        roseui.select(tabsAction, tabsIndex);
      } else if (tabsAction) {
        // Older engine: estimate from the parent box.
        const rect = typeof roseui.nodeRect === 'function' ? roseui.nodeRect(tabsAction) : null;
        const count = hit.tabsCount ?? 3;
        const idx = rect && rect.w > 0
          ? Math.max(0, Math.min(count - 1, Math.floor((event.offsetX / scaleX - rect.x) / (rect.w / count))))
          : 0;
        roseui.select(tabsAction, idx);
      } else {
        // A precompiled-frame tab click selects the band containing the tap.
        const idx = tabUnderPointer(hit, event.offsetX);
        if (idx >= 0) roseui.select(hit.action, idx);
      }
    }
    // A text field takes focus (the hidden input drives typing); the rest
    // get the momentary pressed tint.
    // W.Input = 17: route by widget kind, not by a substring of the action.
    if (hit.kind === 17 && hit.action
        && typeof roseui.setText === 'function') {
      // Seed the hidden native input with what the engine already shows;
      // clearing it would make the first keystroke erase the field's value.
      const currentText = typeof roseui.nodeText === 'function'
        ? roseui.nodeText(hit.action) : '';
      focusField(hit.action, currentText);
      placeFocusedField();
      if (typeof roseui.setPressed === 'function') {
        roseui.setPressed(hit.action);
        resize();
      }
      return;
    }
    if (typeof roseui.setPressed === 'function') roseui.setPressed(hit.action);
    resize();
  }
});
/** Which tab band of the hit node contains the pointer. hitTest reports the
 *  Tabs node itself; the underline op under the same node id gives the band
 *  geometry (band width = one tab's width, active index = floor(rel/w)). */
function tabUnderPointer(hit, pointerX) {
  for (const op of frame.ops) {
    if (op.node !== hit.node) continue;
    if (op.op === OP.Rect && op.h > 0 && op.h <= 4) {
      const rel = pointerX / scaleX - op.x;
      return Math.max(0, Math.floor(rel / op.w));
    }
  }
  return -1;
}
window.addEventListener('pointerup', function () {
  draggingSlider = null;
  if (roseui && typeof roseui.setPressed === 'function') {
    roseui.setPressed(null);
    resize();
  }
});
// The pointer position, as the shell last told the engine. The ENGINE owns the
// resolution: it re-hit-tests the point after every layout, so a wheel tick
// that slides a new row under a resting cursor moves the tint with it. A shell
// that resolved the action itself would pin the hover to the row that left.
function reportPointer(px, py) {
  if (!(roseui && typeof roseui.setPointer === 'function')) return;
  const before = typeof roseui.hoveredAction === 'function' ? roseui.hoveredAction() : null;
  roseui.setPointer(px, py);
  const after = typeof roseui.hoveredAction === 'function' ? roseui.hoveredAction() : null;
  canvas.title = after === null ? '' : after;
  // A move that stays on one control is not a state change: repainting every
  // pixel is what makes a hover feel like a press.
  if (after !== before) resize();
}
canvas.addEventListener('pointermove', function (event) {
  reportPointer(event.offsetX, event.offsetY);
  if (draggingSlider && roseui && typeof roseui.nodeRect === 'function') {
    const rect = roseui.nodeRect(draggingSlider);
    if (rect) {
      const ratio = Math.max(0, Math.min(1, (event.offsetX / scaleX - rect.x) / Math.max(1, rect.w)));
      roseui.setValue(draggingSlider, ratio);
      resize();
    }
  }
});
// The pointer left the canvas: the hover is momentary and must not survive.
canvas.addEventListener('pointerleave', function () {
  reportPointer(null, null);
});
canvas.addEventListener('touchstart', function (event) {
  // Pointer Events already dispatch the press (and run the live interaction).
  // Dispatching here too would report every touch tap twice.
  event.preventDefault();
}, { passive: false });
window.addEventListener('keydown', function (event) {
  if (handleKeyboard(event)) {
    return;
  }
  const hit = keyToAction(event);
  if (hit) {
    dispatch(hit);
  }
  if (event.key === 'r' || event.key === 'R') {
    paint();
  }
});
/** The action id carrying the keyboard cursor. The shell may be bound to the
 *  engine instance (a getter) or to its facade (a function), so both shapes
 *  read the same here instead of one of them silently reporting "no cursor". */
function currentFocus() {
  if (!roseui) return null;
  const value = typeof roseui.focusedAction === 'function'
    ? roseui.focusedAction() : roseui.focusedAction;
  return typeof value === 'string' ? value : null;
}
/** Keyboard traversal: Tab/Shift+Tab move the cursor, Enter/Space activate
 *  whatever it landed on, Escape drops it. Without this a canvas app is a
 *  keyboard dead end - the pointed-at control works, nothing else does.
 *  Returns true when the key was consumed. */
function handleKeyboard(event) {
  if (!roseui) return false;
  const key = event.key;
  if (key === 'Tab' && typeof roseui.focusNext === 'function') {
    // The browser's own Tab would move focus to the next DOM element, which
    // is never a canvas control, and the page would scroll out from under
    // the painted frame.
    event.preventDefault();
    const before = currentFocus();
    const moved = roseui.focusNext(event.shiftKey === true, false);
    // At the end of the order the cursor stays put, so a no-op must not
    // repaint (or it would look like a dropped keystroke).
    if (moved !== null && moved !== before) {
      if (typeof roseui.nodeRect === 'function') {
        const rect = roseui.nodeRect(moved);
        if (rect) revealNode(rect);
      }
      repaint();
    }
    const action = currentFocus() ?? moved;
    if (action) status.textContent = 'focus ' + action;
    return true;
  }
  const focused = currentFocus();
  if (focused === null) return false;
  // A focused text field owns its printable keys through the hidden input;
  // Enter must not be swallowed by traversal logic there.
  const fieldAction = focusedField;
  if (fieldAction !== null && (key === 'Enter' || key === 'Escape')) {
    if (key === 'Escape') {
      blurField();
      return true;
    }
    return false;
  }
  if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
    const node = typeof roseui.nodeIndex === 'function' ? roseui.nodeIndex(focused) : -1;
    if (node < 0) return false;
    event.preventDefault();
    activateFocused(focused, node);
    return true;
  }
  if (key === 'Escape') {
    roseui.setFocus(null);
    repaint();
    status.textContent = 'focus cleared';
    return true;
  }
  return false;
}
/** Keyboard activation, mirroring the pointer path: the same engine calls in
 *  the same order, so a control responds identically to both. */
function activateFocused(action, node) {
  if (typeof roseui.toggle === 'function') roseui.toggle(action);
  if (typeof roseui.select === 'function') {
    const hit = typeof roseui.hitTest === 'function'
      ? roseui.hitTest(...centerOf(action)) : null;
    if (hit && hit.tabsAction && hit.tabsIndex != null) {
      roseui.select(hit.tabsAction, hit.tabsIndex);
    }
  }
  dispatch({ node: node, action: action, text: '' });
  if (typeof roseui.setPressed === 'function') {
    roseui.setPressed(action);
    // Momentary, like a pointer press: the flash is released on the next
    // task. A host without timers (an embedded JSC sandbox) gets the state
    // released immediately rather than a crash.
    const release = function () {
      if (roseui && typeof roseui.setPressed === 'function') {
        roseui.setPressed(null);
        repaint();
      }
    };
    if (typeof setTimeout === 'function') setTimeout(release, 90);
    else release();
  }
  repaint();
}
/** Centre of a node's box, in logical px, for hit-testing without a pointer. */
function centerOf(action) {
  const rect = typeof roseui.nodeRect === 'function' ? roseui.nodeRect(action) : null;
  if (!rect) return [0, 0];
  return [rect.x + rect.w / 2, rect.y + rect.h / 2];
}
/** Scroll the keyboard cursor into view. Tab through a long document must not
 *  leave the cursor focused somewhere off screen. */
function revealNode(rect) {
  if (typeof roseui.setScroll !== 'function') return;
  const current = currentScroll();
  const margin = 8;
  let next = current;
  if (rect.y < margin) next = current + rect.y - margin;
  else if (rect.y + rect.h > cssH - margin) next = current + rect.y + rect.h - cssH + margin;
  if (next !== current) roseui.setScroll(next);
}
// Viewport-mode scrolling: wheel deltas drive the engine's setScroll, which
// repaints only the visible window. The scaled fallback keeps the browser's
// native document scrolling over the tall canvas.
window.addEventListener('wheel', function (event) {
  if (!(roseui && typeof roseui.setScroll === 'function')) return;
  event.preventDefault();
  // Base on the engine's ACTUAL clamped value: over-scroll at the document
  // end desyncs a local accumulator (users could not scroll back to top).
  scrollY0 = currentScroll();
  // Wheel deltas are pixels only when deltaMode=0; other browsers report
  // lines (1) or pages (2). Normalize or those devices barely scroll.
  const unit = event.deltaMode === 1 ? 16
    : event.deltaMode === 2 ? Math.max(1, cssH) : 1;
  scrollY0 += event.deltaY * unit;
  roseui.setScroll(scrollY0);
  // The engine re-resolves the remembered pointer on relayout, so the hover
  // follows the document; the frame only needs the repaint.
  repaint();
}, { passive: false });
let touchScrollStart = null;
canvas.addEventListener('touchstart', function (event) {
  if (!(roseui && typeof roseui.setScroll === 'function')) return;
  touchScrollStart = { y: event.touches[0].clientY, offset: currentScroll() };
}, { passive: true });
canvas.addEventListener('touchmove', function (event) {
  if (!touchScrollStart || !(roseui && typeof roseui.setScroll === 'function')) return;
  event.preventDefault();
  const dprY = event.touches[0].clientY - touchScrollStart.y;
  scrollY0 = touchScrollStart.offset - dprY;
  roseui.setScroll(scrollY0);
  repaint();
}, { passive: false });
window.addEventListener('resize', resize);
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', resize);
}
window.addEventListener('devicepixelratiochange', resize);

async function boot() {
  // The engine owns the scene; if it failed to load we fall back to the
  // pre-compiled adaptive frames.
  if (roseui && typeof roseui.init === 'function') {
    try {
      roseui.init();
    } catch (error) {
      console.error('roseui: browser engine unavailable', error);
    }
  }
  frame = decodeFrame(fromBase64(ROSE_FRAME_B64));
  const hash = await sha256Hex(frame.bytes);
  await preloadImages();
  resize();
  status.textContent = frame.width + 'x' + frame.height + ' ops=' + frame.ops.length +
    (hash ? ' sha256=' + hash.slice(0, 12) : '') +
    (adaptive.length ? ' breakpoints=' + adaptive.length : '') +
    (roseui && typeof roseui.relayout === 'function' ? ' live-relayout' : ' scaled');
  window.roseFrame = function () { return frame; };
  window.roseRepaint = paint;
  // Animate a scene property: queue it in the engine and start the frame
  // loop. Nothing is added to the frame protocol; each tick is a full frame.
  window.roseAnimate = function (spec) {
    if (!(roseui && typeof roseui.animate === 'function')) return null;
    const handle = roseui.animate(spec);
    requestAnimationFrame(animateFrame);
    return handle;
  };
  // Stop one animation (or all with no id): the engine restores the authored
  // values and the loop ends by itself on the next tick.
  window.roseAnimateStop = function (id) {
    if (roseui && typeof roseui.cancelAnimation === 'function') {
      roseui.cancelAnimation(id == null ? null : id);
      requestAnimationFrame(animateFrame);
    }
    return engineAnimating();
  };
}

boot().catch(function (error) {
  status.textContent = String(error);
  console.error(error);
});
`;
}

export function emitShell(opts: RoseShellOptions): RoseShell {
  const appName = q(opts.appName);
  const frame = Buffer.from(opts.frame).toString('base64');
  const width = String(opts.viewport.width);
  const height = String(opts.viewport.height);
  const density = String(opts.viewport.density);
  // One compiled frame per width bucket, all embedded - no network round trip
  // when the window crosses a breakpoint.
  const adaptive = (opts.frames ?? []).map((a) => ({
    minWidth: a.minWidth,
    width: a.width,
    b64: Buffer.from(a.frame).toString('base64'),
  }));
  const adaptiveJson = JSON.stringify(adaptive);
  // Live relayout: when the CLI hands over the tree, the theme and the bundled engine …
  const hasEngine = typeof opts.engineJs === 'string' && opts.engineJs.length > 0
    && opts.sceneTrees !== undefined && opts.theme !== undefined;
  const treesJson = hasEngine ? JSON.stringify(opts.sceneTrees) : '';
  const themeJson = hasEngine ? JSON.stringify(opts.theme) : '';
  const engineJs = hasEngine ? opts.engineJs : '';

  const files: Record<string, string> = {
    'index.html': String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${html(opts.appName)}</title>
<link rel="stylesheet" href="./rosetack.css">
</head>
<body>
<!-- rosetack.js attaches pointer/touch/keyboard handlers and DPR-aware resize. -->
<canvas id="rose" tabindex="0" role="img" aria-label="ROSE FRAME v1 renderer"
  data-pointer="mouse touch pen" data-keyboard="shortcuts" data-touch="hit-test"></canvas>
<div id="rose-status" aria-live="polite" data-viewport="${width}x${height}@${density}"></div>
${hasEngine ? `<script>window.ROSE_TREES=${treesJson};window.ROSE_THEME=${themeJson};</script>\n<script type="module" src="./roseui-engine.js"></script>` : ''}
<script type="module" src="./rosetack.js"></script>
</body>
</html>
`,
    'rosetack.css': String.raw`*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: #ffffff;
}
body { font: 14px/1.4 system-ui, -apple-system, sans-serif; }
canvas#rose {
  display: block;
  width: 100vw;
  height: 100vh;
  touch-action: none;
  outline: none;
  /* crisp: backing store is sized in JS at devicePixelRatio, never CSS-scaled */
  image-rendering: auto;
}
canvas#rose:focus-visible { outline: 2px solid #ff9800; outline-offset: -2px; }
#rose-status {
  position: fixed;
  left: 8px;
  bottom: 8px;
  padding: 2px 6px;
  font-size: 11px;
  color: #555;
  background: rgba(255, 255, 255, 0.75);
  border-radius: 3px;
  pointer-events: none;
}
`,
    'rosetack.js': rosetackJs(),
    'frame.bin.embed.js': String.raw`// roseui embedded ROSE FRAME v1 (base64 of the encoded display list).
// appName: ${appName}; logical viewport: ${width}x${height} @ density ${density}
export const ROSE_FRAME_B64 = '${frame}';
export const ROSE_ADAPTIVE_FRAMES = ${adaptiveJson};
`,
    ...(hasEngine ? { 'roseui-engine.js': engineJs } : {}),
    '.github/workflows/web.yml': String.raw`name: web-shell
on: [push, pull_request, workflow_dispatch]

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: pages
  cancel-in-progress: true

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Validate the package-free static site
        shell: bash
        run: |
          test -f index.html
          test -f rosetack.js
          test -f rosetack.css
          test -f frame.bin.embed.js
          grep -q 'ROSE_FRAME_B64' frame.bin.embed.js
      - uses: actions/configure-pages@v5
      - name: Upload the directory as a Pages artifact
        uses: actions/upload-pages-artifact@v3
        with:
          path: .
  deploy:
    needs: build
    runs-on: ubuntu-latest
    environment: github-pages
    steps:
      - id: deployment
        uses: actions/deploy-pages@v4
`,
  };

  return {
    files,
    entry: 'index.html',
    capabilities: CAPABILITIES,
  };
}
