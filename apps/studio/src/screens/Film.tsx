// One film. While Dolly works: the live view, the shot under way, the
// filmstrip, and the one question if there is one. Once ready: the player, the
// filmstrip with retakes, and a field to ask for changes. The inspector holds
// the why: the direction, each shot's reason, and what it cost.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { duration, timeline } from "../preview/camera.ts";
import { etaText, liveShot, shotNumber } from "../model/store.ts";
import { FORMATS, STAGE_LABEL, STAGES, type Film as FilmData, type FormatId, type Shot } from "../model/types.ts";
import { fileSrc, isNative, openFile, reveal, simulates } from "../platform.ts";
import { useNow, useSnapshot, useStudio } from "../state.tsx";
import { Back, Inspector as InspectorIcon, PauseGlyph, Play, StepChevron } from "../ui/icons.tsx";
import { clock, Filmstrip, Footage, QuestionLine, useLive } from "../ui/film.tsx";
import { Menu, type MenuItem } from "../ui/menu.tsx";
import { UpdatePill } from "../ui/UpdatePill.tsx";
import { filmTitle, money, MOVE_NAME, sentences, shapes } from "../ui/words.ts";
import { useRestartParticipant, useUpdate } from "../updater.tsx";

export interface FilmRestoreState {
  inspector?: boolean;
  format?: FormatId;
  timelinePos?: number;
  draftMessage?: string;
}

export function Film({ filmId, onBack, initialRestore }: { filmId: string; onBack: () => void; initialRestore?: FilmRestoreState }) {
  const { films } = useSnapshot();
  const film = films.find((item) => item.id === filmId);
  // Keep the inspector open by default while making a film so the person sees
  // live activity, shots and direction without wondering if Dolly is stuck.
  const [inspector, setInspector] = useState(initialRestore?.inspector ?? true);

  useEffect(() => {
    if (initialRestore?.inspector !== undefined) setInspector(initialRestore.inspector);
  }, [initialRestore?.inspector]);

  useEffect(() => {
    if (!film) onBack();
  }, [film, onBack]);
  if (!film) return null;

  return film.stage === "ready"
    ? <Ready film={film} inspector={inspector} onInspector={() => setInspector(!inspector)} onBack={onBack} {...(initialRestore ? { initialRestore } : {})} />
    : <Making film={film} inspector={inspector} onInspector={() => setInspector(!inspector)} onBack={onBack} {...(initialRestore ? { initialRestore } : {})} />;
}

interface PageProps {
  film: FilmData;
  inspector: boolean;
  onInspector: () => void;
  onBack: () => void;
  initialRestore?: FilmRestoreState;
}

