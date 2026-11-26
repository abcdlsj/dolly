// Window choice and control geometry, from what a driver reports.

import type { Control, Window } from "@dolly/protocol";

export type Frame = readonly [x: number, y: number, width: number, height: number];

export function frameOf(window: Window): Frame {
  return [window.x, window.y, window.width, window.height];
}

/**
 * The largest on-screen window of an app, the usual target for a film: the
 * window whose frame pointer coordinates are relative to. Prefers normal
 * windows (layer 0), and falls back to visible popovers / floating panels
 * (e.g. menu bar apps at layer 25 or 101) when no layer-0 window is on screen.
 */
export function pickWindow(windows: readonly Window[], pid: number, size?: { width?: number; height?: number }): Window | null {
  let normal: Window | null = null;
  let overlay: Window | null = null;
  for (const window of windows) {
    if (window.pid !== pid || !window.onScreen) continue;
    if (size?.width !== undefined && Math.trunc(window.width) !== size.width) continue;
    if (size?.height !== undefined && Math.trunc(window.height) !== size.height) continue;
    if (window.layer === 0) {
      if (!normal || window.width * window.height > normal.width * normal.height) normal = window;
    } else if (window.width >= 40 && window.height >= 40) {
      if (!overlay || window.width * window.height > overlay.width * overlay.height) overlay = window;
    }
  }
  return normal ?? overlay;
}

/** The frontmost window under a point, the one a click would land on. `windows` is front to back. */
export function windowAt(windows: readonly Window[], x: number, y: number): Window | null {
  return (
    windows.find(
      (w) => w.onScreen && w.width > 1 && x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height,
    ) ?? null
  );
}

/** A control with where to aim at it: its centre in screen points, and its frame as window fractions. */
export interface PlacedControl extends Control {
  i: number;
  center: [number, number];
  /** What a shot file's `focus` and `rect` take. */
  rect: [number, number, number, number];
}

export function placeControls(nodes: readonly Control[], window: Frame): PlacedControl[] {
  const [wx, wy, ww, wh] = window;
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const r4 = (v: number) => Math.round(v * 10000) / 10000;
  return nodes.map((node, i) => {
    const [x, y, w, h] = node.frame;
    return {
      ...node,
      i,
      frame: [r1(x), r1(y), r1(w), r1(h)],
      center: [r1(x + w / 2), r1(y + h / 2)],
      rect: [r4((x - wx) / ww), r4((y - wy) / wh), r4(w / ww), r4(h / wh)],
    };
  });
}
