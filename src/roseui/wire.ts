/**
 * ROSE FRAME v1 wire codec. Little-endian, fixed-width; a shell needs only a
 * byte reader. encode is byte-deterministic and never reads dl.hash, so there
 * is no circular dependency with decode's self-verifying sha256.
 *
 * The sha256 helpers live in hash.ts (node:crypto) so this module stays
 * browser-safe: a browser engine encodes frames without hashing them.
 */
import {
  ROSE_MAGIC, ROSE_WIRE_VERSION, ROSE_HEADER_BYTES, ROSE_OP_BYTES, OP, NO_STRING,
} from './contract.js';
import type { RoseDisplayList } from './contract.js';

// Created lazily: in embedders without the Encoding API (JavaScriptCore, some mini-program
// runtimes) the host installs TextEncoder/TextDecoder before the first encode/decode call …
let TE: TextEncoder | null = null;
let TD: TextDecoder | null = null;
const encoder = (): TextEncoder => (TE ??= new TextEncoder());
const decoder = (): TextDecoder => (TD ??= new TextDecoder('utf-8', { fatal: true }));

/** Raw-bit view of a Float32Array's bytes (no numeric conversion). */
function u32View(f: Float32Array): Uint32Array {
  return new Uint32Array(f.buffer, f.byteOffset, f.length);
}

function encodedStrings(strings: readonly string[]): Uint8Array[] {
  const out: Uint8Array[] = new Array(strings.length);
  for (let i = 0; i < strings.length; i++) out[i] = encoder().encode(strings[i]);
  return out;
}

export function frameBytes(dl: RoseDisplayList): number {
  const strs = encodedStrings(dl.strings);
  let table = 0;
  for (let i = 0; i < strs.length; i++) table += 4 + strs[i].length;
  return ROSE_HEADER_BYTES + dl.count * ROSE_OP_BYTES + table;
}

export function encodeDisplayList(dl: RoseDisplayList): Uint8Array {
  if (!Number.isFinite(dl.width) || dl.width <= 0 || !Number.isFinite(dl.height) || dl.height <= 0)
    throw new Error(`ROSE frame: invalid viewport ${dl.width}x${dl.height}`);
  if (!Number.isInteger(dl.count) || dl.count < 0)
    throw new Error(`ROSE frame: invalid op count ${dl.count}`);
  const arrays: readonly [string, number, number][] = [
    ['op', dl.op.length, dl.count],
    ['node', dl.node.length, dl.count],
    ['rect', dl.rect.length, dl.count * 4],
    ['color', dl.color.length, dl.count],
    ['param0', dl.param0.length, dl.count],
    ['param1', dl.param1.length, dl.count],
    ['text', dl.text.length, dl.count],
  ];
  for (const [name, length, needed] of arrays) {
    if (length < needed)
      throw new Error(`ROSE frame: ${name} array has ${length} entries, needs ${needed}`);
  }
  const strs = encodedStrings(dl.strings);
  let table = 0;
  for (let i = 0; i < strs.length; i++) table += 4 + strs[i].length;
  const total = ROSE_HEADER_BYTES + dl.count * ROSE_OP_BYTES + table;
  const bytes = new Uint8Array(total);
  const dv = new DataView(bytes.buffer);

  // Header. bit0 = string table present; bit1 passes through the display
  // list's dark-theme flag (dl.flags & 2). Op colors are already resolved,
  // so shells use this bit only for their own chrome.
  dv.setUint32(0, ROSE_MAGIC, true);
  dv.setUint16(4, ROSE_WIRE_VERSION, true);
  dv.setUint16(6, (dl.strings.length > 0 ? 1 : 0) | (dl.flags & 2), true);
  dv.setFloat32(8, dl.width, true);
  dv.setFloat32(12, dl.height, true);
  dv.setUint32(16, dl.count, true);
  dv.setUint32(20, dl.strings.length, true);
  dv.setUint32(24, 0, true);
  dv.setUint32(28, 0, true);

  const rectU = u32View(dl.rect);
  const p0U = u32View(dl.param0);
  const p1U = u32View(dl.param1);
  for (let o = 0; o < dl.count; o++) {
    const b = ROSE_HEADER_BYTES + o * ROSE_OP_BYTES;
    dv.setUint8(b + 0, dl.op[o]);
    dv.setUint8(b + 1, 0);          // op flags (clip/antialias): DL stores none
    dv.setUint16(b + 2, 0, true);   // reserved
    dv.setUint32(b + 4, dl.node[o], true);
    dv.setUint32(b + 8, rectU[o * 4 + 0], true);
    dv.setUint32(b + 12, rectU[o * 4 + 1], true);
    dv.setUint32(b + 16, rectU[o * 4 + 2], true);
    dv.setUint32(b + 20, rectU[o * 4 + 3], true);
    dv.setUint32(b + 24, dl.color[o], true);
    dv.setUint32(b + 28, p0U[o], true);
    dv.setUint32(b + 32, p1U[o], true);  // raw bits: Gradient end-ARGB bit-cast
    dv.setUint32(b + 36, dl.text[o], true);
  }

  let off = ROSE_HEADER_BYTES + dl.count * ROSE_OP_BYTES;
  for (let i = 0; i < strs.length; i++) {
    dv.setUint32(off, strs[i].length, true);
    off += 4;
    bytes.set(strs[i], off);
    off += strs[i].length;
  }
  return bytes;
}

