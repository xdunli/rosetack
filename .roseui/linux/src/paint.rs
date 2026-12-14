//! Software RGBA rasterizer for every ROSE FRAME v1 opcode.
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
            // NativeSlot: EXTENSION POINT - a host child window / texture is
            // composited at this rect. Until one registers, frame the slot.
            12 => self.stroke_border(rect, 0, 1, 0xff88_8888),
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
        let pixels = render(&frame, 80, 60, false, 0.0);
        assert_eq!(pixels.len(), 80 * 60);
        assert!(pixels.iter().any(|pixel| *pixel != 0xffff_ffff));
    }
}
