// The tabs' state and its rules (BRIEF.org, "The app's logic"). Everything here is
// plain data and pure functions, with no Electron import, so `bun test` runs
// it and the state survives a logic swap on the host.

import type { SavedStorage, TabInfo, TabMarks } from "../shared/app.ts";

/** How many closed tabs the reopen stack keeps (BRIEF.org, "The app's logic"). */
export const MAX_REOPEN = 10;

/** Plain data for one open tab. */
export interface TabData {
  id: string;
  /** The tab's current or initial address on the backend. */
  url: string;
  /** The tab's title (document.title, or a fallback before load). */
  title: string;
  /** Unread and blocked counts reported by the frame, or null before load. */
  marks: TabMarks | null;
  /** Whether the tab's view has loaded its document (false for lazy tabs). */
  loaded: boolean;
  /** Saved sessionStorage waiting to seed the tab's first document, or null. */
  seed: SavedStorage | null;
  /** Last known sessionStorage for session saves when unloaded, offline, or timed out. */
  lastStorage: SavedStorage | null;
  /** Whether the tab currently shows the local failed-load page. */
  failed: boolean;
}

/** One closed tab kept on the reopen stack. */
export interface ClosedTab {
  url: string;
  title: string;
  storage: SavedStorage | null;
}

/** The whole tab state kept on the host as plain data. */
export interface TabsState {
  tabs: TabData[];
  selectedId: string | null;
  /** Newest closed tab at the end. */
  reopen: ClosedTab[];
}

export interface NewTabInput {
  id: string;
  url: string;
  title?: string;
  marks?: TabMarks | null;
  loaded?: boolean;
  seed?: SavedStorage | null;
  lastStorage?: SavedStorage | null;
  failed?: boolean;
}

/** An empty tab state, before the first tab opens. */
export function emptyTabsState(): TabsState {
  return { tabs: [], selectedId: null, reopen: [] };
}

/**
 * Opens a tab after `afterId` (defaulting to the selected tab), or at the end
 * when `afterId` is not present. Selects the new tab unless `select` is false
 * and a tab is already selected.
 */
export function openTab(
  state: TabsState,
  input: NewTabInput,
  options: { afterId?: string | null; select?: boolean } = {},
): TabsState {
  const tab: TabData = {
    id: input.id,
    url: input.url,
    title: input.title ?? "Ama",
    marks: input.marks ?? null,
    loaded: input.loaded ?? false,
    seed: input.seed ?? null,
    lastStorage: input.lastStorage ?? null,
    failed: input.failed ?? false,
  };
  const anchor =
    options.afterId !== undefined ? options.afterId : state.selectedId;
  const anchorIndex =
    anchor === null ? -1 : state.tabs.findIndex((t) => t.id === anchor);
  const insertAt = anchorIndex >= 0 ? anchorIndex + 1 : state.tabs.length;
  const tabs = [
    ...state.tabs.slice(0, insertAt),
    tab,
    ...state.tabs.slice(insertAt),
  ];
  const select = options.select ?? true;
  const selectedId =
    select || state.selectedId === null ? tab.id : state.selectedId;
  return { ...state, tabs, selectedId };
}

/**
 * Closes the tab `id` and pushes it onto the reopen stack (capped at
 * MAX_REOPEN). When the selected tab closes, selection moves to the next tab
 * in the strip's order, else to the one before, else to null.
 */
export function closeTab(
  state: TabsState,
  id: string,
  storage?: SavedStorage | null,
): { state: TabsState; closed: TabData | null } {
  const index = state.tabs.findIndex((t) => t.id === id);
  if (index < 0) return { state, closed: null };
  const closed = state.tabs[index];
  if (!closed) return { state, closed: null };
  const tabs = [...state.tabs.slice(0, index), ...state.tabs.slice(index + 1)];
  let selectedId = state.selectedId;
  if (selectedId === id) {
    if (tabs.length === 0) {
      selectedId = null;
    } else {
      const nextIndex = Math.min(index, tabs.length - 1);
      selectedId = tabs[nextIndex]?.id ?? null;
    }
  }
  const entry: ClosedTab = {
    url: closed.url,
    title: closed.title,
    storage: storage !== undefined ? storage : closed.lastStorage,
  };
  const reopen = [...state.reopen, entry].slice(-MAX_REOPEN);
  return { state: { tabs, selectedId, reopen }, closed };
}

/**
 * Closes every tab whose ID is in `ids`, pushing them onto the reopen stack in
 * strip order (capped at MAX_REOPEN). When `selectId` is given and remains
 * open, it is selected; otherwise if the selected tab closed, selection moves
 * to the next surviving tab after it, else the one before, else null.
 */
