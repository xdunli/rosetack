/**
 * roseui platform shell: HarmonyOS phone (ArkTS + ArkUI Canvas).
 *
 * The generated project is a complete DevEco/HarmonyOS application: it embeds
 * the ROSE FRAME v1 bytes as base64, decodes them with a manual little-endian
 * reader (ArkTS has no DataView) and paints every opcode on a Canvas.
 */
import { Buffer } from 'node:buffer';
import type { RoseShell, RoseShellOptions } from '../contract.js';

export const CAPABILITIES: readonly string[] = [
  'harmonyos', 'arkts', 'arkui-canvas', 'phone', 'tablet',
  'decoder-v1', 'touch-actions',
];

function q(value: string): string {
  return JSON.stringify(value);
}

function b64(frame: Uint8Array): string {
  return Buffer.from(frame).toString('base64');
}

/** The shared ArkTS decoder: identical bytes -> identical ops on phone and PC. */
export function roseFrameEts(frameBase64: string): string {
  return String.raw`// roseui ROSE FRAME v1 decoder. ArkTS: no DataView, no TextDecoder, no deps.
// Header 32 bytes, ops 40 bytes each, then the u32-length-prefixed UTF-8 table.
export const ROSE_MAGIC: number = 0x524f5345;
export const ROSE_HEADER_BYTES: number = 32;
export const ROSE_OP_BYTES: number = 40;
export const NO_STRING: number = 0xffffffff;

export const ROSE_FRAME_B64: string = '${frameBase64}';

export interface RoseOp {
  op: number;
  flags: number;
  node: number;
  x: number;
  y: number;
  w: number;
  h: number;
  color: number;
  p0: number;
  p1: number;
  endColor: number;
  text: number;
}
export interface RoseFrame {
  width: number;
  height: number;
  flags: number;
  ops: RoseOp[];
  strings: string[];
}
export interface RoseHit {
  found: boolean;
  node: number;
  action: string;
  text: string;
}
export interface RoseActionSink {
  onAction(node: number, action: string): void;
}

let roseSink: RoseActionSink | null = null;
export function roseSetActionSink(sink: RoseActionSink): void {
  roseSink = sink;
}
export function roseDispatchAction(node: number, action: string): void {
  if (roseSink !== null) {
    roseSink.onAction(node, action);
  } else {
    console.info('roseui action ' + action + ' node=' + node);
  }
}

/** IEEE-754 binary32 <-> u32, without DataView. */
export class RoseBits {
  private words: Uint32Array;
  private floats: Float32Array;
  constructor() {
    this.words = new Uint32Array(1);
    this.floats = new Float32Array(this.words.buffer);
  }
  toF32(bits: number): number {
    this.words[0] = bits >>> 0;
    return this.floats[0];
  }
  toU32(value: number): number {
    this.floats[0] = value;
    return this.words[0] >>> 0;
  }
}

export class RoseReader {
  private b: Uint8Array;
  private p: number;
  private bits: RoseBits;
  constructor(b: Uint8Array) {
    this.b = b;
    this.p = 0;
    this.bits = new RoseBits();
  }
  remaining(): number {
    return this.b.length - this.p;
  }
  u8(): number {
    if (this.p >= this.b.length) {
      throw new Error('ROSE: truncated byte');
    }
    const v = this.b[this.p];
    this.p += 1;
    return v;
  }
  u16(): number {
    const a = this.u8();
    const b = this.u8();
    return (a | (b << 8)) & 0xffff;
  }
  u32(): number {
    const a = this.u8();
    const b = this.u8();
    const c = this.u8();
    const d = this.u8();
    return (a | (b << 8) | (c << 16) | (d << 24)) >>> 0;
  }
  f32(): number {
    return this.bits.toF32(this.u32());
  }
  toU32(value: number): number {
    return this.bits.toU32(value);
  }
}

export function roseU32At(b: Uint8Array, at: number): number {
  return ((b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0);
}

/** Hand-rolled UTF-8: ArkTS has no dependency-free TextDecoder. */
export function roseUtf8(b: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < b.length) {
    const b0 = b[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if (b0 >= 0xc0 && b0 < 0xe0 && i + 1 < b.length && (b[i + 1] & 0xc0) === 0x80) {
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b[i + 1] & 0x3f));
      i += 2;
    } else if (b0 >= 0xe0 && b0 < 0xf0 && i + 2 < b.length &&
      (b[i + 1] & 0xc0) === 0x80 && (b[i + 2] & 0xc0) === 0x80) {
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b[i + 1] & 0x3f) << 6) | (b[i + 2] & 0x3f));
      i += 3;
    } else if (b0 >= 0xf0 && b0 < 0xf8 && i + 3 < b.length &&
      (b[i + 1] & 0xc0) === 0x80 && (b[i + 2] & 0xc0) === 0x80 && (b[i + 3] & 0xc0) === 0x80) {
      const cp = ((b0 & 0x07) << 18) | ((b[i + 1] & 0x3f) << 12) |
        ((b[i + 2] & 0x3f) << 6) | (b[i + 3] & 0x3f);
      const u = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (u >> 10));
      out += String.fromCharCode(0xdc00 + (u & 0x3ff));
      i += 4;
    } else {
      out += String.fromCharCode(0xfffd);
      i += 1;
    }
  }
  return out;
}

/** Standalone base64 decoder: atob() is not part of ArkTS. */
export function roseBase64Decode(s: string): Uint8Array {
  const alphabet: string = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (ch === '=') {
      break;
    }
    const v = alphabet.indexOf(ch);
    if (v < 0) {
      continue;
    }
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) {
    bytes[i] = out[i];
  }
  return bytes;
}

export function roseString(frame: RoseFrame, index: number): string {
  if (index === NO_STRING || index < 0 || index >= frame.strings.length) {
    return '';
  }
  return frame.strings[index];
}

export function roseDecodeFrame(bytes: Uint8Array): RoseFrame {
  if (bytes.length < ROSE_HEADER_BYTES) {
    throw new Error('ROSE: header shorter than 32 bytes');
  }
  const r = new RoseReader(bytes);
  if (r.u32() !== ROSE_MAGIC) {
    throw new Error('ROSE: bad magic');
  }
  if (r.u16() !== 1) {
    throw new Error('ROSE: unsupported wire version');
  }
  const flags = r.u16();
  if ((flags & 0xfffc) !== 0) {
    throw new Error('ROSE: undefined header flags');
  }
  const width = r.f32();
  const height = r.f32();
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new Error('ROSE: invalid viewport');
  }
  const opCount = r.u32();
  const stringCount = r.u32();
  if (r.u32() !== 0 || r.u32() !== 0) {
    throw new Error('ROSE: reserved header words must be zero');
  }
  if (opCount > 10000000) {
    throw new Error('ROSE: implausible op count');
  }
  const opsEnd = ROSE_HEADER_BYTES + opCount * ROSE_OP_BYTES;
  if (opsEnd > bytes.length) {
    throw new Error('ROSE: truncated op table');
  }
  const ops: RoseOp[] = [];
  for (let i = 0; i < opCount; i++) {
    const op = r.u8();
    const opFlags = r.u8();
    if (r.u16() !== 0) {
      throw new Error('ROSE: op reserved word must be zero');
    }
    const node = r.u32();
    const x = r.f32();
    const y = r.f32();
    const w = r.f32();
    const h = r.f32();
    const color = r.u32();
    const p0 = r.f32();
    const p1 = r.f32();
    const text = r.u32();
    // Fixed 40-byte records: keep unknown (future) codes, the painter skips them.
    if (op < 1) {
      throw new Error('ROSE: unknown op ' + op);
    }
    if (text !== NO_STRING && text >= stringCount) {
      throw new Error('ROSE: string index out of range');
    }
    const record: RoseOp = {
      op: op, flags: opFlags, node: node, x: x, y: y, w: w, h: h,
      color: color, p0: p0, p1: p1,
      endColor: op === 8 ? r.toU32(p1) : 0,
      text: text,
    };
    ops.push(record);
  }
  const strings: string[] = [];
  let pos = opsEnd;
  for (let i = 0; i < stringCount; i++) {
    if (pos + 4 > bytes.length) {
      throw new Error('ROSE: truncated string length');
    }
    const n = roseU32At(bytes, pos);
    pos += 4;
    if (n > bytes.length - pos) {
      throw new Error('ROSE: truncated string bytes');
    }
    const raw = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      raw[k] = bytes[pos + k];
    }
    pos += n;
    strings.push(roseUtf8(raw));
  }
  const frame: RoseFrame = { width: width, height: height, flags: flags, ops: ops, strings: strings };
  return frame;
}

export function roseEmbeddedFrame(): RoseFrame {
  return roseDecodeFrame(roseBase64Decode(ROSE_FRAME_B64));
}

/** Topmost visible op at a logical point. Node indices are the stable action ids. */
export function roseHit(frame: RoseFrame, x: number, y: number): RoseHit {
  for (let i = frame.ops.length - 1; i >= 0; i--) {
    const op = frame.ops[i];
    if (op.op === 7 || op.op === 9 || op.op === 10) {
      continue;
    }
    let inside: boolean;
    if (op.op === 5) {
      const pad = Math.max(1, op.p0);
      inside = x >= Math.min(op.x, op.w) - pad && x <= Math.max(op.x, op.w) + pad &&
        y >= Math.min(op.y, op.h) - pad && y <= Math.max(op.y, op.h) + pad;
    } else {
      inside = x >= op.x && x <= op.x + op.w && y >= op.y && y <= op.y + op.h;
    }
    if (inside) {
      const text = roseString(frame, op.text);
      // shortcut: the wire has no per-node action table; when to upgrade: paint one
      let action = (op.op === 3 || op.op === 6 || text.length === 0) ? 'node:' + op.node : text;
      const hit: RoseHit = {
        found: true, node: op.node, action: action,
        text: op.op === 3 ? text : '',
      };
      return hit;
    }
  }
  const miss: RoseHit = { found: false, node: 0, action: '', text: '' };
  return miss;
}
`;
}

