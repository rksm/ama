// The internal status and logs page, the frame's buffer at /status (frame.ts,
// STATUS.org). Shows dashboard servers, remote machines & SSH watches,
// connected Ama apps & browser pages, internal server subsystems + live-change
// history, and open/closed runners, with live SSE updates (/api/status/events),
// operational controls (with confirmation dialogs on disruptive actions), and a
// docked LogViewer (side-by-side on wide windows, stacked on narrow windows).

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type HealthIssue,
  METRICS_RANGES,
  type MetricsRange,
  type StatusClientInfo,
  type StatusMachineInfo,
  type StatusMetricEvent,
  type StatusMetricsSnapshot,
  type StatusRoutinesInfo,
  type StatusRunnerInfo,
  type StatusRunnersPage,
  type StatusServerInfo,
  type StatusSnapshot,
  type StatusSubsystemInfo,
} from "../shared/status.ts";
import { age, shortAge } from "../view/view.ts";
import {
  type LogLinkSpec,
  logBufferPath,
  logLink,
  logOfLink,
  logTargetLabel,
} from "./agent-links.ts";
import {
  type BufferHandle,
  displayOtherWindow,
  followLink,
  go,
  openAllNotes,
  openAllPins,
  remember,
  updateStatusIssues,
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
import { keyName, STATUS } from "./keys.ts";
import { openActions } from "./palette.ts";
import { savedKeys } from "./start.ts";
import {
  appendLiveMetricPoint,
  buildMetricCharts,
  clampExpandedAspect,
  createMetricsTooltip,
  formatPct,
  MACHINE_COLORS,
  machineCapacity,
  renderCapacityCardHtml,
  renderExpandedMetricChart,
  renderMetricCharts,
  sortMachinesOnlineFirst,
  stepMachineFilter,
  stepMetricsRange,
} from "./status-charts.ts";
import {
  buildClosedRunnersUrl,
  formatBytes,
  formatCpu,
  formatLoad,
  hasTransientIssues,
  markdownLinkForLog,
  matchesComponentFilter,
  shortCommit,
  statusRowKey,
  worstIssueSeverity,
} from "./status-helpers.ts";
import {
  createLogViewer,
  type LogViewerHandle,
  type LogViewerState,
} from "./status-log.ts";

const CLOSED_PAGE_LIMIT = 50;
const MIN_SPLIT = 0.28;
const MAX_SPLIT = 0.72;
const RANGE_SPAN_MS: Record<MetricsRange, number> = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "6h": 6 * 60 * 60_000,
  "24h": 24 * 60 * 60_000,
  "7d": 7 * 24 * 60 * 60_000,
};

function isValidMetricsRange(v: unknown): v is MetricsRange {
  return (
    typeof v === "string" && (METRICS_RANGES as readonly string[]).includes(v)
  );
}

// ---------------------------------------------------------------------------
// Saved per-view reload state

interface SavedStatusView {
  selectedKey?: string;
  openLogLink?: string | null;
  focusPane?: "list" | "log";
  machineFilter?: string;
  search?: string;
  showAllClosed?: boolean;
  splitRatio?: number;
  ledgerScrollTop?: number;
  viewerState?: LogViewerState;
  metricsRange?: MetricsRange;
  metricsCollapsed?: boolean;
  loadPerCore?: boolean;
  expandedChartId?: string | null;
}

interface ConfirmSpec {
  title: string;
  detail: string;
  confirmLabel: string;
  run: () => Promise<void>;
}

interface OpenTarget {
  label: string;
  detail?: string;
  text: string;
  open: () => void;
  openOther?: () => void;
}

interface RowTarget {
  key: string;
  spec: LogLinkSpec;
  title: string;
  running: boolean;
  unitErrors?: number;
  restart?: ConfirmSpec;
  /** Primary targets shown before the generic log-in-other-window entry. */
  primaryOpenTargets?: OpenTarget[];
  /** Additional targets shown after the generic log-in-other-window entry. */
  openTargets: OpenTarget[];
}

// ---------------------------------------------------------------------------
// Markup

const MARKUP = `
<header class="top">
  <nav class="mode-line" aria-label="Status">
    <span class="zone">
      <a href="/" class="segment back" title="All agents (q)">◀ <span class="roomy">All agents</span></a>
      <h1 class="segment title">Status</h1>
      <span class="segment commit-pill" id="live-commit" hidden></span>
      <button type="button" class="segment issues-pill" id="issues-pill" hidden></button>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment warn-btn" id="live-undo-btn" hidden title="Undo the last live apply">Live undo</button>
      <button type="button" class="segment" id="refresh-btn" data-command="reload" title="Refresh status now (g)">Refresh <kbd data-key="reload"></kbd></button>
    </span>
  </nav>
  <section class="issues-strip" id="issues-strip" aria-label="Active health issues" hidden>
    <div class="issues-list" id="issues-list"></div>
    <div class="issues-actions">
      <button type="button" class="status-btn ack-btn" id="ack-issues-btn" data-command="ack-issues" hidden title="Acknowledge transient errors (a)"><span id="ack-issues-label">Ack transient</span> <kbd data-key="ack-issues"></kbd></button>
      <button type="button" class="status-btn ack-btn" id="dismiss-all-btn" hidden title="Dismiss all active issues">Dismiss all</button>
    </div>
  </section>
  <search class="chip-line">
    <div class="machine-chips" id="machine-chips" role="group" aria-label="Machine filter"></div>
    <div class="status-controls">
      <input type="search" id="status-search" class="status-search" placeholder="Filter components… (/)" aria-label="Filter components" />
      <button type="button" class="status-btn" id="toggle-closed-btn" aria-pressed="false" title="Show all closed runners (t c)">Show all closed</button>
    </div>
  </search>
</header>
<div class="status-layout" id="status-layout">
  <main class="status-ledger" id="status-ledger">
    <p id="status-notice" class="notice" role="status"></p>
    <section class="status-section status-metrics" id="status-metrics" aria-label="System metrics">
      <div class="section metrics-head">
        <button type="button" class="metrics-fold" id="metrics-fold" aria-expanded="true" title="Toggle system metrics (TAB or t m)">▾ System Metrics</button>
        <span class="what" id="metrics-summary"></span>
        <span class="metrics-keys-hint" aria-hidden="true">←/→ machine · 0 all · m pick · 1–5 range · TAB fold</span>
        <div class="metrics-ranges" id="metrics-ranges" role="group" aria-label="Time range">
          <button type="button" class="range-btn" data-range="15m" aria-pressed="false" title="Last 15 minutes (1)">15m</button>
          <button type="button" class="range-btn" data-range="1h" aria-pressed="true" title="Last 1 hour (2)">1h</button>
          <button type="button" class="range-btn" data-range="6h" aria-pressed="false" title="Last 6 hours (3)">6h</button>
          <button type="button" class="range-btn" data-range="24h" aria-pressed="false" title="Last 24 hours (4)">24h</button>
          <button type="button" class="range-btn" data-range="7d" aria-pressed="false" title="Last 7 days (5)">7d</button>
        </div>
      </div>
      <div class="metrics-body" id="metrics-body">
        <div class="cap-grid" id="metrics-cards"></div>
        <div class="metrics-legend" id="metrics-legend" hidden></div>
        <div class="charts-grid" id="metrics-grid"></div>
      </div>
    </section>
    <div id="status-sections"></div>
  </main>
  <div class="status-splitter" id="status-splitter" role="separator" aria-orientation="vertical" aria-label="Resize log pane" hidden></div>
  <aside class="status-detail" id="status-detail" aria-label="Log viewer" hidden></aside>
</div>
<section class="chart-expand-overlay" id="chart-expand-overlay" role="dialog" aria-modal="true" aria-label="Expanded system metric chart" hidden>
  <header class="chart-expand-head">
    <div class="chart-expand-tabs" id="chart-expand-tabs" role="tablist" aria-label="Metric charts"></div>
    <span class="chart-expand-sub" id="chart-expand-sub"></span>
    <div class="chart-expand-actions">
      <button type="button" class="chart-toggle" id="chart-expand-load-toggle" data-act="toggle-load-mode" aria-pressed="true" hidden>Per core</button>
      <div class="metrics-ranges" id="chart-expand-ranges" role="group" aria-label="Time range">
        <button type="button" class="range-btn" data-range="15m" aria-pressed="false" title="Last 15 minutes (1)">15m</button>
        <button type="button" class="range-btn" data-range="1h" aria-pressed="true" title="Last 1 hour (2)">1h</button>
        <button type="button" class="range-btn" data-range="6h" aria-pressed="false" title="Last 6 hours (3)">6h</button>
        <button type="button" class="range-btn" data-range="24h" aria-pressed="false" title="Last 24 hours (4)">24h</button>
        <button type="button" class="range-btn" data-range="7d" aria-pressed="false" title="Last 7 days (5)">7d</button>
      </div>
      <button type="button" class="status-btn chart-expand-close" id="chart-expand-close" data-act="close-expand" title="Close expanded chart (ESC or q)" aria-label="Close expanded chart">×</button>
    </div>
  </header>
  <div class="metrics-legend chart-expand-legend" id="chart-expand-legend" hidden></div>
  <div class="chart-expand-body" id="chart-expand-body"></div>
</section>
<dialog class="modal confirm" id="status-confirm" aria-labelledby="confirm-title">
  <form method="dialog">
    <strong id="confirm-title"></strong>
    <p id="confirm-detail" class="muted"></p>
    <div class="panel-row">
      <button type="submit" value="cancel" autofocus>Cancel</button>
      <button type="submit" id="confirm-ok" class="danger" value="confirm">Confirm</button>
    </div>
  </form>
</dialog>`;

// ---------------------------------------------------------------------------
// Buffer module (openStatus)

