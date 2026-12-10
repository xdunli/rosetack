/**
 * roseui platform shell: Alipay Mini Program (AXML / ACSS / JS / JSON).
 *
 * Uses the legacy my.createCanvasContext action-recording context (setters are
 * methods and ctx.draw() flushes), so its painter is a genuinely different
 * implementation from the type="2d" shells. Bounds come from
 * my.createSelectorQuery().boundingClientRect(); adaptive width from
 * my.getSystemInfoSync().windowWidth; AXML onTap hit-tests to op.node.
 */
import { Buffer } from 'node:buffer';
import type { RoseShell, RoseShellOptions } from '../contract.js';

export const CAPABILITIES: readonly string[] = [
  'alipay', 'alipay-miniprogram', 'axml', 'acss', 'legacy-canvas-context',
  'my-create-canvas-context', 'my-create-selector-query', 'my-get-system-info-sync',
  'onTap', 'adaptive-frames', 'canvas-2d', 'hit-test', 'decoder-v1',
];

interface EmbeddedFrame {
  minWidth: number;
  b64: string;
}

function q(value: string): string {
  return JSON.stringify(value);
}

/** With breakpoints, the narrowest authored frame is the fallback; `opts.frame`
 *  is used alone only when no breakpoints were generated. */
function framesLiteral(opts: RoseShellOptions): string {
  const breakpoints = opts.frames ?? [];
  const list: EmbeddedFrame[] = breakpoints.length > 0
    ? breakpoints.map((f) => ({ minWidth: f.minWidth, b64: Buffer.from(f.frame).toString('base64') }))
    : [{ minWidth: 0, b64: Buffer.from(opts.frame).toString('base64') }];
  list.sort((a, b) => a.minWidth - b.minWidth);
  return '[\n' + list
    .map((e) => `  { minWidth: ${String(e.minWidth)}, b64: '${e.b64}' }`)
    .join(',\n') + '\n]';
}