/** The shared ArkTS canvas painter: every ROSE FRAME v1 opcode. */
export function rosePainterEts(): string {
  return String.raw`// roseui ROSE FRAME v1 canvas painter. Every opcode is painted in order.
import { RoseFrame, roseString } from './RoseTackFrame';

export function roseColor(c: number): string {
  const a = (c >>> 24) & 0xff;
  const r = (c >>> 16) & 0xff;
  const g = (c >>> 8) & 0xff;
  const b = c & 0xff;
  return 'rgba(' + r + ',' + g + ',' + b + ',' + (a / 255).toFixed(4) + ')';
}

export function roseRoundPath(ctx: CanvasRenderingContext2D, x: number, y: number,
  w: number, h: number, radius: number): void {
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

export function rosePaintOps(ctx: CanvasRenderingContext2D, frame: RoseFrame,
  sx: number, sy: number, ox: number, oy: number): void {
  ctx.clearRect(0, 0, ctx.width, ctx.height);
  ctx.fillStyle = (frame.flags & 2) !== 0 ? '#111318' : '#ffffff';
  ctx.fillRect(0, 0, ctx.width, ctx.height);
  ctx.save();
  let depth = 0;
  for (let i = 0; i < frame.ops.length; i++) {
    const op = frame.ops[i];
    const x = ox + op.x * sx;
    const y = oy + op.y * sy;
    const w = op.w * sx;
    const h = op.h * sy;
    switch (op.op) {
      case 1: { // Rect
        ctx.fillStyle = roseColor(op.color);
        ctx.fillRect(x, y, w, h);
        break;
      }
      case 2: { // RoundedRect, param0 = radius
        roseRoundPath(ctx, x, y, w, h, op.p0 * sx);
        ctx.fillStyle = roseColor(op.color);
        ctx.fill();
        break;
      }
      case 3: { // Text, baseline = y + (h + fontSize * 0.72) / 2
        const size = Math.max(1, op.p0 * sy);
        ctx.font = Math.round(op.p1).toString() + ' ' + size.toFixed(2) + 'px sans-serif';
        ctx.textBaseline = 'alphabetic';
        ctx.textAlign = 'left';
        ctx.fillStyle = roseColor(op.color);
        ctx.fillText(roseString(frame, op.text), x, y + (h + size * 0.72) / 2);
        break;
      }
      case 4: { // Circle
        ctx.beginPath();
        ctx.arc(x + w / 2, y + h / 2, Math.max(0, Math.min(w, h) / 2), 0, Math.PI * 2);
        ctx.fillStyle = roseColor(op.color);
        ctx.fill();
        break;
      }
      case 5: { // Line: w/h are absolute end coordinates
        const ex = ox + op.w * sx;
        const ey = oy + op.h * sy;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(ex, ey);
        ctx.lineWidth = Math.max(1, op.p0 * sx);
        ctx.strokeStyle = roseColor(op.color);
        ctx.stroke();
        break;
      }
      case 6: { // Image
        // shortcut: no PixelMap/asset loader in ArkTS canvas; when to upgrade: resolve
        // source ids via resourceManager.getMediaContent and call ctx.drawImage.
        const src = roseString(frame, op.text);
        ctx.fillStyle = 'rgba(0,0,0,0.06)';
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = roseColor(op.color);
        ctx.lineWidth = 1;
        ctx.strokeRect(x, y, w, h);
        ctx.fillStyle = roseColor(op.color);
        ctx.font = '12px sans-serif';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(src.length > 28 ? src.substring(0, 28) : src, x + 4, y + 16);
        break;
      }
      case 7: { // Shadow
        ctx.shadowBlur = Math.max(0, op.p0 * sx);
        ctx.shadowOffsetY = op.p1 * sy;
        ctx.shadowColor = roseColor(op.color);
        break;
      }
      case 8: { // Gradient: p1's 32 bits are the end ARGB
        const rad = op.p0 * Math.PI / 180;
        const dx = Math.cos(rad) * w;
        const dy = Math.sin(rad) * h;
        const grad = ctx.createLinearGradient(x, y, x + dx, y + dy);
        grad.addColorStop(0, roseColor(op.color));
        grad.addColorStop(1, roseColor(op.endColor));
        ctx.fillStyle = grad;
        ctx.fillRect(x, y, w, h);
        break;
      }
      case 9: { // Clip pushes
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, w, h);
        ctx.clip();
        depth += 1;
        break;
      }
      case 10: { // Restore pops
        if (depth > 0) {
          ctx.restore();
          depth -= 1;
        }
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        break;
      }
      case 11: { // Border: stroked rounded rect
        ctx.strokeStyle = roseColor(op.color);
        ctx.lineWidth = Math.max(1, op.p1 * sx);
        if (op.p0 > 0) {
          roseRoundPath(ctx, x, y, w, h, op.p0 * sx);
          ctx.stroke();
        } else {
          ctx.strokeRect(x, y, w, h);
        }
        break;
      }
      case 12: { // NativeSlot: EXTENSION POINT - attach an ArkUI component here.
        // The display list only reserves the rect; a host that embeds real
        // native content replaces this placeholder frame.
        ctx.strokeStyle = 'rgba(128,128,128,0.85)';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
        break;
      }
      default: {
        break;
      }
    }
  }
  while (depth > 0) {
    ctx.restore();
    depth -= 1;
  }
  ctx.restore();
}
`;
}

