// The Routines timeline page, the frame's buffer at /routines/timeline:
// swimlanes per routine across past activations, checks that woke no run,
// silent/paused bands, snapshot history floor, and projected future schedules
// around a live NOW line.
//
// Follows frame.ts's buffer contract: no mutable module-level state, all DOM
// lookups scoped to `root`, all listeners/timers/fetches ended by `signal`.

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type EventLine,
  type EventRow,
  editRoutineAddress,
  ROUTINE_STATES,
  type RoutineState,
  type RoutineView,
  routineAddress,
  runMachine,
  VERDICTS,
  type Verdict,
} from "../view/routines.ts";
import {
  closedAddress,
  conversationAddress,
  findMachine,
} from "../view/view.ts";
import { getJson } from "./agent-panel.ts";
import type { Place } from "./buffers.ts";
import {
  type BufferHandle,
  go,
  openAllNotes,
  openAllPins,
  remember,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc } from "./html.ts";
import { echo, type KeyPage, type Run, registerKeys } from "./keyboard.ts";
import { ROUTINES_TIMELINE } from "./keys.ts";
import { highlight } from "./markdown.ts";
import {
  pauseOrResume,
  reloadRoutines,
  routineOf,
  runNow,
  talkToKeeper,
  watchRoutinesDetail,
} from "./routines-actions.ts";
import { askCorrection } from "./routines-prompts.ts";
import { clock, dismissalsHeld, dollars, sum } from "./routines-text.ts";
import {
  buildLoadStrip,
  buildTimeline,
  clampSpan,
  collidingInBucket,
  computeTicks,
  formatRelative,
  itemSummary,
  type LoadBucket,
  pastMsForSpan,
  presetForSpan,
  type RulerTick,
  routineZone,
  scaleForSpan,
  shortSpan,
  type TimelineItem,
  type TimelineLane,
  WATCH_MODES,
  type WatchMode,
  ZOOM_CONFIG,
  ZOOMS,
  type ZoomLevel,
  zonedClock,
  zoomAround,
} from "./routines-timeline-data.ts";
import { savedKeys } from "./start.ts";
import { store } from "./store.ts";

/** Refresh NOW line and relative timestamps every 30s, as quota.ts does. */
const TICK_MS = 30_000;

const SAFE_STATES = new Set<string>(ROUTINE_STATES);
const SAFE_VERDICTS = new Set<string>(VERDICTS);

const safeStateClass = (s: RoutineState): string =>
  SAFE_STATES.has(s) ? `st-${s}` : "st-off";

const safeVerdictClass = (v: Verdict | null): string =>
  v && SAFE_VERDICTS.has(v) ? `v-${v}` : "v-done";

/** What a view keeps across reloads and window switches. */
interface Kept {
  zoom: ZoomLevel;
  spanMs: number;
  panMs: number;
  watchMode: WatchMode;
  showRuns: boolean;
  showFuture: boolean;
  machine: string | null;
  activeOnly: boolean;
  laneKey: string | null;
  itemId: string | null;
  scrollY: number;
}

function readKept(value: unknown): Kept {
  const v = (value ?? {}) as Record<string, unknown>;
  const zoom = ZOOMS.includes(v.zoom as ZoomLevel)
    ? (v.zoom as ZoomLevel)
    : "24h";
  const spanMs =
    typeof v.spanMs === "number" && Number.isFinite(v.spanMs)
      ? clampSpan(v.spanMs)
      : ZOOM_CONFIG[zoom].spanMs;
  const watchMode = WATCH_MODES.includes(v.watchMode as WatchMode)
    ? (v.watchMode as WatchMode)
    : "all";
  return {
    zoom: presetForSpan(spanMs) ?? zoom,
    spanMs,
    panMs:
      typeof v.panMs === "number" && Number.isFinite(v.panMs) ? v.panMs : 0,
    watchMode,
    showRuns: v.showRuns !== false,
    showFuture: v.showFuture !== false,
    machine: typeof v.machine === "string" && v.machine ? v.machine : null,
    activeOnly: v.activeOnly === true,
    laneKey: typeof v.laneKey === "string" ? v.laneKey : null,
    itemId: typeof v.itemId === "string" ? v.itemId : null,
    scrollY:
      typeof v.scrollY === "number" &&
      Number.isFinite(v.scrollY) &&
      v.scrollY >= 0
        ? v.scrollY
        : 0,
  };
}

export type FetchedEvent =
  | { line: EventLine }
  | { reading: true }
  | { error: string };

/** Per-buffer cache of fetched event JSON lines shared by timeline views. */
export interface TimelineEventStore {
  fetchedEvents: Map<string, FetchedEvent>;
  fetchEventLine(rv: RoutineView, eventId: string): void;
}

export function createTimelineEventStore(
  bufferSignal: AbortSignal,
  onLoaded: () => void,
): TimelineEventStore {
  const fetchedEvents = new Map<string, FetchedEvent>();
  function fetchEventLine(rv: RoutineView, eventId: string): void {
    const cacheKey = `${rv.machine}/${rv.name}:${eventId}`;
    const existing = fetchedEvents.get(cacheKey);
    if (existing && !("error" in existing)) return;
    fetchedEvents.set(cacheKey, { reading: true });
    const url = `/api/routines/${encodeURIComponent(rv.machine)}/${encodeURIComponent(rv.name)}/event?id=${encodeURIComponent(eventId)}`;
    getJson<{ line: EventLine } | undefined>(url, bufferSignal)
      .then(
        (reply) =>
          reply
            ? fetchedEvents.set(cacheKey, { line: reply.line })
            : fetchedEvents.delete(cacheKey),
        (err) => fetchedEvents.set(cacheKey, { error: errorMessage(err) }),
      )
      .finally(() => {
        if (!bufferSignal.aborted) onLoaded();
      });
  }
  return { fetchedEvents, fetchEventLine };
}

/** Mounted timeline pane handle (standalone /routines/timeline or embedded in /routines). */
export interface TimelinePane {
  /** Highlights and scrolls to `key`'s lane when following another pane's cursor. */
  follow(key: string | null): void;
  /** Handles store updates (routines, agents, config). */
  changed(change?: Change): void;
  /** Re-renders immediately (e.g. after unhiding or fetched event). */
  render(): void;
  /** Current state snapshot for reload / buffer memory. */
  snapshot(): unknown;
}

export interface TimelineMountOptions {
  /** True when embedded in the bottom pane of the Routines overview (/routines). */
  embedded?: boolean;
  /** Initial persisted state (zoom, spanMs, panMs, filters, selection, scrollY). */
  initial?: unknown;
  /** Initial frame place (standalone only). */
  place?: Place;
  /** Persist updated state. */
  onSave: (state: unknown) => void;
  /** Shared per-buffer event JSON fetch cache. */
  events: TimelineEventStore;
  /** Multi-part keyboard ownership & windmove stepping (embedded only). */
  hasKeys?: KeyPage<never>["hasKeys"];
  stepPart?: KeyPage<never>["stepPart"];
  /** Override quit (`q`), expand to full page, and pane toggles (embedded only). */
  onQuit?: () => void;
  onExpand?: () => void;
  onToggleLog?: () => void;
  onToggleTimeline?: () => void;
  /** Checked states for pane toggle commands in M-x (embedded only). */
  paneChecked?: (name: "toggle-log-book" | "toggle-timeline") => boolean;
}

