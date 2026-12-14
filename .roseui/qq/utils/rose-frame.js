// utils/rose-frame.js - ROSE FRAME v1 decoder (QQ Mini Program).
// Manual little-endian byte reads, no platform byte helpers. Base64 sextets
// come from charCode arithmetic (not a lookup table); binary32 is a
// Float32Array/Uint32Array bit-cast; UTF-8 is decoded by hand into code units.
var MAGIC = 0x524f5345;
var HEADER_BYTES = 32;
var OP_BYTES = 40;
var NO_STRING = 0xffffffff;
var OP = {
  Rect: 1, RoundedRect: 2, Text: 3, Circle: 4, Line: 5, Image: 6,
  Shadow: 7, Gradient: 8, Clip: 9, Restore: 10, Border: 11, Native: 12
};

function sextet(ch) {
  var c = ch.charCodeAt(0);
  if (c >= 65 && c <= 90) { return c - 65; }
  if (c >= 97 && c <= 122) { return c - 97 + 26; }
  if (c >= 48 && c <= 57) { return c - 48 + 52; }
  if (c === 43) { return 62; }
  if (c === 47) { return 63; }
  return -1;
}

function base64ToBytes(input) {
  var out = [];
  var acc = 0;
  var bits = 0;
  for (var i = 0; i < input.length; i++) {
    var ch = input.charAt(i);
    if (ch === '=') { break; }
    var v = sextet(ch);
    if (v < 0) { continue; }
    acc = acc * 64 + v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      var divisor = Math.pow(2, bits);
      out.push(Math.floor(acc / divisor) & 0xff);
      acc = acc % divisor;
    }
  }
  return new Uint8Array(out);
}

var BITS = new Uint32Array(1);
var FLOATS = new Float32Array(BITS.buffer);
function f32FromU32(u) {
  BITS[0] = u;
  return FLOATS[0];
}

function u16le(b, o) {
  return (b[o] | (b[o + 1] << 8)) & 0xffff;
}
function u32le(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function f32le(b, o) {
  return f32FromU32(u32le(b, o));
}

function utf8Decode(b, start, end) {
  var units = [];
  var i = start;
  while (i < end) {
    var c = b[i++];
    if (c < 0x80) {
      units.push(c);
    } else if (c < 0xe0) {
      units.push(((c & 0x1f) << 6) | (b[i++] & 0x3f));
    } else if (c < 0xf0) {
      units.push(((c & 0x0f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f));
    } else {
      var cp = ((c & 0x07) << 18) | ((b[i++] & 0x3f) << 12) |
        ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f);
      var scalar = cp - 0x10000;
      units.push(0xd800 + (scalar >> 10));
      units.push(0xdc00 + (scalar & 0x3ff));
    }
  }
  var out = '';
  for (var k = 0; k < units.length; k += 1) {
    out += String.fromCharCode(units[k]);
  }
  return out;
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
      p1: f32FromU32(rawP1),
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

// framesLiteral emits breakpoints in ascending minWidth order, so a reverse
// scan finds the largest qualifying breakpoint first. The minWidth 0 entry
// always qualifies, so a frame is available at every width.
function pickFrame(frames, windowWidth) {
  for (var i = frames.length - 1; i >= 0; i--) {
    if (frames[i].minWidth <= windowWidth) { return frames[i]; }
  }
  return frames[0];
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
