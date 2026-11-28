// Each window loads this page; the hash says which one it is. The main window
// owns the state and the agent; the others mirror it over the bridge.

import { StrictMode, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { RemoteStudio, serve, type Destination } from "./bridge.ts";
import { realClock, type Director } from "./agent/director.ts";
import { PiDirector } from "./agent/pi.ts";
import { SimulatedDirector } from "./agent/simulated.ts";
import { liveShot, shotNumber, Store, type Snapshot } from "./model/store.ts";
import { channel, dolly, hidePanel, isNative, keyHint, notify, openPanel, piStatus, quit, route, setTrayTitle, signalMainReady, simulates, spawnPi, updateTakeHandoff } from "./platform.ts";
import { Film, type FilmRestoreState } from "./screens/Film.tsx";
import { Library, type LibraryFilter } from "./screens/Library.tsx";
import { NewFilm } from "./screens/NewFilm.tsx";
import { Onboarding } from "./screens/Onboarding.tsx";
import { activeFilm, Glance, Tray } from "./screens/Panels.tsx";
import { Settings } from "./screens/Settings.tsx";
import { StudioProvider, useSnapshot } from "./state.tsx";
import { FlushRegistry, parseStudioHandoff, UpdateProvider, useRestartParticipant, useUpdate } from "./updater.tsx";
import "./styles.css";

const SAVED = "dolly-studio";
const panel = route();
document.documentElement.dataset.panel = panel;

function load(store: Store): void {
  try {
    const saved = localStorage.getItem(SAVED);
    if (saved) store.load(JSON.parse(saved) as Snapshot);
  } catch {
    // A missing or unreadable save starts empty.
  }
}

// The key lives in the keychain, which outlives the web view: a window that
// starts with empty storage must not go on rehearsing while a key is right
// there. If no key is saved yet but `pi` already has a configured provider
// (e.g. CommandCode), adopt it automatically so Studio films for real.
function adoptKeyHint(store: Store): void {
  let asked = "";
  const adopt = async () => {
    const { provider, keyHint: hint } = store.settings;
    if (provider === "pi" || provider === "commandcode") return;
    if (hint || provider === asked) return;
    asked = provider;
    const found = await keyHint(provider).catch(() => "");
    if (found) {
      store.updateSettings({ keyHint: found });
      return;
    }
    const status = await piStatus().catch(() => null);
    if (status?.ready && !store.settings.keyHint) {
      const hasCC = status.providers.includes("commandcode");
      store.updateSettings({
        provider: hasCC ? "commandcode" : "pi",
        model: "Recommended",
      });
    }
  };
  store.subscribe(() => void adopt());
  void adopt();
}

function save(store: Store): { flush: () => void; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const write = () => {
    clearTimeout(timer);
    timer = undefined;
    try {
      localStorage.setItem(SAVED, JSON.stringify(store.snapshot()));
    } catch {
      // Storage can be full or blocked; the films still run.
    }
  };
  const unsubscribe = store.subscribe(() => {
    clearTimeout(timer);
    timer = setTimeout(write, 300);
  });
  return {
    flush: write,
    stop: () => {
      clearTimeout(timer);
      unsubscribe();
    },
  };
}

/** A film is rehearsed until the app has a key; with one, pi does the real work. */
function direct(store: Store): void {
  const wantsPi = () => !simulates(store.settings);
  let usingPi = wantsPi();
  const make = (): Director => (usingPi ? new PiDirector(spawnPi, realClock, () => dolly.run(["release"]).then(() => {})) : new SimulatedDirector());
  let stop = make().attach(store);
  store.subscribe(() => {
    if (wantsPi() === usingPi) return;
    stop();
    usingPi = wantsPi();
    stop = make().attach(store);
  });
}

/** Tells the person when Dolly needs them or a film is done, while Studio is out of sight. */
function announce(store: Store): () => void {
  const asked = new Set<string>();
  const done = new Set(store.snapshot().films.filter((film) => film.stage === "ready").map((film) => film.id));
  return store.subscribe(() => {
    const { films, settings } = store.snapshot();
    const away = document.hidden || !document.hasFocus();
    for (const film of films) {
      const question = film.question;
      if (question && !asked.has(question.id)) {
        asked.add(question.id);
        const pick = question.options.find((option) => option.id === question.recommended)?.label;
        if (away && settings.notifyAsk) {
          void notify(`${film.app.name} film needs an answer`, question.seconds && pick ? `${question.text} Otherwise Dolly picks “${pick}” in ${question.seconds} s.` : question.text);
        }
      }
      if (film.stage === "ready" && !done.has(film.id)) {
        done.add(film.id);
        if (away && settings.notifyReady) void notify("Your film is ready", `${film.app.name} · ${film.line}`);
      }
    }
    const film = activeFilm(films);
    const live = film && liveShot(film);
    setTrayTitle(film && live ? `${shotNumber(film, live.id)}/${film.shots.length}` : "");
  });
}

type View = { page: "library" } | { page: "film"; id: string };

function MainShell({
  registry,
  inbox,
  onCommitRequest,
}: {
  registry: FlushRegistry;
  inbox: (listener: (to: Destination) => void) => () => void;
  onCommitRequest: (listener: () => void) => () => void;
}) {
  const { films } = useSnapshot();
  return (
    <UpdateProvider registry={registry} films={films}>
      <App inbox={inbox} onCommitRequest={onCommitRequest} />
    </UpdateProvider>
  );
}

function RemoteShell({
  registry,
  remote,
  children,
}: {
  registry: FlushRegistry;
  remote: RemoteStudio;
  children: ReactNode;
}) {
  const { films } = useSnapshot();
  return (
    <UpdateProvider registry={registry} films={films} onRemoteCommit={() => remote.commitUpdate()}>
      {children}
    </UpdateProvider>
  );
}

function App({
  inbox,
  onCommitRequest,
}: {
  inbox: (listener: (to: Destination) => void) => () => void;
  onCommitRequest: (listener: () => void) => () => void;
}) {
  const { settings, films } = useSnapshot();
  const { commitRestart } = useUpdate();
  const [view, setView] = useState<View>({ page: "library" });
  const [sheet, setSheet] = useState(false);
  const [libraryRestore, setLibraryRestore] = useState<{ filter?: LibraryFilter; query?: string } | null>(null);
  const [filmRestore, setFilmRestore] = useState<(FilmRestoreState & { filmId: string }) | null>(null);
  const filmsRef = useRef(films);
  filmsRef.current = films;

  const back = useCallback(() => {
    setFilmRestore(null);
    setView({ page: "library" });
  }, []);

  // Consume one-shot update-handoff.json once on startup to restore exact view/timeline.
  useEffect(() => {
    let active = true;
    void updateTakeHandoff().then((handoff) => {
      if (!active || !handoff) return;
      const restored = parseStudioHandoff(handoff.app_state);
      if (restored.libraryFilter || restored.libraryQuery) {
        setLibraryRestore({
          ...(restored.libraryFilter ? { filter: restored.libraryFilter } : {}),
          ...(restored.libraryQuery ? { query: restored.libraryQuery } : {}),
        });
      }
      if (restored.page === "film" && restored.filmId && filmsRef.current.some((film) => film.id === restored.filmId)) {
        setFilmRestore({
          filmId: restored.filmId,
          ...(restored.filmInspector !== undefined ? { inspector: restored.filmInspector } : {}),
          ...(restored.filmFormat ? { format: restored.filmFormat } : {}),
          ...(restored.filmTimelinePos !== undefined ? { timelinePos: restored.filmTimelinePos } : {}),
          ...(restored.filmDraftMessage !== undefined ? { draftMessage: restored.filmDraftMessage } : {}),
        });
        setView({ page: "film", id: restored.filmId });
      }
    });
    return () => {
      active = false;
    };
  }, []);

  useRestartParticipant({
    id: "studio-root",
    softBlock: true,
    getBlockingReason: () => (sheet ? "creating a new film" : null),
    captureState: () => ({
      page: view.page,
      ...(view.page === "film" ? { filmId: view.id } : {}),
    }),
  });

  useEffect(() => onCommitRequest(() => void commitRestart()), [commitRestart, onCommitRequest]);

  useEffect(
    () =>
      inbox((to) => {
        if ("film" in to) setView({ page: "film", id: to.film });
        if ("library" in to) setView({ page: "library" });
        if ("newFilm" in to) setSheet(true);
        openPanel("main");
      }),
    [inbox],
  );

  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.key === "n" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setSheet(true);
      }
      if (event.key === "," && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        openPanel("settings");
      }
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, []);

  // While another app is in front, the floating panel keeps the film in reach.
  useEffect(() => {
    if (!isNative) return;
    const blur = () => {
      if (activeFilm(filmsRef.current)) openPanel("glance");
    };
    const focus = () => hidePanel("glance");
    window.addEventListener("blur", blur);
    window.addEventListener("focus", focus);
    return () => {
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
    };
  }, []);

  if (!settings.onboarded) return <Onboarding />;
  const activeRestore = view.page === "film" && filmRestore?.filmId === view.id ? filmRestore : undefined;
  return (
    <>
      {view.page === "film" ? (
        <Film filmId={view.id} onBack={back} {...(activeRestore ? { initialRestore: activeRestore } : {})} />
      ) : (
        <Library
          onOpen={(film) => {
            setFilmRestore(null);
            setView({ page: "film", id: film.id });
          }}
          onNew={() => setSheet(true)}
          {...(libraryRestore ? { initialRestore: libraryRestore } : {})}
        />
      )}
      {sheet && (
        <NewFilm
          onClose={() => setSheet(false)}
          onMade={(id) => {
            setSheet(false);
            setFilmRestore(null);
            setView({ page: "film", id });
          }}
        />
      )}
    </>
  );
}