/** Width available to the footage: the column, at most 864 px. */
function useColumn(): [React.RefObject<HTMLDivElement>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(864);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      const box = element.getBoundingClientRect();
      // Leave room under the footage for the shot line, the strip and its names.
      const byHeight = ((box.height - 24 - 150) * 16) / 9;
      setWidth(Math.max(320, Math.floor(Math.min(864, box.width - 48, byHeight))));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function Making({ film, inspector, onInspector, onBack, initialRestore }: PageProps) {
  const { settings } = useSnapshot();
  const { status, blockedReason, triggerUpdate } = useUpdate();
  // The app itself, not a drawing of it: Dolly films what is on screen, so the
  // person should be able to watch the same window.
  const mirror = useLive(film.app.path, film.stage !== "ready");
  const studio = useStudio();
  const now = useNow(250);
  const [column, width] = useColumn();
  const [message, setMessage] = useState(initialRestore?.draftMessage ?? "");
  const live = liveShot(film);
  const asked = film.shots.find((shot) => shot.id === film.question?.shotId);
  const stageIndex = STAGES.indexOf(film.stage);
  const held = film.paused || film.heldByYou;

  useRestartParticipant({
    id: "film-view",
    captureState: () => ({
      filmInspector: inspector,
      filmDraftMessage: message,
    }),
  });

  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (event.key === "Escape") studio.takeOver(film.id);
      if (event.key === "." && (event.metaKey || event.ctrlKey)) (film.paused ? studio.resume : studio.pause)(film.id);
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [film.id, film.paused, studio]);

  return (
    <div className="window ground">
      <header className="toolbar inset" data-drag-region>
        <button type="button" className="icon-btn" aria-label="Back to Films" onClick={onBack}><Back /></button>
        <div className="stack side" style={{ width: 300 }}>
          <b>{filmTitle(film)}</b>
          <span>{film.app.name} · {film.length} s · {shapes(film)}{simulates(settings) ? " · demo, nothing was filmed" : ""}</span>
        </div>
        <span className="spacer" />
        <ol className="steps" aria-label="Progress">
          {STAGES.slice(0, 4).map((stage, index) => (
            <li key={stage} aria-current={index === stageIndex ? "step" : undefined} className={index < stageIndex ? "done" : index === stageIndex ? "now" : ""}>
              {STAGE_LABEL[stage]}
              {index < 3 && <StepChevron />}
            </li>
          ))}
        </ol>
        <span className="spacer" />
        <div className="side end" style={{ width: 300 }}>
          <UpdatePill status={status} onActivate={() => void triggerUpdate()} blockedReason={blockedReason} compact />
          <button type="button" className={inspector ? "icon-btn on" : "icon-btn"} aria-label={inspector ? "Hide details" : "Show details"} aria-pressed={inspector} onClick={onInspector}><InspectorIcon /></button>
          {film.heldByYou ? (
            <button type="button" className="btn primary" onClick={() => studio.resume(film.id)}>Hand Back to Dolly</button>
          ) : film.paused ? (
            <button type="button" className="btn primary" onClick={() => studio.resume(film.id)}>Resume</button>
          ) : (
            <button type="button" className="btn" disabled={!!film.error} onClick={() => studio.pause(film.id)}>Pause</button>
          )}
          {!film.heldByYou && (
            <button type="button" className="btn" disabled={!!film.error} onClick={() => studio.takeOver(film.id)}>Take Over <span className="hint">esc</span></button>
          )}
        </div>
      </header>

      <div className="body">
        <div className="column" ref={column}>
          <div style={{ width, display: "flex", flexDirection: "column" }}>
            <Footage film={film} width={width} mode="live" rec {...(mirror ? { live: mirror } : {})} />
            <div className="shot-line">
              {!live && asked ? (
                <>
                  <span style={{ fontWeight: 600 }}>Shot {shotNumber(film, asked.id)} — {asked.title}</span>
                  <span className="mute ellipsis">{MOVE_NAME[asked.move]} · {clock(asked.seconds)} · waiting for your answer</span>
                </>
              ) : live ? (
                <>
                  <span style={{ fontWeight: 600 }}>Shot {shotNumber(film, live.id)} — {live.title}</span>
                  <span className="mute ellipsis">{MOVE_NAME[live.move]} · {clock(live.seconds)} · {lower(film.doing || live.action)}</span>
                </>
              ) : (
                <>
                  <span style={{ fontWeight: 600 }}>{held ? statusWord(film) : STAGE_LABEL[film.stage]}</span>
                  <span className="mute ellipsis">{film.doing}{film.stage === "explore" && film.screens.length > 0 ? ` · ${film.screens.length} screens so far` : ""}</span>
                </>
              )}
              <span className="spacer" />
              <span className="mute" style={{ whiteSpace: "nowrap" }}>{held ? "" : etaText(film)}</span>
            </div>
            {film.shots.length > 0 ? <Filmstrip film={film} /> : <ScreensFound film={film} />}
          </div>
        </div>
        {inspector && <Details film={film} />}
      </div>

      <footer className="bottom">
        <div className="inner" style={{ width }}>
          {film.error ? (
            <>
              <div style={{ flex: "1 1 auto", display: "flex", flexDirection: "column", gap: 3 }}>
                <span style={{ fontWeight: 600 }}>{film.error}</span>
                <span className="mute" style={{ fontSize: 12 }}>Starting again keeps the app, formats and length you chose.</span>
              </div>
              <button type="button" className="btn primary" onClick={() => studio.restart(film.id)}>Start Again</button>
            </>
          ) : film.question ? (
            <QuestionLine film={film} question={film.question} now={now} onAnswer={(option) => studio.answer(film.id, option)} />
          ) : (
            <MessageField
              value={message}
              onChange={setMessage}
              placeholder={film.heldByYou ? "Tell Dolly what you changed, then hand back" : "Tell Dolly something, like “skip the pricing screen”"}
              onSend={() => {
                studio.message(film.id, message);
                setMessage("");
              }}
              hint="Dolly reads it before its next step."
            />
          )}
        </div>
      </footer>
    </div>
  );
}