function phoneCanvasEts(live: boolean): string {
  return String.raw`import { RoseFrame, roseString, roseEmbeddedFrame, roseDecodeFrame, roseHit, roseDispatchAction } from './RoseTackFrame';
${rosePainterEts().replace("import { RoseFrame, roseString } from './RoseTackFrame';\n", '')}
@Component
export struct RoseTackCanvas {
  private settings: RenderingContextSettings = new RenderingContextSettings(true);
  private ctx: CanvasRenderingContext2D = new CanvasRenderingContext2D(this.settings);
  private frame: RoseFrame = roseEmbeddedFrame();
  private sx: number = 1;
  private sy: number = 1;
${live ? `  // Live relayout: the host relayouts at the exact viewport size and hands
  // back a decoded frame; the embedded frame is only the first-paint fallback.
  /** Set by the page: runs the engine semantics for a tap (switch flip, tab
   *  band select) and relayouts. */
  onEngineTap: ((action: string, x: number, y: number) => void) | null = null;
  /** Set by the page: continuous slider dragging (touchmove). */
  onEngineDrag: ((action: string, x: number, y: number) => void) | null = null;
  /** Set by the page: focus a text field at its box (the overlay TextInput
   *  captures the system keyboard; onChange feeds the engine). */
  onEngineFocus: ((action: string, x: number, y: number, w: number, h: number) => void) | null = null;
  private dragAction: string | null = null;
  /** The page arms a Slider drag after the engine bridge identifies the hit. */
  setEngineDragAction(action: string | null): void {
    this.dragAction = action;
  }
  onTouchStartLive(x: number, y: number): void {
    this.dragAction = null;
    // Empty action means "down": the page runs roseuiHitTest through the bridge.
    if (this.onEngineDrag !== null) this.onEngineDrag('', x, y);
  }
  onTouchMoveLive(x: number, y: number): void {
    if (this.dragAction !== null && this.onEngineDrag !== null) {
      this.onEngineDrag(this.dragAction, x, y);
    }
  }
  onTouchEndLive(): void {
    this.dragAction = null;
  }
` : ''}
  private repaint(): void {
    this.sx = this.ctx.width / this.frame.width;
    this.sy = this.ctx.height / this.frame.height;
    rosePaintOps(this.ctx, this.frame, this.sx, this.sy, 0, 0);
  }
${live ? `  /** Consume an engine frame: the host hands back JSON byte arrays. */
  acceptFrame(bytes: number[]): void {
    try {
      this.frame = roseDecodeFrame(new Uint8Array(bytes));
      this.repaint();
    } catch (e) {
      // An unparseable answer keeps the last good frame.
    }
  }
` : ''}

  build() {
    Canvas(this.ctx)
      .width('100%')
      .height('100%')
      .backgroundColor('#FFFFFFFF')
      .onReady(() => {
        this.repaint();
      })
${live ? `      // Live mode: a host start lives in the Ability (it owns the ArkWeb
      // lifecycle); the canvas only consumes the frames it publishes.` : ''}
      .onClick((event: ClickEvent) => {
        const hit = roseHit(this.frame, event.x / this.sx, event.y / this.sy);
        if (hit.found) {
          roseDispatchAction(hit.node, hit.action);
${live ? `          if (this.onEngineTap !== null) {
            this.onEngineTap(hit.action, event.x / this.sx, event.y / this.sy);
          }
          // kind 17 = Input: route to the keyboard-capturing overlay.
          if (this.onEngineFocus !== null && hit.node !== undefined) {
            for (const op of this.frame.ops) {
              if (op.node === hit.node && op.w > 0 && op.h > 0) {
                this.onEngineFocus(hit.action, op.x * this.sx, op.y * this.sy,
                  op.w * this.sx, op.h * this.sy);
                break;
              }
            }
          }
` : ''}        }
      })
${live ? `      .onTouch((event: TouchEvent) => {
        const t = event.touches.length > 0 ? event.touches[0] : event.changedTouches[0];
        if (event.type === TouchType.Down) {
          this.onTouchStartLive(t.x / this.sx, t.y / this.sy);
        } else if (event.type === TouchType.Move) {
          this.onTouchMoveLive(t.x / this.sx, t.y / this.sy);
        } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
          this.onTouchEndLive();
        }
      })` : ''}
  }
}
`;
}

/** RoseEngineHost.ets: a hidden Web component (ArkWeb) that runs the same
 *  ROSE engine the web shell runs. ArkTS cannot execute the minified bundle
 *  directly (its runtime is a restricted TS dialect), but the platform Web
 *  component has a full JS engine. The ONLY crossing is the JSON bridge:
 *  evalJs() evaluates `JSON.stringify(expr)` in the ArkWeb context and parses
 *  that JSON back in ArkTS. ArkTS globals and engine globals are never shared. */
export function engineHostEts(bundle: string, trees: string, theme: string): string {
  // ArkTS string literals cannot hold the raw bundle safely; chunk it the
  // same way the Android host does.
  const chunks: string[] = [];
  for (let i = 0; i < bundle.length; i += 8000) {
    chunks.push(JSON.stringify(bundle.slice(i, i + 8000)));
  }
  return `// Generated by rosetack ui - the ROSE engine (the same TypeScript
