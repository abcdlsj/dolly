// Pointer and keyboard gestures as input timelines a driver plays back.
//
// The timing here is what makes synthetic input read as a hand: a press held
// still before a drag starts, the drag threshold crossed slowly, a drop held
// long enough to film. Every platform gets the same choreography.

import type { Button, InputStep, Modifier } from "@dolly/protocol";
import type { PointerEase } from "./eases.ts";
import { UsageError } from "./geometry.ts";
import { distance, travel, type ScreenPoint } from "./pointer.ts";

/** Steps shifted to start `offset` ms later. */
export function after(offset: number, steps: readonly InputStep[]): InputStep[] {
  return steps.map((step) => ({ ...step, ms: step.ms + offset }));
}

/** When the last step happens: where the next phase of a gesture can start. */
export function end(steps: readonly InputStep[]): number {
  return steps.reduce((latest, step) => Math.max(latest, step.ms), 0);
}

export function moveSteps(
  from: ScreenPoint,
  path: readonly ScreenPoint[],
  ms: number,
  ease: PointerEase,
  dragging = false,
): InputStep[] {
  const type = dragging ? "drag" : "move";
  return travel(from, path, ms, ease).map(({ ms, x, y }) => ({ ms, type, x, y }));
}

export interface ClickOptions {
  button: Button;
  count: number;
  modifiers: Modifier[];
}

/**
 * Presses and releases where the pointer is: 30 ms down, 60 ms between
 * clicks, each press carrying its click number so the second is a double.
 * Modifiers ride on the press itself; a separate chord would type into
 * whatever has focus instead of modifying the click.
 */
export function clickSteps({ button, count, modifiers }: ClickOptions): InputStep[] {
  const steps: InputStep[] = [];
  for (let click = 1; click <= Math.max(count, 1); click++) {
    const at = (click - 1) * 90;
    steps.push({ ms: at, type: "down", button, clicks: click, modifiers });
    steps.push({ ms: at + 30, type: "up", button, clicks: click, modifiers });
  }
  return steps;
}

/** A one-point wiggle that keeps a hover timer alive without visibly moving the pointer. */
export function nudgeSteps(at: ScreenPoint, nudge: number): InputStep[] {
  if (nudge <= 0) return [];
  return [
    { ms: 0, type: "move", x: at.x + nudge, y: at.y },
    { ms: 8, type: "move", x: at.x, y: at.y },
  ];
}

export interface DragOptions {
  via: readonly ScreenPoint[];
  /** Travel time from the threshold to the drop. */
  ms: number;
  ease: PointerEase;
  /** Still before the press, once the pointer has arrived. */
  settle: number;
  /** Still after the press: what makes a view start a drag session instead of reading a click. */
  pressHold: number;
  /** Still at the drop before the release, so a drop overlay is on screen long enough to film. */
  hold: number;
}

/**
 * Everything after the pointer reaches `start`: settle, press, hold still,
 * cross the platform's drag threshold (5 pt on AppKit) slowly and in the
 * direction of travel, travel while held, hold, release.
 */
export function dragSteps(start: ScreenPoint, destination: ScreenPoint, options: DragOptions): InputStep[] {
  const span = Math.max(distance(start, destination), 1);
  const threshold = {
    x: start.x + ((destination.x - start.x) / span) * 9,
    y: start.y + ((destination.y - start.y) / span) * 9,
  };
  const press = options.settle;
  const crossing = after(press + options.pressHold, moveSteps(start, [threshold], 160, "out", true));
  const carry = after(end(crossing) + 80, moveSteps(threshold, [...options.via, destination], options.ms, options.ease, true));
  const release = end(carry) + options.hold;
  return [
    { ms: press, type: "down", button: "left", clicks: 1, modifiers: [] },
    ...crossing,
    ...carry,
    { ms: release, type: "up", button: "left", clicks: 1, modifiers: [] },
  ];
}

export function scrollSteps(dy: number, dx: number, unit: "line" | "pixel", times: number, interval: number): InputStep[] {
  return Array.from({ length: Math.max(times, 1) }, (_, i) => ({ ms: i * interval, type: "scroll" as const, dy, dx, unit }));
}

export function keySteps(code: number, modifiers: Modifier[]): InputStep[] {
  return [
    { ms: 0, type: "key", code, down: true, modifiers },
    { ms: 8, type: "key", code, down: false, modifiers },
  ];
}

