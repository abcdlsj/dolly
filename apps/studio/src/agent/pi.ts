// Runs one pi agent per film over RPC and folds its stream into the store:
// `film` tool calls become stages, shots and the direction; `ask` plus the
// select request that follows becomes the question with its countdown; dolly
// commands run through bash count as steps.

import { MOVES, type Move } from "@dolly/core";
import type { FilmParams, AskParams } from "../../agent/studio-extension.ts";
import type { Request, Store } from "../model/store.ts";
import { FORMATS, type Film, type Settings, type Shot, type Stage } from "../model/types.ts";
import type { Clock, Director } from "./director.ts";
import { realClock } from "./director.ts";
import { encode, parse, type PiCommand, type PiEvent } from "./rpc.ts";

/** A running `pi --mode rpc` process. The platform layer spawns it. */
export interface PiProcess {
  send(line: string): void;
  onLine(listener: (line: string) => void): void;
  /** `stderr` is what pi printed as it died: the only account of a startup failure. */
  onExit(listener: (code: number | null, stderr: string) => void): void;
  kill(): void;
}

export type Spawn = (film: Film, settings: Settings) => Promise<PiProcess>;

export function brief(film: Film, settings: Settings): string {
  const formats = film.formats.map((id) => FORMATS.find((format) => format.id === id)).filter((format) => format !== undefined);
  const outDir = `~/Movies/Dolly/${film.app.name}`;
  const asks = {
    stuck: "Only ask when you cannot continue. Decide everything else yourself.",
    key: "Ask at key moments only: real data or accounts, a close call between directions, or a button with side effects. Always give a recommendation and a timeout of 30 to 90 seconds.",
    before: "Before filming, ask which direction to take (no timeout). After that, ask only at key moments, with a timeout.",
  }[film.ask];
  const backdropLine = film.backdrop && film.backdrop !== "none"
    ? `Frame every shot on the "${film.backdrop}" backdrop with rounded corners and shadow: pass \`--backdrop ${film.backdrop} --padding 64 --radius 16 --shadow\` to \`dolly camera\`.`
    : "";
  const stageLine = film.stageMode === "virtual"
    ? "Stage mode: create an off-screen virtual display with `dolly display create --width 1920 --height 1080 --scale 2`, move the app window onto that display with `dolly place`, film it there, and call `dolly display destroy` when done."
    : film.stageMode === "background"
      ? "Stage mode: prefer non-stealing background input (`--target <pid>` on clicks/scrolls/keys, `dolly capture --no-cursor`, and `dolly camera --cursor-log <events.jsonl>` to render a smooth virtual cursor in post)."
      : "";
  const pointerLine = film.cursorHighlight && film.cursorHighlight !== "none"
    ? `Cursor highlight: capture with \`--no-cursor\` and pass \`--cursor-log <events.jsonl> --cursor-highlight ${film.cursorHighlight}\` to \`dolly camera\` so the pointer has a clear luminous halo and click pulse.`
    : "";
  const keysLine = film.showKeystrokes === false
    ? "Keystrokes: pass `--no-keystrokes` to `dolly camera`."
    : "Keystrokes: always log takes with `dolly events start <events.jsonl>` and pass `--cursor-log <events.jsonl>` (or `--events <events.jsonl> --no-cursor` if capturing the real cursor) to `dolly camera` so keyboard shortcuts and typed text render as on-screen keycap badges.";
  return [
    `Make a ${film.length}-second promo film for the app at ${film.app.path} (${film.app.name}).`,
    `Formats: ${formats.map((format) => `${format.name} ${format.aspect}`).join(", ")}.`,
    `Save final exported MP4 files in ${outDir}/ (e.g. ${formats.map((f) => `${outDir}/${film.app.name.toLowerCase()}-${f.id}.mp4`).join(", ")}) using \`dolly camera\` and \`dolly cut\`.`,
    backdropLine,
    stageLine,
    pointerLine,
    keysLine,
    film.notes ? `Notes from the person: ${film.notes}` : "",
    film.privateCopy ? "Launch it with `dolly launch --isolated`, so the person's own data is never opened." : "Launch the app as it is: the person chose their own copy, so their data and accounts are there. Do not create, delete or rename anything they would miss.",
    film.privateCopy ? "A private copy starts empty. If it cannot get past setup, onboarding or a login, ask the person with `ask` — never switch to their own copy on your own." : "",
    settings.neverClick.length ? `Never click a control whose label contains any of: ${settings.neverClick.join(", ")}. Film something else instead.` : "",
    asks,
    "If it is a menu bar app (no layer-0 window), use `dolly menubar <pid> --press` to open its popover and `dolly windows --pid <pid> --any-layer` to find the popover window.",
    "Work in stages: explore the app, settle one direction, write the shot list, film each shot, then cut every format.",
    "Report each step with the `film` tool in plain words (including `frame` after key `dolly snap` shots and `outputs` with full MP4 paths when `stage: \"ready\"`). The person reads only what you send through `film` and `ask`.",
  ].filter(Boolean).join("\n");
}