function start(): void {
  const root = createRoot(document.getElementById("root")!);
  const bridge = channel();

  if (panel === "main") {
    const store = new Store();
    load(store);
    void adoptKeyHint(store);
    const persistence = save(store);
    const registry = new FlushRegistry();
    registry.register({
      id: "store-persistence",
      flushBeforeRestart: persistence.flush,
    });
    announce(store);
    direct(store);
    serve(store, bridge);
    const inbox = (listener: (to: Destination) => void) => bridge.listen((message) => message.kind === "open" && listener(message.to));
    const onCommitRequest = (listener: () => void) => bridge.listen((message) => message.kind === "commit_update" && listener());
    root.render(
      <StrictMode>
        <StudioProvider studio={store}>
          <MainShell registry={registry} inbox={inbox} onCommitRequest={onCommitRequest} />
        </StudioProvider>
      </StrictMode>,
    );
    requestAnimationFrame(() => {
      requestAnimationFrame(() => signalMainReady());
    });
    return;
  }

  const remote = new RemoteStudio(bridge);
  const remoteRegistry = new FlushRegistry();
  const open = (to: Destination) => remote.open(to);
  const page = panel === "settings" ? <Settings /> : panel === "glance" ? <Glance open={open} /> : <Tray open={open} quit={quit} />;
  root.render(
    <StrictMode>
      <StudioProvider studio={remote}>
        <RemoteShell registry={remoteRegistry} remote={remote}>{page}</RemoteShell>
      </StudioProvider>
    </StrictMode>,
  );
}

start();
