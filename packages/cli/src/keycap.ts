// Zero-dependency crisp SDF vector keycap & typing HUD renderer for `dolly camera`.
// Draws frosted-dark macOS-style keycap badges (e.g. [⌘] [K], [⇧] [⌘] [↵], [Esc])
// and typing pills ([⌨ wbi]) with anti-aliased rounded strokes and soft drop shadows.

import type { KeyOverlayEvent } from "@dolly/core";
import { blendOver, distToSegment, roundedBoxSDF, writeRgbaPng } from "./canvas.ts";

// A glyph is defined in a normalized box: x in [0, w], y in [0, 1] (top=0, bottom=1).
type Seg = readonly [number, number, number, number];
type Arc = readonly [cx: number, cy: number, r: number, a0: number, a1: number];
type Dot = readonly [cx: number, cy: number, r: number];

interface Glyph {
  /** Advance width relative to glyph height `h`. */
  w: number;
  segs?: readonly Seg[];
  arcs?: readonly Arc[];
  dots?: readonly Dot[];
}

const PI = Math.PI;
const TAU = PI * 2;

/** Distance from (px, py) to a circular arc from a0 to a1 (counter-clockwise radians, a1 >= a0). */
function distToArc(px: number, py: number, cx: number, cy: number, r: number, a0: number, a1: number): number {
  const dx = px - cx;
  const dy = py - cy;
  let ang = Math.atan2(dy, dx);
  // Wrap ang into [a0, a0 + TAU)
  while (ang < a0) ang += TAU;
  while (ang >= a0 + TAU) ang -= TAU;
  if (ang <= a1) return Math.abs(Math.hypot(dx, dy) - r);
  const d0 = Math.hypot(px - (cx + r * Math.cos(a0)), py - (cy + r * Math.sin(a0)));
  const d1 = Math.hypot(px - (cx + r * Math.cos(a1)), py - (cy + r * Math.sin(a1)));
  return Math.min(d0, d1);
}

