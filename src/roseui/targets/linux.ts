/**
 * roseui platform shell: Linux (Rust + winit/softbuffer).
 *
 * The generated application owns a software RGBA framebuffer, decodes every
 * embedded ROSE FRAME v1 and paints all eleven opcodes directly into the u32
 * buffer that softbuffer presents. Window resize and DPI changes select the
 * matching adaptive frame.
 */
import { Buffer } from 'node:buffer';
import type { RoseShell, RoseShellOptions } from '../contract.js';

export const CAPABILITIES: readonly string[] = [
  'linux', 'rust', 'winit', 'softbuffer', 'software-rgba-framebuffer',
  'wayland', 'x11', 'window-resize', 'adaptive-frames', 'dpi-scaling',
  'keyboard-shortcuts', 'f32-from-bits', 'base64-embedded-frame',
  'data-uri-images', 'bitmap-text', 'decoder-v1',
];

interface EmbeddedFrame {
  readonly minWidth: number;
  readonly width: number;
  readonly height: number;
  readonly base64: string;
}

function f64(value: number): string {
  if (!Number.isFinite(value)) return '0.0';
  const text = String(value);
  return /[.eE]/.test(text) ? text : text + '.0';
}

/** Rust string literal with portable Unicode scalar escapes. */
function rust(value: string): string {
  let out = '"';
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (cp < 0x20 || cp > 0x7e) out += `\\u{${cp.toString(16).toLowerCase()}}`;
    else out += ch;
  }
  return out + '"';
}

function cargoVersion(value: string): string {
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value) ? value : '0.1.0';
}

function embeddedFrames(opts: RoseShellOptions): EmbeddedFrame[] {
  const extra = (opts.frames ?? []).map((frame) => ({
    minWidth: frame.minWidth,
    width: frame.width,
    height: frame.height,
    base64: Buffer.from(frame.frame).toString('base64'),
  })).sort((a, b) =>
    a.minWidth - b.minWidth || a.width - b.width || a.height - b.height ||
    (a.base64 < b.base64 ? -1 : a.base64 > b.base64 ? 1 : 0));
  return extra.length > 0 ? extra : [{
    minWidth: 0,
    width: opts.viewport.width,
    height: opts.viewport.height,
    base64: Buffer.from(opts.frame).toString('base64'),
  }];
}

function cargoToml(opts: RoseShellOptions): string {
  return String.raw`[package]
name = "roseui-linux"
version = "${cargoVersion(opts.version)}"
edition = "2021"
publish = false

[dependencies]
winit = "0.30"
softbuffer = "0.4"
image = { version = "0.25", default-features = false, features = ["png", "jpeg", "bmp", "gif"] }

[profile.release]
opt-level = 2
`;
}

function frameRs(): string {
  return String.raw`//! ROSE FRAME v1 decoder for the Linux software framebuffer. Pure std.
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

impl Frame {
    pub fn string(&self, index: u32) -> &str {
        if index == NO_STRING || index as usize >= self.strings.len() {
            ""
        } else {
            &self.strings[index as usize]
        }
    }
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

/// IEEE-754 binary32 LE, bit-cast after the unsigned read.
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
    if !(width > 0.0) || !(height > 0.0) || !width.is_finite() || !height.is_finite() {
        return Err("ROSE: invalid viewport".to_string());
    }
    let op_count = u32le(b, 16)? as usize;
    let string_count = u32le(b, 20)? as usize;
    if u32le(b, 24)? != 0 || u32le(b, 28)? != 0 {
        return Err("ROSE: reserved header words must be zero".to_string());
    }
    let ops_end = HEADER
        .checked_add(op_count.checked_mul(OP_BYTES).ok_or("ROSE: op table overflow")?)
        .ok_or("ROSE: op table overflow")?;
    if ops_end > b.len() {
        return Err("ROSE: truncated op table".to_string());
    }
    let mut ops = Vec::with_capacity(op_count);
    for index in 0..op_count {
        let base = HEADER + index * OP_BYTES;
        let op = b[base];
        let op_flags = b[base + 1];
        if u16le(b, base + 2)? != 0 {
            return Err("ROSE: op reserved word must be zero".to_string());
        }
        if !(1..=11).contains(&op) {
            return Err(format!("ROSE: unknown op {}", op));
        }
        let text = u32le(b, base + 36)?;
        if text != NO_STRING && text as usize >= string_count {
            return Err("ROSE: string index out of range".to_string());
        }
        let p1bits = u32le(b, base + 32)?;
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
            p1: f32::from_bits(p1bits),
            end_color: if op == 8 { p1bits } else { 0 },
            text,
        });
    }
    let mut strings = Vec::with_capacity(string_count);
    let mut pos = ops_end;
    for _ in 0..string_count {
        need(b, pos, 4)?;
        let length = u32le(b, pos)? as usize;
        pos += 4;
        need(b, pos, length)?;
        let text = std::str::from_utf8(&b[pos..pos + length])
            .map_err(|e| format!("ROSE: invalid UTF-8 string: {}", e))?
            .to_string();
        strings.push(text);
        pos += length;
    }
    if pos != b.len() {
        return Err(format!("ROSE: trailing bytes (consumed {} of {})", pos, b.len()));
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
    fn decodes_every_op_field_and_string() {
        let mut b = vec![0u8; HEADER + OP_BYTES + 6];
        b[0..4].copy_from_slice(&MAGIC.to_le_bytes());
        b[4..6].copy_from_slice(&1u16.to_le_bytes());
        b[6..8].copy_from_slice(&1u16.to_le_bytes());
        b[8..12].copy_from_slice(&80f32.to_le_bytes());
        b[12..16].copy_from_slice(&60f32.to_le_bytes());
        b[16..20].copy_from_slice(&1u32.to_le_bytes());
        b[20..24].copy_from_slice(&1u32.to_le_bytes());
        let base = HEADER;
        b[base] = 8;
        b[base + 1] = 1;
        b[base + 4..base + 8].copy_from_slice(&7u32.to_le_bytes());
        b[base + 8..base + 12].copy_from_slice(&1.5f32.to_le_bytes());
        b[base + 12..base + 16].copy_from_slice(&2.5f32.to_le_bytes());
        b[base + 16..base + 20].copy_from_slice(&20f32.to_le_bytes());
        b[base + 20..base + 24].copy_from_slice(&10f32.to_le_bytes());
        b[base + 24..base + 28].copy_from_slice(&0xff10_2030u32.to_le_bytes());
        b[base + 28..base + 32].copy_from_slice(&45f32.to_le_bytes());
        b[base + 32..base + 36].copy_from_slice(&0xff40_5060u32.to_le_bytes());
        b[base + 36..base + 40].copy_from_slice(&0u32.to_le_bytes());
        let pos = HEADER + OP_BYTES;
        b[pos..pos + 4].copy_from_slice(&2u32.to_le_bytes());
        b[pos + 4] = b'x';
        b[pos + 5] = b'y';
        let f = decode(&b).unwrap();
        assert_eq!(f.ops.len(), 1);
        assert_eq!(f.ops[0].op, 8);
        assert_eq!(f.ops[0].flags, 1);
        assert_eq!(f.ops[0].node, 7);
        assert_eq!(f.ops[0].x, 1.5);
        assert_eq!(f.ops[0].color, 0xff10_2030);
        assert_eq!(f.ops[0].p0, 45.0);
        assert_eq!(f.ops[0].end_color, 0xff40_5060);
        assert_eq!(f.strings[0], "xy");
    }

    #[test]
    fn base64_roundtrip() {
        assert_eq!(decode_base64("AAEC/w==").unwrap(), vec![0, 1, 2, 255]);
    }
}
`;
}