function statusWord(film: FilmData): string {
  return film.heldByYou ? "You have the controls" : "Paused";
}

const lower = (text: string) => (text ? text[0]!.toLowerCase() + text.slice(1) : text);

/** Before there is a shot list: the screens Dolly has looked at, as text. */
function ScreensFound({ film }: { film: FilmData }) {
  if (film.screens.length === 0) return null;
  return (
    <p className="mute" style={{ margin: 0, fontSize: 12, lineHeight: 1.6 }}>
      Explored: {film.screens.map((screen) => screen.name).join(" · ")}
    </p>
  );
}

function MessageField({ value, onChange, onSend, placeholder, hint }: { value: string; onChange: (value: string) => void; onSend: () => void; placeholder: string; hint: string }) {
  return (
    <label style={{ flex: "1 1 auto", display: "flex", alignItems: "center", gap: 12 }}>
      <span className="sr">{placeholder}</span>
      <input
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && value.trim()) onSend();
        }}
        style={{ flex: "1 1 auto", minWidth: 0, height: 30, border: 0, background: "transparent", outline: "none" }}
      />
      <span className="mute" style={{ fontSize: 12, whiteSpace: "nowrap" }}>{value.trim() ? "Press Return to send" : hint}</span>
    </label>
  );
}

function outputForFormat(film: FilmData, format: FormatId): string | null {
  if (!film.outputs.length) return null;
  const spec = FORMATS.find((item) => item.id === format);
  const match = film.outputs.find((path) => {
    const low = path.toLowerCase();
    return low.includes(format) || (spec ? low.includes(spec.shape.toLowerCase()) : false);
  });
  return match ?? film.outputs[0] ?? null;
}

