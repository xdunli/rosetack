/**
 * roseui themes: three distinct palettes over one shared token scale.
 * Every color is a 0xAARRGGBB integer built through pack(), so no string or
 * float ever reaches a style, a display list or the wire.
 */
import type { RosePalette, RoseTheme } from './contract.js';
import {
  ROSE_ELEVATION, ROSE_MOTION, ROSE_RADIUS, ROSE_SPACE, ROSE_TYPE, pack,
} from './tokens.js';

/** Platform-neutral stack: iOS/macOS, HarmonyOS, Windows, Android, Linux, web. */
const FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "HarmonyOS Sans", "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, "Noto Sans", Helvetica, Arial, sans-serif';
const MIN_TOUCH = 48;

/** Shared by all three themes by reference, so scenes stay byte-identical. */
const BASE = {
  space: ROSE_SPACE,
  radius: ROSE_RADIUS,
  type: ROSE_TYPE,
  elevation: ROSE_ELEVATION,
  motion: ROSE_MOTION,
  fontFamily: FONT_FAMILY,
  minTouch: MIN_TOUCH,
};

/** Warm rose / ivory: a deep wine-rose accent on cream, with plum ink. */
export function lightTheme(): RoseTheme {
  const palette: RosePalette = {
    brand: pack(150, 39, 79),
    onBrand: pack(255, 247, 243),
    brandSoft: pack(250, 226, 235),
    surface: pack(255, 251, 246),
    surfaceAlt: pack(249, 241, 234),
    surfaceRaised: pack(255, 255, 255),
    onSurface: pack(43, 28, 34),
    onSurfaceMuted: pack(110, 91, 99),
    outline: pack(214, 194, 197),
    outlineSoft: pack(238, 227, 224),
    success: pack(35, 122, 87),
    warning: pack(166, 96, 4),
    danger: pack(190, 48, 58),
    info: pack(45, 106, 168),
    // scrim alpha keeps onSurface legible on Tooltip, whose bg is scrim.
    scrim: pack(30, 18, 24, 0.45),
    shadow: pack(58, 28, 40),
  };
  return { ...BASE, name: 'light' as const, palette };
}

/** Deep neutral: the same rose, lifted bright, with ink-on-rose contrast. */
export function darkTheme(): RoseTheme {
  const palette: RosePalette = {
    brand: pack(244, 121, 159),
    onBrand: pack(38, 16, 26),
    brandSoft: pack(74, 38, 52),
    surface: pack(20, 18, 22),
    surfaceAlt: pack(28, 25, 30),
    surfaceRaised: pack(37, 33, 39),
    onSurface: pack(245, 240, 242),
    onSurfaceMuted: pack(168, 158, 166),
    outline: pack(74, 68, 76),
    outlineSoft: pack(46, 42, 49),
    success: pack(102, 209, 155),
    warning: pack(240, 183, 92),
    danger: pack(244, 118, 122),
    info: pack(120, 178, 240),
    scrim: pack(6, 5, 8, 0.62),
    shadow: pack(0, 0, 0),
  };
  return { ...BASE, name: 'dark' as const, palette };
}

/** HarmonyOS-inspired clean blue-teal; the brand rose returns as a secondary. */
export function harmonyTheme(): RoseTheme {
  const palette: RosePalette = {
    brand: pack(7, 102, 156),
    onBrand: pack(248, 252, 255),
    // blush rose is the secondary accent (avatars/chips), danger echoes it.
    brandSoft: pack(251, 230, 236),
    surface: pack(247, 250, 252),
    surfaceAlt: pack(238, 244, 248),
    surfaceRaised: pack(255, 255, 255),
    onSurface: pack(20, 34, 44),
    onSurfaceMuted: pack(96, 116, 128),
    outline: pack(196, 212, 222),
    outlineSoft: pack(226, 235, 241),
    success: pack(12, 120, 100),
    warning: pack(156, 100, 12),
    danger: pack(198, 56, 88),
    info: pack(28, 116, 190),
    scrim: pack(12, 26, 36, 0.45),
    shadow: pack(18, 38, 52),
  };
  return { ...BASE, name: 'harmony' as const, palette };
}

export function roseTheme(name?: 'light' | 'dark' | 'harmony'): RoseTheme {
  if (name === 'dark') return darkTheme();
  if (name === 'harmony') return harmonyTheme();
  return lightTheme();
}