export function decodeDisplayList(bytes: Uint8Array): RoseDisplayList {
  if (bytes.byteLength < ROSE_HEADER_BYTES)
    throw new Error(`ROSE frame: buffer too short (${bytes.byteLength} < ${ROSE_HEADER_BYTES} byte header)`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== ROSE_MAGIC)
    throw new Error(`ROSE frame: bad magic 0x${magic.toString(16)} (expected 0x${ROSE_MAGIC.toString(16)})`);
  const version = dv.getUint16(4, true);
  if (version !== ROSE_WIRE_VERSION)
    throw new Error(`ROSE frame: unsupported version ${version} (expected ${ROSE_WIRE_VERSION})`);
  const flags = dv.getUint16(6, true);
  if ((flags & ~3) !== 0)
    throw new Error(`ROSE frame: undefined header flags 0x${flags.toString(16)}`);
  if (dv.getUint32(24, true) !== 0 || dv.getUint32(28, true) !== 0)
    throw new Error('ROSE frame: reserved header words must be zero');
  const width = dv.getFloat32(8, true);
  const height = dv.getFloat32(12, true);
  // Every shell refuses a non-positive or NaN viewport. The core decoder is the shared
  // contract: reject it here too, before an invalid frame can be hashed, cached …
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0)
    throw new Error(`ROSE frame: invalid viewport ${width}x${height}`);
  const opCount = dv.getUint32(16, true);
  const stringCount = dv.getUint32(20, true);

  // Validate by division, never multiplication: opCount and stringCount are hostile
  // uint32s, and a fixed-width host can wrap the product before the comparison,
  // letting an impossible count reach the allocations below.
  if (opCount > Math.floor((bytes.byteLength - ROSE_HEADER_BYTES) / ROSE_OP_BYTES))
    throw new Error(`ROSE frame: ${opCount} ops overrun buffer (${bytes.byteLength} bytes)`);
  const remaining = bytes.byteLength - ROSE_HEADER_BYTES - opCount * ROSE_OP_BYTES;
  // Every string needs at least its 4-byte length prefix; check before any big alloc.
  if (stringCount > remaining / 4)
    throw new Error(`ROSE frame: ${stringCount} strings overrun buffer`);
  const opsEnd = bytes.byteLength - remaining;

  const op = new Uint8Array(opCount);
  const node = new Uint32Array(opCount);
  const rect = new Float32Array(opCount * 4);
  const color = new Uint32Array(opCount);
  const param0 = new Float32Array(opCount);
  const param1 = new Float32Array(opCount);
  const text = new Uint32Array(opCount);
  const rectU = new Uint32Array(rect.buffer);
  const p0U = new Uint32Array(param0.buffer);
  const p1U = new Uint32Array(param1.buffer);
  for (let o = 0; o < opCount; o++) {
    const b = ROSE_HEADER_BYTES + o * ROSE_OP_BYTES;
    op[o] = dv.getUint8(b + 0);
    // Every op record is fixed-width, so an opcode this decoder does not know
    // yet is still structurally decodable: keep it (painters ignore unknown
    // codes) instead of rejecting the whole frame. 0 stays invalid.
    if (op[o] === 0)
      throw new Error(`ROSE frame: unknown opcode 0 at op ${o}`);
    if (dv.getUint16(b + 2, true) !== 0)
      throw new Error(`ROSE frame: op reserved word must be zero at op ${o}`);
    node[o] = dv.getUint32(b + 4, true);
    rectU[o * 4 + 0] = dv.getUint32(b + 8, true);
    rectU[o * 4 + 1] = dv.getUint32(b + 12, true);
    rectU[o * 4 + 2] = dv.getUint32(b + 16, true);
    rectU[o * 4 + 3] = dv.getUint32(b + 20, true);
    color[o] = dv.getUint32(b + 24, true);
    p0U[o] = dv.getUint32(b + 28, true);
    p1U[o] = dv.getUint32(b + 32, true);
    const ti = dv.getUint32(b + 36, true);
    if (ti !== NO_STRING && ti >= stringCount)
      throw new Error(`ROSE frame: string index ${ti} out of range at op ${o} (${stringCount} strings)`);
    text[o] = ti;
  }

  const strings: string[] = new Array(stringCount);
  let off = opsEnd;
  for (let s = 0; s < stringCount; s++) {
    if (off + 4 > bytes.byteLength)
      throw new Error(`ROSE frame: truncated length prefix for string ${s}`);
    const len = dv.getUint32(off, true);
    off += 4;
    if (off + len > bytes.byteLength)
      throw new Error(`ROSE frame: truncated payload for string ${s} (${len} bytes)`);
    try {
      strings[s] = decoder().decode(bytes.subarray(off, off + len));
    } catch {
      throw new Error(`ROSE frame: invalid UTF-8 in string ${s}`);
    }
    off += len;
  }
  if (off !== bytes.byteLength)
    throw new Error(`ROSE frame: trailing bytes (consumed ${off} of ${bytes.byteLength})`);

  // The hash is the CALLER's business (node:crypto lives in hash.ts); a
  // browser decodes frames without ever hashing them.
  return {
    count: opCount, op, node, rect, color, param0, param1, text, strings,
    flags, width, height, hash: '',
  };
}

export function opName(op: number): string {
  switch (op) {
    case OP.Rect: return 'Rect';
    case OP.RoundedRect: return 'RoundedRect';
    case OP.Text: return 'Text';
    case OP.Circle: return 'Circle';
    case OP.Line: return 'Line';
    case OP.Image: return 'Image';
    case OP.Shadow: return 'Shadow';
    case OP.Gradient: return 'Gradient';
    case OP.Clip: return 'Clip';
    case OP.Restore: return 'Restore';
    case OP.Border: return 'Border';
    case OP.Native: return 'Native';
    default: return `Unknown(${op})`;
  }
}