function Ready({ film, inspector, onInspector, onBack, initialRestore }: PageProps) {
  const { settings } = useSnapshot();
  const { status, blockedReason, triggerUpdate } = useUpdate();
  const studio = useStudio();
  const [column, width] = useColumn();
  const [message, setMessage] = useState(initialRestore?.draftMessage ?? "");
  const initialFormat = initialRestore?.format && film.formats.includes(initialRestore.format)
    ? initialRestore.format
    : (film.formats[0] ?? "website");
  const [format, setFormat] = useState<FormatId>(initialFormat);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const activeOutput = isNative && !simulates(settings) ? outputForFormat(film, format) : null;
  const player = usePlayer(film, videoRef, activeOutput, initialRestore?.timelinePos);
  const made = film.finishedAt ? Math.max(1, Math.round((film.finishedAt - film.createdAt) / 60000)) : null;

  useRestartParticipant({
    id: "film-view",
    captureState: () => ({
      filmInspector: inspector,
      filmFormat: format,
      filmTimelinePos: player.t,
      filmDraftMessage: message,
    }),
  });

  const exports: MenuItem[] = film.outputs.length
    ? [
        ...film.outputs.map((path) => ({ label: `Open ${outputName(film, path)}`, run: () => openFile(path) })),
        "separator",
        ...film.outputs.map((path) => ({ label: `Show ${outputName(film, path)} in Finder`, run: () => reveal(path) })),
      ]
    : [{ label: "No files yet", run: () => {}, disabled: true }];

  return (
    <div className="window ground">
      <header className="toolbar inset" data-drag-region>
        <button type="button" className="icon-btn" aria-label="Back to Films" onClick={onBack}><Back /></button>
        <div className="stack side" style={{ width: 300 }}>
          <b>{filmTitle(film)}</b>
          <span>{film.app.name} · {film.length} s{made ? ` · made in ${made} min` : ""}</span>
        </div>
        <span className="spacer" />
        {film.formats.length > 1 && (
          <div className="seg" role="radiogroup" aria-label="Format">
            {film.formats.map((id) => (
              <button key={id} type="button" role="radio" aria-checked={format === id} onClick={() => setFormat(id)}>
                {FORMATS.find((item) => item.id === id)?.shape}
              </button>
            ))}
          </div>
        )}
        <span className="spacer" />
        <div className="side end" style={{ width: 300 }}>
          <UpdatePill status={status} onActivate={() => void triggerUpdate()} blockedReason={blockedReason} compact />
          {film.version > 1 && <span className="mute" style={{ fontSize: 12 }}>Version {film.version}</span>}
          <button type="button" className={inspector ? "icon-btn on" : "icon-btn"} aria-label={inspector ? "Hide details" : "Show details"} aria-pressed={inspector} onClick={onInspector}><InspectorIcon /></button>
          <button
            type="button"
            className="btn"
            aria-haspopup="menu"
            onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              setMenu({ x: box.right, y: box.bottom + 4 });
            }}
          >
            Export…
          </button>
        </div>
      </header>

      <div className="body">
        <div className="column" ref={column}>
          <div style={{ width, display: "flex", flexDirection: "column" }}>
            {activeOutput ? (
              <VideoPlayerFrame src={fileSrc(activeOutput)} width={width} videoRef={videoRef} onToggle={player.toggle} />
            ) : (
              <PlayerFrame film={film} width={width} format={format} t={player.t} />
            )}
            <div className="shot-line" style={{ alignItems: "center", gap: 14 }}>
              <button type="button" className="icon-btn" aria-label={player.playing ? "Pause" : "Play"} onClick={player.toggle}>
                {player.playing ? <PauseGlyph /> : <Play />}
              </button>
              <span className="tabular" style={{ fontSize: 12 }}>{clock(player.t)}</span>
              <Scrubber t={player.t} total={player.total} onSeek={player.seek} />
              <span className="tabular mute" style={{ fontSize: 12 }}>{clock(player.total)}</span>
            </div>
            <Filmstrip film={film} onRetake={(shot) => studio.retake(film.id, shot.id)} onSelect={(shot) => player.seek(shotStart(film, shot))} />
          </div>
        </div>
        {inspector && <Details film={film} />}
      </div>

      <footer className="bottom">
        <div className="inner" style={{ width }}>
          <MessageField
            value={message}
            onChange={setMessage}
            placeholder="Ask for a change, like “end on the logo a bit longer”"
            onSend={() => {
              studio.message(film.id, message);
              setMessage("");
            }}
            hint="Only the changed shots are filmed again."
          />
        </div>
      </footer>
      {menu && <Menu x={menu.x} y={menu.y} align="right" items={exports} onClose={() => setMenu(null)} />}
    </div>
  );
}

function VideoPlayerFrame({ src, width, videoRef, onToggle }: { src: string; width: number; videoRef: React.RefObject<HTMLVideoElement>; onToggle: () => void }) {
  const height = Math.round((width * 9) / 16);
  return (
    <div className="footage" style={{ width, height, background: "#0b0b0b", boxShadow: "0 1px 2px rgba(0,0,0,0.08), 0 8px 30px rgba(0,0,0,0.08)" }}>
      <video
        key={src}
        ref={videoRef}
        src={src}
        playsInline
        preload="metadata"
        className="snap"
        onClick={onToggle}
      />
    </div>
  );
}

function outputName(film: FilmData, path: string): string {
  const format = FORMATS.find((item) => path.includes(`(${item.id}`) || path.toLowerCase().includes(item.shape.toLowerCase()));
  return format?.shape ?? path.split("/").pop() ?? path;
}

function shotStart(film: FilmData, shot: Shot): number {
  return timeline(film).find((placed) => placed.shot.id === shot.id)?.start ?? 0;
}

/** The finished film in the chosen format, letterboxed into the 16:9 player. */
function PlayerFrame({ film, width, format, t }: { film: FilmData; width: number; format: FormatId; t: number }) {
  const height = Math.round((width * 9) / 16);
  const [w, h] = FORMATS.find((item) => item.id === format)?.size ?? [16, 9];
  const inner = w / h >= 16 / 9 ? width : Math.round((height * w) / h);
  const lines = sentences(film.line);
  const placed = timeline(film);
  const index = placed.findIndex((item) => t >= item.start && t < item.end);
  const caption = index === 0 ? lines[0] : index === placed.length - 1 || index === -1 ? lines.at(-1) : undefined;
  return (
    <div style={{ width, height, display: "flex", justifyContent: "center", background: inner < width ? "#1d1d1f" : undefined }}>
      <Footage film={film} width={inner} height={height} aspect={FORMATS.find((item) => item.id === format)?.aspect ?? "16:9"} mode="player" t={t} {...(caption ? { caption } : {})} />
    </div>
  );
}