/** utils/rose-frame.js: manual LE reader + base64 + UTF-8, ES modules. */
function roseFrameJs(): string {
  return String.raw`// utils/rose-frame.js - ROSE FRAME v1 decoder (Alipay Mini Program).
// ES module. Manual little-endian byte reads: integer shifts, a
// Float32Array/Uint32Array bit-cast for binary32, base64 and UTF-8 by hand.
export const MAGIC = 0x524f5345;
export const HEADER_BYTES = 32;
export const OP_BYTES = 40;
export const NO_STRING = 0xffffffff;
export const OP = {
  Rect: 1, RoundedRect: 2, Text: 3, Circle: 4, Line: 5, Image: 6,
  Shadow: 7, Gradient: 8, Clip: 9, Restore: 10, Border: 11, Native: 12
};

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// Hand-written base64. indexOf() maps each sextet; the leftover low bits are
// masked off after each emitted byte so the accumulator never overflows.
export function base64ToBytes(input) {
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charAt(i);
    if (ch === '=') { break; }
    const value = ALPHABET.indexOf(ch);
    if (value < 0) { continue; }
    buffer = (buffer << 6) | value;
    bits += 6;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
      buffer = buffer & ((1 << bits) - 1);
    }
  }
  return bytes;
}

function readU16(b, o) {
  return (b[o] | (b[o + 1] << 8)) & 0xffff;
}
function readU32(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

// A per-decode 4-byte scratch whose u32/f32 views reinterpret the same bits.
function makeF32Reader() {
  const scratch = new ArrayBuffer(4);
  const asU32 = new Uint32Array(scratch);
  const asF32 = new Float32Array(scratch);
  return function (bits) {
    asU32[0] = bits;
    return asF32[0];
  };
}

// UTF-8 by hand, collecting code units then joining in bounded chunks so
// String.fromCharCode.apply never sees an oversized argument list.
function utf8Decode(b, start, end) {
  const codes = [];
  let i = start;
  while (i < end) {
    const c = b[i++];
    if (c < 0x80) {
      codes.push(c);
    } else if (c < 0xe0) {
      codes.push(((c & 0x1f) << 6) | (b[i++] & 0x3f));
    } else if (c < 0xf0) {
      codes.push(((c & 0x0f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f));
    } else {
      const cp = ((c & 0x07) << 18) | ((b[i++] & 0x3f) << 12) |
        ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f);
      const scalar = cp - 0x10000;
      codes.push(0xd800 + (scalar >> 10), 0xdc00 + (scalar & 0x3ff));
    }
  }
  let out = '';
  for (let k = 0; k < codes.length; k += 256) {
    out += String.fromCharCode.apply(null, codes.slice(k, k + 256));
  }
  return out;
}

export function decodeFrame(bytes) {
  const b = bytes;
  const f32 = makeF32Reader();
  const readF32 = function (o) { return f32(readU32(b, o)); };
  if (b.length < HEADER_BYTES) { throw new Error('ROSE: header shorter than 32 bytes'); }
  if (readU32(b, 0) !== MAGIC) { throw new Error('ROSE: bad magic'); }
  if (readU16(b, 4) !== 1) { throw new Error('ROSE: unsupported wire version'); }
  const flags = readU16(b, 6);
  if ((flags & ~3) !== 0) { throw new Error('ROSE: undefined header flags'); }
  const width = readF32(8);
  const height = readF32(12);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) { throw new Error('ROSE: invalid viewport'); }
  const opCount = readU32(b, 16);
  const stringCount = readU32(b, 20);
  if (readU32(b, 24) !== 0 || readU32(b, 28) !== 0) {
    throw new Error('ROSE: reserved header words must be zero');
  }
  const opsEnd = HEADER_BYTES + opCount * OP_BYTES;
  if (opsEnd > b.length) { throw new Error('ROSE: truncated op table'); }
  const ops = [];
  for (let i = 0; i < opCount; i++) {
    const base = HEADER_BYTES + i * OP_BYTES;
    const code = b[base];
    // Fixed 40-byte records: keep unknown (future) codes, the painter skips them.
    if (code < 1) { throw new Error('ROSE: unknown op ' + code); }
    if (readU16(b, base + 2) !== 0) { throw new Error('ROSE: op reserved word must be zero'); }
    const text = readU32(b, base + 36);
    if (text !== NO_STRING && text >= stringCount) {
      throw new Error('ROSE: string index out of range');
    }
    const rawP1 = readU32(b, base + 32);
    ops.push({
      op: code,
      flags: b[base + 1],
      node: readU32(b, base + 4),
      x: readF32(base + 8),
      y: readF32(base + 12),
      w: readF32(base + 16),
      h: readF32(base + 20),
      color: readU32(b, base + 24),
      p0: readF32(base + 28),
      p1: f32(rawP1),
      // Gradient: param1's 32 bits ARE the end ARGB, not a numeric float.
      endColor: code === OP.Gradient ? rawP1 : 0,
      text: text
    });
  }
  const strings = [];
  let pos = opsEnd;
  for (let s = 0; s < stringCount; s++) {
    if (pos + 4 > b.length) { throw new Error('ROSE: truncated string length'); }
    const n = readU32(b, pos);
    pos += 4;
    if (n > b.length - pos) { throw new Error('ROSE: truncated string bytes'); }
    strings.push(utf8Decode(b, pos, pos + n));
    pos += n;
  }
  return { width: width, height: height, flags: flags, ops: ops, strings: strings };
}

export function decodeFrameBase64(b64) {
  return decodeFrame(base64ToBytes(b64));
}

export function roseString(frame, index) {
  if (index === NO_STRING || index < 0 || index >= frame.strings.length) { return ''; }
  return frame.strings[index];
}

// Adaptive width: filter to eligible breakpoints then reduce to the largest.
// The minWidth 0 entry always qualifies, so a frame is available at every width.
export function pickFrame(frames, windowWidth) {
  const eligible = frames.filter(function (f) { return f.minWidth <= windowWidth; });
  if (eligible.length === 0) { return frames[0]; }
  return eligible.reduce(function (a, b) { return a.minWidth >= b.minWidth ? a : b; });
}
`;
}

