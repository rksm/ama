// Reusable LogViewer component and standalone /status/log/... buffer
// (STATUS.org). Used both inside the docked inline detail pane of /status and
// as a full-window buffer registered in frame.ts & buffers.ts.

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import type {
  LogChunk,
  LogEntry,
  RunnerLogSource,
  ServerLogSource,
} from "../shared/status.ts";
import {
  type LogLinkSpec,
  logBufferPath,
  logLink,
  logSpecOfBufferPath,
  logTargetLabel,
} from "./agent-links.ts";
import { renderAnsi } from "./ansi.ts";
import {
  type BufferHandle,
  displayOtherWindow,
  go,
  openAllNotes,
  openAllPins,
  remember,
  setAddress,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc } from "./html.ts";
import {
  checkedCount,
  copyDomSelection,
  copyToClipboard,
  echo,
  type Run,
  registerKeys,
} from "./keyboard.ts";
import { type PrefixArg, STATUS_LOG, windowLineTarget } from "./keys.ts";
import { savedKeys } from "./start.ts";
import {
  buildLogChunkUrl,
  buildLogEditorRequest,
  buildLogStreamUrl,
  compileLogFilter,
  DEFAULT_LOG_LINES,
  defaultFollowFor,
  filterLogEntries,
  formatEntriesForCopy,
  formatLogTime,
  type LogLevelFilter,
  markdownLinkForLog,
  matchesLogLevel,
  nextLogSource,
  withLogSource,
} from "./status-helpers.ts";

const DEFAULT_LINES = DEFAULT_LOG_LINES;
const MAX_ENTRIES = 5_000;
const BOTTOM_SLACK_PX = 24;

const RUNNER_SOURCES: { id: RunnerLogSource; label: string }[] = [
  { id: "runner", label: "runner.log" },
  { id: "unit", label: "Unit journal" },
  { id: "merged", label: "Merged" },
];

const SERVER_SOURCES: { id: ServerLogSource; label: string }[] = [
  { id: "ring", label: "Server ring" },
  { id: "journal", label: "OS service log" },
];

interface NumberedEntry {
  uid: number;
  entry: LogEntry;
}

// ---------------------------------------------------------------------------
// Reusable LogViewer component

export interface LogLineAnchor {
  seq?: number;
  ts: number | null;
  source: string;
  text: string;
  occ: number;
}

export interface LogViewerState {
  follow?: boolean;
  paused?: boolean;
  wrap?: boolean;
  level?: LogLevelFilter;
  query?: string;
  regex?: boolean;
  scrollTop?: number;
  scrollLeft?: number;
  cursorAnchor?: LogLineAnchor | null;
  markAnchor?: LogLineAnchor | null;
}

export interface LogViewerOptions {
  container: HTMLElement;
  signal: AbortSignal;
  mode: "inline" | "standalone";
  spec: LogLinkSpec;
  title?: string;
  running?: boolean;
  unitErrors?: number;
  initialState?: LogViewerState;
  onStateChange?: (state: LogViewerState) => void;
  onSourceChange?: (spec: LogLinkSpec) => void;
  onPopOut?: (spec: LogLinkSpec) => void;
  onClose?: () => void;
}

export interface LogViewerHandle {
  setTarget(target: {
    spec: LogLinkSpec;
    title?: string;
    running?: boolean;
    unitErrors?: number;
  }): void;
  reload(): void;
  toggleFollow(): void;
  toggleWrap(): void;
  cycleSource(): void;
  cycleLevel(): void;
  loadEarlier(): void;
  focusFilter(): void;
  focus(): void;
  hasFocus(): boolean;
  isFilterFocused(): boolean;
  scrollElement(): HTMLElement;
  copyVisible(): Promise<void>;
  copyLink(): Promise<void>;
  openInEditor(): Promise<void>;
  toggleSelection(): void;
  selectAll(): void;
  clearSelection(): boolean;
  moveLine(direction: 1 | -1, arg?: PrefixArg): void;
  gotoWindowLine(direction: "up" | "down"): void;
  scrollHorizontal(direction: 1 | -1, arg?: PrefixArg): void;
  scrollByPage(direction: 1 | -1, arg?: PrefixArg): void;
  scrollToTop(): void;
  scrollToBottom(): void;
  recenter(): void;
  currentSpec(): LogLinkSpec;
  state(): LogViewerState;
  destroy(): void;
}

const VIEWER_MARKUP = `
<div class="log-viewer">
  <div class="log-head">
    <div class="log-title-wrap">
      <strong class="log-title"></strong>
      <span class="log-link-tag"></span>
    </div>
    <div class="log-sources" role="tablist" aria-label="Log source" hidden></div>
    <div class="log-actions">
      <button type="button" class="log-btn" data-act="follow" aria-pressed="false" title="Toggle live Follow (f)">Follow</button>
      <button type="button" class="log-btn" data-act="wrap" aria-pressed="false" title="Toggle line wrap (t w / W)">Wrap</button>
      <button type="button" class="log-btn" data-act="copy" title="Copy visible lines (w w)">Copy</button>
      <button type="button" class="log-btn" data-act="copy-link" title="Copy Markdown ama:log: link (w I)">Copy link</button>
      <button type="button" class="log-btn" data-act="editor" title="Open log in $EDITOR (C-c ')">$EDITOR</button>
      <button type="button" class="log-btn" data-act="popout" title="Open in other window (o)" hidden>Pop out ↗</button>
      <button type="button" class="log-btn icon-close" data-act="close" title="Close log pane (q)" aria-label="Close log pane" hidden>×</button>
    </div>
  </div>
  <div class="log-tools">
    <div class="log-filter-wrap">
      <input type="search" class="log-filter" placeholder="Filter log lines…" aria-label="Filter log lines" />
      <button type="button" class="log-btn regex-btn" data-act="regex" aria-pressed="false" title="Toggle regular expression matching">.*</button>
    </div>
    <div class="log-levels" role="group" aria-label="Level filter">
      <button type="button" class="log-btn lvl-btn" data-level="all" aria-pressed="true">All</button>
      <button type="button" class="log-btn lvl-btn" data-level="warn" aria-pressed="false">Warn+</button>
      <button type="button" class="log-btn lvl-btn" data-level="error" aria-pressed="false">Error</button>
    </div>
    <span class="log-count"></span>
    <span class="log-filter-err" role="alert" hidden></span>
  </div>
  <div class="log-note" hidden></div>
  <div class="log-body" tabindex="0" role="region" aria-label="Log output">
    <div class="log-earlier-wrap" hidden>
      <button type="button" class="log-btn" data-act="earlier">Load earlier lines</button>
    </div>
    <div class="log-lines"></div>
    <div class="log-empty" hidden></div>
  </div>
</div>`;

