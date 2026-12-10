/**
 * Host-side text metrics + deterministic SVG renderer for a roseui display
 * list. No DOM, no canvas, no clock, no locale: the same (dl, theme) yields
 * byte-identical output on every OS.
 */
import { OP, NO_STRING } from './contract.js';
import type { RoseDisplayList, RoseTheme } from './contract.js';

/* ------------------------------------------------------------------ helpers */

/** Round a float to 3 decimals; never emit -0 / NaN / Infinity. */
function fmt(n: number): string {
  const v = Number.isFinite(n) ? n : 0;
  const r = Math.round(v * 1000) / 1000;
  return String(r === 0 ? 0 : r);
}

function hex(color: number): string {
  const c = color >>> 0;
  const byte = (x: number): string => x.toString(16).padStart(2, '0');
  return '#' + byte((c >>> 16) & 0xff) + byte((c >>> 8) & 0xff) + byte(c & 0xff);
}

function opacity(color: number): string {
  return fmt(((color >>> 24) & 0xff) / 255);
}

/** Map packed 0xAARRGGBB to a #rrggbb fill/stroke plus its alpha. */
function paint(color: number, kind: 'fill' | 'stroke'): string {
  return kind === 'fill'
    ? `fill="${hex(color)}" fill-opacity="${opacity(color)}"`
    : `stroke="${hex(color)}" stroke-opacity="${opacity(color)}"`;
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function str(dl: RoseDisplayList, idx: number): string {
  if (idx === NO_STRING) return '';
  const s = dl.strings[idx];
  return typeof s === 'string' ? s : '';
}

/* ------------------------------------------------------------- measureText */

/** Fixed em advance widths for printable ASCII (code 32 at index 0 .. 126). */
const ASCII_ADVANCE: readonly number[] = [
  0.28,                                                                       // 32 space
  0.28, 0.36, 0.56, 0.56, 0.89, 0.67, 0.19, 0.33, 0.33, 0.39, 0.58, 0.28, 0.33, 0.28, 0.28, // 33..47
  0.56, 0.56, 0.56, 0.56, 0.56, 0.56, 0.56, 0.56, 0.56, 0.56,             // 48..57 0..9
  0.28, 0.28, 0.58, 0.58, 0.58, 0.56, 1.02,                                 // 58..64
  0.67, 0.67, 0.72, 0.72, 0.67, 0.61, 0.78, 0.72, 0.28, 0.50, 0.67, 0.56, // 65..76 A..L
  0.83, 0.72, 0.78, 0.67, 0.78, 0.72, 0.67, 0.61, 0.67, 0.67, 0.94, 0.67, 0.67, 0.61, // 77..90 M..Z
  0.28, 0.28, 0.28, 0.47, 0.56, 0.33,                                       // 91..96
  0.56, 0.56, 0.50, 0.56, 0.56, 0.28, 0.56, 0.56, 0.22, 0.22, 0.50, 0.22, // 97..108 a..l
  0.83, 0.56, 0.56, 0.56, 0.56, 0.33, 0.50, 0.28, 0.56, 0.50, 0.72, 0.50, 0.50, 0.50, // 109..122 m..z
  0.33, 0.26, 0.33, 0.58,                                                     // 123..126
];

/** Combining marks (advance 0). Curated fixed ranges, no Unicode database. */
const COMBINING: readonly (readonly [number, number])[] = [
  [0x0300, 0x036f], [0x0483, 0x0489], [0x0591, 0x05bd], [0x05bf, 0x05c7],
  [0x0610, 0x061a], [0x064b, 0x065f], [0x0670, 0x0670], [0x06d6, 0x06ed],
  [0x0711, 0x0711], [0x0730, 0x074a], [0x07a6, 0x07b0], [0x07eb, 0x07f3],
  [0x0816, 0x082d], [0x0859, 0x085b], [0x0900, 0x0903], [0x093a, 0x094f],
  [0x0951, 0x0957], [0x0962, 0x0963], [0x0e31, 0x0e31], [0x0e34, 0x0e3a],
  [0x0e47, 0x0e4e], [0x1ab0, 0x1aff], [0x1dc0, 0x1dff], [0x20d0, 0x20ff],
  [0xfe00, 0xfe0f], [0xfe20, 0xfe2f], [0xe0100, 0xe01ef],
  [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff],
];

/** Full-width CJK / Hangul / Kana (constant 1.0 em). */
const CJK: readonly (readonly [number, number])[] = [
  [0x1100, 0x11ff], [0x2e80, 0x303f], [0x3040, 0x309f], [0x30a0, 0x30ff],
  [0x3100, 0x312f], [0x3130, 0x318f], [0x3190, 0x319f], [0x31c0, 0x31ef],
  [0x3200, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf],
  [0xac00, 0xd7af], [0xf900, 0xfaff], [0xfe10, 0xfe1f], [0xfe30, 0xfe4f],
  [0xff00, 0xff60], [0xffe0, 0xffe6], [0x20000, 0x3fffd],
];

function inRanges(cp: number, rs: readonly (readonly [number, number])[]): boolean {
  for (let i = 0; i < rs.length; i++) {
    if (cp >= rs[i][0] && cp <= rs[i][1]) return true;
  }
  return false;
}

/** Advance width in em units for one Unicode code point. */
function advance(cp: number): number {
  if (cp < 32) return 0;                       // control (tabs/newlines handled earlier)
  if (cp <= 126) return ASCII_ADVANCE[cp - 32];
  if (inRanges(cp, COMBINING)) return 0;
  if (inRanges(cp, CJK)) return 1.0;
  return 0.6;                                  // everything else
}

export function measureText(
  text: string, fontSize: number, fontWeight: number,
): { width: number; height: number } {
  const fs = Number.isFinite(fontSize) ? fontSize : 0;
  const w = Number.isFinite(fontWeight) ? Math.max(100, Math.min(900, fontWeight)) : 400;
  const weightFactor = 1 + (w - 400) * 0.0002;   // heavier -> slightly wider
  const lineHeight = fs * 1.25;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let maxEm = 0;
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li].replace(/\t/g, '    '); // tab = 4 spaces
    let em = 0;
    for (const ch of line) em += advance(ch.codePointAt(0) ?? 0);
    if (em > maxEm) maxEm = em;
  }
  return { width: maxEm * fs * weightFactor, height: lineHeight * lines.length };
}