/** utils/rose-paint.js: legacy my.createCanvasContext painter, ES modules. */
function rosePaintJs(): string {
  return String.raw`// utils/rose-paint.js - painter for every ROSE FRAME v1 opcode on the legacy
// my.createCanvasContext context: setters are methods, nothing appears until
// ctx.draw() flushes the recorded actions.
import { OP, roseString } from './rose-frame.js';

export function roseColor(c) {
  const a = (c >>> 24) & 255;
  const r = (c >>> 16) & 255;
  const g = (c >>> 8) & 255;
  const b = c & 255;
  return 'rgba(' + r + ',' + g + ',' + b + ',' + (a / 255).toFixed(4) + ')';
}

function roundPath(ctx, x, y, w, h, radius) {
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

function clearShadow(ctx) {
  ctx.setShadow({ offsetX: 0, offsetY: 0, blur: 0, color: 'rgba(0,0,0,0)' });
}

// env = { cssW, cssH, scaleX, scaleY, dpr, images, requestImage }
export function paintFrame(ctx, frame, env) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, env.cssW, env.cssH);
  ctx.setFillStyle((frame.flags & 2) !== 0 ? '#111318' : '#ffffff');
  ctx.fillRect(0, 0, env.cssW, env.cssH);
  ctx.save();
  let depth = 0;
  for (let i = 0; i < frame.ops.length; i++) {
    const op = frame.ops[i];
    const x = op.x * env.scaleX;
    const y = op.y * env.scaleY;
    const w = op.w * env.scaleX;
    const h = op.h * env.scaleY;
    switch (op.op) {
      case OP.Rect:
        ctx.setFillStyle(roseColor(op.color));
        ctx.fillRect(x, y, w, h);
        break;
      case OP.RoundedRect:
        roundPath(ctx, x, y, w, h, op.p0 * env.scaleX);
        ctx.setFillStyle(roseColor(op.color));
        ctx.fill();
        break;
      case OP.Text: {
        const size = Math.max(1, op.p0 * env.scaleY);
        // shortcut: legacy context has no font-weight setter; when to upgrade: type=2d.
        ctx.setFontSize(size);
        ctx.setTextAlign('left');
        ctx.setTextBaseline('alphabetic');
        ctx.setFillStyle(roseColor(op.color));
        ctx.fillText(roseString(frame, op.text), x, y + (h + size * 0.72) / 2);
        break;
      }
      case OP.Circle:
        ctx.beginPath();
        ctx.arc(x + w / 2, y + h / 2, Math.max(0, Math.min(w, h) / 2), 0, Math.PI * 2);
        ctx.setFillStyle(roseColor(op.color));
        ctx.fill();
        break;
      case OP.Line:
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(op.w * env.scaleX, op.h * env.scaleY);
        ctx.setLineWidth(Math.max(1, op.p0 * env.scaleX));
        ctx.setStrokeStyle(roseColor(op.color));
        ctx.stroke();
        break;
      case OP.Image: {
        const src = roseString(frame, op.text);
        const img = env.images[src];
        if (img) {
          ctx.save();
          roundPath(ctx, x, y, w, h, 0);
          ctx.clip();
          ctx.drawImage(img, x, y, w, h);
          ctx.restore();
        } else {
          ctx.setFillStyle('rgba(0,0,0,0.06)');
          ctx.fillRect(x, y, w, h);
          ctx.setStrokeStyle(roseColor(op.color));
          ctx.setLineWidth(1);
          ctx.strokeRect(x, y, w, h);
          ctx.setFillStyle(roseColor(op.color));
          ctx.setFontSize(12);
          ctx.fillText(src.slice(0, 28), x + 4, y + 16);
          if (src && env.requestImage) { env.requestImage(src); }
        }
        break;
      }
      case OP.Shadow:
        ctx.setShadow({
          offsetX: 0,
          offsetY: op.p1 * env.scaleY,
          blur: Math.max(0, op.p0 * env.scaleX),
          color: roseColor(op.color)
        });
        break;
      case OP.Gradient: {
        const rad = op.p0 * Math.PI / 180;
        const grad = ctx.createLinearGradient(x, y, x + Math.cos(rad) * w, y + Math.sin(rad) * h);
        grad.addColorStop(0, roseColor(op.color));
        grad.addColorStop(1, roseColor(op.endColor));
        ctx.setFillStyle(grad);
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
        if (depth > 0) { ctx.restore(); depth -= 1; }
        clearShadow(ctx);
        break;
      case OP.Border:
        ctx.setStrokeStyle(roseColor(op.color));
        ctx.setLineWidth(Math.max(1, op.p1 * env.scaleX));
        if (op.p0 > 0) {
          roundPath(ctx, x, y, w, h, op.p0 * env.scaleX);
          ctx.stroke();
        } else {
          ctx.strokeRect(x, y, w, h);
        }
        break;
      case OP.Native: {
        // EXTENSION POINT: a mini-program host embeds a native component at
        // this rect (cover-view, map, video, ...). Until one registers, frame
        // the slot so the reserved area stays visible.
        var nativeHost = env && env.nativeSlot;
        if (typeof nativeHost === 'function') { nativeHost(op, x, y, w, h); break; }
        ctx.setStrokeStyle('rgba(128,128,128,0.85)');
        ctx.setLineWidth(1);
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
        break;
      }
      default:
        break;
    }
  }
  while (depth > 0) { ctx.restore(); depth -= 1; }
  ctx.restore();
  ctx.draw();
}

export function hitTest(frame, px, py, scaleX, scaleY) {
  const x = px / scaleX;
  const y = py / scaleY;
  for (let i = frame.ops.length - 1; i >= 0; i--) {
    const op = frame.ops[i];
    if (op.op === OP.Shadow || op.op === OP.Clip || op.op === OP.Restore) { continue; }
    let inside;
    if (op.op === OP.Line) {
      const pad = Math.max(1, op.p0);
      inside = x >= Math.min(op.x, op.w) - pad && x <= Math.max(op.x, op.w) + pad &&
        y >= Math.min(op.y, op.h) - pad && y <= Math.max(op.y, op.h) + pad;
    } else {
      inside = x >= op.x && x <= op.x + op.w && y >= op.y && y <= op.y + op.h;
    }
    if (inside) {
      const text = roseString(frame, op.text);
      const isContent = op.op === OP.Text || op.op === OP.Image;
      return {
        node: op.node,
        action: !isContent && text ? text : 'node:' + op.node,
        text: isContent ? text : ''
      };
    }
  }
  return null;
}

/** Live hit: the engine knows authored action ids; the wire only carries
 *  painted text, so the op scan above is a fallback for prebuilt frames. */
export function roseLiveHit(frame, px, py, scaleX, scaleY) {
  if (typeof globalThis.roseuiHitTest === 'function') {
    const live = globalThis.roseuiHitTest(px / scaleX, py / scaleY);
    if (live) {
      return { node: live.node, action: live.action, text: '', kind: live.kind, tabsAction: live.tabsAction, tabsCount: live.tabsCount, tabsIndex: live.tabsIndex };
    }
    return null;
  }
  return hitTest(frame, px, py, scaleX, scaleY);
}
`;
}

