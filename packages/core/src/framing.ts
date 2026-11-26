// Presentation framing and virtual cursor overlay math for Screen Studio-style
// promo renders: custom gradient/solid/image backdrops, rounded corners, drop
// shadow, outer padding, and eased virtual cursor trajectories from event logs.

import type { Modifier } from "@dolly/protocol";
import { UsageError, type Size } from "./geometry.ts";
import type { LogEntry } from "./events.ts";
import { formatKeyChord } from "./gestures.ts";

export interface GradientBackdrop {
  kind: "gradient";
  from: string;
  to: string;
  angle?: number;
}

export interface SolidBackdrop {
  kind: "solid";
  color: string;
}

export interface ImageBackdrop {
  kind: "image";
  path: string;
}

export type Backdrop = GradientBackdrop | SolidBackdrop | ImageBackdrop;

/** Curated presentation backdrops for app promo videos. */
export const BACKDROP_PRESETS: Record<string, Backdrop> = {
  midnight: { kind: "gradient", from: "#0f172a", to: "#1e1b4b" },
  slate: { kind: "gradient", from: "#1e293b", to: "#0f172a" },
  ocean: { kind: "gradient", from: "#0c4a6e", to: "#1e3a8a" },
  sunset: { kind: "gradient", from: "#4c1d95", to: "#9d174d" },
  forest: { kind: "gradient", from: "#064e3b", to: "#0f172a" },
  paper: { kind: "gradient", from: "#f5f5f7", to: "#e4e6ec" },
  studio: { kind: "gradient", from: "#cfd6e0", to: "#9aa5b4" },
  aurora: { kind: "gradient", from: "#0f2027", to: "#2c5364" },
};

const HEX = /^#?([0-9a-fA-F]{6})$/;

function normalizeHex(raw: string): string | null {
  const m = raw.trim().match(HEX);
  return m ? `#${m[1]!.toLowerCase()}` : null;
}

export function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, "");
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

/**
 * Parses a backdrop spec:
 * - preset name: `midnight`, `ocean`, `sunset`, `slate`, `paper`, `studio`, `forest`, `aurora`
 * - solid hex: `#111318` or `0x111318`
 * - gradient: `grad:#0f172a:#1e3a8a`
 * - image path: `/path/to/wallpaper.png` or `~/wall.jpg`
 */
export function parseBackdrop(spec: string): Backdrop {
  const trimmed = spec.trim();
  if (!trimmed) throw new UsageError("backdrop cannot be empty");
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(BACKDROP_PRESETS, lower)) return BACKDROP_PRESETS[lower]!;
  if (lower.startsWith("grad:") || lower.startsWith("gradient:")) {
    const parts = trimmed.split(":").slice(1);
    if (parts.length !== 2) throw new UsageError(`bad gradient ${JSON.stringify(spec)}, want grad:#RRGGBB:#RRGGBB`);
    const from = normalizeHex(parts[0]!);
    const to = normalizeHex(parts[1]!);
    if (!from || !to) throw new UsageError(`bad gradient colors in ${JSON.stringify(spec)}`);
    return { kind: "gradient", from, to };
  }
  const solid = normalizeHex(trimmed.replace(/^0x/i, "#"));
  if (solid) return { kind: "solid", color: solid };
  if (/[./~\\]/.test(trimmed)) return { kind: "image", path: trimmed };
  throw new UsageError(
    `unknown backdrop ${JSON.stringify(spec)}; use a preset (${Object.keys(BACKDROP_PRESETS).join(", ")}), #RRGGBB, grad:#A:#B, or an image path`,
  );
}

export interface FramedPlacement {
  /** Scaled window dimensions inside the output frame (even integers). */
  width: number;
  height: number;
  /** Top-left offset of the window inside the output frame. */
  x: number;
  y: number;
  /** Corner radius in output pixels. */
  radius: number;
}

/**
 * Computes where a source window sits inside an output frame when framed with
 * outer `padding` pixels on every side.
 */
