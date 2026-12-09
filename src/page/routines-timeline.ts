// The Routines timeline page, the frame's buffer at /routines/timeline:
// swimlanes per routine across past activations, non-run watch/gate checks,
// silent/paused bands, and projected future schedules around a live NOW line.
//
// Follows frame.ts's buffer contract: no mutable module-level state, all DOM
// lookups scoped to `root`, all listeners/timers/fetches ended by `signal`.

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type EventLine,
  type RoutineView,
  routineAddress,
  runMachine,
} from "../view/routines.ts";
import {
  closedAddress,
  conversationAddress,
  findMachine,
} from "../view/view.ts";
import { getJson } from "./agent-panel.ts";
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
import { echo, type Run, registerKeys } from "./keyboard.ts";
import { ROUTINES_TIMELINE } from "./keys.ts";
import { highlight } from "./markdown.ts";
import {
  pauseOrResume,
  reloadRoutines,
  routineOf,
  runNow,
  talkToKeeper,
} from "./routines-actions.ts";
import { changeRoutine } from "./routines-forms.ts";
import { askCorrection } from "./routines-prompts.ts";
import { clock, dollars, sum } from "./routines-text.ts";
import {
  buildLoadStrip,
  buildTimeline,
  collidingRoutines,
  computeTicks,
  formatRelative,
  itemSummary,
  type LoadBucket,
  type RulerTick,
  shortSpan,
  type TimelineItem,
  type TimelineLane,
  WATCH_MODES,
  type WatchMode,
  ZOOM_CONFIG,
  ZOOMS,
  type ZoomLevel,
} from "./routines-timeline-data.ts";
import { savedKeys } from "./start.ts";
import { store } from "./store.ts";

/** Refresh NOW line and relative timestamps every 30s, as quota.ts does. */
const TICK_MS = 30_000;

/** What a view keeps across reloads and window switches. */
interface Kept {
  zoom: ZoomLevel;
  panMs: number;
  watchMode: WatchMode;
  showRuns: boolean;
  showFuture: boolean;
  machine: string | null;
  activeOnly: boolean;
  laneKey: string | null;
  itemId: string | null;
}

function readKept(value: unknown): Kept {
  const v = (value ?? {}) as Record<string, unknown>;
  const zoom = ZOOMS.includes(v.zoom as ZoomLevel)
    ? (v.zoom as ZoomLevel)
    : "24h";
  const watchMode = WATCH_MODES.includes(v.watchMode as WatchMode)
    ? (v.watchMode as WatchMode)
    : "all";
  return {
    zoom,
    panMs:
      typeof v.panMs === "number" && Number.isFinite(v.panMs) ? v.panMs : 0,
    watchMode,
    showRuns: v.showRuns !== false,
    showFuture: v.showFuture !== false,
    machine: typeof v.machine === "string" && v.machine ? v.machine : null,
    activeOnly: v.activeOnly === true,
    laneKey: typeof v.laneKey === "string" ? v.laneKey : null,
    itemId: typeof v.itemId === "string" ? v.itemId : null,
  };
}

type FetchedEvent = { line: EventLine } | { reading: true } | { error: string };