export function openStatus(
  _address: URL,
  bufferSignal: AbortSignal,
  _saved: unknown,
): BufferHandle {
  // Buffer-shared live snapshot and SSE stream. Per-view UI state (selection,
  // open log pane, filter, search, split ratio, scroll) lives inside view().
  let snapshot: StatusSnapshot | null = null;
  let loadError = "";
  /** Monotonic counter bumped on every SSE push or Ack so stale GETs never win. */
  let liveEpoch = 0;

  const views = new Set<{
    render(): void;
    changed(change?: Change): void;
    onMetric(ev: StatusMetricEvent): void;
  }>();
  const updateAll = () => {
    for (const v of views) v.render();
  };

  function applySnapshot(next: StatusSnapshot): void {
    snapshot = next;
    loadError = "";
    updateStatusIssues(next.issues);
    updateAll();
  }

  async function fetchSnapshot(manual = false): Promise<void> {
    const startedEpoch = liveEpoch;
    try {
      const res = await fetch("/api/status", { signal: bufferSignal });
      const body = (await res.json().catch(() => undefined)) as
        | (StatusSnapshot & { error?: string })
        | undefined;
      if (bufferSignal.aborted) return;
      if (!res.ok || !body) {
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      // Drop a GET if a newer SSE snapshot or Ack landed while it was in flight.
      if (liveEpoch === startedEpoch) applySnapshot(body);
      if (manual) echo("Status refreshed");
    } catch (err) {
      if (bufferSignal.aborted) return;
      loadError = errorMessage(err);
      updateAll();
      if (manual) echo(`Refresh failed: ${loadError}`);
    }
  }

  // Subscribe to /api/status/events ONLY while the /status buffer is mounted.
  // Aborting bufferSignal closes the stream so server OS metrics polling stops.
  let events: EventSource | null = null;
  function connectEvents(): void {
    if (bufferSignal.aborted) return;
    events?.close();
    const es = new EventSource("/api/status/events");
    events = es;
    es.addEventListener("snapshot", (ev) => {
      if (events !== es || bufferSignal.aborted) return;
      try {
        const next = JSON.parse(
          (ev as MessageEvent<string>).data,
        ) as StatusSnapshot;
        liveEpoch++;
        applySnapshot(next);
      } catch {
        // Ignore malformed snapshot.
      }
    });
    es.addEventListener("issues", (ev) => {
      if (events !== es || bufferSignal.aborted) return;
      try {
        const next = JSON.parse((ev as MessageEvent<string>).data) as {
          issues?: HealthIssue[];
          ackedAt?: number;
        };
        if (Array.isArray(next.issues)) {
          liveEpoch++;
          updateStatusIssues(next.issues);
          if (snapshot) {
            snapshot = {
              ...snapshot,
              issues: next.issues,
              ackedAt: next.ackedAt ?? snapshot.ackedAt,
            };
            updateAll();
          }
        }
      } catch {
        // Ignore malformed issues payload.
      }
    });
    es.addEventListener("metric", (ev) => {
      if (events !== es || bufferSignal.aborted) return;
      try {
        const next = JSON.parse(
          (ev as MessageEvent<string>).data,
        ) as StatusMetricEvent;
        if (next && typeof next.machine === "string" && next.sample) {
          for (const v of views) v.onMetric(next);
        }
      } catch {
        // Ignore malformed metric event.
      }
    });
  }

  bufferSignal.addEventListener(
    "abort",
    () => {
      events?.close();
      events = null;
    },
    { once: true },
  );

  void fetchSnapshot();
  connectEvents();

  // -------------------------------------------------------------------------
  // Operational action helpers

  async function postAction(
    url: string,
    body: unknown,
    successMsg: string,
    signal: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      const reply = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!res.ok) {
        throw new Error(
          typeof reply.error === "string" ? reply.error : `HTTP ${res.status}`,
        );
      }
      const detail =
        typeof reply.detail === "string" && reply.detail
          ? ` (${reply.detail})`
          : "";
      echo(`${successMsg}${detail}`);
      return reply;
    } catch (err) {
      if (!signal.aborted) echo(`Action failed: ${errorMessage(err)}`);
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // View (each window showing /status keeps its own filter, pane, & scroll)

  function view(
    root: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): ViewHandle {
    root.classList.add("status-page");
    root.innerHTML = MARKUP;
    bindReferences(root);

    const rawSaved = start.saved ?? start.memory;
    const savedView =
      rawSaved && typeof rawSaved === "object"
        ? (rawSaved as SavedStatusView)
        : {};

    let machineFilter = savedView.machineFilter ?? "all";
    let search = savedView.search ?? "";
    let showAllClosed = Boolean(savedView.showAllClosed);
    let closedPage: StatusRunnersPage | null = null;
    let loadingClosed = false;
    let closedError = "";
    let openLogLink: string | null = savedView.openLogLink ?? null;
    const initialFocusPane: "list" | "log" =
      savedView.focusPane === "log" ? "log" : "list";
    let splitRatio =
      typeof savedView.splitRatio === "number" &&
      savedView.splitRatio >= MIN_SPLIT &&
      savedView.splitRatio <= MAX_SPLIT
        ? savedView.splitRatio
        : 0.48;
    let viewerState: LogViewerState = savedView.viewerState ?? {};
    let metricsRange: MetricsRange = isValidMetricsRange(savedView.metricsRange)
      ? savedView.metricsRange
      : "1h";
    let metricsCollapsed = Boolean(savedView.metricsCollapsed);
    let loadPerCore = savedView.loadPerCore !== false;
    let expandedChartId: string | null =
      typeof savedView.expandedChartId === "string" &&
      savedView.expandedChartId.length > 0
        ? savedView.expandedChartId
        : null;
    let expandedAspectRatio: number | null = null;
    let metricsData: StatusMetricsSnapshot | null = null;
    let metricsLoading = false;
    let metricsError = "";
    let metricsController: AbortController | null = null;
    let metricsChartAbort: AbortController | null = null;
    let metricsHovering = false;
    let metricsDirtyWhileHovering = false;
    let metricsRenderTimer: ReturnType<typeof setTimeout> | null = null;
    let closedController: AbortController | null = null;

    const find = <T extends HTMLElement>(id: string) =>
      root.querySelector(`#${CSS.escape(id)}`) as T;

    const commitEl = find<HTMLElement>("live-commit");
    const issuesPill = find<HTMLButtonElement>("issues-pill");
    const liveUndoBtn = find<HTMLButtonElement>("live-undo-btn");
    const issuesStrip = find<HTMLElement>("issues-strip");
    const issuesList = find<HTMLElement>("issues-list");
    const ackBtn = find<HTMLButtonElement>("ack-issues-btn");
    const ackLabel = find<HTMLElement>("ack-issues-label");
    const dismissAllBtn = find<HTMLButtonElement>("dismiss-all-btn");
    const machineChips = find<HTMLElement>("machine-chips");
    const searchInput = find<HTMLInputElement>("status-search");
    const toggleClosedBtn = find<HTMLButtonElement>("toggle-closed-btn");
    const layoutEl = find<HTMLElement>("status-layout");
    const ledgerEl = find<HTMLElement>("status-ledger");
    const noticeEl = find<HTMLElement>("status-notice");
    const metricsFoldBtn = find<HTMLButtonElement>("metrics-fold");
    const metricsSummaryEl = find<HTMLElement>("metrics-summary");
    const metricsRangesEl = find<HTMLElement>("metrics-ranges");
    const metricsBodyEl = find<HTMLElement>("metrics-body");
    const metricsCardsEl = find<HTMLElement>("metrics-cards");
    const metricsLegendEl = find<HTMLElement>("metrics-legend");
    const metricsGridEl = find<HTMLElement>("metrics-grid");
    const chartExpandOverlayEl = find<HTMLElement>("chart-expand-overlay");
    const chartExpandTabsEl = find<HTMLElement>("chart-expand-tabs");
    const chartExpandSubEl = find<HTMLElement>("chart-expand-sub");
    const chartExpandLoadToggle = find<HTMLButtonElement>(
      "chart-expand-load-toggle",
    );
    const chartExpandRangesEl = find<HTMLElement>("chart-expand-ranges");
    const chartExpandLegendEl = find<HTMLElement>("chart-expand-legend");
    const chartExpandBodyEl = find<HTMLElement>("chart-expand-body");
    const sectionsEl = find<HTMLElement>("status-sections");
    const splitterEl = find<HTMLElement>("status-splitter");
    const detailEl = find<HTMLElement>("status-detail");
    const confirmDialog = find<HTMLDialogElement>("status-confirm");
    const confirmTitle = find<HTMLElement>("confirm-title");
    const confirmDetail = find<HTMLElement>("confirm-detail");
    const confirmOk = find<HTMLButtonElement>("confirm-ok");
    const metricsTip = createMetricsTooltip(root);

    searchInput.value = search;
    layoutEl.style.setProperty("--split", `${Math.round(splitRatio * 100)}%`);

    let viewer: LogViewerHandle | null = null;
    let rowTargets = new Map<string, RowTarget>();
    let pendingSelectedKey: string | null =
      savedView.selectedKey ?? start.place?.selected ?? null;
    let pendingScrollTop: number | null =
      typeof savedView.ledgerScrollTop === "number"
        ? savedView.ledgerScrollTop
        : null;
    let cancelOpenConfirm: (() => void) | null = null;
    let searchTimer: ReturnType<typeof setTimeout> | undefined;
    let ledgerScrollTimer: ReturnType<typeof setTimeout> | null = null;
    let viewReady = false;

    signal.addEventListener("abort", () => {
      clearTimeout(searchTimer);
      if (ledgerScrollTimer !== null) {
        clearTimeout(ledgerScrollTimer);
        ledgerScrollTimer = null;
      }
      if (metricsRenderTimer !== null) {
        clearTimeout(metricsRenderTimer);
        metricsRenderTimer = null;
      }
      metricsController?.abort();
      metricsChartAbort?.abort();
      metricsTip.destroy();
      closedController?.abort();
      viewer?.destroy();
      viewer = null;
      cancelOpenConfirm?.();
      cancelOpenConfirm = null;
      if (confirmDialog.open) confirmDialog.close("cancel");
    });

    async function fetchMetrics(): Promise<void> {
      metricsController?.abort();
      const controller = new AbortController();
      metricsController = controller;
      metricsLoading = true;
      metricsError = "";
      renderMetrics();
      try {
        const res = await fetch(
          `/api/status/metrics?range=${encodeURIComponent(metricsRange)}`,
          { signal: controller.signal },
        );
        const body = (await res.json().catch(() => undefined)) as
          | (StatusMetricsSnapshot & { error?: string })
          | undefined;
        if (controller.signal.aborted || signal.aborted) return;
        if (!res.ok || !body) {
          throw new Error(body?.error ?? `HTTP ${res.status}`);
        }
        metricsData = body;
        metricsLoading = false;
        renderMetrics();
      } catch (err) {
        if (controller.signal.aborted || signal.aborted) return;
        metricsLoading = false;
        metricsError = errorMessage(err);
        renderMetrics();
      }
    }

    function scheduleMetricsRender(): void {
      if (signal.aborted) return;
      if (metricsHovering) {
        metricsDirtyWhileHovering = true;
        return;
      }
      if (metricsRenderTimer !== null) return;
      metricsRenderTimer = setTimeout(() => {
        metricsRenderTimer = null;
        if (!signal.aborted) renderMetrics();
      }, 250);
    }

    function handleMetricEvent(ev: StatusMetricEvent): void {
      if (!metricsData) return;
      const spanMs = RANGE_SPAN_MS[metricsData.range];
      const stepMs = metricsData.stepMs;
      let found = false;
      const nextMachines = metricsData.machines.map((m) => {
        if (m.id !== ev.machine && m.label !== ev.label) return m;
        found = true;
        const updated = appendLiveMetricPoint(m, ev.sample, spanMs, stepMs);
        return {
          ...updated,
          online: ev.online,
          platform: ev.platform ?? updated.platform,
          openAgents: ev.openAgents,
          workingAgents: ev.workingAgents,
        };
      });
      if (!found) {
        const bucketAt = Math.floor(ev.sample.at / stepMs) * stepMs;
        nextMachines.push({
          id: ev.machine,
          label: ev.label,
          local: false,
          online: ev.online,
          platform: ev.platform,
          cpus: ev.sample.cpus,
          openAgents: ev.openAgents,
          workingAgents: ev.workingAgents,
          latest: ev.sample,
          points: [{ ...ev.sample, at: bucketAt }],
        });
      }
      const nextTo = Math.max(metricsData.to, ev.sample.at);
      metricsData = {
        ...metricsData,
        generatedAt: nextTo,
        to: nextTo,
        from: nextTo - spanMs,
        machines: nextMachines,
      };
      scheduleMetricsRender();
    }

    function openExpandedChart(chartId: string): void {
      if (expandedChartId === null || expandedAspectRatio === null) {
        const sourceSvg =
          metricsGridEl.querySelector<SVGSVGElement>(
            `.chart-card[data-chart="${CSS.escape(chartId)}"] svg.m-chart`,
          ) ?? metricsGridEl.querySelector<SVGSVGElement>("svg.m-chart");
        if (sourceSvg) {
          const rect = sourceSvg.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            expandedAspectRatio = clampExpandedAspect(rect.width / rect.height);
          }
        }
      }
      expandedChartId = chartId;
      metricsHovering = false;
      metricsDirtyWhileHovering = false;
      metricsTip.hide();
      persistView();
      renderMetrics();
    }

    function closeExpandedChart(): void {
      if (expandedChartId === null) return;
      expandedChartId = null;
      expandedAspectRatio = null;
      metricsHovering = false;
      metricsDirtyWhileHovering = false;
      metricsTip.hide();
      chartExpandOverlayEl.hidden = true;
      chartExpandBodyEl.replaceChildren();
      persistView();
      renderMetrics();
    }

    function renderMetrics(): void {
      const prevScrollTop = ledgerEl.scrollTop;
      metricsFoldBtn.setAttribute("aria-expanded", String(!metricsCollapsed));
      metricsFoldBtn.textContent = `${metricsCollapsed ? "▸" : "▾"} System Metrics`;
      metricsBodyEl.hidden = metricsCollapsed;

      for (const container of [metricsRangesEl, chartExpandRangesEl]) {
        for (const btn of container.querySelectorAll<HTMLButtonElement>(
          "button[data-range]",
        )) {
          btn.setAttribute(
            "aria-pressed",
            String(btn.dataset.range === metricsRange),
          );
        }
      }

      if (!metricsData) {
        metricsSummaryEl.textContent = metricsError
          ? `error: ${metricsError}`
          : metricsLoading
            ? "loading…"
            : "";
        if (!metricsCollapsed) {
          metricsCardsEl.innerHTML = "";
          metricsLegendEl.hidden = true;
          metricsGridEl.innerHTML = metricsError
            ? `<p class="empty-sec">Could not load system metrics: ${esc(metricsError)}</p>`
            : `<p class="empty-sec">Loading machine metrics…</p>`;
        }
        if (expandedChartId !== null) {
          chartExpandOverlayEl.hidden = false;
          chartExpandBodyEl.innerHTML = metricsError
            ? `<p class="empty-sec">Could not load system metrics: ${esc(metricsError)}</p>`
            : `<p class="empty-sec">Loading machine metrics…</p>`;
        } else {
          chartExpandOverlayEl.hidden = true;
        }
        return;
      }

      const allMachines = metricsData.machines;
      const onlineCount = allMachines.filter((m) => m.online).length;
      const totalWorking = allMachines.reduce(
        (sum, m) => sum + (m.online ? m.workingAgents : 0),
        0,
      );
      const totalOpen = allMachines.reduce(
        (sum, m) => sum + (m.online ? m.openAgents : 0),
        0,
      );
      metricsSummaryEl.textContent = `${onlineCount}/${allMachines.length} online · ${totalWorking}/${totalOpen} agents working`;

      // Stable color per machine across filter changes.
      const colorById = new Map<string, string>();
      allMachines.forEach((m, idx) => {
        colorById.set(
          m.id,
          MACHINE_COLORS[idx % MACHINE_COLORS.length] as string,
        );
      });
      const colorOf = (id: string) => colorById.get(id) ?? MACHINE_COLORS[0];

      const visibleMachines =
        machineFilter === "all"
          ? allMachines.filter((m) => m.online || m.points.length > 0)
          : allMachines.filter(
              (m) => m.label === machineFilter || m.id === machineFilter,
            );

      const renderLegendHtml = (): { hidden: boolean; html: string } => {
        if (visibleMachines.length > 1) {
          return {
            hidden: false,
            html: visibleMachines
              .map(
                (m) => `
            <button type="button" class="m-leg-btn${!m.online ? " is-off" : ""}" data-act="filter-machine" data-machine="${esc(m.label)}" title="Filter charts to ${esc(m.label)}">
              <i class="swatch" style="--c:${colorOf(m.id)}"></i>
              <span>${esc(m.label)}</span>
            </button>`,
              )
              .join(""),
          };
        }
        if (machineFilter !== "all") {
          const singleLabel = visibleMachines[0]?.label ?? machineFilter;
          return {
            hidden: false,
            html: `
          <span class="m-leg-single">Showing <strong>${esc(singleLabel)}</strong></span>
          <button type="button" class="status-btn" data-act="filter-machine" data-machine="all">Show all machines</button>`,
          };
        }
        return { hidden: true, html: "" };
      };

      const legend = renderLegendHtml();
      const specs = buildMetricCharts(visibleMachines, colorOf, {
        loadPerCore,
      });
      const meta = {
        from: metricsData.from,
        to: metricsData.to,
        stepMs: metricsData.stepMs,
        range: metricsData.range,
      };
      const onHoverChange = (hovering: boolean) => {
        metricsHovering = hovering;
        if (!hovering && metricsDirtyWhileHovering) {
          metricsDirtyWhileHovering = false;
          scheduleMetricsRender();
        }
      };

      metricsChartAbort?.abort();
      metricsChartAbort = new AbortController();
      const chartSignal = AbortSignal.any([signal, metricsChartAbort.signal]);

      // Window-filling expanded chart view
      const expandedSpec =
        expandedChartId !== null
          ? (specs.find((s) => s.id === expandedChartId) ?? null)
          : null;
      if (expandedSpec) {
        const shortTitles: Record<string, string> = {
          cpu: "CPU",
          load: "Load",
          mem: "Memory",
          net: "Network",
          "disk-io": "Disk I/O",
          disk: "Disk",
        };
        chartExpandTabsEl.innerHTML = specs
          .map(
            (s) =>
              `<button type="button" class="expand-tab" role="tab" data-act="expand-chart" data-chart="${esc(s.id)}" aria-selected="${s.id === expandedSpec.id}">${esc(shortTitles[s.id] ?? s.title)}</button>`,
          )
          .join("");
        chartExpandSubEl.textContent = expandedSpec.subtitle ?? "";
        if (expandedSpec.toggle) {
          chartExpandLoadToggle.hidden = false;
          chartExpandLoadToggle.textContent = expandedSpec.toggle.label;
          chartExpandLoadToggle.setAttribute(
            "aria-pressed",
            String(expandedSpec.toggle.active),
          );
        } else {
          chartExpandLoadToggle.hidden = true;
        }
        chartExpandLegendEl.hidden = legend.hidden;
        chartExpandLegendEl.innerHTML = legend.html;
        // Reveal overlay before measuring body width & height.
        chartExpandOverlayEl.hidden = false;
        renderExpandedMetricChart(
          chartExpandBodyEl,
          expandedSpec,
          { ...meta, aspectRatio: expandedAspectRatio ?? undefined },
          metricsTip,
          chartSignal,
          onHoverChange,
        );
        return;
      }

      if (expandedChartId !== null) {
        expandedChartId = null;
      }
      chartExpandOverlayEl.hidden = true;

      if (metricsCollapsed) return;

      // Capacity cards: online machines first (matching machine chips & ←/→ stepping).
      const sortedForCards = sortMachinesOnlineFirst(allMachines);
      metricsCardsEl.innerHTML = sortedForCards
        .map((m) =>
          renderCapacityCardHtml(
            m,
            colorOf(m.id),
            machineFilter !== "all" &&
              (machineFilter === m.label || machineFilter === m.id),
          ),
        )
        .join("");

      metricsLegendEl.hidden = legend.hidden;
      metricsLegendEl.innerHTML = legend.html;

      renderMetricCharts(
        metricsGridEl,
        specs,
        meta,
        metricsTip,
        chartSignal,
        onHoverChange,
      );
      if (pendingScrollTop === null && ledgerEl.scrollTop !== prevScrollTop) {
        ledgerEl.scrollTop = prevScrollTop;
      }
    }

    async function fetchClosedRunners(append = false): Promise<void> {
      closedController?.abort();
      const controller = new AbortController();
      closedController = controller;
      loadingClosed = true;
      closedError = "";
      const offset = append && closedPage ? closedPage.runners.length : 0;
      render();
      try {
        const url = buildClosedRunnersUrl({
          machine: machineFilter,
          q: search,
          limit: CLOSED_PAGE_LIMIT,
          offset,
        });
        const res = await fetch(url, { signal: controller.signal });
        const body = (await res.json().catch(() => undefined)) as
          | (StatusRunnersPage & { error?: string })
          | undefined;
        if (controller.signal.aborted || signal.aborted) return;
        if (!res.ok || !body) {
          throw new Error(body?.error ?? `HTTP ${res.status}`);
        }
        closedPage =
          append && closedPage
            ? {
                ...body,
                runners: [...closedPage.runners, ...body.runners],
              }
            : body;
        loadingClosed = false;
        render();
      } catch (err) {
        if (controller.signal.aborted || signal.aborted) return;
        loadingClosed = false;
        closedError = errorMessage(err);
        render();
      }
    }

    function askConfirm(opts: ConfirmSpec): void {
      if (confirmDialog.open) return;
      // Capture per-opening state and settle synchronously on confirm/cancel so
      // a queued `close` event from an earlier opening can never drop or
      // hijack a later opening (AGENTS.md, Lessons).
      let settled = false;
      const form = confirmDialog.querySelector("form");
      const settle = (confirmed: boolean) => {
        if (settled) return;
        settled = true;
        cancelOpenConfirm = null;
        confirmDialog.removeEventListener("keydown", onKey);
        confirmDialog.removeEventListener("close", onClose);
        form?.removeEventListener("submit", onSubmit);
        if (confirmed) void opts.run();
      };
      const onKey = (e: KeyboardEvent) => {
        const key = keyName(e);
        if (key === "y") {
          e.preventDefault();
          e.stopPropagation();
          settle(true);
          confirmDialog.close("confirm");
        } else if (key === "n" || key === "C-g") {
          e.preventDefault();
          e.stopPropagation();
          settle(false);
          confirmDialog.close("cancel");
        }
      };
      const onSubmit = (e: SubmitEvent) => {
        settle(e.submitter === confirmOk);
      };
      const onClose = () => {
        if (confirmDialog.open) return;
        settle(confirmDialog.returnValue === "confirm");
      };
      cancelOpenConfirm = () => settle(false);
      confirmDialog.addEventListener("keydown", onKey);
      confirmDialog.addEventListener("close", onClose);
      form?.addEventListener("submit", onSubmit);
      confirmTitle.textContent = opts.title;
      confirmDetail.textContent = opts.detail;
      confirmOk.textContent = opts.confirmLabel;
      confirmDialog.returnValue = "";
      confirmDialog.showModal();
    }

    let focusPane: "list" | "log" = "list";

    function currentViewState(): SavedStatusView {
      const selectedKey =
        (viewReady ? selectedItem()?.key : undefined) ??
        pendingSelectedKey ??
        undefined;
      return {
        selectedKey,
        openLogLink,
        focusPane,
        machineFilter,
        search,
        showAllClosed,
        splitRatio,
        ledgerScrollTop: pendingScrollTop ?? ledgerEl.scrollTop,
        viewerState: viewer ? viewer.state() : viewerState,
        metricsRange,
        metricsCollapsed,
        loadPerCore,
        expandedChartId,
      };
    }

    function persistView(): void {
      if (!viewReady || signal.aborted) return;
      remember(root, currentViewState());
    }

    function scheduleLedgerScrollPersist(): void {
      if (!viewReady || signal.aborted) return;
      if (ledgerScrollTimer !== null) clearTimeout(ledgerScrollTimer);
      ledgerScrollTimer = setTimeout(() => {
        ledgerScrollTimer = null;
        persistView();
      }, 80);
    }

    function setFocusPane(pane: "list" | "log"): void {
      const next = pane === "log" && viewer ? "log" : "list";
      const changed = next !== focusPane;
      focusPane = next;
      ledgerEl.classList.toggle("is-focused", focusPane === "list");
      detailEl.classList.toggle("is-focused", focusPane === "log");
      if (changed) persistView();
    }

    function focusLogPane(): void {
      if (!viewer) return;
      setFocusPane("log");
      viewer.focus();
    }

    function focusListPane(): void {
      if (
        document.activeElement instanceof HTMLElement &&
        detailEl.contains(document.activeElement)
      ) {
        document.activeElement.blur();
      }
      setFocusPane("list");
    }

    setFocusPane("list");

    function openInlineLog(
      target: {
        spec: LogLinkSpec;
        title?: string;
        running?: boolean;
        unitErrors?: number;
      },
      focus = false,
    ): LogViewerHandle {
      openLogLink = logLink(target.spec);
      layoutEl.classList.add("has-log");
      splitterEl.hidden = false;
      detailEl.hidden = false;
      if (viewer) {
        viewer.setTarget(target);
      } else {
        viewer = createLogViewer({
          container: detailEl,
          signal,
          mode: "inline",
          spec: target.spec,
          title: target.title,
          running: target.running,
          unitErrors: target.unitErrors,
          initialState: viewerState,
          onStateChange: (next) => {
            viewerState = next;
            persistView();
          },
          onSourceChange: (nextSpec) => {
            openLogLink = logLink(nextSpec);
            persistView();
          },
          onPopOut: (spec) => {
            persistView();
            displayOtherWindow(root, logBufferPath(spec), true);
          },
          onClose: closeInlineLog,
        });
      }
      render();
      if (focus) focusLogPane();
      persistView();
      return viewer;
    }

    function closeInlineLog(): void {
      if (
        document.activeElement instanceof HTMLElement &&
        detailEl.contains(document.activeElement)
      ) {
        document.activeElement.blur();
      }
      openLogLink = null;
      viewerState = {
        wrap: viewerState.wrap,
        level: viewerState.level,
        query: viewerState.query,
        regex: viewerState.regex,
      };
      viewer?.destroy();
      viewer = null;
      detailEl.replaceChildren();
      detailEl.hidden = true;
      splitterEl.hidden = true;
      layoutEl.classList.remove("has-log");
      setFocusPane("list");
      render();
      persistView();
    }

    function openLogByLink(
      rawLink: string,
      otherWindow = false,
      focus = true,
    ): void {
      const spec = logOfLink(rawLink);
      if (!spec) return;
      if (otherWindow) {
        persistView();
        displayOtherWindow(root, logBufferPath(spec), true);
        return;
      }
      const key = statusRowKey(spec);
      const target = rowTargets.get(key);
      pendingSelectedKey = null;
      select(key);
      openInlineLog(
        {
          spec,
          title: target?.title ?? logTargetLabel(spec),
          running: target?.running ?? true,
          unitErrors: target?.unitErrors,
        },
        focus,
      );
    }

    function applyAckReply(
      res: Record<string, unknown>,
      fallback: (issues: readonly HealthIssue[]) => HealthIssue[],
    ): void {
      if (!snapshot) return;
      liveEpoch++;
      const ackedAt =
        typeof res.ackedAt === "number" ? res.ackedAt : snapshot.ackedAt;
      const remaining = Array.isArray(res.issues)
        ? (res.issues as HealthIssue[])
        : fallback(snapshot.issues);
      snapshot = { ...snapshot, ackedAt, issues: remaining };
      updateStatusIssues(remaining);
      updateAll();
    }

    async function ackTransientIssues(): Promise<void> {
      const res = await postAction(
        "/api/status/issues/ack",
        {},
        "Acknowledged transient issues",
        signal,
      );
      if (res) applyAckReply(res, (list) => list.filter((i) => i.persistent));
    }

    async function dismissIssue(id: string): Promise<void> {
      const res = await postAction(
        "/api/status/issues/ack",
        { id },
        "Dismissed issue",
        signal,
      );
      if (res) applyAckReply(res, (list) => list.filter((i) => i.id !== id));
    }

    async function dismissAllIssues(): Promise<void> {
      const res = await postAction(
        "/api/status/issues/ack",
        { all: true },
        "Dismissed all issues",
        signal,
      );
      if (res) applyAckReply(res, () => []);
    }

    function promptLiveUndo(): void {
      const from = shortCommit(snapshot?.liveCurrent);
      const to = shortCommit(snapshot?.liveLastGood);
      askConfirm({
        title: "Undo last live apply?",
        detail:
          from && to
            ? `Rolls back live from ${from} to ${to} using a temporary detached worktree.`
            : "Rolls back the live branch to its previous last-good commit.",
        confirmLabel: "Undo live apply",
        run: async () => {
          echo("Undoing last live apply…");
          const ok = await postAction(
            "/api/status/live/undo",
            {},
            "Live undo finished",
            signal,
          );
          if (ok) void fetchSnapshot();
        },
      });
    }

    function serverRestartConfirm(server: StatusServerInfo): ConfirmSpec {
      return {
        title: `Restart ${server.local ? "local" : server.machine} dashboard server?`,
        detail: server.local
          ? `Restarts ${server.unit ?? "all-my-agents.service"} on ${server.machine}. The page will briefly reconnect.`
          : `Restarts ${server.unit ?? "all-my-agents"} on ${server.machine} over SSH.`,
        confirmLabel: "Restart server",
        run: async () => {
          echo(`Restarting server on ${server.machine}…`);
          await postAction(
            `/api/status/servers/${encodeURIComponent(server.machine)}/restart`,
            {},
            server.local
              ? "Server restarting — reconnecting…"
              : `Server restart scheduled on ${server.machine}`,
            signal,
          );
        },
      };
    }

    function runnerRestartConfirm(runner: StatusRunnerInfo): ConfirmSpec {
      const displayName = runner.name || runner.id;
      return {
        title: `Restart runner ${displayName}?`,
        detail: `Restarts agent ${runner.id} on ${runner.machineLabel}. Its running process and MCP connections will restart.`,
        confirmLabel: "Restart runner",
        run: async () => {
          echo(`Restarting ${runner.id} on ${runner.machineLabel}…`);
          const ok = await postAction(
            `/api/agents/${encodeURIComponent(runner.machine)}/${encodeURIComponent(runner.id)}/restart`,
            {},
            `Restarted ${displayName}`,
            signal,
          );
          if (ok) void fetchSnapshot();
        },
      };
    }

    // -----------------------------------------------------------------------
    // Render helpers

    const openSpec = () => (openLogLink ? logOfLink(openLogLink) : null);

    function logOpenTarget(
      label: string,
      spec: LogLinkSpec,
      detail?: string,
    ): OpenTarget {
      const link = logLink(spec);
      return {
        label,
        detail: detail ?? link,
        text: link,
        open: () => openLogByLink(link, false, true),
        openOther: () => openLogByLink(link, true),
      };
    }

    function openComponentMenu(): void {
      const selected = selectedRowTarget();
      const open = viewer?.currentSpec();
      const target =
        (logFocused() && open ? rowTargets.get(statusRowKey(open)) : null) ??
        selected;
      if (!target) {
        echo("No component selected");
        return;
      }
      const activeSpec =
        open && (logFocused() || statusRowKey(open) === target.key)
          ? open
          : target.spec;
      const activeLink = logLink(activeSpec);
      const entries: OpenTarget[] = [
        ...(target.primaryOpenTargets ?? []),
        {
          label: "Log in other window",
          detail: activeLink,
          text: activeLink,
          open: () => {
            persistView();
            displayOtherWindow(root, logBufferPath(activeSpec), true);
          },
        },
        ...target.openTargets,
        {
          label: "Open log in $EDITOR",
          detail: activeLink,
          text: activeLink,
          open: () => {
            if (viewer && statusRowKey(viewer.currentSpec()) === target.key) {
              void viewer.openInEditor();
              return;
            }
            const opened = openInlineLog(target);
            void opened.openInEditor();
          },
        },
      ];
      openActions(
        entries,
        `Open: ${target.title}`,
        [
          {
            label: "Open",
            run: (chosen) => {
              for (const entry of chosen) entry.open();
            },
          },
          ...(entries.some((e) => e.openOther)
            ? [
                {
                  label: "Open in other window",
                  run: (chosen: OpenTarget[]) => {
                    for (const entry of chosen)
                      (entry.openOther ?? entry.open)();
                  },
                },
              ]
            : []),
          {
            label: "Copy link",
            command: "copy-entry",
            run: (chosen) => {
              const text = chosen.map((e) => e.text).join("\n");
              void copyToClipboard(text).then(
                () => echo(`Copied ${text}`),
                (err) => echo(`Copy failed: ${errorMessage(err)}`),
              );
            },
          },
        ],
        { signal },
      );
    }

    function renderServerRow(server: StatusServerInfo, now: number): string {
      const spec = logOfLink(server.logLink) ?? {
        kind: "server" as const,
        machine: server.machine,
      };
      const key = statusRowKey(spec);
      const title = `${server.machine} dashboard server`;
      rowTargets.set(key, {
        key,
        spec,
        title,
        running: server.running,
        restart: serverRestartConfirm(server),
        openTargets: [
          logOpenTarget("Server log (ring)", {
            kind: "server",
            machine: server.machine,
            source: "ring",
          }),
          logOpenTarget("Service journal", {
            kind: "server",
            machine: server.machine,
            source: "journal",
          }),
          logOpenTarget("Live log", {
            kind: "live",
            machine: server.machine,
          }),
        ],
      });
      const dotCls = server.running
        ? server.errorCount > 0
          ? "warn"
          : "ok"
        : "err";
      const meta = [
        server.local ? "local" : "remote",
        server.unit,
        server.pid ? `pid ${server.pid}` : null,
        server.commit ? `commit ${shortCommit(server.commit)}` : null,
        server.startedAt ? `up ${age(server.startedAt, now)}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      const metrics = server.metrics
        ? `CPU ${formatCpu(server.metrics.cpuPct)} · RSS ${formatBytes(server.metrics.rssBytes)}`
        : "";
      const errBadge =
        server.errorCount > 0
          ? `<span class="stat-pill err">${esc(server.errorCount)} ${server.errorCount === 1 ? "err" : "errs"}</span>`
          : "";
      const note = server.note
        ? `<div class="row-note">${esc(server.note)}</div>`
        : "";
      const opened = openSpec();
      const activeCls =
        opened && statusRowKey(opened) === key ? " is-open" : "";
      return `
        <div class="comp-row${activeCls}" data-key="${esc(key)}" data-group="servers" data-log="${esc(server.logLink)}">
          <div class="comp-main">
            <span class="dot ${dotCls}" aria-hidden="true"></span>
            <div class="comp-info">
              <div class="comp-title">
                <span class="comp-name">${esc(server.machine)}</span>
                <span class="stat-pill">${server.running ? "running" : "stopped"}</span>
                ${errBadge}
              </div>
              <div class="comp-meta">${esc(meta)}${metrics ? ` · ${esc(metrics)}` : ""}</div>
              ${note}
            </div>
          </div>
          <div class="comp-actions">
            <button type="button" class="status-btn" data-act="open-log" data-log="${esc(server.logLink)}">Log</button>
            <button type="button" class="status-btn" data-act="copy-link" data-log="${esc(server.logLink)}" data-label="${esc(title)}">Link</button>
            <button type="button" class="status-btn danger-btn" data-act="restart-row" data-row-key="${esc(key)}">Restart</button>
          </div>
        </div>`;
    }

    function renderMachineRow(machine: StatusMachineInfo): string {
      const defaultLink = machine.local
        ? machine.liveLogLink
        : machine.watchLogLink;
      const spec = logOfLink(defaultLink) ?? {
        kind: (machine.local ? "live" : "watch") as "live" | "watch",
        machine: machine.label,
      };
      const key = statusRowKey(spec);
      const title = machine.local
        ? `${machine.label} live history`
        : `${machine.label} SSH watch`;
      const machineServer = snapshot?.servers.find(
        (s) => s.machine === machine.label,
      );
      const machineOpenTargets: OpenTarget[] = [];
      if (!machine.local) {
        machineOpenTargets.push(
          logOpenTarget("Watch log", {
            kind: "watch",
            machine: machine.label,
          }),
        );
      }
      machineOpenTargets.push(
        logOpenTarget("Live log", {
          kind: "live",
          machine: machine.label,
        }),
      );
      if (machineServer) {
        machineOpenTargets.push(
          logOpenTarget("Server log", {
            kind: "server",
            machine: machineServer.machine,
          }),
        );
      }
      rowTargets.set(key, {
        key,
        spec,
        title,
        running: !machine.local && machine.online,
        openTargets: machineOpenTargets,
      });
      const dotCls = !machine.online
        ? "off"
        : machine.liveDiverged || machine.problem || machine.liveSyncError
          ? "warn"
          : "ok";
      const stateText = machine.online
        ? "online"
        : `offline${machine.reason ? ` (${machine.reason})` : ""}`;
      const cpuMeta =
        machine.cpuPct !== null && machine.cpuPct !== undefined
          ? `CPU ${formatCpu(machine.cpuPct)}${machine.cpus ? ` (${machine.cpus}c)` : ""}`
          : machine.cpus
            ? `${machine.cpus}c`
            : null;
      const memMeta =
        machine.memUsedBytes !== null &&
        machine.memUsedBytes !== undefined &&
        machine.memTotalBytes
          ? `RAM ${formatBytes(machine.memUsedBytes)} / ${formatBytes(machine.memTotalBytes)}`
          : null;
      const disk =
        machine.diskFreeBytes !== null
          ? `disk ${formatBytes(machine.diskFreeBytes)} free${machine.diskTotalBytes ? ` / ${formatBytes(machine.diskTotalBytes)}` : ""}`
          : null;
      const meta = [
        machine.platform,
        machine.session ? `session ${machine.session}` : null,
        cpuMeta,
        machine.load ? `load ${formatLoad(machine.load)}` : null,
        memMeta,
        disk,
        machine.liveCurrent ? `live ${shortCommit(machine.liveCurrent)}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      const badges = [
        `<span class="stat-pill ${!machine.online ? "dim" : ""}">${esc(stateText)}</span>`,
        machine.liveDiverged
          ? `<span class="stat-pill warn">live diverged</span>`
          : "",
        machine.liveSyncError
          ? `<span class="stat-pill err" title="${esc(machine.liveSyncError)}">sync error</span>`
          : "",
        machine.problem
          ? `<span class="stat-pill warn" title="${esc(machine.problem)}">problem</span>`
          : "",
      ]
        .filter(Boolean)
        .join("");
      const note = machine.probeNote
        ? `<div class="row-note">${esc(machine.probeNote)}</div>`
        : "";
      const activeCls =
        openLogLink &&
        (openLogLink === machine.watchLogLink ||
          openLogLink === machine.liveLogLink)
          ? " is-open"
          : "";
      return `
        <div class="comp-row${activeCls}" data-key="${esc(key)}" data-group="servers" data-log="${esc(defaultLink)}">
          <div class="comp-main">
            <span class="dot ${dotCls}" aria-hidden="true"></span>
            <div class="comp-info">
              <div class="comp-title">
                <span class="comp-name">${esc(machine.label)}</span>
                ${badges}
              </div>
              <div class="comp-meta">${esc(meta || (machine.ssh ? `ssh ${machine.ssh}` : "local machine"))}</div>
              ${note}
            </div>
          </div>
          <div class="comp-actions">
            ${!machine.local ? `<button type="button" class="status-btn" data-act="open-log" data-log="${esc(machine.watchLogLink)}">Watch log</button>` : ""}
            <button type="button" class="status-btn" data-act="open-log" data-log="${esc(machine.liveLogLink)}">Live log</button>
            ${!machine.local ? `<button type="button" class="status-btn" data-act="reconnect-machine" data-machine="${esc(machine.label)}">Reconnect</button>` : ""}
            ${!machine.local && machine.liveEnabled ? `<button type="button" class="status-btn" data-act="sync-machine" data-machine="${esc(machine.label)}">Retry sync</button>` : ""}
            <button type="button" class="status-btn" data-act="copy-link" data-log="${esc(defaultLink)}" data-label="${esc(title)}">Link</button>
          </div>
        </div>`;
    }

    /** The routines' timer of a machine (ROUTINES.org, "The tick's log"): set up or not, its last tick, and its log. */
    function renderRoutinesRow(r: StatusRoutinesInfo, now: number): string {
      const spec = logOfLink(r.logLink) ?? {
        kind: "routines" as const,
        machine: r.machine,
      };
      const key = statusRowKey(spec);
      const title = `${r.machine} routines' timer`;
      rowTargets.set(key, {
        key,
        spec,
        title,
        running: r.active,
        openTargets: [],
      });
      const ended =
        r.lastResult === null ||
        r.lastResult === "ok" ||
        r.lastResult === "running";
      const dotCls =
        r.unit === null
          ? "off"
          : !r.active
            ? "err"
            : r.errorCount > 0 || !ended
              ? "warn"
              : "ok";
      const state =
        r.unit === null ? "not set up" : r.active ? "active" : "inactive";
      const meta =
        r.unit === null
          ? "No routines' tick runs on this machine"
          : [
              r.unit,
              r.lastAt !== null ? `last tick ${age(r.lastAt, now)}` : null,
              r.lastResult,
            ]
              .filter(Boolean)
              .join(" · ");
      const errBadge =
        r.errorCount > 0
          ? `<span class="stat-pill err" title="Error lines of the tick's log in the last 24 hours">${esc(r.errorCount)} ${r.errorCount === 1 ? "err" : "errs"}</span>`
          : "";
      const opened = openSpec();
      const activeCls =
        opened && statusRowKey(opened) === key ? " is-open" : "";
      return `
        <div class="comp-row${activeCls}" data-key="${esc(key)}" data-group="servers" data-log="${esc(r.logLink)}">
          <div class="comp-main">
            <span class="dot ${dotCls}" aria-hidden="true"></span>
            <div class="comp-info">
              <div class="comp-title">
                <span class="comp-name">${esc(r.machine)}</span>
                <span class="stat-pill${r.unit === null ? " dim" : ""}">routines' timer · ${esc(state)}</span>
                ${errBadge}
              </div>
              <div class="comp-meta">${esc(meta)}</div>
            </div>
          </div>
          <div class="comp-actions">
            ${
              r.unit === null
                ? ""
                : `<button type="button" class="status-btn" data-act="open-log" data-log="${esc(r.logLink)}">Log</button>
            <button type="button" class="status-btn" data-act="copy-link" data-log="${esc(r.logLink)}" data-label="${esc(title)}">Link</button>`
            }
          </div>
        </div>`;
    }

    function renderClientRow(client: StatusClientInfo, now: number): string {
      const spec = logOfLink(client.logLink) ?? {
        kind: client.kind,
        id: client.id,
      };
      const key = statusRowKey(spec);
      const title =
        client.kind === "app"
          ? `Ama app ${client.id}`
          : `Browser page ${client.id}`;
      const clientPrimary: OpenTarget[] = [];
      if (client.kind === "page" && client.path?.startsWith("/")) {
        const path = client.path;
        clientPrimary.push({
          label: `Open page: ${path}`,
          detail: path,
          text: path,
          open: () => {
            persistView();
            go(root, path);
          },
          openOther: () => {
            persistView();
            displayOtherWindow(root, path, true);
          },
        });
      }
      rowTargets.set(key, {
        key,
        spec,
        title,
        running: client.connected,
        primaryOpenTargets: clientPrimary,
        openTargets: [
          logOpenTarget(client.kind === "app" ? "App log" : "Page log", spec),
        ],
      });
      const dotCls =
        client.errorCount > 0
          ? "err"
          : client.outdatedBootstrap || client.warnCount > 0
            ? "warn"
            : client.connected
              ? "ok"
              : "off";
      const badges = [
        `<span class="stat-pill">${client.kind === "app" ? "Ama app" : "Page"}</span>`,
        client.connected
          ? `<span class="stat-pill">connected</span>`
          : `<span class="stat-pill dim">disconnected ${client.disconnectedAt ? shortAge(client.disconnectedAt, now) : ""}</span>`,
        client.outdatedBootstrap
          ? `<span class="stat-pill warn">bootstrap ${esc(client.bootstrap ?? "?")} &lt; ${esc(client.needsBootstrap ?? "?")}</span>`
          : "",
        client.errorCount > 0
          ? `<span class="stat-pill err">${esc(client.errorCount)} ${client.errorCount === 1 ? "err" : "errs"}</span>`
          : "",
        client.warnCount > 0
          ? `<span class="stat-pill warn">${esc(client.warnCount)} ${client.warnCount === 1 ? "warn" : "warns"}</span>`
          : "",
      ]
        .filter(Boolean)
        .join("");
      const meta = [
        client.path,
        client.commit ? `commit ${shortCommit(client.commit)}` : null,
        client.code ? `code ${client.code.slice(0, 7)}` : null,
        `since ${shortAge(client.since, now)}`,
      ]
        .filter(Boolean)
        .join(" · ");
      const activeCls = openLogLink === client.logLink ? " is-open" : "";
      return `
        <div class="comp-row${activeCls}" data-key="${esc(key)}" data-group="clients" data-log="${esc(client.logLink)}">
          <div class="comp-main">
            <span class="dot ${dotCls}" aria-hidden="true"></span>
            <div class="comp-info">
              <div class="comp-title">
                <span class="comp-name">${esc(client.id)}</span>
                ${badges}
              </div>
              <div class="comp-meta">${esc(meta)}</div>
            </div>
          </div>
          <div class="comp-actions">
            <button type="button" class="status-btn" data-act="open-log" data-log="${esc(client.logLink)}">Log</button>
            <button type="button" class="status-btn" data-act="copy-link" data-log="${esc(client.logLink)}" data-label="${esc(title)}">Link</button>
          </div>
        </div>`;
    }

    function renderSubsystemRow(sub: StatusSubsystemInfo, now: number): string {
      const spec = logOfLink(sub.logLink) ?? {
        kind: "subsystem" as const,
        name: sub.name,
      };
      const key = statusRowKey(spec);
      const title = `${sub.label} subsystem`;
      const subPrimary: OpenTarget[] = [];
      if (sub.name === "quota") {
        subPrimary.push({
          label: "Open Quota page",
          detail: "/quota",
          text: "/quota",
          open: () => {
            persistView();
            go(root, "/quota");
          },
          openOther: () => {
            persistView();
            displayOtherWindow(root, "/quota", true);
          },
        });
      }
      rowTargets.set(key, {
        key,
        spec,
        title,
        running: sub.state === "running",
        primaryOpenTargets: subPrimary,
        openTargets: [logOpenTarget(`${sub.label} log`, spec)],
      });
      const dotCls =
        sub.state === "error" || sub.errorCount > 0
          ? "err"
          : sub.state === "running"
            ? "ok"
            : sub.state === "idle"
              ? "idle"
              : "off";
      const meta = [
        sub.detail,
        sub.pid ? `pid ${sub.pid}` : null,
        sub.metrics
          ? `CPU ${formatCpu(sub.metrics.cpuPct)} · RSS ${formatBytes(sub.metrics.rssBytes)}`
          : null,
        sub.lastActivityAt
          ? `active ${shortAge(sub.lastActivityAt, now)}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ");
      const actionButtons: string[] = [];
      if (sub.name === "copilot" || sub.actions.includes("restart")) {
        actionButtons.push(
          `<button type="button" class="status-btn" data-act="restart-copilot">Restart Copilot</button>`,
        );
      }
      if (sub.name === "quota" || sub.actions.includes("refresh")) {
        actionButtons.push(
          `<button type="button" class="status-btn" data-act="refresh-quota">Refresh quota</button>`,
        );
      }
      const errNote = sub.lastError
        ? `<div class="row-note is-err">${esc(sub.lastError)}</div>`
        : "";
      const activeCls = openLogLink === sub.logLink ? " is-open" : "";
      return `
        <div class="comp-row${activeCls}" data-key="${esc(key)}" data-group="subsystems" data-log="${esc(sub.logLink)}">
          <div class="comp-main">
            <span class="dot ${dotCls}" aria-hidden="true"></span>
            <div class="comp-info">
              <div class="comp-title">
                <span class="comp-name">${esc(sub.label)}</span>
                <span class="stat-pill">${esc(sub.state)}</span>
                ${sub.errorCount > 0 ? `<span class="stat-pill err">${esc(sub.errorCount)} ${sub.errorCount === 1 ? "err" : "errs"}</span>` : ""}
              </div>
              <div class="comp-meta">${esc(meta)}</div>
              ${errNote}
            </div>
          </div>
          <div class="comp-actions">
            ${actionButtons.join("")}
            <button type="button" class="status-btn" data-act="open-log" data-log="${esc(sub.logLink)}">Log</button>
            <button type="button" class="status-btn" data-act="copy-link" data-log="${esc(sub.logLink)}" data-label="${esc(title)}">Link</button>
          </div>
        </div>`;
    }

    function renderRunnerRow(runner: StatusRunnerInfo, now: number): string {
      const spec = logOfLink(runner.logLink) ?? {
        kind: "runner" as const,
        machine: runner.machine,
        id: runner.id,
      };
      const key = statusRowKey(spec);
      const displayName = runner.name || runner.id;
      const title = `${displayName} (${runner.machineLabel})`;
      const runnerMachine =
        spec.kind === "runner" ? spec.machine : runner.machine;
      rowTargets.set(key, {
        key,
        spec,
        title,
        running: runner.open,
        unitErrors: runner.unitErrors,
        ...(runner.open ? { restart: runnerRestartConfirm(runner) } : {}),
        primaryOpenTargets: [
          {
            label: `Open agent: ${displayName}`,
            detail: runner.agentLink,
            text: runner.agentLink,
            open: () => {
              persistView();
              followLink(root, runner.agentLink, false);
            },
            openOther: () => {
              persistView();
              followLink(root, runner.agentLink, true);
            },
          },
        ],
        openTargets: [
          logOpenTarget("Runner log", {
            kind: "runner",
            machine: runnerMachine,
            id: runner.id,
            source: "runner",
          }),
          logOpenTarget(
            "Unit journal",
            {
              kind: "runner",
              machine: runnerMachine,
              id: runner.id,
              source: "unit",
            },
            runner.unitErrors > 0
              ? `${runner.unitErrors} ${runner.unitErrors === 1 ? "error" : "errors"}`
              : undefined,
          ),
          logOpenTarget("Merged log", {
            kind: "runner",
            machine: runnerMachine,
            id: runner.id,
            source: "merged",
          }),
        ],
      });
      const failed =
        runner.unitErrors > 0 ||
        Boolean(
          runner.closeReason &&
            /crash|fail|error|exit/i.test(runner.closeReason),
        );
      const dotCls = failed ? "err" : runner.open ? "ok" : "off";
      const badges = [
        runner.harness
          ? `<span class="stat-pill">${esc(runner.harness)}</span>`
          : "",
        `<span class="stat-pill ${runner.open ? "" : "dim"}">${esc(runner.open ? runner.status || "open" : "closed")}</span>`,
        runner.needsRestart
          ? `<span class="stat-pill warn" title="${esc(runner.needsRestart)}">needs restart</span>`
          : "",
        runner.unitErrors > 0
          ? `<span class="stat-pill err">${esc(runner.unitErrors)} unit ${runner.unitErrors === 1 ? "err" : "errs"}</span>`
          : "",
        runner.closeReason
          ? `<span class="stat-pill ${failed ? "err" : "dim"}">${esc(runner.closeReason)}</span>`
          : "",
      ]
        .filter(Boolean)
        .join("");
      const meta = [
        runner.machineLabel,
        runner.workspace,
        runner.id !== displayName ? runner.id : null,
        runner.holderPid ? `holder ${runner.holderPid}` : null,
        runner.logicPid ? `logic ${runner.logicPid}` : null,
        runner.logicCommit ? `commit ${shortCommit(runner.logicCommit)}` : null,
        runner.metrics
          ? `CPU ${formatCpu(runner.metrics.cpuPct)} · RSS ${formatBytes(runner.metrics.rssBytes)}`
          : null,
        runner.closedAt
          ? `closed ${shortAge(runner.closedAt, now)}`
          : runner.createdAt
            ? `started ${shortAge(runner.createdAt, now)}`
            : null,
      ]
        .filter(Boolean)
        .join(" · ");
      const unitLink = logLink({
        kind: "runner",
        machine:
          spec.kind === "runner"
            ? spec.machine
            : runner.machineLabel || runner.machine,
        id: runner.id,
        source: "unit",
      });
      const opened = openSpec();
      const activeCls =
        opened && statusRowKey(opened) === key ? " is-open" : "";
      return `
        <div class="comp-row${activeCls}" data-key="${esc(key)}" data-group="runners" data-log="${esc(runner.logLink)}">
          <div class="comp-main">
            <span class="dot ${dotCls}" aria-hidden="true"></span>
            <div class="comp-info">
              <div class="comp-title">
                <span class="comp-name">${esc(displayName)}</span>
                ${badges}
              </div>
              <div class="comp-meta">${esc(meta)}</div>
            </div>
          </div>
          <div class="comp-actions">
            <button type="button" class="status-btn" data-act="open-agent" data-agent-link="${esc(runner.agentLink)}">Open</button>
            <button type="button" class="status-btn" data-act="open-log" data-log="${esc(runner.logLink)}">Log</button>
            ${runner.unitErrors > 0 ? `<button type="button" class="status-btn warn-btn" data-act="open-log" data-log="${esc(unitLink)}">Unit log</button>` : ""}
            ${
              runner.open
                ? `<button type="button" class="status-btn" data-act="reload-runner" data-machine="${esc(runner.machine)}" data-id="${esc(runner.id)}">Reload</button>
                   <button type="button" class="status-btn danger-btn" data-act="restart-row" data-row-key="${esc(key)}">Restart</button>`
                : `<button type="button" class="status-btn" data-act="resume-runner" data-machine="${esc(runner.machine)}" data-id="${esc(runner.id)}">Resume</button>`
            }
            <button type="button" class="status-btn" data-act="copy-link" data-log="${esc(runner.logLink)}" data-label="${esc(title)}">Link</button>
          </div>
        </div>`;
    }

    function render(): void {
      const now = Date.now();
      rowTargets = new Map();

      if (!snapshot) {
        commitEl.hidden = true;
        issuesPill.hidden = true;
        liveUndoBtn.hidden = true;
        issuesStrip.hidden = true;
        issuesList.replaceChildren();
        noticeEl.textContent = loadError
          ? `Could not load status: ${loadError}`
          : "Loading runtime status…";
        sectionsEl.replaceChildren();
        return;
      }

      noticeEl.textContent = loadError ? `Refresh error: ${loadError}` : "";

      // Header pills
      if (snapshot.liveCurrent) {
        commitEl.textContent = `live ${shortCommit(snapshot.liveCurrent)}`;
        commitEl.title = snapshot.liveLastGood
          ? `live ${snapshot.liveCurrent} (last good ${shortCommit(snapshot.liveLastGood)})`
          : `live ${snapshot.liveCurrent}`;
        commitEl.hidden = false;
      } else {
        commitEl.hidden = true;
      }

      liveUndoBtn.hidden = !snapshot.canUndo;

      const issues = snapshot.issues;
      if (issues.length > 0) {
        const sev = worstIssueSeverity(issues) ?? "warn";
        issuesPill.hidden = false;
        issuesPill.className = `segment issues-pill sev-${esc(sev)}`;
        issuesPill.textContent = `● ${issues.length} ${issues.length === 1 ? "issue" : "issues"}`;
        issuesPill.title = issues.map((i) => i.title).join("\n");

        issuesStrip.hidden = false;
        issuesList.innerHTML = issues
          .map(
            (issue) => `
            <span class="issue-pill sev-${esc(issue.severity)}" data-issue-id="${esc(issue.id)}">
              <button type="button" class="issue-open" data-act="open-log" data-log="${esc(issue.logLink)}" title="${esc(issue.detail)}">
                <span class="dot ${issue.severity === "error" ? "err" : "warn"}" aria-hidden="true"></span>
                <span class="issue-title">${esc(issue.title)}</span>
                ${issue.count && issue.count > 1 ? `<span class="issue-count">×${esc(issue.count)}</span>` : ""}
                <span class="issue-kind">${issue.persistent ? "persistent" : "transient"}</span>
              </button>
              <button type="button" class="issue-dismiss" data-act="dismiss-issue" data-issue-id="${esc(issue.id)}" title="Dismiss issue" aria-label="Dismiss ${esc(issue.title)}">×</button>
            </span>`,
          )
          .join("");
        const hasTransient = hasTransientIssues(issues);
        const hasPersistent = issues.some((i) => i.persistent);
        ackBtn.hidden = false;
        if (hasTransient) {
          ackLabel.textContent = "Ack transient";
          ackBtn.title = "Acknowledge transient errors (a)";
          dismissAllBtn.hidden = !hasPersistent;
        } else {
          ackLabel.textContent = "Dismiss all";
          ackBtn.title = "Dismiss all active issues (a)";
          dismissAllBtn.hidden = true;
        }
      } else {
        issuesPill.hidden = true;
        issuesStrip.hidden = true;
        issuesList.replaceChildren();
        ackBtn.hidden = true;
        dismissAllBtn.hidden = true;
      }

      // Machine chips (online first, matching capacity cards & ←/→ stepping)
      const orderedChipMachines = sortMachinesOnlineFirst(snapshot.machines);
      const machineButtons = [
        `<button type="button" class="m-chip" data-machine="all" aria-pressed="${machineFilter === "all"}" title="Show all machines (0)">All machines</button>`,
        ...orderedChipMachines.map((m) => {
          const dot = !m.online
            ? "off"
            : m.liveDiverged || m.problem || m.liveSyncError
              ? "warn"
              : "ok";
          return `<button type="button" class="m-chip" data-machine="${esc(m.label)}" aria-pressed="${machineFilter === m.label}" title="Filter to ${esc(m.label)} (←/→ to cycle, m to pick)"><span class="dot ${dot}" aria-hidden="true"></span>${esc(m.label)}</button>`;
        }),
      ];
      machineChips.innerHTML = machineButtons.join("");

      toggleClosedBtn.setAttribute("aria-pressed", String(showAllClosed));
      toggleClosedBtn.textContent =
        snapshot.totalClosedRunners > 0
          ? `Show all closed (${snapshot.totalClosedRunners})`
          : "Show all closed";

      const selectedMachine =
        machineFilter === "all"
          ? null
          : snapshot.machines.find(
              (m) => m.label === machineFilter || m.id === machineFilter,
            );
      const matchMachine = (...names: (string | null | undefined)[]) =>
        machineFilter === "all" ||
        names.some(
          (n) =>
            Boolean(n) &&
            (n === machineFilter ||
              (selectedMachine !== null &&
                selectedMachine !== undefined &&
                (n === selectedMachine.id || n === selectedMachine.label))),
        );

      // 1. Machines & Servers
      const servers = snapshot.servers.filter(
        (s) =>
          matchMachine(s.machine) &&
          matchesComponentFilter(
            [s.machine, s.unit, s.commit, s.note, "server"],
            search,
          ),
      );
      const machines = snapshot.machines.filter(
        (m) =>
          matchMachine(m.label, m.id) &&
          matchesComponentFilter(
            [
              m.label,
              m.ssh,
              m.session,
              m.platform,
              m.problem,
              "machine",
              "watch",
            ],
            search,
          ),
      );
      const routines = snapshot.routines.filter(
        (r) =>
          matchMachine(r.machine) &&
          matchesComponentFilter(
            [r.machine, r.unit, r.lastResult, "routines", "timer", "tick"],
            search,
          ),
      );
      const machineServerRows = [
        ...servers.map((s) => renderServerRow(s, now)),
        ...machines.map((m) => renderMachineRow(m)),
        ...routines.map((r) => renderRoutinesRow(r, now)),
      ];

      // 2. Clients
      const clients = snapshot.clients.filter((c) =>
        matchesComponentFilter(
          [
            c.id,
            c.kind,
            c.path,
            c.commit,
            c.connected ? "connected" : "disconnected",
          ],
          search,
        ),
      );
      const clientRows = clients.map((c) => renderClientRow(c, now));

      // 3. Subsystems
      const subsystems = snapshot.subsystems.filter((s) =>
        matchesComponentFilter(
          [s.name, s.label, s.state, s.detail, s.lastError, "subsystem"],
          search,
        ),
      );
      const subsystemRows = subsystems.map((s) => renderSubsystemRow(s, now));

      // 4. Runners
      const baseRunners = showAllClosed
        ? [
            ...snapshot.runners.filter((r) => r.open),
            ...(closedPage?.runners.filter((r) => !r.open) ?? []),
          ]
        : snapshot.runners;
      const seenRunners = new Set<string>();
      const runners = baseRunners.filter((r) => {
        const uniq = `${r.machine}:${r.id}`;
        if (seenRunners.has(uniq)) return false;
        seenRunners.add(uniq);
        return (
          matchMachine(r.machineLabel, r.machine) &&
          matchesComponentFilter(
            [
              r.id,
              r.name,
              r.workspace,
              r.machineLabel,
              r.harness,
              r.status,
              r.closeReason,
              "runner",
            ],
            search,
          )
        );
      });
      const runnerRows = runners.map((r) => renderRunnerRow(r, now));

      const sections: string[] = [];
      sections.push(`
        <section class="status-section">
          <h2 class="section">Machines &amp; Servers <span class="what">${machineServerRows.length}</span></h2>
          ${machineServerRows.length ? machineServerRows.join("") : `<p class="empty-sec">No matching servers or machines.</p>`}
        </section>`);
      sections.push(`
        <section class="status-section">
          <h2 class="section">Clients <span class="what">${clientRows.length}</span></h2>
          ${clientRows.length ? clientRows.join("") : `<p class="empty-sec">No connected apps or browser pages match.</p>`}
        </section>`);
      sections.push(`
        <section class="status-section">
          <h2 class="section">Subsystems <span class="what">${subsystemRows.length}</span></h2>
          ${subsystemRows.length ? subsystemRows.join("") : `<p class="empty-sec">No subsystems match.</p>`}
        </section>`);

      const closedFooter = showAllClosed
        ? loadingClosed
          ? `<div class="closed-more">Loading closed runners…</div>`
          : closedError
            ? `<div class="closed-more is-err">Could not load closed runners: ${esc(closedError)}</div>`
            : closedPage?.hasMore
              ? `<div class="closed-more"><button type="button" class="status-btn" data-act="more-closed">Load more closed runners (${closedPage.runners.length} of ${closedPage.total})</button></div>`
              : ""
        : "";

      sections.push(`
        <section class="status-section">
          <h2 class="section">Runners <span class="what">${runnerRows.length}${showAllClosed ? " (all closed)" : " (open + recent/failed)"}</span></h2>
          ${runnerRows.length ? runnerRows.join("") : `<p class="empty-sec">No runners match.</p>`}
          ${closedFooter}
        </section>`);

      const prevScrollTop = ledgerEl.scrollTop;
      sectionsEl.innerHTML = sections.join("");
      updateSelection();
      if (pendingSelectedKey !== null) {
        if (rowTargets.has(pendingSelectedKey)) {
          select(pendingSelectedKey);
          pendingSelectedKey = null;
        } else if (!showAllClosed || closedPage !== null) {
          pendingSelectedKey = null;
        }
      }
      if (
        pendingScrollTop !== null &&
        (!showAllClosed || closedPage !== null)
      ) {
        ledgerEl.scrollTop = pendingScrollTop;
        pendingScrollTop = null;
      } else if (
        pendingScrollTop === null &&
        ledgerEl.scrollTop !== prevScrollTop
      ) {
        ledgerEl.scrollTop = prevScrollTop;
      }
      if (viewer && openLogLink) {
        const opened = logOfLink(openLogLink);
        const target = opened
          ? rowTargets.get(statusRowKey(opened))
          : undefined;
        if (target) {
          viewer.setTarget({
            spec: viewer.currentSpec(),
            title: target.title,
            running: target.running,
            unitErrors: target.unitErrors,
          });
        }
      }
    }

    // -----------------------------------------------------------------------
    // Keyboard commands

    const selectedRowTarget = (): RowTarget | undefined => {
      const key = selectedItem()?.key;
      return key ? rowTargets.get(key) : undefined;
    };

    const logFocused = (): boolean => focusPane === "log" && viewer !== null;

    function machineChoiceList(): {
      id: string;
      label: string;
      online: boolean;
    }[] {
      if (metricsData && metricsData.machines.length > 0) {
        return metricsData.machines;
      }
      if (snapshot && snapshot.machines.length > 0) {
        return snapshot.machines;
      }
      return [];
    }

    function machineSummaryText(label: string): string {
      if (label === "all") return "Machine: All machines";
      const m = metricsData?.machines.find(
        (x) => x.label === label || x.id === label,
      );
      if (!m) return `Machine: ${label}`;
      const cap = machineCapacity(m);
      const parts = [
        cap.label,
        cap.cpuPct !== null ? `CPU ${formatPct(cap.cpuPct)}` : null,
        m.latest?.memUsedBytes != null && m.latest.memTotalBytes
          ? `RAM ${formatBytes(m.latest.memUsedBytes)} / ${formatBytes(m.latest.memTotalBytes)}`
          : null,
        m.latest?.diskFreeBytes != null
          ? `${formatBytes(m.latest.diskFreeBytes)} free`
          : null,
        m.online ? `${m.workingAgents}/${m.openAgents} working` : null,
      ].filter(Boolean);
      return `Machine: ${m.label} (${parts.join(" · ")})`;
    }

    function selectMachineByKey(next: string): void {
      setMachineFilter(next);
      echo(machineSummaryText(next));
      if (next !== "all" && !metricsCollapsed) {
        const card = metricsCardsEl.querySelector<HTMLElement>(
          `.cap-card[data-machine="${CSS.escape(next)}"]`,
        );
        card?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }

    function stepMachineByKey(delta: number): void {
      const list = machineChoiceList();
      if (list.length === 0) {
        echo("No machines available");
        return;
      }
      const next = stepMachineFilter(machineFilter, list, delta);
      selectMachineByKey(next);
    }

    function setMetricsRange(next: MetricsRange, announce = false): void {
      const changed = next !== metricsRange;
      metricsRange = next;
      if (metricsCollapsed) metricsCollapsed = false;
      persistView();
      if (changed) void fetchMetrics();
      else renderMetrics();
      if (announce) echo(`Metrics range: ${next}`);
    }

    function toggleMetricsFold(announce = false): void {
      metricsCollapsed = !metricsCollapsed;
      persistView();
      renderMetrics();
      if (announce) {
        echo(
          metricsCollapsed
            ? "System metrics collapsed"
            : "System metrics expanded",
        );
      }
    }

    function toggleLoadMode(announce = false): void {
      loadPerCore = !loadPerCore;
      if (metricsCollapsed) metricsCollapsed = false;
      persistView();
      renderMetrics();
      if (announce) {
        echo(loadPerCore ? "Load chart: per core" : "Load chart: raw");
      }
    }

    function openMachinePicker(): void {
      const list = sortMachinesOnlineFirst(machineChoiceList());
      if (list.length === 0) {
        echo("No machines available");
        return;
      }
      const entries = [
        {
          label: machineFilter === "all" ? "✓ All machines" : "All machines",
          detail: `${list.filter((m) => m.online).length}/${list.length} online`,
          value: "all",
        },
        ...list.map((m) => {
          const metrics = metricsData?.machines.find(
            (x) => x.id === m.id || x.label === m.label,
          );
          const cap = metrics ? machineCapacity(metrics) : null;
          const detail = metrics
            ? [
                cap?.label ?? (m.online ? "online" : "offline"),
                cap?.cpuPct !== null && cap?.cpuPct !== undefined
                  ? `CPU ${formatPct(cap.cpuPct)}`
                  : null,
                metrics.latest?.memUsedBytes != null &&
                metrics.latest.memTotalBytes
                  ? `RAM ${formatBytes(metrics.latest.memUsedBytes)} / ${formatBytes(metrics.latest.memTotalBytes)}`
                  : null,
                metrics.latest?.diskFreeBytes != null
                  ? `${formatBytes(metrics.latest.diskFreeBytes)} free`
                  : null,
                m.online
                  ? `${metrics.workingAgents}/${metrics.openAgents} working`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")
            : m.online
              ? "online"
              : "offline";
          const current = machineFilter === m.label || machineFilter === m.id;
          return {
            label: current ? `✓ ${m.label}` : m.label,
            detail,
            value: m.label,
          };
        }),
      ];
      openActions(
        entries,
        "Filter by machine",
        [
          {
            label: "Select",
            run: (chosen) => {
              const first = chosen[0];
              if (first) selectMachineByKey(first.value);
            },
          },
        ],
        { signal },
      );
    }

    function openRangePicker(): void {
      const labels: Record<MetricsRange, string> = {
        "15m": "Last 15 minutes (10 s)",
        "1h": "Last 1 hour (30 s)",
        "6h": "Last 6 hours (3 m)",
        "24h": "Last 24 hours (10 m)",
        "7d": "Last 7 days (1 h)",
      };
      const entries = METRICS_RANGES.map((r, i) => ({
        label: r === metricsRange ? `✓ ${r}` : r,
        detail: `${labels[r]} · key ${i + 1}`,
        range: r,
      }));
      openActions(
        entries,
        "Metrics time range",
        [
          {
            label: "Select",
            run: (chosen) => {
              const first = chosen[0];
              if (first) setMetricsRange(first.range, true);
            },
          },
        ],
        { signal },
      );
    }

    const RUN: Run<typeof STATUS> = {
      "next-row": (arg) => {
        if (logFocused()) viewer?.moveLine(1, arg);
        else {
          pendingSelectedKey = null;
          moveSelection("next-row", arg);
        }
      },
      "previous-row": (arg) => {
        if (logFocused()) viewer?.moveLine(-1, arg);
        else {
          pendingSelectedKey = null;
          moveSelection("previous-row", arg);
        }
      },
      "scroll-left": (arg) => {
        if (logFocused()) viewer?.scrollHorizontal(-1, arg);
        else {
          const n = checkedCount(arg);
          if (n !== undefined && n !== 0) stepMachineByKey(-n);
        }
      },
      "scroll-right": (arg) => {
        if (logFocused()) viewer?.scrollHorizontal(1, arg);
        else {
          const n = checkedCount(arg);
          if (n !== undefined && n !== 0) stepMachineByKey(n);
        }
      },
      "all-machines": () => {
        selectMachineByKey("all");
      },
      "pick-machine": () => {
        openMachinePicker();
      },
      "toggle-metrics": () => {
        toggleMetricsFold(true);
      },
      "toggle-load-mode": () => {
        toggleLoadMode(true);
      },
      "metrics-range": () => {
        openRangePicker();
      },
      "metrics-range-15m": () => setMetricsRange("15m", true),
      "metrics-range-1h": () => setMetricsRange("1h", true),
      "metrics-range-6h": () => setMetricsRange("6h", true),
      "metrics-range-24h": () => setMetricsRange("24h", true),
      "metrics-range-7d": () => setMetricsRange("7d", true),
      "metrics-zoom-in": () => {
        const next = stepMetricsRange(metricsRange, -1);
        if (next === metricsRange) echo(`Already at shortest range (${next})`);
        else setMetricsRange(next, true);
      },
      "metrics-zoom-out": () => {
        const next = stepMetricsRange(metricsRange, 1);
        if (next === metricsRange) echo(`Already at longest range (${next})`);
        else setMetricsRange(next, true);
      },
      "first-row": () => {
        if (logFocused()) viewer?.scrollToTop();
        else {
          pendingSelectedKey = null;
          moveSelection("first-row");
        }
      },
      "last-row": () => {
        if (logFocused()) viewer?.scrollToBottom();
        else {
          pendingSelectedKey = null;
          moveSelection("last-row");
        }
      },
      "page-down": (arg) => {
        if (logFocused()) viewer?.scrollByPage(1, arg);
        else {
          pendingSelectedKey = null;
          moveSelection("page-down", arg);
        }
      },
      "page-up": (arg) => {
        if (logFocused()) viewer?.scrollByPage(-1, arg);
        else {
          pendingSelectedKey = null;
          moveSelection("page-up", arg);
        }
      },
      recenter: () => {
        if (logFocused()) viewer?.recenter();
        else recenter();
      },
      "open-log": () => {
        if (logFocused()) return;
        const target = selectedRowTarget();
        if (target) openInlineLog(target, true);
        else echo("No component selected");
      },
      "open-link": () => openComponentMenu(),
      "open-log-other-window": () => {
        const target = selectedRowTarget();
        const open = viewer?.currentSpec();
        const spec =
          open && (logFocused() || !target || statusRowKey(open) === target.key)
            ? open
            : target?.spec;
        if (spec) {
          persistView();
          displayOtherWindow(root, logBufferPath(spec), true);
        } else echo("No component selected");
      },
      "toggle-follow": () => {
        if (viewer) viewer.toggleFollow();
        else echo("Open a log pane first (RET)");
      },
      "toggle-wrap": () => {
        if (viewer) viewer.toggleWrap();
        else echo("Open a log pane first (RET)");
      },
      "cycle-source": () => {
        if (viewer) viewer.cycleSource();
        else echo("Open a log pane first (RET)");
      },
      "cycle-level": () => {
        if (viewer) viewer.cycleLevel();
        else echo("Open a log pane first (RET)");
      },
      "load-earlier": () => {
        if (viewer) viewer.loadEarlier();
        else echo("Open a log pane first (RET)");
      },
      "open-in-editor": () => {
        if (viewer) {
          void viewer.openInEditor();
          return;
        }
        const target = selectedRowTarget();
        if (!target) {
          echo("No component selected");
          return;
        }
        const opened = openInlineLog(target);
        void opened.openInEditor();
      },
      "copy-log-link": () => {
        if (viewer) {
          void viewer.copyLink();
          return;
        }
        const target = selectedRowTarget();
        if (!target) {
          echo("No component selected");
          return;
        }
        const md = markdownLinkForLog(target.spec, target.title);
        void copyToClipboard(md).then(
          () => echo(`Copied ${md}`),
          (err) => echo(`Copy failed: ${errorMessage(err)}`),
        );
      },
      "copy-log-text": () => {
        if (viewer) void viewer.copyVisible();
        else echo("Open a log pane first (RET)");
      },
      "toggle-line-selection": () => {
        if (logFocused()) viewer?.toggleSelection();
        else echo("Focus the log pane first (RET or s-n)");
      },
      "select-all-log-lines": () => {
        if (viewer) {
          focusLogPane();
          viewer.selectAll();
        } else {
          echo("Open a log pane first (RET)");
        }
      },
      "restart-component": () => {
        const target = selectedRowTarget();
        if (!target?.restart) {
          echo("The selected component does not support restart");
          return;
        }
        askConfirm(target.restart);
      },
      reload: () => {
        void fetchSnapshot(true);
        void fetchMetrics();
        if (showAllClosed) void fetchClosedRunners(false);
        viewer?.reload();
      },
      search: () => {
        if (logFocused()) {
          viewer?.focusFilter();
        } else {
          searchInput.focus();
          searchInput.select();
        }
      },
      "toggle-closed-runners": () => toggleAllClosed(),
      "ack-issues": () => {
        if (!snapshot || snapshot.issues.length === 0) {
          echo("No active issues to dismiss");
        } else if (hasTransientIssues(snapshot.issues)) {
          void ackTransientIssues();
        } else {
          void dismissAllIssues();
        }
      },
      "close-log": () => {
        if (expandedChartId !== null) closeExpandedChart();
        else if (viewer) closeInlineLog();
        else {
          persistView();
          go(root, "/");
        }
      },
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    function stepPart(direction: "up" | "down" | "left" | "right"): boolean {
      const focus = document.activeElement;
      if (focus === searchInput) {
        if (direction === "down") {
          searchInput.blur();
          focusListPane();
          return true;
        }
        return false;
      }
      if (viewer?.isFilterFocused()) {
        if (direction === "down") {
          focusLogPane();
          return true;
        }
        if (direction === "up" || direction === "left") {
          focusListPane();
          return true;
        }
        return false;
      }
      if (!viewer) return false;
      if (
        focusPane === "list" &&
        (direction === "down" || direction === "right")
      ) {
        focusLogPane();
        return true;
      }
      if (focusPane === "log" && (direction === "up" || direction === "left")) {
        focusListPane();
        return true;
      }
      return false;
    }

    const {
      bindKeys,
      moveSelection,
      recenter,
      select,
      selectedItem,
      showCommandKeys,
      updateSelection,
    } = registerKeys(
      root,
      {
        table: STATUS,
        place: start.place,
        run: RUN,
        items: "#status-sections .comp-row[data-key]",
        onSelect: () => {
          persistView();
        },
        point: {
          commands: {
            "select-all": () => {
              if (viewer) {
                focusLogPane();
                viewer.selectAll();
              } else {
                echo("Open a log pane first (RET)");
              }
            },
            "set-mark-command": () => {
              if (logFocused()) viewer?.toggleSelection();
              else echo("Focus the log pane first (RET or s-n)");
            },
            "kill-ring-save": () => {
              if (copyDomSelection()) return;
              if (viewer) void viewer.copyVisible();
              else echo("No text selected");
            },
            "goto-window-top-center-up": () => {
              if (logFocused()) viewer?.gotoWindowLine("up");
            },
            "goto-window-top-center-down": () => {
              if (logFocused()) viewer?.gotoWindowLine("down");
            },
          },
          drop: () => (viewer ? viewer.clearSelection() : false),
          fromPanel: () => {},
        },
        stepPart,
        scrollTarget: () =>
          logFocused() ? (viewer?.scrollElement() ?? ledgerEl) : ledgerEl,
        closePanel: () => {
          if (expandedChartId !== null) {
            closeExpandedChart();
            return true;
          }
          if (viewer?.isFilterFocused()) {
            viewer.focus();
            return true;
          }
          if (logFocused()) {
            focusListPane();
            return true;
          }
          return false;
        },
      },
      signal,
    );
    bindKeys(savedKeys("status"), savedKeys("palette"));
    showCommandKeys();

    function toggleAllClosed(): void {
      showAllClosed = !showAllClosed;
      persistView();
      if (showAllClosed) void fetchClosedRunners(false);
      else render();
    }

    // -----------------------------------------------------------------------
    // DOM Event listeners

    liveUndoBtn.addEventListener("click", promptLiveUndo, { signal });
    issuesPill.addEventListener(
      "click",
      () => {
        const first = snapshot?.issues[0];
        if (first) openLogByLink(first.logLink);
      },
      { signal },
    );

    issuesList.addEventListener(
      "click",
      (e) => {
        const el = e.target as Element;
        const dismissBtn = el.closest<HTMLButtonElement>(
          'button[data-act="dismiss-issue"]',
        );
        if (dismissBtn?.dataset.issueId) {
          void dismissIssue(dismissBtn.dataset.issueId);
          return;
        }
        const btn = el.closest<HTMLButtonElement>("button[data-log]");
        if (btn?.dataset.log)
          openLogByLink(btn.dataset.log, e.ctrlKey || e.metaKey);
      },
      { signal },
    );

    dismissAllBtn.addEventListener(
      "click",
      () => {
        void dismissAllIssues();
      },
      { signal },
    );

    function setMachineFilter(next: string): void {
      machineFilter = next;
      persistView();
      renderMetrics();
      if (showAllClosed) void fetchClosedRunners(false);
      else render();
    }

    machineChips.addEventListener(
      "click",
      (e) => {
        const btn = (e.target as Element).closest<HTMLButtonElement>(
          "button[data-machine]",
        );
        if (!btn?.dataset.machine) return;
        setMachineFilter(btn.dataset.machine);
      },
      { signal },
    );

    metricsFoldBtn.addEventListener("click", () => toggleMetricsFold(false), {
      signal,
    });

    metricsRangesEl.addEventListener(
      "click",
      (e) => {
        const btn = (e.target as Element).closest<HTMLButtonElement>(
          "button[data-range]",
        );
        const next = btn?.dataset.range;
        if (!isValidMetricsRange(next) || next === metricsRange) return;
        setMetricsRange(next, false);
      },
      { signal },
    );

    metricsBodyEl.addEventListener(
      "click",
      (e) => {
        const el = e.target as Element;
        const filterBtn = el.closest<HTMLButtonElement>(
          'button[data-act="filter-machine"]',
        );
        if (filterBtn?.dataset.machine) {
          const picked = filterBtn.dataset.machine;
          setMachineFilter(
            picked !== "all" && machineFilter === picked ? "all" : picked,
          );
          return;
        }
        const toggleBtn = el.closest<HTMLButtonElement>(
          'button[data-act="toggle-load-mode"]',
        );
        if (toggleBtn) {
          toggleLoadMode(false);
          return;
        }
        const expandBtn = el.closest<HTMLButtonElement>(
          'button[data-act="expand-chart"]',
        );
        if (expandBtn?.dataset.chart) {
          openExpandedChart(expandBtn.dataset.chart);
          return;
        }
        const chartCard = el.closest<HTMLElement>(".chart-card[data-chart]");
        if (chartCard?.dataset.chart) {
          openExpandedChart(chartCard.dataset.chart);
        }
      },
      { signal },
    );

    chartExpandOverlayEl.addEventListener(
      "click",
      (e) => {
        const el = e.target as Element;
        const closeBtn = el.closest<HTMLButtonElement>(
          'button[data-act="close-expand"]',
        );
        if (closeBtn) {
          closeExpandedChart();
          return;
        }
        const tabBtn = el.closest<HTMLButtonElement>(
          'button[data-act="expand-chart"]',
        );
        if (tabBtn?.dataset.chart && tabBtn.dataset.chart !== expandedChartId) {
          openExpandedChart(tabBtn.dataset.chart);
          return;
        }
        const rangeBtn = el.closest<HTMLButtonElement>("button[data-range]");
        if (rangeBtn?.dataset.range) {
          const next = rangeBtn.dataset.range;
          if (isValidMetricsRange(next) && next !== metricsRange) {
            setMetricsRange(next, false);
          }
          return;
        }
        const filterBtn = el.closest<HTMLButtonElement>(
          'button[data-act="filter-machine"]',
        );
        if (filterBtn?.dataset.machine) {
          const picked = filterBtn.dataset.machine;
          setMachineFilter(
            picked !== "all" && machineFilter === picked ? "all" : picked,
          );
          return;
        }
        const toggleBtn = el.closest<HTMLButtonElement>(
          'button[data-act="toggle-load-mode"]',
        );
        if (toggleBtn) {
          toggleLoadMode(false);
          return;
        }
        if (el === chartExpandBodyEl) {
          closeExpandedChart();
        }
      },
      { signal },
    );

    if (typeof ResizeObserver !== "undefined") {
      let lastGridWidth = 0;
      let lastExpandW = 0;
      let lastExpandH = 0;
      const ro = new ResizeObserver(() => {
        if (expandedChartId !== null) {
          const w = chartExpandBodyEl.clientWidth;
          const h = chartExpandBodyEl.clientHeight;
          if (
            w > 0 &&
            h > 0 &&
            (Math.abs(w - lastExpandW) >= 8 || Math.abs(h - lastExpandH) >= 8)
          ) {
            lastExpandW = w;
            lastExpandH = h;
            if (metricsData) scheduleMetricsRender();
          }
          return;
        }
        const w = metricsGridEl.clientWidth;
        if (w > 0 && Math.abs(w - lastGridWidth) >= 8) {
          lastGridWidth = w;
          if (!metricsCollapsed && metricsData) scheduleMetricsRender();
        }
      });
      ro.observe(metricsGridEl);
      ro.observe(chartExpandBodyEl);
      signal.addEventListener("abort", () => ro.disconnect(), { once: true });
    }

    searchInput.addEventListener(
      "input",
      () => {
        search = searchInput.value;
        render();
        persistView();
        if (showAllClosed) {
          clearTimeout(searchTimer);
          searchTimer = setTimeout(() => void fetchClosedRunners(false), 250);
        }
      },
      { signal },
    );

    toggleClosedBtn.addEventListener("click", toggleAllClosed, { signal });

    sectionsEl.addEventListener(
      "click",
      (e) => {
        const el = e.target as Element;
        const btn = el.closest<HTMLButtonElement>("button[data-act]");
        if (btn) {
          e.stopPropagation();
          const act = btn.dataset.act;
          if (act === "open-log" && btn.dataset.log) {
            openLogByLink(btn.dataset.log, e.ctrlKey || e.metaKey);
            return;
          }
          if (act === "copy-link" && btn.dataset.log) {
            const spec = logOfLink(btn.dataset.log);
            if (!spec) return;
            const md = markdownLinkForLog(spec, btn.dataset.label);
            void copyToClipboard(md).then(
              () => echo(`Copied ${md}`),
              (err) => echo(`Copy failed: ${errorMessage(err)}`),
            );
            return;
          }
          if (act === "open-agent" && btn.dataset.agentLink) {
            persistView();
            followLink(root, btn.dataset.agentLink, e.ctrlKey || e.metaKey);
            return;
          }
          if (act === "restart-row" && btn.dataset.rowKey) {
            const restart = rowTargets.get(btn.dataset.rowKey)?.restart;
            if (restart) askConfirm(restart);
            return;
          }
          if (act === "reconnect-machine" && btn.dataset.machine) {
            echo(`Reconnecting ${btn.dataset.machine}…`);
            void postAction(
              `/api/status/machines/${encodeURIComponent(btn.dataset.machine)}/reconnect`,
              {},
              `Reconnected ${btn.dataset.machine}`,
              signal,
            ).then((ok) => {
              if (ok) void fetchSnapshot();
            });
            return;
          }
          if (act === "sync-machine" && btn.dataset.machine) {
            echo(`Syncing live code to ${btn.dataset.machine}…`);
            void postAction(
              `/api/status/machines/${encodeURIComponent(btn.dataset.machine)}/sync`,
              {},
              `Synced ${btn.dataset.machine}`,
              signal,
            ).then((ok) => {
              if (ok) void fetchSnapshot();
            });
            return;
          }
          if (act === "restart-copilot") {
            echo("Restarting Copilot LSP…");
            void postAction(
              "/api/copilot/restart",
              {},
              "Copilot LSP restarted",
              signal,
            ).then((ok) => {
              if (ok) void fetchSnapshot();
            });
            return;
          }
          if (act === "refresh-quota") {
            echo("Refreshing quota…");
            void postAction("/api/quota", {}, "Quota refreshed", signal).then(
              (ok) => {
                if (ok) void fetchSnapshot();
              },
            );
            return;
          }
          if (
            act === "reload-runner" &&
            btn.dataset.machine &&
            btn.dataset.id
          ) {
            echo(`Reloading runner logic for ${btn.dataset.id}…`);
            void postAction(
              `/api/status/runners/${encodeURIComponent(btn.dataset.machine)}/${encodeURIComponent(btn.dataset.id)}/reload`,
              {},
              `Reloaded ${btn.dataset.id}`,
              signal,
            ).then((ok) => {
              if (ok) void fetchSnapshot();
            });
            return;
          }
          if (
            act === "resume-runner" &&
            btn.dataset.machine &&
            btn.dataset.id
          ) {
            echo(`Resuming ${btn.dataset.id}…`);
            void postAction(
              `/api/closed/${encodeURIComponent(btn.dataset.machine)}/${encodeURIComponent(btn.dataset.id)}/resume`,
              {},
              `Resumed ${btn.dataset.id}`,
              signal,
            ).then((reply) => {
              if (reply && typeof reply.conversation === "string") {
                persistView();
                go(root, reply.conversation);
              } else if (reply) {
                void fetchSnapshot();
              }
            });
            return;
          }
          if (act === "more-closed") {
            void fetchClosedRunners(true);
            return;
          }
          return;
        }
        const row = el.closest<HTMLElement>(".comp-row[data-key]");
        if (!row?.dataset.key) return;
        pendingSelectedKey = null;
        select(row.dataset.key);
        persistView();
        const target = rowTargets.get(row.dataset.key);
        if (target) {
          if (e.ctrlKey || e.metaKey) {
            displayOtherWindow(root, logBufferPath(target.spec), true);
          } else {
            openInlineLog(target);
          }
        }
      },
      { signal },
    );

    ledgerEl.addEventListener(
      "scroll",
      () => {
        if (pendingScrollTop !== null) return;
        scheduleLedgerScrollPersist();
      },
      { signal, passive: true },
    );

    root.addEventListener(
      "click",
      (e) => {
        if ((e.target as Element).closest("a[href]")) persistView();
      },
      { capture: true, signal },
    );

    detailEl.addEventListener("focusin", () => setFocusPane("log"), { signal });
    detailEl.addEventListener("pointerdown", () => setFocusPane("log"), {
      signal,
    });
    ledgerEl.addEventListener(
      "pointerdown",
      (e) => {
        if (
          (e.target as Element).closest(
            'button[data-act="open-agent"], button[data-act="resume-runner"]',
          )
        ) {
          return;
        }
        setFocusPane("list");
      },
      { signal },
    );

    // Resizable splitter between ledger and docked LogViewer (wide view)
    splitterEl.addEventListener(
      "pointerdown",
      (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const box = layoutEl.getBoundingClientRect();
        if (box.width <= 0) return;
        splitterEl.setPointerCapture(e.pointerId);
        const onMove = (m: PointerEvent) => {
          const frac = (m.clientX - box.left) / box.width;
          splitRatio = Math.max(MIN_SPLIT, Math.min(MAX_SPLIT, frac));
          layoutEl.style.setProperty(
            "--split",
            `${Math.round(splitRatio * 100)}%`,
          );
        };
        splitterEl.addEventListener("pointermove", onMove, { signal });
        splitterEl.addEventListener(
          "lostpointercapture",
          () => {
            splitterEl.removeEventListener("pointermove", onMove);
            persistView();
          },
          { once: true, signal },
        );
      },
      { signal },
    );

    const hooks = {
      render,
      changed(change?: Change) {
        if (change?.type === "config") {
          bindKeys(change.config.keys.status, change.config.keys.palette);
        }
      },
      onMetric: handleMetricEvent,
    };
    views.add(hooks);
    signal.addEventListener("abort", () => views.delete(hooks), { once: true });

    viewReady = true;
    render();
    void fetchMetrics();
    if (showAllClosed) void fetchClosedRunners(false);
    if (openLogLink) {
      const spec = logOfLink(openLogLink);
      if (spec) {
        const key = statusRowKey(spec);
        const target = rowTargets.get(key);
        openInlineLog(
          {
            spec,
            title: target?.title ?? logTargetLabel(spec),
            running: target?.running ?? true,
            unitErrors: target?.unitErrors,
          },
          initialFocusPane === "log",
        );
      }
    }
    persistView();

    return {
      snapshot: currentViewState,
      restored: Promise.resolve(),
    };
  }

  return {
    title: () => {
      const n = snapshot?.issues.length ?? 0;
      return n > 0 ? `Status (${n})` : "Status";
    },
    view,
    live: () => ({ snapshot, loadError }),
    snapshot: () => ({}),
    changed: (change) => {
      for (const v of views) v.changed(change);
    },
  };
}
