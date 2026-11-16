/**
 * roseui frozen design tokens.
 * One source of truth for every scale: each theme reuses these exact references,
 * so switching palettes never changes layout, rhythm or the encoded wire bytes.
 */
import type {
  Color, RoseElevation, RoseMotion, RoseTypeScale,
} from './contract.js';

/** 8-step spacing scale, indexes 0..7. */
export const ROSE_SPACE: readonly number[] = [0, 2, 4, 8, 12, 16, 24, 32];

/** 7-step radius scale, indexes 0..6; index 6 is the pill value. */
export const ROSE_RADIUS: readonly number[] = [0, 4, 8, 12, 16, 24, 999];

/** Sizes/line heights/tracking are logical pixels; tracking is letter spacing. */
export const ROSE_TYPE: RoseTypeScale = {
  display:  { size: 48, weight: 700, lineHeight: 56, tracking: -1.5 },
  headline: { size: 34, weight: 700, lineHeight: 42, tracking: -0.75 },
  title:    { size: 22, weight: 600, lineHeight: 28, tracking: -0.25 },
  body:     { size: 16, weight: 400, lineHeight: 24, tracking: 0 },
  label:    { size: 14, weight: 600, lineHeight: 20, tracking: 0.4 },
  caption:  { size: 12, weight: 500, lineHeight: 16, tracking: 0.5 },
};

/** Level 0 is flat. alpha is a 0..1 fraction: paint composes
 *  withAlpha(palette.shadow, elevation[i].alpha) over palette.shadow's RGB. */
export const ROSE_ELEVATION: readonly RoseElevation[] = [
  { blur: 0,  y: 0, alpha: 0 },
  { blur: 6,  y: 2, alpha: 0.16 },
  { blur: 12, y: 4, alpha: 0.20 },
  { blur: 18, y: 6, alpha: 0.22 },
  { blur: 26, y: 10, alpha: 0.26 },
  { blur: 36, y: 14, alpha: 0.28 },
  { blur: 48, y: 20, alpha: 0.30 },
  { blur: 64, y: 28, alpha: 0.34 },
];

/** Durations in ms; ease/spring are cubic-bezier x1,y1,x2,y2 control points. */
export const ROSE_MOTION: RoseMotion = {
  fast: 120,
  normal: 240,
  slow: 400,
  ease: [0.2, 0, 0, 1],
  spring: [0.34, 1.56, 0.64, 1],
};

const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

/** 0xAARRGGBB, unsigned. a is 0..1 (default 1); r/g/b are 0..255. */
export function pack(r: number, g: number, b: number, a = 1): Color {
  const aa = Math.round(clamp(a, 0, 1) * 255) & 0xff;
  const rr = Math.round(clamp(r, 0, 255)) & 0xff;
  const gg = Math.round(clamp(g, 0, 255)) & 0xff;
  const bb = Math.round(clamp(b, 0, 255)) & 0xff;
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0;
}

/** Per-channel linear interpolation, alpha included; t is clamped to 0..1. */
export function mix(a: Color, b: Color, t: number): Color {
  const k = clamp(t, 0, 1);
  const ca = unpack(a);
  const cb = unpack(b);
  return pack(
    ca.r + (cb.r - ca.r) * k,
    ca.g + (cb.g - ca.g) * k,
    ca.b + (cb.b - ca.b) * k,
    ca.a + (cb.a - ca.a) * k,
  );
}

/** Replace only the alpha byte, keeping r/g/b exactly. */
export function withAlpha(c: Color, a: number): Color {
  return pack((c >>> 16) & 0xff, (c >>> 8) & 0xff, c & 0xff, a);
}

/** Integer channels plus alpha normalized back to 0..1. */
export function unpack(c: Color): { r: number; g: number; b: number; a: number } {
  const n = c >>> 0;
  return {
    r: (n >>> 16) & 0xff,
    g: (n >>> 8) & 0xff,
    b: n & 0xff,
    a: ((n >>> 24) & 0xff) / 255,
  };
}
