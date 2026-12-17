// Day-grouped chronological Progress timeline side drawer on the conversation
// page. Each conversation window keeps its own open state, filter, and focus;
// the underlying fetch is shared by the conversation buffer.

import { errorMessage } from "../shared/errors.ts";
import type { ProgressEntry } from "../view/meta.ts";
import { when } from "../view/view.ts";
import { workerSource } from "./agent-links.ts";
import { clock } from "./blocks.ts";
import { conversationSide } from "./conversation-side.ts";
import { esc } from "./html.ts";
import { sequencePending } from "./keyboard.ts";
import { keyName } from "./keys.ts";

export type ProgressFilter = "all" | "key";

export interface ProgressPlace {
  source: string;
  filter: ProgressFilter;
  y: number;
  prompt: boolean;
}

export interface DayGroup {
  key: string;
  label: string;
  entries: ProgressEntry[];
}

function localDayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function dayLabel(ms: number, now = Date.now()): string {
  const datePart = new Date(ms).toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  const key = localDayKey(ms);
  if (key === localDayKey(now)) return `Today · ${datePart}`;
  if (key === localDayKey(now - 86_400_000)) return `Yesterday · ${datePart}`;
  return datePart;
}

export function groupByDay(
  entries: readonly ProgressEntry[],
  now = Date.now(),
): DayGroup[] {
  const map = new Map<string, DayGroup>();
  for (const entry of entries) {
    const key = localDayKey(entry.at);
    const existing = map.get(key);
    if (existing) existing.entries.push(entry);
    else
      map.set(key, { key, label: dayLabel(entry.at, now), entries: [entry] });
  }
  return [...map.values()];
}

function rowHtml(entry: ProgressEntry): string {
  const { at, text, block, kind, worker } = entry;
  const time = `<time title="${esc(when(at))}">${clock(at)}</time>`;
  const badge = kind
    ? `<span class="progress-kind k-${esc(kind)}">${esc(kind)}</span>`
    : "";
  const body = `<span class="progress-text">${esc(text)}</span>`;
  if (!worker) {
    return `<button type="button" class="progress-row" data-block="${esc(block)}">${time}${badge}${body}</button>`;
  }
  const { name, href } = workerSource({ worker, block });
  const link = `<a class="progress-source" href="${esc(href)}" data-agent="${esc(name)}" title="${esc(worker)} · ${esc(text)}" aria-label="Open report from ${esc(worker)}">↗</a>`;
  return `<div class="progress-row">${time}${badge}${body}${link}</div>`;
}

const sourceOf = (node: HTMLElement): string =>
  node.dataset.block ?? node.dataset.agent ?? "";

export interface ProgressDrawerOptions {
  page: HTMLElement;
  main: HTMLElement;
  signal: AbortSignal;
  load: () => Promise<ProgressEntry[]>;
  backfill: () => Promise<ProgressEntry[]>;
  canBackfill: () => boolean;
  follow: (
    place: ProgressPlace,
    block: string | undefined,
    keepFocus: boolean,
  ) => void;
  beforeOpen?: () => void;
  onStateChange?: () => void;
  echo: (text: string) => void;
}

export interface ProgressDrawer {
  isOpen(): boolean;
  open(): void;
  close(): void;
  toggle(): void;
  reload(): void;
  restore(saved: ProgressPlace, prompt: HTMLElement | null): void;
  hasKeys(): boolean;
  enter(): boolean;
  focusConversation(): void;
}