function paintRs(): string {
  return String.raw`//! Software RGBA rasterizer for every ROSE FRAME v1 opcode.
use crate::frame::{decode_base64, Frame, Op};
use image::load_from_memory;
use std::collections::HashMap;
use std::rc::Rc;

/// Classic 5x7 column bitmap font for ASCII 32..=126. Unknown code points draw
/// a tofu box, so text always paints without a system font service.
const FONT: &[u8] = &[
    0x00,0x00,0x00,0x00,0x00, 0x00,0x00,0x5f,0x00,0x00,
    0x00,0x07,0x00,0x07,0x00, 0x14,0x7f,0x14,0x7f,0x14,
    0x24,0x2a,0x7f,0x2a,0x12, 0x23,0x13,0x08,0x64,0x62,
    0x36,0x49,0x55,0x22,0x50, 0x00,0x05,0x03,0x00,0x00,
    0x00,0x1c,0x22,0x41,0x00, 0x00,0x41,0x22,0x1c,0x00,
    0x08,0x2a,0x1c,0x2a,0x08, 0x08,0x08,0x3e,0x08,0x08,
    0x00,0x50,0x30,0x00,0x00, 0x08,0x08,0x08,0x08,0x08,
    0x00,0x60,0x60,0x00,0x00, 0x20,0x10,0x08,0x04,0x02,
    0x3e,0x51,0x49,0x45,0x3e, 0x00,0x42,0x7f,0x40,0x00,
    0x42,0x61,0x51,0x49,0x46, 0x21,0x41,0x45,0x4b,0x31,
    0x18,0x14,0x12,0x7f,0x10, 0x27,0x45,0x45,0x45,0x39,
    0x3c,0x4a,0x49,0x49,0x30, 0x01,0x71,0x09,0x05,0x03,
    0x36,0x49,0x49,0x49,0x36, 0x06,0x49,0x49,0x29,0x1e,
    0x00,0x36,0x36,0x00,0x00, 0x00,0x56,0x36,0x00,0x00,
    0x00,0x08,0x14,0x22,0x41, 0x14,0x14,0x14,0x14,0x14,
    0x41,0x22,0x14,0x08,0x00, 0x02,0x01,0x51,0x09,0x06,
    0x32,0x49,0x79,0x41,0x3e, 0x7e,0x11,0x11,0x11,0x7e,
    0x7f,0x49,0x49,0x49,0x36, 0x3e,0x41,0x41,0x41,0x22,
    0x7f,0x41,0x41,0x22,0x1c, 0x7f,0x49,0x49,0x49,0x41,
    0x7f,0x09,0x09,0x01,0x01, 0x3e,0x41,0x41,0x51,0x32,
    0x7f,0x08,0x08,0x08,0x7f, 0x00,0x41,0x7f,0x41,0x00,
    0x20,0x40,0x41,0x3f,0x01, 0x7f,0x08,0x14,0x22,0x41,
    0x7f,0x40,0x40,0x40,0x40, 0x7f,0x02,0x04,0x02,0x7f,
    0x7f,0x04,0x08,0x10,0x7f, 0x3e,0x41,0x41,0x41,0x3e,
    0x7f,0x09,0x09,0x09,0x06, 0x3e,0x41,0x51,0x21,0x5e,
    0x7f,0x09,0x19,0x29,0x46, 0x46,0x49,0x49,0x49,0x31,
    0x01,0x01,0x7f,0x01,0x01, 0x3f,0x40,0x40,0x40,0x3f,
    0x1f,0x20,0x40,0x20,0x1f, 0x7f,0x20,0x18,0x20,0x7f,
    0x63,0x14,0x08,0x14,0x63, 0x03,0x04,0x78,0x04,0x03,
    0x61,0x51,0x49,0x45,0x43, 0x00,0x00,0x7f,0x41,0x41,
    0x02,0x04,0x08,0x10,0x20, 0x41,0x41,0x7f,0x00,0x00,
    0x04,0x02,0x01,0x02,0x04, 0x40,0x40,0x40,0x40,0x40,
    0x00,0x01,0x02,0x04,0x00, 0x20,0x54,0x54,0x54,0x78,
    0x7f,0x48,0x44,0x44,0x38, 0x38,0x44,0x44,0x44,0x20,
    0x38,0x44,0x44,0x48,0x7f, 0x38,0x54,0x54,0x54,0x18,
    0x08,0x7e,0x09,0x01,0x02, 0x08,0x14,0x54,0x54,0x3c,
    0x7f,0x08,0x04,0x04,0x78, 0x00,0x44,0x7d,0x40,0x00,
    0x20,0x40,0x44,0x3d,0x00, 0x00,0x7f,0x10,0x28,0x44,
    0x00,0x41,0x7f,0x40,0x00, 0x7c,0x04,0x18,0x04,0x78,
    0x7c,0x08,0x04,0x04,0x78, 0x38,0x44,0x44,0x44,0x38,
    0x7c,0x14,0x14,0x14,0x08, 0x08,0x14,0x14,0x18,0x7c,
    0x7c,0x08,0x04,0x04,0x08, 0x48,0x54,0x54,0x54,0x20,
    0x04,0x3f,0x44,0x40,0x20, 0x3c,0x40,0x40,0x20,0x7c,
    0x1c,0x20,0x40,0x20,0x1c, 0x3c,0x40,0x30,0x40,0x3c,
    0x44,0x28,0x10,0x28,0x44, 0x0c,0x50,0x50,0x50,0x3c,
    0x44,0x64,0x54,0x4c,0x44, 0x00,0x08,0x36,0x41,0x00,
    0x00,0x00,0x7f,0x00,0x00, 0x00,0x41,0x36,0x08,0x00,
    0x08,0x08,0x2a,0x1c,0x08, 0x08,0x1c,0x2a,0x08,0x08,
];

#[derive(Clone, Copy, Debug)]
struct Rect {
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
}

impl Rect {
    fn normalized(x0: i32, y0: i32, x1: i32, y1: i32) -> Self {
        Self { x0: x0.min(x1), y0: y0.min(y1), x1: x0.max(x1), y1: y0.max(y1) }
    }

    fn intersect(&self, other: Rect) -> Rect {
        Rect {
            x0: self.x0.max(other.x0),
            y0: self.y0.max(other.y0),
            x1: self.x1.min(other.x1),
            y1: self.y1.min(other.y1),
        }
    }

    fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.x0 && y >= self.y0 && x < self.x1 && y < self.y1
    }
}

#[derive(Clone, Copy, Debug)]
struct Shadow {
    color: u32,
    blur: f32,
    offset_y: f32,
}

struct RasterImage {
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

pub struct Framebuffer {
    width: u32,
    height: u32,
    pixels: Vec<u32>,
    active_clip: Rect,
    clip_stack: Vec<Rect>,
    shadow: Option<Shadow>,
    images: HashMap<String, Option<Rc<RasterImage>>>,
}

impl Framebuffer {
    pub fn new(width: u32, height: u32, dark: bool) -> Self {
        let bg = if dark { 0xff11_1318 } else { 0xffff_ffff };
        let full = Rect { x0: 0, y0: 0, x1: width as i32, y1: height as i32 };
        Self {
            width,
            height,
            pixels: vec![bg; (width as usize) * (height as usize)],
            active_clip: full,
            clip_stack: Vec::new(),
            shadow: None,
            images: HashMap::new(),
        }
    }

    fn visible(&self, x: i32, y: i32) -> bool {
        x >= 0 && y >= 0 && x < self.width as i32 && y < self.height as i32
            && self.active_clip.contains(x, y)
    }

    fn blend_raw(&mut self, x: i32, y: i32, color: u32) {
        if !self.visible(x, y) {
            return;
        }
        let (sr, sg, sb, sa) = unpack(color);
        let a = sa as f32 / 255.0;
        if a <= 0.0 {
            return;
        }
        let index = y as usize * self.width as usize + x as usize;
        let dst = self.pixels[index];
        let dr = ((dst >> 16) & 0xff) as f32;
        let dg = ((dst >> 8) & 0xff) as f32;
        let db = (dst & 0xff) as f32;
        let r = sr as f32 * a + dr * (1.0 - a);
        let g = sg as f32 * a + dg * (1.0 - a);
        let b = sb as f32 * a + db * (1.0 - a);
        self.pixels[index] = pack(r as u8, g as u8, b as u8, 255);
    }

    /// shortcut: bounded 2D falloff instead of a true blur, when to upgrade: separable Gaussian.
    fn shadow_stamp(&mut self, x: i32, y: i32, shadow: Shadow) {
        let spread = shadow.blur.max(0.0).ceil().clamp(1.0, 8.0) as i32;
        let offset_y = shadow.offset_y.round() as i32;
        let alpha = ((shadow.color >> 24) & 0xff) as f32 / 255.0;
        let rgb = shadow.color & 0x00ff_ffff;
        for dy in -spread..=spread {
            for dx in -spread..=spread {
                let distance = ((dx * dx + dy * dy) as f32).sqrt();
                let weight = (1.0 - distance / (spread as f32 + 1.0)).max(0.0);
                let scaled = (alpha * weight * 0.18).min(1.0);
                let color = (((scaled * 255.0) as u32) << 24) | rgb;
                self.blend_raw(x + dx, y + offset_y + dy, color);
            }
        }
    }

    fn plot(&mut self, x: i32, y: i32, color: u32) {
        if let Some(shadow) = self.shadow {
            self.shadow_stamp(x, y, shadow);
        }
        self.blend_raw(x, y, color);
    }

    fn push_clip(&mut self, rect: Rect) {
        self.clip_stack.push(self.active_clip);
        self.active_clip = self.active_clip.intersect(rect);
    }

    fn pop_clip(&mut self) {
        if let Some(previous) = self.clip_stack.pop() {
            self.active_clip = previous;
        }
    }

    fn fill_rect(&mut self, rect: Rect, color: u32) {
        let y0 = rect.y0.max(0);
        let y1 = rect.y1.min(self.height as i32);
        let x0 = rect.x0.max(0);
        let x1 = rect.x1.min(self.width as i32);
        for y in y0..y1 {
            for x in x0..x1 {
                self.plot(x, y, color);
            }
        }
    }

    fn inside_rounded(x: i32, y: i32, rect: Rect, radius: i32) -> bool {
        if !rect.contains(x, y) {
            return false;
        }
        let radius = radius.max(0).min((rect.x1 - rect.x0).min(rect.y1 - rect.y0) / 2);
        if radius <= 0 {
            return true;
        }
        let left = rect.x0 + radius;
        let right = rect.x1 - radius;
        let top = rect.y0 + radius;
        let bottom = rect.y1 - radius;
        if (x >= left && x <= right) || (y >= top && y <= bottom) {
            return true;
        }
        let cx = if x < left { left } else { right };
        let cy = if y < top { top } else { bottom };
        let dx = (x - cx) as i64;
        let dy = (y - cy) as i64;
        dx * dx + dy * dy <= (radius as i64) * (radius as i64)
    }

    fn fill_rounded(&mut self, rect: Rect, radius: i32, color: u32) {
        for y in rect.y0.max(0)..rect.y1.min(self.height as i32) {
            for x in rect.x0.max(0)..rect.x1.min(self.width as i32) {
                if Self::inside_rounded(x, y, rect, radius) {
                    self.plot(x, y, color);
                }
            }
        }
    }

    fn fill_ellipse(&mut self, rect: Rect, color: u32) {
        let rx = ((rect.x1 - rect.x0) as f64 / 2.0).max(0.5);
        let ry = ((rect.y1 - rect.y0) as f64 / 2.0).max(0.5);
        let cx = (rect.x0 + rect.x1) as f64 / 2.0;
        let cy = (rect.y0 + rect.y1) as f64 / 2.0;
        for y in rect.y0.max(0)..rect.y1.min(self.height as i32) {
            for x in rect.x0.max(0)..rect.x1.min(self.width as i32) {
                let nx = (x as f64 - cx) / rx;
                let ny = (y as f64 - cy) / ry;
                if nx * nx + ny * ny <= 1.0 {
                    self.plot(x, y, color);
                }
            }
        }
    }

    fn disk(&mut self, cx: i32, cy: i32, radius: i32, color: u32) {
        for y in -radius..=radius {
            for x in -radius..=radius {
                if x * x + y * y <= radius * radius + 1 {
                    self.plot(cx + x, cy + y, color);
                }
            }
        }
    }

    fn draw_line(&mut self, op: &Op, sx: f32, sy: f32) {
        let x0 = (op.x * sx).round() as i32;
        let y0 = (op.y * sy).round() as i32;
        let x1 = (op.w * sx).round() as i32;
        let y1 = (op.h * sy).round() as i32;
        let thickness = (op.p0 * sx.min(sy)).max(1.0).round() as i32;
        let radius = (thickness / 2).max(0);
        let steps = (x1 - x0).abs().max((y1 - y0).abs()).max(1);
        for step in 0..=steps {
            let t = step as f64 / steps as f64;
            let x = (x0 as f64 + (x1 - x0) as f64 * t).round() as i32;
            let y = (y0 as f64 + (y1 - y0) as f64 * t).round() as i32;
            self.disk(x, y, radius, op.color);
        }
    }

    fn stroke_border(&mut self, rect: Rect, radius: i32, thickness: i32, color: u32) {
        let thick = thickness.max(1);
        let inner = Rect {
            x0: rect.x0 + thick,
            y0: rect.y0 + thick,
            x1: rect.x1 - thick,
            y1: rect.y1 - thick,
        };
        let inner_radius = (radius - thick).max(0);
        for y in rect.y0.max(0)..rect.y1.min(self.height as i32) {
            for x in rect.x0.max(0)..rect.x1.min(self.width as i32) {
                let outer_hit = Self::inside_rounded(x, y, rect, radius);
                let inner_hit = inner.x0 < inner.x1 && inner.y0 < inner.y1
                    && Self::inside_rounded(x, y, inner, inner_radius);
                if outer_hit && !inner_hit {
                    self.plot(x, y, color);
                }
            }
        }
    }

    fn fill_gradient(&mut self, rect: Rect, start: u32, end: u32, angle: f32) {
        let rad = angle.to_radians();
        let dx = rad.cos();
        let dy = rad.sin();
        let cx = (rect.x0 + rect.x1) as f32 / 2.0;
        let cy = (rect.y0 + rect.y1) as f32 / 2.0;
        let den = ((rect.x1 - rect.x0) as f32 * dx.abs()
            + (rect.y1 - rect.y0) as f32 * dy.abs()).max(1.0) / 2.0;
        for y in rect.y0.max(0)..rect.y1.min(self.height as i32) {
            for x in rect.x0.max(0)..rect.x1.min(self.width as i32) {
                let projection = (x as f32 - cx) * dx + (y as f32 - cy) * dy;
                let t = (projection / den + 0.5).clamp(0.0, 1.0);
                self.plot(x, y, mix_color(start, end, t));
            }
        }
    }

    fn glyph(ch: char) -> [u8; 5] {
        let cp = ch as u32;
        if (32..=126).contains(&cp) {
            let index = (cp - 32) as usize * 5;
            if index + 5 <= FONT.len() {
                return [
                    FONT[index], FONT[index + 1], FONT[index + 2],
                    FONT[index + 3], FONT[index + 4],
                ];
            }
        }
        [0x7f, 0x41, 0x41, 0x41, 0x7f]
    }

    fn draw_glyphs(&mut self, text: &str, x0: i32, top: i32, scale: i32, weight: f32, color: u32) {
        let advance = 6 * scale.max(1);
        let scale = scale.max(1);
        let bold = weight >= 600.0;
        let mut pen_x = x0;
        for ch in text.chars() {
            if ch == '\n' {
                break;
            }
            let glyph = Self::glyph(ch);
            for (column, bits) in glyph.iter().enumerate() {
                for row in 0..7 {
                    if bits & (1 << row) != 0 {
                        for oy in 0..scale {
                            for ox in 0..scale {
                                let x = pen_x + column as i32 * scale + ox;
                                let y = top + row as i32 * scale + oy;
                                self.plot(x, y, color);
                                if bold {
                                    self.plot(x + 1, y, color);
                                }
                            }
                        }
                    }
                }
            }
            pen_x += advance;
            if pen_x > self.width as i32 {
                break;
            }
        }
    }

    fn draw_text(&mut self, frame: &Frame, op: &Op, sx: f32, sy: f32) {
        let font_size = (op.p0 * sy).max(1.0);
        let scale = (font_size / 7.0).ceil().max(1.0) as i32;
        let baseline = op.y * sy + (op.h * sy + font_size * 0.72) / 2.0;
        let top = (baseline - (7 * scale) as f32).round() as i32;
        let x0 = (op.x * sx).round() as i32;
        let clip = scaled_rect(op, sx, sy);
        self.push_clip(clip);
        self.draw_glyphs(frame.string(op.text), x0, top, scale, op.p1, op.color);
        self.pop_clip();
    }

    fn draw_label(&mut self, text: &str, x0: i32, y0: i32, color: u32) {
        self.draw_glyphs(text, x0, y0, 1, 400.0, color);
    }

    fn draw_image(&mut self, frame: &Frame, op: &Op, sx: f32, sy: f32) {
        let source = frame.string(op.text);
        let rect = scaled_rect(op, sx, sy);
        let loaded = self.images
            .entry(source.to_string())
            .or_insert_with(|| load_image(source).map(Rc::new))
            .clone();
        if let Some(image) = loaded {
            let rw = ((rect.x1 - rect.x0).max(1)) as u32;
            let rh = ((rect.y1 - rect.y0).max(1)) as u32;
            for y in rect.y0.max(0)..rect.y1.min(self.height as i32) {
                for x in rect.x0.max(0)..rect.x1.min(self.width as i32) {
                    let ix = (((x - rect.x0) as u32) * image.width / rw).min(image.width - 1);
                    let iy = (((y - rect.y0) as u32) * image.height / rh).min(image.height - 1);
                    let offset = (iy * image.width + ix) as usize * 4;
                    let color = ((image.rgba[offset + 3] as u32) << 24)
                        | ((image.rgba[offset] as u32) << 16)
                        | ((image.rgba[offset + 1] as u32) << 8)
                        | image.rgba[offset + 2] as u32;
                    self.plot(x, y, color);
                }
            }
        } else {
            self.fill_rect(rect, 0xfff0_f0f0);
            self.stroke_border(rect, 0, 1, op.color);
            self.draw_label(source, rect.x0 + 4, rect.y0 + 4, op.color);
        }
    }

    fn paint_op(&mut self, frame: &Frame, op: &Op, sx: f32, sy: f32) {
        let rect = scaled_rect(op, sx, sy);
        let radius = (op.p0 * sx.min(sy)).round() as i32;
        match op.op {
            1 => self.fill_rect(rect, op.color),
            2 => self.fill_rounded(rect, radius, op.color),
            3 => self.draw_text(frame, op, sx, sy),
            4 => self.fill_ellipse(rect, op.color),
            5 => self.draw_line(op, sx, sy),
            6 => self.draw_image(frame, op, sx, sy),
            7 => self.shadow = Some(Shadow {
                color: op.color,
                blur: op.p0 * sx.min(sy),
                offset_y: op.p1 * sy,
            }),
            8 => self.fill_gradient(rect, op.color, op.end_color, op.p0),
            9 => self.push_clip(rect),
            10 => {
                self.pop_clip();
                self.shadow = None;
            }
            11 => self.stroke_border(
                rect,
                radius,
                (op.p1 * sx.min(sy)).max(1.0).round() as i32,
                op.color,
            ),
            _ => {}
        }
    }
}

fn pack(r: u8, g: u8, b: u8, a: u8) -> u32 {
    ((a as u32) << 24) | ((r as u32) << 16) | ((g as u32) << 8) | b as u32
}

fn unpack(color: u32) -> (u8, u8, u8, u8) {
    (
        ((color >> 16) & 0xff) as u8,
        ((color >> 8) & 0xff) as u8,
        (color & 0xff) as u8,
        ((color >> 24) & 0xff) as u8,
    )
}

fn mix_color(start: u32, end: u32, t: f32) -> u32 {
    let (sr, sg, sb, sa) = unpack(start);
    let (er, eg, eb, ea) = unpack(end);
    let lerp = |a: u8, b: u8| -> u8 {
        (a as f32 + (b as f32 - a as f32) * t).clamp(0.0, 255.0) as u8
    };
    pack(lerp(sr, er), lerp(sg, eg), lerp(sb, eb), lerp(sa, ea))
}

fn scaled_rect(op: &Op, sx: f32, sy: f32) -> Rect {
    Rect::normalized(
        (op.x * sx).round() as i32,
        (op.y * sy).round() as i32,
        ((op.x + op.w) * sx).round() as i32,
        ((op.y + op.h) * sy).round() as i32,
    )
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(value: &str) -> Vec<u8> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_value(bytes[index + 1]), hex_value(bytes[index + 2])) {
                out.push(hi * 16 + lo);
                index += 3;
                continue;
            }
        }
        if bytes[index] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[index]);
        }
        index += 1;
    }
    out
}

fn load_image(source: &str) -> Option<RasterImage> {
    let bytes = if let Some(rest) = source.strip_prefix("data:") {
        let comma = rest.find(',')?;
        let metadata = &rest[..comma];
        let payload = &rest[comma + 1..];
        if metadata.contains(";base64") {
            decode_base64(payload).ok()?
        } else {
            percent_decode(payload)
        }
    } else if let Ok(data) = std::fs::read(source) {
        data
    } else {
        let exe = std::env::current_exe().ok()?;
        let directory = exe.parent()?;
        std::fs::read(directory.join(source)).ok()?
    };
    let rgba = load_from_memory(&bytes).ok()?.to_rgba8();
    let (width, height) = rgba.dimensions();
    if width == 0 || height == 0 {
        return None;
    }
    Some(RasterImage { width, height, rgba: rgba.into_raw() })
}

pub fn render(frame: &Frame, width: u32, height: u32, dark: bool, scroll: f32) -> Vec<u32> {
    let mut fb = Framebuffer::new(width, height, dark);
    // Fit the authored WIDTH and scroll vertically; scaling both axes into
    // the window squashed the whole document into a few hundred pixels.
    let sy = width as f32 / frame.width.max(1.0);
    let sx = sy;
    for op in &frame.ops {
        let mut shifted = op.clone();
        shifted.y -= scroll;
        fb.paint_op(frame, &shifted, sx, sy);
    }
    while !fb.clip_stack.is_empty() {
        fb.pop_clip();
    }
    fb.pixels
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_op(kind: u8) -> Op {
        Op {
            op: kind,
            flags: 0,
            node: 1,
            x: 8.0,
            y: 8.0,
            w: 24.0,
            h: 18.0,
            color: 0xff22_4466,
            p0: 4.0,
            p1: 2.0,
            end_color: 0xff88_aa_cc,
            text: 0,
        }
    }

    #[test]
    fn every_opcode_paints_a_software_frame() {
        let ops = (1..=11).map(test_op).collect::<Vec<_>>();
        let frame = Frame {
            width: 80.0,
            height: 60.0,
            flags: 0,
            ops,
            strings: vec!["rose".to_string()],
        };
        let pixels = render(&frame, 80, 60, false);
        assert_eq!(pixels.len(), 80 * 60);
        assert!(pixels.iter().any(|pixel| *pixel != 0xffff_ffff));
    }
}
`;
}

