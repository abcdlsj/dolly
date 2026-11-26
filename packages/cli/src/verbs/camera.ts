// `dolly camera`: eased camera moves over a window recording.
//
//   dolly camera --input take.mp4 --out push-in.mp4 \
//       --keys 0:1.0:0.5:0.5 0.4:1.0:0.5:0.5 2.6:1.28:0.18:0.34 --strip strip.jpg
//   dolly camera --shot shot.json --out film.mp4
//   dolly camera --shot shot.json --explain     # keyframes and warnings, no render
//
// Planning lives in @dolly/core; this file only reads files and runs ffmpeg.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import {
  buildFilter,
  Camera,
  cursorAxisExpression,
  cursorTrackFromEvents,
  framedPlacement,
  keyEventsFromEvents,
  parseAspect,
  parseBackdrop,
  parseCursorHighlight,
  parseKeyframe,
  shotFor,
  UsageError,
  type BeatSpec,
  type Fit,
  type Key,
  type KeyOverlayEvent,
  type LogEntry,
  type Size,
} from "@dolly/core";
import { writeBackdropPng, writeClickRingPng, writeCursorPng, writeRoundedMaskPng } from "../canvas.ts";
import { Failure } from "../failure.ts";
import { writeKeyBadgePng } from "../keycap.ts";
import { resolveFile } from "../paths.ts";
import { verb } from "../verb.ts";

const FLAGS = [
  "input", "out", "shot", "start", "duration", "fit", "aspect", "fps", "crf", "bg",
  "backdrop", "padding", "radius", "cursor-log", "events", "cursor-highlight", "strip",
] as const;
const SWITCHES = [
  "frames", "explain", "dry-run", "shadow", "no-shadow", "keystrokes", "no-keystrokes", "no-cursor",
] as const;

interface Args {
  values: Partial<Record<(typeof FLAGS)[number], string>>;
  switches: Set<(typeof SWITCHES)[number]>;
  keys: string[] | null;
}

export const USAGE = `dolly camera (--keys t:zoom[:x:y[:ease]] … | --shot file.json|-) [--input clip|dir] [--out file]
  [--frames] [--start s] [--duration s] [--fit pad|crop] [--aspect 16:9] [--bg 0x0b0b0b]
  [--backdrop midnight|ocean|sunset|slate|paper|studio|grad:#A:#B|#HEX|img.png] [--padding 64] [--radius 16] [--shadow|--no-shadow]
  [--cursor-log|--events events.jsonl] [--cursor-highlight [yellow|cyan|coral|mint|purple|white|#HEX|off]] [--no-cursor]
  [--keystrokes|--no-keystrokes] [--fps n] [--crf n] [--strip file.jpg] [--explain] [--dry-run]`;

export function parseArgs(argv: readonly string[]): Args {
  const args: Args = { values: {}, switches: new Set(), keys: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const name = arg.startsWith("--") ? arg.slice(2) : null;
    if (name === "keys") {
      args.keys = [];
      while (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) args.keys.push(argv[++i]!);
      if (!args.keys.length) throw new UsageError("--keys needs at least one keyframe");
    } else if (name === "cursor-highlight") {
      // Allow either bare `--cursor-highlight` (defaults to yellow) or `--cursor-highlight <color>`.
      const next = argv[i + 1];
      args.values["cursor-highlight"] = next !== undefined && !next.startsWith("--") ? argv[++i]! : "yellow";
    } else if (name && (SWITCHES as readonly string[]).includes(name)) {
      args.switches.add(name as (typeof SWITCHES)[number]);
    } else if (name && (FLAGS as readonly string[]).includes(name)) {
      const value = argv[++i];
      if (value === undefined) throw new UsageError(`--${name} needs a value`);
      args.values[name as (typeof FLAGS)[number]] = value;
    } else {
      throw new UsageError(`unknown argument ${JSON.stringify(arg)}\n${USAGE}`);
    }
  }
  if ((args.keys === null) === (args.values.shot === undefined)) throw new UsageError("pass exactly one of --keys or --shot");
  return args;
}