// Clean geometric sans-serif single-stroke vector glyphs + crisp macOS symbols.
const GLYPHS: Record<string, Glyph> = {
  // --- macOS Modifier & Special Key Symbols ---
  "⌘": {
    w: 1.0,
    segs: [
      [0.34, 0.22, 0.34, 0.78],
      [0.66, 0.22, 0.66, 0.78],
      [0.22, 0.34, 0.78, 0.34],
      [0.22, 0.66, 0.78, 0.66],
    ],
    arcs: [
      [0.22, 0.22, 0.12, PI / 2, TAU],
      [0.78, 0.22, 0.12, -PI, PI / 2],
      [0.22, 0.78, 0.12, 0, (3 * PI) / 2],
      [0.78, 0.78, 0.12, -PI / 2, PI],
    ],
  },
  "⇧": {
    w: 0.96,
    segs: [
      [0.48, 0.10, 0.12, 0.52],
      [0.48, 0.10, 0.84, 0.52],
      [0.12, 0.52, 0.32, 0.52],
      [0.64, 0.52, 0.84, 0.52],
      [0.32, 0.52, 0.32, 0.88],
      [0.64, 0.52, 0.64, 0.88],
      [0.32, 0.88, 0.64, 0.88],
    ],
  },
  "⌥": {
    w: 0.96,
    segs: [
      [0.10, 0.24, 0.34, 0.24],
      [0.34, 0.24, 0.64, 0.78],
      [0.64, 0.78, 0.88, 0.78],
      [0.54, 0.24, 0.88, 0.24],
    ],
  },
  "⌃": {
    w: 0.88,
    segs: [
      [0.16, 0.64, 0.44, 0.24],
      [0.44, 0.24, 0.72, 0.64],
    ],
  },
  "↵": {
    w: 0.96,
    segs: [
      [0.82, 0.18, 0.82, 0.62],
      [0.82, 0.62, 0.18, 0.62],
      [0.18, 0.62, 0.38, 0.42],
      [0.18, 0.62, 0.38, 0.82],
    ],
  },
  "⌫": {
    w: 1.05,
    segs: [
      [0.10, 0.50, 0.34, 0.20],
      [0.34, 0.20, 0.94, 0.20],
      [0.94, 0.20, 0.94, 0.80],
      [0.94, 0.80, 0.34, 0.80],
      [0.34, 0.80, 0.10, 0.50],
      [0.48, 0.36, 0.76, 0.64],
      [0.76, 0.36, 0.48, 0.64],
    ],
  },
  "⇥": {
    w: 0.96,
    segs: [
      [0.12, 0.50, 0.66, 0.50],
      [0.48, 0.30, 0.68, 0.50],
      [0.48, 0.70, 0.68, 0.50],
      [0.84, 0.22, 0.84, 0.78],
    ],
  },
  "←": {
    w: 0.88,
    segs: [
      [0.76, 0.50, 0.14, 0.50],
      [0.36, 0.28, 0.14, 0.50],
      [0.36, 0.72, 0.14, 0.50],
    ],
  },
  "→": {
    w: 0.88,
    segs: [
      [0.14, 0.50, 0.76, 0.50],
      [0.54, 0.28, 0.76, 0.50],
      [0.54, 0.72, 0.76, 0.50],
    ],
  },
  "↑": {
    w: 0.82,
    segs: [
      [0.41, 0.84, 0.41, 0.16],
      [0.19, 0.38, 0.41, 0.16],
      [0.63, 0.38, 0.41, 0.16],
    ],
  },
  "↓": {
    w: 0.82,
    segs: [
      [0.41, 0.16, 0.41, 0.84],
      [0.19, 0.62, 0.41, 0.84],
      [0.63, 0.62, 0.41, 0.84],
    ],
  },
  "⌨": {
    w: 1.15,
    segs: [
      [0.08, 0.24, 1.07, 0.24],
      [1.07, 0.24, 1.07, 0.78],
      [1.07, 0.78, 0.08, 0.78],
      [0.08, 0.78, 0.08, 0.24],
      [0.34, 0.64, 0.81, 0.64],
    ],
    dots: [
      [0.24, 0.40, 0.035], [0.42, 0.40, 0.035], [0.58, 0.40, 0.035], [0.74, 0.40, 0.035], [0.91, 0.40, 0.035],
      [0.28, 0.52, 0.035], [0.46, 0.52, 0.035], [0.64, 0.52, 0.035], [0.82, 0.52, 0.035],
    ],
  },

  // --- Uppercase A-Z ---
  A: { w: 0.68, segs: [[0.06, 0.88, 0.34, 0.12], [0.34, 0.12, 0.62, 0.88], [0.16, 0.62, 0.52, 0.62]] },
  B: {
    w: 0.64,
    segs: [[0.10, 0.12, 0.10, 0.88], [0.10, 0.12, 0.38, 0.12], [0.10, 0.48, 0.40, 0.48], [0.10, 0.88, 0.40, 0.88]],
    arcs: [[0.38, 0.30, 0.18, -PI / 2, PI / 2], [0.40, 0.68, 0.20, -PI / 2, PI / 2]],
  },
  C: { w: 0.66, arcs: [[0.38, 0.50, 0.38, 0.55, TAU - 0.55]] },
  D: {
    w: 0.68,
    segs: [[0.10, 0.12, 0.10, 0.88], [0.10, 0.12, 0.26, 0.12], [0.10, 0.88, 0.26, 0.88]],
    arcs: [[0.26, 0.50, 0.38, -PI / 2, PI / 2]],
  },
  E: { w: 0.58, segs: [[0.10, 0.12, 0.10, 0.88], [0.10, 0.12, 0.52, 0.12], [0.10, 0.48, 0.46, 0.48], [0.10, 0.88, 0.52, 0.88]] },
  F: { w: 0.56, segs: [[0.10, 0.12, 0.10, 0.88], [0.10, 0.12, 0.50, 0.12], [0.10, 0.48, 0.44, 0.48]] },
  G: { w: 0.68, segs: [[0.40, 0.54, 0.64, 0.54], [0.64, 0.54, 0.64, 0.84]], arcs: [[0.38, 0.50, 0.36, 0.4, TAU - 0.55]] },
  H: { w: 0.66, segs: [[0.10, 0.12, 0.10, 0.88], [0.56, 0.12, 0.56, 0.88], [0.10, 0.49, 0.56, 0.49]] },
  I: { w: 0.34, segs: [[0.17, 0.12, 0.17, 0.88], [0.06, 0.12, 0.28, 0.12], [0.06, 0.88, 0.28, 0.88]] },
  J: { w: 0.54, segs: [[0.42, 0.12, 0.42, 0.68]], arcs: [[0.24, 0.68, 0.18, 0, PI]] },
  K: { w: 0.64, segs: [[0.10, 0.12, 0.10, 0.88], [0.56, 0.12, 0.12, 0.54], [0.24, 0.44, 0.58, 0.88]] },
  L: { w: 0.54, segs: [[0.10, 0.12, 0.10, 0.88], [0.10, 0.88, 0.50, 0.88]] },
  M: { w: 0.78, segs: [[0.08, 0.88, 0.08, 0.12], [0.08, 0.12, 0.39, 0.60], [0.39, 0.60, 0.70, 0.12], [0.70, 0.12, 0.70, 0.88]] },
  N: { w: 0.66, segs: [[0.10, 0.88, 0.10, 0.12], [0.10, 0.12, 0.56, 0.88], [0.56, 0.88, 0.56, 0.12]] },
  O: { w: 0.72, arcs: [[0.36, 0.50, 0.36, 0, TAU]] },
  P: { w: 0.62, segs: [[0.10, 0.12, 0.10, 0.88], [0.10, 0.12, 0.36, 0.12], [0.10, 0.52, 0.36, 0.52]], arcs: [[0.36, 0.32, 0.20, -PI / 2, PI / 2]] },
  Q: { w: 0.74, arcs: [[0.36, 0.50, 0.36, 0, TAU]], segs: [[0.46, 0.64, 0.68, 0.90]] },
  R: {
    w: 0.64,
    segs: [[0.10, 0.12, 0.10, 0.88], [0.10, 0.12, 0.36, 0.12], [0.10, 0.52, 0.36, 0.52], [0.36, 0.52, 0.58, 0.88]],
    arcs: [[0.36, 0.32, 0.20, -PI / 2, PI / 2]],
  },
  S: {
    w: 0.60,
    arcs: [
      [0.30, 0.31, 0.19, PI / 2, TAU - 0.3],
      [0.30, 0.69, 0.19, -PI / 2, PI - 0.3],
    ],
  },
  T: { w: 0.62, segs: [[0.06, 0.12, 0.56, 0.12], [0.31, 0.12, 0.31, 0.88]] },
  U: { w: 0.66, segs: [[0.10, 0.12, 0.10, 0.62], [0.56, 0.12, 0.56, 0.62]], arcs: [[0.33, 0.62, 0.23, 0, PI]] },
  V: { w: 0.66, segs: [[0.06, 0.12, 0.33, 0.88], [0.33, 0.88, 0.60, 0.12]] },
  W: { w: 0.86, segs: [[0.06, 0.12, 0.22, 0.88], [0.22, 0.88, 0.43, 0.36], [0.43, 0.36, 0.64, 0.88], [0.64, 0.88, 0.80, 0.12]] },
  X: { w: 0.64, segs: [[0.08, 0.12, 0.56, 0.88], [0.56, 0.12, 0.08, 0.88]] },
  Y: { w: 0.64, segs: [[0.06, 0.12, 0.32, 0.52], [0.58, 0.12, 0.32, 0.52], [0.32, 0.52, 0.32, 0.88]] },
  Z: { w: 0.62, segs: [[0.08, 0.12, 0.54, 0.12], [0.54, 0.12, 0.08, 0.88], [0.08, 0.88, 0.54, 0.88]] },

  // --- Lowercase a-z ---
  a: { w: 0.56, arcs: [[0.27, 0.64, 0.22, 0, TAU]], segs: [[0.49, 0.42, 0.49, 0.88]] },
  b: { w: 0.56, arcs: [[0.30, 0.64, 0.22, 0, TAU]], segs: [[0.08, 0.12, 0.08, 0.88]] },
  c: { w: 0.52, arcs: [[0.30, 0.64, 0.22, 0.6, TAU - 0.6]] },
  d: { w: 0.56, arcs: [[0.27, 0.64, 0.22, 0, TAU]], segs: [[0.49, 0.12, 0.49, 0.88]] },
  e: { w: 0.54, arcs: [[0.28, 0.64, 0.22, 0.45, TAU]], segs: [[0.06, 0.64, 0.50, 0.64]] },
  f: { w: 0.38, segs: [[0.18, 0.26, 0.18, 0.88], [0.06, 0.44, 0.32, 0.44]], arcs: [[0.30, 0.26, 0.12, PI, 1.8 * PI]] },
  g: { w: 0.56, arcs: [[0.27, 0.62, 0.21, 0, TAU], [0.28, 0.90, 0.20, 0.1, PI - 0.2]], segs: [[0.48, 0.42, 0.48, 0.90]] },
  h: { w: 0.56, segs: [[0.08, 0.12, 0.08, 0.88], [0.48, 0.58, 0.48, 0.88]], arcs: [[0.28, 0.58, 0.20, PI, TAU]] },
  i: { w: 0.26, segs: [[0.13, 0.42, 0.13, 0.88]], dots: [[0.13, 0.20, 0.045]] },
  j: { w: 0.30, segs: [[0.18, 0.42, 0.18, 0.90]], arcs: [[0.06, 0.90, 0.12, 0, PI]], dots: [[0.18, 0.20, 0.045]] },
  k: { w: 0.52, segs: [[0.08, 0.12, 0.08, 0.88], [0.46, 0.42, 0.10, 0.66], [0.22, 0.58, 0.48, 0.88]] },
  l: { w: 0.26, segs: [[0.13, 0.12, 0.13, 0.88]] },
  m: { w: 0.80, segs: [[0.08, 0.42, 0.08, 0.88], [0.40, 0.56, 0.40, 0.88], [0.72, 0.56, 0.72, 0.88]], arcs: [[0.24, 0.56, 0.16, PI, TAU], [0.56, 0.56, 0.16, PI, TAU]] },
  n: { w: 0.56, segs: [[0.08, 0.42, 0.08, 0.88], [0.48, 0.58, 0.48, 0.88]], arcs: [[0.28, 0.58, 0.20, PI, TAU]] },
  o: { w: 0.56, arcs: [[0.28, 0.64, 0.22, 0, TAU]] },
  p: { w: 0.56, arcs: [[0.30, 0.62, 0.22, 0, TAU]], segs: [[0.08, 0.42, 0.08, 1.06]] },
  q: { w: 0.56, arcs: [[0.27, 0.62, 0.22, 0, TAU]], segs: [[0.49, 0.42, 0.49, 1.06]] },
  r: { w: 0.40, segs: [[0.10, 0.42, 0.10, 0.88]], arcs: [[0.26, 0.56, 0.16, PI, 1.75 * PI]] },
  s: { w: 0.48, arcs: [[0.24, 0.53, 0.13, PI / 2, TAU - 0.3], [0.24, 0.76, 0.13, -PI / 2, PI - 0.3]] },
  t: { w: 0.38, segs: [[0.18, 0.20, 0.18, 0.78], [0.06, 0.42, 0.32, 0.42]], arcs: [[0.28, 0.78, 0.10, PI / 2, PI]] },
  u: { w: 0.56, segs: [[0.08, 0.42, 0.08, 0.68], [0.48, 0.42, 0.48, 0.88]], arcs: [[0.28, 0.68, 0.20, 0, PI]] },
  v: { w: 0.54, segs: [[0.06, 0.42, 0.27, 0.88], [0.27, 0.88, 0.48, 0.42]] },
  w: { w: 0.76, segs: [[0.06, 0.42, 0.20, 0.88], [0.20, 0.88, 0.38, 0.52], [0.38, 0.52, 0.56, 0.88], [0.56, 0.88, 0.70, 0.42]] },
  x: { w: 0.52, segs: [[0.08, 0.42, 0.44, 0.88], [0.44, 0.42, 0.08, 0.88]] },
  y: { w: 0.54, segs: [[0.06, 0.42, 0.27, 0.84], [0.48, 0.42, 0.20, 1.06]] },
  z: { w: 0.50, segs: [[0.08, 0.42, 0.42, 0.42], [0.42, 0.42, 0.08, 0.88], [0.08, 0.88, 0.42, 0.88]] },

  // --- Digits 0-9 ---
  "0": { w: 0.62, arcs: [[0.31, 0.50, 0.26, 0, TAU]], segs: [[0.14, 0.70, 0.48, 0.30]] },
  "1": { w: 0.46, segs: [[0.26, 0.12, 0.26, 0.88], [0.12, 0.26, 0.26, 0.12], [0.10, 0.88, 0.42, 0.88]] },
  "2": { w: 0.58, arcs: [[0.29, 0.32, 0.20, -PI, 0.45]], segs: [[0.46, 0.42, 0.08, 0.88], [0.08, 0.88, 0.52, 0.88]] },
  "3": { w: 0.58, arcs: [[0.28, 0.31, 0.19, -PI * 0.85, PI / 2], [0.28, 0.69, 0.19, -PI / 2, PI * 0.85]] },
  "4": { w: 0.62, segs: [[0.44, 0.88, 0.44, 0.12], [0.44, 0.12, 0.08, 0.64], [0.08, 0.64, 0.56, 0.64]] },
  "5": { w: 0.58, segs: [[0.48, 0.12, 0.14, 0.12], [0.14, 0.12, 0.12, 0.48]], arcs: [[0.28, 0.66, 0.22, -PI * 0.72, PI * 0.82]] },
  "6": { w: 0.60, arcs: [[0.30, 0.66, 0.22, 0, TAU], [0.36, 0.44, 0.32, PI, 1.48 * PI]] },
  "7": { w: 0.56, segs: [[0.08, 0.12, 0.50, 0.12], [0.50, 0.12, 0.20, 0.88]] },
  "8": { w: 0.60, arcs: [[0.30, 0.31, 0.18, 0, TAU], [0.30, 0.68, 0.20, 0, TAU]] },
  "9": { w: 0.60, arcs: [[0.30, 0.34, 0.22, 0, TAU], [0.24, 0.56, 0.32, 0, 0.48 * PI]] },

  // --- Common Punctuation ---
  " ": { w: 0.34 },
  "-": { w: 0.44, segs: [[0.08, 0.54, 0.36, 0.54]] },
  "_": { w: 0.52, segs: [[0.06, 0.90, 0.46, 0.90]] },
  ".": { w: 0.26, dots: [[0.13, 0.84, 0.055]] },
  ",": { w: 0.26, segs: [[0.14, 0.82, 0.08, 0.98]], dots: [[0.14, 0.82, 0.045]] },
  ":": { w: 0.26, dots: [[0.13, 0.44, 0.05], [0.13, 0.82, 0.05]] },
  ";": { w: 0.26, dots: [[0.13, 0.44, 0.05], [0.13, 0.82, 0.045]], segs: [[0.13, 0.82, 0.08, 0.98]] },
  "/": { w: 0.46, segs: [[0.38, 0.12, 0.08, 0.90]] },
  "\\": { w: 0.46, segs: [[0.08, 0.12, 0.38, 0.90]] },
  "+": { w: 0.56, segs: [[0.08, 0.54, 0.48, 0.54], [0.28, 0.34, 0.28, 0.74]] },
  "=": { w: 0.56, segs: [[0.08, 0.42, 0.48, 0.42], [0.08, 0.66, 0.48, 0.66]] },
  "[": { w: 0.36, segs: [[0.26, 0.10, 0.12, 0.10], [0.12, 0.10, 0.12, 0.92], [0.12, 0.92, 0.26, 0.92]] },
  "]": { w: 0.36, segs: [[0.10, 0.10, 0.24, 0.10], [0.24, 0.10, 0.24, 0.92], [0.24, 0.92, 0.10, 0.92]] },
  "(": { w: 0.36, arcs: [[0.42, 0.50, 0.34, PI * 0.65, PI * 1.35]] },
  ")": { w: 0.36, arcs: [[-0.06, 0.50, 0.34, -PI * 0.35, PI * 0.35]] },
  "'": { w: 0.24, segs: [[0.12, 0.12, 0.12, 0.34]] },
  '"': { w: 0.38, segs: [[0.12, 0.12, 0.12, 0.34], [0.26, 0.12, 0.26, 0.34]] },
  "`": { w: 0.30, segs: [[0.10, 0.12, 0.22, 0.28]] },
  "!": { w: 0.28, segs: [[0.14, 0.12, 0.14, 0.64]], dots: [[0.14, 0.84, 0.05]] },
  "?": { w: 0.54, arcs: [[0.27, 0.30, 0.18, -PI, PI / 2]], segs: [[0.27, 0.48, 0.27, 0.64]], dots: [[0.27, 0.84, 0.05]] },
  "#": { w: 0.62, segs: [[0.22, 0.14, 0.16, 0.86], [0.46, 0.14, 0.40, 0.86], [0.06, 0.38, 0.56, 0.38], [0.04, 0.64, 0.54, 0.64]] },
  "@": { w: 0.78, arcs: [[0.39, 0.52, 0.34, 0.55, TAU], [0.39, 0.52, 0.16, 0, TAU]], segs: [[0.55, 0.38, 0.55, 0.66]] },
  "…": { w: 0.64, dots: [[0.12, 0.84, 0.05], [0.32, 0.84, 0.05], [0.52, 0.84, 0.05]] },
};

