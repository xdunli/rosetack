/**
 * roseui platform shell: Windows / macOS / Linux desktop (Rust + tao + wry).
 *
 * Rust decodes and validates the embedded ROSE FRAME v1 bytes (std only), then
 * emits the op stream into a data: URL document whose canvas decodes that stream
 * and paints every opcode. wry/tao are the only crates.
 */
import { Buffer } from 'node:buffer';
import type { RoseShell, RoseShellOptions } from '../contract.js';

export const CAPABILITIES: readonly string[] = [
  'cross-platform', 'windows', 'macos', 'linux', 'resize', 'dpi-scaling',
  'wry-webview', 'tao-window', 'data-url', 'decoder-v1',
];

function q(value: string): string {
  return JSON.stringify(value);
}

function gh(expr: string): string {
  return '${' + expr + '}';
}

function frameRs(): string {
  return String.raw`//! ROSE FRAME v1 decoder. Pure std: manual little-endian reads, no crates.
pub const NO_STRING: u32 = 0xffff_ffff;
const MAGIC: u32 = 0x524f_5345;
const HEADER: usize = 32;
const OP_BYTES: usize = 40;

#[derive(Clone, Debug)]
pub struct Op {
    pub op: u8,
    pub flags: u8,
    pub node: u32,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub color: u32,
    pub p0: f32,
    pub p1: f32,
    pub end_color: u32,
    pub text: u32,
}

#[derive(Clone, Debug)]
pub struct Frame {
    pub width: f32,
    pub height: f32,
    pub flags: u16,
    pub ops: Vec<Op>,
    pub strings: Vec<String>,
}

fn need(b: &[u8], off: usize, n: usize) -> Result<(), String> {
    match off.checked_add(n) {
        Some(end) if end <= b.len() => Ok(()),
        _ => Err(format!("ROSE: read of {} bytes at {} exceeds {} bytes", n, off, b.len())),
    }
}

pub fn u16le(b: &[u8], off: usize) -> Result<u16, String> {
    need(b, off, 2)?;
    Ok(u16::from_le_bytes([b[off], b[off + 1]]))
}

pub fn u32le(b: &[u8], off: usize) -> Result<u32, String> {
    need(b, off, 4)?;
    Ok(u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]]))
}

/// binary32 LE, read as raw bits then bit-cast - no byteorder crate needed.
pub fn f32le(b: &[u8], off: usize) -> Result<f32, String> {
    Ok(f32::from_bits(u32le(b, off)?))
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for ch in input.chars() {
        if ch == '=' {
            break;
        }
        let v: u32 = match ch {
            'A'..='Z' => ch as u32 - 'A' as u32,
            'a'..='z' => ch as u32 - 'a' as u32 + 26,
            '0'..='9' => ch as u32 - '0' as u32 + 52,
            '+' => 62,
            '/' => 63,
            ' ' | '\n' | '\r' | '\t' => continue,
            _ => return Err(format!("ROSE: bad base64 character {:?}", ch)),
        };
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

pub fn decode(b: &[u8]) -> Result<Frame, String> {
    if b.len() < HEADER {
        return Err("ROSE: header shorter than 32 bytes".to_string());
    }
    if u32le(b, 0)? != MAGIC {
        return Err("ROSE: bad magic".to_string());
    }
    if u16le(b, 4)? != 1 {
        return Err("ROSE: unsupported wire version".to_string());
    }
    let flags = u16le(b, 6)?;
    if (flags & !3u16) != 0 {
        return Err("ROSE: undefined header flags".to_string());
    }
    let width = f32le(b, 8)?;
    let height = f32le(b, 12)?;
    if !(width > 0.0) || !width.is_finite() || !(height > 0.0) || !height.is_finite() {
        return Err("ROSE: invalid viewport".to_string());
    }
    let op_count = u32le(b, 16)?;
    let string_count = u32le(b, 20)?;
    if u32le(b, 24)? != 0 || u32le(b, 28)? != 0 {
        return Err("ROSE: reserved header words must be zero".to_string());
    }
    let ops_end = HEADER
        .checked_add((op_count as usize).checked_mul(OP_BYTES).ok_or("ROSE: op count overflow")?)
        .ok_or("ROSE: op table overflow")?;
    if ops_end > b.len() {
        return Err("ROSE: truncated op table".to_string());
    }
    let mut ops = Vec::with_capacity(op_count as usize);
    for i in 0..op_count as usize {
        let base = HEADER + i * OP_BYTES;
        let op = b[base];
        let op_flags = b[base + 1];
        if u16le(b, base + 2)? != 0 {
            return Err("ROSE: op reserved word must be zero".to_string());
        }
        // Fixed 40-byte records: keep unknown (future) codes; the painter skips them.
        if op < 1 {
            return Err(format!("ROSE: unknown op {}", op));
        }
        let text = u32le(b, base + 36)?;
        if text != NO_STRING && text >= string_count {
            return Err("ROSE: string index out of range".to_string());
        }
        let p1 = f32le(b, base + 32)?;
        ops.push(Op {
            op,
            flags: op_flags,
            node: u32le(b, base + 4)?,
            x: f32le(b, base + 8)?,
            y: f32le(b, base + 12)?,
            w: f32le(b, base + 16)?,
            h: f32le(b, base + 20)?,
            color: u32le(b, base + 24)?,
            p0: f32le(b, base + 28)?,
            p1,
            // Gradient: p1's 32 bits are the end ARGB, bit-cast u32 -> f32.
            end_color: if op == 8 { p1.to_bits() } else { 0 },
            text,
        });
    }
    let mut strings = Vec::with_capacity(string_count as usize);
    let mut pos = ops_end;
    for _ in 0..string_count {
        need(b, pos, 4)?;
        let n = u32le(b, pos)? as usize;
        pos += 4;
        need(b, pos, n)?;
        let s = String::from_utf8(b[pos..pos + n].to_vec())
            .map_err(|e| format!("ROSE: invalid UTF-8 string: {}", e))?;
        strings.push(s);
        pos += n;
    }
    Ok(Frame { width, height, flags, ops, strings })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header() -> Vec<u8> {
        let mut b = vec![0u8; HEADER];
        b[0..4].copy_from_slice(&MAGIC.to_le_bytes());
        b[4..6].copy_from_slice(&1u16.to_le_bytes());
        b[8..12].copy_from_slice(&320f32.to_le_bytes());
        b[12..16].copy_from_slice(&240f32.to_le_bytes());
        b
    }

    #[test]
    fn decodes_empty_frame() {
        let f = decode(&header()).unwrap();
        assert_eq!(f.ops.len(), 0);
        assert_eq!(f.strings.len(), 0);
        assert_eq!(f.width, 320.0);
    }

    #[test]
    fn rejects_bad_magic() {
        let mut b = header();
        b[0] = 0;
        assert!(decode(&b).is_err());
    }

    #[test]
    fn base64_roundtrip() {
        assert_eq!(decode_base64("AAEC/w==").unwrap(), vec![0, 1, 2, 255]);
    }
}
`;
}

