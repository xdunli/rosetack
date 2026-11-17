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
        if !(1..=11).contains(&op) {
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

function paintRs(): string {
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
    out.push_str("const ROSE_W = ");
    out.push_str(&num(frame.width));
    out.push_str(";\nconst ROSE_H = ");
    out.push_str(&num(frame.height));
    out.push_str(";\nconst ROSE_DARK = ");
    out.push_str(if (frame.flags & 2) != 0 { "true" } else { "false" });
    out.push_str(";\nconst ROSE_STRINGS = [");
    for (i, s) in frame.strings.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&js_quote(s));
    }
    out.push_str("];\nconst ROSE_OPS = [\n");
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

pub fn document(ops_js: &str) -> String {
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
__ROSE_OPS__

function decodeOps(records, strings) {
  return records.map(function (r) {
    if (r[0] < 1 || r[0] > 11) { throw new Error('ROSE: unknown op ' + r[0]); }
    var idx = r[11];
    return {
      op: r[0], flags: r[1], node: r[2],
      x: r[3], y: r[4], w: r[5], h: r[6],
      color: r[7], p0: r[8], p1: r[9], endColor: r[10],
      text: idx, str: idx !== 0xffffffff && idx < strings.length ? strings[idx] : ''
    };
  });
}

const OPS = decodeOps(ROSE_OPS, ROSE_STRINGS);
const canvas = document.getElementById('rose');
const ctx = canvas.getContext('2d');
let dpr = 1, cssW = Math.max(1, ROSE_W), cssH = Math.max(1, ROSE_H);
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
function resize(w, h) {
  // Fit the authored WIDTH and scroll vertically. Scaling both axes to the
  // window compressed a 3730px document into 900px and made every glyph tiny.
  cssW = Math.max(1, w);
  cssH = Math.max(1, ROSE_H * (cssW / ROSE_W));
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';
  draw();
}
function __roseResize(w, h) { resize(w, h); }
function __roseDpr(d) { dpr = d > 0 ? d : 1; resize(cssW, cssH); }

function draw() {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.fillStyle = ROSE_DARK ? '#111318' : '#ffffff';
  ctx.fillRect(0, 0, cssW, cssH);
  const sx = cssW / ROSE_W, sy = cssH / ROSE_H;
  ctx.save();
  let depth = 0;
  for (let i = 0; i < OPS.length; i++) {
    const op = OPS[i];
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
          // shortcut: repaint once the asset/data URI loads; when to upgrade: preload.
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
        ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip(); depth++; break;
      case 10:
        if (depth > 0) { ctx.restore(); depth--; }
        ctx.shadowBlur = 0; ctx.shadowOffsetY = 0; break;
      case 11:
        ctx.strokeStyle = color(op.color);
        ctx.lineWidth = Math.max(1, op.p1 * sx);
        if (op.p0 > 0) { roundPath(x, y, w, h, op.p0 * sx); ctx.stroke(); }
        else { ctx.strokeRect(x, y, w, h); }
        break;
      default: break;
    }
  }
  while (depth > 0) { ctx.restore(); depth--; }
  ctx.restore();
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
canvas.addEventListener('pointerdown', function (e) { dispatch(hitTest(e.offsetX, e.offsetY)); });
canvas.addEventListener('mousedown', function (e) { dispatch(hitTest(e.offsetX, e.offsetY)); });
window.addEventListener('keydown', function (e) {
  if (e.key >= '1' && e.key <= '9') { dispatch({ node: Number(e.key), action: 'node:' + e.key }); }
  else if (e.key === 'r') { draw(); }
});
window.addEventListener('resize', function () { resize(window.innerWidth, window.innerHeight); });
resize(window.innerWidth, window.innerHeight);
</script>
</body>
</html>
"##;
    template.replace("__ROSE_OPS__", ops_js)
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
    let html = paint::document(&ops_js);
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
    'src/paint.rs': paintRs(),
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