interface Session {
  process: PiProcess;
  streaming: boolean;
  pendingAsks: Map<string, AskParams>;
}

export class PiDirector implements Director {
  private store!: Store;
  private sessions = new Map<string, Session>();

  /** `release` lets go of any mouse button or key the agent's last command was holding. */
  constructor(private spawn: Spawn, private clock: Clock = realClock, private release: () => Promise<void> = async () => {}) {}

  attach(store: Store): () => void {
    this.store = store;
    const stopRequests = store.onRequest((request) => void this.handle(request));
    const timer = setInterval(() => store.expire(), 250);
    return () => {
      stopRequests();
      clearInterval(timer);
      for (const session of this.sessions.values()) session.process.kill();
      this.sessions.clear();
    };
  }

  private async handle(request: Request): Promise<void> {
    const film = this.store.film(request.filmId);
    if (!film) return;
    const session = this.sessions.get(film.id);
    switch (request.type) {
      case "start":
        this.sessions.delete(film.id);
        session?.process.kill();
        await this.open(film, brief(film, this.store.settings));
        break;
      case "answer": {
        const label = film.question?.options.find((option) => option.id === request.optionId)?.label
          ?? request.optionId;
        session && send(session, { type: "extension_ui_response", id: request.questionId, value: label });
        break;
      }
      case "pause":
      case "takeover":
        // Abort first so no new input starts, then lift anything still held down.
        session && send(session, { type: "abort" });
        await this.release().catch(() => {});
        break;
      case "resume":
        await this.say(film, "The person handed control back. Check the app's state with a snapshot, then continue the film from where you stopped.");
        break;
      case "retake": {
        const number = film.shots.findIndex((shot) => shot.id === request.shotId) + 1;
        await this.say(film, `Film shot ${number} (“${film.shots[number - 1]?.title}”) again; keep the other shots.`);
        break;
      }
      case "direction":
        await this.say(film, `Change the direction to: “${request.line}”. Rewrite the shot list for it and film the shots that change.`);
        break;
      case "message":
        await this.say(film, request.text);
        break;
      case "remove":
        this.sessions.delete(film.id);
        session?.process.kill();
        break;
    }
  }

