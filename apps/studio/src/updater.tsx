import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Film, FormatId } from "./model/types.ts";
import {
  onUpdateStatus,
  openExternalURL,
  updateApply,
  updateCheck,
  updateCommitRestart,
  updateStatus,
  type UpdateStatus,
} from "./platform.ts";

const SMART_AUTO_RESTART_WINDOW_MS = 8_000;
const RECENT_INPUT_GUARD_MS = 2_000;

const INITIAL_STATUS: UpdateStatus = {
  current: typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "0.0.0",
  available: false,
  state: "idle",
  progress: 0,
  can_apply: false,
};

/**
 * Participant in the zero-data-loss restart barrier.
 * Views and persistence layers register flush/guard/snapshot callbacks so
 * restarting into an update never discards debounced edits, drafts, or active renders.
 */
export interface RestartParticipant {
  id: string;
  /** Returns a human-readable reason when automatic or manual restart must pause at `↻ vX.Y.Z`. */
  getBlockingReason?: () => string | null;
  /** Returns true if this block only pauses automatic restart (e.g. open sheet), false for hard blocks (active filming/render). */
  softBlock?: boolean;
  /** Flushes pending debounced state to disk/storage before exiting. */
  flushBeforeRestart?: () => Promise<void> | void;
  /** Captures ephemeral UI state to persist into `update-handoff.json`. */
  captureState?: () => Record<string, unknown>;
}

export interface StudioHandoffState {
  page?: "library" | "film";
  filmId?: string;
  libraryFilter?: "all" | "making" | "ready";
  libraryQuery?: string;
  filmInspector?: boolean;
  filmFormat?: FormatId;
  filmTimelinePos?: number;
  filmDraftMessage?: string;
}

export function parseStudioHandoff(raw: Record<string, unknown> | null | undefined): StudioHandoffState {
  if (!raw || typeof raw !== "object") return {};
  const out: StudioHandoffState = {};
  if (raw.page === "library" || raw.page === "film") out.page = raw.page;
  if (typeof raw.filmId === "string" && raw.filmId) out.filmId = raw.filmId;
  if (raw.libraryFilter === "all" || raw.libraryFilter === "making" || raw.libraryFilter === "ready") {
    out.libraryFilter = raw.libraryFilter;
  }
  if (typeof raw.libraryQuery === "string") out.libraryQuery = raw.libraryQuery;
  if (typeof raw.filmInspector === "boolean") out.filmInspector = raw.filmInspector;
  if (raw.filmFormat === "website" || raw.filmFormat === "social" || raw.filmFormat === "appstore") {
    out.filmFormat = raw.filmFormat;
  }
  if (typeof raw.filmTimelinePos === "number" && Number.isFinite(raw.filmTimelinePos) && raw.filmTimelinePos >= 0) {
    out.filmTimelinePos = raw.filmTimelinePos;
  }
  if (typeof raw.filmDraftMessage === "string") out.filmDraftMessage = raw.filmDraftMessage;
  return out;
}

/** Returns a blocking reason when any film is actively exploring, directing, filming, or rendering. */
export function activeWorkBlockingReason(films: readonly Film[]): string | null {
  const running = films.find((film) => film.stage !== "ready" && !film.error && !film.paused);
  if (!running) return null;
  if (running.stage === "final") return `rendering ${running.app.name}`;
  if (running.stage === "filming") return `recording ${running.app.name}`;
  return `working on ${running.app.name}`;
}

export class FlushRegistry {
  private readonly participants = new Map<string, RestartParticipant>();

  register(participant: RestartParticipant): () => void {
    this.participants.set(participant.id, participant);
    return () => {
      if (this.participants.get(participant.id) === participant) {
        this.participants.delete(participant.id);
      }
    };
  }

  getBlockingReasons(includeSoft = true): string[] {
    const reasons: string[] = [];
    for (const p of this.participants.values()) {
      if (!includeSoft && p.softBlock) continue;
      const reason = p.getBlockingReason?.();
      if (reason) reasons.push(reason);
    }
    return reasons;
  }

  /**
   * Flushes all registered participants in parallel. If ANY participant fails
   * to persist its state, throws so restart is aborted and data stays intact.
   */
  async flushAll(): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const p of this.participants.values()) {
      if (p.flushBeforeRestart) {
        tasks.push(Promise.resolve(p.flushBeforeRestart()));
      }
    }
    await Promise.all(tasks);
  }

  captureAll(): Record<string, unknown> {
    const merged: Record<string, unknown> = {};
    for (const p of this.participants.values()) {
      if (p.captureState) {
        Object.assign(merged, p.captureState());
      }
    }
    return merged;
  }
}

export interface UpdateController {
  status: UpdateStatus;
  blockedReason: string | null;
  checkedUpToDate: boolean;
  triggerUpdate: () => Promise<void>;
  checkNow: () => Promise<void>;
  commitRestart: () => Promise<void>;
  registerParticipant: (participant: RestartParticipant) => () => void;
}

const UpdateContext = createContext<UpdateController | null>(null);

interface UpdateProviderProps {
  registry: FlushRegistry;
  films?: readonly Film[];
  onRemoteCommit?: () => void;
  children: ReactNode;
}