function mainRs(opts: RoseShellOptions, frames: readonly EmbeddedFrame[]): string {
  const base = frames[0]!;
  const adaptive = frames.slice(1).map((frame) =>
    `    (${f64(frame.minWidth)}, ${f64(frame.width)}, ${f64(frame.height)}, ${rust(frame.base64)}),`).join('\n');
  return String.raw`mod frame;
mod paint;

use softbuffer::{Context, Surface};
use std::num::NonZeroU32;
use std::rc::Rc;
use winit::application::ApplicationHandler;
use winit::dpi::LogicalSize;
use winit::event::{ElementState, MouseScrollDelta, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop};
use winit::keyboard::{KeyCode, PhysicalKey};
use winit::window::{Window, WindowId};

type SharedWindow = Rc<Window>;

const APP_ID: &str = ${rust(opts.appId)};
const APP_NAME: &str = ${rust(opts.appName)};
const APP_VERSION: &str = ${rust(opts.version)};
const INITIAL_W: f64 = ${f64(opts.viewport.width)};
const INITIAL_H: f64 = ${f64(opts.viewport.height)};
const BASE_W: f64 = ${f64(base.width)};
const BASE_H: f64 = ${f64(base.height)};
const BASE_B64: &str = ${rust(base.base64)};
/// minWidth, frame width, frame height, embedded ROSE FRAME base64.
const ADAPTIVE: &[(f64, f64, f64, &str)] = &[
${adaptive}
];

fn decode_one(encoded: &str) -> frame::Frame {
    let bytes = frame::decode_base64(encoded).expect("embedded ROSE FRAME base64");
    frame::decode(&bytes).expect("embedded ROSE FRAME v1")
}

fn decode_all() -> Vec<frame::Frame> {
    let mut frames = Vec::with_capacity(1 + ADAPTIVE.len());
    frames.push(decode_one(BASE_B64));
    for (_, _, _, encoded) in ADAPTIVE {
        frames.push(decode_one(encoded));
    }
    frames
}

fn select_index(logical_width: f64) -> usize {
    let mut best = 0;
    for (index, entry) in ADAPTIVE.iter().enumerate() {
        if logical_width >= entry.0 {
            best = index + 1;
        }
    }
    best
}

fn frame_size(index: usize) -> (f64, f64) {
    if index == 0 {
        (BASE_W, BASE_H)
    } else {
        let entry = &ADAPTIVE[index - 1];
        (entry.1, entry.2)
    }
}

fn digit_from_key(key: PhysicalKey) -> Option<u32> {
    match key {
        PhysicalKey::Code(KeyCode::Digit1) => Some(1),
        PhysicalKey::Code(KeyCode::Digit2) => Some(2),
        PhysicalKey::Code(KeyCode::Digit3) => Some(3),
        PhysicalKey::Code(KeyCode::Digit4) => Some(4),
        PhysicalKey::Code(KeyCode::Digit5) => Some(5),
        PhysicalKey::Code(KeyCode::Digit6) => Some(6),
        PhysicalKey::Code(KeyCode::Digit7) => Some(7),
        PhysicalKey::Code(KeyCode::Digit8) => Some(8),
        PhysicalKey::Code(KeyCode::Digit9) => Some(9),
        _ => None,
    }
}

struct App {
    window: Option<SharedWindow>,
    context: Option<Context<SharedWindow>>,
    surface: Option<Surface<SharedWindow, SharedWindow>>,
    scale_factor: f64,
    frames: Vec<frame::Frame>,
    active: usize,
    dark_override: Option<bool>,
    scroll: f64,
}

impl App {
    fn new() -> Self {
        println!("roseui {} {}", APP_ID, APP_VERSION);
        Self {
            window: None,
            context: None,
            surface: None,
            scale_factor: 1.0,
            frames: decode_all(),
            active: select_index(INITIAL_W),
            dark_override: None,
            scroll: 0.0,
        }
    }

    fn clamp_scroll(&mut self) {
        let Some(window) = self.window.as_ref() else { return; };
        let size = window.inner_size();
        let frame = &self.frames[self.active];
        let scale = size.width.max(1) as f64 / frame.width.max(1.0) as f64;
        let visible = size.height.max(1) as f64 / scale.max(0.0001);
        let max = (frame.height as f64 - visible).max(0.0);
        self.scroll = self.scroll.clamp(0.0, max);
    }

    fn refresh(&mut self) {
        self.frames = decode_all();
    }

    fn update_adaptive(&mut self, logical_width: f64) {
        let next = select_index(logical_width);
        if next != self.active {
            self.active = next;
            let (width, height) = frame_size(next);
            println!("roseui adaptive frame {} for {:.0}x{:.0}", next, width, height);
        }
    }
}

impl ApplicationHandler for App {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        event_loop.set_control_flow(ControlFlow::Wait);
        if self.window.is_some() {
            return;
        }
        let attributes = Window::default_attributes()
            .with_title(format!("{} {} ({})", APP_NAME, APP_VERSION, APP_ID))
            .with_inner_size(LogicalSize::new(INITIAL_W, INITIAL_H))
            .with_min_inner_size(LogicalSize::new(640.0, 400.0));
        let window = Rc::new(event_loop.create_window(attributes).expect("create winit window"));
        self.scale_factor = window.scale_factor();
        let context = Context::new(window.clone()).expect("create softbuffer context");
        let surface = Surface::new(&context, window.clone()).expect("create softbuffer surface");
        self.window = Some(window);
        self.context = Some(context);
        self.surface = Some(surface);
        if let Some(window) = &self.window {
            window.request_redraw();
        }
    }

    fn window_event(
        &mut self,
        event_loop: &ActiveEventLoop,
        window_id: WindowId,
        event: WindowEvent,
    ) {
        let Some(window) = self.window.clone() else { return; };
        if window_id != window.id() {
            return;
        }
        match event {
            WindowEvent::CloseRequested => event_loop.exit(),
            WindowEvent::Resized(size) => {
                // softbuffer uses physical pixels; adaptive breakpoints are logical points.
                let logical_width = size.width as f64 / self.scale_factor.max(0.01);
                self.update_adaptive(logical_width);
                self.clamp_scroll();
                window.request_redraw();
            }
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                self.scale_factor = scale_factor;
                let logical_width = window.inner_size().width as f64 / self.scale_factor.max(0.01);
                self.update_adaptive(logical_width);
                self.clamp_scroll();
                window.request_redraw();
            }
            WindowEvent::KeyboardInput { event, .. } if event.state == ElementState::Pressed => {
                match event.physical_key {
                    PhysicalKey::Code(KeyCode::KeyR) | PhysicalKey::Code(KeyCode::F5) => {
                        self.refresh();
                        window.request_redraw();
                    }
                    PhysicalKey::Code(KeyCode::KeyD) => {
                        let current = self.dark_override.unwrap_or(false);
                        self.dark_override = Some(!current);
                        window.request_redraw();
                    }
                    PhysicalKey::Code(KeyCode::PageDown) => {
                        self.scroll += 400.0;
                        self.clamp_scroll();
                        window.request_redraw();
                    }
                    PhysicalKey::Code(KeyCode::PageUp) => {
                        self.scroll -= 400.0;
                        self.clamp_scroll();
                        window.request_redraw();
                    }
                    PhysicalKey::Code(KeyCode::Home) => {
                        self.scroll = 0.0;
                        window.request_redraw();
                    }
                    PhysicalKey::Code(KeyCode::End) => {
                        self.scroll = f64::MAX;
                        self.clamp_scroll();
                        window.request_redraw();
                    }
                    key => {
                        if let Some(digit) = digit_from_key(key) {
                            println!("roseui action node={}", digit);
                        }
                    }
                }
            }
            WindowEvent::MouseWheel { delta, .. } => {
                let dy = match delta {
                    MouseScrollDelta::LineDelta(_, y) => y as f64 * 40.0,
                    MouseScrollDelta::PixelDelta(p) => p.y as f64,
                };
                self.scroll += dy;
                self.clamp_scroll();
                window.request_redraw();
            }
            WindowEvent::RedrawRequested => {
                let Some(surface) = self.surface.as_mut() else { return; };
                let size = window.inner_size();
                let width = size.width.max(1);
                let height = size.height.max(1);
                let frame = self.frames[self.active].clone();
                let dark = self.dark_override.unwrap_or((frame.flags & 2) != 0);
                let pixels = paint::render(&frame, width, height, dark, self.scroll as f32);
                surface.resize(
                    NonZeroU32::new(width).expect("nonzero width"),
                    NonZeroU32::new(height).expect("nonzero height"),
                ).expect("resize softbuffer surface");
                let mut buffer = surface.buffer_mut().expect("softbuffer framebuffer");
                if buffer.len() == pixels.len() {
                    buffer[..].copy_from_slice(&pixels);
                }
                buffer.present().expect("present softbuffer framebuffer");
            }
            _ => {}
        }
    }
}

fn main() {
    let event_loop = EventLoop::new().expect("create event loop");
    let mut app = App::new();
    event_loop.run_app(&mut app).expect("run winit event loop");
}
`;
}

function linuxWorkflow(): string {
  return String.raw`name: linux-shell
on: [push, pull_request, workflow_dispatch]

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable
      - name: Install winit system libraries
        run: |
          sudo apt-get update
          sudo apt-get install -y pkg-config libxkbcommon-dev libwayland-dev libx11-dev libxcb1-dev libxrandr-dev libxi-dev libxinerama-dev libxcursor-dev
      - name: Decoder and rasterizer tests
        run: cargo test --release
      - name: Build release
        run: cargo build --release
`;
}

export function emitShell(opts: RoseShellOptions): RoseShell {
  const frames = embeddedFrames(opts);
  const files: Record<string, string> = {
    'Cargo.toml': cargoToml(opts),
    'src/main.rs': mainRs(opts, frames),
    'src/frame.rs': frameRs(),
    'src/paint.rs': paintRs(),
    '.github/workflows/linux.yml': linuxWorkflow(),
  };
  return {
    files,
    entry: 'src/main.rs',
    capabilities: CAPABILITIES,
  };
}