function usePlayer(film: FilmData, videoRef: React.RefObject<HTMLVideoElement>, activeOutput: string | null, initialTime?: number) {
  const fallbackTotal = Math.max(duration(film), 0.001);
  const [total, setTotal] = useState(fallbackTotal);
  const pendingRestoreRef = useRef<number | null>(
    typeof initialTime === "number" && Number.isFinite(initialTime) && initialTime > 0 ? initialTime : null,
  );
  const [t, setT] = useState(() => {
    const start = pendingRestoreRef.current ?? 0;
    return Math.max(0, Math.min(fallbackTotal, start));
  });
  const [playing, setPlaying] = useState(false);
  const last = useRef<number | null>(null);

  useEffect(() => {
    if (pendingRestoreRef.current !== null && !activeOutput) {
      const target = Math.max(0, Math.min(fallbackTotal, pendingRestoreRef.current));
      pendingRestoreRef.current = null;
      setT(target);
      setPlaying(false);
      setTotal(fallbackTotal);
      return;
    }
    setT(0);
    setPlaying(false);
    setTotal(fallbackTotal);
  }, [activeOutput, fallbackTotal]);

  useEffect(() => {
    const el = videoRef.current;
    if (!activeOutput || !el) return;
    const onMeta = () => {
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : total;
      if (Number.isFinite(el.duration) && el.duration > 0) setTotal(el.duration);
      if (pendingRestoreRef.current !== null) {
        const target = Math.max(0, Math.min(dur, pendingRestoreRef.current));
        pendingRestoreRef.current = null;
        el.currentTime = target;
        setT(target);
      }
    };
    const onTime = () => setT(el.currentTime);
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onEnded = () => {
      setPlaying(false);
      setT(el.duration || total);
    };
    el.addEventListener("loadedmetadata", onMeta);
    el.addEventListener("timeupdate", onTime);
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("ended", onEnded);
    return () => {
      el.removeEventListener("loadedmetadata", onMeta);
      el.removeEventListener("timeupdate", onTime);
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("ended", onEnded);
    };
  }, [activeOutput, videoRef, total]);

  useEffect(() => {
    if (activeOutput || !playing) return;
    let frame = 0;
    last.current = null;
    const tick = (now: number) => {
      const delta = last.current === null ? 0 : (now - last.current) / 1000;
      last.current = now;
      let stop = false;
      setT((current) => {
        const next = current + delta;
        if (next >= total) {
          stop = true;
          return total;
        }
        return next;
      });
      if (stop) setPlaying(false);
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [activeOutput, playing, total]);

  const toggle = () => {
    const el = videoRef.current;
    if (activeOutput && el) {
      if (el.paused) {
        if (el.ended || el.currentTime >= total - 0.05) el.currentTime = 0;
        void el.play().catch(() => {});
      } else {
        el.pause();
      }
      return;
    }
    if (!playing && t >= total) setT(0);
    setPlaying(!playing);
  };

  const seek = (to: number) => {
    const clamped = Math.max(0, Math.min(total, to));
    const el = videoRef.current;
    if (activeOutput && el) el.currentTime = clamped;
    setT(clamped);
  };

  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.key !== " " || event.target instanceof HTMLInputElement || event.target instanceof HTMLButtonElement) return;
      event.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  });

  return { t: Math.min(t, total), total, playing, toggle, seek };
}

