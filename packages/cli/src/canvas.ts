// Fast zero-dependency RGBA PNG generator for Screen Studio-style framing:
// smooth gradient backdrops with SDF rounded-rect drop shadows, anti-aliased
// rounded corner alpha masks, and a crisp macOS-style virtual pointer sprite.

import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { hexToRgb, type Backdrop, type CursorHighlight, type FramedPlacement } from "@dolly/core";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Encodes a raw RGBA byte buffer (4 bytes/px) into a valid PNG file. */
export function writeRgbaPng(path: string, width: number, height: number, rgba: Uint8Array): void {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type None
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(raw, { level: 3 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
  writeFileSync(path, png);
}

/** Signed distance from point (px, py) to an axis-aligned rounded box. */
export function roundedBoxSDF(px: number, py: number, cx: number, cy: number, halfW: number, halfH: number, r: number): number {
  const qx = Math.abs(px - cx) - (halfW - r);
  const qy = Math.abs(py - cy) - (halfH - r);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return outside + inside - r;
}

/** Alpha-over composites straight-alpha `(sr, sg, sb, sa)` onto `rgba` at byte offset `i`. */
export function blendOver(rgba: Uint8Array, i: number, sr: number, sg: number, sb: number, sa: number): void {
  if (sa <= 0) return;
  const srcA = Math.min(1, sa);
  const dstA = (rgba[i + 3] ?? 0) / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  const dr = rgba[i] ?? 0;
  const dg = rgba[i + 1] ?? 0;
  const db = rgba[i + 2] ?? 0;
  rgba[i] = Math.round((sr * srcA + dr * dstA * (1 - srcA)) / outA);
  rgba[i + 1] = Math.round((sg * srcA + dg * dstA * (1 - srcA)) / outA);
  rgba[i + 2] = Math.round((sb * srcA + db * dstA * (1 - srcA)) / outA);
  rgba[i + 3] = Math.round(outA * 255);
}

/**
 * Writes a full-frame gradient or solid backdrop PNG, optionally baking a
 * soft multi-stop SDF drop shadow beneath the window placement rectangle.
 */
export function writeBackdropPng(
  path: string,
  outW: number,
  outH: number,
  backdrop: Exclude<Backdrop, { kind: "image" }>,
  placement: FramedPlacement,
  shadow: boolean,
): void {
  const rgba = new Uint8Array(outW * outH * 4);
  const [r1, g1, b1] = backdrop.kind === "solid" ? hexToRgb(backdrop.color) : hexToRgb(backdrop.from);
  const [r2, g2, b2] = backdrop.kind === "solid" ? [r1, g1, b1] : hexToRgb(backdrop.to);

  const cx = placement.x + placement.width / 2;
  const cy = placement.y + placement.height / 2 + 16; // shadow shifted slightly downward
  const halfW = placement.width / 2;
  const halfH = placement.height / 2;
  const rad = placement.radius;
  const spread = 44;

  const invW = 1 / Math.max(outW - 1, 1);
  const invH = 1 / Math.max(outH - 1, 1);

  for (let y = 0; y < outH; y++) {
    const ny = y * invH;
    const rowOff = y * outW * 4;
    for (let x = 0; x < outW; x++) {
      const nx = x * invW;
      // Smooth diagonal gradient with subtle radial spotlight in the centre.
      const t = Math.min(1, Math.max(0, nx * 0.55 + ny * 0.45));
      const dx = nx - 0.5;
      const dy = ny - 0.5;
      const glow = 1 + 0.06 * Math.exp(-(dx * dx + dy * dy) * 3.5);
      let r = (r1 + (r2 - r1) * t) * glow;
      let g = (g1 + (g2 - g1) * t) * glow;
      let b = (b1 + (b2 - b1) * t) * glow;

      if (shadow) {
        const d = roundedBoxSDF(x + 0.5, y + 0.5, cx, cy, halfW, halfH, rad);
        if (d < spread) {
          // Smooth Gaussian-like falloff outside the rounded box.
          const s = d <= 0 ? 1 : Math.exp(-(d * d) / (2 * 18 * 18));
          const alpha = 0.38 * s;
          r *= 1 - alpha;
          g *= 1 - alpha;
          b *= 1 - alpha;
        }
      }

      const i = rowOff + x * 4;
      rgba[i] = Math.min(255, Math.max(0, Math.round(r)));
      rgba[i + 1] = Math.min(255, Math.max(0, Math.round(g)));
      rgba[i + 2] = Math.min(255, Math.max(0, Math.round(b)));
      rgba[i + 3] = 255;
    }
  }
  writeRgbaPng(path, outW, outH, rgba);
}

/**
 * Writes an anti-aliased rounded-rectangle alpha mask PNG (white RGB, alpha in
 * channel A — ffmpeg `alphamerge` reads luma of the mask image, so we write the
 * mask value into R, G and B as well).
 */
export function writeRoundedMaskPng(path: string, width: number, height: number, radius: number): void {
  const rgba = new Uint8Array(width * height * 4);
  const cx = width / 2;
  const cy = height / 2;
  const halfW = width / 2;
  const halfH = height / 2;
  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x++) {
      let cov = 1;
      if (radius > 0) {
        const d = roundedBoxSDF(x + 0.5, y + 0.5, cx, cy, halfW, halfH, radius);
        cov = Math.min(1, Math.max(0, 0.5 - d));
      }
      const v = Math.round(cov * 255);
      const i = rowOff + x * 4;
      rgba[i] = v;
      rgba[i + 1] = v;
      rgba[i + 2] = v;
      rgba[i + 3] = 255;
    }
  }
  writeRgbaPng(path, width, height, rgba);
}