/** Creates a reusable live-streaming log viewer inside `options.container`. */
export function createLogViewer(options: LogViewerOptions): LogViewerHandle {
  const { container, signal: parentSignal, mode } = options;
  container.innerHTML = VIEWER_MARKUP;

  // Own AbortController so closing an inline viewer releases all DOM listeners
  // and aborts in-flight requests immediately rather than waiting for /status
  // to unmount.
  const viewerAbort = new AbortController();
  const { signal } = viewerAbort;
  const onParentAbort = () => destroy();
  if (parentSignal.aborted) {
    viewerAbort.abort();
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  const q = <T extends HTMLElement>(sel: string) =>
    container.querySelector(sel) as T;

  const titleEl = q<HTMLElement>(".log-title");
  const linkTagEl = q<HTMLElement>(".log-link-tag");
  const sourcesEl = q<HTMLElement>(".log-sources");
  const followBtn = q<HTMLButtonElement>('[data-act="follow"]');
  const wrapBtn = q<HTMLButtonElement>('[data-act="wrap"]');
  const copyBtn = q<HTMLButtonElement>('[data-act="copy"]');
  const copyLinkBtn = q<HTMLButtonElement>('[data-act="copy-link"]');
  const editorBtn = q<HTMLButtonElement>('[data-act="editor"]');
  const popOutBtn = q<HTMLButtonElement>('[data-act="popout"]');
  const closeBtn = q<HTMLButtonElement>('[data-act="close"]');
  const filterInput = q<HTMLInputElement>(".log-filter");
  const regexBtn = q<HTMLButtonElement>('[data-act="regex"]');
  const levelsEl = q<HTMLElement>(".log-levels");
  const countEl = q<HTMLElement>(".log-count");
  const filterErrEl = q<HTMLElement>(".log-filter-err");
  const noteEl = q<HTMLElement>(".log-note");
  const bodyEl = q<HTMLElement>(".log-body");
  const earlierWrap = q<HTMLElement>(".log-earlier-wrap");
  const earlierBtn = q<HTMLButtonElement>('[data-act="earlier"]');
  const linesEl = q<HTMLElement>(".log-lines");
  const emptyEl = q<HTMLElement>(".log-empty");

  popOutBtn.hidden = mode !== "inline";
  closeBtn.hidden = mode !== "inline";

  let spec: LogLinkSpec = options.spec;
  let title = options.title ?? logTargetLabel(spec);
  let running = options.running;
  let unitErrors = options.unitErrors ?? 0;

  let follow =
    options.initialState?.follow ?? defaultFollowFor(spec, options.running);
  let paused = Boolean(options.initialState?.paused);
  let streamClosed = false;
  let wrap = options.initialState?.wrap ?? false;
  let level: LogLevelFilter = options.initialState?.level ?? "all";
  let query = options.initialState?.query ?? "";
  let regex = options.initialState?.regex ?? false;

  let pendingRestore: {
    scrollTop?: number;
    scrollLeft?: number;
    paused?: boolean;
    cursorAnchor?: LogLineAnchor | null;
    markAnchor?: LogLineAnchor | null;
  } | null =
    options.initialState &&
    (options.initialState.scrollTop !== undefined ||
      options.initialState.scrollLeft !== undefined ||
      options.initialState.paused !== undefined ||
      options.initialState.cursorAnchor != null ||
      options.initialState.markAnchor != null)
      ? {
          scrollTop: options.initialState.scrollTop,
          scrollLeft: options.initialState.scrollLeft,
          paused: options.initialState.paused,
          cursorAnchor: options.initialState.cursorAnchor,
          markAnchor: options.initialState.markAnchor,
        }
      : null;

  let nextUid = 1;
  let entries: NumberedEntry[] = [];
  let seenSeqs = new Set<number>();
  let hasMore = false;
  let nextBefore: string | null = null;
  let tailCursor: string | null = null;
  let note: string | null = null;
  let loading = false;
  let loadingEarlier = false;
  let loadError: string | null = null;
  let destroyed = false;
  let programmaticScroll = false;
  let selectedUid: number | null = null;
  let markUid: number | null = null;
  let recentered: { uid: number; scrollTop: number; step: number } | null =
    null;

  let fetchController: AbortController | null = null;
  let earlierController: AbortController | null = null;
  let stream: EventSource | null = null;
  let scrollNotifyTimer: ReturnType<typeof setTimeout> | null = null;

  filterInput.value = query;
  bodyEl.classList.toggle("wrap", wrap);

  function anchorKey(entry: LogEntry): string {
    return `${entry.ts ?? ""}\0${entry.source}\0${entry.text.slice(0, 200)}`;
  }

  function makeAnchor(
    uid: number | null,
    visible: NumberedEntry[],
  ): LogLineAnchor | null {
    if (uid === null) return null;
    const idx = visible.findIndex((item) => item.uid === uid);
    if (idx === -1) return null;
    const target = (visible[idx] as NumberedEntry).entry;
    if (target.seq !== undefined) {
      return {
        seq: target.seq,
        ts: target.ts,
        source: target.source,
        text: target.text.slice(0, 200),
        occ: 0,
      };
    }
    const key = anchorKey(target);
    let occ = 0;
    for (let i = 0; i < idx; i++) {
      if (anchorKey((visible[i] as NumberedEntry).entry) === key) occ++;
    }
    return {
      ts: target.ts,
      source: target.source,
      text: target.text.slice(0, 200),
      occ,
    };
  }

  function findByAnchor(
    anchor: LogLineAnchor | null | undefined,
    visible: NumberedEntry[],
  ): number | null {
    if (!anchor) return null;
    if (anchor.seq !== undefined) {
      const bySeq = visible.find((item) => item.entry.seq === anchor.seq);
      if (bySeq) return bySeq.uid;
    }
    const key = `${anchor.ts ?? ""}\0${anchor.source}\0${anchor.text}`;
    let seen = 0;
    let fallback: number | null = null;
    for (const item of visible) {
      if (anchorKey(item.entry) !== key) continue;
      if (fallback === null) fallback = item.uid;
      if (seen === anchor.occ) return item.uid;
      seen++;
    }
    return fallback;
  }

  function currentVisibleItems(): NumberedEntry[] {
    const raw = entries.map((e) => e.entry);
    const filtered = filterLogEntries(raw, { level, query, regex });
    const matchedSet = new Set(filtered.entries);
    return entries.filter((item) => matchedSet.has(item.entry));
  }

  function currentState(): LogViewerState {
    if (pendingRestore) {
      return {
        follow,
        paused: pendingRestore.paused ?? paused,
        wrap,
        level,
        query,
        regex,
        scrollTop: pendingRestore.scrollTop,
        scrollLeft: pendingRestore.scrollLeft,
        cursorAnchor: pendingRestore.cursorAnchor ?? null,
        markAnchor: pendingRestore.markAnchor ?? null,
      };
    }
    const visible = currentVisibleItems();
    return {
      follow,
      paused,
      wrap,
      level,
      query,
      regex,
      scrollTop: bodyEl.scrollTop,
      scrollLeft: bodyEl.scrollLeft,
      cursorAnchor: makeAnchor(selectedUid, visible),
      markAnchor: makeAnchor(markUid, visible),
    };
  }

  function notifyState(): void {
    options.onStateChange?.(currentState());
  }

  function scheduleScrollNotify(): void {
    if (!options.onStateChange) return;
    if (scrollNotifyTimer !== null) clearTimeout(scrollNotifyTimer);
    scrollNotifyTimer = setTimeout(() => {
      scrollNotifyTimer = null;
      if (!destroyed) notifyState();
    }, 80);
  }

  function closeStream(): void {
    if (stream) {
      stream.close();
      stream = null;
    }
    streamClosed = false;
  }

  function abortFetches(): void {
    if (fetchController) {
      fetchController.abort();
      fetchController = null;
    }
    if (earlierController) {
      earlierController.abort();
      earlierController = null;
    }
    loadingEarlier = false;
  }

  function isAtBottom(): boolean {
    return (
      bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight <=
      BOTTOM_SLACK_PX
    );
  }

  function scrollToBottom(): void {
    programmaticScroll = true;
    bodyEl.scrollTop = bodyEl.scrollHeight;
    queueMicrotask(() => {
      programmaticScroll = false;
    });
  }

  function renderHeader(): void {
    titleEl.textContent = title || logTargetLabel(spec);
    const url = logLink(spec);
    linkTagEl.textContent = url;
    linkTagEl.title = url;

    // Source switcher
    if (spec.kind === "runner") {
      const current = spec.source ?? "runner";
      sourcesEl.hidden = false;
      sourcesEl.innerHTML = RUNNER_SOURCES.map((s) => {
        const badge =
          s.id === "unit" && unitErrors > 0
            ? ` <span class="unit-err-dot" title="${esc(unitErrors)} unit journal ${unitErrors === 1 ? "error" : "errors"}">${esc(unitErrors)}</span>`
            : "";
        return `<button type="button" role="tab" class="log-tab" data-source="${s.id}" aria-selected="${current === s.id}">${esc(s.label)}${badge}</button>`;
      }).join("");
    } else if (spec.kind === "server") {
      const current = spec.source ?? "ring";
      sourcesEl.hidden = false;
      sourcesEl.innerHTML = SERVER_SOURCES.map(
        (s) =>
          `<button type="button" role="tab" class="log-tab" data-source="${s.id}" aria-selected="${current === s.id}">${esc(s.label)}</button>`,
      ).join("");
    } else {
      sourcesEl.hidden = true;
      sourcesEl.replaceChildren();
    }

    // Follow button
    const activeFollow = follow && !paused && !streamClosed;
    followBtn.setAttribute("aria-pressed", String(activeFollow));
    followBtn.classList.toggle("is-following", activeFollow);
    followBtn.classList.toggle("is-paused", follow && (paused || streamClosed));
    followBtn.textContent =
      follow && streamClosed
        ? "Disconnected ↻"
        : follow && paused
          ? "Paused ↑"
          : follow
            ? "● Follow"
            : "Follow";

    // Wrap & regex & level
    wrapBtn.setAttribute("aria-pressed", String(wrap));
    regexBtn.setAttribute("aria-pressed", String(regex));
    for (const btn of levelsEl.querySelectorAll<HTMLButtonElement>(
      ".lvl-btn",
    )) {
      btn.setAttribute("aria-pressed", String(btn.dataset.level === level));
    }

    // Note banner
    if (note) {
      noteEl.textContent = note;
      noteEl.hidden = false;
    } else {
      noteEl.textContent = "";
      noteEl.hidden = true;
    }
  }

  function buildLineNode(item: NumberedEntry, now: number): HTMLElement {
    const { entry, uid } = item;
    const row = document.createElement("div");
    row.className = `log-line lvl-${entry.level}${uid === selectedUid ? " selected" : ""}`;
    row.dataset.uid = String(uid);
    const ts = document.createElement("span");
    ts.className = "log-ts";
    ts.textContent = formatLogTime(entry.ts, now);
    const src = document.createElement("span");
    src.className = "log-src";
    src.textContent = entry.source;
    const text = document.createElement("span");
    text.className = "log-text";
    renderAnsi(text, entry.text);
    row.append(ts, src, text);
    return row;
  }

  function lineNodes(): HTMLElement[] {
    return [...linesEl.querySelectorAll<HTMLElement>(".log-line[data-uid]")];
  }

  function selectedIndices(nodes: HTMLElement[]): [number, number] | null {
    if (markUid === null || selectedUid === null) return null;
    const markIdx = nodes.findIndex((el) => Number(el.dataset.uid) === markUid);
    const curIdx = nodes.findIndex(
      (el) => Number(el.dataset.uid) === selectedUid,
    );
    if (markIdx === -1 || curIdx === -1) return null;
    return markIdx <= curIdx ? [markIdx, curIdx] : [curIdx, markIdx];
  }

  function updateRegionUI(): void {
    const nodes = lineNodes();
    const range = selectedIndices(nodes);
    if (!range && markUid !== null) {
      markUid = null;
    }
    const selCount = range ? range[1] - range[0] + 1 : 0;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i] as HTMLElement;
      const uid = Number(node.dataset.uid);
      node.classList.toggle("selected", uid === selectedUid);
      node.classList.toggle(
        "in-region",
        range !== null && i >= range[0] && i <= range[1],
      );
    }
    updateCountLabel(nodes.length, entries.length, selCount);
    copyBtn.textContent = selCount > 0 ? `Copy (${selCount})` : "Copy";
    copyBtn.title =
      selCount > 0
        ? `Copy ${selCount} selected ${selCount === 1 ? "line" : "lines"} (w w)`
        : "Copy visible lines (w w)";
  }

  function setSelectedLine(node: HTMLElement | null): void {
    if (!node) {
      selectedUid = null;
      markUid = null;
      updateRegionUI();
      return;
    }
    const uid = Number(node.dataset.uid);
    selectedUid = Number.isNaN(uid) ? null : uid;
    updateRegionUI();
  }

  function firstVisibleLineNode(nodes: HTMLElement[]): HTMLElement | null {
    if (!nodes.length) return null;
    const bodyRect = bodyEl.getBoundingClientRect();
    return (
      nodes.find((el) => el.getBoundingClientRect().bottom > bodyRect.top) ??
      nodes[0] ??
      null
    );
  }

  function toggleSelection(): void {
    if (markUid !== null) {
      markUid = null;
      updateRegionUI();
      notifyState();
      echo("Selection cleared");
      return;
    }
    const nodes = lineNodes();
    if (!nodes.length) {
      echo("No log lines to select");
      return;
    }
    let anchor =
      selectedUid === null
        ? null
        : (nodes.find((el) => Number(el.dataset.uid) === selectedUid) ?? null);
    if (!anchor) {
      anchor = firstVisibleLineNode(nodes);
      if (anchor) {
        const uid = Number(anchor.dataset.uid);
        selectedUid = Number.isNaN(uid) ? null : uid;
      }
    }
    if (selectedUid === null) return;
    markUid = selectedUid;
    updateRegionUI();
    notifyState();
    echo("Mark set");
  }

  function selectAllLines(): void {
    const nodes = lineNodes();
    if (!nodes.length) {
      echo("No log lines to select");
      return;
    }
    const first = Number((nodes[0] as HTMLElement).dataset.uid);
    const last = Number((nodes.at(-1) as HTMLElement).dataset.uid);
    if (Number.isNaN(first) || Number.isNaN(last)) return;
    markUid = first;
    selectedUid = last;
    updateRegionUI();
    notifyState();
    echo(`Selected ${nodes.length} ${nodes.length === 1 ? "line" : "lines"}`);
  }

  function clearSelection(): boolean {
    if (markUid === null) return false;
    markUid = null;
    updateRegionUI();
    notifyState();
    echo("Selection cleared");
    return true;
  }

  function scrollLineIntoView(node: HTMLElement): void {
    const bodyRect = bodyEl.getBoundingClientRect();
    const rowRect = node.getBoundingClientRect();
    if (rowRect.top < bodyRect.top) {
      bodyEl.scrollTop -= bodyRect.top - rowRect.top;
    } else if (rowRect.bottom > bodyRect.bottom) {
      bodyEl.scrollTop += rowRect.bottom - bodyRect.bottom;
    }
  }

  function moveLine(direction: 1 | -1, arg?: PrefixArg): void {
    const n = checkedCount(arg);
    if (n === undefined || n === 0) return;
    const nodes = lineNodes();
    if (!nodes.length) return;
    const delta = direction * n;
    const curIndex =
      selectedUid === null
        ? -1
        : nodes.findIndex((el) => Number(el.dataset.uid) === selectedUid);
    let nextIndex: number;
    if (curIndex === -1) {
      const bodyRect = bodyEl.getBoundingClientRect();
      if (delta > 0) {
        const firstVisible = nodes.findIndex(
          (el) => el.getBoundingClientRect().bottom > bodyRect.top,
        );
        nextIndex = firstVisible === -1 ? 0 : firstVisible;
      } else {
        let lastVisible = -1;
        for (let i = nodes.length - 1; i >= 0; i--) {
          if (
            (nodes[i] as HTMLElement).getBoundingClientRect().top <
            bodyRect.bottom
          ) {
            lastVisible = i;
            break;
          }
        }
        nextIndex = lastVisible === -1 ? nodes.length - 1 : lastVisible;
      }
    } else {
      nextIndex = Math.max(0, Math.min(nodes.length - 1, curIndex + delta));
    }
    const target = nodes[nextIndex];
    if (!target) return;
    setSelectedLine(target);
    scrollLineIntoView(target);
    recentered = null;
    notifyState();
  }

  function gotoWindowLine(direction: "up" | "down"): void {
    const nodes = lineNodes();
    if (!nodes.length) return;
    const bodyRect = bodyEl.getBoundingClientRect();
    let firstStrict = -1;
    let lastStrict = -1;
    let firstLoose = -1;
    let lastLoose = -1;
    for (let i = 0; i < nodes.length; i++) {
      const rect = (nodes[i] as HTMLElement).getBoundingClientRect();
      if (
        rect.top >= bodyRect.top - 0.5 &&
        rect.bottom <= bodyRect.bottom + 0.5
      ) {
        if (firstStrict === -1) firstStrict = i;
        lastStrict = i;
      }
      if (rect.bottom > bodyRect.top && rect.top < bodyRect.bottom) {
        if (firstLoose === -1) firstLoose = i;
        lastLoose = i;
      }
    }
    const start = firstStrict !== -1 ? firstStrict : firstLoose;
    const end = firstStrict !== -1 ? lastStrict : lastLoose;
    if (start === -1 || end === -1) return;
    const curIndex =
      selectedUid === null
        ? null
        : nodes.findIndex((el) => Number(el.dataset.uid) === selectedUid);
    const current = curIndex === -1 ? null : curIndex;
    const target = nodes[windowLineTarget(current, start, end, direction)];
    if (!target) return;
    setSelectedLine(target);
    recentered = null;
    notifyState();
  }

  function scrollHorizontal(direction: 1 | -1, arg?: PrefixArg): void {
    const n = checkedCount(arg);
    if (n === undefined || n === 0) return;
    bodyEl.scrollLeft += direction * n * 80;
    notifyState();
  }

  function recenterLine(): void {
    const nodes = lineNodes();
    if (!nodes.length) return;
    let node =
      selectedUid === null
        ? null
        : (nodes.find((el) => Number(el.dataset.uid) === selectedUid) ?? null);
    if (!node) {
      const bodyRect = bodyEl.getBoundingClientRect();
      node =
        nodes.find((el) => el.getBoundingClientRect().bottom > bodyRect.top) ??
        nodes[0] ??
        null;
      if (node) setSelectedLine(node);
    }
    if (!node || selectedUid === null) return;
    const step =
      recentered &&
      recentered.uid === selectedUid &&
      Math.abs(recentered.scrollTop - bodyEl.scrollTop) < 2
        ? (recentered.step + 1) % 3
        : 0;
    const bodyRect = bodyEl.getBoundingClientRect();
    const rowRect = node.getBoundingClientRect();
    const rowTopInScroll = bodyEl.scrollTop + (rowRect.top - bodyRect.top);
    if (step === 0) {
      bodyEl.scrollTop = Math.max(
        0,
        rowTopInScroll - (bodyEl.clientHeight - rowRect.height) / 2,
      );
    } else if (step === 1) {
      bodyEl.scrollTop = Math.max(0, rowTopInScroll);
    } else {
      bodyEl.scrollTop = Math.max(
        0,
        rowTopInScroll - bodyEl.clientHeight + rowRect.height,
      );
    }
    recentered = { uid: selectedUid, scrollTop: bodyEl.scrollTop, step };
  }

  function focusBody(): void {
    bodyEl.focus({ preventScroll: true });
  }

  function updateCountLabel(
    shown: number,
    total: number,
    selectedCount = 0,
  ): void {
    const base =
      shown === total
        ? `${total} ${total === 1 ? "line" : "lines"}`
        : `${shown} of ${total} lines`;
    countEl.textContent =
      selectedCount > 0 ? `${selectedCount} selected · ${base}` : base;
  }

  function renderLines(): void {
    const now = Date.now();
    const raw = entries.map((e) => e.entry);
    const filtered = filterLogEntries(raw, { level, query, regex });
    if (filtered.error) {
      filterErrEl.textContent = filtered.error;
      filterErrEl.hidden = false;
    } else {
      filterErrEl.textContent = "";
      filterErrEl.hidden = true;
    }

    const total = entries.length;
    const matchedSet = new Set(filtered.entries);
    const matched = entries.filter((item) => matchedSet.has(item.entry));
    const shown = matched.length;
    updateCountLabel(shown, total);

    earlierWrap.hidden = !hasMore || !nextBefore;
    earlierBtn.disabled = loadingEarlier;
    earlierBtn.textContent = loadingEarlier
      ? "Loading earlier…"
      : "Load earlier lines";

    if (loading && total === 0) {
      linesEl.replaceChildren();
      updateRegionUI();
      emptyEl.textContent = "Loading log…";
      emptyEl.className = "log-empty";
      emptyEl.hidden = false;
      return;
    }
    if (loadError && total === 0) {
      linesEl.replaceChildren();
      updateRegionUI();
      emptyEl.textContent = `Could not load log: ${loadError}`;
      emptyEl.className = "log-empty is-error";
      emptyEl.hidden = false;
      return;
    }
    if (shown === 0) {
      linesEl.replaceChildren();
      updateRegionUI();
      emptyEl.textContent =
        total === 0
          ? "No log entries yet."
          : "No log entries match this filter.";
      emptyEl.className = "log-empty";
      emptyEl.hidden = false;
      return;
    }

    emptyEl.hidden = true;
    const frag = document.createDocumentFragment();
    for (const item of matched) frag.append(buildLineNode(item, now));
    linesEl.replaceChildren(frag);
    updateRegionUI();
  }

  function appendStreamEntry(entry: LogEntry, eventId: string): void {
    if (eventId) {
      tailCursor = eventId;
    } else if (entry.seq !== undefined) {
      tailCursor = String(entry.seq);
    }

    if (entry.seq !== undefined) {
      if (seenSeqs.has(entry.seq)) return;
      seenSeqs.add(entry.seq);
    }

    const numbered: NumberedEntry = { uid: nextUid++, entry };
    entries.push(numbered);

    // Trim oldest entries in O(1) without rebuilding the whole DOM list.
    while (entries.length > MAX_ENTRIES) {
      const dropped = entries.shift();
      if (!dropped) break;
      if (dropped.entry.seq !== undefined) seenSeqs.delete(dropped.entry.seq);
      if (selectedUid === dropped.uid) selectedUid = null;
      if (markUid === dropped.uid) markUid = null;
      const firstNode = linesEl.firstElementChild;
      if (firstNode?.getAttribute("data-uid") === String(dropped.uid)) {
        firstNode.remove();
      }
    }

    const compiled = compileLogFilter(query, regex);
    const passes =
      matchesLogLevel(entry.level, level) &&
      (!compiled.ok || !compiled.match || compiled.match(entry));
    if (passes) {
      emptyEl.hidden = true;
      linesEl.append(buildLineNode(numbered, Date.now()));
    }
    updateRegionUI();
    if (follow && !paused) scrollToBottom();
  }

  function openFollowStream(): void {
    closeStream();
    if (destroyed || signal.aborted || !follow) return;
    const url = buildLogStreamUrl(spec, tailCursor);
    const es = new EventSource(url);
    stream = es;
    es.onopen = () => {
      if (stream !== es || destroyed) return;
      if (streamClosed) {
        streamClosed = false;
        renderHeader();
      }
    };
    es.addEventListener("entry", (ev) => {
      if (stream !== es || destroyed) return;
      const msg = ev as MessageEvent<string>;
      try {
        const parsed = JSON.parse(msg.data) as LogEntry;
        appendStreamEntry(parsed, msg.lastEventId);
      } catch {
        // Ignore malformed SSE entry.
      }
    });
    es.addEventListener("note", (ev) => {
      if (stream !== es || destroyed) return;
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as {
          note?: string;
        };
        if (typeof parsed.note === "string") {
          note = parsed.note;
          renderHeader();
        }
      } catch {
        // Ignore malformed SSE note.
      }
    });
    es.onerror = () => {
      if (stream !== es || destroyed) return;
      if (es.readyState === EventSource.CLOSED) {
        stream = null;
        streamClosed = true;
        renderHeader();
      }
    };
  }

  async function loadInitial(): Promise<void> {
    closeStream();
    abortFetches();
    const controller = new AbortController();
    fetchController = controller;
    loading = true;
    loadError = null;
    entries = [];
    seenSeqs = new Set();
    selectedUid = null;
    markUid = null;
    recentered = null;
    hasMore = false;
    nextBefore = null;
    tailCursor = null;
    note = null;
    paused = false;
    renderHeader();
    renderLines();

    try {
      const res = await fetch(
        buildLogChunkUrl(spec, { lines: DEFAULT_LINES }),
        {
          signal: controller.signal,
        },
      );
      const body = (await res.json().catch(() => undefined)) as
        | (LogChunk & { error?: string })
        | undefined;
      if (controller.signal.aborted || destroyed) return;
      if (!res.ok || !body) {
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      const raw = Array.isArray(body.entries) ? body.entries : [];
      entries = raw.map((entry) => ({ uid: nextUid++, entry }));
      seenSeqs = new Set(
        raw.flatMap((e) => (e.seq !== undefined ? [e.seq] : [])),
      );
      hasMore = Boolean(body.hasMore);
      nextBefore = body.nextBefore ?? null;
      tailCursor = body.tailCursor ?? null;
      if (typeof body.unitErrors === "number") unitErrors = body.unitErrors;
      note = body.note ?? null;
      loading = false;
      const restore = pendingRestore;
      pendingRestore = null;
      if (restore) {
        const visible = currentVisibleItems();
        selectedUid = findByAnchor(restore.cursorAnchor, visible);
        markUid = findByAnchor(restore.markAnchor, visible);
        if (restore.paused !== undefined) paused = restore.paused;
      }
      renderHeader();
      renderLines();
      if (
        restore &&
        (restore.scrollTop !== undefined || restore.scrollLeft !== undefined)
      ) {
        programmaticScroll = true;
        if (restore.scrollTop !== undefined)
          bodyEl.scrollTop = restore.scrollTop;
        if (restore.scrollLeft !== undefined)
          bodyEl.scrollLeft = restore.scrollLeft;
        queueMicrotask(() => {
          programmaticScroll = false;
        });
        if (follow) {
          if (!paused && !isAtBottom()) {
            paused = true;
            renderHeader();
          }
          openFollowStream();
        }
      } else if (follow) {
        if (!paused) scrollToBottom();
        openFollowStream();
      }
      notifyState();
    } catch (err) {
      if (controller.signal.aborted || destroyed) return;
      loading = false;
      loadError = errorMessage(err);
      renderHeader();
      renderLines();
    }
  }

  async function loadEarlier(): Promise<void> {
    if (loadingEarlier || !hasMore || !nextBefore || destroyed) return;
    earlierController?.abort();
    const controller = new AbortController();
    earlierController = controller;
    loadingEarlier = true;
    renderLines();
    const prevHeight = bodyEl.scrollHeight;
    const prevTop = bodyEl.scrollTop;
    try {
      const res = await fetch(
        buildLogChunkUrl(spec, { lines: DEFAULT_LINES, before: nextBefore }),
        { signal: controller.signal },
      );
      const body = (await res.json().catch(() => undefined)) as
        | (LogChunk & { error?: string })
        | undefined;
      if (controller.signal.aborted || destroyed) return;
      if (!res.ok || !body) {
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      const older = (Array.isArray(body.entries) ? body.entries : []).filter(
        (e) => e.seq === undefined || !seenSeqs.has(e.seq),
      );
      for (const item of older) {
        if (item.seq !== undefined) seenSeqs.add(item.seq);
      }
      entries = [
        ...older.map((entry) => ({ uid: nextUid++, entry })),
        ...entries,
      ];
      hasMore = Boolean(body.hasMore);
      nextBefore = body.nextBefore ?? null;
      if (typeof body.unitErrors === "number") unitErrors = body.unitErrors;
      loadingEarlier = false;
      earlierController = null;
      renderHeader();
      renderLines();
      // Preserve viewport position relative to previous first visible line.
      const addedHeight = bodyEl.scrollHeight - prevHeight;
      programmaticScroll = true;
      bodyEl.scrollTop = prevTop + Math.max(0, addedHeight);
      queueMicrotask(() => {
        programmaticScroll = false;
      });
    } catch (err) {
      if (controller.signal.aborted || destroyed) return;
      loadingEarlier = false;
      earlierController = null;
      renderLines();
      echo(`Could not load earlier lines: ${errorMessage(err)}`);
    }
  }

  function setSource(nextSource: string): void {
    const nextSpec = withLogSource(spec, nextSource);
    if (logLink(nextSpec) === logLink(spec)) return;
    spec = nextSpec;
    pendingRestore = null;
    selectedUid = null;
    markUid = null;
    options.onSourceChange?.(spec);
    notifyState();
    void loadInitial();
  }

  function toggleFollow(): void {
    if (follow && (paused || streamClosed)) {
      paused = false;
      streamClosed = false;
      scrollToBottom();
      if (!stream || stream.readyState === EventSource.CLOSED) {
        openFollowStream();
      }
      renderHeader();
      notifyState();
      echo("Follow resumed");
      return;
    }
    follow = !follow;
    paused = false;
    streamClosed = false;
    if (follow) {
      scrollToBottom();
      openFollowStream();
      echo("Follow on");
    } else {
      closeStream();
      echo("Follow off");
    }
    renderHeader();
    notifyState();
  }

  function toggleWrap(): void {
    wrap = !wrap;
    bodyEl.classList.toggle("wrap", wrap);
    renderHeader();
    notifyState();
    echo(wrap ? "Line wrap on" : "Line wrap off");
  }

  function cycleSource(): void {
    const next = nextLogSource(spec);
    if (!next) {
      echo("This log has only one source");
      return;
    }
    spec = next;
    pendingRestore = null;
    selectedUid = null;
    markUid = null;
    options.onSourceChange?.(spec);
    notifyState();
    void loadInitial();
  }

  function cycleLevel(): void {
    const order: LogLevelFilter[] = ["all", "warn", "error"];
    level = order[(order.indexOf(level) + 1) % order.length] ?? "all";
    renderHeader();
    renderLines();
    notifyState();
    echo(
      level === "all"
        ? "Level: All"
        : level === "warn"
          ? "Level: Warn+"
          : "Level: Error",
    );
  }

  async function copyVisible(): Promise<void> {
    const raw = entries.map((e) => e.entry);
    const filtered = filterLogEntries(raw, { level, query, regex });
    const matchedSet = new Set(filtered.entries);
    const matched = entries.filter((item) => matchedSet.has(item.entry));
    let toCopy = matched.map((item) => item.entry);
    let selectedCopy = false;
    if (markUid !== null && selectedUid !== null) {
      const markIdx = matched.findIndex((item) => item.uid === markUid);
      const curIdx = matched.findIndex((item) => item.uid === selectedUid);
      if (markIdx !== -1 && curIdx !== -1) {
        const start = Math.min(markIdx, curIdx);
        const end = Math.max(markIdx, curIdx);
        toCopy = matched.slice(start, end + 1).map((item) => item.entry);
        selectedCopy = true;
      }
    }
    if (!toCopy.length) {
      echo("No visible log lines to copy");
      return;
    }
    try {
      await copyToClipboard(formatEntriesForCopy(toCopy));
      const noun = toCopy.length === 1 ? "line" : "lines";
      echo(
        selectedCopy
          ? `Copied ${toCopy.length} selected ${noun}`
          : `Copied ${toCopy.length} ${noun}`,
      );
    } catch (err) {
      echo(`Copy failed: ${errorMessage(err)}`);
    }
  }

  async function copyLink(): Promise<void> {
    const md = markdownLinkForLog(spec, title);
    try {
      await copyToClipboard(md);
      echo(`Copied ${md}`);
    } catch (err) {
      echo(`Copy failed: ${errorMessage(err)}`);
    }
  }

  async function openInEditor(): Promise<void> {
    const req = buildLogEditorRequest(spec);
    try {
      const res = await fetch(req.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(req.body),
        signal,
      });
      const reply = (await res.json().catch(() => undefined)) as
        | { error?: string }
        | undefined;
      if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
      echo("Opened log in $EDITOR");
    } catch (err) {
      if (signal.aborted) return;
      echo(`Could not open log in $EDITOR: ${errorMessage(err)}`);
    }
  }

  // Event wiring (all bound to viewerAbort.signal so destroy() releases them)
  sourcesEl.addEventListener(
    "click",
    (e) => {
      const btn = (e.target as Element).closest<HTMLButtonElement>(
        "button[data-source]",
      );
      if (btn?.dataset.source) setSource(btn.dataset.source);
    },
    { signal },
  );

  followBtn.addEventListener("click", toggleFollow, { signal });
  wrapBtn.addEventListener("click", toggleWrap, { signal });
  copyBtn.addEventListener("click", () => void copyVisible(), { signal });
  copyLinkBtn.addEventListener("click", () => void copyLink(), { signal });
  editorBtn.addEventListener("click", () => void openInEditor(), { signal });
  popOutBtn.addEventListener("click", () => options.onPopOut?.(spec), {
    signal,
  });
  closeBtn.addEventListener("click", () => options.onClose?.(), { signal });
  earlierBtn.addEventListener("click", () => void loadEarlier(), { signal });

  filterInput.addEventListener(
    "input",
    () => {
      query = filterInput.value;
      renderLines();
      notifyState();
    },
    { signal },
  );

  filterInput.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        filterInput.blur();
        focusBody();
      }
    },
    { signal },
  );

  linesEl.addEventListener(
    "click",
    (e) => {
      // Preserve click-drag text selection inside log lines.
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      const row = (e.target as Element).closest<HTMLElement>(
        ".log-line[data-uid]",
      );
      if (!row) return;
      const uid = Number(row.dataset.uid);
      if (Number.isNaN(uid)) return;
      if (e.shiftKey) {
        if (markUid === null) markUid = selectedUid ?? uid;
        selectedUid = uid;
        updateRegionUI();
      } else {
        markUid = null;
        selectedUid = uid;
        updateRegionUI();
      }
      recentered = null;
      notifyState();
      focusBody();
    },
    { signal },
  );

  regexBtn.addEventListener(
    "click",
    () => {
      regex = !regex;
      renderHeader();
      renderLines();
      notifyState();
    },
    { signal },
  );

  levelsEl.addEventListener(
    "click",
    (e) => {
      const btn = (e.target as Element).closest<HTMLButtonElement>(
        "button[data-level]",
      );
      const next = btn?.dataset.level as LogLevelFilter | undefined;
      if (!next || next === level) return;
      level = next;
      renderHeader();
      renderLines();
      notifyState();
    },
    { signal },
  );

  bodyEl.addEventListener(
    "scroll",
    () => {
      if (programmaticScroll) return;
      scheduleScrollNotify();
      if (!follow) return;
      const atBottom = isAtBottom();
      if (!paused && !atBottom) {
        paused = true;
        renderHeader();
        notifyState();
      } else if (paused && atBottom) {
        paused = false;
        if (!stream || stream.readyState === EventSource.CLOSED) {
          streamClosed = false;
          openFollowStream();
        }
        renderHeader();
        notifyState();
      }
    },
    { signal, passive: true },
  );

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    if (scrollNotifyTimer !== null) {
      clearTimeout(scrollNotifyTimer);
      scrollNotifyTimer = null;
    }
    parentSignal.removeEventListener("abort", onParentAbort);
    closeStream();
    abortFetches();
    viewerAbort.abort();
    entries = [];
    seenSeqs.clear();
  }

  renderHeader();
  if (!destroyed) void loadInitial();

  return {
    setTarget(next) {
      const changed = logLink(next.spec) !== logLink(spec);
      spec = next.spec;
      title = next.title ?? logTargetLabel(spec);
      running = next.running;
      unitErrors = next.unitErrors ?? 0;
      if (changed) {
        pendingRestore = null;
        selectedUid = null;
        markUid = null;
        follow = defaultFollowFor(spec, running);
        paused = false;
        streamClosed = false;
        notifyState();
        void loadInitial();
      } else {
        renderHeader();
      }
    },
    reload: () => void loadInitial(),
    toggleFollow,
    toggleWrap,
    cycleSource,
    cycleLevel,
    loadEarlier: () => void loadEarlier(),
    focusFilter: () => {
      filterInput.focus();
      filterInput.select();
    },
    focus: focusBody,
    hasFocus: () =>
      document.activeElement instanceof Node &&
      container.contains(document.activeElement),
    isFilterFocused: () => document.activeElement === filterInput,
    scrollElement: () => bodyEl,
    copyVisible,
    copyLink,
    openInEditor,
    toggleSelection,
    selectAll: selectAllLines,
    clearSelection,
    moveLine,
    gotoWindowLine,
    scrollHorizontal,
    scrollByPage(direction, arg) {
      const n = checkedCount(arg);
      if (n === undefined || n === 0) return;
      const step = Math.max(120, Math.round(bodyEl.clientHeight * 0.875));
      bodyEl.scrollTop += direction * n * step;
      recentered = null;
      if (follow) {
        const atBottom = isAtBottom();
        if (!paused && !atBottom) {
          paused = true;
          renderHeader();
        } else if (paused && atBottom) {
          paused = false;
          if (!stream || stream.readyState === EventSource.CLOSED) {
            streamClosed = false;
            openFollowStream();
          }
          renderHeader();
        }
      }
      notifyState();
    },
    scrollToTop() {
      bodyEl.scrollTop = 0;
      const first = linesEl.querySelector<HTMLElement>(".log-line[data-uid]");
      if (first) setSelectedLine(first);
      recentered = null;
      if (follow && !paused && !isAtBottom()) {
        paused = true;
        renderHeader();
      }
      notifyState();
    },
    scrollToBottom() {
      if (follow && (paused || streamClosed)) {
        paused = false;
        streamClosed = false;
        if (!stream || stream.readyState === EventSource.CLOSED) {
          openFollowStream();
        }
        renderHeader();
      }
      scrollToBottom();
      const nodes = lineNodes();
      const last = nodes.at(-1);
      if (last) setSelectedLine(last);
      recentered = null;
      notifyState();
    },
    recenter: () => {
      recenterLine();
      notifyState();
    },
    currentSpec: () => spec,
    state: currentState,
    destroy,
  };
}