function buildMarkup(embedded: boolean): string {
  const modeLine = embedded
    ? `<nav class="mode-line" aria-label="Routines timeline">
    <span class="zone">
      <h2 class="segment title">Timeline</h2>
      <span class="segment now-chip" id="now-clock"></span>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" data-command="jump-now" title="Recenter on now">now <kbd data-key="jump-now"></kbd></button>
      <button type="button" class="segment" id="expand-timeline" title="Open full-page routines timeline">full</button>
      <button type="button" class="segment" id="hide-timeline" title="Hide the timeline pane" aria-label="Hide timeline">×</button>
    </span>
  </nav>`
    : `<nav class="mode-line" aria-label="Routines timeline">
    <span class="zone">
      <a href="/routines" class="segment back" title="Back to Routines Ledger">◀ <span class="roomy">Routines</span> <kbd data-key="quit"></kbd></a>
      <h1 class="segment title">Timeline</h1>
      <span class="segment now-chip" id="now-clock"></span>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" data-command="jump-now" title="Recenter on now">now <kbd data-key="jump-now"></kbd></button>
      <button type="button" class="segment" data-command="reload" title="Read routines again">refresh <kbd data-key="reload"></kbd></button>
      <button type="button" class="segment" data-command="help" title="All keys of this page">keys <kbd data-key="help"></kbd></button>
    </span>
  </nav>`;
  return `
<header class="top">
  ${modeLine}
  <div class="tl-bar" role="toolbar" aria-label="Timeline controls">
    <span class="tl-seg-group" role="group" aria-label="Zoom">
      <button type="button" id="z-6h" data-command="zoom-6h" aria-pressed="false">6h <kbd data-key="zoom-6h"></kbd></button>
      <button type="button" id="z-24h" data-command="zoom-24h" aria-pressed="true">24h <kbd data-key="zoom-24h"></kbd></button>
      <button type="button" id="z-7d" data-command="zoom-7d" aria-pressed="false">7d <kbd data-key="zoom-7d"></kbd></button>
    </span>
    <span class="tl-scale-chip" id="zoom-readout" title="Current time scale — scroll wheel or pinch on timeline to zoom" hidden></span>
    <span class="tl-seg-group" role="group" aria-label="Pan">
      <button type="button" data-command="pan-earlier" title="Pan earlier">‹ <kbd data-key="pan-earlier"></kbd></button>
      <button type="button" data-command="jump-now" title="Jump to now">Now <kbd data-key="jump-now"></kbd></button>
      <button type="button" data-command="pan-later" title="Pan later"><kbd data-key="pan-later"></kbd> ›</button>
    </span>
    <span class="tl-sep"></span>
    <span class="tl-group">
      <button type="button" class="tl-btn" id="btn-runs" data-command="toggle-runs" aria-pressed="true"><span class="swatch runs"></span>Runs <kbd data-key="toggle-runs"></kbd></button>
      <button type="button" class="tl-btn" id="btn-watch" data-command="cycle-watch" aria-pressed="true"><span class="swatch watch"></span><span id="watch-lbl">Checks: all</span> <kbd data-key="cycle-watch"></kbd></button>
      <button type="button" class="tl-btn" id="btn-future" data-command="toggle-future" aria-pressed="true"><span class="swatch future"></span>Future <kbd data-key="toggle-future"></kbd></button>
    </span>
    <span class="tl-spacer"></span>
    <span class="tl-group">
      <select class="tl-select" id="machine-filter" aria-label="Filter by machine"></select>
      <button type="button" class="tl-btn" id="btn-active" data-command="toggle-active-only" aria-pressed="false">Active only <kbd data-key="toggle-active-only"></kbd></button>
    </span>
  </div>
  <div class="tl-errors" id="errors" role="status" hidden>
    <span id="errors-text"></span>
    <button type="button" class="dismiss" id="dismiss-errors" title="Hide these errors until one changes" aria-label="Dismiss errors">×</button>
  </div>
  <div class="tl-legend" aria-hidden="true">
    <span class="lg-item"><span class="lg-pill done"></span>Run done</span>
    <span class="lg-item"><span class="lg-pill quiet"></span>Run quiet</span>
    <span class="lg-item"><span class="lg-pill asks"></span>Asks</span>
    <span class="lg-item"><span class="lg-pill work"></span>Working</span>
    <span class="lg-item"><span class="lg-dia"></span>Check filtered (no run)</span>
    <span class="lg-item"><span class="lg-tick"></span>Quiet check</span>
    <span class="lg-item"><span class="lg-fail">×</span>Failed</span>
    <span class="lg-item"><span class="lg-pill fut"></span>Scheduled</span>
    <span class="lg-item"><span class="lg-late"></span>Late window</span>
    <span class="lg-item"><span class="lg-flag"></span>Once deadline</span>
    <span class="lg-item"><span class="lg-band"></span>Silent / paused</span>
  </div>
</header>
<div class="tl-body" id="body">
  <div class="tl-header">
    <div class="tl-row">
      <div class="tl-gutter-head">
        <span>Routine · Schedule</span>
        <small id="range-summary"></small>
      </div>
      <div class="tl-ruler-wrap" id="ruler-wrap">
        <div class="tl-ruler" id="ruler"></div>
        <div class="tl-load" id="load-strip"></div>
        <span class="scrub-tag" id="scrub-tag"></span>
      </div>
    </div>
  </div>
  <div class="tl-lanes" id="lanes" role="list"></div>
</div>
<aside class="tl-inspector" id="inspector" aria-label="Selected activation details"></aside>
<div class="tl-tip" id="tip" role="tooltip"></div>`;
}

const WATCH_LABELS: Record<WatchMode, string> = {
  all: "Checks: all",
  filtered: "Checks: filtered",
  off: "Checks: off",
};

