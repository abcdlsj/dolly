import { describe, expect, it } from "bun:test";
import { activeWorkBlockingReason, FlushRegistry, parseStudioHandoff } from "../src/updater.tsx";
import type { Film } from "../src/model/types.ts";

function makeFilm(overrides: Partial<Film> = {}): Film {
  return {
    id: "film-1",
    app: { name: "Margin", path: "/Applications/Margin.app", version: "1.0", tint: "#1d1d1f" },
    createdAt: 1,
    finishedAt: null,
    formats: ["website"],
    length: 30,
    ask: "key",
    notes: "",
    stage: "ready",
    line: "Demo",
    why: "",
    alternatives: [],
    screens: [],
    shots: [],
    question: null,
    doing: "",
    frame: null,
    outputs: [],
    privateCopy: true,
    paused: false,
    heldByYou: false,
    steps: 0,
    cost: 0,
    etaMinutes: null,
    version: 1,
    error: null,
    log: [],
    ...overrides,
  };
}

describe("FlushRegistry", () => {
  it("flushes participants, merges captured state, and separates hard vs soft blocks", async () => {
    const registry = new FlushRegistry();
    const flushed: string[] = [];

    const offA = registry.register({
      id: "store",
      flushBeforeRestart: () => {
        flushed.push("store");
      },
      captureState: () => ({ page: "film", filmId: "film-42" }),
    });
    registry.register({
      id: "sheet",
      softBlock: true,
      getBlockingReason: () => "creating a new film",
      captureState: () => ({ filmTimelinePos: 14.25 }),
    });

    expect(registry.getBlockingReasons(true)).toEqual(["creating a new film"]);
    expect(registry.getBlockingReasons(false)).toEqual([]);

    await registry.flushAll();
    expect(flushed).toEqual(["store"]);
    expect(registry.captureAll()).toEqual({ page: "film", filmId: "film-42", filmTimelinePos: 14.25 });

    offA();
    expect(registry.captureAll()).toEqual({ filmTimelinePos: 14.25 });
  });

  it("aborts restart when any flush participant throws", async () => {
    const registry = new FlushRegistry();
    registry.register({
      id: "failing-store",
      flushBeforeRestart: async () => {
        throw new Error("disk full");
      },
    });
    await expect(registry.flushAll()).rejects.toThrow("disk full");
  });
});

describe("activeWorkBlockingReason", () => {
  it("blocks during active recording/rendering and allows paused, errored, or ready films", () => {
    expect(activeWorkBlockingReason([makeFilm({ stage: "ready" })])).toBeNull();
    expect(activeWorkBlockingReason([makeFilm({ stage: "filming", paused: true })])).toBeNull();
    expect(activeWorkBlockingReason([makeFilm({ stage: "filming", error: "stopped" })])).toBeNull();
    expect(activeWorkBlockingReason([makeFilm({ stage: "filming" })])).toBe("recording Margin");
    expect(activeWorkBlockingReason([makeFilm({ stage: "final" })])).toBe("rendering Margin");
    expect(activeWorkBlockingReason([makeFilm({ stage: "explore" })])).toBe("working on Margin");
  });
});

describe("parseStudioHandoff", () => {
  it("validates fields and ignores invalid types", () => {
    expect(
      parseStudioHandoff({
        page: "film",
        filmId: "film-9",
        libraryFilter: "ready",
        libraryQuery: "margin",
        filmInspector: false,
        filmFormat: "social",
        filmTimelinePos: 8.5,
        filmDraftMessage: "tighten intro",
      }),
    ).toEqual({
      page: "film",
      filmId: "film-9",
      libraryFilter: "ready",
      libraryQuery: "margin",
      filmInspector: false,
      filmFormat: "social",
      filmTimelinePos: 8.5,
      filmDraftMessage: "tighten intro",
    });

    expect(
      parseStudioHandoff({
        page: "invalid",
        filmTimelinePos: -5,
        filmFormat: "unknown",
      }),
    ).toEqual({});
  });
});