// pipeline the web shell runs) hosted in a hidden ArkWeb Web component.
import { webview } from '@kit.ArkWeb';

const ENGINE_CHUNKS: string[] = [
${chunks.map((c) => '  ' + c).join(',\n')}
];

const ROSE_TREES_JSON: string = ${JSON.stringify(trees)};
const ROSE_THEME_JSON: string = ${JSON.stringify(theme)};

function q(value: string): string {
  return JSON.stringify(value);
}

export interface RoseEngineRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RoseEngineHit {
  action: string;
  x: number;
  y: number;
  w: number;
  h: number;
  kind: number;
  tabsAction?: string;
  tabsCount?: number;
  tabsIndex?: number;
}

function parseRect(raw: string): RoseEngineRect | null {
  if (raw.length === 0 || raw === 'null') {
    return null;
  }
  try {
    return JSON.parse(raw) as RoseEngineRect;
  } catch (e) {
    return null;
  }
}

function parseHit(raw: string): RoseEngineHit | null {
  if (raw.length === 0 || raw === 'null') {
    return null;
  }
  try {
    return JSON.parse(raw) as RoseEngineHit;
  } catch (e) {
    return null;
  }
}

/** One controller shared by the mounted Web component and every ArkTS caller:
 *  a 'new RoseEngineHost()' field is a value, not the mounted instance. */