interface ShotFile {
  source?: string;
  out?: string;
  frames?: boolean;
  start?: number;
  duration?: number;
  beats?: BeatSpec[];
  output?: {
    fit?: Fit;
    aspect?: string;
    crf?: number;
    bg?: string;
    backdrop?: string;
    padding?: number;
    radius?: number;
    shadow?: boolean;
    cursorLog?: string;
    events?: string;
    cursor?: boolean;
    cursorHighlight?: boolean | string;
    keystrokes?: boolean;
  };
}

function run(command: string, args: readonly string[]): string {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 << 20 });
  if (result.error) throw new Failure(`${command} not found`);
  if (result.status !== 0) throw new Failure(`${command} failed: ${result.stderr.trim().slice(-400)}`);
  return result.stdout;
}

function probe(path: string): { size: Size; length: number } {
  const data = JSON.parse(
    run("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=width,height:format=duration", "-of", "json", path,
    ]),
  );
  const stream = data.streams[0];
  return { size: [Number(stream.width), Number(stream.height)], length: Number(data.format?.duration ?? 0) };
}

export function frameStamps(directory: string): number[] {
  return readdirSync(directory)
    .filter((name) => extname(name) === ".png" && /^\d+$/.test(name.slice(0, -4)))
    .map((name) => Number(name.slice(0, -4)))
    .sort((a, b) => a - b);
}

/**
 * The capture rate a frame directory actually has. Frames are named by
 * millisecond stamp, so the median gap is the real interval: assuming a fixed
 * rate would retime takes captured faster or slower than it.
 */
export function frameRate(directory: string): number {
  const stamps = frameStamps(directory);
  if (stamps.length < 2) return 30;
  const gaps = stamps.slice(1).map((s, i) => s - stamps[i]!).filter((g) => g > 0).sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  return median ? 1000 / median : 30;
}