export function UpdateProvider({ registry, films = [], onRemoteCommit, children }: UpdateProviderProps) {
  const [status, setStatus] = useState<UpdateStatus>(INITIAL_STATUS);
  const [flushing, setFlushing] = useState(false);
  const [checkedUpToDate, setCheckedUpToDate] = useState(false);

  const clickedAtRef = useRef<number | null>(null);
  const lastInputAtRef = useRef<number>(0);
  const committingRef = useRef(false);
  const filmsRef = useRef(films);
  filmsRef.current = films;
  const onRemoteCommitRef = useRef(onRemoteCommit);
  onRemoteCommitRef.current = onRemoteCommit;

  const getHardBlock = useCallback((): string | null => {
    const active = activeWorkBlockingReason(filmsRef.current);
    if (active) return active;
    const hard = registry.getBlockingReasons(false);
    return hard[0] ?? null;
  }, [registry]);

  const getAnyBlock = useCallback((): string | null => {
    const active = activeWorkBlockingReason(filmsRef.current);
    if (active) return active;
    const all = registry.getBlockingReasons(true);
    return all[0] ?? null;
  }, [registry]);

  // Track recent keyboard/pointer interaction so a slow download never rips focus away.
  useEffect(() => {
    const markInput = () => {
      lastInputAtRef.current = Date.now();
    };
    window.addEventListener("keydown", markInput, true);
    window.addEventListener("pointerdown", markInput, true);
    return () => {
      window.removeEventListener("keydown", markInput, true);
      window.removeEventListener("pointerdown", markInput, true);
    };
  }, []);

  const commitRestart = useCallback(async () => {
    if (onRemoteCommitRef.current) {
      onRemoteCommitRef.current();
      return;
    }
    if (committingRef.current) return;
    if (getHardBlock()) return;
    committingRef.current = true;
    setFlushing(true);
    try {
      await registry.flushAll();
      const snapshot = registry.captureAll();
      await updateCommitRestart(snapshot);
    } catch {
      committingRef.current = false;
      setFlushing(false);
    }
  }, [getHardBlock, registry]);

  useEffect(() => {
    let active = true;

    const handleUpdate = (next: UpdateStatus) => {
      if (!active) return;
      setStatus(next);
      if (next.available) setCheckedUpToDate(false);

      if (!onRemoteCommitRef.current && next.state === "ready_to_restart" && !committingRef.current) {
        const clickedAt = clickedAtRef.current;
        const withinWindow = clickedAt !== null && Date.now() - clickedAt <= SMART_AUTO_RESTART_WINDOW_MS;
        const recentlyInteracted = Date.now() - lastInputAtRef.current < RECENT_INPUT_GUARD_MS;
        const blocked = getAnyBlock();

        if (withinWindow && !recentlyInteracted && !blocked) {
          clickedAtRef.current = null;
          void commitRestart();
        }
      }
    };

    void updateStatus().then(handleUpdate);
    const unlisten = onUpdateStatus(handleUpdate);

    return () => {
      active = false;
      unlisten();
    };
  }, [commitRestart, getAnyBlock]);

  const triggerUpdate = useCallback(async () => {
    if (flushing || status.state === "downloading" || status.state === "verifying" || status.state === "installing") {
      return;
    }

    if (status.state === "ready_to_restart") {
      if (getHardBlock()) return;
      await commitRestart();
      return;
    }

    if (!status.available) return;

    if (!status.can_apply) {
      if (status.release_url) openExternalURL(status.release_url);
      return;
    }

    clickedAtRef.current = Date.now();
    try {
      const next = await updateApply();
      setStatus(next);
    } catch {
      clickedAtRef.current = null;
    }
  }, [commitRestart, flushing, getHardBlock, status]);

  const checkNow = useCallback(async () => {
    setCheckedUpToDate(false);
    try {
      const next = await updateCheck();
      setStatus(next);
      if (!next.available && !next.error) {
        setCheckedUpToDate(true);
      }
    } catch {
      // Status error is handled by Go manager / UI.
    }
  }, []);

  const registerParticipant = useCallback(
    (participant: RestartParticipant) => registry.register(participant),
    [registry],
  );

  const effectiveStatus: UpdateStatus = flushing ? { ...status, state: "flushing" } : status;
  const blockedReason = activeWorkBlockingReason(films) ?? registry.getBlockingReasons(false)[0] ?? null;

  return (
    <UpdateContext.Provider
      value={{
        status: effectiveStatus,
        blockedReason,
        checkedUpToDate,
        triggerUpdate,
        checkNow,
        commitRestart,
        registerParticipant,
      }}
    >
      {children}
    </UpdateContext.Provider>
  );
}

const NOOP_CONTROLLER: UpdateController = {
  status: INITIAL_STATUS,
  blockedReason: null,
  checkedUpToDate: false,
  triggerUpdate: async () => {},
  checkNow: async () => {},
  commitRestart: async () => {},
  registerParticipant: () => () => {},
};

export function useUpdate(): UpdateController {
  return useContext(UpdateContext) ?? NOOP_CONTROLLER;
}

export function useRestartParticipant(participant: RestartParticipant): void {
  const { registerParticipant } = useUpdate();
  const ref = useRef(participant);
  ref.current = participant;

  useEffect(() => {
    return registerParticipant({
      id: participant.id,
      ...(participant.softBlock !== undefined ? { softBlock: participant.softBlock } : {}),
      getBlockingReason: () => ref.current.getBlockingReason?.() ?? null,
      flushBeforeRestart: () => ref.current.flushBeforeRestart?.(),
      captureState: () => ref.current.captureState?.() ?? {},
    });
  }, [participant.id, participant.softBlock, registerParticipant]);
}