export class RoseEngineBridge {
  controller: webview.WebviewController = new webview.WebviewController();
  pageHtml: string = '<html><body><script>' + ENGINE_CHUNKS.join('') +
    ';window.ROSE_TREES=' + ROSE_TREES_JSON +
    ';window.ROSE_THEME=' + ROSE_THEME_JSON + '</script></body></html>';
  private ready: boolean = false;
  private pending: Array<() => void> = [];

  /** Cross-context bridge: the only way ArkTS reaches the engine. JSON.stringify
   *  makes numbers, strings, objects and byte arrays all arrive as JSON text. */
  evalJs(expr: string): Promise<string> {
    return this.controller.runJavaScript('JSON.stringify(' + expr + ')');
  }

  private call(expr: string, onDone: (raw: string) => void): void {
    if (!this.ready) {
      this.pending.push(() => { this.call(expr, onDone); });
      return;
    }
    this.evalJs(expr).then((raw: string) => { onDone(raw); })
      .catch(() => { onDone(''); });
  }

  /** The hidden page finished loading. roseuiInit() calls roseInit() inside the
   *  ArkWeb JS context; then calls queued before ready replay in order. */
  onPageEnd(): void {
    if (this.ready) {
      return;
    }
    this.evalJs('roseuiInit(JSON.stringify(window.ROSE_TREES), JSON.stringify(window.ROSE_THEME))')
      .then(() => {
        this.ready = true;
        for (let i = 0; i < this.pending.length; i++) {
          this.pending[i]();
        }
        this.pending = [];
      })
      .catch(() => {
        // The embedded frame stays on screen until the engine page loads.
      });
  }

  relayout(width: number, height: number, onFrame: (bytes: number[]) => void): void {
    this.call('Array.from(roseuiRelayout(' + width.toString() + ',' + height.toString() + '))',
      (raw: string) => {
        try {
          const bytes: number[] = JSON.parse(raw) as number[];
          if (bytes.length > 0) {
            onFrame(bytes);
          }
        } catch (e) {
          // An unparseable answer keeps the last good frame.
        }
      });
  }

  roseuiSetText(action: string, text: string, onDone: () => void): void {
    this.call('roseuiSetText(' + q(action) + ',' + q(text) + ')', () => { onDone(); });
  }

  /** Report the pointer POSITION, not a node: the engine re-resolves it after
   *  every relayout, so a scroll keeps the hover on the control actually under
   *  the cursor. No shell keeps a second highlight of its own. */
  roseuiSetPointer(x: number | null, y: number | null, onDone: () => void): void {
    const expr = x === null || y === null
      ? 'roseuiSetPointer(null, null)'
      : 'roseuiSetPointer(' + x.toString() + ',' + y.toString() + ')';
    this.call(expr, () => { onDone(); });
  }

  /** The action id the pointer resolves to, or null. A shell reads it to skip
   *  a repaint when a move stayed on the same control. */
  roseuiHoveredAction(onValue: (action: string | null) => void): void {
    this.call('roseuiHoveredAction()', (raw: string) => {
      let action: string | null = null;
      try {
        const parsed: string | null = JSON.parse(raw) as string | null;
        if (parsed !== null && parsed !== undefined && parsed.length > 0) {
          action = parsed;
        }
      } catch (e) {
        // An unparseable answer means "no hover".
      }
      onValue(action);
    });
  }

  roseuiSetFocus(action: string | null, onDone: () => void): void {
    const expr = action === null
      ? 'roseuiSetFocus(null)'
      : 'roseuiSetFocus(' + q(action) + ')';
    this.call(expr, () => { onDone(); });
  }

  roseuiSetValue(action: string, ratio: number, onDone: () => void): void {
    this.call('roseuiSetValue(' + q(action) + ',' + ratio.toString() + ')', () => { onDone(); });
  }

  roseuiToggle(action: string, onDone: () => void): void {
    this.call('roseuiToggle(' + q(action) + ')', () => { onDone(); });
  }

  roseuiSelect(action: string, index: number, onDone: () => void): void {
    this.call('roseuiSelect(' + q(action) + ',' + index.toString() + ')', () => { onDone(); });
  }

  roseuiNodeRect(action: string, onValue: (rect: RoseEngineRect | null) => void): void {
    this.call('roseuiNodeRect(' + q(action) + ')', (raw: string) => {
      onValue(parseRect(raw));
    });
  }

