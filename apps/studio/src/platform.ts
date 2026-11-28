// Everything that differs between the Wails shell and a plain browser tab
// (vite dev, tests). The Go side owns processes and secrets, so the API key
// never reaches the web view: it is read from the login keychain and handed to
// pi as an environment variable.

import { broadcastChannel, type Channel, type Message } from "./bridge.ts";
import type { PiProcess, Spawn } from "./agent/pi.ts";

/** What pi has said since the last time the web view looked. */
interface Batch {
  lines: { seq: number; line: string }[];
  after: number;
  done: boolean;
  code: number | null;
  stderr: string;
}
import { piArgs } from "./agent/rpc.ts";
import { FakeClient, trusted, type DollyClient, type Output } from "./system/client.ts";

export type Panel = "main" | "settings" | "glance" | "tray";

/** True inside Dolly.app; Wails serves the page over its own scheme. */
export const isNative = typeof window !== "undefined" && location.protocol === "wails:";
export const isMac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);

type Runtime = {
  Call: { ByName(method: string, ...args: unknown[]): Promise<unknown> };
  Events: {
    On(name: string, callback: (event: { data: unknown }) => void): () => void;
    Emit(name: string, data?: unknown): void;
  };
};

const RUNTIME = "/wails/runtime.js";
let runtime: Promise<Runtime> | undefined;

/** Wails' JavaScript runtime, pulled in only in the app. */
function shell(): Promise<Runtime> {
  runtime ??= import(/* @vite-ignore */ RUNTIME) as Promise<Runtime>;
  return runtime;
}

/** Studio is the single Go service the web view may call: `package.Type.Method`. */
const SERVICE = "main.Studio.Invoke";

/** Runs one command. The Go side dispatches on the name and reads `args`. */
export async function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const { Call } = await shell();
  return Call.ByName(SERVICE, command, args) as Promise<T>;
}