/** Mounts a Routines timeline inside `root` (standalone page or embedded pane). */
export function mountTimeline(
  root: HTMLElement,
  signal: AbortSignal,
  opts: TimelineMountOptions,
): TimelinePane {
  const { fetchedEvents, fetchEventLine } = opts.events;
  const embedded = opts.embedded === true;
  root.classList.add("routines-timeline");
  if (embedded) root.classList.add("embedded");
  root.innerHTML = buildMarkup(embedded);
  bindReferences(root);
  const find = <T extends HTMLElement>(id: string) =>
    root.querySelector(`#${id}`) as T;

  const kept = readKept(opts.initial);
  /** Expanded event payloads, keyed by `${machine}/${name}:${eventId}` so IDs never collide across routines. */
  const openedEventKeys = new Set<string>();
  let dismissedErrors: Record<string, string> = {};
  let currentLanes: TimelineLane[] = [];
  let currentNow = Date.now();
  let currentRangeStart = 0;
  let currentRangeEnd = 0;
  let lastMachineListKey = "";
  let restoredScroll = false;
  let pendingRender = false;

  const eventKey = (rv: RoutineView, id: string) =>
    `${rv.machine}/${rv.name}:${id}`;

  const save = () => {
    kept.scrollY = find("body").scrollTop;
    opts.onSave({ ...kept });
  };

  const activeLane = (): TimelineLane | undefined =>
    currentLanes.find((l) => l.key === kept.laneKey) ?? currentLanes[0];

  const activeItem = (): {
    lane: TimelineLane;
    item: TimelineItem;
  } | null => {
    const lane = activeLane();
    if (!lane) return null;
    const found =
      lane.items.find((i) => i.id === kept.itemId) ??
      pickDefaultItem(lane, currentNow);
    return found ? { lane, item: found } : null;
  };

  /** Picks the most informative default item on a lane (asking run -> failed -> filtered -> nearest to now). */
  function pickDefaultItem(
    lane: TimelineLane,
    now: number,
  ): TimelineItem | undefined {
    if (!lane.items.length) return undefined;
    const urgent = lane.items.find(
      (i) =>
        (i.kind === "run" && (i.asks || i.open)) ||
        (i.kind === "check" && i.checkKind === "failed"),
    );
    if (urgent) return urgent;
    const interesting = lane.items.find(
      (i) =>
        (i.kind === "check" && i.checkKind === "filtered") ||
        i.kind === "batch" ||
        i.kind === "run",
    );
    if (interesting) return interesting;
    return [...lane.items].sort(
      (a, b) => Math.abs(a.at - now) - Math.abs(b.at - now),
    )[0];
  }

  function openRunOf(rv: RoutineView, n: number): void {
    const run = rv.runs.find((r) => r.n === n);
    if (!run) {
      echo(`Run ${n} is not among the newest runs`, false, signal);
      return;
    }
    if (run.forgotten !== null) {
      echo(`Run ${n}'s agent was forgotten`, false, signal);
      return;
    }
    const ran = (rv.record && runMachine(rv.record, n)) ?? rv.machine;
    const infos = [...store.targets.values()].map((t) => t.info);
    const target = store.targets.get(findMachine(infos, ran)?.id ?? "");
    const label = target?.info.label ?? ran;
    go(
      root,
      target?.agents.has(run.agent)
        ? conversationAddress(label, run.agent)
        : closedAddress(label, run.agent),
    );
  }

  function pctOf(t: number): number {
    const span = Math.max(1, currentRangeEnd - currentRangeStart);
    return ((t - currentRangeStart) / span) * 100;
  }

  /** Updates `.tl-lane.selected` and `.tl-mark.active` in place without rebuilding DOM. */
  function syncSelectionDom(): void {
    const lanesEl = find("lanes");
    for (const el of lanesEl.querySelectorAll<HTMLElement>(
      ".tl-lane[data-key]",
    )) {
      const on = el.dataset.key === kept.laneKey;
      el.classList.toggle("selected", on);
      if (on) el.setAttribute("aria-current", "true");
      else el.removeAttribute("aria-current");
    }
    for (const mk of lanesEl.querySelectorAll<HTMLElement>("[data-item]")) {
      const on =
        mk.dataset.lane === kept.laneKey && mk.dataset.item === kept.itemId;
      mk.classList.toggle("active", on);
    }
  }

  function render(mode: "full" | "timer" | "drag" = "full"): void {
    if (root.hidden) return;
    if (drag !== null && mode !== "drag") {
      pendingRender = true;
      return;
    }
    const bodyEl = find("body");
    const inspectorEl = find("inspector");
    const prevLaneKey = kept.laneKey;
    const prevItemId = kept.itemId;
    const focusedMark =
      mode === "timer" &&
      document.activeElement instanceof HTMLElement &&
      root.contains(document.activeElement)
        ? document.activeElement.closest<HTMLElement>(".tl-mark[data-item]")
        : null;
    const focusedLane = focusedMark?.dataset.lane ?? null;
    const focusedItem = focusedMark?.dataset.item ?? null;

    if (mode !== "drag" || currentNow === 0) currentNow = Date.now();
    const pastMs = pastMsForSpan(kept.spanMs);
    const scale = scaleForSpan(kept.spanMs);
    currentRangeStart = currentNow - pastMs + kept.panMs;
    currentRangeEnd = currentRangeStart + kept.spanMs;

    const routines = store.routines.routines;

    // Update live clock & range summary
    const nowD = new Date(currentNow);
    const day = nowD.toLocaleDateString("en-GB", { weekday: "short" });
    const hhmm = nowD.toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
    });
    find("now-clock").textContent = `Now · ${day} ${hhmm}`;
    find("range-summary").textContent =
      `${clock(currentRangeStart, currentNow)} – ${clock(currentRangeEnd, currentNow)}`;

    // Sync toolbar states & aria-pressed
    const activePreset = presetForSpan(kept.spanMs);
    for (const z of ZOOMS) {
      const btn = find(`z-${z}`);
      const on = activePreset === z;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", String(on));
    }
    const readout = find("zoom-readout");
    if (activePreset === null) {
      readout.textContent = shortSpan(kept.spanMs);
      readout.hidden = false;
    } else {
      readout.hidden = true;
    }
    const btnRuns = find("btn-runs");
    btnRuns.classList.toggle("on", kept.showRuns);
    btnRuns.classList.toggle("dimmed", !kept.showRuns);
    btnRuns.setAttribute("aria-pressed", String(kept.showRuns));

    const btnWatch = find("btn-watch");
    btnWatch.classList.toggle("on", kept.watchMode !== "off");
    btnWatch.classList.toggle("dimmed", kept.watchMode === "off");
    btnWatch.setAttribute("aria-pressed", String(kept.watchMode !== "off"));
    find("watch-lbl").textContent = WATCH_LABELS[kept.watchMode];

    const btnFuture = find("btn-future");
    btnFuture.classList.toggle("on", kept.showFuture);
    btnFuture.classList.toggle("dimmed", !kept.showFuture);
    btnFuture.setAttribute("aria-pressed", String(kept.showFuture));

    const btnActive = find("btn-active");
    btnActive.classList.toggle("on", kept.activeOnly);
    btnActive.setAttribute("aria-pressed", String(kept.activeOnly));

    // Machine read error / staleness banner (embedded pane omits it since Ledger shows errors)
    if (!embedded && store.routines.at) {
      dismissedErrors = dismissalsHeld(store.routines.errors, dismissedErrors);
      const errText = store.routines.errors
        .filter((e) => dismissedErrors[e.machine] === undefined)
        .map(
          (e) =>
            `${e.machine}: ${e.error}${e.since ? ` (showing data as of ${clock(e.since, currentNow)})` : ""}`,
        )
        .join(" · ");
      find("errors-text").textContent = errText;
      find("errors").hidden = !errText;
    } else {
      find("errors").hidden = true;
    }

    // Machine filter options: never clear a saved machine filter before initial SSE load or while that machine errored.
    const machines = [...new Set(routines.map((r) => r.machine))].sort();
    const erroredMachine =
      kept.machine !== null &&
      store.routines.errors.some((e) => e.machine === kept.machine);
    if (
      store.routines.at > 0 &&
      kept.machine &&
      !machines.includes(kept.machine) &&
      !erroredMachine
    ) {
      kept.machine = null;
    }
    const optionMachines =
      kept.machine && !machines.includes(kept.machine)
        ? [...machines, kept.machine].sort()
        : machines;
    const listKey = `${optionMachines.join("\0")}|${kept.machine ?? ""}`;
    if (listKey !== lastMachineListKey) {
      lastMachineListKey = listKey;
      const sel = find<HTMLSelectElement>("machine-filter");
      sel.innerHTML = [
        `<option value="">All machines (${machines.length})</option>`,
        ...optionMachines.map(
          (m) =>
            `<option value="${esc(m)}"${m === kept.machine ? " selected" : ""}>${esc(m)}</option>`,
        ),
      ].join("");
    }

    currentLanes = buildTimeline(
      routines,
      currentNow,
      currentRangeStart,
      currentRangeEnd,
      {
        showRuns: kept.showRuns,
        watchMode: kept.watchMode,
        showFuture: kept.showFuture,
        clusterMs: scale.clusterMs,
        machine: kept.machine,
        activeOnly: kept.activeOnly,
      },
    );

    // Keep selection valid (skip mutating selection while actively dragging so panning
    // does not abruptly swap the inspected item out from under the user).
    if (mode !== "drag") {
      if (
        !currentLanes.some((l) => l.key === kept.laneKey) &&
        currentLanes.length
      ) {
        const rich =
          currentLanes.find((l) => l.items.length > 0) ?? currentLanes[0];
        kept.laneKey = rich?.key ?? null;
        kept.itemId = rich
          ? (pickDefaultItem(rich, currentNow)?.id ?? null)
          : null;
      } else {
        const lane = activeLane();
        if (lane && !lane.items.some((i) => i.id === kept.itemId)) {
          kept.itemId = pickDefaultItem(lane, currentNow)?.id ?? null;
        }
      }
    }

    const ticks = computeTicks(currentRangeStart, currentRangeEnd, kept.spanMs);
    const load = buildLoadStrip(
      currentLanes,
      currentRangeStart,
      currentRangeEnd,
      scale.bucketMs,
    );
    renderRuler(ticks);
    renderLoad(load);
    renderLanes(ticks);
    if (mode === "drag") {
      syncSelectionDom();
      return;
    }

    updateSelection();
    // Ensure keyboard.ts selection stays in sync with our defaulted lane on first load.
    if (kept.laneKey && selectedItem()?.key !== kept.laneKey) {
      select(kept.laneKey);
    }
    syncSelectionDom();

    if (focusedLane && focusedItem) {
      const same = find("lanes").querySelector<HTMLElement>(
        `.tl-mark[data-lane="${CSS.escape(focusedLane)}"][data-item="${CSS.escape(focusedItem)}"]`,
      );
      same?.focus({ preventScroll: true });
    }

    // On 30s ticks, keep the inspector DOM (focus and nested <pre> scroll) intact when
    // the selected item did not change, updating only relative-time spans in place.
    if (
      mode === "timer" &&
      kept.laneKey === prevLaneKey &&
      kept.itemId === prevItemId &&
      inspectorEl.children.length > 0
    ) {
      for (const el of inspectorEl.querySelectorAll<HTMLElement>(
        "[data-rel-at]",
      )) {
        const at = Number(el.dataset.relAt);
        if (Number.isFinite(at)) {
          el.textContent = formatRelative(at, currentNow);
        }
      }
    } else {
      renderInspector();
    }

    if (!restoredScroll && currentLanes.length && kept.scrollY > 0) {
      bodyEl.scrollTop = kept.scrollY;
      restoredScroll = true;
    }
  }

  function renderRuler(ticks: RulerTick[]): void {
    const nowPct = pctOf(currentNow);
    const nowVisible = nowPct >= 0 && nowPct <= 100;
    const nowText = new Date(currentNow).toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
    });
    const futureLeft = Math.max(0, Math.min(100, nowPct));
    const futureShade =
      nowPct < 100
        ? `<div class="future-shade" style="left:${futureLeft.toFixed(3)}%;right:0"></div>`
        : "";
    const tickHtml = ticks
      .map((t) => {
        const cls = `rtick${t.major ? " major" : ""}${t.dayStart ? " day" : ""}`;
        const lbl = t.dayStart
          ? `<span class="rtick-day-pill">${esc(t.dayLabel)}</span>`
          : t.major
            ? `<span class="rtick-lbl">${esc(t.label)}</span>`
            : "";
        return `<div class="${cls}" style="left:${t.pct.toFixed(3)}%">${lbl}</div>`;
      })
      .join("");
    const nowHtml = nowVisible
      ? `<div class="now-line" style="left:${nowPct.toFixed(3)}%"></div><span class="now-pill" style="left:${nowPct.toFixed(3)}%">${esc(nowText)}</span>`
      : "";
    find("ruler").innerHTML = `${futureShade}${tickHtml}${nowHtml}`;
  }

  function renderLoad(buckets: LoadBucket[]): void {
    const nowPct = pctOf(currentNow);
    const futureLeft = Math.max(0, Math.min(100, nowPct));
    const futureShade =
      nowPct < 100
        ? `<div class="future-shade" style="left:${futureLeft.toFixed(3)}%;right:0"></div>`
        : "";
    const maxVal = Math.max(
      2,
      ...buckets.map((b) => Math.max(b.pastRuns, b.futureCount)),
    );
    const bars = buckets
      .map((b) => {
        const left = pctOf(b.start);
        const width = Math.max(0.5, pctOf(b.end) - left);
        const parts: string[] = [];
        if (b.pastRuns > 0) {
          const h = Math.max(4, Math.round((b.pastRuns / maxVal) * 16));
          parts.push(
            `<div class="load-bar past" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%;height:${h}px"></div>`,
          );
        }
        if (b.futureCount > 0) {
          const h = Math.max(4, Math.round((b.futureCount / maxVal) * 16));
          parts.push(
            `<div class="load-bar ${b.collision ? "collision" : "future"}" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%;height:${h}px"></div>`,
          );
          if (b.collision) {
            const mid = left + width / 2;
            const title = esc(
              `Scheduled overlap (${b.futureCount}): ${b.futureRoutines.join(", ")}`,
            );
            parts.push(
              `<span class="collision-tag" style="left:${mid.toFixed(3)}%" title="${title}">${b.futureCount}×</span>`,
            );
          }
        }
        return parts.join("");
      })
      .join("");
    const nowLine =
      nowPct >= 0 && nowPct <= 100
        ? `<div class="now-line" style="left:${nowPct.toFixed(3)}%"></div>`
        : "";
    find("load-strip").innerHTML = `${futureShade}${bars}${nowLine}`;
  }

  function renderMarker(
    item: TimelineItem,
    lane: TimelineLane,
    isSelected: boolean,
  ): string {
    const selCls = isSelected ? " active" : "";
    const attrs = `data-item="${esc(item.id)}" data-lane="${esc(lane.key)}"`;
    const zone = routineZone(lane.view);
    const tip = esc(itemSummary(item, lane.view.name, currentNow, zone));

    switch (item.kind) {
      case "run": {
        const tone = item.open
          ? item.asks
            ? "v-asks"
            : "v-working"
          : safeVerdictClass(item.run.verdict);
        // The run's stretches of work, between its waits for Robert.
        const work: [number, number][] = [];
        let from = item.start;
        for (const [asked, answered] of item.waits) {
          work.push([from, asked]);
          from = answered;
        }
        work.push([from, item.end]);
        const span = ([a, b]: [number, number]) => {
          const left = Math.max(0, pctOf(a));
          const right = Math.min(100, Math.max(left, pctOf(b)));
          return { left, width: right - left };
        };
        const tethers = item.waits
          .map(span)
          .filter((s) => s.width > 0)
          .map(
            (s) =>
              `<div class="asks-tether" style="left:${s.left.toFixed(3)}%;width:${s.width.toFixed(3)}%"></div>`,
          )
          .join("");
        // The first stretch is the run's button and label; work after an
        // answer draws as more of the run, without a tab stop of its own.
        const first = span(work[0] as [number, number]);
        const width = Math.max(0.8, first.width);
        const runN = Number(item.run.n) || 0;
        const lbl = width > 3.5 ? `r${runN}` : "";
        const more = work
          .slice(1)
          .filter(([a, b]) => b > a)
          .map(span)
          .map(
            (s) =>
              `<span class="tl-mark mk-run ${tone}${selCls}" ${attrs} data-tip="${tip}" aria-hidden="true" style="left:${s.left.toFixed(3)}%;width:${Math.max(0.8, s.width).toFixed(3)}%"></span>`,
          )
          .join("");
        return `${tethers}<button type="button" class="tl-mark mk-run ${tone}${selCls}" ${attrs} data-tip="${tip}" aria-label="${tip}" style="left:${first.left.toFixed(3)}%;width:${width.toFixed(3)}%">${lbl}</button>${more}`;
      }
      case "check": {
        const left = pctOf(item.at);
        if (item.checkKind === "failed") {
          return `<button type="button" class="tl-mark mk-failed${selCls}" ${attrs} data-tip="${tip}" aria-label="${tip}" style="left:${left.toFixed(3)}%">×</button>`;
        }
        if (item.checkKind === "skipped") {
          return `<button type="button" class="tl-mark mk-skipped${selCls}" ${attrs} data-tip="${tip}" aria-label="${tip}" style="left:${left.toFixed(3)}%">/</button>`;
        }
        if (item.checkKind === "filtered") {
          const triage = sum(item.check.triaged) > 0 ? " triage" : "";
          return `<button type="button" class="tl-mark mk-filtered${triage}${selCls}" ${attrs} data-tip="${tip}" aria-label="${tip}" style="left:${left.toFixed(3)}%"></button>`;
        }
        return `<button type="button" class="tl-mark mk-quiet${selCls}" ${attrs} data-tip="${tip}" aria-label="${tip}" style="left:${left.toFixed(3)}%"></button>`;
      }
      case "cluster": {
        const left = Math.max(0, pctOf(item.start));
        const right = Math.min(100, pctOf(item.end));
        const width = Math.max(1.2, right - left);
        return `<button type="button" class="tl-mark mk-cluster${selCls}" ${attrs} data-tip="${tip}" aria-label="${tip}" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%">${item.count}</button>`;
      }
      case "batch": {
        const left = Math.max(0, Math.min(100, pctOf(item.at)));
        let bracket = "";
        if (item.flushAt !== null) {
          const right = Math.max(0, Math.min(100, pctOf(item.flushAt)));
          if (right > left) {
            bracket = `<div class="batch-bracket" style="left:${left.toFixed(3)}%;width:${(right - left).toFixed(3)}%"></div>`;
          }
        }
        return `${bracket}<button type="button" class="tl-mark mk-batch${selCls}" ${attrs} data-tip="${tip}" aria-label="${tip}" style="left:${left.toFixed(3)}%"></button>`;
      }
      case "pushed": {
        const left = pctOf(item.at);
        return `<button type="button" class="tl-mark mk-pushed${item.silent ? " silent" : ""}${selCls}" ${attrs} data-tip="${tip}" aria-label="${tip}" style="left:${left.toFixed(3)}%"></button>`;
      }
      case "future": {
        const left = pctOf(item.at);
        if (item.futureKind === "deadline") {
          return `<button type="button" class="tl-mark mk-deadline${selCls}" ${attrs} data-tip="${tip}" aria-label="${tip}" style="left:${left.toFixed(3)}%"></button>`;
        }
        let grace = "";
        if (item.graceMs && item.graceMs > 0) {
          const gRight = Math.min(100, pctOf(item.at + item.graceMs));
          if (gRight > left) {
            grace = `<div class="grace-whisker" style="left:${left.toFixed(3)}%;width:${(gRight - left).toFixed(3)}%"></div>`;
          }
        }
        const cls = [
          "tl-mark mk-future",
          item.futureKind,
          item.held ? "held" : "",
          selCls,
        ]
          .filter(Boolean)
          .join(" ");
        return `${grace}<button type="button" class="${cls}" ${attrs} data-tip="${tip}" aria-label="${tip}" style="left:${left.toFixed(3)}%"></button>`;
      }
    }
  }

  function renderLanes(ticks: RulerTick[]): void {
    const container = find("lanes");
    const shown = kept.machine
      ? store.routines.routines.filter((r) => r.machine === kept.machine)
      : store.routines.routines;
    if (shown.length > 0 && shown.every((v) => v.indicator)) {
      container.innerHTML = `<p class="empty">Reading the timeline…</p>`;
      return;
    }
    if (!currentLanes.length) {
      const msg = !store.routines.at
        ? "Reading the routines…"
        : store.routines.errors.length > 0 &&
            store.routines.routines.length === 0
          ? "Could not read routines from any machine (see error banner above)."
          : kept.activeOnly || kept.machine
            ? "No routines match the current timeline filter."
            : "No machine has routines yet.";
      container.innerHTML = `<p class="empty">${esc(msg)}</p>`;
      return;
    }

    const nowPct = pctOf(currentNow);
    const futureLeft = Math.max(0, Math.min(100, nowPct));
    const futureShade =
      nowPct < 100
        ? `<div class="future-shade" style="left:${futureLeft.toFixed(3)}%;right:0"></div>`
        : "";
    const gridLines = ticks
      .filter((t) => t.major || t.dayStart)
      .map(
        (t) =>
          `<div class="grid-line${t.dayStart ? " day" : ""}" style="left:${t.pct.toFixed(3)}%"></div>`,
      )
      .join("");
    const nowLine =
      nowPct >= 0 && nowPct <= 100
        ? `<div class="now-line" style="left:${nowPct.toFixed(3)}%"></div>`
        : "";

    container.innerHTML = currentLanes
      .map((lane) => {
        const isSelectedLane = lane.key === kept.laneKey;
        const cap =
          lane.historyFloor !== null && lane.historyFloor > currentRangeStart
            ? (() => {
                const w = Math.min(100, Math.max(0, pctOf(lane.historyFloor)));
                if (w <= 0.5) return "";
                const lbl =
                  w > 9
                    ? `<span class="history-cap-lbl">snapshot starts ${esc(clock(lane.historyFloor, currentNow))}</span>`
                    : "";
                return `<div class="history-cap" style="width:${w.toFixed(3)}%" title="Older checks/runs before ${esc(clock(lane.historyFloor, currentNow))} are outside the machine snapshot">${lbl}</div>`;
              })()
            : "";
        const bands = lane.bands
          .map((b) => {
            const left = Math.max(0, pctOf(b.start));
            const right = Math.min(100, pctOf(b.end));
            const w = Math.max(0.5, right - left);
            return `<div class="status-band ${b.kind}" style="left:${left.toFixed(3)}%;width:${w.toFixed(3)}%"><span class="status-band-lbl">${b.kind}</span></div>`;
          })
          .join("");
        const markers = lane.items
          .map((item) =>
            renderMarker(item, lane, isSelectedLane && item.id === kept.itemId),
          )
          .join("");
        const stateCls = safeStateClass(lane.view.state);
        return `<div class="tl-row tl-lane${isSelectedLane ? " selected" : ""}" role="listitem" data-key="${esc(lane.key)}">
            <div class="lane-label" data-open-lane="${esc(lane.key)}" title="Click to select, double-click or press o to open ${esc(lane.view.name)}">
              <div class="lane-head">
                <span class="lane-dot ${stateCls}" title="${esc(lane.view.state)}"></span>
                <span class="lane-name">${esc(lane.view.name)}</span>
                <span class="lane-machine">${esc(lane.view.machine)}</span>
              </div>
              <div class="lane-sub">${esc(lane.scheduleSummary)}</div>
            </div>
            <div class="lane-track" data-track="${esc(lane.key)}">
              ${cap}
              ${futureShade}
              ${gridLines}
              <div class="lane-baseline"></div>
              ${bands}
              ${nowLine}
              <div class="scrub-line"></div>
              ${markers}
            </div>
          </div>`;
      })
      .join("");
  }

  function renderEventCard(rv: RoutineView, e: EventRow): string {
    const k = eventKey(rv, e.id);
    const open = openedEventKeys.has(k);
    const fetched = open ? fetchedEvents.get(k) : undefined;
    const fateText =
      e.fate.kind === "dropped"
        ? `dropped: ${e.fate.reason}`
        : e.fate.kind === "triaged"
          ? `triaged: ${e.fate.label}`
          : e.fate.kind;
    const payload = !open
      ? ""
      : !fetched || "reading" in fetched
        ? `<p class="insp-meta">Reading event payload…</p>`
        : "error" in fetched
          ? `<p class="insp-meta">${esc(fetched.error)}</p>`
          : `<pre class="insp-pre">${highlight(JSON.stringify(fetched.line, null, 2), "json")}</pre>`;
    return `<div class="insp-event">
        <button type="button" class="insp-event-head" data-toggle-event="${esc(e.id)}" aria-expanded="${open}">
          <span aria-hidden="true">${open ? "▾" : "▸"}</span>
          <span>${e.urgent ? "<strong>urgent</strong> " : ""}${esc(e.title)}</span>
          <span class="insp-meta">· ${esc(fateText)}</span>
        </button>
        ${payload}
      </div>`;
  }

  function renderInspector(): void {
    const el = find("inspector");
    const lane = activeLane();
    if (!lane) {
      el.innerHTML = `<p class="insp-meta">Select a routine lane or activation to inspect details.</p>`;
      showCommandKeys();
      return;
    }
    const rv = lane.view;
    const picked = activeItem();
    if (!picked) {
      const floorNote =
        lane.historyFloor !== null && currentRangeStart < lane.historyFloor
          ? `Snapshot history starts at ${clock(lane.historyFloor, currentNow)} (older checks/runs are not loaded).`
          : "";
      const bandNote = lane.bands.length
        ? lane.bands
            .map(
              (b) =>
                `${b.kind}${b.until ? ` until ${clock(b.until, currentNow)}` : ""}${b.heldCount ? ` (${b.heldCount} held)` : ""}`,
            )
            .join(" · ")
        : floorNote || "No activations in the current time window.";
      el.innerHTML = `<div class="insp-head">
          <span class="insp-title">${esc(rv.name)}</span>
          <span class="insp-pill">${esc(rv.state)}</span>
          <span class="insp-meta">${esc(rv.machine)} · ${esc(lane.scheduleSummary)}</span>
          <span class="insp-acts">
            <button type="button" class="insp-btn" data-act="open-routine">Open routine <kbd data-key="open-routine"></kbd></button>
            <button type="button" class="insp-btn" data-act="run-routine">Run now <kbd data-key="run-routine"></kbd></button>
            <button type="button" class="insp-btn" data-act="pause-routine">Pause / resume <kbd data-key="pause-routine"></kbd></button>
          </span>
        </div>
        <div class="insp-body"><p>${esc(bandNote)}</p></div>`;
      showCommandKeys();
      return;
    }

    const { item } = picked;
    const commonActs = `<button type="button" class="insp-btn" data-act="open-routine">Open routine <kbd data-key="open-routine"></kbd></button>`;

    switch (item.kind) {
      case "run": {
        const run = item.run;
        const runN = Number(run.n) || 0;
        const dur = shortSpan(Math.max(1000, item.end - item.start));
        const waitedMs = item.waits.reduce((ms, [a, b]) => ms + b - a, 0);
        const waited =
          waitedMs > 0 ? `, waited ${shortSpan(waitedMs)} for you` : "";
        const verdict = item.open
          ? item.asks
            ? "asks you"
            : "working"
          : (run.verdict ?? "done");
        const pillCls =
          verdict === "done"
            ? "done"
            : verdict === "asks you"
              ? "asks"
              : verdict === "failed" || verdict === "unknown"
                ? "bad"
                : "";
        const cost = run.dollars !== null ? ` · ${dollars(run.dollars)}` : "";
        const forgotten = run.forgotten !== null;
        const openBtn = forgotten
          ? `<span class="insp-meta">agent forgotten</span>`
          : `<button type="button" class="insp-btn go" data-act="open-run" data-run="${runN}">${item.asks ? "Open run to answer" : "Open run"} <kbd data-key="open-item"></kbd></button>`;
        const wrongBtn = !item.open
          ? `<button type="button" class="insp-btn" data-act="correct-run" data-run="${runN}">Wrong…</button>`
          : "";
        el.innerHTML = `<div class="insp-head">
            <span class="insp-title">${esc(rv.name)} · Run ${runN}</span>
            <span class="insp-pill ${pillCls}">${esc(verdict)}</span>
            <span class="insp-meta">${esc(clock(item.start, currentNow))} – ${item.open ? "now" : esc(clock(item.end, currentNow))} (${esc(dur)}${esc(waited)})${esc(cost)}</span>
            <span class="insp-acts">
              ${openBtn}
              ${wrongBtn}
              ${commonActs}
            </span>
          </div>
          <div class="insp-body">
            ${run.line ? `<p>${esc(run.line)}</p>` : `<p class="insp-meta">No summary line recorded for this run.</p>`}
            ${run.events.length ? `<p class="insp-meta">Woken by ${run.events.length} ${run.events.length === 1 ? "event" : "events"}: ${esc(run.events.map((e) => e.title).join(", "))}</p>` : ""}
          </div>`;
        break;
      }
      case "check": {
        const c = item.check;
        const ms = Number(c.ms) || 0;
        const wokeRun = c.woke !== null ? Number(c.woke) || 0 : null;
        const wokeRunObj =
          wokeRun !== null ? rv.runs.find((r) => r.n === wokeRun) : undefined;
        const fresh = Math.max(
          0,
          (Number(c.events) || 0) - (Number(c.seen) || 0),
        );
        const dropped = Number(sum(c.dropped)) || 0;
        const triaged = Number(sum(c.triaged)) || 0;
        const dropReasons = Object.entries(c.dropped)
          .map(([k, n]) => `${k} (${Number(n) || 0})`)
          .join(", ");
        const triageReasons = Object.entries(c.triaged)
          .map(([k, n]) => `${k} (${Number(n) || 0})`)
          .join(", ");
        const badge =
          item.checkKind === "failed"
            ? `<span class="insp-pill bad">check failed</span>`
            : item.checkKind === "skipped"
              ? `<span class="insp-pill">skipped</span>`
              : wokeRun !== null
                ? `<span class="insp-pill done">woke run ${wokeRun}</span>`
                : `<span class="insp-pill norun">no run started</span>`;
        const why =
          item.checkKind === "failed"
            ? `${c.failure?.kind ?? "error"}: ${c.failure?.detail ?? "the check failed"}`
            : item.checkKind === "skipped"
              ? (c.skipped ?? "skipped")
              : item.checkKind === "quiet"
                ? "The check ran cleanly and found no new events."
                : [
                    dropped ? `dropped by script (${dropReasons})` : "",
                    triaged ? `dropped by triage (${triageReasons})` : "",
                    c.triageFailed
                      ? `${c.triageFailed} triage call failed`
                      : "",
                    c.passed ? `${c.passed} passed gate` : "",
                    wokeRun !== null ? `woke run ${wokeRun}` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ") || "No run was started.";
        const runCell =
          wokeRun !== null
            ? `<span><b>1</b> run (r${wokeRun})</span>`
            : `<span><b>0</b> runs</span>`;
        const funnelHtml =
          c.outcome === "ok"
            ? `<div class="insp-funnel">
                  <span><b>${Number(c.events) || 0}</b> seen</span> →
                  <span><b>${fresh}</b> new</span> →
                  <span><b>${dropped}</b> script dropped</span> →
                  <span><b>${triaged}</b> triaged out</span> →
                  <span><b>${Number(c.passed) || 0}</b> passed</span> →
                  ${runCell}
                </div>`
            : "";
        const stderrHtml = c.stderr
          ? `<pre class="insp-pre err">${esc(c.stderr)}</pre>`
          : "";
        const eventsHtml = item.matchedEvents
          .map((e) => renderEventCard(rv, e))
          .join("");
        el.innerHTML = `<div class="insp-head">
            <span class="insp-title">${esc(rv.name)} · Check</span>
            ${badge}
            <span class="insp-meta">${esc(clock(c.at, currentNow))} (<span data-rel-at="${c.at}">${esc(formatRelative(c.at, currentNow))}</span>) · ${ms} ms</span>
            <span class="insp-acts">
              ${
                wokeRun !== null
                  ? wokeRunObj && wokeRunObj.forgotten === null
                    ? `<button type="button" class="insp-btn go" data-act="open-run" data-run="${wokeRun}">Open run ${wokeRun}</button>`
                    : `<span class="insp-meta">run ${wokeRun} (${wokeRunObj ? "forgotten" : "outside snapshot"})</span>`
                  : ""
              }
              ${item.checkKind === "failed" ? `<button type="button" class="insp-btn" data-act="talk-to-keeper">Keeper <kbd data-key="talk-to-keeper"></kbd></button>` : ""}
              <button type="button" class="insp-btn" data-act="run-routine">Run now <kbd data-key="run-routine"></kbd></button>
              ${commonActs}
            </span>
          </div>
          <div class="insp-body">
            <p>${esc(why)}</p>
            ${funnelHtml}
            ${stderrHtml}
            ${eventsHtml}
          </div>`;
        break;
      }
      case "cluster": {
        el.innerHTML = `<div class="insp-head">
            <span class="insp-title">${esc(rv.name)} · ${item.count} quiet checks</span>
            <span class="insp-pill norun">no runs started</span>
            <span class="insp-meta">${esc(clock(item.start, currentNow))} – ${esc(clock(item.end, currentNow))}</span>
            <span class="insp-acts">
              <button type="button" class="insp-btn go" data-act="zoom-cluster">Zoom into 6h <kbd data-key="open-item"></kbd></button>
              ${commonActs}
            </span>
          </div>
          <div class="insp-body">
            <p>${item.count} contiguous quiet checks found no new events. Press <kbd data-key="open-item"></kbd> to zoom into 6h centered on this interval.</p>
          </div>`;
        break;
      }
      case "batch": {
        const all = [...item.waiting, ...item.pending];
        const extra =
          all.length > 4
            ? `<p class="insp-meta">+${all.length - 4} more waiting events</p>`
            : "";
        el.innerHTML = `<div class="insp-head">
            <span class="insp-title">${esc(rv.name)} · Waiting in gate</span>
            <span class="insp-pill warn">${all.length} waiting</span>
            <span class="insp-meta">${esc(item.reason)}</span>
            <span class="insp-acts">
              <button type="button" class="insp-btn" data-act="run-routine">Run now <kbd data-key="run-routine"></kbd></button>
              ${commonActs}
            </span>
          </div>
          <div class="insp-body">
            ${all
              .slice(0, 4)
              .map((e) => renderEventCard(rv, e))
              .join("")}
            ${extra}
          </div>`;
        break;
      }
      case "pushed": {
        el.innerHTML = `<div class="insp-head">
            <span class="insp-title">${esc(rv.name)} · Pushed event</span>
            <span class="insp-pill norun">${item.silent ? "collected silently" : "inbox event"}</span>
            <span class="insp-meta">${esc(clock(item.at, currentNow))} (<span data-rel-at="${item.at}">${esc(formatRelative(item.at, currentNow))}</span>)</span>
            <span class="insp-acts">${commonActs}</span>
          </div>
          <div class="insp-body">
            ${renderEventCard(rv, item.event)}
          </div>`;
        break;
      }
      case "future": {
        const scale = scaleForSpan(kept.spanMs);
        const peers = collidingInBucket(
          currentLanes,
          lane.key,
          item.at,
          currentRangeStart,
          currentRangeEnd,
          scale.bucketMs,
        );
        const kindLabel =
          item.futureKind === "deadline"
            ? "once deadline"
            : item.futureKind === "retry"
              ? "broken retry"
              : item.futureKind === "cron"
                ? "scheduled (cron)"
                : "scheduled (interval)";
        const pillCls =
          item.futureKind === "retry" ? "bad" : item.held ? "warn" : "norun";
        const grace = item.graceMs
          ? item.customGrace
            ? ` · late window ${shortSpan(item.graceMs)}`
            : ` · default ${shortSpan(item.graceMs)} grace`
          : "";
        const zone = routineZone(rv);
        const when = zonedClock(item.at, currentNow, zone);
        const zoneNote = zone ? ` (${zone})` : "";
        el.innerHTML = `<div class="insp-head">
            <span class="insp-title">${esc(rv.name)} · ${esc(when)}${esc(zoneNote)}</span>
            <span class="insp-pill ${pillCls}">${esc(kindLabel)}</span>
            <span class="insp-meta"><span data-rel-at="${item.at}">${esc(formatRelative(item.at, currentNow))}</span> · ${esc(item.label)}${esc(grace)}</span>
            <span class="insp-acts">
              <button type="button" class="insp-btn go" data-act="run-routine">Run early <kbd data-key="run-routine"></kbd></button>
              <button type="button" class="insp-btn" data-act="pause-routine">Pause / silent <kbd data-key="pause-routine"></kbd></button>
              <button type="button" class="insp-btn" data-act="change-routine">Edit schedule <kbd data-key="change-routine"></kbd></button>
              ${commonActs}
            </span>
          </div>
          <div class="insp-body">
            ${item.heldReason ? `<p class="insp-meta">Currently ${esc(item.heldReason)}.</p>` : ""}
            ${item.stepCount > 1 ? `<p class="insp-meta">Represents ${item.stepCount} scheduled activations at this zoom level.</p>` : ""}
            ${peers.length ? `<p>Also scheduled in this ${esc(shortSpan(scale.bucketMs))} bucket: <strong>${esc(peers.join(", "))}</strong>.</p>` : ""}
          </div>`;
        break;
      }
    }
    showCommandKeys();
  }

  function setZoom(zoom: ZoomLevel): void {
    cancelWheelSettle();
    const targetSpan = ZOOM_CONFIG[zoom].spanMs;
    if (kept.panMs !== 0 && kept.spanMs !== targetSpan) {
      const next = zoomAround(
        kept.spanMs,
        kept.panMs,
        currentNow,
        targetSpan / kept.spanMs,
        0.5,
      );
      kept.panMs = next.panMs;
    }
    kept.zoom = zoom;
    kept.spanMs = targetSpan;
    save();
    render();
    echo(`Timeline zoom: ${zoom}`, false, signal);
  }

  function zoomBy(factor: number, anchorFrac?: number): boolean {
    const frac =
      anchorFrac !== undefined
        ? anchorFrac
        : kept.panMs === 0
          ? pastMsForSpan(kept.spanMs) / kept.spanMs
          : 0.5;
    const next = zoomAround(kept.spanMs, kept.panMs, currentNow, factor, frac);
    if (next.spanMs === kept.spanMs) return false;
    kept.spanMs = next.spanMs;
    kept.panMs = next.panMs;
    const preset = presetForSpan(kept.spanMs);
    if (preset) kept.zoom = preset;
    return true;
  }

  function panBy(dir: -1 | 1): void {
    cancelWheelSettle();
    kept.panMs += dir * Math.round(kept.spanMs * 0.35);
    save();
    render();
  }

  function jumpNow(): void {
    cancelWheelSettle();
    kept.panMs = 0;
    save();
    render();
    echo("Timeline centered on now", false, signal);
  }

  function stepItem(dir: -1 | 1): void {
    const lane = activeLane();
    if (!lane?.items.length) {
      echo("No items on this lane in the current window", false, signal);
      return;
    }
    const idx = lane.items.findIndex((i) => i.id === kept.itemId);
    const next =
      idx < 0
        ? dir > 0
          ? 0
          : lane.items.length - 1
        : Math.max(0, Math.min(lane.items.length - 1, idx + dir));
    const item = lane.items[next];
    if (!item) return;
    kept.itemId = item.id;
    save();
    syncSelectionDom();
    renderInspector();
  }

  function zoomIntoCluster(item: TimelineItem): void {
    if (item.kind !== "cluster") return;
    cancelWheelSettle();
    kept.zoom = "6h";
    const cfg = ZOOM_CONFIG["6h"];
    kept.spanMs = cfg.spanMs;
    const mid = Math.round((item.start + item.end) / 2);
    const defaultMid = currentNow - cfg.pastMs + cfg.spanMs / 2;
    kept.panMs = mid - defaultMid;
    save();
    render();
    echo("Zoomed into 6h around quiet check cluster", false, signal);
  }

  function toggleInspectorEvent(eventId?: string): void {
    const picked = activeItem();
    if (!picked) return;
    const rv = picked.lane.view;
    if (eventId) {
      const k = eventKey(rv, eventId);
      if (openedEventKeys.delete(k)) {
        renderInspector();
        return;
      }
      openedEventKeys.add(k);
      fetchEventLine(rv, eventId);
      renderInspector();
      return;
    }
    // On TAB with no specific event clicked, toggle all events on the selected item
    // (open all if any is closed, else fold all).
    const ids: string[] =
      picked.item.kind === "check"
        ? picked.item.matchedEvents.map((e) => e.id)
        : picked.item.kind === "batch"
          ? [...picked.item.waiting, ...picked.item.pending]
              .slice(0, 4)
              .map((e) => e.id)
          : picked.item.kind === "pushed"
            ? [picked.item.event.id]
            : [];
    if (!ids.length) {
      echo("No event payload on this item", false, signal);
      return;
    }
    const allOpen = ids.every((id) => openedEventKeys.has(eventKey(rv, id)));
    for (const id of ids) {
      const k = eventKey(rv, id);
      if (allOpen) openedEventKeys.delete(k);
      else {
        openedEventKeys.add(k);
        fetchEventLine(rv, id);
      }
    }
    renderInspector();
  }

  const withLane = (fn: (rv: RoutineView) => void) => () => {
    const lane = activeLane();
    if (lane) fn(lane.view);
    else echo("No routine lane selected", false, signal);
  };

  const RUN: Run<typeof ROUTINES_TIMELINE> = {
    "next-row": (arg) => moveSelection("next-row", arg),
    "previous-row": (arg) => moveSelection("previous-row", arg),
    "first-row": () => moveSelection("first-row"),
    "last-row": () => moveSelection("last-row"),
    "next-item": () => stepItem(1),
    "previous-item": () => stepItem(-1),
    "zoom-6h": () => setZoom("6h"),
    "zoom-24h": () => setZoom("24h"),
    "zoom-7d": () => setZoom("7d"),
    "zoom-in": () => {
      cancelWheelSettle();
      if (zoomBy(0.65)) {
        save();
        render();
      }
      echo(`Timeline scale: ${shortSpan(kept.spanMs)}`, false, signal);
    },
    "zoom-out": () => {
      cancelWheelSettle();
      if (zoomBy(1 / 0.65)) {
        save();
        render();
      }
      echo(`Timeline scale: ${shortSpan(kept.spanMs)}`, false, signal);
    },
    "pan-earlier": () => panBy(-1),
    "pan-later": () => panBy(1),
    "jump-now": jumpNow,
    "cycle-watch": () => {
      const i = WATCH_MODES.indexOf(kept.watchMode);
      kept.watchMode = WATCH_MODES[(i + 1) % WATCH_MODES.length] as WatchMode;
      save();
      render();
      echo(WATCH_LABELS[kept.watchMode], false, signal);
    },
    "toggle-future": () => {
      kept.showFuture = !kept.showFuture;
      save();
      render();
      echo(
        kept.showFuture
          ? "Showing future scheduled activations"
          : "Future activations hidden",
        false,
        signal,
      );
    },
    "toggle-runs": () => {
      kept.showRuns = !kept.showRuns;
      save();
      render();
      echo(
        kept.showRuns ? "Showing agent runs" : "Agent runs hidden",
        false,
        signal,
      );
    },
    "toggle-active-only": () => {
      kept.activeOnly = !kept.activeOnly;
      save();
      render();
      echo(
        kept.activeOnly ? "Showing active lanes only" : "Showing all lanes",
        false,
        signal,
      );
    },
    "open-item": () => {
      const picked = activeItem();
      if (!picked) {
        const lane = activeLane();
        if (lane) go(root, routineAddress(lane.view));
        return;
      }
      if (picked.item.kind === "run")
        openRunOf(picked.lane.view, picked.item.run.n);
      else if (picked.item.kind === "cluster") zoomIntoCluster(picked.item);
      else if (picked.item.kind === "check" && picked.item.check.woke !== null)
        openRunOf(picked.lane.view, picked.item.check.woke);
      else go(root, routineAddress(picked.lane.view));
    },
    "open-routine": withLane((rv) => go(root, routineAddress(rv))),
    "toggle-fold": () => toggleInspectorEvent(),
    "run-routine": withLane((rv) => runNow(rv, signal)),
    "pause-routine": withLane((rv) => pauseOrResume(rv, signal)),
    "change-routine": withLane((rv) => go(root, editRoutineAddress(rv))),
    "talk-to-keeper": withLane((rv) => void talkToKeeper(root, rv, signal)),
    reload: () => void reloadRoutines(signal),
    "toggle-log-book": () => {
      if (opts.onToggleLog) opts.onToggleLog();
      else
        echo(
          "Open the Routines overview (q) to toggle the log book pane",
          false,
          signal,
        );
    },
    "toggle-timeline": () => {
      if (opts.onToggleTimeline) opts.onToggleTimeline();
      else echo("Already on the full timeline page", false, signal);
    },
    "show-timeline": () => {
      if (opts.onExpand) opts.onExpand();
      else echo("Already on the full timeline page", false, signal);
    },
    quit: () => (opts.onQuit ? opts.onQuit() : go(root, "/routines")),
    pins: openAllPins,
    "list-notes": openAllNotes,
  };

  const {
    bindKeys,
    moveSelection,
    select,
    selectedItem,
    showCommandKeys,
    updateSelection,
  } = registerKeys(
    root,
    {
      table: ROUTINES_TIMELINE,
      place: kept.laneKey
        ? { selected: kept.laneKey, scrollY: kept.scrollY }
        : opts.place,
      run: RUN,
      items: "#lanes .tl-lane[data-key]",
      scrollTarget: () => find("body"),
      hasKeys: opts.hasKeys,
      stepPart: opts.stepPart,
      checked: (name) => {
        if (name === "toggle-runs") return kept.showRuns;
        if (name === "toggle-future") return kept.showFuture;
        if (name === "toggle-active-only") return kept.activeOnly;
        if (name === "toggle-log-book" || name === "toggle-timeline")
          return opts.paneChecked?.(name);
        return undefined;
      },
      onSelect: (key) => {
        if (!key || key === kept.laneKey) return;
        kept.laneKey = key;
        const lane = currentLanes.find((l) => l.key === key);
        kept.itemId = lane
          ? (pickDefaultItem(lane, currentNow)?.id ?? null)
          : null;
        save();
        // Update markers & inspector in place (never call updateSelection() inside onSelect).
        syncSelectionDom();
        renderInspector();
      },
    },
    signal,
  );
  bindKeys(savedKeys("routines-timeline"), savedKeys("palette"));

  // Persist inner scroll position across buffer switches (q -> T) and reloads
  let scrollSaveTimer: ReturnType<typeof setTimeout> | null = null;
  find("body").addEventListener(
    "scroll",
    () => {
      kept.scrollY = find("body").scrollTop;
      if (scrollSaveTimer !== null) clearTimeout(scrollSaveTimer);
      scrollSaveTimer = setTimeout(() => {
        scrollSaveTimer = null;
        save();
      }, 120);
    },
    { signal, passive: true },
  );
  signal.addEventListener(
    "abort",
    () => {
      if (scrollSaveTimer !== null) {
        clearTimeout(scrollSaveTimer);
        scrollSaveTimer = null;
      }
    },
    { once: true },
  );

  // Dismiss machine read errors until they change
  find("dismiss-errors").addEventListener(
    "click",
    () => {
      dismissedErrors = Object.fromEntries(
        store.routines.errors.map((e) => [e.machine, e.error]),
      );
      render();
    },
    { signal },
  );

  // Toolbar select change
  find<HTMLSelectElement>("machine-filter").addEventListener(
    "change",
    (e) => {
      const val = (e.target as HTMLSelectElement).value;
      kept.machine = val || null;
      save();
      render();
    },
    { signal },
  );

  // Lane & marker clicks, tooltips, crosshair scrub, and drag-to-pan
  const lanesEl = find("lanes");
  const tipEl = find("tip");
  const scrubTag = find("scrub-tag");

  let drag: {
    pointerId: number;
    startX: number;
    startPan: number;
    width: number;
    moved: boolean;
  } | null = null;
  let suppressClick = false;
  let suppressTimer: ReturnType<typeof setTimeout> | null = null;
  let wheelSettleTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelWheelSettle(): void {
    if (wheelSettleTimer !== null) {
      clearTimeout(wheelSettleTimer);
      wheelSettleTimer = null;
    }
  }
  function scheduleWheelSettle(): void {
    cancelWheelSettle();
    wheelSettleTimer = setTimeout(() => {
      wheelSettleTimer = null;
      save();
      render("full");
    }, 150);
  }
  signal.addEventListener("abort", cancelWheelSettle, { once: true });

  const clearSuppressClick = () => {
    suppressClick = false;
    if (suppressTimer !== null) {
      clearTimeout(suppressTimer);
      suppressTimer = null;
    }
  };
  signal.addEventListener("abort", clearSuppressClick, { once: true });

  lanesEl.addEventListener(
    "click",
    (e) => {
      if (suppressClick) {
        clearSuppressClick();
        return;
      }
      const target = e.target as Element;
      const mark = target.closest<HTMLElement>("[data-item]");
      if (mark?.dataset.item && mark.dataset.lane) {
        kept.laneKey = mark.dataset.lane;
        kept.itemId = mark.dataset.item;
        save();
        if (selectedItem()?.key !== kept.laneKey) select(kept.laneKey);
        // Update selection classes in place so the clicked <button> stays mounted for dblclick!
        syncSelectionDom();
        renderInspector();
        return;
      }
      const laneEl = target.closest<HTMLElement>(".tl-lane[data-key]");
      if (laneEl?.dataset.key) {
        select(laneEl.dataset.key);
      }
    },
    { signal },
  );

  lanesEl.addEventListener(
    "dblclick",
    (e) => {
      const target = e.target as Element;
      const mark = target.closest<HTMLElement>("[data-item]");
      if (mark?.dataset.item && mark.dataset.lane) {
        kept.laneKey = mark.dataset.lane;
        kept.itemId = mark.dataset.item;
        RUN["open-item"]();
        return;
      }
      const label = target.closest<HTMLElement>("[data-open-lane]");
      if (label?.dataset.openLane) {
        const rv = routineOf(label.dataset.openLane);
        if (rv) go(root, routineAddress(rv));
      }
    },
    { signal },
  );

  // Crosshair scrubber + split-window-safe hover tooltip
  const updateScrub = (clientX: number | null) => {
    const rulerWrap = find("ruler-wrap");
    const rect = rulerWrap.getBoundingClientRect();
    if (
      clientX === null ||
      rect.width <= 0 ||
      clientX < rect.left ||
      clientX > rect.right
    ) {
      scrubTag.classList.remove("on");
      for (const l of lanesEl.querySelectorAll<HTMLElement>(".scrub-line"))
        l.classList.remove("on");
      return;
    }
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const pct = (frac * 100).toFixed(3);
    const at = currentRangeStart + frac * (currentRangeEnd - currentRangeStart);
    scrubTag.textContent = clock(at, currentNow);
    scrubTag.style.left = `${pct}%`;
    scrubTag.classList.add("on");
    for (const l of lanesEl.querySelectorAll<HTMLElement>(".scrub-line")) {
      l.style.left = `${pct}%`;
      l.classList.add("on");
    }
  };

  const endDrag = (pointerId?: number) => {
    if (!drag) return;
    if (pointerId !== undefined && drag.pointerId !== pointerId) return;
    const { moved, pointerId: id } = drag;
    drag = null;
    lanesEl.classList.remove("dragging");
    try {
      if (lanesEl.hasPointerCapture(id)) lanesEl.releasePointerCapture(id);
    } catch {
      // Capture already released by browser.
    }
    if (moved) {
      clearSuppressClick();
      suppressClick = true;
      // Clear on the next macrotask so outside-release drags (which emit no click)
      // never swallow the user's next real click.
      suppressTimer = setTimeout(() => {
        suppressClick = false;
        suppressTimer = null;
      }, 0);
      save();
    }
    if (moved || pendingRender) {
      pendingRender = false;
      render("full");
    }
  };

  lanesEl.addEventListener(
    "pointerdown",
    (e) => {
      clearSuppressClick();
      if (e.button !== 0) return;
      const target = e.target as Element;
      if (target.closest("[data-item]") || target.closest(".lane-label"))
        return;
      const track = target.closest<HTMLElement>(".lane-track");
      if (!track) return;
      const width = track.getBoundingClientRect().width;
      if (width <= 0) return;
      drag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startPan: kept.panMs,
        width,
        moved: false,
      };
    },
    { signal },
  );

  lanesEl.addEventListener(
    "pointermove",
    (e) => {
      if (drag) {
        if ((e.buttons & 1) === 0) {
          endDrag(drag.pointerId);
          return;
        }
        const dx = e.clientX - drag.startX;
        if (!drag.moved && Math.abs(dx) > 3) {
          drag.moved = true;
          lanesEl.classList.add("dragging");
          try {
            lanesEl.setPointerCapture(drag.pointerId);
          } catch {
            // Synthetic pointer events in tests may not support capture.
          }
        }
        if (drag.moved) {
          cancelWheelSettle();
          tipEl.classList.remove("on");
          kept.panMs =
            drag.startPan - Math.round((dx / drag.width) * kept.spanMs);
          render("drag");
        }
        return;
      }
      const target = e.target as Element;
      if (target.closest(".lane-track")) updateScrub(e.clientX);
      else updateScrub(null);

      const mark = target.closest<HTMLElement>("[data-tip]");
      if (mark?.dataset.tip) {
        tipEl.textContent = mark.dataset.tip;
        // Reset position before measuring so prior right-edge placement never wraps text narrowly.
        tipEl.style.left = "0px";
        tipEl.style.top = "0px";
        tipEl.classList.add("on");
        // Position relative to root so split .window layout containment never clips the tooltip.
        const box = root.getBoundingClientRect();
        const tipW = tipEl.offsetWidth || 240;
        const tipH = tipEl.offsetHeight || 28;
        const relX = e.clientX - box.left + 12;
        const relY = e.clientY - box.top - tipH - 8;
        const clampedX = Math.max(8, Math.min(box.width - tipW - 8, relX));
        const clampedY = Math.max(
          8,
          relY < 8
            ? Math.min(box.height - tipH - 8, e.clientY - box.top + 16)
            : relY,
        );
        tipEl.style.left = `${clampedX}px`;
        tipEl.style.top = `${clampedY}px`;
      } else {
        tipEl.classList.remove("on");
      }
    },
    { signal },
  );

  lanesEl.addEventListener("pointerup", (e) => endDrag(e.pointerId), {
    signal,
  });
  lanesEl.addEventListener("pointercancel", (e) => endDrag(e.pointerId), {
    signal,
  });
  lanesEl.addEventListener("lostpointercapture", (e) => endDrag(e.pointerId), {
    signal,
  });
  lanesEl.addEventListener(
    "pointerleave",
    () => {
      if (!drag) {
        updateScrub(null);
        tipEl.classList.remove("on");
      }
    },
    { signal },
  );

  // Mouse wheel over the timeline track/ruler zooms x-axis around pointer,
  // touchpad pinch (ctrlKey) zooms anywhere on the timeline, and horizontal
  // swipe or Shift+wheel pans time. Plain wheel over the left lane list still
  // scrolls lanes vertically.
  const wheelPixels = (delta: number, deltaMode: number): number =>
    deltaMode === 1 ? delta * 32 : deltaMode === 2 ? delta * 400 : delta;

  const trackAnchorFrac = (clientX: number): number => {
    const rect = find("ruler-wrap").getBoundingClientRect();
    if (rect.width <= 0 || clientX < rect.left || clientX > rect.right) {
      return 0.5;
    }
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  find("body").addEventListener(
    "wheel",
    (e) => {
      const target = e.target as Element;
      const onTimeArea = Boolean(
        target.closest(".lane-track, #ruler-wrap, #load-wrap"),
      );

      // 1. Touchpad pinch-to-zoom (browsers deliver trackpad pinch as ctrl+wheel)
      if (e.ctrlKey) {
        e.preventDefault();
        const dy = wheelPixels(e.deltaY, e.deltaMode);
        if (!dy) return;
        const factor = Math.exp(Math.max(-120, Math.min(120, dy)) * 0.01);
        if (zoomBy(factor, trackAnchorFrac(e.clientX))) {
          tipEl.classList.remove("on");
          render("drag");
          if (onTimeArea) updateScrub(e.clientX);
          scheduleWheelSettle();
        }
        return;
      }

      // 2. Horizontal trackpad swipe or Shift+wheel pans time
      const panDelta =
        Math.abs(e.deltaX) > Math.abs(e.deltaY)
          ? wheelPixels(e.deltaX, e.deltaMode)
          : e.shiftKey
            ? wheelPixels(e.deltaY, e.deltaMode)
            : 0;
      if (panDelta) {
        e.preventDefault();
        kept.panMs += Math.round((panDelta / 600) * kept.spanMs);
        render("drag");
        if (onTimeArea) updateScrub(e.clientX);
        scheduleWheelSettle();
        return;
      }

      // 3. Mouse wheel over the timeline tracks or ruler zooms x-axis around pointer
      if (onTimeArea && e.deltaY !== 0) {
        e.preventDefault();
        const dy = wheelPixels(e.deltaY, e.deltaMode);
        const factor = Math.exp(Math.max(-240, Math.min(240, dy)) * 0.0025);
        if (zoomBy(factor, trackAnchorFrac(e.clientX))) {
          tipEl.classList.remove("on");
          render("drag");
          updateScrub(e.clientX);
          scheduleWheelSettle();
        }
      }
    },
    { signal, passive: false },
  );

  // Inspector actions
  find("inspector").addEventListener(
    "click",
    (e) => {
      const target = e.target as Element;
      const ev = target.closest<HTMLElement>("[data-toggle-event]");
      if (ev?.dataset.toggleEvent) {
        toggleInspectorEvent(ev.dataset.toggleEvent);
        return;
      }
      const btn = target.closest<HTMLElement>("[data-act]");
      if (!btn) return;
      const act = btn.dataset.act;
      const lane = activeLane();
      if (!lane) return;
      if (act === "open-routine") go(root, routineAddress(lane.view));
      else if (act === "open-run" && btn.dataset.run)
        openRunOf(lane.view, Number(btn.dataset.run));
      else if (act === "correct-run" && btn.dataset.run)
        askCorrection(lane.view, Number(btn.dataset.run), signal);
      else if (act === "zoom-cluster") {
        const picked = activeItem();
        if (picked) zoomIntoCluster(picked.item);
      } else if (act === "run-routine") runNow(lane.view, signal);
      else if (act === "pause-routine") pauseOrResume(lane.view, signal);
      else if (act === "change-routine")
        go(root, editRoutineAddress(lane.view));
      else if (act === "talk-to-keeper")
        void talkToKeeper(root, lane.view, signal);
    },
    { signal },
  );

  // Embedded header buttons (full page / hide pane)
  root
    .querySelector("#expand-timeline")
    ?.addEventListener("click", () => opts.onExpand?.(), { signal });
  root
    .querySelector("#hide-timeline")
    ?.addEventListener("click", () => opts.onToggleTimeline?.(), { signal });

  const timer = setInterval(() => render("timer"), TICK_MS);
  signal.addEventListener("abort", () => clearInterval(timer), {
    once: true,
  });

  render();

  return {
    follow(key) {
      if (!key || opts.hasKeys?.()) return;
      if (key === kept.laneKey) return;
      const lane = currentLanes.find((l) => l.key === key);
      if (!lane) return;
      kept.laneKey = key;
      kept.itemId = pickDefaultItem(lane, currentNow)?.id ?? null;
      select(key);
      syncSelectionDom();
      renderInspector();
      const laneEl = find("lanes").querySelector<HTMLElement>(
        `.tl-lane[data-key="${CSS.escape(key)}"]`,
      );
      laneEl?.scrollIntoView({ block: "nearest" });
    },
    changed(change) {
      if (change?.type === "routines") render("full");
      if (change?.type === "config")
        bindKeys(
          change.config.keys["routines-timeline"],
          change.config.keys.palette,
        );
    },
    render: () => render("full"),
    snapshot: () => ({ ...kept, scrollY: find("body").scrollTop }),
  };
}

/** Opens the buffer of the Routines timeline page (frame.ts, Open). */
export function openRoutinesTimeline(
  _address: URL,
  bufferSignal: AbortSignal,
): BufferHandle {
  watchRoutinesDetail(bufferSignal);
  const views = new Set<TimelinePane>();
  const events = createTimelineEventStore(bufferSignal, () => {
    for (const v of views) v.render();
  });

  function view(
    root: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): ViewHandle {
    const pane = mountTimeline(root, signal, {
      initial: start.saved ?? start.memory,
      place: start.place,
      onSave: (state) => remember(root, state),
      events,
    });
    views.add(pane);
    signal.addEventListener("abort", () => views.delete(pane));
    return {
      snapshot: () => pane.snapshot(),
      restored: Promise.resolve(),
    };
  }

  return {
    title: () => "Timeline · Routines",
    view,
    live: () => store.routines,
    snapshot: () => undefined,
    changed: (change) => {
      for (const v of views) v.changed(change);
    },
  };
}