function glyphFor(ch: string): Glyph {
  return GLYPHS[ch] ?? GLYPHS[ch.toUpperCase()] ?? GLYPHS["?"]!;
}

function measureText(text: string, height: number, tracking: number): number {
  const chars = [...text];
  let total = 0;
  for (let i = 0; i < chars.length; i++) {
    total += glyphFor(chars[i]!).w * height;
    if (i < chars.length - 1) total += tracking;
  }
  return total;
}

/** Rasterizes a string using smooth SDF rounded strokes onto `rgba`. */
function drawText(
  rgba: Uint8Array,
  imgW: number,
  imgH: number,
  text: string,
  startX: number,
  topY: number,
  height: number,
  strokeRadius: number,
  tracking: number,
  color: readonly [number, number, number],
  opacity = 1,
): void {
  const [cr, cg, cb] = color;
  let cursorX = startX;
  for (const ch of [...text]) {
    const g = glyphFor(ch);
    const gw = g.w * height;
    const minX = Math.max(0, Math.floor(cursorX - strokeRadius - 3));
    const maxX = Math.min(imgW - 1, Math.ceil(cursorX + gw + strokeRadius + 3));
    const minY = Math.max(0, Math.floor(topY - strokeRadius - 3));
    const maxY = Math.min(imgH - 1, Math.ceil(topY + height * 1.15 + strokeRadius + 3));

    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5;
        let d = Infinity;
        if (g.segs) {
          for (const [ax, ay, bx, by] of g.segs) {
            const sd = distToSegment(px, py, cursorX + ax * height, topY + ay * height, cursorX + bx * height, topY + by * height);
            if (sd < d) d = sd;
          }
        }
        if (g.arcs) {
          for (const [cx, cy, r, a0, a1] of g.arcs) {
            const ad = distToArc(px, py, cursorX + cx * height, topY + cy * height, r * height, a0, a1);
            if (ad < d) d = ad;
          }
        }
        if (g.dots) {
          for (const [cx, cy, r] of g.dots) {
            const dd = Math.hypot(px - (cursorX + cx * height), py - (topY + cy * height)) - r * height;
            if (dd < d) d = dd;
          }
        }
        const cov = Math.min(1, Math.max(0, strokeRadius + 0.65 - d));
        if (cov > 0.005) {
          blendOver(rgba, (y * imgW + x) * 4, cr, cg, cb, cov * opacity);
        }
      }
    }
    cursorX += gw + tracking;
  }
}