function indexJs(
  frames: string,
  appId: string,
  appName: string,
  version: string,
  width: string,
  height: string,
  density: string,
  live: boolean,
): string {
  return String.raw`// pages/index/index.js - Alipay Mini Program ROSE shell.
// appId: ${appId}; appName: ${appName}; version: ${version}
// logical viewport: ${width}x${height} @ density ${density}
import { pickFrame, decodeFrame, decodeFrameBase64 } from '../../utils/rose-frame.js';
import { paintFrame, hitTest, roseLiveHit } from '../../utils/rose-paint.js';
${live ? "import { roseEngineStart, roseEngineRelayout } from '../../utils/rose-engine.js';" : "// (no engine bundle: scaled breakpoint frames only)"}

// Embedded at generation time with Buffer.from(frame).toString('base64').
// minWidth 0 is opts.frame; each opts.frames entry is a width breakpoint.
const ROSE_FRAMES = ${frames};

const APP_ID = ${appId};
const APP_NAME = ${appName};
const VERSION = ${version};

Page({
  data: { status: 'loading', width: 0, height: 0, ops: 0, appId: APP_ID },
  onLoad: function () {
    const self = this;
    const info = my.getSystemInfoSync();
    this.images = {};
    this.frame = null;
    this.activeEntry = null;
    // Live relayout: start the engine once. A nil start keeps the scaled
    // breakpoint fallback; the status bar reports which path is active.
    this.engine = null;
    if (typeof roseEngineStart === 'function') {
      try {
        this.engine = roseEngineStart();
      } catch (err) {
        this.engine = null;
      }
    }
    this.canvasRect = { left: 0, top: 0, width: info.windowWidth, height: info.windowHeight };
    this.env = {
      cssW: 1, cssH: 1, scaleX: 1, scaleY: 1, dpr: 1,
      images: this.images,
      requestImage: function (src) { self.loadImage(src); }
    };
    // Legacy context: my.createCanvasContext records actions until paintFrame's draw().
    this.ctx = my.createCanvasContext('rose');
    my.createSelectorQuery()
      .select('#rose')
      .boundingClientRect()
      .exec(function (res) {
        const r = res && res[0];
        if (r) {
          self.canvasRect = { left: r.left || 0, top: r.top || 0, width: r.width, height: r.height };
        }
        self.applyWidth(info.windowWidth);
      });
    if (typeof my.onWindowResize === 'function') {
      my.onWindowResize(function (size) {
        self.applyWidth(size.windowWidth || my.getSystemInfoSync().windowWidth);
      });
    }
  },
  onResize: function (size) {
    this.applyWidth((size && size.windowWidth) || my.getSystemInfoSync().windowWidth);
  },
  currentWidth: function () {
    return my.getSystemInfoSync().windowWidth;
  },
  onRefreshTap: function () {
    this.applyWidth(this.currentWidth());
  },
  applyWidth: function (windowWidth) {
    const width = windowWidth || this.currentWidth();
    // Preferred path: the engine lays the scene out at the EXACT width, so
    // the layout reflows between breakpoints (the web/mac behaviour). Only a
    // nil result falls back to the nearest embedded breakpoint frame.
    if (this.engine) {
      try {
        const bytes = roseEngineRelayout(width, Math.max(1, this.canvasRect.height || 800));
        if (bytes && bytes.length) {
          this.frame = decodeFrame(bytes);
          this.activeEntry = null;
          this.layout(width);
          this.repaint();
          this.setData({
            status: APP_NAME + ' v' + VERSION + ' @ ' + Math.round(width) + 'px (live)',
            width: Math.round(this.frame.width),
            height: Math.round(this.frame.height),
            ops: this.frame.ops.length
          });
          return;
        }
      } catch (err) {
        // fall through to the scaled-frame path
      }
    }
    const entry = pickFrame(ROSE_FRAMES, width);
    if (!entry) {
      this.setData({ status: 'ROSE: no frame for width ' + width });
      return;
    }
    if (entry !== this.activeEntry) {
      this.activeEntry = entry;
      try {
        this.frame = decodeFrameBase64(entry.b64);
      } catch (err) {
        this.frame = null;
        this.setData({ status: String(err) });
        return;
      }
    }
    if (!this.frame) { return; }
    this.layout(width);
    this.repaint();
    this.setData({
      status: APP_NAME + ' v' + VERSION + ' @ ' + Math.round(width) + 'px',
      width: Math.round(this.frame.width),
      height: Math.round(this.frame.height),
      ops: this.frame.ops.length
    });
  },
  layout: function (windowWidth) {
    const f = this.frame;
    const cssW = Math.max(1, windowWidth);
    const cssH = Math.max(1, this.canvasRect.height || Math.round(cssW * f.height / f.width));
    // The legacy context renders in CSS pixels; it owns its own device scale.
    this.env.cssW = cssW;
    this.env.cssH = cssH;
    this.env.scaleX = cssW / f.width;
    this.env.scaleY = cssH / f.height;
    this.env.dpr = 1;
  },
  repaint: function () {
    if (!this.ctx || !this.frame) { return; }
    paintFrame(this.ctx, this.frame, this.env);
  },
  loadImage: function (src) {
    // The legacy drawImage accepts a resource path string, so no image object.
    if (Object.prototype.hasOwnProperty.call(this.images, src)) { return; }
    this.images[src] = src;
    this.repaint();
  },
  // AXML onTap: resolve the tap to the originating op.node action id.
  // Live slider dragging: touchstart arms the drag when the tap lands on a
  // slider, touchmove feeds continuous setValue, touchend clears. The same
  // semantics the web and native shells use.
  dragSlider: null,
  onRoseTouchStart: function (e) {
    if (!this.frame || !this.engine) { return; }
    const touch = (e.touches && e.touches[0]) || {};
    const px = (touch.clientX || 0) - this.canvasRect.left;
    const py = (touch.clientY || 0) - this.canvasRect.top;
    const hit = roseLiveHit(this.frame, px, py, this.env.scaleX, this.env.scaleY);
    if (hit && hit.kind === 19 && typeof globalThis.roseuiNodeRect === 'function') {
      const rect = globalThis.roseuiNodeRect(hit.action);
      if (rect && rect.w > 0) {
        this.dragSlider = { action: hit.action, rect: rect };
        this.dragSetValue(px);
      }
    }
  },
  dragSetValue: function (px) {
    if (!this.dragSlider || typeof globalThis.roseuiSetValue !== 'function') { return; }
    const rect = this.dragSlider.rect;
    const ratio = Math.max(0, Math.min(1, (px / this.env.scaleX - rect.x) / Math.max(1, rect.w)));
    globalThis.roseuiSetValue(this.dragSlider.action, ratio);
    if (typeof globalThis.roseuiRelayout === 'function') {
      const bytes = globalThis.roseuiRelayout(this.currentWidth(), Math.max(1, this.canvasRect.height || 800));
      if (bytes && bytes.length) {
        try {
          this.frame = decodeFrame(bytes);
          this.repaint();
        } catch (err) {
          // keep the last good frame
        }
      }
    }
  },
  onRoseTouchMove: function (e) {
    if (!this.dragSlider) { return; }
    const touch = (e.touches && e.touches[0]) || {};
    const px = (touch.clientX || 0) - this.canvasRect.left;
    this.dragSetValue(px);
  },
  onRoseTouchEnd: function () {
    this.dragSlider = null;
  },
  onRoseTap: function (e) {
    if (!this.frame) { return; }
    const t = (e.touches && e.touches[0]) ||
      (e.changedTouches && e.changedTouches[0]) || e.detail || {};
    const px = (t.x != null ? t.x : (t.clientX || 0)) - this.canvasRect.left;
    const py = (t.y != null ? t.y : (t.clientY || 0)) - this.canvasRect.top;
    const hit = roseLiveHit(this.frame, px, py, this.env.scaleX, this.env.scaleY);
    if (!hit) { return; }
    // Live interaction: switches flip, tabs select - the same engine state
    // the web and native shells write. applyWidth relayouts with the new
    // values; without the engine this stays a plain action report.
    if (this.engine && typeof roseEngineStart === 'function') {
      if (typeof roseEngineRelayout === 'function') {
        if (typeof globalThis.roseuiToggle === 'function') globalThis.roseuiToggle(hit.action);
        const tabsAction = hit.tabsAction;
        if (tabsAction && typeof globalThis.roseuiSelect === 'function') {
          const tabsIndex = hit.tabsIndex;
          if (tabsIndex != null && tabsIndex >= 0) {
            // The engine reports the real child ordinal (widths can differ).
            globalThis.roseuiSelect(tabsAction, tabsIndex);
          } else {
            // Older engine: estimate from the parent box.
            let rect = null;
            if (typeof globalThis.roseuiNodeRect === 'function') {
              rect = globalThis.roseuiNodeRect(tabsAction);
            }
            const bandCount = hit.tabsCount ?? 3;
            let idx = 0;
            if (rect && rect.w > 0) {
              const relX = px / this.env.scaleX - rect.x;
              idx = Math.max(0, Math.min(bandCount - 1, Math.floor(relX / (rect.w / bandCount))));
            }
            globalThis.roseuiSelect(tabsAction, idx);
          }
        }
        this.applyWidth(this.currentWidth());
        return;
      }
    }
    this.setData({ status: 'action ' + hit.action + ' (node ' + hit.node + ')' });
    my.alert({ title: 'ROSE action', content: 'node ' + hit.node + ' / ' + hit.action, buttonText: 'OK' });
  }
});
`;
}