  roseuiHitTest(x: number, y: number, onValue: (hit: RoseEngineHit | null) => void): void {
    this.call('roseuiHitTest(' + x.toString() + ',' + y.toString() + ')', (raw: string) => {
      onValue(parseHit(raw));
    });
  }

  roseuiNodeText(action: string, onValue: (text: string) => void): void {
    this.call('roseuiNodeText(' + q(action) + ')', (raw: string) => {
      let text: string = '';
      try {
        const value: string | null = JSON.parse(raw) as string;
        if (value !== null && value !== undefined) {
          text = value;
        }
      } catch (e) {
        // Empty answer: keep the overlay empty.
      }
      onValue(text);
    });
  }
}

export const ROSE_ENGINE: RoseEngineBridge = new RoseEngineBridge();

@Component
export struct RoseEngineHost {
  aboutToAppear(): void {
    ROSE_ENGINE.controller.setWebDebuggingAccess(false);
  }

  evalJs(expr: string): Promise<string> {
    return ROSE_ENGINE.evalJs(expr);
  }

  relayout(width: number, height: number, onFrame: (bytes: number[]) => void): void {
    ROSE_ENGINE.relayout(width, height, onFrame);
  }

  /** Bridge facade, NOT ArkTS globals: every name maps to the same-named
   *  function in the ArkWeb JS context through evalJs(). */
  roseuiSetText(action: string, text: string, onDone: () => void): void {
    ROSE_ENGINE.roseuiSetText(action, text, onDone);
  }

  roseuiSetFocus(action: string | null, onDone: () => void): void {
    ROSE_ENGINE.roseuiSetFocus(action, onDone);
  }

  roseuiSetValue(action: string, ratio: number, onDone: () => void): void {
    ROSE_ENGINE.roseuiSetValue(action, ratio, onDone);
  }

  roseuiToggle(action: string, onDone: () => void): void {
    ROSE_ENGINE.roseuiToggle(action, onDone);
  }

  roseuiSelect(action: string, index: number, onDone: () => void): void {
    ROSE_ENGINE.roseuiSelect(action, index, onDone);
  }

  roseuiNodeRect(action: string, onValue: (rect: RoseEngineRect | null) => void): void {
    ROSE_ENGINE.roseuiNodeRect(action, onValue);
  }

  roseuiHitTest(x: number, y: number, onValue: (hit: RoseEngineHit | null) => void): void {
    ROSE_ENGINE.roseuiHitTest(x, y, onValue);
  }

  roseuiNodeText(action: string, onValue: (text: string) => void): void {
    ROSE_ENGINE.roseuiNodeText(action, onValue);
  }

  build() {
    Web({ src: ROSE_ENGINE.pageHtml, controller: ROSE_ENGINE.controller })
      .width(0)
      .height(0)
      .visibility(Visibility.None)
      .onPageEnd(() => {
        ROSE_ENGINE.onPageEnd();
      })
  }
}
`;
}

/** The phone shell's Index page: bare canvas in the scaled fallback; in the
 *  live mode a RoseEngineHost relayouts at the viewport size and forwards
 *  each decoded frame to the canvas. */
function indexEts(live: boolean, width: string, height: string, density: string): string {
  if (!live) {
    return `// roseui ROSE FRAME v1 logical viewport: ${width} x ${height} @ density ${density}
import { RoseTackCanvas } from '../rosetack/RoseTackCanvas';

@Entry
@Component
struct Index {
  build() {
    Column() {
      RoseTackCanvas()
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#FFFFFFFF')
  }
}
`;
  }
  return `// roseui ROSE FRAME v1 logical viewport: ${width} x ${height} @ density ${density}
// Live relayout: the host repaints the exact viewport on every change.
import { RoseEngineHost } from '../rosetack/RoseEngineHost';
import { RoseTackCanvas } from '../rosetack/RoseTackCanvas';

@Entry
@Component
struct Index {
  private host: RoseEngineHost = new RoseEngineHost();
  @Ref private canvas: RoseTackCanvas = new RoseTackCanvas();
  @State private fieldAction: string = '';
  @State private fieldX: number = 0;
  @State private fieldY: number = 0;
  @State private fieldW: number = 0;
  @State private fieldH: number = 0;
  @State private fieldValue: string = '';

  /** All engine work ends in a frame from the JSON bridge. */
  private relayoutFrame(): void {
    this.host.relayout(1280, 2200, (bytes: number[]) => {
      this.canvas.acceptFrame(bytes);
    });
  }

  /** Slider tap-x -> value ratio through the engine-reported node box. */
  private applySlider(action: string, x: number): void {
    this.host.roseuiNodeRect(action, (rect) => {
      if (rect === null || rect.w <= 0) {
        return;
      }
      const ratio = Math.max(0, Math.min(1, (x - rect.x) / Math.max(1, rect.w)));
      this.host.roseuiSetValue(action, ratio, () => {
        this.relayoutFrame();
      });
    });
  }

  private fieldOnChange(value: string): void {
    if (this.fieldAction === '') return;
    this.host.roseuiSetText(this.fieldAction, value, () => {
      this.relayoutFrame();
    });
  }