/** Draws a frosted-glass / beveled rounded rectangle onto `rgba`. */
function drawRoundedRect(
  rgba: Uint8Array,
  imgW: number,
  imgH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  opts: {
    topColor: readonly [number, number, number];
    bottomColor: readonly [number, number, number];
    alpha: number;
    borderColor?: readonly [number, number, number];
    borderAlpha?: number;
    shadow?: boolean;
  },
): void {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const halfW = w / 2;
  const halfH = h / 2;
  const pad = opts.shadow ? 20 : 2;
  const minX = Math.max(0, Math.floor(x - pad));
  const maxX = Math.min(imgW - 1, Math.ceil(x + w + pad));
  const minY = Math.max(0, Math.floor(y - pad));
  const maxY = Math.min(imgH - 1, Math.ceil(y + h + pad + 8));

  for (let py = minY; py <= maxY; py++) {
    const ny = Math.min(1, Math.max(0, (py - y) / Math.max(h, 1)));
    const fr = opts.topColor[0] + (opts.bottomColor[0] - opts.topColor[0]) * ny;
    const fg = opts.topColor[1] + (opts.bottomColor[1] - opts.topColor[1]) * ny;
    const fb = opts.topColor[2] + (opts.bottomColor[2] - opts.topColor[2]) * ny;
    for (let px = minX; px <= maxX; px++) {
      const i = (py * imgW + px) * 4;
      if (opts.shadow) {
        const sd = roundedBoxSDF(px + 0.5, py + 0.5, cx, cy + 5, halfW, halfH, radius);
        if (sd > -1 && sd < 20) {
          const s = sd <= 0 ? 1 : Math.exp(-(sd * sd) / (2 * 7.5 * 7.5));
          blendOver(rgba, i, 0, 0, 0, 0.36 * s);
        }
      }
      const d = roundedBoxSDF(px + 0.5, py + 0.5, cx, cy, halfW, halfH, radius);
      const fillCov = Math.min(1, Math.max(0, 0.5 - d));
      if (fillCov > 0.004) {
        blendOver(rgba, i, fr, fg, fb, fillCov * opts.alpha);
      }
      if (opts.borderColor && opts.borderAlpha && d > -1.7 && d < 0.8) {
        const borderCov = Math.min(1, Math.max(0, 1 - Math.abs(d + 0.5) / 1.1));
        if (borderCov > 0.004) {
          // Slightly brighter top rim for subtle macOS glass specular feel.
          const topBoost = ny < 0.25 ? 1.25 : 0.85;
          blendOver(
            rgba,
            i,
            opts.borderColor[0],
            opts.borderColor[1],
            opts.borderColor[2],
            Math.min(1, borderCov * opts.borderAlpha * topBoost),
          );
        }
      }
    }
  }
}

