/** Dependency-free software rasterizer + PNG/PPM encoder for roseui display lists. */
import { deflateSync } from 'node:zlib';
import { OP, NO_STRING } from './contract.js';
import { measureText } from './host.js';
import type { RoseDisplayList, RoseTheme } from './contract.js';

interface Frame { readonly w: number; readonly h: number; readonly px: Uint8Array }
interface RGBA { readonly r: number; readonly g: number; readonly b: number; readonly a: number }
interface Clip { readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number }
type Shade = (px: number, py: number, out: { r: number; g: number; b: number; a: number }) => void;

const MAX_AXIS = 2048;
const PNG_SIG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

/* 95 glyphs: ASCII 32..126, each 7 rows of 5 cells, rows joined by '/'. */
const FONT: readonly string[] = [
  /* 32 */ '...../...../...../...../...../...../.....',
  '..#../..#../..#../..#../..#../...../..#..',
  '.#.#./.#.#./...../...../...../...../.....',
  '.#.#./.#.#./#####/.#.#./#####/.#.#./.#.#.',
  '..#../.####/#.#../.###./..#.#/####./..#..',
  '##.../##..#/...#./..#../.#.../#..##/...##',
  '.##../#..#./#.#../.#.../#.#.#/#..#./.##.#',
  '..#../..#../...../...../...../...../.....',
  '...#./..#../.#.../.#.../.#.../..#../...#.',
  '.#.../..#../...#./...#./...#./..#../.#...',
  /* 42 */ '...../#.#.#/.###./#####/.###./#.#.#/.....',
  '...../..#../..#../#####/..#../..#../.....',
  '...../...../...../...../..##./..#../.#...',
  '...../...../...../#####/...../...../.....',
  '...../...../...../...../..##./..##./.....',
  '....#/....#/...#./..#../.#.../#..../#....',
  '.###./#...#/#..##/#.#.#/##..#/#...#/.###.',
  '..#../.##../..#../..#../..#../..#../.###.',
  '.###./#...#/....#/...#./..#../.#.../#####',
  '#####/...#./..#../...#./....#/#...#/.###.',
  /* 52 */ '...#./..##./.#.#./#..#./#####/...#./...#.',
  '#####/#..../####./....#/....#/#...#/.###.',
  '..##./.#.../#..../####./#...#/#...#/.###.',
  '#####/....#/...#./..#../.#.../.#.../.#...',
  '.###./#...#/#...#/.###./#...#/#...#/.###.',
  '.###./#...#/#...#/.####/....#/...#./.##..',
  '...../..##./..##./...../..##./..##./.....',
  '...../..##./..##./...../..##./..#../.#...',
  '....#/...#./..#../.#.../..#../...#./....#',
  '...../...../#####/...../#####/...../.....',
  /* 62 */ '#..../.#.../..#../...#./..#../.#.../#....',
  '.###./#...#/....#/...#./..#../...../..#..',
  '.###./#...#/#.###/#.#.#/#.###/#..../.###.',
  '..#../.#.#./#...#/#...#/#####/#...#/#...#',
  '####./#...#/#...#/####./#...#/#...#/####.',
  '.###./#...#/#..../#..../#..../#...#/.###.',
  '####./#...#/#...#/#...#/#...#/#...#/####.',
  '#####/#..../#..../####./#..../#..../#####',
  '#####/#..../#..../####./#..../#..../#....',
  '.###./#...#/#..../#.###/#...#/#...#/.###.',
  /* 72 */ '#...#/#...#/#...#/#####/#...#/#...#/#...#',
  '.###./..#../..#../..#../..#../..#../.###.',
  '..###/...#./...#./...#./...#./#..#./.##..',
  '#...#/#..#./#.#../##.../#.#../#..#./#...#',
  '#..../#..../#..../#..../#..../#..../#####',
  '#...#/##.##/#.#.#/#.#.#/#...#/#...#/#...#',
  '#...#/##..#/#.#.#/#..##/#...#/#...#/#...#',
  '.###./#...#/#...#/#...#/#...#/#...#/.###.',
  '####./#...#/#...#/####./#..../#..../#....',
  '.###./#...#/#...#/#...#/#.#.#/#..#./.##.#',
  /* 82 */ '####./#...#/#...#/####./#.#../#..#./#...#',
  '.####/#..../#..../.###./....#/....#/####.',
  '#####/..#../..#../..#../..#../..#../..#..',
  '#...#/#...#/#...#/#...#/#...#/#...#/.###.',
  '#...#/#...#/#...#/#...#/#...#/.#.#./..#..',
  '#...#/#...#/#...#/#.#.#/#.#.#/##.##/#...#',
  '#...#/#...#/.#.#./..#../.#.#./#...#/#...#',
  '#...#/#...#/.#.#./..#../..#../..#../..#..',
  '#####/....#/...#./..#../.#.../#..../#####',
  '.###./.#.../.#.../.#.../.#.../.#.../.###.',
  /* 92 */ '#..../#..../.#.../..#../...#./....#/....#',
  '.###./...#./...#./...#./...#./...#./.###.',
  '..#../.#.#./#...#/...../...../...../.....',
  '...../...../...../...../...../...../#####',
  '.#.../..#../...../...../...../...../.....',
  '...../...../.###./....#/.####/#...#/.####',
  '#..../#..../####./#...#/#...#/#...#/####.',
  '...../...../.####/#..../#..../#..../.####',
  '....#/....#/.####/#...#/#...#/#...#/.####',
  '...../...../.###./#...#/#####/#..../.###.',
  /* 102 */ '..##./.#.../.#.../###../.#.../.#.../.#...',
  '...../.####/#...#/#...#/.####/....#/.###.',
  '#..../#..../####./#...#/#...#/#...#/#...#',
  '..#../...../.##../..#../..#../..#../.###.',
  '...#./...../..##./...#./...#./#..#./.##..',
  '#..../#..../#..#./#.#../##.../#.#../#..#.',
  '.##../..#../..#../..#../..#../..#../.###.',
  '...../...../##.#./#.#.#/#.#.#/#...#/#...#',
  '...../...../####./#...#/#...#/#...#/#...#',
  '...../...../.###./#...#/#...#/#...#/.###.',
  /* 112 */ '...../####./#...#/#...#/####./#..../#....',
  '...../.####/#...#/#...#/.####/....#/....#',
  '...../...../#.##./##.../#..../#..../#....',
  '...../...../.####/#..../.###./....#/####.',
  '.#.../.#.../###../.#.../.#.../.#.../..##.',
  '...../...../#...#/#...#/#...#/#..##/.##.#',
  '...../...../#...#/#...#/#...#/.#.#./..#..',
  '...../...../#...#/#...#/#.#.#/#.#.#/.#.#.',
  '...../...../#...#/.#.#./..#../.#.#./#...#',
  '...../#...#/#...#/#...#/.####/....#/.###.',
  /* 122 */ '...../...../#####/...#./..#../.#.../#####',
  '...#./..#../..#../.#.../..#../..#../...#.',
  '..#../..#../..#../..#../..#../..#../..#..',
  '.#.../..#../..#../...#./..#../..#../.#...',
  '...../...../.#..#/#.#.#/#..#./...../.....',
];
const GLYPHS: readonly (readonly string[])[] = FONT.map(g => g.split('/'));
for (const rows of GLYPHS) {
  if (rows.length !== 7 || rows.some(r => r.length !== 5)) throw new Error('roseui: bad 5x7 font table');
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 255]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const body = new Uint8Array(4 + data.length);
  for (let i = 0; i < 4; i++) body[i] = type.charCodeAt(i);
  body.set(data, 4);
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  out.set(body, 4);
  dv.setUint32(8 + data.length, crc32(body), false);
  return out;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function unpack(c: number): RGBA {
  return { r: (c >>> 16) & 255, g: (c >>> 8) & 255, b: c & 255, a: (c >>> 24) & 255 };
}