/** Rust raw string literal: minified JS and JSON are full of backslashes, and
 *  a raw literal keeps them byte for byte. The delimiter grows until it cannot
 *  appear inside the payload. */
function rustRawLiteral(value: string): string {
  let hashes = '#';
  while (value.includes('"' + hashes)) hashes += '#';
  return 'r' + hashes + '"' + value + '"' + hashes;
}

function paintRs(engineJs: string, treesJson: string, themeJson: string): string {
  // The live prelude is the engine bundle plus the breakpoint trees and the theme, as one
  // Rust literal the document evaluates before its paint script.
  const live = engineJs.length > 0 && treesJson.length > 0 && themeJson.length > 0;
  const prelude = live
    ? engineJs + '\n;globalThis.ROSE_TREES = ' + treesJson
      + ';\n;globalThis.ROSE_THEME = ' + themeJson + ';\n'
    : '';
  const payload = '/// The live prelude: the ROSE engine bundle, its breakpoint trees and the\n'
    + '/// theme. Empty when no engine was handed over, and then the page paints the\n'
    + '/// embedded frame.\n'
    + 'pub const ENGINE_JS: &str = '
    + (prelude === '' ? '""' : rustRawLiteral(prelude)) + ';\n\n';
  const body = paintRsBody();
  // The module doc comment has to be the first thing in the file, so the
  // payload lands after it - not before.
  const docEnd = body.indexOf('\n\n');
  return body.slice(0, docEnd + 2) + payload + body.slice(docEnd + 2);
}