/**
 * Renders one keystroke HUD badge PNG (`[⌘] [K]`, `[Esc]`, or `[⌨ wbi]`)
 * sized proportionally for `frameWidth`. Returns the written image dimensions.
 */
export function writeKeyBadgePng(
  path: string,
  event: KeyOverlayEvent,
  frameWidth = 1920,
): { width: number; height: number } {
  const scale = frameWidth < 1200 ? 0.92 : 1.0;
  const margin = Math.round(18 * scale);
  const textH = Math.round(24 * scale);
  const tracking = Math.round(3 * scale);
  const stroke = 1.65 * scale;

  if (event.kind === "chord") {
    const capH = Math.round(46 * scale);
    const capPadX = Math.round(14 * scale);
    const capGap = Math.round(8 * scale);
    const pillPadX = Math.round(12 * scale);
    const pillPadY = Math.round(10 * scale);

    const caps = event.keys.map((label) => {
      const tw = measureText(label, textH, tracking);
      const w = Math.max(capH, Math.round(tw + capPadX * 2));
      return { label, tw, w };
    });

    const innerW = caps.reduce((sum, c) => sum + c.w, 0) + Math.max(0, caps.length - 1) * capGap;
    const pillW = innerW + pillPadX * 2;
    const pillH = capH + pillPadY * 2;
    const imgW = pillW + margin * 2;
    const imgH = pillH + margin * 2 + 6;
    const rgba = new Uint8Array(imgW * imgH * 4);

    // Outer frosted dark pill container.
    drawRoundedRect(rgba, imgW, imgH, margin, margin, pillW, pillH, Math.round(16 * scale), {
      topColor: [18, 24, 38],
      bottomColor: [11, 15, 25],
      alpha: 0.86,
      borderColor: [255, 255, 255],
      borderAlpha: 0.22,
      shadow: true,
    });

    // Individual tactile macOS keycap tiles.
    let cx = margin + pillPadX;
    const cy = margin + pillPadY;
    for (const cap of caps) {
      drawRoundedRect(rgba, imgW, imgH, cx, cy, cap.w, capH, Math.round(10 * scale), {
        topColor: [48, 56, 74],
        bottomColor: [30, 36, 50],
        alpha: 0.96,
        borderColor: [255, 255, 255],
        borderAlpha: 0.26,
      });
      const tx = cx + (cap.w - cap.tw) / 2;
      const ty = cy + (capH - textH) / 2;
      drawText(rgba, imgW, imgH, cap.label, tx, ty, textH, stroke, tracking, [248, 250, 252], 0.98);
      cx += cap.w + capGap;
    }

    writeRgbaPng(path, imgW, imgH, rgba);
    return { width: imgW, height: imgH };
  }

  // Typing pill: [ ⌨  typed text ]
  const text = event.keys[0] ?? "";
  const iconH = Math.round(22 * scale);
  const iconW = measureText("⌨", iconH, 0);
  const iconGap = Math.round(12 * scale);
  const tw = measureText(text, textH, tracking);
  const pillPadX = Math.round(20 * scale);
  const pillH = Math.round(56 * scale);
  const pillW = Math.round(pillPadX * 2 + iconW + iconGap + tw);
  const imgW = pillW + margin * 2;
  const imgH = pillH + margin * 2 + 6;
  const rgba = new Uint8Array(imgW * imgH * 4);

  drawRoundedRect(rgba, imgW, imgH, margin, margin, pillW, pillH, Math.round(16 * scale), {
    topColor: [18, 24, 38],
    bottomColor: [11, 15, 25],
    alpha: 0.88,
    borderColor: [255, 255, 255],
    borderAlpha: 0.24,
    shadow: true,
  });

  const iconX = margin + pillPadX;
  const iconY = margin + (pillH - iconH) / 2;
  drawText(rgba, imgW, imgH, "⌨", iconX, iconY, iconH, stroke * 0.9, 0, [147, 197, 253], 0.95);

  const textX = iconX + iconW + iconGap;
  const textY = margin + (pillH - textH) / 2;
  drawText(rgba, imgW, imgH, text, textX, textY, textH, stroke, tracking, [248, 250, 252], 0.98);

  writeRgbaPng(path, imgW, imgH, rgba);
  return { width: imgW, height: imgH };
}