/** Point-in-polygon helper for drawing the crisp macOS-style pointer arrow. */
function pointInPoly(px: number, py: number, poly: readonly [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distToPolyEdge(px: number, py: number, poly: readonly [number, number][]): number {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    best = Math.min(best, distToSegment(px, py, poly[j]![0], poly[j]![1], poly[i]![0], poly[i]![1]));
  }
  return best;
}

export const CURSOR_HOTSPOT: readonly [number, number] = [6, 5];
export const HIGHLIGHT_CURSOR_HOTSPOT: readonly [number, number] = [48, 48];

/**
 * Writes a crisp macOS-style black pointer with white outline and soft shadow.
 * When `highlight` is supplied, writes a `96×96` sprite with a luminous
 * spotlight halo centered on the pointer tip `(48, 48)`; otherwise writes a
 * `48×48` sprite anchored at `(6, 5)`. Returns the sprite's hotspot offset.
 */
export function writeCursorPng(
  path: string,
  highlight?: CursorHighlight | null,
): { hotspot: readonly [number, number]; size: number } {
  const size = highlight ? 96 : 48;
  const hotspot: readonly [number, number] = highlight ? HIGHLIGHT_CURSOR_HOTSPOT : CURSOR_HOTSPOT;
  const [hx, hy] = hotspot;
  const rgba = new Uint8Array(size * size * 4);
  const [hr, hg, hb] = highlight ? hexToRgb(highlight.color) : [0, 0, 0];

  // Classic macOS arrow polygon anchored at tip `(hx, hy)`.
  const arrow: [number, number][] = [
    [hx, hy],
    [hx, hy + 28],
    [hx + 7.5, hy + 21.5],
    [hx + 12.5, hy + 32.5],
    [hx + 16.5, hy + 30.8],
    [hx + 11.5, hy + 19.8],
    [hx + 20.5, hy + 19.5],
  ];
  const shadowPoly: [number, number][] = arrow.map(([x, y]) => [x + 1.5, y + 2.5]);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const i = (y * size + x) * 4;

      // 1. Optional glowing spotlight halo behind the cursor tip.
      if (highlight) {
        const dist = Math.hypot(px - hx, py - hy);
        const r = highlight.radius;
        if (dist < r + 8) {
          // Soft luminous interior disc
          const fillCov = Math.min(1, Math.max(0, r - dist + 0.5));
          const radial = 0.62 + 0.38 * (1 - Math.min(1, dist / Math.max(r, 1)));
          const fillA = fillCov * highlight.opacity * 0.72 * radial;
          // Crisp ring right around the rim
          const ringDist = Math.abs(dist - r);
          const ringA = ringDist < 2.2 ? Math.max(0, 1 - ringDist / 2.2) * Math.min(0.92, highlight.opacity * 1.95) : 0;
          // Subtle outer glow
          const glowA = dist > r ? 0.22 * highlight.opacity * Math.exp(-((dist - r) * (dist - r)) / 14) : 0;
          const haloA = Math.min(0.92, Math.max(fillA, ringA) + glowA);
          if (haloA > 0.004) blendOver(rgba, i, hr, hg, hb, haloA);
        }
      }

      // 2. Crisp macOS pointer arrow + drop shadow composited on top.
      const inside = pointInPoly(px, py, arrow);
      const edge = distToPolyEdge(px, py, arrow);
      if (inside && edge > 1.3) {
        blendOver(rgba, i, 20, 20, 24, 1);
      } else if (inside || edge <= 2.4) {
        const a = inside ? 1 : Math.max(0, Math.min(1, 2.4 - edge));
        blendOver(rgba, i, 255, 255, 255, a);
      } else {
        const sd = pointInPoly(px, py, shadowPoly) ? 0 : distToPolyEdge(px, py, shadowPoly);
        if (sd < 6) {
          const a = 0.28 * Math.exp(-(sd * sd) / 8);
          blendOver(rgba, i, 0, 0, 0, a);
        }
      }
    }
  }
  writeRgbaPng(path, size, size, rgba);
  return { hotspot, size };
}

/**
 * Writes a `96×96` concentric click-pulse ring PNG centered at `(48, 48)` for
 * brief click emphasis when cursor highlighting is active.
 */
export function writeClickRingPng(path: string, highlight: CursorHighlight): void {
  const size = 96;
  const [hx, hy] = HIGHLIGHT_CURSOR_HOTSPOT;
  const [hr, hg, hb] = hexToRgb(highlight.color);
  const rgba = new Uint8Array(size * size * 4);
  const ringR = Math.min(40, highlight.radius + 9);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x + 0.5 - hx, y + 0.5 - hy);
      const ringDist = Math.abs(dist - ringR);
      if (ringDist < 6) {
        const core = ringDist < 2.2 ? Math.max(0, 1 - ringDist / 2.2) * 0.9 : 0;
        const glow = 0.45 * Math.exp(-(ringDist * ringDist) / 9);
        const a = Math.min(0.95, Math.max(core, glow));
        if (a > 0.004) blendOver(rgba, (y * size + x) * 4, hr, hg, hb, a);
      }
    }
  }
  writeRgbaPng(path, size, size, rgba);
}
