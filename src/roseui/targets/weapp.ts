/**
 * roseui platform shell: WeChat Mini Program (WXML / WXSS / JS / JSON).
 *
 * The generated app ships the modern `type="2d"` canvas (obtained through
 * wx.createSelectorQuery().fields({ node: true })), a hand-written ROSE FRAME v1
 * decoder (manual byte reads, hand-rolled base64 and UTF-8) and a painter for
 * every opcode. Adaptive width comes from wx.getSystemInfoSync().windowWidth plus the
 * Page.onResize lifecycle; bindtap hit-tests back to the originating op.node.
 */
import { Buffer } from 'node:buffer';
import type { RoseShell, RoseShellOptions } from '../contract.js';

export const CAPABILITIES: readonly string[] = [
  'weapp', 'wechat-miniprogram', 'wxml', 'wxss', 'type-2d-canvas',
  'wx-create-selector-query', 'wx-get-system-info-sync', 'bindtap',
  'adaptive-frames', 'canvas-2d', 'hit-test', 'decoder-v1',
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

/** utils/rose-frame.js: manual LE reader + base64 + UTF-8, CommonJS. */
function roseFrameJs(): string {
  return String.raw`// utils/rose-frame.js - ROSE FRAME v1 decoder (WeChat Mini Program).
// Manual little-endian byte reads: integers via shifts, binary32 through a
// Float32Array/Uint32Array bit-cast, base64 and UTF-8 decoded by hand.
var MAGIC = 0x524f5345;
var HEADER_BYTES = 32;
var OP_BYTES = 40;
var NO_STRING = 0xffffffff;
var OP = {
  Rect: 1, RoundedRect: 2, Text: 3, Circle: 4, Line: 5, Image: 6,
  Shadow: 7, Gradient: 8, Clip: 9, Restore: 10, Border: 11, Native: 12
};

var ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var LOOKUP = {};
for (var ai = 0; ai < ALPHABET.length; ai++) {
  LOOKUP[ALPHABET.charAt(ai)] = ai;
}

// Hand-written base64: accumulate six-bit groups, emit whole bytes, keep the
// remaining low bits. '=' terminates, whitespace is ignored.
function base64ToBytes(input) {
  var out = [];
  var buffer = 0;
  var bits = 0;
  for (var i = 0; i < input.length; i++) {
    var ch = input.charAt(i);
    if (ch === '=') { break; }
    var v = LOOKUP[ch];
    if (v === undefined) { continue; }
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
      buffer = buffer & ((1 << bits) - 1);
    }
  }
  return new Uint8Array(out);
}

// One shared typed-array view reinterprets raw u32 bits as binary32.
var F32_VIEW = new Float32Array(1);
var U32_VIEW = new Uint32Array(F32_VIEW.buffer);
function f32FromBits(u) {
  U32_VIEW[0] = u;
  return F32_VIEW[0];
}

function u16le(b, o) {
  return (b[o] | (b[o + 1] << 8)) & 0xffff;
}
function u32le(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function f32le(b, o) {
  return f32FromBits(u32le(b, o));
}

function utf8Decode(b, start, end) {
  var s = '';
  var i = start;
  while (i < end) {
    var c = b[i++];
    if (c < 0x80) {
      s += String.fromCharCode(c);
    } else if (c < 0xe0) {
      s += String.fromCharCode(((c & 0x1f) << 6) | (b[i++] & 0x3f));
    } else if (c < 0xf0) {
      s += String.fromCharCode(((c & 0x0f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f));
    } else {
      var cp = ((c & 0x07) << 18) | ((b[i++] & 0x3f) << 12) |
        ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f);
      cp -= 0x10000;
      s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return s;
}

function decodeFrame(bytes) {
  var b = bytes;
  if (b.length < HEADER_BYTES) { throw new Error('ROSE: header shorter than 32 bytes'); }
  if (u32le(b, 0) !== MAGIC) { throw new Error('ROSE: bad magic'); }
  if (u16le(b, 4) !== 1) { throw new Error('ROSE: unsupported wire version'); }
  var flags = u16le(b, 6);
  if ((flags & ~3) !== 0) { throw new Error('ROSE: undefined header flags'); }
  var width = f32le(b, 8);
  var height = f32le(b, 12);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) { throw new Error('ROSE: invalid viewport'); }
  var opCount = u32le(b, 16);
  var stringCount = u32le(b, 20);
  if (u32le(b, 24) !== 0 || u32le(b, 28) !== 0) {
    throw new Error('ROSE: reserved header words must be zero');
  }
  var opsEnd = HEADER_BYTES + opCount * OP_BYTES;
  if (opsEnd > b.length) { throw new Error('ROSE: truncated op table'); }
  var ops = [];
  for (var i = 0; i < opCount; i++) {
    var base = HEADER_BYTES + i * OP_BYTES;
    var code = b[base];
    // Fixed 40-byte records: keep unknown (future) codes, the painter skips them.
    if (code < 1) { throw new Error('ROSE: unknown op ' + code); }
    if (u16le(b, base + 2) !== 0) { throw new Error('ROSE: op reserved word must be zero'); }
    var text = u32le(b, base + 36);
    if (text !== NO_STRING && text >= stringCount) {
      throw new Error('ROSE: string index out of range');
    }
    var rawP1 = u32le(b, base + 32);
    ops.push({
      op: code,
      flags: b[base + 1],
      node: u32le(b, base + 4),
      x: f32le(b, base + 8),
      y: f32le(b, base + 12),
      w: f32le(b, base + 16),
      h: f32le(b, base + 20),
      color: u32le(b, base + 24),
      p0: f32le(b, base + 28),
      p1: f32FromBits(rawP1),
      // Gradient: param1's 32 bits ARE the end ARGB, not a numeric float.
      endColor: code === OP.Gradient ? rawP1 : 0,
      text: text
    });
  }
  var strings = [];
  var pos = opsEnd;
  for (var s = 0; s < stringCount; s++) {
    if (pos + 4 > b.length) { throw new Error('ROSE: truncated string length'); }
    var n = u32le(b, pos);
    pos += 4;
    if (n > b.length - pos) { throw new Error('ROSE: truncated string bytes'); }
    strings.push(utf8Decode(b, pos, pos + n));
    pos += n;
  }
  return { width: width, height: height, flags: flags, ops: ops, strings: strings };
}

function decodeFrameBase64(b64) {
  return decodeFrame(base64ToBytes(b64));
}

function roseString(frame, index) {
  if (index === NO_STRING || index < 0 || index >= frame.strings.length) { return ''; }
  return frame.strings[index];
}

// Adaptive width: the largest breakpoint that still fits windowWidth. The
// minWidth 0 entry always qualifies, so a frame is available at every width.
function pickFrame(frames, windowWidth) {
  var chosen = frames[0];
  for (var i = 0; i < frames.length; i++) {
    if (frames[i].minWidth <= windowWidth && frames[i].minWidth >= chosen.minWidth) {
      chosen = frames[i];
    }
  }
  return chosen;
}

module.exports = {
  OP: OP,
  NO_STRING: NO_STRING,
  HEADER_BYTES: HEADER_BYTES,
  OP_BYTES: OP_BYTES,
  base64ToBytes: base64ToBytes,
  decodeFrame: decodeFrame,
  decodeFrameBase64: decodeFrameBase64,
  roseString: roseString,
  pickFrame: pickFrame
};
`;
}

/** utils/rose-paint.js: standard CanvasRenderingContext2D painter, CommonJS. */
function rosePaintJs(): string {
  return String.raw`// utils/rose-paint.js - canvas 2D painter for every ROSE FRAME v1 opcode.
var roseFrame = require('./rose-frame.js');
var OP = roseFrame.OP;
var roseString = roseFrame.roseString;

function roseColor(c) {
  var a = (c >>> 24) & 255;
  var r = (c >>> 16) & 255;
  var g = (c >>> 8) & 255;
  var b = c & 255;
  return 'rgba(' + r + ',' + g + ',' + b + ',' + (a / 255).toFixed(4) + ')';
}

function roundPath(ctx, x, y, w, h, radius) {
  var rr = Math.max(0, Math.min(radius, Math.min(w, h) / 2));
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

// env = { cssW, cssH, scaleX, scaleY, dpr, images, requestImage }
function paintFrame(ctx, frame, env) {
  ctx.setTransform(env.dpr, 0, 0, env.dpr, 0, 0);
  ctx.clearRect(0, 0, env.cssW, env.cssH);
  ctx.fillStyle = (frame.flags & 2) !== 0 ? '#111318' : '#ffffff';
  ctx.fillRect(0, 0, env.cssW, env.cssH);
  ctx.save();
  var depth = 0;
  for (var i = 0; i < frame.ops.length; i++) {
    var op = frame.ops[i];
    var x = op.x * env.scaleX;
    var y = op.y * env.scaleY;
    var w = op.w * env.scaleX;
    var h = op.h * env.scaleY;
    switch (op.op) {
      case OP.Rect:
        ctx.fillStyle = roseColor(op.color);
        ctx.fillRect(x, y, w, h);
        break;
      case OP.RoundedRect:
        roundPath(ctx, x, y, w, h, op.p0 * env.scaleX);
        ctx.fillStyle = roseColor(op.color);
        ctx.fill();
        break;
      case OP.Text: {
        var size = Math.max(1, op.p0 * env.scaleY);
        ctx.font = Math.round(op.p1) + ' ' + size.toFixed(2) + 'px sans-serif';
        ctx.textBaseline = 'alphabetic';
        ctx.textAlign = 'left';
        ctx.fillStyle = roseColor(op.color);
        ctx.fillText(roseString(frame, op.text), x, y + (h + size * 0.72) / 2);
        break;
      }
      case OP.Circle:
        ctx.beginPath();
        ctx.arc(x + w / 2, y + h / 2, Math.max(0, Math.min(w, h) / 2), 0, Math.PI * 2);
        ctx.fillStyle = roseColor(op.color);
        ctx.fill();
        break;
      case OP.Line:
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(op.w * env.scaleX, op.h * env.scaleY);
        ctx.lineWidth = Math.max(1, op.p0 * env.scaleX);
        ctx.strokeStyle = roseColor(op.color);
        ctx.stroke();
        break;
      case OP.Image: {
        var src = roseString(frame, op.text);
        var img = env.images[src];
        if (img) {
          ctx.save();
          roundPath(ctx, x, y, w, h, 0);
          ctx.clip();
          ctx.drawImage(img, x, y, w, h);
          ctx.restore();
        } else {
          // shortcut: assets load asynchronously; when to upgrade: preload sources.
          ctx.fillStyle = 'rgba(0,0,0,0.06)';
          ctx.fillRect(x, y, w, h);
          ctx.strokeStyle = roseColor(op.color);
          ctx.lineWidth = 1;
          ctx.strokeRect(x, y, w, h);
          ctx.fillStyle = roseColor(op.color);
          ctx.font = '12px sans-serif';
          ctx.fillText(src.slice(0, 28), x + 4, y + 16);
          if (src && env.requestImage) { env.requestImage(src); }
        }
        break;
      }
      case OP.Shadow:
        ctx.shadowBlur = Math.max(0, op.p0 * env.scaleX);
        ctx.shadowOffsetY = op.p1 * env.scaleY;
        ctx.shadowColor = roseColor(op.color);
        break;
      case OP.Gradient: {
        var rad = op.p0 * Math.PI / 180;
        var grad = ctx.createLinearGradient(x, y, x + Math.cos(rad) * w, y + Math.sin(rad) * h);
        grad.addColorStop(0, roseColor(op.color));
        grad.addColorStop(1, roseColor(op.endColor));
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
        if (depth > 0) { ctx.restore(); depth -= 1; }
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        break;
      case OP.Border:
        ctx.strokeStyle = roseColor(op.color);
        ctx.lineWidth = Math.max(1, op.p1 * env.scaleX);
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
        ctx.strokeStyle = 'rgba(128,128,128,0.85)';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
        break;
      }
      default:
        break;
    }
  }
  while (depth > 0) { ctx.restore(); depth -= 1; }
  ctx.restore();
}

function hitTest(frame, px, py, scaleX, scaleY) {
  var x = px / scaleX;
  var y = py / scaleY;
  for (var i = frame.ops.length - 1; i >= 0; i--) {
    var op = frame.ops[i];
    if (op.op === OP.Shadow || op.op === OP.Clip || op.op === OP.Restore) { continue; }
    var inside;
    if (op.op === OP.Line) {
      var pad = Math.max(1, op.p0);
      inside = x >= Math.min(op.x, op.w) - pad && x <= Math.max(op.x, op.w) + pad &&
        y >= Math.min(op.y, op.h) - pad && y <= Math.max(op.y, op.h) + pad;
    } else {
      inside = x >= op.x && x <= op.x + op.w && y >= op.y && y <= op.y + op.h;
    }
    if (inside) {
      var text = roseString(frame, op.text);
      var isContent = op.op === OP.Text || op.op === OP.Image;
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
function roseLiveHit(frame, px, py, scaleX, scaleY) {
  if (typeof globalThis.roseuiHitTest === 'function') {
    var live = globalThis.roseuiHitTest(px / scaleX, py / scaleY);
    if (live) {
      return { node: live.node, action: live.action, text: '', kind: live.kind, tabsAction: live.tabsAction, tabsCount: live.tabsCount, tabsIndex: live.tabsIndex };
    }
    return null;
  }
  return hitTest(frame, px, py, scaleX, scaleY);
}

module.exports = {
  roseColor: roseColor,
  paintFrame: paintFrame,
  hitTest: hitTest,
  roseLiveHit: roseLiveHit
};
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
  return String.raw`// pages/index/index.js - WeChat Mini Program ROSE shell.
// appId: ${appId}; appName: ${appName}; version: ${version}
// logical viewport: ${width}x${height} @ density ${density}
var roseFrame = require('../../utils/rose-frame.js');
var rosePaint = require('../../utils/rose-paint.js');
${live ? "var roseEngineMod = require('../../utils/rose-engine.js');" : "// (no engine bundle: scaled breakpoint frames only)"}

// Embedded at generation time with Buffer.from(frame).toString('base64').
// minWidth 0 is opts.frame; each opts.frames entry is a width breakpoint.
var ROSE_FRAMES = ${frames};

var APP_ID = ${appId};
var APP_NAME = ${appName};
var VERSION = ${version};

Page({
  data: { status: 'loading', width: 0, height: 0, ops: 0, appId: APP_ID },
  onLoad: function () {
    var self = this;
    var info = wx.getSystemInfoSync();
    this.pixelRatio = info.pixelRatio || 1;
    this.images = {};
    this.frame = null;
    this.activeEntry = null;
    // Live relayout: start the engine once. A nil start keeps the scaled
    // breakpoint fallback; the status bar reports which path is active.
    this.engine = null;
    if (roseEngineMod && typeof roseEngineMod.start === 'function') {
      try {
        this.engine = roseEngineMod.start();
      } catch (err) {
        this.engine = null;
      }
    }
    this.canvasRect = { left: 0, top: 0, width: info.windowWidth, height: info.windowHeight };
    this.env = {
      cssW: 1, cssH: 1, scaleX: 1, scaleY: 1, dpr: this.pixelRatio,
      images: this.images,
      requestImage: function (src) { self.loadImage(src); }
    };
    // Modern type="2d" canvas: the query yields the real canvas node.
    wx.createSelectorQuery()
      .select('#rose')
      .fields({ node: true, size: true, rect: true })
      .exec(function (res) {
        var item = res && res[0];
        if (!item || !item.node) {
          self.setData({ status: 'ROSE: canvas node unavailable' });
          return;
        }
        self.canvasNode = item.node;
        self.canvasRect = {
          left: item.left || 0,
          top: item.top || 0,
          width: item.width || info.windowWidth,
          height: item.height || info.windowHeight
        };
        self.ctx = item.node.getContext('2d');
        self.applyWidth(info.windowWidth);
      });
  },
  // WeChat fires Page.onResize on resizable windows (iPad / foldables).
  onResize: function (size) {
    var w = size && size.windowWidth ? size.windowWidth : wx.getSystemInfoSync().windowWidth;
    this.applyWidth(w);
  },
  currentWidth: function () {
    return wx.getSystemInfoSync().windowWidth;
  },
  onRefreshTap: function () {
    this.applyWidth(this.currentWidth());
  },
  applyWidth: function (windowWidth) {
    var width = windowWidth || this.currentWidth();
    // Preferred path: the engine lays the scene out at the EXACT width, so
    // the layout reflows between breakpoints (the web/mac behaviour). Only a
    // nil result falls back to the nearest embedded breakpoint frame.
    if (this.engine && typeof roseEngineMod.relayout === 'function') {
      try {
        var bytes = roseEngineMod.relayout(width, Math.max(1, this.canvasRect.height || 800));
        if (bytes && bytes.length) {
          this.frame = roseFrame.decodeFrame(bytes);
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
    var entry = roseFrame.pickFrame(ROSE_FRAMES, width);
    if (!entry) {
      this.setData({ status: 'ROSE: no frame for width ' + width });
      return;
    }
    if (entry !== this.activeEntry) {
      this.activeEntry = entry;
      try {
        this.frame = roseFrame.decodeFrameBase64(entry.b64);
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
    var f = this.frame;
    var cssW = Math.max(1, windowWidth);
    var cssH = Math.max(1, this.canvasRect.height || Math.round(cssW * f.height / f.width));
    var dpr = this.pixelRatio || 1;
    if (this.canvasNode) {
      this.canvasNode.width = Math.round(cssW * dpr);
      this.canvasNode.height = Math.round(cssH * dpr);
    }
    this.env.cssW = cssW;
    this.env.cssH = cssH;
    this.env.scaleX = cssW / f.width;
    this.env.scaleY = cssH / f.height;
    this.env.dpr = dpr;
  },
  repaint: function () {
    if (!this.ctx || !this.frame) { return; }
    rosePaint.paintFrame(this.ctx, this.frame, this.env);
  },
  loadImage: function (src) {
    var self = this;
    if (Object.prototype.hasOwnProperty.call(this.images, src)) { return; }
    this.images[src] = null;
    if (!this.canvasNode || !this.canvasNode.createImage) { return; }
    var img = this.canvasNode.createImage();
    img.onload = function () { self.images[src] = img; self.repaint(); };
    img.onerror = function () { self.images[src] = null; };
    img.src = src;
  },
  // WXML bindtap: resolve the tap to the originating op.node action id.
  // Live slider dragging: touchstart arms the drag when the tap lands on a
  // slider, touchmove feeds continuous setValue, touchend clears. The same
  // semantics the web and native shells use.
  dragSlider: null,
  onRoseTouchStart: function (e) {
    if (!this.frame || !this.engine) { return; }
    var touch = (e.touches && e.touches[0]) || {};
    var px = (touch.clientX || 0) - this.canvasRect.left;
    var py = (touch.clientY || 0) - this.canvasRect.top;
    var hit = rosePaint.roseLiveHit(this.frame, px, py, this.env.scaleX, this.env.scaleY);
    if (hit && hit.kind === 19 && typeof globalThis.roseuiNodeRect === 'function') {
      var rect = globalThis.roseuiNodeRect(hit.action);
      if (rect && rect.w > 0) {
        this.dragSlider = { action: hit.action, rect: rect };
        this.dragSetValue(px);
      }
    }
  },
  dragSetValue: function (px) {
    if (!this.dragSlider || typeof globalThis.roseuiSetValue !== 'function') { return; }
    var rect = this.dragSlider.rect;
    var ratio = Math.max(0, Math.min(1, (px / this.env.scaleX - rect.x) / Math.max(1, rect.w)));
    globalThis.roseuiSetValue(this.dragSlider.action, ratio);
    if (typeof globalThis.roseuiRelayout === 'function') {
      var bytes = globalThis.roseuiRelayout(this.currentWidth(), Math.max(1, this.canvasRect.height || 800));
      if (bytes && bytes.length) {
        try {
          this.frame = roseFrame.decodeFrame(bytes);
          this.repaint();
        } catch (err) {
          // keep the last good frame
        }
      }
    }
  },
  onRoseTouchMove: function (e) {
    if (!this.dragSlider) { return; }
    var touch = (e.touches && e.touches[0]) || {};
    var px = (touch.clientX || 0) - this.canvasRect.left;
    this.dragSetValue(px);
  },
  onRoseTouchEnd: function () {
    this.dragSlider = null;
  },
  onRoseTap: function (e) {
    if (!this.frame) { return; }
    var detail = e.detail || {};
    var touch = (e.touches && e.touches[0]) || {};
    var px = (detail.x != null ? detail.x : (touch.clientX || 0)) - this.canvasRect.left;
    var py = (detail.y != null ? detail.y : (touch.clientY || 0)) - this.canvasRect.top;
    var hit = rosePaint.roseLiveHit(this.frame, px, py, this.env.scaleX, this.env.scaleY);
    if (!hit) { return; }
    // Live interaction: switches flip, tabs select - the same engine state
    // the web and native shells write. applyWidth relayouts with the new
    // values; without the engine this stays a plain action report.
    if (this.engine && roseEngineMod) {
      if (typeof roseEngineMod.relayout === 'function') {
        if (typeof globalThis.roseuiToggle === 'function') globalThis.roseuiToggle(hit.action);
        var tabsAction = hit.tabsAction;
        if (tabsAction && typeof globalThis.roseuiSelect === 'function') {
          var tabsIndex = hit.tabsIndex;
          if (tabsIndex != null && tabsIndex >= 0) {
            // The engine reports the real child ordinal (widths can differ).
            globalThis.roseuiSelect(tabsAction, tabsIndex);
          } else {
            // Older engine: estimate from the parent box.
            var rect = null;
            if (typeof globalThis.roseuiNodeRect === 'function') {
              rect = globalThis.roseuiNodeRect(tabsAction);
            }
            var bandCount = hit.tabsCount ?? 3;
            var idx = 0;
            if (rect && rect.w > 0) {
              var relX = px / this.env.scaleX - rect.x;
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
    wx.showToast({ title: 'node ' + hit.node, icon: 'none', duration: 1200 });
  }
});
`;
}

/** utils/rose-engine.js - the bundled engine (IIFE) wrapped for CommonJS.
 *  The trees and theme travel embedded; start() wires them once. */
function engineUtilJs(bundle: string, trees: string, theme: string): string {
  return `// utils/rose-engine.js - ROSE live-relayout engine (WeChat Mini Program).
// Generated by rosetack ui: the same TypeScript pipeline the web and mac shells
// run, bundled by esbuild. start() once, then relayout(width, height) returns
// ROSE FRAME bytes at ANY width; decodeFrame decodes them as usual.
var roseEngineBundle = (function () {
  ${bundle}
})();

var ROSE_TREES_JSON = ${trees};
var ROSE_THEME_JSON = ${theme};
var roseEngineStarted = null;

function roseEngineStart() {
  if (roseEngineStarted) { return roseEngineStarted; }
  if (typeof globalThis.roseuiInit === 'function') {
    roseEngineStarted = globalThis.roseuiInit(
      JSON.stringify(ROSE_TREES_JSON), JSON.stringify(ROSE_THEME_JSON));
    return roseEngineStarted;
  }
  return null;
}

function roseEngineRelayout(width, height) {
  if (typeof globalThis.roseuiRelayout === 'function') {
    return globalThis.roseuiRelayout(width, height);
  }
  return null;
}

module.exports = {
  bundle: roseEngineBundle,
  start: roseEngineStart,
  relayout: roseEngineRelayout,
  frameWidth: function () { return globalThis.roseui ? globalThis.roseui.frameWidth : 0; },
  frameHeight: function () { return globalThis.roseui ? globalThis.roseui.frameHeight : 0; },
  contentHeight: function () { return globalThis.roseui ? globalThis.roseui.contentHeight : 0; },
};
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
  // Live relayout: the same engine the web/mac shells run, as an IIFE wrapped
  // for CommonJS. The host sets ROSE_TREES/ROSE_THEME and calls roseuiRelayout.
  const live = typeof opts.engineIife === 'string' && opts.engineIife.length > 0
    && Array.isArray(opts.sceneTrees) && opts.sceneTrees.length > 0
    && opts.theme !== undefined;
  const engineJs = live ? engineUtilJs(opts.engineIife as string,
    JSON.stringify(opts.sceneTrees), JSON.stringify(opts.theme)) : '';

  const files: Record<string, string> = {
    'app.json': String.raw`{
  "pages": ["pages/index/index"],
  "window": {
    "navigationBarTitleText": ${appName},
    "navigationBarBackgroundColor": "#fff0f5",
    "navigationBarTextStyle": "black",
    "backgroundColor": "#ffffff",
    "backgroundTextStyle": "dark",
    "enablePullDownRefresh": false,
    "pageOrientation": "auto"
  },
  "style": "v2",
  "resizable": true,
  "sitemapLocation": "sitemap.json"
}
`,
    'app.wxss': String.raw`/* app.wxss - global WeChat WXSS. Sizes are rpx (750rpx = viewport width). */
page {
  width: 100%;
  height: 100%;
  background-color: #ffffff;
}
view, text, canvas {
  box-sizing: border-box;
}
`,
    'pages/index/index.wxml': String.raw`<!-- pages/index/index.wxml - WeChat WXML view for the ROSE canvas. -->
<view class="rose-root">
  <view class="rose-bar">
    <text class="rose-title">{{status}}</text>
  </view>
  <canvas type="2d" id="rose" class="rose-canvas" bindtap="onRoseTap" bindtouchstart="onRoseTouchStart" bindtouchmove="onRoseTouchMove" bindtouchend="onRoseTouchEnd"></canvas>
  <view wx:if="{{ops > 0}}" class="rose-meta">
    <text class="rose-meta-item">logical {{width}}x{{height}}</text>
    <text class="rose-meta-item">{{ops}} ops</text>
    <text class="rose-meta-item">{{appId}}</text>
  </view>
  <button class="rose-refresh" size="mini" bindtap="onRefreshTap">refresh</button>
</view>
`,
    'pages/index/index.wxss': String.raw`/* pages/index/index.wxss - WXSS, rpx units. */
.rose-root {
  display: flex;
  flex-direction: column;
  width: 100vw;
  height: 100vh;
  background-color: #ffffff;
}
.rose-bar {
  padding: 16rpx 24rpx;
  background-color: #fff0f5;
}
.rose-title {
  font-size: 26rpx;
  color: #ad1457;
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
  padding: 8rpx 24rpx;
}
.rose-meta-item {
  margin-right: 20rpx;
  font-size: 22rpx;
  color: #616161;
}
.rose-refresh {
  margin: 8rpx 24rpx 16rpx 24rpx;
  font-size: 22rpx;
}
`,
    'pages/index/index.js': indexJs(frames, appId, appName, version, width, height, density, live),
    'utils/rose-frame.js': roseFrameJs(),
    'utils/rose-paint.js': rosePaintJs(),
    ...(live ? { 'utils/rose-engine.js': engineJs } : {}),
    'project.config.json': String.raw`{
  "miniprogramRoot": "./",
  "appid": ${appId},
  "projectname": ${appName},
  "compileType": "miniprogram",
  "libVersion": "3.0.0",
  "setting": {
    "es6": true,
    "enhance": true,
    "postcss": true,
    "minified": true,
    "urlCheck": false
  },
  "description": "ROSE FRAME v1 canvas shell - WeChat Mini Program"
}
`,
    'sitemap.json': String.raw`{
  "desc": "ROSE FRAME v1 WeChat shell - index page is indexable",
  "rules": [{ "action": "allow", "page": "pages/index/index" }]
}
`,
  };

  return {
    files,
    entry: 'app.json',
    capabilities: CAPABILITIES,
  };
}