/** Standard macOS virtual key codes (HIToolbox/Events.h). */
export const KEY_CODES: Record<string, number> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11,
  q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
  "]": 30, o: 31, u: 32, "[": 33, i: 34, p: 35, return: 36, enter: 36, l: 37, j: 38, "'": 39, k: 40, ";": 41, "\\": 42,
  ",": 43, "/": 44, n: 45, m: 46, ".": 47, tab: 48, space: 49, "`": 50,
  delete: 51, backspace: 51, escape: 53, esc: 53,
  f5: 96, f6: 97, f7: 98, f3: 99, f8: 100, f9: 101, f11: 103, f10: 109, f12: 111,
  home: 115, pageup: 116, forwarddelete: 117, f4: 118, end: 119, f2: 120, pagedown: 121, f1: 122,
  left: 123, right: 124, down: 125, up: 126,
};

const CHORD_MODIFIERS: Record<string, Modifier> = {
  cmd: "cmd", command: "cmd", meta: "cmd",
  shift: "shift",
  alt: "alt", option: "alt", opt: "alt",
  ctrl: "ctrl", control: "ctrl",
};

/**
 * Parses either a numeric virtual key code (`36`), a named key (`enter`, `esc`,
 * `k`, `down`), or a chord (`cmd+k`, `cmd+shift+c`, `cmd+enter`).
 */
export function parseKeySpec(spec: string, extraModifiers: readonly Modifier[] = []): { code: number; modifiers: Modifier[] } {
  const trimmed = spec.trim();
  if (!trimmed) throw new UsageError("expected a key name, chord (e.g. cmd+k) or virtual key code");
  if (/^\d+$/.test(trimmed)) {
    const code = Number(trimmed);
    return { code, modifiers: [...extraModifiers] };
  }
  const parts = trimmed.toLowerCase().split("+").filter(Boolean);
  if (!parts.length) throw new UsageError(`bad key ${JSON.stringify(spec)}`);
  const modifiers: Modifier[] = [...extraModifiers];
  const keyPart = parts.pop()!;
  for (const mod of parts) {
    const mapped = CHORD_MODIFIERS[mod];
    if (!mapped) throw new UsageError(`bad modifier ${JSON.stringify(mod)} in ${JSON.stringify(spec)}`);
    if (!modifiers.includes(mapped)) modifiers.push(mapped);
  }
  const code = /^\d+$/.test(keyPart) ? Number(keyPart) : KEY_CODES[keyPart];
  if (code === undefined) {
    throw new UsageError(`unknown key ${JSON.stringify(keyPart)} in ${JSON.stringify(spec)}; use a name like enter, esc, k, down, or a virtual key code`);
  }
  return { code, modifiers };
}

const KEY_CODE_LABELS: Record<number, string> = {
  0: "A", 1: "S", 2: "D", 3: "F", 4: "H", 5: "G", 6: "Z", 7: "X", 8: "C", 9: "V", 11: "B",
  12: "Q", 13: "W", 14: "E", 15: "R", 16: "Y", 17: "T",
  18: "1", 19: "2", 20: "3", 21: "4", 22: "6", 23: "5", 24: "=", 25: "9", 26: "7", 27: "-", 28: "8", 29: "0",
  30: "]", 31: "O", 32: "U", 33: "[", 34: "I", 35: "P", 36: "↵", 37: "L", 38: "J", 39: "'", 40: "K", 41: ";", 42: "\\",
  43: ",", 44: "/", 45: "N", 46: "M", 47: ".", 48: "⇥", 49: "Space", 50: "`",
  51: "⌫", 53: "Esc",
  96: "F5", 97: "F6", 98: "F7", 99: "F3", 100: "F8", 101: "F9", 103: "F11", 109: "F10", 111: "F12",
  115: "Home", 116: "PgUp", 117: "Del", 118: "F4", 119: "End", 120: "F2", 121: "PgDn", 122: "F1",
  123: "←", 124: "→", 125: "↓", 126: "↑",
};

const MODIFIER_ORDER: readonly Modifier[] = ["ctrl", "alt", "shift", "cmd"];
const MODIFIER_SYMBOLS: Record<Modifier, string> = {
  ctrl: "⌃",
  alt: "⌥",
  shift: "⇧",
  cmd: "⌘",
};

/** Human-readable macOS keycap label for a virtual key code. */
export function keyCodeToLabel(code: number): string {
  return KEY_CODE_LABELS[code] ?? `#${code}`;
}

/** Formats a key code + modifier list into individual macOS keycap tokens in standard order (⌃ ⌥ ⇧ ⌘ Key). */
export function formatKeyChord(code: number, modifiers: readonly Modifier[] = []): string[] {
  const mods = MODIFIER_ORDER.filter((m) => modifiers.includes(m)).map((m) => MODIFIER_SYMBOLS[m]);
  return [...mods, keyCodeToLabel(code)];
}