/** utils/rose-engine.js - the bundled engine (IIFE) wrapped as an ES module.
 *  The trees and theme travel embedded; start() wires them once. */
function engineUtilJs(bundle: string, trees: string, theme: string): string {
  return `// utils/rose-engine.js - ROSE live-relayout engine (Alipay Mini Program).
// Generated by rosetack ui: the same TypeScript pipeline the web and mac shells
// run, bundled by esbuild. start() once, then relayout(width, height) returns
// ROSE FRAME bytes at ANY width; decodeFrame decodes them as usual.
const roseEngineBundle = (function () {
  ${bundle}
})();

export const ROSE_TREES_JSON = ${trees};
export const ROSE_THEME_JSON = ${theme};
let roseEngineStarted = null;

export function roseEngineStart() {
  if (roseEngineStarted) { return roseEngineStarted; }
  if (typeof globalThis.roseuiInit === 'function') {
    roseEngineStarted = globalThis.roseuiInit(
      JSON.stringify(ROSE_TREES_JSON), JSON.stringify(ROSE_THEME_JSON));
    return roseEngineStarted;
  }
  return null;
}

export function roseEngineRelayout(width, height) {
  if (typeof globalThis.roseuiRelayout === 'function') {
    return globalThis.roseuiRelayout(width, height);
  }
  return null;
}

export function frameWidth() { return globalThis.roseui ? globalThis.roseui.frameWidth : 0; }
export function frameHeight() { return globalThis.roseui ? globalThis.roseui.frameHeight : 0; }
export function contentHeight() { return globalThis.roseui ? globalThis.roseui.contentHeight : 0; }
`;
}

