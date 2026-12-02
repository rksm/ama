// Session persistence for Ama (BRIEF.org, "App sessions"). Kept free of Electron
// imports so `bun test` runs its tests directly.
//
// Each backend has one session file in the app's data folder:
//   sessions/<encoded backend origin>.json
// It stores the open tabs in strip order, the selected tab's index, each tab's
// address, title, and sessionStorage, and the reopen stack.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RESTORED_KEY, type SavedStorage } from "../shared/app.ts";
import { isDashboardUrl, isSavedStorage } from "./rules.ts";
import {
  type ClosedTab,
  MAX_REOPEN,
  type TabData,
  type TabsState,
} from "./tabs.ts";

/** Current session file format version. */
export const SESSION_VERSION = 1;

/** One open tab as written to the session file. */
export interface SavedTab {
  url: string;
  title: string;
  storage: SavedStorage | null;
}

/** One backend's session file on disk. */
export interface SavedSession {
  version: typeof SESSION_VERSION;
  tabs: SavedTab[];
  /** 0-based index of the selected tab in `tabs`. */
  selected: number;
  /** Reopen stack, newest at the end (capped at MAX_REOPEN). */
  reopen: ClosedTab[];
}

/** Returns the session file path for `backend` inside `dataDir`. */
export function sessionFilePath(dataDir: string, backend: URL): string {
  return join(
    dataDir,
    "sessions",
    `${encodeURIComponent(backend.origin)}.json`,
  );
}

/** Adds `RESTORED_KEY = "1"` to saved storage for a restored or reopened tab's seed. */
export function withRestoredFlag(storage: SavedStorage | null): SavedStorage {
  const entries = (storage ?? []).filter(([k]) => k !== RESTORED_KEY);
  return [...entries, [RESTORED_KEY, "1"]];
}

/** Removes `RESTORED_KEY` from storage before saving it to the session file. */
export function stripRestoredFlag(
  storage: SavedStorage | null,
): SavedStorage | null {
  if (storage === null) return null;
  return storage.filter(([k]) => k !== RESTORED_KEY);
}

/** Validates and parses a session JSON string for `backend`, or returns null. */
export function parseSession(raw: string, backend: URL): SavedSession | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== SESSION_VERSION) return null;
  if (!Array.isArray(obj.tabs)) return null;

  const tabs: SavedTab[] = [];
  const rawSelected =
    typeof obj.selected === "number" && Number.isInteger(obj.selected)
      ? obj.selected
      : 0;
  let adjustedSelected = -1;

  for (let i = 0; i < obj.tabs.length; i++) {
    const item = parseSavedEntry(obj.tabs[i], backend);
    if (!item) continue;
    if (adjustedSelected < 0 && i >= rawSelected) {
      adjustedSelected = tabs.length;
    }
    tabs.push(item);
  }
  if (tabs.length === 0) return null;
  if (adjustedSelected < 0) {
    adjustedSelected = tabs.length - 1;
  }

  const reopen: ClosedTab[] = [];
  if (Array.isArray(obj.reopen)) {
    for (const item of obj.reopen) {
      const valid = parseSavedEntry(item, backend);
      if (valid) reopen.push(valid);
    }
  }

  return {
    version: SESSION_VERSION,
    tabs,
    selected: adjustedSelected,
    reopen: reopen.slice(-MAX_REOPEN),
  };
}

function parseSavedEntry(value: unknown, backend: URL): SavedTab | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.url !== "string" || !isDashboardUrl(obj.url, backend)) {
    return null;
  }
  const title =
    typeof obj.title === "string" && obj.title.trim() ? obj.title : "Ama";
  const storage = isSavedStorage(obj.storage)
    ? stripRestoredFlag(obj.storage)
    : null;
  return { url: obj.url, title, storage };
}

/** Builds a `SavedSession` from live tab state and captured storages. */
export function buildSavedSession(
  state: TabsState,
  storageOf: (tab: TabData) => SavedStorage | null,
  backend: URL,
): SavedSession | null {
  const tabs: SavedTab[] = [];
  let selected = 0;
  for (const tab of state.tabs) {
    if (!isDashboardUrl(tab.url, backend)) continue;
    if (tab.id === state.selectedId) selected = tabs.length;
    tabs.push({
      url: tab.url,
      title: tab.title,
      storage: stripRestoredFlag(storageOf(tab)),
    });
  }
  if (tabs.length === 0) return null;
  const reopen: ClosedTab[] = state.reopen
    .filter((entry) => isDashboardUrl(entry.url, backend))
    .slice(-MAX_REOPEN)
    .map((entry) => ({
      url: entry.url,
      title: entry.title,
      storage: stripRestoredFlag(entry.storage),
    }));
  return {
    version: SESSION_VERSION,
    tabs,
    selected,
    reopen,
  };
}

/** Converts a `SavedSession` into lazy `TabsState` ready for launch restore. */
export function restoreSessionState(
  saved: SavedSession,
  makeId: () => string,
): TabsState {
  const tabs: TabData[] = saved.tabs.map((item) => ({
    id: makeId(),
    url: item.url,
    title: item.title,
    marks: null,
    loaded: false,
    seed: withRestoredFlag(item.storage),
    lastStorage: item.storage,
    failed: false,
  }));
  const selectedIndex = Math.max(0, Math.min(tabs.length - 1, saved.selected));
  return {
    tabs,
    selectedId: tabs[selectedIndex]?.id ?? null,
    reopen: saved.reopen.slice(-MAX_REOPEN),
  };
}

/** Synchronously reads and validates the saved session file, or returns null. */
export function readSessionSync(
  filePath: string,
  backend: URL,
): SavedSession | null {
  try {
    return parseSession(readFileSync(filePath, "utf8"), backend);
  } catch {
    return null;
  }
}

/**
 * Atomically writes `session` to `filePath`: a temp file, flushed to disk,
 * renamed over the old file, and the folder flushed too. So neither a crash
 * of the process nor a power loss leaves a half-written file. (On macOS,
 * Node's fsync is `F_FULLFSYNC`.)
 */
export async function writeSession(
  filePath: string,
  session: SavedSession,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    const file = await open(tmp, "w", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(session, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  const folder = await open(dir, "r");
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}