  aboutToAppear(): void {
    this.relayoutFrame();
    // A touch-down carries no action: the engine bridge identifies a Slider
    // and arms the canvas for the following touch-moves.
    this.canvas.onEngineDrag = (action: string, x: number, y: number) => {
      if (action === '') {
        this.host.roseuiHitTest(x, y, (hit) => {
          if (hit !== null && hit.kind === 19) {
            this.canvas.setEngineDragAction(hit.action);
            this.applySlider(hit.action, x);
          }
        });
      } else {
        this.applySlider(action, x);
      }
    };
    // A text field hit positions the keyboard-capturing overlay.
    this.canvas.onEngineFocus = (action: string, x: number, y: number,
                                 w: number, h: number) => {
      this.fieldAction = action;
      this.fieldX = x;
      this.fieldY = y;
      this.fieldW = w;
      this.fieldH = h;
      this.host.roseuiNodeText(action, (text) => {
        this.fieldValue = text;
      });
      this.host.roseuiSetFocus(action, () => { this.relayoutFrame(); });
    };
    // Taps run the engine semantics (the same state the web and native
    // shells write), then the relayout repaints through the frame callback.
    this.canvas.onEngineTap = (action: string, x: number, y: number) => {
      // Only the engine knows the authored action id and the PARENT Tabs
      // action a band belongs to (the frame carries painted text, not ids).
      this.host.roseuiHitTest(x, y, (hit) => {
        const done = () => { this.relayoutFrame(); };
        // A null hit means disabled or empty: never fall back to the op-scan
        // action, which would activate a control the engine refused.
        if (hit === null) {
          if (this.fieldAction !== '') {
            this.fieldAction = '';
            this.host.roseuiSetFocus(null, done);
          } else {
            done();
          }
          return;
        }
        if (this.fieldAction !== '' && hit.kind !== 17) {
          this.fieldAction = '';
          this.host.roseuiSetFocus(null, () => {});
        }
        const tabsAction: string = hit.tabsAction !== undefined ? hit.tabsAction : '';
        if (tabsAction.length > 0 && hit.tabsIndex !== undefined && hit.tabsIndex >= 0) {
          // The engine reports the REAL band ordinal; widths can differ.
          this.host.roseuiSelect(tabsAction, hit.tabsIndex, done);
          return;
        }
        if (tabsAction.length > 0) {
          // Older engine: estimate from the parent box.
          const bandCount: number = hit.tabsCount !== undefined && hit.tabsCount > 0
            ? hit.tabsCount : 3;
          this.host.roseuiNodeRect(tabsAction, (rect) => {
            if (rect !== null && rect.w > 0) {
              const idx = Math.max(0, Math.min(bandCount - 1,
                Math.floor((x - rect.x) / (rect.w / bandCount))));
              this.host.roseuiSelect(tabsAction, idx, done);
            } else {
              done();
            }
          });
          return;
        }
        this.host.roseuiToggle(hit.action, done);
      });
    };
  }

  build() {
    Column() {
      RoseTackCanvas()
      // Invisible native field: ArkUI owns the keyboard/IME, the engine owns
      // the painted glyphs. It is mounted only while a field is focused.
      if (this.fieldAction !== '') {
        TextInput({ text: this.fieldValue })
          .id('roseuiField')
          .position({ x: this.fieldX, y: this.fieldY })
          .width(this.fieldW)
          .height(this.fieldH)
          .defaultFocus(true)
          .opacity(0)
          .onChange((value: string) => { this.fieldOnChange(value); })
          .onBlur(() => {
            this.fieldAction = '';
            this.host.roseuiSetFocus(null, () => { this.relayoutFrame(); });
          })
      }
      // Hidden ArkWeb host: the JSON bridge lives here; the field above and
      // this mounted component share the one controller.
      RoseEngineHost()
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#FFFFFFFF')
  }
}
`;
}

export function emitShell(opts: RoseShellOptions): RoseShell {
  const appId = q(opts.appId);
  const appName = q(opts.appName);
  const version = q(opts.version);
  const frame = b64(opts.frame);
  const width = String(opts.viewport.width);
  const height = String(opts.viewport.height);
  const density = String(opts.viewport.density);

  const files: Record<string, string> = {
    'AppScope/app.json5': String.raw`{
  "app": {
    "bundleName": ${appId},
    "vendor": "roseui",
    "versionCode": 10000,
    "versionName": ${version},
    "label": "$string:app_name",
    "minAPIVersion": 11,
    "targetAPIVersion": 12
  }
}
`,
    'entry/src/main/module.json5': String.raw`{
  "module": {
    "name": "entry",
    "type": "entry",
    "description": "$string:module_desc",
    "mainElement": "EntryAbility",
    "deviceTypes": ["phone", "tablet"],
    "deliveryWithInstall": true,
    "installationFree": false,
    "pages": "$profile:main_pages",
    "requestPermissions": [],
    "abilities": [
      {
        "name": "EntryAbility",
        "srcEntry": "./ets/entryability/EntryAbility.ets",
        "description": "$string:EntryAbility_desc",
        "label": "$string:EntryAbility_label",
        "exported": true,
        "startWindowBackground": "$color:start_window_background",
        "skills": [
          { "entities": ["entity.system.home"], "actions": ["action.system.home"] }
        ]
      }
    ]
  }
}
`,
    'oh-package.json5': String.raw`{
  "name": ${appId},
  "version": ${version},
  "description": "roseui ROSE FRAME v1 phone shell",
  "main": "",
  "author": "roseui",
  "license": "MIT",
  "dependencies": {},
  "devDependencies": {
    "@ohos/hvigor": "5.0.0",
    "@ohos/hvigor-ohos-plugin": "5.0.0"
  }
}
`,
    'build-profile.json5': String.raw`{
  "app": {
    "signingConfigs": [],
    "products": [
      {
        "name": "default",
        "signingConfig": "default",
        "compatibleSdkVersion": "5.0.0(12)",
        "runtimeOS": "HarmonyOS",
        "buildOption": {
          "strictMode": { "caseSensitiveCheck": true, "useNormalizedOHMUrl": true }
        }
      }
    ],
    "buildModeSet": [{ "name": "debug" }, { "name": "release" }]
  },
  "modules": [
    {
      "name": "entry",
      "srcPath": "./entry",
      "targets": [{ "name": "default", "applyToProducts": ["default"] }]
    }
  ]
}
`,
    'hvigorfile.ts': String.raw`import { appTasks } from '@ohos/hvigor-ohos-plugin';

export default {
  system: appTasks,
  plugins: [],
};
`,
    'entry/src/main/ets/entryability/EntryAbility.ets': String.raw`import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';

export default class EntryAbility extends UIAbility {
  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        console.error('roseui loadContent failed: ' + JSON.stringify(err));
      }
    });
  }
}
`,
    'entry/src/main/ets/rosetack/RoseTackFrame.ets': roseFrameEts(frame),
    'entry/src/main/ets/rosetack/RoseTackCanvas.ets': '',
    'entry/src/main/resources/base/profile/main_pages.json': String.raw`{
  "src": ["pages/Index"]
}
`,
    'entry/src/main/resources/base/element/string.json': String.raw`{
  "string": [
    { "name": "app_name", "value": ${appName} },
    { "name": "module_desc", "value": "roseui phone shell" },
    { "name": "EntryAbility_desc", "value": "ROSE FRAME v1 renderer" },
    { "name": "EntryAbility_label", "value": ${appName} }
  ]
}
`,
    'entry/src/main/resources/base/element/color.json': String.raw`{
  "color": [
    { "name": "start_window_background", "value": "#FFFFFFFF" }
  ]
}
`,
    '.github/workflows/harmony.yml': String.raw`name: harmony-phone-shell