/** The emitter + the document. Split out so the payload constant above reads
 *  as what it is: one literal, then the unchanged op-stream machinery. */
function paintRsBody(): string {
  return String.raw`//! Op-stream emitter for the wry webview canvas painter.
use crate::frame::Frame;

fn num(v: f32) -> String {
    if v.is_finite() {
        format!("{}", v)
    } else {
        "0".to_string()
    }
}

pub fn js_quote(s: &str) -> String {
    let mut out = String::from("'");
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '<' => out.push_str("\\u003C"),
            '>' => out.push_str("\\u003E"),
            '&' => out.push_str("\\u0026"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04X}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

/// Emit every op as a compact numeric record. The webview script decodes these
/// records back into ops and paints them; no DOM/CSS layout is involved.
pub fn to_js(frame: &Frame) -> String {
    let mut out = String::new();
    // let, not const: the live engine replaces the whole frame at runtime.
    out.push_str("let ROSE_W = ");
    out.push_str(&num(frame.width));
    out.push_str(";\nlet ROSE_H = ");
    out.push_str(&num(frame.height));
    out.push_str(";\nlet ROSE_DARK = ");
    out.push_str(if (frame.flags & 2) != 0 { "true" } else { "false" });
    out.push_str(";\nlet ROSE_STRINGS = [");
    for (i, s) in frame.strings.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&js_quote(s));
    }
    out.push_str("];\nlet ROSE_OPS = [\n");
    for (i, op) in frame.ops.iter().enumerate() {
        if i > 0 {
            out.push_str(",\n");
        }
        out.push_str(&format!(
            "[{},{},{},{},{},{},{},{},{},{},{},{}]",
            op.op, op.flags, op.node,
            num(op.x), num(op.y), num(op.w), num(op.h),
            op.color, num(op.p0), num(op.p1), op.end_color, op.text,
        ));
    }
    out.push_str("\n];\n");
    out
}

pub fn document(ops_js: &str, engine_js: &str) -> String {
    let template = r##"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>roseui desktop frame</title>
<style>
  html, body { margin: 0; width: 100%; min-height: 100%; overflow-x: hidden; }
  body { overflow-y: auto; }
  canvas { display: block; }
</style>
</head>
<body>
<canvas id="rose" tabindex="0"></canvas>
<script>
__ROSE_ENGINE__
</script>
<script>
__ROSE_OPS__

// The live engine (when one was embedded) is the same pipeline the web and mac
// shells run: it lays the scene out at the exact content size and owns the
// pointer. Without it the embedded frame is the whole application.
const live = typeof globalThis.roseuiRelayout === 'function';

function decodeOps(records, strings) {
  return records.map(function (r) {
    // Fixed 40-byte records: keep unknown (future) codes, paintOp skips them.
    if (r[0] < 1) { throw new Error('ROSE: unknown op ' + r[0]); }
    var idx = r[11];
    return {
      op: r[0], flags: r[1], node: r[2],
      x: r[3], y: r[4], w: r[5], h: r[6],
      color: r[7], p0: r[8], p1: r[9], endColor: r[10],
      text: idx, str: idx !== 0xffffffff && idx < strings.length ? strings[idx] : ''
    };
  });
}

/** Decode ROSE FRAME v1 bytes the engine just encoded, in the same shape the
 *  embedded records already use. Rejects malformed frames loudly rather than
 *  painting half a window. */
function decodeBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 32) { throw new Error('ROSE: header shorter than 32 bytes'); }
  if (view.getUint32(0, true) !== 0x524f5345) { throw new Error('ROSE: bad magic'); }
  if (view.getUint16(4, true) !== 1) { throw new Error('ROSE: unsupported wire version'); }
  const flags = view.getUint16(6, true);
  const width = view.getFloat32(8, true);
  const height = view.getFloat32(12, true);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new Error('ROSE: invalid viewport');
  }
  const opCount = view.getUint32(16, true);
  const stringCount = view.getUint32(20, true);
  const records = [];
  for (let i = 0; i < opCount; i++) {
    const base = 32 + i * 40;
    records.push([
      view.getUint8(base), view.getUint8(base + 1), view.getUint32(base + 4, true),
      view.getFloat32(base + 8, true), view.getFloat32(base + 12, true),
      view.getFloat32(base + 16, true), view.getFloat32(base + 20, true),
      view.getUint32(base + 24, true), view.getFloat32(base + 28, true),
      view.getFloat32(base + 32, true), view.getUint32(base + 32, true),
      view.getUint32(base + 36, true)
    ]);
  }
  const strings = [];
  const decoder = new TextDecoder('utf-8');
  let pos = 32 + opCount * 40;
  for (let i = 0; i < stringCount; i++) {
    const n = view.getUint32(pos, true);
    pos += 4;
    strings.push(decoder.decode(bytes.subarray(pos, pos + n)));
    pos += n;
  }
  return { width: width, height: height, flags: flags, strings: strings,
    records: records };
}

let OPS = decodeOps(ROSE_OPS, ROSE_STRINGS);
const canvas = document.getElementById('rose');
const ctx = canvas.getContext('2d');
let dpr = 1, cssW = Math.max(1, ROSE_W), cssH = Math.max(1, ROSE_H);
// Clip scopes nest within one op stream; the counters reset per pass.
let clipDepth = 0;
const imageCache = new Map();

function color(c) {
  const a = (c >>> 24) & 255, r = (c >>> 16) & 255, g = (c >>> 8) & 255, b = c & 255;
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

/** Paint one op at this scale. The embedded frame and the live frame go
 *  through the same code, so the two cannot disagree about an opcode. */
function paintOp(op, sx, sy) {
  const x = op.x * sx, y = op.y * sy, w = op.w * sx, h = op.h * sy;
  switch (op.op) {
    case 1:
      ctx.fillStyle = color(op.color); ctx.fillRect(x, y, w, h); break;
    case 2:
      roundPath(x, y, w, h, op.p0 * sx); ctx.fillStyle = color(op.color); ctx.fill(); break;
    case 3: {
      const size = Math.max(1, op.p0 * sy);
      ctx.font = Math.round(op.p1) + ' ' + size.toFixed(2) + 'px sans-serif';
      ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
      ctx.fillStyle = color(op.color);
      ctx.fillText(op.str, x, y + (h + size * 0.72) / 2);
      break;
    }
    case 4:
      ctx.beginPath();
      ctx.arc(x + w / 2, y + h / 2, Math.max(0, Math.min(w, h) / 2), 0, Math.PI * 2);
      ctx.fillStyle = color(op.color); ctx.fill(); break;
    case 5:
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(op.w * sx, op.h * sy);
      ctx.lineWidth = Math.max(1, op.p0 * sx);
      ctx.strokeStyle = color(op.color); ctx.stroke(); break;
    case 6: {
      const img = imageCache.get(op.str);
      if (img) {
        ctx.save(); roundPath(x, y, w, h, 0); ctx.clip();
        ctx.drawImage(img, x, y, w, h); ctx.restore();
      } else {
        // Placeholder until the asset lands; the load repaints the frame.
        ctx.fillStyle = 'rgba(0,0,0,0.06)'; ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = color(op.color); ctx.lineWidth = 1; ctx.strokeRect(x, y, w, h);
        ctx.fillStyle = color(op.color); ctx.font = '12px sans-serif';
        ctx.fillText(op.str.slice(0, 28), x + 4, y + 16);
        if (op.str && !imageCache.has(op.str)) {
          imageCache.set(op.str, null);
          const image = new Image();
          image.onload = function () { imageCache.set(op.str, image); draw(); };
          image.src = op.str;
        }
      }
      break;
    }
    case 7:
      ctx.shadowBlur = Math.max(0, op.p0 * sx);
      ctx.shadowOffsetY = op.p1 * sy;
      ctx.shadowColor = color(op.color); break;
    case 8: {
      const rad = op.p0 * Math.PI / 180;
      const grad = ctx.createLinearGradient(x, y, x + Math.cos(rad) * w, y + Math.sin(rad) * h);
      grad.addColorStop(0, color(op.color));
      grad.addColorStop(1, color(op.endColor));
      ctx.fillStyle = grad; ctx.fillRect(x, y, w, h); break;
    }
    case 9:
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip(); clipDepth++; break;
    case 10:
      if (clipDepth > 0) { ctx.restore(); clipDepth--; }
      ctx.shadowBlur = 0; ctx.shadowOffsetY = 0; break;
    case 11:
      ctx.strokeStyle = color(op.color);
      ctx.lineWidth = Math.max(1, op.p1 * sx);
      if (op.p0 > 0) { roundPath(x, y, w, h, op.p0 * sx); ctx.stroke(); }
      else { ctx.strokeRect(x, y, w, h); }
      break;
    case 12:
      // NativeSlot: EXTENSION POINT - the host composites a native child
      // window at this rect. Until one registers, frame the slot.
      ctx.strokeStyle = 'rgba(128,128,128,0.85)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
      break;
    default: break;
  }
}

function sizeCanvas() {
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';
}

function resize(w, h) {
  if (live) {
    // Viewport mode: the engine paints the WINDOW at the exact content width,
    // and the document offset is the engine's own (setScroll), not the DOM's.
    cssW = Math.max(1, w);
    cssH = Math.max(1, h);
    sizeCanvas();
    relayoutLive(cssW, cssH);
    return;
  }
  // Fit the authored WIDTH and scroll vertically. Scaling both axes to the
  // window compressed a 3730px document into 900px and made every glyph tiny.
  cssW = Math.max(1, w);
  cssH = Math.max(1, ROSE_H * (cssW / ROSE_W));
  sizeCanvas();
  draw();
}
function __roseResize(w, h) { resize(w, h); }
function __roseDpr(d) { dpr = d > 0 ? d : 1; resize(cssW, cssH); }

function draw() {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.fillStyle = ROSE_DARK ? '#111318' : '#ffffff';
  ctx.fillRect(0, 0, cssW, cssH);
  // The live engine already painted at this exact size; the embedded frame is
  // scaled to the window width and scrolled by the document.
  const sx = live ? 1 : cssW / ROSE_W;
  const sy = live ? 1 : cssH / ROSE_H;
  clipDepth = 0;
  ctx.save();
  for (let i = 0; i < OPS.length; i++) { paintOp(OPS[i], sx, sy); }
  while (clipDepth > 0) { ctx.restore(); clipDepth--; }
  ctx.restore();
}

/** Ask the engine for a frame at this exact size, adopt it, and paint. A
 *  failed relayout keeps the last good frame: the static path is the floor. */
function relayoutLive(w, h) {
  if (typeof globalThis.roseuiRelayout !== 'function') { draw(); return; }
  let bytes = null;
  try {
    bytes = globalThis.roseuiRelayout(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
  } catch (error) {
    console.error('roseui: live relayout failed, keeping the last frame', error);
    draw();
    return;
  }
  try {
    if (!bytes || bytes.length < 32) { throw new Error('ROSE: empty relayout answer'); }
    const decoded = decodeBytes(bytes);
    ROSE_W = decoded.width;
    ROSE_H = decoded.height;
    ROSE_DARK = (decoded.flags & 2) !== 0;
    ROSE_STRINGS = decoded.strings;
    OPS = decodeOps(decoded.records, decoded.strings);
  } catch (error) {
    console.error('roseui: undecodable live frame', error);
  }
  draw();
}

function hitTest(px, py) {
  const sx = cssW / ROSE_W, sy = cssH / ROSE_H;
  const x = px / sx, y = py / sy;
  for (let i = OPS.length - 1; i >= 0; i--) {
    const op = OPS[i];
    if (op.op === 7 || op.op === 9 || op.op === 10) { continue; }
    if (op.op === 5) {
      const pad = Math.max(1, op.p0);
      if (x >= Math.min(op.x, op.w) - pad && x <= Math.max(op.x, op.w) + pad &&
          y >= Math.min(op.y, op.h) - pad && y <= Math.max(op.y, op.h) + pad) {
        return { node: op.node, action: 'node:' + op.node };
      }
    } else if (x >= op.x && x <= op.x + op.w && y >= op.y && y <= op.y + op.h) {
      const isContent = op.op === 3 || op.op === 6;
      return { node: op.node, action: isContent || !op.str ? 'node:' + op.node : op.str };
    }
  }
  return null;
}

function dispatch(hit) {
  if (!hit) { return; }
  canvas.dispatchEvent(new CustomEvent('roseaction', { detail: hit }));
  console.info('roseui action ' + hit.action + ' node=' + hit.node);
}

// The pointer POSITION, as this page last reported it. The engine resolves the
// point after every layout, so a scroll that slides a new row under a resting
// cursor carries the tint with the document instead of pinning it to the row
// that left. A shell-side hit test is the stale-highlight bug with extra steps.
function reportPointer(px, py) {
  if (typeof globalThis.roseuiSetPointer !== 'function') { return; }
  const before = typeof globalThis.roseuiHoveredAction === 'function'
    ? globalThis.roseuiHoveredAction() : null;
  globalThis.roseuiSetPointer(px, py);
  const after = typeof globalThis.roseuiHoveredAction === 'function'
    ? globalThis.roseuiHoveredAction() : null;
  canvas.title = after === null ? '' : after;
  // A move that stays on one control is not a state change: repainting every
  // pixel is what makes a hover feel like a press.
  if (after === before) { return; }
  if (live) { relayoutLive(cssW, cssH); } else { draw(); }
}

if (live) {
  try {
    globalThis.roseuiInit(JSON.stringify(ROSE_TREES), JSON.stringify(ROSE_THEME));
  } catch (error) {
    // The embedded frame stays on screen: the engine is an upgrade, not a
    // requirement.
    console.error('roseui: live engine unavailable', error);
  }
}

canvas.addEventListener('pointerdown', function (e) {
  if (live && typeof globalThis.roseuiHitTest === 'function') {
    const hit = globalThis.roseuiHitTest(e.offsetX, e.offsetY);
    dispatch(hit ? { node: hit.node, action: hit.action } : null);
    return;
  }
  dispatch(hitTest(e.offsetX, e.offsetY));
});
canvas.addEventListener('mousedown', function (e) {
  // Pointer Events already dispatched the press; only the fallback needs this.
  if (!live) { dispatch(hitTest(e.offsetX, e.offsetY)); }
});
canvas.addEventListener('pointermove', function (e) { reportPointer(e.offsetX, e.offsetY); });
canvas.addEventListener('pointerleave', function () { reportPointer(null, null); });
window.addEventListener('wheel', function (event) {
  if (!live || typeof globalThis.roseuiSetScroll !== 'function') { return; }
  event.preventDefault();
  // Base the next offset on the engine's ACTUAL clamped value: over-scroll at
  // the document end desyncs a local accumulator, and users cannot return to
  // the top.
  const current = typeof globalThis.roseuiCurrentScrollY === 'function'
    ? globalThis.roseuiCurrentScrollY() : 0;
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? Math.max(1, cssH) : 1;
  globalThis.roseuiSetScroll(current + event.deltaY * unit);
  relayoutLive(cssW, cssH);
}, { passive: false });
window.addEventListener('keydown', function (e) {
  if (e.key >= '1' && e.key <= '9') { dispatch({ node: Number(e.key), action: 'node:' + e.key }); }
  else if (e.key === 'r') { live ? relayoutLive(cssW, cssH) : draw(); }
});
window.addEventListener('resize', function () { resize(window.innerWidth, window.innerHeight); });
resize(window.innerWidth, window.innerHeight);
</script>
</body>
</html>
"##;
    template
        .replace("__ROSE_ENGINE__", engine_js)
        .replace("__ROSE_OPS__", ops_js)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_js_strings() {
        assert_eq!(js_quote("a'b"), "'a\\'b'");
        assert_eq!(js_quote("</script>"), "'\\u003C/script\\u003E'");
    }
}
`;
}