export function emitShell(opts: RoseShellOptions): RoseShell {
  const appId = q(opts.appId);
  const appName = q(opts.appName);
  const version = q(opts.version);
  const width = String(opts.viewport.width);
  const height = String(opts.viewport.height);
  const density = String(opts.viewport.density);
  const frames = framesLiteral(opts);
  // Live relayout: the same engine the web/mac shells run, as an IIFE wrapped as an ES
  // module (Alipay dialect). roseuiInit/roseuiRelayout come from the bundled IIFE itself.
  const live = typeof opts.engineIife === 'string' && opts.engineIife.length > 0
    && Array.isArray(opts.sceneTrees) && opts.sceneTrees.length > 0
    && opts.theme !== undefined;
  const engineJs = live ? engineUtilJs(opts.engineIife as string,
    JSON.stringify(opts.sceneTrees), JSON.stringify(opts.theme)) : '';

  const files: Record<string, string> = {
    'app.json': String.raw`{
  "pages": ["pages/index/index"],
  "window": {
    "defaultTitle": ${appName},
    "titleBarColor": "#e8f0fe",
    "backgroundColor": "#ffffff",
    "pullRefresh": false,
    "allowsBounceVertical": "NO",
    "transparentTitle": "none"
  }
}
`,
    'app.acss': String.raw`/* app.acss - global Alipay ACSS. */
page {
  background-color: #ffffff;
}
view, text, canvas {
  box-sizing: border-box;
}
`,
    'pages/index/index.axml': String.raw`<!-- pages/index/index.axml - Alipay AXML view for the ROSE canvas. -->
<view class="rose-root">
  <view class="rose-bar"><text class="rose-title">{{status}}</text></view>
  <canvas id="rose" class="rose-canvas" onTap="onRoseTap" onTouchStart="onRoseTouchStart" onTouchMove="onRoseTouchMove" onTouchEnd="onRoseTouchEnd" disable-scroll="{{false}}"></canvas>
  <view a:if="{{ops > 0}}" class="rose-meta">
    <text class="rose-meta-item">logical {{width}}x{{height}}</text>
    <text class="rose-meta-item">{{ops}} ops</text>
    <text class="rose-meta-item">{{appId}}</text>
  </view>
  <button class="rose-refresh" size="mini" onTap="onRefreshTap">refresh</button>
</view>
`,
    'pages/index/index.acss': String.raw`/* pages/index/index.acss - ACSS, px/vw units. */
.rose-root {
  display: flex;
  flex-direction: column;
  width: 100vw;
  height: 100vh;
  background-color: #ffffff;
}
.rose-bar {
  padding: 8px 12px;
  background-color: #e8f0fe;
}
.rose-title {
  font-size: 13px;
  color: #1a73e8;
}
.rose-canvas {
  flex: 1;
  width: 100%;
  height: 100%;
  background-color: #ffffff;
}
.rose-meta {
  display: flex;
  flex-direction: row;
  padding: 4px 12px;
}
.rose-meta-item {
  margin-right: 10px;
  font-size: 11px;
  color: #5f6368;
}
.rose-refresh {
  margin: 4px 12px 8px 12px;
  font-size: 11px;
}
`,
    'pages/index/index.js': indexJs(frames, appId, appName, version, width, height, density, live),
    'utils/rose-frame.js': roseFrameJs(),
    'utils/rose-paint.js': rosePaintJs(),
    ...(live ? { 'utils/rose-engine.js': engineJs } : {}),
    'mini.project.json': String.raw`{
  "miniprogramRoot": "./",
  "appid": ${appId},
  "projectname": ${appName},
  "compileType": "mini",
  "enableES6": true,
  "format": 2,
  "description": "ROSE FRAME v1 canvas shell - Alipay Mini Program"
}
`,
  };

  return {
    files,
    entry: 'app.json',
    capabilities: CAPABILITIES,
  };
}