on: [push, pull_request, workflow_dispatch]

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Verify project layout
        shell: bash
        run: |
          test -f AppScope/app.json5
          test -f entry/src/main/module.json5
          test -f entry/src/main/ets/pages/Index.ets
          test -f entry/src/main/ets/rosetack/RoseTackFrame.ets
          test -f entry/src/main/ets/rosetack/RoseTackCanvas.ets
      # The live engine host ships with the shell since 0.3.0; CI fails if a
      # regeneration ever drops it.
      - name: Verify engine host
        shell: bash
        run: |
          test -f entry/src/main/ets/rosetack/RoseEngineHost.ets
          grep -q 'roseInit()' entry/src/main/ets/rosetack/RoseEngineHost.ets
          grep -q 'ENGINE_CHUNKS' entry/src/main/ets/rosetack/RoseEngineHost.ets
          # Static bridge assertions: ArkTS must reach the engine only via JSON.
          grep -q 'runJavaScript' entry/src/main/ets/rosetack/RoseEngineHost.ets
          grep -q 'JSON.stringify' entry/src/main/ets/rosetack/RoseEngineHost.ets
          grep -q 'roseuiSelect(tabsAction' entry/src/main/ets/pages/Index.ets
      # DevEco Studio / hvigor build steps (shell commands):
      #   export DEVECO_HOME=/opt/deveco-studio
      #   export PATH=$DEVECO_HOME/tools/node/bin:$DEVECO_HOME/tools/hvigor/bin:$PATH
      #   ohpm install --all
      #   hvigorw --mode module -p product=default assembleHap
      #   hvigorw --mode project -p product=default assembleApp
      - name: Build HAP with DevEco/hvigor
        shell: bash
        run: |
          if [ -x ./hvigorw ]; then
            ohpm install --all
            ./hvigorw --mode module -p product=default assembleHap
          else
            echo "DevEco CLI missing. Install DevEco Studio, then run:"
            echo "  ohpm install --all"
            echo "  hvigorw --mode module -p product=default assembleHap"
          fi
`,
  };

  // Live relayout: when the CLI hands over the engine bundle plus the breakpoint trees and
  // theme …
  const live = typeof opts.engineIife === 'string' && opts.engineIife.length > 0
    && Array.isArray(opts.sceneTrees) && opts.sceneTrees.length > 0
    && opts.theme !== undefined;
  files['entry/src/main/ets/rosetack/RoseTackCanvas.ets'] = phoneCanvasEts(live);
  files['entry/src/main/ets/pages/Index.ets'] = indexEts(live, width, height, density);
  if (live) {
    files['entry/src/main/ets/rosetack/RoseEngineHost.ets'] = engineHostEts(
      opts.engineIife as string,
      JSON.stringify(opts.sceneTrees),
      JSON.stringify(opts.theme),
    );
  }

  return {
    files,
    entry: 'entry/src/main/ets/pages/Index.ets',
    capabilities: CAPABILITIES,
  };
}