export function createProgressDrawer(
  opts: ProgressDrawerOptions,
): ProgressDrawer {
  const state = { keys: false };
  let closing: AbortController | null = null;
  let panelRoot: HTMLElement | null = null;
  let setKeysFn: ((here: boolean) => void) | null = null;
  let onePartFn: (() => boolean) | null = null;
  let resizeFn: ((delta: number) => void) | null = null;
  let lastSource = "";
  let from: HTMLElement | null = null;
  let returning: ProgressPlace | undefined;
  let filter: ProgressFilter = "all";
  let items: ProgressEntry[] = [];
  let loaded = false;
  let loading = false;
  let backfilling = false;
  let errorText: string | null = null;
  let loadSeq = 0;

  function filteredItems(): ProgressEntry[] {
    if (filter === "all") return items;
    return items.filter(
      (item) => item.kind === "decision" || item.kind === "shipped",
    );
  }

  function listEl(): HTMLElement | null {
    return panelRoot?.querySelector<HTMLElement>("#milestones") ?? null;
  }

  function targets(): HTMLElement[] {
    const list = listEl();
    if (!list) return [];
    return [
      ...list.querySelectorAll<HTMLElement>("[data-block], a[data-agent]"),
    ];
  }

  function currentPlace(target: HTMLElement): ProgressPlace {
    const list = listEl();
    const y = list
      ? target.getBoundingClientRect().top - list.getBoundingClientRect().top
      : 0;
    return {
      source: sourceOf(target),
      filter,
      y,
      prompt: !!from?.closest("#dock"),
    };
  }

  function renderPanel(focusFirst = false): void {
    if (!panelRoot) return;
    const list = listEl();
    if (!list) return;
    const active =
      document.activeElement instanceof HTMLElement &&
      panelRoot.contains(document.activeElement)
        ? document.activeElement
        : null;
    const at =
      returning ??
      (active && sourceOf(active) ? currentPlace(active) : undefined);

    const shown = filteredItems();
    const days = groupByDay(shown);
    const totalDays = groupByDay(items).length;
    const span = panelRoot.querySelector<HTMLElement>(".progress-span");
    if (span) {
      if (loading && !loaded) span.textContent = "loading…";
      else if (items.length === 0) span.textContent = "empty";
      else
        span.textContent = `${items.length} ${items.length === 1 ? "entry" : "entries"} · ${totalDays} ${totalDays === 1 ? "day" : "days"}`;
    }

    for (const btn of panelRoot.querySelectorAll<HTMLButtonElement>(
      ".progress-filter",
    )) {
      btn.setAttribute("aria-pressed", String(btn.dataset.filter === filter));
    }

    const backfillBtn =
      panelRoot.querySelector<HTMLButtonElement>(".progress-backfill");
    if (backfillBtn) {
      backfillBtn.hidden = !opts.canBackfill();
      backfillBtn.disabled = backfilling;
      backfillBtn.textContent = backfilling
        ? "Scanning transcript…"
        : "Build earlier history from transcript…";
    }

    if (errorText) {
      list.innerHTML = `<div class="progress-error">${esc(errorText)}</div>`;
      return;
    }
    if (loading && !loaded) {
      list.innerHTML = `<div class="progress-empty">Loading progress timeline…</div>`;
      return;
    }
    if (shown.length === 0) {
      list.innerHTML = `<div class="progress-empty">${
        items.length === 0
          ? "No milestones recorded yet. Use the button below to build history from this conversation's transcript."
          : "No decisions or shipped milestones match this filter."
      }</div>`;
      if (
        focusFirst &&
        panelRoot &&
        !panelRoot.contains(document.activeElement)
      ) {
        panelRoot.focus({ preventScroll: true });
      }
      return;
    }
    returning = undefined;
    list.innerHTML = days
      .map(
        (day) =>
          `<section class="progress-day"><div class="progress-day-head">${esc(day.label)}</div>${day.entries.map(rowHtml).join("")}</section>`,
      )
      .join("");

    const rows = targets();
    if (at) {
      const saved = rows.find((r) => sourceOf(r) === at.source);
      if (saved) {
        saved.focus({ preventScroll: true });
        list.scrollTop +=
          saved.getBoundingClientRect().top -
          list.getBoundingClientRect().top -
          at.y;
        return;
      }
      rows[0]?.focus({ preventScroll: true });
    } else if (focusFirst || (state.keys && !active)) {
      rows[0]?.focus({ preventScroll: true });
    }
  }

  async function fetchProgress(focusFirst = false): Promise<void> {
    const seq = ++loadSeq;
    loading = true;
    errorText = null;
    renderPanel(false);
    try {
      const entries = await opts.load();
      if (opts.signal.aborted || seq !== loadSeq || !panelRoot) return;
      items = entries;
      loaded = true;
      loading = false;
      renderPanel(focusFirst);
    } catch (err) {
      if (opts.signal.aborted || seq !== loadSeq || !panelRoot) return;
      loading = false;
      errorText = `Could not load progress: ${errorMessage(err)}`;
      renderPanel(false);
    }
  }

  async function runBackfill(): Promise<void> {
    if (backfilling || !opts.canBackfill()) return;
    backfilling = true;
    errorText = null;
    renderPanel(false);
    opts.echo("Building progress history from transcript…");
    try {
      const merged = await opts.backfill();
      if (opts.signal.aborted || !panelRoot) return;
      items = merged;
      loaded = true;
      backfilling = false;
      renderPanel(true);
      opts.echo(
        `Timeline updated (${merged.length} ${merged.length === 1 ? "entry" : "entries"})`,
      );
    } catch (err) {
      if (opts.signal.aborted || !panelRoot) return;
      backfilling = false;
      errorText = `Could not build history: ${errorMessage(err)}`;
      renderPanel(false);
    }
  }

  function close(): void {
    if (!closing) return;
    const restoreFocus = from;
    from = null;
    state.keys = false;
    closing.abort();
    closing = null;
    panelRoot = null;
    setKeysFn = null;
    onePartFn = null;
    resizeFn = null;
    if (restoreFocus?.isConnected) {
      restoreFocus.focus({ preventScroll: true });
    }
    opts.onStateChange?.();
  }

  function focusRow(): void {
    const rows = targets();
    const target =
      (lastSource ? rows.find((r) => sourceOf(r) === lastSource) : undefined) ??
      rows[0];
    if (target) target.focus({ preventScroll: true });
    else panelRoot?.focus({ preventScroll: true });
  }

  function mount(focusFirst: boolean): void {
    if (closing) {
      setKeysFn?.(true);
      renderPanel(focusFirst);
      return;
    }
    opts.beforeOpen?.();
    closing = new AbortController();
    opts.signal.addEventListener("abort", () => closing?.abort(), {
      once: true,
    });
    const partSignal = closing.signal;
    const { root, setKeys, onePart, resize } = conversationSide(
      opts.page,
      opts.main,
      "progress",
      partSignal,
      state,
    );
    panelRoot = root;
    setKeysFn = setKeys;
    onePartFn = onePart;
    resizeFn = resize;
    root.id = "progress-history";
    root.tabIndex = -1;
    root.innerHTML = `
      <header class="progress-head">
        <div class="progress-bar">
          <span class="progress-title">Progress</span>
          <span class="progress-span"></span>
          <button type="button" class="progress-close" aria-label="Close Progress" title="Close (q)">×</button>
        </div>
        <div class="progress-filters" role="group" aria-label="Filter milestones">
          <button type="button" class="progress-filter" data-filter="all" aria-pressed="true">All</button>
          <button type="button" class="progress-filter" data-filter="key" aria-pressed="false">Decisions &amp; Shipped</button>
        </div>
      </header>
      <div class="progress-body" id="milestones"></div>
      <footer class="progress-foot">
        <button type="button" class="progress-backfill">Build earlier history from transcript…</button>
        <div class="progress-hint">n/p move · RET jump · M-RET preview · f filter · b backfill · q close</div>
      </footer>
    `;
    setKeys(true);
    opts.onStateChange?.();

    const activate = (target: HTMLElement, keepFocus: boolean) => {
      lastSource = sourceOf(target);
      const keep = keepFocus && !(onePartFn?.() ?? false);
      opts.follow(currentPlace(target), target.dataset.block, keep);
    };

    root.addEventListener(
      "focusin",
      (event) => {
        const el = (event.target as Element).closest<HTMLElement>(
          "[data-block], a[data-agent]",
        );
        if (el) lastSource = sourceOf(el);
      },
      { signal: partSignal },
    );

    root.addEventListener(
      "click",
      (event) => {
        const target = (event.target as Element).closest<HTMLElement>(
          "button, a",
        );
        if (!target) return;
        if (target.classList.contains("progress-close")) {
          close();
          return;
        }
        if (target.classList.contains("progress-filter")) {
          const next = target.dataset.filter as ProgressFilter | undefined;
          if (next && next !== filter) {
            filter = next;
            renderPanel(true);
          }
          return;
        }
        if (target.classList.contains("progress-backfill")) {
          void runBackfill();
          return;
        }
        if (event.metaKey || event.ctrlKey || event.shiftKey) return;
        if (target.dataset.block || target.dataset.agent) {
          activate(target, event.altKey);
        }
      },
      { signal: partSignal },
    );

    root.addEventListener(
      "keydown",
      (event) => {
        if (!closing || sequencePending()) return;
        const key = keyName(event);
        const current = event.target as HTMLElement;
        const rows = targets();
        const at = rows.indexOf(current);
        let next = at;
        if (key === "q" || key === "C-g" || key === "ESC") {
          event.preventDefault();
          event.stopPropagation();
          close();
          return;
        }
        if (key === "s-b") {
          event.preventDefault();
          event.stopPropagation();
          setKeys(false);
          return;
        }
        if (key === "[" || key === "]") {
          event.preventDefault();
          event.stopPropagation();
          resizeFn?.(key === "[" ? 0.05 : -0.05);
          return;
        }
        if (key === "RET" || key === "M-RET" || key === "SPC") {
          const row = current.closest<HTMLElement>(
            "[data-block], a[data-agent]",
          );
          if (row) {
            event.preventDefault();
            event.stopPropagation();
            if (row.dataset.block) {
              activate(row, key !== "RET");
            } else if (row instanceof HTMLAnchorElement) {
              row.click();
            }
            return;
          }
        }
        if (key === "f") {
          event.preventDefault();
          event.stopPropagation();
          filter = filter === "all" ? "key" : "all";
          renderPanel(true);
          return;
        }
        if (key === "b") {
          event.preventDefault();
          event.stopPropagation();
          void runBackfill();
          return;
        }
        if (key === "n" || key === "↓" || key === "C-n")
          next = at < 0 ? 0 : at + 1;
        else if (key === "p" || key === "↑" || key === "C-p")
          next = at < 0 ? 0 : at - 1;
        else if (key === "M-<" || key === "Home") next = 0;
        else if (key === "M->" || key === "End") next = rows.length - 1;
        else {
          // Keep unmodified single keys from acting on the unfocused conversation.
          if (
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            event.key.length === 1
          ) {
            event.stopPropagation();
          }
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        rows[Math.max(0, Math.min(next, rows.length - 1))]?.focus();
      },
      { signal: partSignal },
    );

    void fetchProgress(focusFirst);
  }

  return {
    isOpen: () => closing !== null,
    open() {
      if (!closing) {
        from =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
      }
      mount(true);
    },
    close,
    toggle() {
      if (closing) close();
      else this.open();
    },
    reload() {
      if (closing) void fetchProgress(false);
    },
    restore(saved: ProgressPlace, prompt: HTMLElement | null) {
      if (!Number.isFinite(saved.y)) return;
      filter = saved.filter === "key" ? "key" : "all";
      lastSource = saved.source;
      returning = saved;
      from = saved.prompt ? prompt : null;
      mount(false);
    },
    hasKeys: () => closing !== null && state.keys,
    enter() {
      if (!closing) return false;
      setKeysFn?.(true);
      focusRow();
      return true;
    },
    focusConversation() {
      setKeysFn?.(false);
    },
  };
}
