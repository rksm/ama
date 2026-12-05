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
  setAddress,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc } from "./html.ts";
import { copyToClipboard, echo, type Run, registerKeys } from "./keyboard.ts";
import { STATUS_LOG } from "./keys.ts";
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

const entryKey = (e: LogEntry): string =>
  `${e.ts ?? ""}\0${e.source}\0${e.text}`;

// ---------------------------------------------------------------------------
// Reusable LogViewer component

export interface LogViewerState {
  follow?: boolean;
  wrap?: boolean;
  level?: LogLevelFilter;
  query?: string;
  regex?: boolean;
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
  copyVisible(): Promise<void>;
  copyLink(): Promise<void>;
  openInEditor(): Promise<void>;
  scrollByPage(direction: 1 | -1): void;
  scrollToTop(): void;
  scrollToBottom(): void;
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
  <div class="log-body">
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
  let paused = false;
  let streamClosed = false;
  let wrap = options.initialState?.wrap ?? false;
  let level: LogLevelFilter = options.initialState?.level ?? "all";
  let query = options.initialState?.query ?? "";
  let regex = options.initialState?.regex ?? false;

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
  let dedupBoundaryLeft = 0;

  let fetchController: AbortController | null = null;
  let earlierController: AbortController | null = null;
  let stream: EventSource | null = null;

  filterInput.value = query;
  bodyEl.classList.toggle("wrap", wrap);

  function notifyState(): void {
    options.onStateChange?.({
      follow,
      wrap,
      level,
      query,
      regex,
    });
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
    row.className = `log-line lvl-${entry.level}`;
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

  function updateCountLabel(shown: number, total: number): void {
    countEl.textContent =
      shown === total
        ? `${total} ${total === 1 ? "line" : "lines"}`
        : `${shown} of ${total} lines`;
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
      emptyEl.textContent = "Loading log…";
      emptyEl.className = "log-empty";
      emptyEl.hidden = false;
      return;
    }
    if (loadError && total === 0) {
      linesEl.replaceChildren();
      emptyEl.textContent = `Could not load log: ${loadError}`;
      emptyEl.className = "log-empty is-error";
      emptyEl.hidden = false;
      return;
    }
    if (shown === 0) {
      linesEl.replaceChildren();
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
    } else if (dedupBoundaryLeft > 0) {
      // Guard against duplicate lines at a reconnect boundary for file-backed
      // logs that omit `seq`.
      dedupBoundaryLeft--;
      const key = entryKey(entry);
      const recent = entries.slice(-16);
      if (recent.some((item) => entryKey(item.entry) === key)) return;
    }

    const numbered: NumberedEntry = { uid: nextUid++, entry };
    entries.push(numbered);

    // Trim oldest entries in O(1) without rebuilding the whole DOM list.
    while (entries.length > MAX_ENTRIES) {
      const dropped = entries.shift();
      if (!dropped) break;
      if (dropped.entry.seq !== undefined) seenSeqs.delete(dropped.entry.seq);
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
    updateCountLabel(linesEl.childElementCount, entries.length);
    if (follow && !paused) scrollToBottom();
  }

  function openFollowStream(): void {
    closeStream();
    if (destroyed || signal.aborted || !follow) return;
    dedupBoundaryLeft = entries.length > 0 ? 16 : 0;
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
      } else {
        // Browser is attempting an automatic reconnect; dedup boundary lines.
        dedupBoundaryLeft = 16;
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
      renderHeader();
      renderLines();
      if (follow) {
        scrollToBottom();
        openFollowStream();
      }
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
    const visible = filterLogEntries(
      entries.map((e) => e.entry),
      { level, query, regex },
    ).entries;
    if (!visible.length) {
      echo("No visible log lines to copy");
      return;
    }
    try {
      await copyToClipboard(formatEntriesForCopy(visible));
      echo(
        `Copied ${visible.length} ${visible.length === 1 ? "line" : "lines"}`,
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
      if (programmaticScroll || !follow) return;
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
    },
    { signal, passive: true },
  );

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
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
    copyVisible,
    copyLink,
    openInEditor,
    scrollByPage(direction) {
      const step = Math.max(120, bodyEl.clientHeight - 40);
      bodyEl.scrollTop += direction * step;
    },
    scrollToTop() {
      bodyEl.scrollTop = 0;
    },
    scrollToBottom() {
      scrollToBottom();
    },
    currentSpec: () => spec,
    state: () => ({
      follow,
      wrap,
      level,
      query,
      regex,
    }),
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

    const savedView =
      start.saved && typeof start.saved === "object"
        ? (start.saved as LogViewerState)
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
      onSourceChange: (nextSpec) => {
        spec = nextSpec;
        latestSpec = nextSpec;
        titleNode.textContent = logTargetLabel(nextSpec);
        setAddress(root, logBufferPath(nextSpec));
      },
    });

    const RUN: Run<typeof STATUS_LOG> = {
      "page-down": () => viewer.scrollByPage(1),
      "page-up": () => viewer.scrollByPage(-1),
      "first-line": () => viewer.scrollToTop(),
      "last-line": () => viewer.scrollToBottom(),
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
      "open-status": () => displayOtherWindow(root, "/status", true),
      "back-to-status": () => go(root, "/status"),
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
      },
      signal,
    );
    // STATUS_LOG uses its built-in bindings until config.ts registers a
    // dedicated status-log section in TABLES; palette keys still follow config.
    bindKeys({}, savedKeys("palette"));
    showCommandKeys();

    const onChanged = (change?: Change) => {
      if (change?.type === "config") {
        bindKeys({}, change.config.keys.palette);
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
