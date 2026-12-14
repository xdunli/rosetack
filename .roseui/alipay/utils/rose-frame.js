// utils/rose-frame.js - ROSE FRAME v1 decoder (Alipay Mini Program).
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