function mainRs(frameBase64: string, appName: string): string {
  return String.raw`mod frame;
mod paint;

use std::fmt::Write as _;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop};
use tao::window::WindowBuilder;
use wry::WebViewBuilder;

/// Embedded at generation time with Buffer.from(frame).toString('base64').
const FRAME_B64: &str = "${frameBase64}";
const APP_NAME: &str = ${appName};

fn data_url(html: &str) -> String {
    let mut out = String::from("data:text/html;charset=utf-8,");
    for byte in html.as_bytes() {
        let b = *byte;
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{:02X}", b);
        }
    }
    out
}

fn main() -> wry::Result<()> {
    let bytes = frame::decode_base64(FRAME_B64).expect("embedded ROSE FRAME base64");
    let rose = frame::decode(&bytes).expect("embedded ROSE FRAME v1");
    let ops_js = paint::to_js(&rose);
    let html = paint::document(&ops_js, paint::ENGINE_JS);
    let event_loop = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title(APP_NAME)
        .with_inner_size(tao::dpi::LogicalSize::new(
            (rose.width.max(960.0)) as f64,
            (rose.height.max(600.0)) as f64,
        ))
        .with_min_inner_size(tao::dpi::LogicalSize::new(960.0, 600.0))
        .build(&event_loop)
        .expect("create tao window");
    let url = data_url(&html);
    let webview = WebViewBuilder::new().with_url(url.as_str()).build(&window)?;
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::WindowEvent { event: WindowEvent::Resized(_), .. } => {
                let _ = webview.evaluate_script(
                    "__roseResize(window.innerWidth, window.innerHeight); __roseDpr(window.devicePixelRatio);",
                );
            }
            Event::WindowEvent { event: WindowEvent::ScaleFactorChanged { .. }, .. } => {
                let _ = webview.evaluate_script("__roseDpr(window.devicePixelRatio);");
            }
            _ => {}
        }
    });
}
`;
}