export function closeTabs(
  state: TabsState,
  ids: ReadonlySet<string>,
  storageOf?: (id: string) => SavedStorage | null,
  selectId?: string,
): { state: TabsState; closed: TabData[] } {
  const closed = state.tabs.filter((t) => ids.has(t.id));
  if (closed.length === 0) {
    if (
      selectId !== undefined &&
      state.selectedId !== selectId &&
      state.tabs.some((t) => t.id === selectId)
    ) {
      return { state: { ...state, selectedId: selectId }, closed: [] };
    }
    return { state, closed: [] };
  }
  const tabs = state.tabs.filter((t) => !ids.has(t.id));
  let selectedId = state.selectedId;
  if (selectId !== undefined && tabs.some((t) => t.id === selectId)) {
    selectedId = selectId;
  } else if (selectedId === null || ids.has(selectedId)) {
    if (tabs.length === 0) {
      selectedId = null;
    } else {
      const oldIndex = state.tabs.findIndex((t) => t.id === state.selectedId);
      const after = state.tabs
        .slice(oldIndex >= 0 ? oldIndex + 1 : 0)
        .find((t) => !ids.has(t.id));
      selectedId = after?.id ?? tabs[tabs.length - 1]?.id ?? null;
    }
  }
  const entries: ClosedTab[] = closed.map((tab) => ({
    url: tab.url,
    title: tab.title,
    storage: storageOf ? storageOf(tab.id) : tab.lastStorage,
  }));
  const reopen = [...state.reopen, ...entries].slice(-MAX_REOPEN);
  return { state: { tabs, selectedId, reopen }, closed };
}

/**
 * Closes every tab except `keepId`, pushing the closed tabs onto the reopen
 * stack in strip order (capped at MAX_REOPEN), and selects `keepId`.
 */
export function closeOtherTabs(
  state: TabsState,
  keepId: string,
  storageOf?: (id: string) => SavedStorage | null,
): { state: TabsState; closed: TabData[] } {
  if (!state.tabs.some((t) => t.id === keepId)) return { state, closed: [] };
  const others = new Set(
    state.tabs.filter((t) => t.id !== keepId).map((t) => t.id),
  );
  return closeTabs(state, others, storageOf, keepId);
}

/**
 * Selects a tab by ID, or `step` places away wrapping round the strip.
 */
export function selectTab(
  state: TabsState,
  target: { step: number } | { id: string },
): TabsState {
  if (state.tabs.length === 0) return state;
  if ("id" in target) {
    if (!state.tabs.some((t) => t.id === target.id)) return state;
    if (state.selectedId === target.id) return state;
    return { ...state, selectedId: target.id };
  }
  if (!Number.isInteger(target.step) || target.step === 0) return state;
  const current = state.tabs.findIndex((t) => t.id === state.selectedId);
  const start = current >= 0 ? current : 0;
  const n = state.tabs.length;
  const next = (((start + target.step) % n) + n) % n;
  const nextTab = state.tabs[next];
  if (!nextTab || nextTab.id === state.selectedId) return state;
  return { ...state, selectedId: nextTab.id };
}

/**
 * Moves the tab `id` (or the selected tab) to `toIndex`, clamped to the
 * strip's ends.
 */
export function moveTabTo(
  state: TabsState,
  id: string,
  toIndex: number,
): TabsState {
  const from = state.tabs.findIndex((t) => t.id === id);
  if (from < 0) return state;
  const clamped = Math.max(0, Math.min(state.tabs.length - 1, toIndex));
  if (clamped === from) return state;
  const tab = state.tabs[from];
  if (!tab) return state;
  const tabs = [...state.tabs];
  tabs.splice(from, 1);
  tabs.splice(clamped, 0, tab);
  return { ...state, tabs };
}

/**
 * Moves the selected tab (or `id`) `step` places, stopping at either end.
 */
export function moveTab(
  state: TabsState,
  step: number,
  id?: string,
): TabsState {
  if (!Number.isInteger(step) || step === 0) return state;
  const targetId = id ?? state.selectedId;
  if (!targetId) return state;
  const from = state.tabs.findIndex((t) => t.id === targetId);
  if (from < 0) return state;
  return moveTabTo(state, targetId, from + step);
}

/**
 * Pops the newest closed tab from the reopen stack, opens it after the
 * selected tab with `newId`, and selects it.
 */
export function reopenTab(
  state: TabsState,
  newId: string,
): { state: TabsState; reopened: TabData | null } {
  if (state.reopen.length === 0) return { state, reopened: null };
  const entry = state.reopen[state.reopen.length - 1];
  if (!entry) return { state, reopened: null };
  const withoutEntry: TabsState = {
    ...state,
    reopen: state.reopen.slice(0, -1),
  };
  const next = openTab(withoutEntry, {
    id: newId,
    url: entry.url,
    title: entry.title,
    loaded: false,
    seed: entry.storage,
    lastStorage: entry.storage,
  });
  const reopened = next.tabs.find((t) => t.id === newId) ?? null;
  return { state: next, reopened };
}

/** Updates plain fields of one tab. */
export function updateTab(
  state: TabsState,
  id: string,
  patch: Partial<
    Pick<
      TabData,
      "url" | "title" | "marks" | "loaded" | "seed" | "lastStorage" | "failed"
    >
  >,
): TabsState {
  const index = state.tabs.findIndex((t) => t.id === id);
  if (index < 0) return state;
  const current = state.tabs[index];
  if (!current) return state;
  const tabs = [...state.tabs];
  tabs[index] = { ...current, ...patch };
  return { ...state, tabs };
}

/** Returns the selected tab, or null when no tab is open. */
export function selectedTab(state: TabsState): TabData | null {
  if (state.selectedId === null) return null;
  return state.tabs.find((t) => t.id === state.selectedId) ?? null;
}

/** Returns the tabs in strip order, as the bridge command `tabs` answers them. */
export function tabList(state: TabsState): TabInfo[] {
  return state.tabs.map((t) => ({
    id: t.id,
    title: t.title,
    selected: t.id === state.selectedId,
  }));
}