function byte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

/** Source-over in straight (unpremultiplied) RGBA. */
function blend(f: Frame, x: number, y: number, r: number, g: number, b: number, a: number): void {
  if (!(a > 0)) return;
  const sa = Math.min(1, a / 255);
  const o = (y * f.w + x) * 4;
  const da = f.px[o + 3]! / 255;
  const oa = sa + da * (1 - sa);
  if (oa <= 0) return;
  const k = da * (1 - sa);
  f.px[o] = byte((r * sa + f.px[o]! * k) / oa);
  f.px[o + 1] = byte((g * sa + f.px[o + 1]! * k) / oa);
  f.px[o + 2] = byte((b * sa + f.px[o + 2]! * k) / oa);
  f.px[o + 3] = byte(oa * 255);
}

function solid(c: RGBA): Shade {
  return (_px, _py, out) => {
    out.r = c.r;
    out.g = c.g;
    out.b = c.b;
    out.a = c.a;
  };
}

function paint(
  f: Frame,
  clip: Clip,
  x: number,
  y: number,
  w: number,
  h: number,
  inside: ((px: number, py: number) => boolean) | null,
  shade: Shade,
): void {
  const left = Math.max(x, clip.x0);
  const top = Math.max(y, clip.y0);
  const right = Math.min(x + w, clip.x1);
  const bottom = Math.min(y + h, clip.y1);
  const x0 = Math.max(0, Math.floor(left));
  const y0 = Math.max(0, Math.floor(top));
  const x1 = Math.min(f.w, Math.ceil(right));
  const y1 = Math.min(f.h, Math.ceil(bottom));
  const out = { r: 0, g: 0, b: 0, a: 0 };
  for (let iy = y0; iy < y1; iy++) {
    const py = iy + 0.5;
    if (py < top || py >= bottom) continue;
    for (let ix = x0; ix < x1; ix++) {
      const px = ix + 0.5;
      if (px < left || px >= right) continue;
      if (inside !== null && !inside(px, py)) continue;
      shade(px, py, out);
      blend(f, ix, iy, out.r, out.g, out.b, out.a);
    }
  }
}