const MARKUP = `
<header class="top">
  <nav class="mode-line" aria-label="Routines timeline">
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
  </nav>
  <div class="tl-bar" role="toolbar" aria-label="Timeline controls">
    <span class="tl-seg-group" role="group" aria-label="Zoom">
      <button type="button" id="z-6h" data-command="zoom-6h">6h <kbd data-key="zoom-6h"></kbd></button>
      <button type="button" id="z-24h" data-command="zoom-24h">24h <kbd data-key="zoom-24h"></kbd></button>
      <button type="button" id="z-7d" data-command="zoom-7d">7d <kbd data-key="zoom-7d"></kbd></button>
    </span>
    <span class="tl-seg-group" role="group" aria-label="Pan">
      <button type="button" data-command="pan-earlier" title="Pan earlier">‹ <kbd data-key="pan-earlier"></kbd></button>
      <button type="button" data-command="jump-now" title="Jump to now">Now <kbd data-key="jump-now"></kbd></button>
      <button type="button" data-command="pan-later" title="Pan later"><kbd data-key="pan-later"></kbd> ›</button>
    </span>
    <span class="tl-sep"></span>
    <span class="tl-group">
      <button type="button" class="tl-btn" id="btn-runs" data-command="toggle-runs"><span class="swatch runs"></span>Runs <kbd data-key="toggle-runs"></kbd></button>
      <button type="button" class="tl-btn" id="btn-watch" data-command="cycle-watch"><span class="swatch watch"></span><span id="watch-lbl">Watch: all</span> <kbd data-key="cycle-watch"></kbd></button>
      <button type="button" class="tl-btn" id="btn-future" data-command="toggle-future"><span class="swatch future"></span>Future <kbd data-key="toggle-future"></kbd></button>
    </span>
    <span class="tl-spacer"></span>
    <span class="tl-group">
      <select class="tl-select" id="machine-filter" aria-label="Filter by machine"></select>
      <button type="button" class="tl-btn" id="btn-active" data-command="toggle-active-only">Active only <kbd data-key="toggle-active-only"></kbd></button>
    </span>
  </div>
  <div class="tl-legend" aria-hidden="true">
    <span class="lg-item"><span class="lg-pill done"></span>Run done</span>
    <span class="lg-item"><span class="lg-pill quiet"></span>Run quiet</span>
    <span class="lg-item"><span class="lg-pill asks"></span>Asks</span>
    <span class="lg-item"><span class="lg-pill work"></span>Working</span>
    <span class="lg-item"><span class="lg-dia"></span>Watch filtered (no run)</span>
    <span class="lg-item"><span class="lg-tick"></span>Quiet check</span>
    <span class="lg-item"><span class="lg-fail">×</span>Failed</span>
    <span class="lg-item"><span class="lg-pill fut"></span>Scheduled</span>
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

const WATCH_LABELS: Record<WatchMode, string> = {
  all: "Watch: all",
  filtered: "Watch: filtered",
  off: "Watch: off",
};

/** Opens the buffer of the Routines timeline page (frame.ts, Open). */
export function openRoutinesTimeline(
  _address: URL,
  bufferSignal: AbortSignal,
): BufferHandle {
  const views = new Set<{
    changed(change?: Change): void;
    render(): void;
  }>();
  /** Lazily fetched event payloads, keyed by "<machine>/<name>:<eventId>". */
  const fetchedEvents = new Map<string, FetchedEvent>();

  function fetchEventLine(view: RoutineView, eventId: string): void {
    const cacheKey = `${view.machine}/${view.name}:${eventId}`;
    const existing = fetchedEvents.get(cacheKey);
    if (existing && !("error" in existing)) return;
    fetchedEvents.set(cacheKey, { reading: true });
    const url = `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/event?id=${encodeURIComponent(eventId)}`;
    getJson<{ line: EventLine } | undefined>(url, bufferSignal)
      .then(
        (reply) =>
          reply
            ? fetchedEvents.set(cacheKey, { line: reply.line })
            : fetchedEvents.delete(cacheKey),
        (err) => fetchedEvents.set(cacheKey, { error: errorMessage(err) }),
      )
      .finally(() => {
        if (!bufferSignal.aborted) for (const v of views) v.render();
      });
  }

  function view(
    root: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): ViewHandle {
    root.classList.add("routines-timeline");
    root.innerHTML = MARKUP;
    bindReferences(root);
    const find = <T extends HTMLElement>(id: string) =>
      root.querySelector(`#${id}`) as T;

    const kept = readKept(start.saved ?? start.memory);
    const openedEventIds = new Set<string>();
    let currentLanes: TimelineLane[] = [];
    let currentNow = Date.now();
    let currentRangeStart = 0;
    let currentRangeEnd = 0;

    const save = () => remember(root, { ...kept });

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

    /** Picks the most informative default item on a lane (asking run -> filtered check -> nearest item to now). */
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

    function render(): void {
      currentNow = Date.now();
      const cfg = ZOOM_CONFIG[kept.zoom];
      currentRangeStart = currentNow - cfg.pastMs + kept.panMs;
      currentRangeEnd = currentNow + cfg.futureMs + kept.panMs;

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

      // Sync toolbar states
      for (const z of ZOOMS) {
        find(`z-${z}`).classList.toggle("on", kept.zoom === z);
      }
      find("btn-runs").classList.toggle("on", kept.showRuns);
      find("btn-runs").classList.toggle("dimmed", !kept.showRuns);
      find("btn-watch").classList.toggle("on", kept.watchMode !== "off");
      find("btn-watch").classList.toggle("dimmed", kept.watchMode === "off");
      find("watch-lbl").textContent = WATCH_LABELS[kept.watchMode];
      find("btn-future").classList.toggle("on", kept.showFuture);
      find("btn-future").classList.toggle("dimmed", !kept.showFuture);
      find("btn-active").classList.toggle("on", kept.activeOnly);

      // Machine filter options
      const machines = [...new Set(routines.map((r) => r.machine))].sort();
      const sel = find<HTMLSelectElement>("machine-filter");
      if (kept.machine && !machines.includes(kept.machine)) kept.machine = null;
      sel.innerHTML = [
        `<option value="">All machines (${machines.length})</option>`,
        ...machines.map(
          (m) =>
            `<option value="${esc(m)}"${m === kept.machine ? " selected" : ""}>${esc(m)}</option>`,
        ),
      ].join("");

      currentLanes = buildTimeline(
        routines,
        currentNow,
        currentRangeStart,
        currentRangeEnd,
        {
          showRuns: kept.showRuns,
          watchMode: kept.watchMode,
          showFuture: kept.showFuture,
          clusterMs: cfg.clusterMs,
          machine: kept.machine,
          activeOnly: kept.activeOnly,
        },
      );

      // Keep selection valid
      if (
        !currentLanes.some((l) => l.key === kept.laneKey) &&
        currentLanes.length
      ) {
        // Default to first lane that has items, else first lane.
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

      const ticks = computeTicks(currentRangeStart, currentRangeEnd, kept.zoom);
      const load = buildLoadStrip(
        currentLanes,
        currentRangeStart,
        currentRangeEnd,
        cfg.bucketMs,
      );
      renderRuler(ticks);
      renderLoad(load);
      renderLanes(ticks);
      renderInspector();
      updateSelection();
      showCommandKeys();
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
              parts.push(
                `<span class="collision-tag" style="left:${mid.toFixed(3)}%">${b.futureCount}×</span>`,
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
      const tip = esc(itemSummary(item, lane.view.name, currentNow));

      switch (item.kind) {
        case "run": {
          const left = Math.max(0, pctOf(item.start));
          const right = Math.min(100, pctOf(item.end));
          const width = Math.max(0.8, right - left);
          const tone = item.open
            ? item.asks
              ? "v-asks"
              : "v-working"
            : `v-${item.run.verdict ?? "done"}`;
          const lbl = width > 3.5 ? `r${item.run.n}` : "";
          let tether = "";
          if (item.asks && item.waitingSince !== null) {
            const tLeft = Math.min(100, Math.max(0, pctOf(item.waitingSince)));
            const tRight = Math.min(100, Math.max(0, pctOf(currentNow)));
            if (tRight > tLeft) {
              tether = `<div class="asks-tether" style="left:${tLeft.toFixed(3)}%;width:${(tRight - tLeft).toFixed(3)}%"></div>`;
            }
          }
          return `${tether}<button type="button" class="tl-mark mk-run ${tone}${selCls}" ${attrs} data-tip="${tip}" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%">${lbl}</button>`;
        }
        case "check": {
          const left = pctOf(item.at);
          if (item.checkKind === "failed") {
            return `<button type="button" class="tl-mark mk-failed${selCls}" ${attrs} data-tip="${tip}" style="left:${left.toFixed(3)}%">×</button>`;
          }
          if (item.checkKind === "skipped") {
            return `<button type="button" class="tl-mark mk-skipped${selCls}" ${attrs} data-tip="${tip}" style="left:${left.toFixed(3)}%">/</button>`;
          }
          if (item.checkKind === "filtered") {
            const triage = sum(item.check.triaged) > 0 ? " triage" : "";
            return `<button type="button" class="tl-mark mk-filtered${triage}${selCls}" ${attrs} data-tip="${tip}" style="left:${left.toFixed(3)}%" aria-label="${tip}"></button>`;
          }
          return `<button type="button" class="tl-mark mk-quiet${selCls}" ${attrs} data-tip="${tip}" style="left:${left.toFixed(3)}%" aria-label="${tip}"></button>`;
        }
        case "cluster": {
          const left = Math.max(0, pctOf(item.start));
          const right = Math.min(100, pctOf(item.end));
          const width = Math.max(1.2, right - left);
          return `<button type="button" class="tl-mark mk-cluster${selCls}" ${attrs} data-tip="${tip}" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%">${item.count}</button>`;
        }
        case "batch": {
          const left = pctOf(item.at);
          let bracket = "";
          if (item.flushAt !== null) {
            const right = Math.min(100, pctOf(item.flushAt));
            if (right > left) {
              bracket = `<div class="batch-bracket" style="left:${left.toFixed(3)}%;width:${(right - left).toFixed(3)}%"></div>`;
            }
          }
          return `${bracket}<button type="button" class="tl-mark mk-batch${selCls}" ${attrs} data-tip="${tip}" style="left:${left.toFixed(3)}%" aria-label="${tip}"></button>`;
        }
        case "pushed": {
          const left = pctOf(item.at);
          return `<button type="button" class="tl-mark mk-pushed${item.silent ? " silent" : ""}${selCls}" ${attrs} data-tip="${tip}" style="left:${left.toFixed(3)}%" aria-label="${tip}"></button>`;
        }
        case "future": {
          const left = pctOf(item.at);
          if (item.futureKind === "deadline") {
            return `<button type="button" class="tl-mark mk-deadline${selCls}" ${attrs} data-tip="${tip}" style="left:${left.toFixed(3)}%" aria-label="${tip}"></button>`;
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
          return `${grace}<button type="button" class="${cls}" ${attrs} data-tip="${tip}" style="left:${left.toFixed(3)}%" aria-label="${tip}"></button>`;
        }
      }
    }

    function renderLanes(ticks: RulerTick[]): void {
      const container = find("lanes");
      if (!currentLanes.length) {
        container.innerHTML = `<p class="empty">${
          store.routines.at
            ? kept.activeOnly || kept.machine
              ? "No routines match the current timeline filter."
              : "No machine has routines yet."
            : "Reading the routines…"
        }</p>`;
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
              renderMarker(
                item,
                lane,
                isSelectedLane && item.id === kept.itemId,
              ),
            )
            .join("");
          return `<div class="tl-row tl-lane${isSelectedLane ? " selected" : ""}" role="listitem" data-key="${esc(lane.key)}">
            <div class="lane-label" data-open-lane="${esc(lane.key)}" title="Click to select, double-click or press o to open ${esc(lane.view.name)}">
              <div class="lane-head">
                <span class="lane-dot st-${lane.view.state}" title="${esc(lane.view.state)}"></span>
                <span class="lane-name">${esc(lane.view.name)}</span>
                <span class="lane-machine">${esc(lane.view.machine)}</span>
              </div>
              <div class="lane-sub">${esc(lane.scheduleSummary)}</div>
            </div>
            <div class="lane-track" data-track="${esc(lane.key)}">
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

    function renderEventCard(
      rv: RoutineView,
      e: {
        id: string;
        title: string;
        fate: { kind: string; reason?: string; label?: string | null };
        urgent?: boolean;
      },
    ): string {
      const open = openedEventIds.has(e.id);
      const cacheKey = `${rv.machine}/${rv.name}:${e.id}`;
      const fetched = open ? fetchedEvents.get(cacheKey) : undefined;
      const fateText =
        e.fate.kind === "dropped"
          ? `dropped: ${e.fate.reason ?? ""}`
          : e.fate.kind === "triaged"
            ? `triaged: ${e.fate.label ?? ""}`
            : e.fate.kind;
      const payload = !open
        ? ""
        : !fetched || "reading" in fetched
          ? `<p class="insp-meta">Reading event payload…</p>`
          : "error" in fetched
            ? `<p class="insp-meta">${esc(fetched.error)}</p>`
            : `<pre class="insp-pre">${highlight(JSON.stringify(fetched.line, null, 2), "json")}</pre>`;
      return `<div class="insp-event">
        <div class="insp-event-head" data-toggle-event="${esc(e.id)}">
          <span>${open ? "▾" : "▸"}</span>
          <span>${e.urgent ? "<strong>urgent</strong> " : ""}${esc(e.title)}</span>
          <span class="insp-meta">· ${esc(fateText)}</span>
        </div>
        ${payload}
      </div>`;
    }

    function renderInspector(): void {
      const el = find("inspector");
      const lane = activeLane();
      if (!lane) {
        el.innerHTML = `<p class="insp-meta">Select a routine lane or activation to inspect details.</p>`;
        return;
      }
      const rv = lane.view;
      const picked = activeItem();
      if (!picked) {
        const bandNote = lane.bands.length
          ? lane.bands
              .map(
                (b) =>
                  `${b.kind}${b.until ? ` until ${clock(b.until, currentNow)}` : ""}${b.heldCount ? ` (${b.heldCount} held)` : ""}`,
              )
              .join(" · ")
          : "No activations in the current time window.";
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
        return;
      }

      const { item } = picked;
      const commonActs = `<button type="button" class="insp-btn" data-act="open-routine">Open routine <kbd data-key="open-routine"></kbd></button>`;

      switch (item.kind) {
        case "run": {
          const run = item.run;
          const dur = shortSpan(Math.max(1000, item.end - item.start));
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
          const model = rv.settings?.run.model
            ? ` · ${rv.settings.run.model}${rv.settings.run.effort ? ` (${rv.settings.run.effort})` : ""}`
            : "";
          const wrongBtn = !item.open
            ? `<button type="button" class="insp-btn" data-act="correct-run" data-run="${run.n}">Wrong…</button>`
            : "";
          el.innerHTML = `<div class="insp-head">
            <span class="insp-title">${esc(rv.name)} · Run ${run.n}</span>
            <span class="insp-pill ${pillCls}">${esc(verdict)}</span>
            <span class="insp-meta">${esc(clock(item.start, currentNow))} – ${item.open ? "now" : esc(clock(item.end, currentNow))} (${esc(dur)})${esc(cost)}${esc(model)}</span>
            <span class="insp-acts">
              <button type="button" class="insp-btn go" data-act="open-run" data-run="${run.n}">${item.asks ? "Open run to answer" : "Open run"} <kbd data-key="open-item"></kbd></button>
              ${wrongBtn}
              ${commonActs}
            </span>
          </div>
          <div class="insp-body">
            ${run.line ? `<p>${esc(run.line)}</p>` : `<p class="insp-meta">No summary line recorded for this run.</p>`}
            ${run.events.length ? `<p class="insp-meta">Woken by ${run.events.length} ${run.events.length === 1 ? "event" : "events"}: ${esc(run.events.map((e) => e.title).join(", "))}</p>` : ""}
          </div>`;
          return;
        }
        case "check": {
          const c = item.check;
          const fresh = Math.max(0, c.events - c.seen);
          const dropped = sum(c.dropped);
          const triaged = sum(c.triaged);
          const dropReasons = Object.entries(c.dropped)
            .map(([k, n]) => `${k} (${n})`)
            .join(", ");
          const triageReasons = Object.entries(c.triaged)
            .map(([k, n]) => `${k} (${n})`)
            .join(", ");
          const badge =
            item.checkKind === "failed"
              ? `<span class="insp-pill bad">check failed</span>`
              : item.checkKind === "skipped"
                ? `<span class="insp-pill">skipped</span>`
                : `<span class="insp-pill norun">no run started</span>`;
          const why =
            item.checkKind === "failed"
              ? `${c.failure?.kind ?? "error"}: ${c.failure?.detail ?? "watch script failed"}`
              : item.checkKind === "skipped"
                ? (c.skipped ?? "skipped")
                : item.checkKind === "quiet"
                  ? "Watch script ran cleanly and found no new events."
                  : [
                      dropped ? `dropped by script (${dropReasons})` : "",
                      triaged ? `dropped by triage (${triageReasons})` : "",
                      c.triageFailed
                        ? `${c.triageFailed} triage call failed`
                        : "",
                      c.passed ? `${c.passed} passed gate` : "",
                    ]
                      .filter(Boolean)
                      .join(" · ") || "No run was started.";
          const funnelHtml =
            c.outcome === "ok"
              ? `<div class="insp-funnel">
                  <span><b>${c.events}</b> seen</span> →
                  <span><b>${fresh}</b> new</span> →
                  <span><b>${dropped}</b> script dropped</span> →
                  <span><b>${triaged}</b> triaged out</span> →
                  <span><b>${c.passed}</b> passed</span> →
                  <span><b>0</b> runs</span>
                </div>`
              : "";
          const stderrHtml = c.stderr
            ? `<pre class="insp-pre err">${esc(c.stderr)}</pre>`
            : "";
          const eventsHtml = item.matchedEvents.length
            ? item.matchedEvents
                .map((e) =>
                  renderEventCard(
                    rv,
                    e as unknown as Parameters<typeof renderEventCard>[1],
                  ),
                )
                .join("")
            : "";
          el.innerHTML = `<div class="insp-head">
            <span class="insp-title">${esc(rv.name)} · Watch check</span>
            ${badge}
            <span class="insp-meta">${esc(clock(c.at, currentNow))} (${esc(formatRelative(c.at, currentNow))}) · ${c.ms} ms</span>
            <span class="insp-acts">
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
          return;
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
            <p>${item.count} consecutive quiet watch checks found no new events. Press <kbd>RET</kbd> to zoom into 6h centered on this interval.</p>
          </div>`;
          return;
        }
        case "batch": {
          const all = [...item.waiting, ...item.pending];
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
              .map((e) =>
                renderEventCard(
                  rv,
                  e as unknown as Parameters<typeof renderEventCard>[1],
                ),
              )
              .join("")}
          </div>`;
          return;
        }
        case "pushed": {
          el.innerHTML = `<div class="insp-head">
            <span class="insp-title">${esc(rv.name)} · Pushed event</span>
            <span class="insp-pill norun">${item.silent ? "collected silently" : "inbox event"}</span>
            <span class="insp-meta">${esc(clock(item.at, currentNow))} (${esc(formatRelative(item.at, currentNow))})</span>
            <span class="insp-acts">${commonActs}</span>
          </div>
          <div class="insp-body">
            ${renderEventCard(
              rv,
              item.event as unknown as Parameters<typeof renderEventCard>[1],
            )}
          </div>`;
          return;
        }
        case "future": {
          const peers = collidingRoutines(currentLanes, lane.key, item.at);
          const kindLabel =
            item.futureKind === "deadline"
              ? "once deadline"
              : item.futureKind === "retry"
                ? "broken hourly retry"
                : item.futureKind === "cron"
                  ? "scheduled (cron)"
                  : "scheduled (interval)";
          const pillCls =
            item.futureKind === "retry" ? "bad" : item.held ? "warn" : "norun";
          const grace = item.graceMs
            ? ` · late grace ${shortSpan(item.graceMs)}`
            : "";
          const zone = rv.schedule?.zone ? ` (${rv.schedule.zone})` : "";
          el.innerHTML = `<div class="insp-head">
            <span class="insp-title">${esc(rv.name)} · ${esc(clock(item.at, currentNow))}${esc(zone)}</span>
            <span class="insp-pill ${pillCls}">${esc(kindLabel)}</span>
            <span class="insp-meta">${esc(formatRelative(item.at, currentNow))} · ${esc(item.label)}${esc(grace)}</span>
            <span class="insp-acts">
              <button type="button" class="insp-btn go" data-act="run-routine">Run early <kbd data-key="run-routine"></kbd></button>
              <button type="button" class="insp-btn" data-act="pause-routine">Pause / silent <kbd data-key="pause-routine"></kbd></button>
              <button type="button" class="insp-btn" data-act="change-routine">Edit schedule <kbd data-key="change-routine"></kbd></button>
              ${commonActs}
            </span>
          </div>
          <div class="insp-body">
            ${item.heldReason ? `<p class="insp-meta">Currently ${esc(item.heldReason)}.</p>` : ""}
            ${item.stepCount > 1 ? `<p class="insp-meta">Represents ${item.stepCount} interval ticks at this zoom level.</p>` : ""}
            ${peers.length ? `<p>Also scheduled near this time: <strong>${esc(peers.join(", "))}</strong>.</p>` : ""}
          </div>`;
        }
      }
    }

    function setZoom(zoom: ZoomLevel): void {
      kept.zoom = zoom;
      save();
      render();
      echo(`Timeline zoom: ${zoom}`, false, signal);
    }

    function panBy(dir: -1 | 1): void {
      const cfg = ZOOM_CONFIG[kept.zoom];
      kept.panMs += dir * Math.round(cfg.spanMs * 0.35);
      save();
      render();
    }

    function jumpNow(): void {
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
      render();
    }

    function zoomIntoCluster(item: TimelineItem): void {
      if (item.kind !== "cluster") return;
      kept.zoom = "6h";
      const cfg = ZOOM_CONFIG["6h"];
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
      let targetId = eventId;
      if (!targetId) {
        if (picked.item.kind === "check")
          targetId = picked.item.matchedEvents[0]?.id;
        else if (picked.item.kind === "batch")
          targetId = picked.item.waiting[0]?.id ?? picked.item.pending[0]?.id;
        else if (picked.item.kind === "pushed") targetId = picked.item.event.id;
      }
      if (!targetId) {
        echo("No event payload on this item", false, signal);
        return;
      }
      if (openedEventIds.delete(targetId)) {
        renderInspector();
        return;
      }
      openedEventIds.add(targetId);
      fetchEventLine(rv, targetId);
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
        const i = ZOOMS.indexOf(kept.zoom);
        if (i > 0) setZoom(ZOOMS[i - 1] as ZoomLevel);
      },
      "zoom-out": () => {
        const i = ZOOMS.indexOf(kept.zoom);
        if (i < ZOOMS.length - 1) setZoom(ZOOMS[i + 1] as ZoomLevel);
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
        else go(root, routineAddress(picked.lane.view));
      },
      "open-routine": withLane((rv) => go(root, routineAddress(rv))),
      "toggle-fold": () => toggleInspectorEvent(),
      "run-routine": withLane((rv) => runNow(rv, signal)),
      "pause-routine": withLane((rv) => pauseOrResume(rv, signal)),
      "change-routine": withLane((rv) => changeRoutine(rv, signal)),
      "talk-to-keeper": withLane((rv) => void talkToKeeper(root, rv, signal)),
      reload: () => void reloadRoutines(signal),
      quit: () => go(root, "/routines"),
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    const {
      bindKeys,
      moveSelection,
      select,
      showCommandKeys,
      updateSelection,
    } = registerKeys(
      root,
      {
        table: ROUTINES_TIMELINE,
        place: kept.laneKey
          ? { selected: kept.laneKey, scrollY: 0 }
          : start.place,
        run: RUN,
        items: "#lanes .tl-lane[data-key]",
        onSelect: (key) => {
          if (!key || key === kept.laneKey) return;
          kept.laneKey = key;
          const lane = currentLanes.find((l) => l.key === key);
          kept.itemId = lane
            ? (pickDefaultItem(lane, currentNow)?.id ?? null)
            : null;
          save();
          renderLanes(
            computeTicks(currentRangeStart, currentRangeEnd, kept.zoom),
          );
          renderInspector();
          updateSelection();
        },
      },
      signal,
    );
    bindKeys(savedKeys("routines-timeline"), savedKeys("palette"));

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

    lanesEl.addEventListener(
      "click",
      (e) => {
        const target = e.target as Element;
        const mark = target.closest<HTMLElement>("[data-item]");
        if (mark?.dataset.item && mark.dataset.lane) {
          kept.laneKey = mark.dataset.lane;
          kept.itemId = mark.dataset.item;
          save();
          select(kept.laneKey);
          renderLanes(
            computeTicks(currentRangeStart, currentRangeEnd, kept.zoom),
          );
          renderInspector();
          updateSelection();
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
        if (mark?.dataset.item) {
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

    // Crosshair scrubber + hover tooltip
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
      const at =
        currentRangeStart + frac * (currentRangeEnd - currentRangeStart);
      scrubTag.textContent = clock(at, currentNow);
      scrubTag.style.left = `${pct}%`;
      scrubTag.classList.add("on");
      for (const l of lanesEl.querySelectorAll<HTMLElement>(".scrub-line")) {
        l.style.left = `${pct}%`;
        l.classList.add("on");
      }
    };

    let drag: {
      startX: number;
      startPan: number;
      width: number;
      moved: boolean;
    } | null = null;

    lanesEl.addEventListener(
      "pointerdown",
      (e) => {
        if (e.button !== 0) return;
        const target = e.target as Element;
        if (target.closest("[data-item]") || target.closest(".lane-label"))
          return;
        const track = target.closest<HTMLElement>(".lane-track");
        if (!track) return;
        const width = track.getBoundingClientRect().width;
        if (width <= 0) return;
        drag = {
          startX: e.clientX,
          startPan: kept.panMs,
          width,
          moved: false,
        };
        track.classList.add("dragging");
        track.setPointerCapture(e.pointerId);
      },
      { signal },
    );

    lanesEl.addEventListener(
      "pointermove",
      (e) => {
        if (drag) {
          const dx = e.clientX - drag.startX;
          if (Math.abs(dx) > 3) drag.moved = true;
          if (drag.moved) {
            const cfg = ZOOM_CONFIG[kept.zoom];
            kept.panMs =
              drag.startPan - Math.round((dx / drag.width) * cfg.spanMs);
            render();
          }
          return;
        }
        const target = e.target as Element;
        if (target.closest(".lane-track")) updateScrub(e.clientX);
        else updateScrub(null);

        const mark = target.closest<HTMLElement>("[data-tip]");
        if (mark?.dataset.tip) {
          tipEl.textContent = mark.dataset.tip;
          tipEl.classList.add("on");
          const x = Math.min(window.innerWidth - 350, e.clientX + 12);
          const y = Math.max(8, e.clientY - 34);
          tipEl.style.left = `${Math.max(8, x)}px`;
          tipEl.style.top = `${y}px`;
        } else {
          tipEl.classList.remove("on");
        }
      },
      { signal },
    );

    const endDrag = () => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      for (const t of lanesEl.querySelectorAll(".lane-track.dragging"))
        t.classList.remove("dragging");
      if (moved) save();
    };
    lanesEl.addEventListener("pointerup", endDrag, { signal });
    lanesEl.addEventListener("pointercancel", endDrag, { signal });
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

    // Shift+wheel or horizontal trackpad swipe pans time
    lanesEl.addEventListener(
      "wheel",
      (e) => {
        const delta =
          Math.abs(e.deltaX) > Math.abs(e.deltaY)
            ? e.deltaX
            : e.shiftKey
              ? e.deltaY
              : 0;
        if (!delta) return;
        e.preventDefault();
        const cfg = ZOOM_CONFIG[kept.zoom];
        kept.panMs += Math.round((delta / 600) * cfg.spanMs);
        save();
        render();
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
        else if (act === "change-routine") changeRoutine(lane.view, signal);
        else if (act === "talk-to-keeper")
          void talkToKeeper(root, lane.view, signal);
      },
      { signal },
    );

    const timer = setInterval(() => render(), TICK_MS);
    signal.addEventListener("abort", () => clearInterval(timer), {
      once: true,
    });

    const hooks = {
      changed(change?: Change) {
        if (change?.type === "routines") render();
        if (change?.type === "config")
          bindKeys(
            change.config.keys["routines-timeline"],
            change.config.keys.palette,
          );
      },
      render,
    };
    views.add(hooks);
    signal.addEventListener("abort", () => views.delete(hooks));
    render();

    return {
      snapshot: () => ({ ...kept }),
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
