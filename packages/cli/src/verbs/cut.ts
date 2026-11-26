// `dolly cut`: assemble rendered shots into one finished promo video, with
// normalized frame rate/size, optional fade-in/fade-out at the bookends,
// optional crossfade between shots, +faststart for instant playback, and an
// optional contact sheet to verify every shot.

import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseAspect, UsageError, type Size } from "@dolly/core";
import { Failure } from "../failure.ts";
import { resolveFile } from "../paths.ts";
import { verb } from "../verb.ts";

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
  const stream = data.streams?.[0];
  if (!stream) throw new Failure(`no video stream in ${path}`);
  return { size: [Number(stream.width), Number(stream.height)], length: Number(data.format?.duration ?? 0) };
}

export const cut = verb({
  name: "cut",
  summary: "assemble rendered shot clips into one promo MP4 (with bookend fades and optional contact sheet)",
  usage: "dolly cut <clip1> [clip2...] --out <film.mp4> [--aspect 16:9] [--fade 0.35] [--crossfade 0] [--fps 30] [--crf 16] [--bg 0x0b0b0b] [--strip sheet.jpg]",
  parse(args) {
    const out = args.string("out");
    if (!out) throw new UsageError("--out wants the output MP4 path");
    if (!args.positional.length) throw new UsageError("pass at least one input clip");
    const rawBg = args.string("bg") ?? "0x0b0b0b";
    return {
      clips: [...args.positional],
      out,
      aspect: args.string("aspect"),
      fade: Math.max(args.number("fade", 0.35), 0),
      crossfade: Math.max(args.number("crossfade", 0), 0),
      fps: Math.max(Math.trunc(args.number("fps", 30)), 1),
      crf: Math.max(Math.trunc(args.number("crf", 16)), 0),
      bg: rawBg.startsWith("#") ? `0x${rawBg.slice(1)}` : rawBg,
      strip: args.string("strip"),
    };
  },
  async run(p, ctx) {
    const inputs = p.clips.map((c) => resolveFile(c, ctx.cwd));
    const outPath = resolveFile(p.out, ctx.cwd);
    mkdirSync(dirname(outPath), { recursive: true });

    const infos = inputs.map((path) => ({ path, ...probe(path) }));
    const target: Size = p.aspect ? parseAspect(p.aspect) : infos[0]!.size;
    const [outW, outH] = target;

    const filterParts: string[] = [];
    for (let i = 0; i < infos.length; i++) {
      // Scale to fit inside target while preserving aspect, pad with bg, force constant fps and sar=1.
      filterParts.push(
        `[${i}:v]scale=${outW}:${outH}:force_original_aspect_ratio=decrease:flags=lanczos,` +
          `pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:color=${p.bg},` +
          `setsar=1,fps=${p.fps},format=yuv420p,setpts=PTS-STARTPTS[v${i}]`,
      );
    }

    let totalDuration = 0;
    let joinedLabel = "v0";
    if (infos.length === 1) {
      totalDuration = infos[0]!.length;
    } else if (p.crossfade > 0) {
      let current = "v0";
      let offset = infos[0]!.length;
      for (let i = 1; i < infos.length; i++) {
        const dur = Math.min(p.crossfade, Math.max(infos[i - 1]!.length * 0.4, 0.05), Math.max(infos[i]!.length * 0.4, 0.05));
        const xfadeOffset = Math.max(offset - dur, 0);
        const next = i === infos.length - 1 ? "vjoined" : `vx${i}`;
        filterParts.push(`[${current}][v${i}]xfade=transition=fade:duration=${dur.toFixed(3)}:offset=${xfadeOffset.toFixed(3)}[${next}]`);
        current = next;
        offset = xfadeOffset + infos[i]!.length;
      }
      joinedLabel = current;
      totalDuration = offset;
    } else {
      const concatInputs = infos.map((_, i) => `[v${i}]`).join("");
      filterParts.push(`${concatInputs}concat=n=${infos.length}:v=1:a=0[vjoined]`);
      joinedLabel = "vjoined";
      totalDuration = infos.reduce((sum, item) => sum + item.length, 0);
    }

    let finalLabel = joinedLabel;
    if (p.fade > 0 && totalDuration > p.fade * 2.2) {
      const fadeOutStart = Math.max(totalDuration - p.fade, 0);
      filterParts.push(
        `[${joinedLabel}]fade=t=in:st=0:d=${p.fade.toFixed(3)},fade=t=out:st=${fadeOutStart.toFixed(3)}:d=${p.fade.toFixed(3)}[vout]`,
      );
      finalLabel = "vout";
    }

    const ffmpegArgs = [
      "-hide_banner", "-loglevel", "error", "-y",
      ...inputs.flatMap((file) => ["-i", file]),
      "-filter_complex", filterParts.join(";"),
      "-map", `[${finalLabel}]`,
      "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
      "-crf", String(p.crf), "-preset", "slow", "-r", String(p.fps),
      "-movflags", "+faststart",
      outPath,
    ];
    run("ffmpeg", ffmpegArgs);

    const outInfo = probe(outPath);
    let strip: string | null = null;
    if (p.strip) {
      strip = resolveFile(p.strip, ctx.cwd);
      mkdirSync(dirname(strip), { recursive: true });
      const cols = Math.min(Math.max(infos.length, 3), 6);
      run("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y", "-i", outPath,
        "-vf", `fps=${cols}/${Math.max(outInfo.length, 0.2).toFixed(3)},scale=480:-1,tile=${cols}x1`,
        "-frames:v", "1", strip,
      ]);
    }

    return {
      out: outPath,
      clips: inputs.length,
      output: outInfo.size,
      duration: Math.round(outInfo.length * 1000) / 1000,
      fps: p.fps,
      strip,
    };
  },
});