/* --------------------------------------------------------------- renderSvg */

export function renderSvg(dl: RoseDisplayList, theme: RoseTheme): string {
  const W = fmt(dl.width);
  const H = fmt(dl.height);
  const defs: string[] = [];
  const body: string[] = [];
  // Gradient end color is param1's raw 32 bits; a Uint32Array view keeps NaN
  // bit patterns intact (routing through a JS number would canonicalize them).
  const param1Bits = new Uint32Array(dl.param1.buffer, dl.param1.byteOffset, dl.param1.length);

  body.push(`<rect x="0" y="0" width="${W}" height="${H}" ${paint(theme.palette.surface, 'fill')}/>`);

  let openGroups = 0;
  const labelPaint = paint(theme.palette.onSurface, 'fill');
  const fontFamily = esc(theme.fontFamily);

  for (let i = 0; i < dl.count; i++) {
    const code = dl.op[i];
    const x = dl.rect[i * 4];
    const y = dl.rect[i * 4 + 1];
    const w = dl.rect[i * 4 + 2];
    const h = dl.rect[i * 4 + 3];
    const color = dl.color[i] >>> 0;
    const p0 = dl.param0[i];
    const p1 = dl.param1[i];
    const t = dl.text[i];
    const X = fmt(x), Y = fmt(y), Wd = fmt(w), Hd = fmt(h);

    switch (code) {
      case OP.Rect:
        body.push(`<rect x="${X}" y="${Y}" width="${Wd}" height="${Hd}" ${paint(color, 'fill')}/>`);
        break;
      case OP.RoundedRect: {
        const r = fmt(p0);
        body.push(`<rect x="${X}" y="${Y}" width="${Wd}" height="${Hd}" rx="${r}" ry="${r}" ${paint(color, 'fill')}/>`);
        break;
      }
      case OP.Text: {
        const baseline = fmt(y + (h + p0 * 0.72) / 2); // frozen wire spec
        body.push(`<text x="${X}" y="${baseline}" font-family="${fontFamily}" font-size="${fmt(p0)}" font-weight="${fmt(p1)}" ${paint(color, 'fill')}>${esc(str(dl, t))}</text>`);
        break;
      }
      case OP.Circle: {
        const cx = fmt(x + w / 2);
        const cy = fmt(y + h / 2);
        const r = fmt(Math.min(w, h) / 2);
        body.push(`<circle cx="${cx}" cy="${cy}" r="${r}" ${paint(color, 'fill')}/>`);
        break;
      }
      case OP.Line:
        // wire: x/y = start, w/h = absolute end point
        body.push(`<line x1="${X}" y1="${Y}" x2="${Wd}" y2="${Hd}" ${paint(color, 'stroke')} stroke-width="${fmt(p0)}"/>`);
        break;
      case OP.Image: {
        const label = esc(str(dl, t) || 'image');
        const ly = fmt(y + h / 2 + 3);
        body.push(`<rect x="${X}" y="${Y}" width="${Wd}" height="${Hd}" ${paint(color, 'fill')}/>`);
        body.push(`<text x="${X}" y="${ly}" font-size="10" ${labelPaint}>${label}</text>`);
        break;
      }
      case OP.Shadow: {
        const id = `shadow${i}`;
        const blur = fmt(Math.max(0, p0));
        const oy = fmt(y + p1);
        defs.push(`<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${blur}"/></filter>`);
        body.push(`<rect x="${X}" y="${oy}" width="${Wd}" height="${Hd}" ${paint(color, 'fill')} filter="url(#${id})"/>`);
        break;
      }
      case OP.Gradient: {
        const id = `grad${i}`;
        const end = param1Bits[i]; // param1's 32 bits ARE the end ARGB
        const angle = fmt(p0);
        defs.push(
          `<linearGradient id="${id}" x1="0" y1="0" x2="1" y2="0" gradientTransform="rotate(${angle} 0.5 0.5)">` +
          `<stop offset="0" stop-color="${hex(color)}" stop-opacity="${opacity(color)}"/>` +
          `<stop offset="1" stop-color="${hex(end)}" stop-opacity="${opacity(end)}"/>` +
          `</linearGradient>`,
        );
        body.push(`<rect x="${X}" y="${Y}" width="${Wd}" height="${Hd}" fill="url(#${id})"/>`);
        break;
      }
      case OP.Clip: {
        const id = `clip${i}`;
        defs.push(`<clipPath id="${id}"><rect x="${X}" y="${Y}" width="${Wd}" height="${Hd}"/></clipPath>`);
        body.push(`<g clip-path="url(#${id})">`);
        openGroups++;
        break;
      }
      case OP.Restore:
        if (openGroups > 0) {
          body.push(`</g>`);
          openGroups--;
        }
        break;
      case OP.Border: {
        const r = fmt(p0);
        const sw = fmt(p1);
        body.push(`<rect x="${X}" y="${Y}" width="${Wd}" height="${Hd}" rx="${r}" ry="${r}" fill="none" ${paint(color, 'stroke')} stroke-width="${sw}"/>`);
        break;
      }
      case OP.Native: {
        // No host exists in the SVG renderer: draw the slot's placeholder box
        // and its id, never any native content.
        const payload = str(dl, t);
        const cut = payload.indexOf('\u0000');
        const label = esc((cut < 0 ? payload : payload.slice(0, cut)) || 'native');
        body.push(`<rect x="${X}" y="${Y}" width="${Wd}" height="${Hd}" fill="none" stroke="#888888" stroke-width="1" stroke-dasharray="4 3"/>`);
        body.push(`<text x="${X}" y="${fmt(y + 12)}" font-family="${fontFamily}" font-size="10" ${labelPaint}>${label}</text>`);
        break;
      }
      default:
        break;
    }
  }

  while (openGroups > 0) { // tolerate an unbalanced Clip without a Restore
    body.push(`</g>`);
    openGroups--;
  }

  const head = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`;
  const defsBlock = defs.length ? `<defs>${defs.join('')}</defs>\n` : '';
  return head + '\n' + defsBlock + body.join('\n') + '\n</svg>';
}

/* --------------------------------------------------------------- opCounts */

/** OP entries keyed by ascending numeric op code. */
const OP_NAMES: readonly (readonly [number, string])[] = Object.entries(OP)
  .map(([name, code]): readonly [number, string] => [code, name])
  .sort((a, b) => a[0] - b[0]);

export function opCounts(dl: RoseDisplayList): Record<string, number> {
  const tally = new Map<number, number>();
  for (let i = 0; i < dl.count; i++) {
    const c = dl.op[i];
    tally.set(c, (tally.get(c) ?? 0) + 1);
  }
  const out: Record<string, number> = {};
  for (let i = 0; i < OP_NAMES.length; i++) {
    const count = tally.get(OP_NAMES[i][0]) ?? 0;
    if (count > 0) out[OP_NAMES[i][1]] = count;
  }
  return out;
}
