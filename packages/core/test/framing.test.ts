import { describe, expect, test } from "bun:test";
import {
  formatKeyChord,
  keyCodeToLabel,
  keyEventsFromEvents,
  parseCursorHighlight,
  type LogEntry,
} from "../src/index.ts";

describe("key formatting & keystroke HUD extraction", () => {
  test("formats macOS key chords in standard modifier order", () => {
    expect(keyCodeToLabel(40)).toBe("K");
    expect(keyCodeToLabel(36)).toBe("↵");
    expect(keyCodeToLabel(53)).toBe("Esc");
    expect(formatKeyChord(40, ["cmd"])).toEqual(["⌘", "K"]);
    expect(formatKeyChord(36, ["cmd", "shift", "ctrl", "alt"])).toEqual(["⌃", "⌥", "⇧", "⌘", "↵"]);
    expect(formatKeyChord(53, [])).toEqual(["Esc"]);
  });

  test("extracts non-overlapping chord and typing events relative to capture origin", () => {
    const records: LogEntry[] = [
      { verb: "capture", t: 1000, end: 5000, frame: [0, 0, 1280, 800] },
      { verb: "key", t: 1500, end: 1520, key: 40, modifiers: ["cmd"] },
      { verb: "type", t: 2100, end: 2300, characters: 3, text: "wbi" },
      { verb: "key", t: 3600, end: 3610, key: 36 },
    ];
    const events = keyEventsFromEvents(records);
    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ start: 0.5, end: 1.06, keys: ["⌘", "K"], kind: "chord" });
    expect(events[1]!.kind).toBe("type");
    expect(events[1]!.keys).toEqual(["wbi"]);
    expect(events[1]!.start).toBe(1.1);
    expect(events[1]!.end).toBeLessThan(2.6);
    expect(events[2]).toEqual({ start: 2.6, end: 3.75, keys: ["↵"], kind: "chord" });
  });
});

describe("cursor highlight parsing", () => {
  test("parses booleans, presets, hex colors, and off states", () => {
    expect(parseCursorHighlight(undefined)).toBeNull();
    expect(parseCursorHighlight(false)).toBeNull();
    expect(parseCursorHighlight("off")).toBeNull();
    expect(parseCursorHighlight("none")).toBeNull();
    expect(parseCursorHighlight(true)).toMatchObject({ color: "#facc15" });
    expect(parseCursorHighlight("cyan")).toMatchObject({ color: "#38bdf8" });
    expect(parseCursorHighlight("#ff5500")).toMatchObject({ color: "#ff5500" });
    expect(() => parseCursorHighlight("sparkle")).toThrow();
  });
});