export function framedPlacement(source: Size, out: Size, padding: number, radius: number): FramedPlacement {
  const [srcW, srcH] = source;
  const [outW, outH] = out;
  const pad = Math.max(0, Math.min(Math.round(padding), Math.floor(Math.min(outW, outH) * 0.35)));
  const availW = Math.max(2, outW - pad * 2);
  const availH = Math.max(2, outH - pad * 2);
  const scale = Math.min(availW / srcW, availH / srcH);
  const width = Math.max(2, Math.floor((srcW * scale) / 2) * 2);
  const height = Math.max(2, Math.floor((srcH * scale) / 2) * 2);
  const x = Math.floor((outW - width) / 2);
  const y = Math.floor((outH - height) / 2);
  const clampedRadius = Math.max(0, Math.min(Math.round(radius), Math.floor(Math.min(width, height) / 4)));
  return { width, height, x, y, radius: clampedRadius };
}

export interface CursorPoint {
  t: number;
  /** Normalized 0..1 inside the recorded window. */
  x: number;
  y: number;
  click?: boolean;
}

/**
 * Extracts a clean time-ordered cursor trajectory (normalized 0..1 inside the
 * recorded window) from a take's `events.jsonl` records.
 */
export function cursorTrackFromEvents(records: readonly LogEntry[]): CursorPoint[] {
  const capture = records.find((r) => (r.verb === "capture" || r.verb === "record") && r.frame);
  if (!capture?.frame) return [];
  const origin = capture.t;
  const [fx, fy, fw, fh] = capture.frame;
  if (fw <= 0 || fh <= 0) return [];

  const points: CursorPoint[] = [];
  for (const r of records) {
    if (!r.to) continue;
    const nx = Math.max(0, Math.min(1, (r.to.x - fx) / fw));
    const ny = Math.max(0, Math.min(1, (r.to.y - fy) / fh));
    const tStart = Math.max(0, (r.t - origin) / 1000);
    const tEnd = Math.max(tStart, ((r.end ?? r.t) - origin) / 1000);
    const isClick = r.verb === "click" || r.verb === "drag";
    if (points.length === 0) {
      points.push({ t: 0, x: nx, y: ny });
    }
    if (tEnd > tStart + 0.05) {
      // Hold previous position until move starts, then glide smoothly to arrival.
      const prev = points[points.length - 1]!;
      if (tStart > prev.t + 0.02) {
        points.push({ t: round3(tStart), x: prev.x, y: prev.y });
      }
      points.push({ t: round3(tEnd), x: round4(nx), y: round4(ny), ...(isClick ? { click: true } : {}) });
    } else {
      points.push({ t: round3(tStart), x: round4(nx), y: round4(ny), ...(isClick ? { click: true } : {}) });
    }
  }
  return points;
}

/**
 * Builds an ffmpeg piecewise smoothstep expression for a 1D cursor coordinate
 * (in output pixels) across `points`.
 */
export function cursorAxisExpression(points: readonly { t: number; v: number }[]): string {
  if (points.length === 0) return "0";
  if (points.length === 1) return points[0]!.v.toFixed(1);
  // Build nested if(lt(t, t1), seg0, if(lt(t, t2), seg1, ... last))
  let expr = points[points.length - 1]!.v.toFixed(1);
  for (let i = points.length - 2; i >= 0; i--) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dt = b.t - a.t;
    let seg: string;
    if (dt <= 0.001 || Math.abs(b.v - a.v) < 0.5) {
      seg = a.v.toFixed(1);
    } else {
      // Smoothstep u = (t - a.t) / dt; s = u*u*(3 - 2*u)
      const u = `((t-${a.t.toFixed(3)})/${dt.toFixed(3)})`;
      const s = `(${u}*${u}*(3-2*${u}))`;
      seg = `(${a.v.toFixed(1)}+${(b.v - a.v).toFixed(1)}*${s})`;
    }
    expr = `if(lt(t,${b.t.toFixed(3)}),${seg},${expr})`;
  }
  return expr;
}

export interface CursorHighlight {
  /** Highlight halo RGB hex color (e.g. "#facc15"). */
  color: string;
  /** Halo radius in output pixels. */
  radius: number;
  /** Halo base opacity (0..1). */
  opacity: number;
}

export const CURSOR_HIGHLIGHT_PRESETS: Record<string, string> = {
  yellow: "#facc15",
  amber: "#f59e0b",
  cyan: "#38bdf8",
  blue: "#60a5fa",
  coral: "#fb7185",
  red: "#f87171",
  mint: "#34d399",
  green: "#4ade80",
  purple: "#a78bfa",
  violet: "#c084fc",
  white: "#ffffff",
};