// ---------------------------------------------------------------------------
// Standalone /status/log/... buffer (frame.ts)

const STANDALONE_MARKUP = `
<header class="top">
  <nav class="mode-line" aria-label="Log viewer">
    <span class="zone">
      <a href="/status" class="segment back" title="Status (q)">◀ <span class="roomy">Status</span></a>
      <h1 class="segment title" id="log-page-title">Log</h1>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" data-command="reload" title="Reload log tail (g)">Refresh <kbd data-key="reload"></kbd></button>
    </span>
  </nav>
</header>
<main class="standalone-log-main" id="log-viewer-mount"></main>`;

export function openStatusLog(
  address: URL,
  _bufferSignal: AbortSignal,
  _saved: unknown,
): BufferHandle {
  let latestSpec = logSpecOfBufferPath(address.pathname + address.search);
  const views = new Set<(change?: Change) => void>();

  function view(
    root: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): ViewHandle {
    root.classList.add("status-page", "status-log-page");
    root.innerHTML = STANDALONE_MARKUP;
    bindReferences(root);

    const find = <T extends HTMLElement>(id: string) =>
      root.querySelector(`#${CSS.escape(id)}`) as T;

    let spec =
      logSpecOfBufferPath(start.address.pathname + start.address.search) ??
      latestSpec;
    if (spec) latestSpec = spec;

    const rawSaved = start.saved ?? start.memory;
    const savedView =
      rawSaved && typeof rawSaved === "object"
        ? (rawSaved as LogViewerState)
        : {};

    const titleNode = find<HTMLElement>("log-page-title");
    const mount = find<HTMLElement>("log-viewer-mount");

    if (!spec) {
      titleNode.textContent = "Unknown log target";
      mount.innerHTML = `<p class="log-empty is-error">Invalid log path: ${esc(start.address.pathname)}</p>`;
      return {
        snapshot: () => ({}),
        restored: Promise.resolve(),
      };
    }

    titleNode.textContent = logTargetLabel(spec);

    const viewer = createLogViewer({
      container: mount,
      signal,
      mode: "standalone",
      spec,
      title: logTargetLabel(spec),
      initialState: savedView,
      onStateChange: (next) => {
        remember(root, next);
      },
      onSourceChange: (nextSpec) => {
        spec = nextSpec;
        latestSpec = nextSpec;
        titleNode.textContent = logTargetLabel(nextSpec);
        setAddress(root, logBufferPath(nextSpec));
      },
    });

    const RUN: Run<typeof STATUS_LOG> = {
      "next-row": (arg) => viewer.moveLine(1, arg),
      "previous-row": (arg) => viewer.moveLine(-1, arg),
      "scroll-left": (arg) => viewer.scrollHorizontal(-1, arg),
      "scroll-right": (arg) => viewer.scrollHorizontal(1, arg),
      "page-down": (arg) => viewer.scrollByPage(1, arg),
      "page-up": (arg) => viewer.scrollByPage(-1, arg),
      "first-line": () => viewer.scrollToTop(),
      "last-line": () => viewer.scrollToBottom(),
      recenter: () => viewer.recenter(),
      "load-earlier": () => viewer.loadEarlier(),
      reload: () => viewer.reload(),
      search: () => viewer.focusFilter(),
      "toggle-follow": () => viewer.toggleFollow(),
      "toggle-wrap": () => viewer.toggleWrap(),
      "cycle-source": () => viewer.cycleSource(),
      "cycle-level": () => viewer.cycleLevel(),
      "open-in-editor": () => void viewer.openInEditor(),
      "copy-log-link": () => void viewer.copyLink(),
      "copy-log-text": () => void viewer.copyVisible(),
      "toggle-line-selection": () => viewer.toggleSelection(),
      "select-all-log-lines": () => viewer.selectAll(),
      "open-status": () => {
        remember(root, viewer.state());
        displayOtherWindow(root, "/status", true);
      },
      "back-to-status": () => {
        remember(root, viewer.state());
        go(root, "/status");
      },
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    const { bindKeys, showCommandKeys } = registerKeys(
      root,
      {
        table: STATUS_LOG,
        place: start.place,
        run: RUN,
        items: ".log-line",
        point: {
          commands: {
            "select-all": () => viewer.selectAll(),
            "set-mark-command": () => viewer.toggleSelection(),
            "kill-ring-save": () => {
              if (copyDomSelection()) return;
              void viewer.copyVisible();
            },
            "goto-window-top-center-up": () => viewer.gotoWindowLine("up"),
            "goto-window-top-center-down": () => viewer.gotoWindowLine("down"),
          },
          drop: () => viewer.clearSelection(),
          fromPanel: () => {},
        },
        stepPart: (direction) => {
          if (viewer.isFilterFocused() && direction === "down") {
            viewer.focus();
            return true;
          }
          return false;
        },
        scrollTarget: () => viewer.scrollElement(),
        closePanel: () => {
          if (viewer.isFilterFocused()) {
            viewer.focus();
            return true;
          }
          return false;
        },
      },
      signal,
    );
    bindKeys(savedKeys("status-log"), savedKeys("palette"));
    showCommandKeys();
    viewer.focus();
    root.addEventListener(
      "click",
      (e) => {
        if ((e.target as Element).closest("a[href]")) {
          remember(root, viewer.state());
        }
      },
      { capture: true, signal },
    );

    const onChanged = (change?: Change) => {
      if (change?.type === "config") {
        bindKeys(change.config.keys["status-log"], change.config.keys.palette);
      }
    };
    views.add(onChanged);
    signal.addEventListener("abort", () => views.delete(onChanged), {
      once: true,
    });

    return {
      snapshot: () => viewer.state(),
      restored: Promise.resolve(),
    };
  }

  return {
    title: () => (latestSpec ? `Log · ${logTargetLabel(latestSpec)}` : "Log"),
    view,
    live: () => ({ spec: latestSpec }),
    snapshot: () => ({}),
    changed: (change) => {
      for (const fn of views) fn(change);
    },
  };
}