function render(args: Args, cwd: string): Record<string, unknown> {
  const { values, switches } = args;
  let shotFile: ShotFile = {};
  let base = cwd;
  if (values.shot !== undefined) {
    try {
      const path = values.shot === "-" ? "-" : resolveFile(values.shot, cwd);
      shotFile = JSON.parse(readFileSync(path === "-" ? 0 : path, "utf8"));
      if (path !== "-") base = dirname(path);
    } catch (error) {
      throw new UsageError(`cannot read shot: ${(error as Error).message}`);
    }
  }
  const output = shotFile.output ?? {};
  const fromShot = (value: unknown) => (typeof value === "string" ? join(base, value) : undefined);

  const fromFlag = (value: string | undefined) => (value === undefined ? undefined : resolveFile(value, cwd));
  const sourcePath = fromFlag(values.input) ?? fromShot(shotFile.source);
  const outPath = fromFlag(values.out) ?? fromShot(shotFile.out);
  const frames = switches.has("frames") || Boolean(shotFile.frames);
  const start = values.start !== undefined ? Number(values.start) : Number(shotFile.start ?? 0);
  const duration = values.duration !== undefined ? Number(values.duration) : (shotFile.duration ?? null);
  const fit = (values.fit ?? output.fit ?? "pad") as Fit;
  const crf = values.crf !== undefined ? Number(values.crf) : Number(output.crf ?? 16);
  const rawBg = values.bg ?? output.bg ?? "0x0b0b0b";
  const bg = rawBg.startsWith("#") ? `0x${rawBg.slice(1)}` : rawBg;
  const backdropSpec = values.backdrop ?? output.backdrop;
  const padding = values.padding !== undefined ? Number(values.padding) : (output.padding ?? (backdropSpec ? 64 : 0));
  const radius = values.radius !== undefined ? Number(values.radius) : (output.radius ?? (backdropSpec ? 16 : 0));
  const shadow = switches.has("no-shadow")
    ? false
    : switches.has("shadow") || (output.shadow ?? Boolean(backdropSpec));
  const eventLogPath =
    fromFlag(values["cursor-log"]) ??
    fromFlag(values.events) ??
    fromShot(output.cursorLog) ??
    fromShot(output.events);
  const showCursor = switches.has("no-cursor") ? false : (output.cursor ?? true);
  const showKeystrokes = switches.has("no-keystrokes")
    ? false
    : switches.has("keystrokes") || (output.keystrokes ?? Boolean(eventLogPath));
  const cursorHighlight = parseCursorHighlight(values["cursor-highlight"] ?? output.cursorHighlight);
  if (switches.has("keystrokes") && !eventLogPath) {
    throw new UsageError("--keystrokes requires --cursor-log <events.jsonl> (or --events <events.jsonl>)");
  }
  const framed = Boolean(backdropSpec || padding > 0 || radius > 0 || shadow || eventLogPath);
  const out = parseAspect(values.aspect ?? String(output.aspect ?? "16:9"));
  if (fit !== "pad" && fit !== "crop") throw new UsageError(`bad fit ${JSON.stringify(fit)}, want pad or crop`);
  if (!sourcePath) throw new UsageError("no input: pass --input or give the shot a `source`");
  const dry = switches.has("explain") || switches.has("dry-run");
  if (!outPath && !dry) throw new UsageError("no output: pass --out or give the shot an `out`");
  const keys: Key[] | undefined = args.keys?.map(parseKeyframe);

  let source: Size;
  let takeLength: number;
  let fps = 0;
  if (frames) {
    const stamps = frameStamps(sourcePath);
    if (!stamps.length) throw new Failure(`no timestamped PNG frames in ${sourcePath}`);
    source = probe(join(sourcePath, `${stamps[0]}.png`)).size;
    fps = values.fps !== undefined ? Number(values.fps) : frameRate(sourcePath);
    takeLength = stamps.length / (fps || 30);
  } else {
    ({ size: source, length: takeLength } = probe(sourcePath));
    if (values.fps !== undefined) fps = Number(values.fps);
  }
  const length = duration ? Number(duration) : Math.max(takeLength - start, 0) || null;

  const shot = shotFor({ source, fit, length, ...(keys ? { keys } : { beats: shotFile.beats ?? [] }) }, out);
  if (switches.has("explain")) return { ...shot.explain() };

  const input = frames
    ? ["-framerate", (fps || 30).toFixed(3), "-pattern_type", "glob", "-i", join(sourcePath, "*.png")]
    : ["-i", sourcePath];

  let renderedKeystrokes = 0;

  if (!framed) {
    const graph = buildFilter(shot.keys, source, start, duration ? Number(duration) : null, shot.ceiling, fit, out, bg);
    if (switches.has("dry-run")) return { ok: true, filter: graph, cursorHighlight: cursorHighlight?.color ?? null, keystrokes: 0 };
    run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", ...input, "-vf", graph,
      "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
      "-crf", String(crf), "-preset", "slow", "-r", "30", "-movflags", "+faststart", outPath!,
    ]);
  } else {
    const fallbackBg = /^0x[0-9a-fA-F]{6}$/.test(bg) ? `#${bg.slice(2)}` : "midnight";
    const backdrop = parseBackdrop(backdropSpec ?? fallbackBg);
    const placement = framedPlacement(source, out, padding, radius);
    const [outW, outH] = out;
    const cameraModel = Camera.build(shot.keys, out, "pad", Math.max(shot.ceiling, 1), out);
    const zoom = cameraModel.zoomExpression();
    const centerX = cameraModel.x.expression();
    const centerY = cameraModel.y.expression();
    const halfW = Math.floor(outW / 2);
    const halfH = Math.floor(outH / 2);

    // Optional synthetic virtual cursor track & keystroke HUD events from events.jsonl.
    let cursorPoints: ReturnType<typeof cursorTrackFromEvents> = [];
    let keyEvents: KeyOverlayEvent[] = [];
    if (eventLogPath) {
      try {
        const lines = readFileSync(eventLogPath, "utf8").split("\n").filter((l) => l.trim());
        const records = lines.map((l) => JSON.parse(l) as LogEntry);
        if (showCursor) cursorPoints = cursorTrackFromEvents(records);
        if (showKeystrokes) {
          const trimDuration = duration ? Number(duration) : null;
          keyEvents = keyEventsFromEvents(records)
            .map((ev) => {
              const s = Math.max(0, ev.start - start);
              const e = trimDuration !== null ? Math.min(trimDuration, ev.end - start) : ev.end - start;
              return { ...ev, start: s, end: e };
            })
            .filter((ev) => ev.end - ev.start >= 0.05);
        }
      } catch (error) {
        throw new UsageError(`cannot read --cursor-log ${eventLogPath}: ${(error as Error).message}`);
      }
    }
    renderedKeystrokes = keyEvents.length;

    const stageDir = mkdtempSync(join(tmpdir(), "dolly-stage-"));
    try {
      const backdropPng = join(stageDir, "backdrop.png");
      const maskPng = join(stageDir, "mask.png");
      const cursorPng = join(stageDir, "cursor.png");
      const clickPng = join(stageDir, "click.png");

      if (backdrop.kind === "image") {
        const imgPath = resolveFile(backdrop.path, cwd);
        run("ffmpeg", [
          "-hide_banner", "-loglevel", "error", "-y", "-i", imgPath,
          "-vf", `scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH}`,
          "-frames:v", "1", backdropPng,
        ]);
      } else {
        writeBackdropPng(backdropPng, outW, outH, backdrop, placement, shadow);
      }
      writeRoundedMaskPng(maskPng, placement.width, placement.height, placement.radius);

      // Only the backdrop loops (as the main overlay base, terminated by `shortest=1`);
      // the 1-frame mask, cursor, click-ring and keycap sprites repeat automatically without `-loop 1`.
      const extraInputs = ["-loop", "1", "-r", "30", "-i", backdropPng, "-i", maskPng];
      let nextInputIdx = 3; // 0: video, 1: backdrop, 2: mask
      const trimPart = duration ? `trim=start=${start}:duration=${duration}` : `trim=start=${start}`;
      const filters: string[] = [
        `[0:v]${trimPart},setpts=PTS-STARTPTS,scale=${placement.width}:${placement.height}:flags=lanczos,setsar=1,format=rgba[winraw]`,
      ];

      let winLabel = "winraw";
      if (cursorPoints.length > 0) {
        const { hotspot } = writeCursorPng(cursorPng, cursorHighlight);
        const cursorIdx = nextInputIdx++;
        extraInputs.push("-i", cursorPng);
        const xExpr = cursorAxisExpression(
          cursorPoints.map((pt) => ({ t: Math.max(0, pt.t - start), v: pt.x * placement.width - hotspot[0] })),
        );
        const yExpr = cursorAxisExpression(
          cursorPoints.map((pt) => ({ t: Math.max(0, pt.t - start), v: pt.y * placement.height - hotspot[1] })),
        );

        // When cursor highlight is enabled, flash an outer click-pulse ring briefly on every click.
        if (cursorHighlight) {
          const clicks = cursorPoints.filter((pt) => pt.click && pt.t >= start);
          if (clicks.length > 0) {
            writeClickRingPng(clickPng, cursorHighlight);
            const clickIdx = nextInputIdx++;
            extraInputs.push("-i", clickPng);
            const enable = clicks
              .map((pt) => {
                const t0 = Math.max(0, pt.t - start);
                return `between(t,${t0.toFixed(3)},${(t0 + 0.24).toFixed(3)})`;
              })
              .join("+");
            filters.push(
              `[${winLabel}][${clickIdx}:v]overlay=x='${xExpr}':y='${yExpr}':enable='${enable}':eof_action=repeat:format=auto[winring]`,
            );
            winLabel = "winring";
          }
        }

        filters.push(`[${winLabel}][${cursorIdx}:v]overlay=x='${xExpr}':y='${yExpr}':eof_action=repeat:format=auto[wincur]`);
        winLabel = "wincur";
      }

      filters.push(`[${winLabel}][2:v]alphamerge[win]`);
      filters.push(`[1:v][win]overlay=x=${placement.x}:y=${placement.y}:shortest=1[staged]`);

      const zoomOutLabel = keyEvents.length > 0 ? "vcam" : "vout";
      const zoomOutFmt = keyEvents.length > 0 ? "rgba" : "yuv420p";
      filters.push(
        `[staged]scale=w='trunc(${outW}*(${zoom})/2)*2':h='trunc(${outH}*(${zoom})/2)*2':eval=frame:flags=lanczos,` +
          `crop=w=${outW}:h=${outH}` +
          `:x='trunc(min(max((${centerX})*${outW}*(${zoom})-${halfW},0),${outW}*(${zoom})-${outW}))'` +
          `:y='trunc(min(max((${centerY})*${outH}*(${zoom})-${halfH},0),${outH}*(${zoom})-${outH}))',` +
          `format=${zoomOutFmt}[${zoomOutLabel}]`,
      );

      // Composite keystroke HUD badges AFTER camera zoom so they stay crisp, unclipped,
      // and consistently anchored at bottom-center regardless of zoom depth.
      if (keyEvents.length > 0) {
        const bottomMargin = Math.round(outH * 0.042);
        let curLabel = "vcam";
        for (let k = 0; k < keyEvents.length; k++) {
          const ev = keyEvents[k]!;
          const badgePng = join(stageDir, `key-${k}.png`);
          writeKeyBadgePng(badgePng, ev, outW);
          const idx = nextInputIdx++;
          extraInputs.push("-i", badgePng);
          const nextLabel = `vkey${k}`;
          filters.push(
            `[${curLabel}][${idx}:v]overlay=x=(W-w)/2:y=H-h-${bottomMargin}:enable='between(t,${ev.start.toFixed(3)},${ev.end.toFixed(3)})':eof_action=repeat:format=auto[${nextLabel}]`,
          );
          curLabel = nextLabel;
        }
        filters.push(`[${curLabel}]format=yuv420p[vout]`);
      }

      const complexGraph = filters.join(";");
      if (switches.has("dry-run")) {
        return {
          ok: true,
          filter: complexGraph,
          placement,
          cursorHighlight: cursorHighlight?.color ?? null,
          keystrokes: renderedKeystrokes,
        };
      }
      run("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y", ...input, ...extraInputs,
        "-filter_complex", complexGraph, "-map", "[vout]",
        "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
        "-crf", String(crf), "-preset", "slow", "-r", "30", "-movflags", "+faststart", outPath!,
      ]);
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  let strip: string | null = null;
  if (values.strip) {
    const stripLength = length || probe(outPath!).length || 1;
    strip = resolveFile(values.strip, cwd);
    run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", "-i", outPath!,
      "-vf", `fps=5/${Math.max(stripLength, 0.1).toFixed(3)},scale=480:-1,tile=5x1`, "-frames:v", "1", strip,
    ]);
  }

  return {
    ok: true,
    source,
    output: out,
    ceiling: shot.ceiling,
    upscaled: shot.upscaled,
    zoom: shot.zooms,
    clamped: shot.clamped,
    out: outPath,
    fit,
    fps: fps ? Math.round(fps * 100) / 100 : null,
    cursorHighlight: cursorHighlight?.color ?? null,
    keystrokes: renderedKeystrokes,
    strip,
    warnings: shot.warnings,
  };
}

export const camera = verb({
  name: "camera",
  summary: "render eased camera moves over a recording, or explain a shot file",
  usage: USAGE,
  // Camera takes its own flags (`--keys` is a list), so it reads raw argv.
  parse: (_, argv) => ({ argv: [...argv] }),
  run: async ({ argv }, ctx) => render(parseArgs(argv), ctx.cwd),
});