function Scrubber({ t, total, onSeek }: { t: number; total: number; onSeek: (t: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const share = total > 0 ? t / total : 0;
  const seekTo = (clientX: number) => {
    const box = ref.current?.getBoundingClientRect();
    if (box) onSeek(((clientX - box.left) / box.width) * total);
  };
  return (
    <div
      ref={ref}
      className="scrubber"
      role="slider"
      aria-label="Position"
      aria-valuemin={0}
      aria-valuemax={Math.round(total)}
      aria-valuenow={Math.round(t)}
      aria-valuetext={`${clock(t)} of ${clock(total)}`}
      tabIndex={0}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        seekTo(event.clientX);
      }}
      onPointerMove={(event) => {
        if (event.buttons) seekTo(event.clientX);
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight") onSeek(t + 1);
        if (event.key === "ArrowLeft") onSeek(t - 1);
      }}
    >
      <span className="played" style={{ width: `${share * 100}%` }} />
      <span className="knob" style={{ left: `${share * 100}%` }} />
    </div>
  );
}

function Details({ film }: { film: FilmData }) {
  const studio = useStudio();
  const [screens, setScreens] = useState(false);
  const picked = film.screens.filter((screen) => screen.picked).length;
  return (
    <aside className="inspector" aria-label="Film details">
      <section style={{ paddingTop: 20 }}>
        <span className="caps">Direction</span>
        {film.line ? (
          <>
            <span className="h2">{film.line}</span>
            {film.why && <span style={{ fontSize: 12, lineHeight: 1.55, color: "var(--ink-2)" }}>{film.why}</span>}
            {film.alternatives.length > 0 && (
              <>
                <span className="mute" style={{ fontSize: 12, paddingTop: 4 }}>Also considered</span>
                {film.alternatives.map((line) => (
                  <div key={line} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                    <span style={{ flex: "1 1 auto" }}>{line}</span>
                    <button type="button" className="btn tiny" onClick={() => studio.changeDirection(film.id, line)} aria-label={`Use “${line}”`}>Use</button>
                  </div>
                ))}
              </>
            )}
          </>
        ) : (
          <span className="mute" style={{ fontSize: 12 }}>Dolly settles on one line once it has seen the app.</span>
        )}
      </section>

      {film.shots.length > 0 && (
        <section>
          <div style={{ display: "flex", alignItems: "baseline" }}>
            <span className="caps" style={{ flex: "1 1 auto" }}>Shots</span>
            <span className="mute" style={{ fontSize: 11 }}>Why each one</span>
          </div>
          {film.shots.map((shot, index) => (
            <div key={shot.id} className="why">
              <span className="mute">{index + 1}</span>
              <span style={{ fontWeight: 500 }}>{shot.title} <span className="mute" style={{ fontWeight: 400 }}>· {MOVE_NAME[shot.move]}</span></span>
              <span />
              <span style={{ color: "var(--ink-2)", lineHeight: 1.45 }}>{shot.why}</span>
            </div>
          ))}
        </section>
      )}

      <section style={{ gap: 0, paddingTop: 14, paddingBottom: 14 }}>
        <button type="button" className="row" aria-expanded={screens} onClick={() => setScreens(!screens)} disabled={film.screens.length === 0}>
          <span style={{ flex: "1 1 auto" }}>Screens Dolly explored</span>
          <span className="mute" style={{ marginRight: 8 }}>{film.screens.length}</span>
          <span style={{ transform: screens ? "rotate(90deg)" : undefined, display: "flex" }}><StepChevron /></span>
        </button>
        {screens && (
          <ul className="screens">
            {film.screens.map((screen) => (
              <li key={screen.name}>{screen.name}{screen.picked && <span className="mute"> · in the film</span>}</li>
            ))}
            {picked > 0 && <li className="mute">{picked} of {film.screens.length} made it into the film.</li>}
          </ul>
        )}
        <Row name="Everything Dolly did">{film.steps} steps</Row>
        <Row name={film.stage === "ready" ? "Cost" : "Cost so far"}>{money(film.cost)}</Row>
      </section>

      {film.log.length > 0 && (
        <section>
          <span className="caps">Live activity</span>
          <ul className="activity">
            {[...film.log].reverse().slice(0, 20).map((entry) => (
              <li key={entry.id} className={entry.status ?? "ok"}>
                <span className="dot" aria-hidden="true" />
                <span className="text">{entry.text}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </aside>
  );
}

function Row({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="row">
      <span style={{ flex: "1 1 auto" }}>{name}</span>
      <span className="mute">{children}</span>
    </div>
  );
}