/**
 * Parses a cursor highlight spec:
 * - `false` / `"none"` / `"off"` / `"false"` -> null (disabled)
 * - `true` / `"on"` / `"true"` -> default vivid yellow spotlight (`#facc15`)
 * - preset name (`yellow`, `cyan`, `coral`, `mint`, `purple`, `white`, ...)
 * - `#RRGGBB` or `0xRRGGBB` hex color
 */
export function parseCursorHighlight(spec: string | boolean | undefined | null): CursorHighlight | null {
  if (spec === undefined || spec === null || spec === false) return null;
  if (spec === true) return { color: CURSOR_HIGHLIGHT_PRESETS.yellow!, radius: 24, opacity: 0.42 };
  const trimmed = spec.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "off" || lower === "false") return null;
  if (lower === "on" || lower === "true") return { color: CURSOR_HIGHLIGHT_PRESETS.yellow!, radius: 24, opacity: 0.42 };
  if (Object.hasOwn(CURSOR_HIGHLIGHT_PRESETS, lower)) {
    return { color: CURSOR_HIGHLIGHT_PRESETS[lower]!, radius: 24, opacity: 0.42 };
  }
  const hex = normalizeHex(trimmed.replace(/^0x/i, "#"));
  if (hex) return { color: hex, radius: 24, opacity: 0.42 };
  throw new UsageError(
    `unknown cursor highlight ${JSON.stringify(spec)}; use a preset (${Object.keys(CURSOR_HIGHLIGHT_PRESETS).join(", ")}), #RRGGBB, or off`,
  );
}

export interface KeyOverlayEvent {
  /** Seconds from capture start when the keycap HUD appears. */
  start: number;
  /** Seconds from capture start when the keycap HUD disappears. */
  end: number;
  /** Individual keycap tokens (e.g. ["⌘", "K"]) for chords, or [text] for typed text. */
  keys: string[];
  /** "chord" draws tactile macOS keycaps; "type" draws a sleek typing pill. */
  kind: "chord" | "type";
}

const isModifier = (m: unknown): m is Modifier =>
  m === "cmd" || m === "shift" || m === "alt" || m === "ctrl";

/**
 * Extracts non-overlapping keystroke HUD overlay events from a take's
 * `events.jsonl` records (`key` and `type` verbs).
 */
export function keyEventsFromEvents(records: readonly LogEntry[]): KeyOverlayEvent[] {
  const capture = records.find((r) => (r.verb === "capture" || r.verb === "record") && typeof r.t === "number");
  if (!capture) return [];
  const origin = capture.t;

  const raw: KeyOverlayEvent[] = [];
  for (const r of records) {
    if (r.verb === "key" && typeof r.key === "number") {
      const start = Math.max(0, (r.t - origin) / 1000);
      const mods: Modifier[] = Array.isArray(r.modifiers) ? r.modifiers.filter(isModifier) : [];
      const keys = formatKeyChord(r.key, mods);
      raw.push({ start: round3(start), end: round3(start + 1.15), keys, kind: "chord" });
    } else if (r.verb === "type" && typeof r.text === "string" && r.text.trim().length > 0) {
      const start = Math.max(0, (r.t - origin) / 1000);
      const endMs = typeof r.end === "number" ? Math.max(r.end, r.t) : r.t;
      const clean = r.text.replace(/\s+/g, " ").trim();
      const display = clean.length > 26 ? `${clean.slice(0, 25)}…` : clean;
      const dur = Math.max(1.2, Math.min(2.6, (endMs - r.t) / 1000 + 0.9 + display.length * 0.04));
      raw.push({ start: round3(start), end: round3(start + dur), keys: [display], kind: "type" });
    }
  }

  raw.sort((a, b) => a.start - b.start);

  // Prevent overlapping HUD badges by trimming each badge right before the next begins.
  const out: KeyOverlayEvent[] = [];
  for (let i = 0; i < raw.length; i++) {
    const cur = { ...raw[i]! };
    const next = raw[i + 1];
    if (next && cur.end > next.start - 0.04) {
      cur.end = round3(Math.max(cur.start + 0.2, next.start - 0.04));
    }
    if (cur.end > cur.start + 0.05) out.push(cur);
  }
  return out;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