function rounded(px: number, py: number, x: number, y: number, w: number, h: number, r: number): boolean {
  if (px < x || px >= x + w || py < y || py >= y + h) return false;
  if (r <= 0) return true;
  const cx = Math.min(Math.max(px, x + r), x + w - r);
  const cy = Math.min(Math.max(py, y + r), y + h - r);
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

function dim(v: number): number {
  return Number.isFinite(v) && v > 0 ? Math.min(MAX_AXIS, Math.ceil(v)) : 0;
}

function raster(dl: RoseDisplayList, theme: RoseTheme): Frame {
  const w = dim(dl.width);
  const h = dim(dl.height);
  const f: Frame = { w, h, px: new Uint8Array(w * h * 4) };
  const full: Clip = { x0: 0, y0: 0, x1: w, y1: h };
  paint(f, full, 0, 0, w, h, null, solid(unpack(theme.palette.surface >>> 0)));

  const clips: Clip[] = [];
  const light = unpack(theme.palette.surfaceAlt >>> 0);
  const dark = unpack(theme.palette.outlineSoft >>> 0);
  const paramBytes = new Uint8Array(dl.param1.buffer);

  for (let i = 0; i < dl.count; i++) {
    const o = i * 4;
    const x = dl.rect[o]!;
    const y = dl.rect[o + 1]!;
    const w0 = dl.rect[o + 2]!;
    const h0 = dl.rect[o + 3]!;
    const c = unpack(dl.color[i]! >>> 0);
    const p0 = dl.param0[i]!;
    const p1 = dl.param1[i]!;
    const textIdx = dl.text[i]!;
    const clip = clips.length > 0 ? clips[clips.length - 1]! : full;

    switch (dl.op[i]!) {
      case OP.Clip: {
        clips.push({
          x0: Math.max(clip.x0, x), y0: Math.max(clip.y0, y),
          x1: Math.min(clip.x1, x + w0), y1: Math.min(clip.y1, y + h0),
        });
        break;
      }
      case OP.Restore: {
        if (clips.length > 0) clips.pop();
        break;
      }
      case OP.Rect: {
        paint(f, clip, x, y, w0, h0, null, solid(c));
        break;
      }
      case OP.RoundedRect: {
        const r = Math.max(0, Math.min(p0, w0 / 2, h0 / 2));
        paint(f, clip, x, y, w0, h0, (px, py) => rounded(px, py, x, y, w0, h0, r), solid(c));
        break;
      }
      case OP.Circle: {
        const cx = x + w0 / 2;
        const cy = y + h0 / 2;
        const r = Math.min(w0, h0) / 2;
        paint(f, clip, x, y, w0, h0,
          (px, py) => (px - cx) * (px - cx) + (py - cy) * (py - cy) <= r * r, solid(c));
        break;
      }
      case OP.Line: {
        // Wire/SVG use absolute end points; rect.w/h are NOT a delta.
        const ex = w0;
        const ey = h0;
        const sw = Math.max(1, p0);
        const half = sw / 2;
        const vx = ex - x;
        const vy = ey - y;
        const len2 = vx * vx + vy * vy;
        paint(f, clip, Math.min(x, ex) - half - 1, Math.min(y, ey) - half - 1,
          Math.abs(vx) + sw + 2, Math.abs(vy) + sw + 2,
          (px, py) => {
            const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - x) * vx + (py - y) * vy) / len2)) : 0;
            const dx = px - (x + t * vx);
            const dy = py - (y + t * vy);
            return dx * dx + dy * dy <= half * half;
          }, solid(c));
        break;
      }
      case OP.Border: {
        const r = Math.max(0, Math.min(p0, w0 / 2, h0 / 2));
        const sw = p1;
        if (!(sw > 0)) break;
        const ir = Math.max(0, r - sw);
        const iw = w0 - 2 * sw;
        const ih = h0 - 2 * sw;
        paint(f, clip, x, y, w0, h0, (px, py) => {
          if (!rounded(px, py, x, y, w0, h0, r)) return false;
          return iw <= 0 || ih <= 0 || !rounded(px, py, x + sw, y + sw, iw, ih, ir);
        }, solid(c));
        break;
      }
      case OP.Shadow: {
        const blur = Math.max(1, p0);
        const sy = y + p1;
        const reach = blur * 1.5;
        paint(f, clip, x - blur, sy - blur, w0 + 2 * blur, h0 + 2 * blur, null,
          (px, py, out) => {
            const dx = Math.max(x - px, 0, px - (x + w0));
            const dy = Math.max(sy - py, 0, py - (sy + h0));
            const d = Math.sqrt(dx * dx + dy * dy);
            const t = Math.max(0, 1 - d / reach);
            out.r = c.r;
            out.g = c.g;
            out.b = c.b;
            out.a = c.a * t * t;
          });
        break;
      }
      case OP.Gradient: {
        // param1's 32 bits ARE the end ARGB (bit-cast u32 -> f32), read raw so
        // NaN payloads cannot be canonicalised away by a float round-trip.
        const at = dl.param1.byteOffset + i * 4;
        const end = unpack((paramBytes[at]! | (paramBytes[at + 1]! << 8)
          | (paramBytes[at + 2]! << 16) | (paramBytes[at + 3]! << 24)) >>> 0);
        const rad = p0 * Math.PI / 180;
        const dx = Math.cos(rad);
        const dy = Math.sin(rad);
        const corners = [
          dx * x + dy * y, dx * (x + w0) + dy * y,
          dx * x + dy * (y + h0), dx * (x + w0) + dy * (y + h0),
        ];
        const lo = Math.min(corners[0]!, corners[1]!, corners[2]!, corners[3]!);
        const hi = Math.max(corners[0]!, corners[1]!, corners[2]!, corners[3]!);
        const span = hi - lo || 1;
        paint(f, clip, x, y, w0, h0, null, (px, py, out) => {
          const t = Math.max(0, Math.min(1, (dx * px + dy * py - lo) / span));
          out.r = c.r + (end.r - c.r) * t;
          out.g = c.g + (end.g - c.g) * t;
          out.b = c.b + (end.b - c.b) * t;
          out.a = c.a + (end.a - c.a) * t;
        });
        break;
      }
      case OP.Text: {
        const str = textIdx === NO_STRING || textIdx >= dl.strings.length
          ? '' : (dl.strings[textIdx] ?? '');
        const fontSize = p0 > 0 ? p0 : 8;
        const weight = p1 > 0 ? p1 : 400;
        // The 5x7 cell font is a preview glyph set, but its ADVANCE must match
        // measureText exactly or glyphs spill past the box layout measured.
        const cell = Math.max(1, Math.round(fontSize / 7));
        const top = y + (h0 + fontSize * 0.72) / 2 - 7 * cell;
        const glyphColor = solid(c);
        let cx = x;
        for (const ch of str) {
          const code = ch.codePointAt(0) ?? 32;
          const gi = code >= 32 && code <= 126 ? code - 32 : 0;
          const rows = GLYPHS[gi]!;
          // Scale the 5 columns into the measured advance of this character.
          const advance = Math.max(1, measureText(ch, fontSize, weight).width);
          const colW = advance / 5;
          for (let row = 0; row < 7; row++) {
            for (let col = 0; col < 5; col++) {
              if (rows[row]![col] !== '#') continue;
              paint(f, clip, cx + col * colW, top + row * cell, colW, cell, null, glyphColor);
            }
          }
          cx += advance;
        }
        break;
      }
      case OP.Native: {
        // No native host in the software rasterizer: frame the reserved slot.
        paint(f, clip, x, y, w0, h0,
          (px, py) => px < x + 1 || px >= x + w0 - 1 || py < y + 1 || py >= y + h0 - 1,
          solid(dark));
        break;
      }
      case OP.Image: {
        paint(f, clip, x, y, w0, h0, null, (px, py, out) => {
          const q = ((Math.floor((px - x) / 8) + Math.floor((py - y) / 8)) & 1) === 0 ? light : dark;
          out.r = q.r;
          out.g = q.g;
          out.b = q.b;
          out.a = q.a;
        });
        break;
      }
      default:
        break;
    }
  }
  return f;
}

export function renderPng(dl: RoseDisplayList, theme: RoseTheme): Uint8Array {
  const f = raster(dl, theme);
  const stride = 1 + f.w * 4;
  const raw = new Uint8Array(f.h * stride);
  for (let y = 0; y < f.h; y++) {
    const at = y * stride;
    raw[at] = 0; // filter: None
    raw.set(f.px.subarray(y * f.w * 4, (y + 1) * f.w * 4), at + 1);
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, f.w, false);
  dv.setUint32(4, f.h, false);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  return concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

export function renderPpm(dl: RoseDisplayList, theme: RoseTheme): Uint8Array {
  const f = raster(dl, theme);
  const header = `P6\n${f.w} ${f.h}\n255\n`;
  const hb = new Uint8Array(header.length);
  for (let i = 0; i < header.length; i++) hb[i] = header.charCodeAt(i);
  const out = new Uint8Array(hb.length + f.w * f.h * 3);
  out.set(hb, 0);
  let p = hb.length;
  for (let i = 0; i < f.w * f.h; i++) {
    out[p++] = f.px[i * 4]!;
    out[p++] = f.px[i * 4 + 1]!;
    out[p++] = f.px[i * 4 + 2]!;
  }
  return out;
}