export function emitShell(opts: RoseShellOptions): RoseShell {
  const appName = q(opts.appName);
  const version = q(opts.version);
  const frame = Buffer.from(opts.frame).toString('base64');
  // Live relayout: the engine bundle plus the breakpoint trees and the theme ride into the
  // webview, which runs them like the web shell does.
  const live = typeof opts.engineIife === 'string' && opts.engineIife.length > 0
    && Array.isArray(opts.sceneTrees) && opts.sceneTrees.length > 0
    && opts.theme !== undefined;
  const engineJs = live ? opts.engineIife as string : '';
  const treesJson = live ? JSON.stringify(opts.sceneTrees) : '';
  const themeJson = live ? JSON.stringify(opts.theme) : '';

  const files: Record<string, string> = {
    'Cargo.toml': String.raw`[package]
name = "roseui-desktop"
version = ${version}
edition = "2021"
publish = false

# wry is the webview; tao supplies the window/event loop we use directly.
# No rasterizer/image crate: decoding and op emission are pure std, and the
# canvas in the data: URL document paints every opcode.
[dependencies]
wry = "0.47"
tao = "0.30"

[profile.release]
opt-level = 2
`,
    'src/main.rs': mainRs(frame, appName),
    'src/frame.rs': frameRs(),
    'src/paint.rs': paintRs(engineJs, treesJson, themeJson),
    '.github/workflows/desktop.yml': String.raw`name: desktop-shell
on: [push, pull_request, workflow_dispatch]

jobs:
  build:
    strategy:
      fail-fast: false
      matrix:
        os: [windows-latest, macos-latest, ubuntu-latest]
    runs-on: ${gh('{ matrix.os }')}
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable
      - name: Install WebKitGTK (Linux)
        if: runner.os == 'Linux'
        run: |
          sudo apt-get update
          sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
      - name: Decoder tests
        run: cargo test --release
      - name: Build release
        run: cargo build --release
`,
  };

  return {
    files,
    entry: 'src/main.rs',
    capabilities: CAPABILITIES,
  };
}