export function channel(): Channel {
  if (!isNative) return broadcastChannel();
  const listeners = new Set<(message: Message) => void>();
  void shell().then(({ Events }) => Events.On("studio", (event) => {
    for (const listener of listeners) listener(event.data as Message);
  }));
  return {
    post: (message) => void shell().then(({ Events }) => Events.Emit("studio", message)),
    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function openPanel(panel: Panel): void {
  if (isNative) void invoke("show_window", { label: panel });
  else if (panel === "main") window.open("#/", "dolly-main");
  else window.open(`#/${panel}`, `dolly-${panel}`, panel === "settings" ? "width=640,height=640" : "width=360,height=520");
}

export function signalMainReady(): void {
  if (isNative) void invoke("main_ready").catch(() => {});
}

export function hidePanel(panel: Panel): void {
  if (isNative) void invoke("hide_window", { label: panel });
}

export function closePanel(): void {
  if (isNative) void invoke("hide_window", { label: route() });
  else window.close();
}

export function quit(): void {
  if (isNative) void invoke("quit");
}

export async function notify(title: string, body: string): Promise<void> {
  if (isNative) return invoke("notify", { title, body });
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    new Notification(title, { body });
  }
}

/** The keychain outlives the web view's storage, so ask it what it holds. */
export async function keyHint(provider: string): Promise<string> {
  if (!isNative) return "";
  return invoke<string>("secret_hint", { provider });
}

export interface PiStatus {
  installed: boolean;
  ready: boolean;
  providers: string[];
  models: string[];
}

export async function piStatus(): Promise<PiStatus> {
  if (!isNative) return { installed: false, ready: false, providers: [], models: [] };
  return invoke<PiStatus>("pi_status").catch(() => ({ installed: false, ready: false, providers: [], models: [] }));
}

/**
 * True while films are rehearsed by the bundled script instead of being filmed
 * by pi: no shell, the `demo` flag, or no key / local pi provider yet.
 */
export function simulates(settings: { provider?: string; keyHint: string }): boolean {
  const demo = typeof location !== "undefined" && new URLSearchParams(location.search).has("demo");
  if (!isNative || demo) return true;
  if (settings.provider === "pi" || settings.provider === "commandcode") return false;
  return !settings.keyHint;
}

export async function saveKey(provider: string, key: string): Promise<string> {
  if (!isNative) return key.slice(-4);
  return invoke<string>("secret_set", { provider, key });
}

export async function testConnection(provider: string, endpoint = ""): Promise<{ ok: boolean; ms: number; error?: string }> {
  if (!isNative) return { ok: true, ms: 0 };
  return invoke("provider_check", { provider, endpoint });
}

/** `dolly` itself: the bundled binary through the Go side, or a fake in a browser tab. */
export const dolly: DollyClient = isNative ? { run: (argv) => invoke<Output>("dolly", { argv }) } : new FakeClient();

export interface Permissions {
  screen: boolean;
  accessibility: boolean;
  /** Why Accessibility cannot be answered: dolly itself did not run. */
  problem?: string;
}

export async function permissions(): Promise<Permissions> {
  if (!isNative) return { screen: true, accessibility: true };
  const studioScreen = await invoke<boolean>("screen_access").catch(() => false);
  try {
    const [accessibility, driverScreenRes] = await Promise.all([
      trusted(dolly),
      dolly.run(["trust", "--screen"]).catch(() => ({ ok: false, trusted: studioScreen })),
    ]);
    const driverScreen = Boolean(driverScreenRes.ok && (driverScreenRes as { trusted?: unknown }).trusted);
    return { screen: studioScreen && driverScreen, accessibility };
  } catch (error) {
    // A build without `dolly` next to it cannot answer, and saying "not allowed"
    // would send the person to a System Settings row that will never appear.
    return { screen: studioScreen, accessibility: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

/** Asks macOS for the permission, then opens its pane in System Settings. */
export function askPermission(kind: keyof Permissions): void {
  if (!isNative) return;
  if (kind === "accessibility") void trusted(dolly, true).catch(() => false);
  if (kind === "screen") void dolly.run(["trust", "--screen", "--prompt", "--wait", "2"]).catch(() => {});
  void invoke("open_permission_settings", { kind });
}

export interface InstalledApp {
  name: string;
  path: string;
  version: string;
}

const SAMPLE_APPS: InstalledApp[] = [
  { name: "Margin", path: "/Applications/Margin.app", version: "3.2" },
  { name: "Tempo", path: "/Applications/Tempo.app", version: "1.8" },
  { name: "Ledger", path: "/Applications/Ledger.app", version: "5.0.1" },
];

export async function installedApps(): Promise<InstalledApp[]> {
  if (!isNative) return SAMPLE_APPS;
  return invoke<InstalledApp[]>("installed_apps");
}

/** Shows a file in Finder (or the system file manager). */
export function reveal(path: string): void {
  if (isNative) void invoke("reveal", { path });
}

/** Opens a file in its default macOS app (e.g. QuickTime Player for MP4). */
export function openFile(path: string): void {
  if (isNative) void invoke("open_file", { path });
}

/** The short status next to the menu bar icon, like “3/5”; empty hides it. */
export function setTrayTitle(title: string): void {
  if (isNative) void invoke("tray_title", { title });
}

export async function chooseApp(): Promise<InstalledApp | null> {
  if (!isNative) return null;
  return invoke("choose_app");
}

/** Where the live view of the app being filmed writes its frames. */
export interface LiveFrame {
  pid: number;
  window: number;
  /** One PNG, overwritten by the next capture. */
  path: string;
}

export async function startLive(app: string): Promise<LiveFrame | null> {
  if (!isNative) return null;
  return invoke<LiveFrame | null>("live_start", { app }).catch(() => null);
}

export async function stopLive(): Promise<void> {
  if (isNative) await invoke("live_stop").catch(() => {});
}

/** A local file the web view may show: the Go asset server streams it, ranges included. */
export function fileSrc(path: string): string {
  return isNative ? `/_dolly/file?path=${encodeURIComponent(path)}` : path;
}

/** Spawns `pi --mode rpc` through the Go side, one process per film. */
export const spawnPi: Spawn = async (film, settings) => {
  const paths = await invoke<{ skill: string; extension: string; sessions: string }>("agent_paths");
  // An OpenAI-compatible address becomes pi's own `dolly` provider, described
  // in a models.json the Go side writes; the named providers are pi's.
  const custom = settings.provider === "custom";
  const endpoint = custom ? settings.endpoint.trim() : "";
  if (custom && !endpoint) throw new Error("Set the provider's address in Settings.");
  const args = piArgs({
    skill: paths.skill,
    extension: paths.extension,
    sessionDir: `${paths.sessions}/${film.id}`,
    provider: custom ? "dolly" : settings.provider,
    model: settings.model,
  });
  const lines = new Set<(line: string) => void>();
  const exits = new Set<(code: number | null, stderr: string) => void>();
  await invoke("pi_start", { id: film.id, args, provider: settings.provider, endpoint, model: settings.model });

  // What pi says is pulled, not pushed: one lost event would leave a film that
  // never moves, and a dropped record is cheaper to recover than to notice.
  void (async () => {
    let after = 0;
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (;;) {
      const batch = await invoke<Batch>("pi_lines", { id: film.id, after }).catch(() => null);
      if (!batch) return;
      after = batch.after;
      for (const record of batch.lines) for (const listener of lines) listener(record.line);
      if (batch.done) {
        for (const listener of exits) listener(batch.code, batch.stderr ?? "");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  })();
  const process: PiProcess = {
    // The Go side ends each record with its own "\n".
    send: (line) => void invoke("pi_send", { id: film.id, line: line.replace(/\n$/, "") }),
    onLine: (listener) => lines.add(listener),
    onExit: (listener) => exits.add(listener),
    kill: () => void invoke("pi_kill", { id: film.id }),
  };
  return process;
};

export function route(): Panel {
  const hash = typeof location === "undefined" ? "" : location.hash.replace(/^#\/?/, "");
  return hash === "settings" || hash === "glance" || hash === "tray" ? hash : "main";
}

export type UpdateState =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "verifying"
  | "ready_to_restart"
  | "flushing"
  | "installing"
  | "error";

export interface UpdateStatus {
  current: string;
  latest?: string;
  available: boolean;
  state: UpdateState;
  progress: number;
  can_apply: boolean;
  release_url?: string;
  notes?: string;
  error?: string;
}

export interface UpdateHandoff {
  schema_version: number;
  from_version: string;
  to_version: string;
  created_at_ms: number;
  ttl_ms: number;
  app_state: Record<string, unknown>;
}

const FALLBACK_UPDATE_STATUS: UpdateStatus = {
  current: typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "0.0.0",
  available: false,
  state: "idle",
  progress: 0,
  can_apply: false,
};

export async function updateStatus(): Promise<UpdateStatus> {
  if (!isNative) return FALLBACK_UPDATE_STATUS;
  return invoke<UpdateStatus>("update_status").catch(() => FALLBACK_UPDATE_STATUS);
}

export async function updateCheck(): Promise<UpdateStatus> {
  if (!isNative) return FALLBACK_UPDATE_STATUS;
  return invoke<UpdateStatus>("update_check");
}

export async function updateApply(): Promise<UpdateStatus> {
  if (!isNative) return FALLBACK_UPDATE_STATUS;
  return invoke<UpdateStatus>("update_apply");
}

export async function updateCommitRestart(appState: Record<string, unknown>): Promise<void> {
  if (!isNative) return;
  await invoke("update_commit_restart", { app_state: appState });
}

export async function updateTakeHandoff(): Promise<UpdateHandoff | null> {
  if (!isNative) return null;
  return invoke<UpdateHandoff | null>("update_take_handoff").catch(() => null);
}

export function onUpdateStatus(listener: (status: UpdateStatus) => void): () => void {
  if (!isNative) return () => {};
  let active = true;
  let off: (() => void) | undefined;
  void shell().then(({ Events }) => {
    if (!active) return;
    off = Events.On("update_status", (event) => {
      if (event.data && typeof event.data === "object") {
        listener(event.data as UpdateStatus);
      }
    });
  });
  return () => {
    active = false;
    off?.();
  };
}

export function openExternalURL(url: string): void {
  if (!url) return;
  if (isNative) {
    void invoke("open_url", { url }).catch(() => {});
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}