  private async open(film: Film, prompt: string): Promise<void> {
    let process: PiProcess;
    try {
      process = await this.spawn(film, this.store.settings);
    } catch (error) {
      // A provider that cannot be described to pi fails before any transcript exists.
      this.store.patch(film.id, { error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const session: Session = { process, streaming: false, pendingAsks: new Map() };
    this.sessions.set(film.id, session);
    process.onLine((line) => {
      const event = parse(line);
      if (event) this.apply(film.id, session, event);
    });
    process.onExit((code, stderr) => {
      // A session replaced by a restart, or removed with its film, exits quietly.
      if (this.sessions.get(film.id) !== session) return;
      this.sessions.delete(film.id);
      const current = this.store.film(film.id);
      if (current && current.stage !== "ready" && !current.paused && !current.heldByYou) {
        const tail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400);
        this.store.patch(film.id, { error: code ? `The agent stopped (exit ${code}).${tail ? ` ${tail}` : ""}` : "The agent stopped before the film was ready." });
      }
    });
    send(session, { type: "prompt", message: prompt });
  }

  private async say(film: Film, message: string): Promise<void> {
    const session = this.sessions.get(film.id);
    if (!session) return this.open(film, `${brief(film, this.store.settings)}\n\n${message}`);
    send(session, session.streaming ? { type: "prompt", message, streamingBehavior: "steer" } : { type: "prompt", message });
  }

  apply(filmId: string, session: Session, event: PiEvent): void {
    switch (event.type) {
      case "agent_start":
        session.streaming = true;
        break;
      case "agent_end":
        session.streaming = false;
        send(session, { type: "get_session_stats", id: "stats" });
        break;
      case "response":
        if (event.command === "get_session_stats" && event.success) {
          const cost = (event.data as { cost?: unknown } | undefined)?.cost;
          if (typeof cost === "number") this.store.patch(filmId, { cost: Math.round(cost * 100) / 100 });
        } else if (!event.success && event.command === "prompt") {
          this.store.patch(filmId, { error: event.error ?? "The agent could not start." });
        }
        break;
      case "tool_execution_start":
        this.store.patch(filmId, (film) => ({ steps: film.steps + 1 }));
        if (event.toolName === "film") this.applyFilm(filmId, event.args as FilmParams);
        else if (event.toolName === "bash") {
          // What the agent asked the shell for is the closest thing to "what is
          // dolly doing right now": `dolly hover 640,420 --guard 4711`.
          const command = String((event.args as { command?: unknown }).command ?? "").trim();
          const line = command.split("\n").map((part) => part.trim()).find(Boolean) ?? "";
          if (line) {
            const text = line.length > 140 ? `${line.slice(0, 137)}…` : line;
            this.store.patch(filmId, (film) => ({
              doing: text,
              log: [...film.log, { id: event.toolCallId, at: this.clock.now(), kind: "tool" as const, text, status: "running" as const }].slice(-80),
            }));
          }
        } else if (event.toolName === "read") {
          const path = String((event.args as { path?: unknown }).path ?? "").trim();
          if (path) {
            const label = `Read ${path.split("/").pop() ?? path}`;
            this.store.patch(filmId, (film) => ({
              log: [...film.log, { id: event.toolCallId, at: this.clock.now(), kind: "tool" as const, text: label, status: "running" as const }].slice(-80),
            }));
          }
        } else if (event.toolName === "ask") {
          const ask = event.args as unknown as AskParams;
          session.pendingAsks.set(ask.question, ask);
        }
        break;
      case "tool_execution_end":
        this.store.patch(filmId, (film) => {
          if (!film.log.some((entry) => entry.id === event.toolCallId)) return {};
          return {
            log: film.log.map((entry) =>
              entry.id === event.toolCallId ? { ...entry, status: event.isError ? ("error" as const) : ("ok" as const) } : entry,
            ),
          };
        });
        break;
      case "extension_ui_request":
        if (event.method === "select") {
          const ask = session.pendingAsks.get(event.title);
          session.pendingAsks.delete(event.title);
          const recommended = event.options[ask?.recommended ?? 0] ?? event.options[0] ?? "";
          const shot = ask?.shot ? this.store.film(filmId)?.shots[ask.shot - 1] : undefined;
          this.store.ask(filmId, {
            id: event.id,
            text: event.title,
            options: event.options.map((label) => ({ id: label, label })),
            recommended,
            deadline: event.timeout ? this.clock.now() + event.timeout : null,
            ...(event.timeout ? { seconds: Math.round(event.timeout / 1000) } : {}),
            ...(shot ? { shotId: shot.id } : {}),
          });
        } else if (event.method === "setStatus" && event.statusText) {
          this.store.patch(filmId, { doing: event.statusText });
        }
        break;
      default:
        break;
    }
  }

  private applyFilm(filmId: string, params: FilmParams): void {
    this.store.patch(filmId, (film): Partial<Film> => {
      const change: Partial<Film> = {};
      if (params.stage && isStage(params.stage)) change.stage = params.stage;
      if (params.doing) change.doing = params.doing;
      if (params.screen && !film.screens.some((screen) => screen.name === params.screen)) {
        change.screens = [...film.screens, { name: params.screen, picked: false }];
      }
      if (params.direction) {
        const picked = params.direction.picked ?? [];
        change.line = params.direction.line;
        change.why = params.direction.why;
        change.alternatives = params.direction.alternatives ?? [];
        change.screens = (change.screens ?? film.screens).map((screen) => ({ ...screen, picked: picked.includes(screen.name) }));
      }
      if (params.shots) {
        change.shots = params.shots.map((shot, index): Shot => {
          const old = film.shots[index];
          return {
            id: `shot-${index + 1}`,
            title: shot.title,
            move: toMove(shot.move),
            action: shot.action,
            why: shot.why,
            seconds: shot.seconds,
            state: old && old.title === shot.title ? old.state : "todo",
            take: old && old.title === shot.title ? old.take : 0,
          };
        });
      }
      if (params.shot) {
        const target = params.shot;
        change.shots = (change.shots ?? film.shots).map((shot, index) =>
          index === target.index - 1 ? { ...shot, state: target.state, take: target.state === "live" ? shot.take + 1 : shot.take } : shot,
        );
      }
      if (params.frame) change.frame = params.frame;
      if (params.outputs) change.outputs = params.outputs;
      if (change.stage === "ready") change.etaMinutes = null;
      const summary = params.doing ?? (params.stage ? `Stage: ${params.stage}` : params.screen ? `Explored ${params.screen}` : "");
      if (summary) {
        change.log = [
          ...film.log,
          { id: `film-${this.clock.now()}-${film.log.length}`, at: this.clock.now(), kind: "stage" as const, text: summary, status: "ok" as const },
        ].slice(-80);
      }
      return change;
    });
  }
}

function send(session: Session, command: PiCommand): void {
  session.process.send(encode(command));
}

function isStage(value: string): value is Stage {
  return ["explore", "direction", "filming", "final", "ready"].includes(value);
}

function toMove(value: string): Move {
  return (MOVES as readonly string[]).includes(value) ? (value as Move) : "focus";
}
