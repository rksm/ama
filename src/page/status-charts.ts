// System metrics cards, capacity verdicts, and synchronized SVG time-series
// diagrams for /status. Pure helpers (capacity assessment, formatting, chart
// geometry) are exported for direct unit testing; DOM rendering uses plain
// SVG/HTML with zero framework dependencies.

import {
  type MachineMetricSample,
  type MachineMetricsSeries,
  METRICS_RANGES,
  type MetricsRange,
} from "../shared/status.ts";
import { esc } from "./html.ts";
import { formatBytes } from "./status-helpers.ts";

/** Sorts machines online-first while preserving their original order within each group. */
export function sortMachinesOnlineFirst<T extends { online: boolean }>(
  machines: readonly T[],
): T[] {
  return [...machines].sort((a, b) =>
    a.online === b.online ? 0 : a.online ? -1 : 1,
  );
}

/**
 * Steps the machine filter (`"all"` followed by machine labels online-first)
 * by `delta` with wrap-around.
 */
export function stepMachineFilter(
  current: string,
  machines: readonly { id?: string; label: string; online: boolean }[],
  delta: number,
): string {
  const ordered = sortMachinesOnlineFirst(machines);
  const items = ["all", ...ordered.map((m) => m.label)];
  if (items.length <= 1) return "all";
  let idx = items.indexOf(current);
  if (idx === -1) {
    const byId = ordered.findIndex((m) => m.id === current);
    idx = byId >= 0 ? byId + 1 : 0;
  }
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 1;
  const next = (((idx + step) % items.length) + items.length) % items.length;
  return items[next] ?? "all";
}

/** Steps the metrics time range by `delta` (-1 = shorter/zoom-in, +1 = longer/zoom-out), clamped at bounds. */
export function stepMetricsRange(
  current: MetricsRange,
  delta: number,
): MetricsRange {
  const idx = METRICS_RANGES.indexOf(current);
  const base = idx >= 0 ? idx : 1;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 1;
  const next = Math.max(0, Math.min(METRICS_RANGES.length - 1, base + step));
  return METRICS_RANGES[next] ?? current;
}

/** Distinct light-dark series color variables defined in status.css. */
export const MACHINE_COLORS = [
  "var(--m1)",
  "var(--m2)",
  "var(--m3)",
  "var(--m4)",
  "var(--m5)",
  "var(--m6)",
  "var(--m7)",
  "var(--m8)",
] as const;

export type CapacityLevel = "ok" | "warn" | "err" | "idle" | "off";

export interface CapacityVerdict {
  level: CapacityLevel;
  label: string;
  detail: string;
  cpuPct: number | null;
  load1: number | null;
  loadPerCore: number | null;
  memPct: number | null;
  diskPct: number | null;
  swapPct: number | null;
}

/** Computes a machine's at-a-glance capacity verdict and percentage breakdown. */
export function machineCapacity(
  machine: MachineMetricsSeries,
): CapacityVerdict {
  const s = machine.latest;
  if (!machine.online) {
    return {
      level: "off",
      label: "offline",
      detail: "Machine is offline",
      cpuPct: null,
      load1: null,
      loadPerCore: null,
      memPct: null,
      diskPct: null,
      swapPct: null,
    };
  }
  if (!s) {
    return {
      level: "idle",
      label: "waiting",
      detail: "Waiting for first metrics sample",
      cpuPct: null,
      load1: null,
      loadPerCore: null,
      memPct: null,
      diskPct: null,
      swapPct: null,
    };
  }

  const cpus = s.cpus ?? machine.cpus;
  const cpuPct = s.cpuPct;
  const load1 = s.load1;
  const loadPerCore =
    load1 !== null && cpus !== null && cpus > 0 ? load1 / cpus : null;
  const memPct =
    s.memUsedBytes !== null && s.memTotalBytes !== null && s.memTotalBytes > 0
      ? Math.min(100, Math.max(0, (s.memUsedBytes / s.memTotalBytes) * 100))
      : null;
  const swapPct =
    s.swapUsedBytes !== null &&
    s.swapTotalBytes !== null &&
    s.swapTotalBytes > 0
      ? Math.min(100, Math.max(0, (s.swapUsedBytes / s.swapTotalBytes) * 100))
      : null;
  const diskPct =
    s.diskFreeBytes !== null &&
    s.diskTotalBytes !== null &&
    s.diskTotalBytes > 0
      ? Math.min(
          100,
          Math.max(
            0,
            ((s.diskTotalBytes - s.diskFreeBytes) / s.diskTotalBytes) * 100,
          ),
        )
      : null;
  const diskFreeGb =
    s.diskFreeBytes !== null ? s.diskFreeBytes / 1024 ** 3 : null;

  const errs: string[] = [];
  const warns: string[] = [];

  if (
    (diskPct !== null && diskPct >= 92) ||
    (diskFreeGb !== null && diskFreeGb < 5)
  ) {
    errs.push("low disk");
  } else if (
    (diskPct !== null && diskPct >= 85) ||
    (diskFreeGb !== null && diskFreeGb < 15)
  ) {
    warns.push("disk warm");
  }

  if (memPct !== null && memPct >= 92) {
    errs.push("high mem");
  } else if (memPct !== null && memPct >= 80) {
    warns.push("mem high");
  }

  if (
    (cpuPct !== null && cpuPct >= 90) ||
    (loadPerCore !== null && loadPerCore >= 1.25)
  ) {
    errs.push("heavy load");
  } else if (
    (cpuPct !== null && cpuPct >= 70) ||
    (loadPerCore !== null && loadPerCore >= 0.75)
  ) {
    warns.push("busy");
  }

  if (errs.length > 0) {
    return {
      level: "err",
      label: errs[0] as string,
      detail: `Constrained: ${[...errs, ...warns].join(", ")}`,
      cpuPct,
      load1,
      loadPerCore,
      memPct,
      diskPct,
      swapPct,
    };
  }
  if (warns.length > 0) {
    return {
      level: "warn",
      label: warns[0] as string,
      detail: `Elevated: ${warns.join(", ")}`,
      cpuPct,
      load1,
      loadPerCore,
      memPct,
      diskPct,
      swapPct,
    };
  }
  return {
    level: "ok",
    label: "ready",
    detail: "Plenty of headroom for new work",
    cpuPct,
    load1,
    loadPerCore,
    memPct,
    diskPct,
    swapPct,
  };
}

/** Severity level for a percentage bar (CPU, memory, disk). */
export function meterLevel(
  pct: number | null,
  warnAt: number,
  errAt: number,
): "ok" | "warn" | "err" {
  if (pct === null) return "ok";
  if (pct >= errAt) return "err";
  if (pct >= warnAt) return "warn";
  return "ok";
}

/** Formats a byte/sec rate (`0 B/s`, `48.2 KB/s`, `12 MB/s`, `—`). */
export function formatRate(bytesPerSec: number | null | undefined): string {
  if (
    bytesPerSec === null ||
    bytesPerSec === undefined ||
    !Number.isFinite(bytesPerSec) ||
    bytesPerSec < 0
  ) {
    return "—";
  }
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  const units = ["KB/s", "MB/s", "GB/s", "TB/s"];
  let value = bytesPerSec / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** Formats a percentage value (`4.2%`, `68%`, `—`). */
export function formatPct(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return "—";
  return pct >= 10 || pct === 0 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

/** Computes a clean axis ceiling at or above `v` using decimal steps. */
export function niceMax(v: number, floor = 1): number {
  const target = Math.max(v, floor);
  const power = 10 ** Math.floor(Math.log10(target));
  return (
    [1, 1.5, 2, 2.5, 5, 10].map((m) => m * power).find((x) => x >= target) ??
    target
  );
}

/** Computes a clean axis ceiling for bytes/sec rates using binary (1024) steps. */
export function niceByteRateMax(v: number): number {
  if (!(v > 0)) return 1024;
  let unit = 1;
  while (v / unit >= 1024 && unit < 1024 ** 4) unit *= 1024;
  const scaled = v / unit;
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1024].find(
    (s) => s >= scaled,
  );
  return (step ?? 1024) * unit;
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const pad2 = (n: number): string => String(n).padStart(2, "0");

export function formatAxisTime(ts: number, range: MetricsRange): string {
  const d = new Date(ts);
  if (range === "7d") {
    return `${MONTHS[d.getMonth()] ?? ""} ${d.getDate()}`;
  }
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatTooltipTime(ts: number, range: MetricsRange): string {
  const d = new Date(ts);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (range === "15m") return `${hm}:${pad2(d.getSeconds())}`;
  if (range === "24h" || range === "7d") {
    return `${MONTHS[d.getMonth()] ?? ""} ${d.getDate()} ${hm}`;
  }
  return hm;
}

/**
 * Merges a live incremental `sample` into a `MachineMetricsSeries`, keeping
 * points within `[from, to]` and aligned to `stepMs`.
 */
export function appendLiveMetricPoint(
  series: MachineMetricsSeries,
  sample: MachineMetricSample,
  spanMs: number,
  stepMs: number,
): MachineMetricsSeries {
  const cutoff = sample.at - spanMs;
  const bucketAt = Math.floor(sample.at / stepMs) * stepMs;
  const points = series.points.filter((p) => p.at >= cutoff);
  const last = points[points.length - 1];
  const bucketed: MachineMetricSample = { ...sample, at: bucketAt };
  if (last && last.at === bucketAt) {
    points[points.length - 1] = bucketed;
  } else if (!last || bucketAt > last.at) {
    points.push(bucketed);
  }
  return {
    ...series,
    cpus: sample.cpus ?? series.cpus,
    latest: sample,
    points,
  };
}

// ---------------------------------------------------------------------------
// Chart specification & SVG rendering

export interface MetricSeriesPoint {
  at: number;
  value: number | null;
  /** Optional rich detail text for hover tooltip (replaces plain value format). */
  detail?: string;
}

export interface MetricChartLine {
  id: string;
  label: string;
  color: string;
  points: MetricSeriesPoint[];
  area?: boolean;
  dash?: boolean;
}

export interface MetricChartSpec {
  id: string;
  title: string;
  subtitle?: string;
  lines: MetricChartLine[];
  formatTick: (v: number) => string;
  formatValue: (v: number) => string;
  fixedMax?: number;
  minMax?: number;
  byteRate?: boolean;
  refLine?: { value: number; label: string; warn?: boolean };
  /** Optional header toggle button (e.g. Load /core vs Raw). */
  toggle?: { label: string; active: boolean; action: string };
}

/** Finds the point in a sorted array closest to `at` within `maxDistMs`. */
export function nearestPoint(
  points: readonly MetricSeriesPoint[],
  at: number,
  maxDistMs: number,
): MetricSeriesPoint | null {
  if (points.length === 0) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((points[mid] as MetricSeriesPoint).at < at) lo = mid + 1;
    else hi = mid;
  }
  let best: MetricSeriesPoint | null = null;
  let bestDist = maxDistMs + 1;
  for (const idx of [lo - 1, lo, lo + 1]) {
    const p = points[idx];
    if (!p || p.value === null) continue;
    const dist = Math.abs(p.at - at);
    if (dist < bestDist) {
      bestDist = dist;
      best = p;
    }
  }
  return bestDist <= maxDistMs ? best : null;
}

/**
 * Evaluates a line's value at `at`, using linear interpolation between adjacent
 * non-null points when `at` falls within a continuous segment (`<= gapThreshold`),
 * or falling back to `nearestPoint` within `maxSnapDist`.
 */
export function lineValueAt(
  points: readonly MetricSeriesPoint[],
  at: number,
  gapThreshold: number,
  maxSnapDist: number,
): number | null {
  if (points.length === 0) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((points[mid] as MetricSeriesPoint).at < at) lo = mid + 1;
    else hi = mid;
  }
  const right = points[lo];
  const left = lo > 0 ? points[lo - 1] : undefined;
  if (
    left &&
    right &&
    left.value !== null &&
    right.value !== null &&
    left.at <= at &&
    at <= right.at &&
    right.at - left.at > 0 &&
    right.at - left.at <= gapThreshold
  ) {
    const frac = (at - left.at) / (right.at - left.at);
    return left.value + frac * (right.value - left.value);
  }
  return nearestPoint(points, at, maxSnapDist)?.value ?? null;
}

/**
 * Finds the ID of the polyline closest vertically to `cursorY` at timestamp
 * `hoverAt`, or null if no line has data near `hoverAt`.
 */
export function closestLineAt(
  lines: readonly MetricChartLine[],
  hoverAt: number,
  cursorY: number,
  yOf: (v: number) => number,
  gapThreshold: number,
  maxSnapDist: number,
): string | null {
  let bestId: string | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    const val = lineValueAt(line.points, hoverAt, gapThreshold, maxSnapDist);
    if (val === null || !Number.isFinite(val)) continue;
    const dist = Math.abs(yOf(val) - cursorY);
    if (dist < bestDist) {
      bestDist = dist;
      bestId = line.id;
    }
  }
  return bestId;
}

/** Builds the 6 metric chart specs for the currently visible machines. */
export function buildMetricCharts(
  visibleMachines: readonly MachineMetricsSeries[],
  colorOf: (machineId: string) => string,
  opts: { loadPerCore: boolean },
): MetricChartSpec[] {
  const single = visibleMachines.length === 1;
  const only = single ? (visibleMachines[0] as MachineMetricsSeries) : null;

  const pctDisk = (s: MachineMetricSample): number | null =>
    s.diskFreeBytes !== null &&
    s.diskTotalBytes !== null &&
    s.diskTotalBytes > 0
      ? Math.round(
          ((s.diskTotalBytes - s.diskFreeBytes) / s.diskTotalBytes) * 1000,
        ) / 10
      : null;

  const pctMem = (s: MachineMetricSample): number | null =>
    s.memUsedBytes !== null && s.memTotalBytes !== null && s.memTotalBytes > 0
      ? Math.round((s.memUsedBytes / s.memTotalBytes) * 1000) / 10
      : null;

  const pctSwap = (s: MachineMetricSample): number | null =>
    s.swapUsedBytes !== null &&
    s.swapTotalBytes !== null &&
    s.swapTotalBytes > 0
      ? Math.round((s.swapUsedBytes / s.swapTotalBytes) * 1000) / 10
      : null;

  // 1. CPU Usage (%)
  const cpuLines: MetricChartLine[] = visibleMachines.map((m) => ({
    id: m.id,
    label: m.label,
    color: colorOf(m.id),
    area: single,
    points: m.points.map((p) => {
      const agents =
        p.workingAgents !== undefined && p.openAgents !== undefined
          ? ` · ${p.workingAgents}/${p.openAgents} active`
          : "";
      const loadStr = p.load1 !== null ? ` · load ${p.load1.toFixed(2)}` : "";
      return {
        at: p.at,
        value: p.cpuPct,
        detail:
          p.cpuPct !== null
            ? `${formatPct(p.cpuPct)}${loadStr}${agents}`
            : undefined,
      };
    }),
  }));

  // 2. Load Average (1m) — per-core or raw
  const loadPerCore = opts.loadPerCore;
  const loadLines: MetricChartLine[] = visibleMachines.map((m) => ({
    id: m.id,
    label: m.label,
    color: colorOf(m.id),
    area: single,
    points: m.points.map((p) => {
      const cpus = p.cpus ?? m.cpus;
      if (p.load1 === null) return { at: p.at, value: null };
      if (loadPerCore) {
        if (!cpus || cpus <= 0) return { at: p.at, value: null };
        const ratio = Math.round((p.load1 / cpus) * 100) / 100;
        return {
          at: p.at,
          value: ratio,
          detail: `${ratio.toFixed(2)}× (${p.load1.toFixed(2)} / ${cpus}c)`,
        };
      }
      return {
        at: p.at,
        value: p.load1,
        detail: cpus
          ? `${p.load1.toFixed(2)} (${(p.load1 / cpus).toFixed(2)}× of ${cpus}c)`
          : p.load1.toFixed(2),
      };
    }),
  }));

  // 3. Memory Usage (%)
  const memLines: MetricChartLine[] = visibleMachines.map((m) => ({
    id: m.id,
    label: m.label,
    color: colorOf(m.id),
    area: single,
    points: m.points.map((p) => {
      const pct = pctMem(p);
      const swap =
        p.swapUsedBytes !== null && p.swapUsedBytes > 0
          ? ` · swap ${formatBytes(p.swapUsedBytes)}`
          : "";
      return {
        at: p.at,
        value: pct,
        detail:
          pct !== null
            ? `${formatPct(pct)} (${formatBytes(p.memUsedBytes)} / ${formatBytes(p.memTotalBytes)})${swap}`
            : undefined,
      };
    }),
  }));
  if (only) {
    const hasSwap = only.points.some(
      (p) => p.swapUsedBytes !== null && p.swapUsedBytes > 0,
    );
    if (hasSwap) {
      memLines.push({
        id: `${only.id}:swap`,
        label: "Swap",
        color: "var(--needs)",
        dash: true,
        points: only.points.map((p) => {
          const pct = pctSwap(p);
          return {
            at: p.at,
            value: pct,
            detail:
              pct !== null
                ? `${formatPct(pct)} (${formatBytes(p.swapUsedBytes)} / ${formatBytes(p.swapTotalBytes)})`
                : undefined,
          };
        }),
      });
    }
  }

  // 4. Network Throughput (RX + TX)
  const netLines: MetricChartLine[] = only
    ? [
        {
          id: `${only.id}:rx`,
          label: "RX ↓",
          color: "var(--m1)",
          area: true,
          points: only.points.map((p) => ({
            at: p.at,
            value: p.netRxBytesPerSec,
            detail:
              p.netRxBytesPerSec !== null
                ? `↓ ${formatRate(p.netRxBytesPerSec)}`
                : undefined,
          })),
        },
        {
          id: `${only.id}:tx`,
          label: "TX ↑",
          color: "var(--m2)",
          points: only.points.map((p) => ({
            at: p.at,
            value: p.netTxBytesPerSec,
            detail:
              p.netTxBytesPerSec !== null
                ? `↑ ${formatRate(p.netTxBytesPerSec)}`
                : undefined,
          })),
        },
      ]
    : visibleMachines.map((m) => ({
        id: m.id,
        label: m.label,
        color: colorOf(m.id),
        points: m.points.map((p) => {
          if (p.netRxBytesPerSec === null && p.netTxBytesPerSec === null) {
            return { at: p.at, value: null };
          }
          const rx = p.netRxBytesPerSec ?? 0;
          const tx = p.netTxBytesPerSec ?? 0;
          return {
            at: p.at,
            value: rx + tx,
            detail: `${formatRate(rx + tx)} (↓ ${formatRate(rx)} · ↑ ${formatRate(tx)})`,
          };
        }),
      }));

  // 5. Disk I/O (Read + Write)
  const ioLines: MetricChartLine[] = only
    ? [
        {
          id: `${only.id}:read`,
          label: "Read",
          color: "var(--m3)",
          area: true,
          points: only.points.map((p) => ({
            at: p.at,
            value: p.diskReadBytesPerSec,
            detail:
              p.diskReadBytesPerSec !== null
                ? `R ${formatRate(p.diskReadBytesPerSec)}`
                : undefined,
          })),
        },
        {
          id: `${only.id}:write`,
          label: "Write",
          color: "var(--m4)",
          points: only.points.map((p) => ({
            at: p.at,
            value: p.diskWriteBytesPerSec,
            detail:
              p.diskWriteBytesPerSec !== null
                ? `W ${formatRate(p.diskWriteBytesPerSec)}`
                : undefined,
          })),
        },
      ]
    : visibleMachines.map((m) => ({
        id: m.id,
        label: m.label,
        color: colorOf(m.id),
        points: m.points.map((p) => {
          if (
            p.diskReadBytesPerSec === null &&
            p.diskWriteBytesPerSec === null
          ) {
            return { at: p.at, value: null };
          }
          const rd = p.diskReadBytesPerSec ?? 0;
          const wr = p.diskWriteBytesPerSec ?? 0;
          return {
            at: p.at,
            value: rd + wr,
            detail: `${formatRate(rd + wr)} (R ${formatRate(rd)} · W ${formatRate(wr)})`,
          };
        }),
      }));

  // 6. Disk Usage (%)
  const diskLines: MetricChartLine[] = visibleMachines.map((m) => ({
    id: m.id,
    label: m.label,
    color: colorOf(m.id),
    area: single,
    points: m.points.map((p) => {
      const pct = pctDisk(p);
      return {
        at: p.at,
        value: pct,
        detail:
          pct !== null
            ? `${formatPct(pct)} (${formatBytes(p.diskFreeBytes)} free / ${formatBytes(p.diskTotalBytes)})`
            : undefined,
      };
    }),
  }));

  const onlyCpus = only?.cpus ?? only?.latest?.cpus ?? null;
  const loadRef = loadPerCore
    ? { value: 1, label: "1.0×", warn: true }
    : onlyCpus
      ? { value: onlyCpus, label: `${onlyCpus}c`, warn: true }
      : undefined;

  return [
    {
      id: "cpu",
      title: "CPU Usage",
      subtitle: "% busy",
      lines: cpuLines,
      fixedMax: 100,
      formatTick: (v) => `${Math.round(v)}%`,
      formatValue: (v) => formatPct(v),
      refLine: { value: 80, label: "80%", warn: true },
    },
    {
      id: "load",
      title: loadPerCore ? "Load / Core (1m)" : "Load Average (1m)",
      subtitle: loadPerCore ? "1.0× = all cores" : "runnable queue",
      lines: loadLines,
      minMax: loadPerCore ? 1.2 : Math.max(1, onlyCpus ?? 1),
      formatTick: (v) => (loadPerCore ? `${v.toFixed(1)}×` : v.toFixed(1)),
      formatValue: (v) => (loadPerCore ? `${v.toFixed(2)}×` : v.toFixed(2)),
      refLine: loadRef,
      toggle: {
        label: loadPerCore ? "Per core" : "Raw",
        active: loadPerCore,
        action: "toggle-load-mode",
      },
    },
    {
      id: "mem",
      title: "Memory Usage",
      subtitle: only ? "RAM + swap %" : "% RAM used",
      lines: memLines,
      fixedMax: 100,
      formatTick: (v) => `${Math.round(v)}%`,
      formatValue: (v) => formatPct(v),
      refLine: { value: 85, label: "85%", warn: true },
    },
    {
      id: "net",
      title: "Network",
      subtitle: single ? "RX ↓ / TX ↑" : "RX + TX",
      lines: netLines,
      byteRate: true,
      formatTick: (v) => formatRate(v),
      formatValue: (v) => formatRate(v),
    },
    {
      id: "disk-io",
      title: "Disk I/O",
      subtitle: single ? "Read / Write" : "Read + Write",
      lines: ioLines,
      byteRate: true,
      formatTick: (v) => formatRate(v),
      formatValue: (v) => formatRate(v),
    },
    {
      id: "disk",
      title: "Disk Space",
      subtitle: "% used",
      lines: diskLines,
      fixedMax: 100,
      formatTick: (v) => `${Math.round(v)}%`,
      formatValue: (v) => formatPct(v),
      refLine: { value: 90, label: "90%", warn: true },
    },
  ];
}

// ---------------------------------------------------------------------------
// Capacity cards HTML

export function renderCapacityCardHtml(
  machine: MachineMetricsSeries,
  color: string,
  active: boolean,
): string {
  const cap = machineCapacity(machine);
  const s = machine.latest;
  const cpus = s?.cpus ?? machine.cpus;
  const cpuText =
    cap.cpuPct !== null
      ? `${formatPct(cap.cpuPct)}${cap.load1 !== null ? ` · ${cap.load1.toFixed(1)}` : ""}`
      : cap.load1 !== null
        ? `load ${cap.load1.toFixed(2)}`
        : "—";
  const memText =
    cap.memPct !== null && s
      ? `${formatBytes(s.memUsedBytes)} / ${formatBytes(s.memTotalBytes)}`
      : "—";
  const diskText =
    cap.diskPct !== null && s ? `${formatBytes(s.diskFreeBytes)} free` : "—";
  const netText =
    s && (s.netRxBytesPerSec !== null || s.netTxBytesPerSec !== null)
      ? `↓ ${formatRate(s.netRxBytesPerSec)} · ↑ ${formatRate(s.netTxBytesPerSec)}`
      : null;
  const ioText =
    s && (s.diskReadBytesPerSec !== null || s.diskWriteBytesPerSec !== null)
      ? `R ${formatRate(s.diskReadBytesPerSec)} · W ${formatRate(s.diskWriteBytesPerSec)}`
      : null;
  const dotCls =
    cap.level === "off"
      ? "off"
      : cap.level === "err"
        ? "err"
        : cap.level === "warn"
          ? "warn"
          : cap.level === "idle"
            ? "idle"
            : "ok";
  const pillCls =
    cap.level === "err"
      ? "err"
      : cap.level === "warn"
        ? "warn"
        : cap.level === "ok"
          ? "ok"
          : "dim";

  const cpuBarW =
    cap.cpuPct !== null ? Math.min(100, Math.max(0, cap.cpuPct)) : 0;
  const memBarW =
    cap.memPct !== null ? Math.min(100, Math.max(0, cap.memPct)) : 0;
  const diskBarW =
    cap.diskPct !== null ? Math.min(100, Math.max(0, cap.diskPct)) : 0;
  const cpuBarLvl = meterLevel(cap.cpuPct, 70, 90);
  const memBarLvl = meterLevel(cap.memPct, 80, 92);
  const diskBarLvl = meterLevel(cap.diskPct, 85, 92);

  const subMeta = [
    cpus ? `${cpus}c` : null,
    machine.online
      ? `${machine.workingAgents}/${machine.openAgents} working`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const foot = [
    netText ? `<span>Net ${esc(netText)}</span>` : "",
    ioText ? `<span>IO ${esc(ioText)}</span>` : "",
  ]
    .filter(Boolean)
    .join("");

  return `
    <button type="button" class="cap-card${active ? " is-active" : ""}${!machine.online ? " is-offline" : ""}" data-act="filter-machine" data-machine="${esc(machine.label)}" style="--mc:${color}" title="${esc(cap.detail)} — click to filter">
      <div class="cap-head">
        <span class="dot ${dotCls}" aria-hidden="true"></span>
        <span class="cap-name">${esc(machine.label)}</span>
        <span class="stat-pill cap-pill ${pillCls}">${esc(cap.label)}</span>
      </div>
      ${subMeta ? `<div class="cap-sub">${esc(subMeta)}</div>` : ""}
      <div class="cap-meters">
        <div class="cap-meter">
          <span class="cap-k">CPU</span>
          <span class="cap-track"><i class="lvl-${cpuBarLvl}" style="width:${cpuBarW.toFixed(1)}%"></i></span>
          <span class="cap-v">${esc(cpuText)}</span>
        </div>
        <div class="cap-meter">
          <span class="cap-k">MEM</span>
          <span class="cap-track"><i class="lvl-${memBarLvl}" style="width:${memBarW.toFixed(1)}%"></i></span>
          <span class="cap-v">${esc(memText)}</span>
        </div>
        <div class="cap-meter">
          <span class="cap-k">DSK</span>
          <span class="cap-track"><i class="lvl-${diskBarLvl}" style="width:${diskBarW.toFixed(1)}%"></i></span>
          <span class="cap-v">${esc(diskText)}</span>
        </div>
      </div>
      ${foot ? `<div class="cap-foot">${foot}</div>` : ""}
    </button>`;
}

// ---------------------------------------------------------------------------
// Interactive synchronized SVG charts renderer

interface TipRow {
  name: string;
  value: string;
  color?: string;
  /** True for the polyline closest to the pointer cursor. */
  active?: boolean;
}

export interface MetricsTooltip {
  show(event: PointerEvent, head: string, rows: readonly TipRow[]): void;
  hide(): void;
  destroy(): void;
}

export function createMetricsTooltip(root: HTMLElement): MetricsTooltip {
  const tip = document.createElement("div");
  tip.className = "metrics-tip";
  tip.hidden = true;
  root.append(tip);
  return {
    show(event: PointerEvent, head: string, rows: readonly TipRow[]): void {
      const title = document.createElement("div");
      title.className = "head";
      title.textContent = head;
      tip.replaceChildren(
        title,
        ...rows.map((r) => {
          const row = document.createElement("div");
          row.className = r.active ? "row is-closest" : "row";
          if (r.color) {
            const swatch = document.createElement("i");
            swatch.className = "swatch";
            swatch.style.setProperty("--c", r.color);
            row.append(swatch);
          }
          const name = document.createElement("span");
          name.className = "of";
          name.textContent = r.name;
          const val = document.createElement("b");
          val.textContent = r.value;
          row.append(name, val);
          return row;
        }),
      );
      tip.hidden = false;
      const box = (root.closest(".window") ?? root).getBoundingClientRect();
      const x = event.clientX - box.left;
      const y = event.clientY - box.top;
      const { offsetWidth: w, offsetHeight: h } = tip;
      tip.style.left = `${Math.max(6, Math.min(box.width - w - 6, x + 14))}px`;
      tip.style.top = `${Math.max(6, y + 16 + h > box.height ? y - h - 10 : y + 16)}px`;
    },
    hide(): void {
      tip.hidden = true;
    },
    destroy(): void {
      tip.remove();
    },
  };
}

interface MountedChart {
  spec: MetricChartSpec;
  svg: SVGSVGElement;
  linesLayer: SVGGElement | null;
  areasLayer: SVGGElement | null;
  crosshair: SVGLineElement;
  dotsGroup: SVGGElement;
  width: number;
  height: number;
  left: number;
  right: number;
  head: number;
  plot: number;
  max: number;
  from: number;
  to: number;
  yOf: (v: number) => number;
}

interface BuiltSvg {
  svgHtml: string;
  width: number;
  height: number;
  left: number;
  right: number;
  head: number;
  plot: number;
  max: number;
  yOf: (v: number) => number;
}

function buildChartSvg(
  spec: MetricChartSpec,
  meta: {
    from: number;
    to: number;
    stepMs: number;
    range: MetricsRange;
    width: number;
    height: number;
    expanded?: boolean;
  },
): BuiltSvg {
  const { from, to, stepMs, range, width: W, height: H, expanded } = meta;
  const span = Math.max(1, to - from);
  const gapThreshold = Math.max(stepMs * 3.5, 45_000);
  const head = expanded ? 16 : 8;
  const bottom = expanded ? 28 : 20;
  const rightPad = expanded ? 18 : 8;
  const plot = Math.max(40, H - head - bottom);

  let dataMax = 0;
  let totalPoints = 0;
  for (const line of spec.lines) {
    for (const p of line.points) {
      if (p.value !== null && Number.isFinite(p.value)) {
        totalPoints++;
        if (p.value > dataMax) dataMax = p.value;
      }
    }
  }

  const max =
    spec.fixedMax !== undefined
      ? spec.fixedMax
      : spec.byteRate
        ? niceByteRateMax(dataMax)
        : niceMax(dataMax, spec.minMax ?? 1);

  const maxLabel = spec.formatTick(max);
  const left = Math.max(
    expanded ? 50 : 42,
    Math.min(78, maxLabel.length * 7 + 12),
  );
  const right = W - rightPad;
  const plotW = Math.max(1, right - left);
  const xOf = (at: number) => left + ((at - from) / span) * plotW;
  const yOf = (v: number) =>
    head + plot - (Math.min(max, Math.max(0, v)) / max) * plot;

  let svg = "";

  // Horizontal gridlines & Y ticks
  const gridFracs =
    expanded && H >= 240 ? [0, 0.25, 0.5, 0.75, 1] : [0, 0.5, 1];
  for (const frac of gridFracs) {
    const y = yOf(max * frac);
    svg += `<line class="grid" x1="${left}" x2="${right}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/>`;
    svg += `<text class="y-tick" x="${left - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${esc(spec.formatTick(max * frac))}</text>`;
  }

  // Optional threshold reference line
  if (spec.refLine && spec.refLine.value > 0 && spec.refLine.value <= max) {
    const ry = yOf(spec.refLine.value);
    svg += `<line class="ref-line${spec.refLine.warn ? " warn" : ""}" x1="${left}" x2="${right}" y1="${ry.toFixed(1)}" y2="${ry.toFixed(1)}"/>`;
    svg += `<text class="ref-label" x="${right - 2}" y="${(ry - 3).toFixed(1)}" text-anchor="end">${esc(spec.refLine.label)}</text>`;
  }

  // X-axis time ticks
  const tickCount = W >= 840 ? 9 : W >= 560 ? 7 : W >= 360 ? 5 : 3;
  for (let i = 0; i < tickCount; i++) {
    const frac = i / (tickCount - 1);
    const t = from + span * frac;
    const x = left + plotW * frac;
    const anchor = i === 0 ? "start" : i === tickCount - 1 ? "end" : "middle";
    svg += `<text class="x-tick" x="${x.toFixed(1)}" y="${H - 4}" text-anchor="${anchor}">${esc(formatAxisTime(t, range))}</text>`;
  }

  // Data lines & optional area fill
  if (totalPoints === 0) {
    svg += `<text class="chart-empty" x="${(left + plotW / 2).toFixed(1)}" y="${(head + plot / 2 + 4).toFixed(1)}" text-anchor="middle">Collecting samples…</text>`;
  } else {
    const baseY = yOf(0).toFixed(1);
    let areasHtml = "";
    let linesHtml = "";
    for (const line of spec.lines) {
      let path = "";
      let seg = "";
      let segStartX = "";
      let segEndX = "";
      let segCount = 0;
      let lastAt = -1;
      let singleDots = "";
      const idAttr = `data-line-id="${esc(line.id)}"`;

      const flushSeg = () => {
        if (line.area && segCount > 1) {
          areasHtml += `<path class="area" ${idAttr} d="M${segStartX} ${baseY}L${seg}L${segEndX} ${baseY}Z" fill="${line.color}"/>`;
        }
        seg = "";
        segStartX = "";
        segEndX = "";
        segCount = 0;
      };

      let nonNullCount = 0;
      let lastPt: { x: string; y: string } | null = null;
      for (const p of line.points) {
        if (p.value === null || !Number.isFinite(p.value)) {
          flushSeg();
          lastAt = -1;
          continue;
        }
        const x = xOf(p.at).toFixed(1);
        const y = yOf(p.value).toFixed(1);
        const gap = lastAt >= 0 && p.at - lastAt > gapThreshold;
        if (gap) flushSeg();
        const pen = lastAt >= 0 && !gap;
        path += `${pen ? "L" : "M"}${x} ${y}`;
        if (segCount === 0) segStartX = x;
        seg += `${segCount > 0 ? "L" : ""}${x} ${y}`;
        segEndX = x;
        segCount++;
        lastAt = p.at;
        nonNullCount++;
        lastPt = { x, y };
      }
      flushSeg();
      if (nonNullCount === 1 && lastPt) {
        singleDots += `<circle class="pt-dot" ${idAttr} cx="${lastPt.x}" cy="${lastPt.y}" r="3.5" fill="${line.color}"/>`;
      }
      if (path) {
        linesHtml += `<path class="line${line.dash ? " dash" : ""}" ${idAttr} d="${path}" stroke="${line.color}"/>${singleDots}`;
      }
    }
    svg += `<g class="areas-layer">${areasHtml}</g>`;
    svg += `<g class="lines-layer">${linesHtml}</g>`;
  }

  // Crosshair + dynamic hover dots layer
  svg += `<line class="crosshair" x1="0" x2="0" y1="${head}" y2="${H - bottom}" hidden/>`;
  svg += `<g class="hover-dots"></g>`;

  return {
    svgHtml: `<svg class="m-chart${expanded ? " is-expanded" : ""}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(spec.title)}">${svg}</svg>`,
    width: W,
    height: H,
    left,
    right,
    head,
    plot,
    max,
    yOf,
  };
}

function applyChartHighlight(
  chart: MountedChart,
  highlightedId: string | null,
): void {
  const hasMatch =
    highlightedId !== null &&
    chart.spec.lines.some((l) => l.id === highlightedId);
  const dimOthers = hasMatch && chart.spec.lines.length > 1;
  chart.svg.classList.toggle("has-highlight", dimOthers);

  if (chart.linesLayer) {
    let topEl: Element | null = null;
    for (const el of chart.linesLayer.children) {
      const id = el.getAttribute("data-line-id");
      const isHit = hasMatch && id === highlightedId;
      el.classList.toggle("is-highlighted", isHit);
      if (isHit && el.tagName.toLowerCase() === "path") topEl = el;
    }
    if (topEl && topEl !== chart.linesLayer.lastElementChild) {
      chart.linesLayer.append(topEl);
    }
  }
  if (chart.areasLayer) {
    for (const el of chart.areasLayer.children) {
      const id = el.getAttribute("data-line-id");
      el.classList.toggle("is-highlighted", hasMatch && id === highlightedId);
    }
  }
}

function bindHoverInteraction(
  mounted: readonly MountedChart[],
  meta: { from: number; to: number; stepMs: number; range: MetricsRange },
  tip: MetricsTooltip,
  signal: AbortSignal,
  onHoverChange?: (hovering: boolean) => void,
): void {
  const { from, to, stepMs, range } = meta;
  const span = Math.max(1, to - from);
  const gapThreshold = Math.max(stepMs * 3.5, 45_000);
  const maxSnapDist = Math.max(stepMs * 2.5, 25_000);

  let isHovering = false;
  const setHovering = (next: boolean) => {
    if (next === isHovering) return;
    isHovering = next;
    onHoverChange?.(next);
  };

  const clearAll = () => {
    for (const m of mounted) {
      m.crosshair.setAttribute("hidden", "");
      m.dotsGroup.replaceChildren();
      applyChartHighlight(m, null);
    }
    tip.hide();
    setHovering(false);
  };

  for (const active of mounted) {
    active.svg.addEventListener(
      "pointermove",
      (event: PointerEvent) => {
        const rect = active.svg.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const svgX = ((event.clientX - rect.left) / rect.width) * active.width;
        const svgY = ((event.clientY - rect.top) / rect.height) * active.height;
        const clampedX = Math.max(active.left, Math.min(active.right, svgX));
        const frac =
          (clampedX - active.left) / Math.max(1, active.right - active.left);
        const hoverAt = from + frac * span;

        setHovering(true);

        const closestId = closestLineAt(
          active.spec.lines,
          hoverAt,
          svgY,
          active.yOf,
          gapThreshold,
          maxSnapDist,
        );

        // Update crosshairs, polyline highlight, and hover dots on ALL charts simultaneously.
        let snappedAt: number | null = null;
        for (const m of mounted) {
          const x = m.left + frac * Math.max(1, m.right - m.left);
          m.crosshair.setAttribute("x1", x.toFixed(1));
          m.crosshair.setAttribute("x2", x.toFixed(1));
          m.crosshair.removeAttribute("hidden");
          applyChartHighlight(m, closestId);

          const hasMatch =
            closestId !== null && m.spec.lines.some((l) => l.id === closestId);
          const dimOtherDots = hasMatch && m.spec.lines.length > 1;
          let otherDots = "";
          let closestDot = "";
          for (const line of m.spec.lines) {
            const pt = nearestPoint(line.points, hoverAt, maxSnapDist);
            if (!pt || pt.value === null) continue;
            if (m === active && snappedAt === null) snappedAt = pt.at;
            const px =
              m.left +
              ((pt.at - m.from) / Math.max(1, m.to - m.from)) *
                Math.max(1, m.right - m.left);
            const py = m.yOf(pt.value);
            const isClosest = hasMatch && line.id === closestId;
            if (isClosest) {
              closestDot = `<circle class="hover-dot is-highlighted" cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="5" fill="${line.color}"/>`;
            } else {
              otherDots += `<circle class="hover-dot${dimOtherDots ? " is-dim" : ""}" cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${dimOtherDots ? "3" : "3.5"}" fill="${line.color}"/>`;
            }
          }
          m.dotsGroup.innerHTML = `${otherDots}${closestDot}`;
        }

        // Build tooltip rows for the hovered chart, sorted highest value first
        // when comparing multiple machines, with the closest polyline highlighted.
        const entries: {
          id: string;
          name: string;
          value: string;
          num: number;
          color: string;
          active: boolean;
        }[] = [];
        for (const line of active.spec.lines) {
          const pt = nearestPoint(line.points, hoverAt, maxSnapDist);
          if (!pt || pt.value === null) continue;
          entries.push({
            id: line.id,
            name: line.label,
            value: pt.detail ?? active.spec.formatValue(pt.value),
            num: pt.value,
            color: line.color,
            active: closestId !== null && line.id === closestId,
          });
        }
        if (active.spec.lines.length > 2) {
          entries.sort((a, b) => b.num - a.num);
        }
        const headText = `${active.spec.title} · ${formatTooltipTime(snappedAt ?? hoverAt, range)}`;
        const rows: TipRow[] =
          entries.length > 0
            ? entries.map((e) => ({
                name: e.name,
                value: e.value,
                color: e.color,
                active: e.active,
              }))
            : [{ name: "No data at this time", value: "" }];
        tip.show(event, headText, rows);
      },
      { signal },
    );

    active.svg.addEventListener("pointerleave", clearAll, { signal });
  }
}

/**
 * Renders all synchronized SVG charts into `gridEl`. Returns hover state check
 * so live metric ticks can defer DOM replacement while the user is inspecting.
 */
export function renderMetricCharts(
  gridEl: HTMLElement,
  specs: readonly MetricChartSpec[],
  meta: { from: number; to: number; stepMs: number; range: MetricsRange },
  tip: MetricsTooltip,
  signal: AbortSignal,
  onHoverChange?: (hovering: boolean) => void,
): void {
  const { from, to } = meta;
  const H = 148;

  // Measure chart width BEFORE mutating the DOM so we never force a layout
  // reflow while chart bodies are empty (which would collapse height and clamp
  // the parent scroll container's scrollTop upward).
  const existingBody = gridEl.querySelector<HTMLElement>(".chart-body");
  let chartW = existingBody?.clientWidth ?? 0;
  if (chartW <= 0) {
    const gridW = gridEl.clientWidth || 780;
    const cols =
      typeof getComputedStyle === "function"
        ? getComputedStyle(gridEl).gridTemplateColumns.trim().split(/\s+/)
            .length || 1
        : 2;
    chartW = Math.floor((gridW - (cols - 1) * 10) / Math.max(1, cols)) - 22;
  }
  const W = Math.max(240, chartW || 380);

  const builtMeta: {
    spec: MetricChartSpec;
    built: BuiltSvg;
    cardHtml: string;
  }[] = [];

  for (const spec of specs) {
    const built = buildChartSvg(spec, { ...meta, width: W, height: H });
    const cardHtml = `
      <div class="chart-card" data-chart="${esc(spec.id)}" title="Click chart to expand">
        <div class="chart-head">
          <span class="chart-title">${esc(spec.title)}</span>
          ${spec.subtitle ? `<span class="chart-sub">${esc(spec.subtitle)}</span>` : ""}
          <span class="chart-head-right">
            ${
              spec.toggle
                ? `<button type="button" class="chart-toggle" data-act="${esc(spec.toggle.action)}" aria-pressed="${spec.toggle.active}">${esc(spec.toggle.label)}</button>`
                : ""
            }
            <button type="button" class="chart-expand-btn" data-act="expand-chart" data-chart="${esc(spec.id)}" title="Expand ${esc(spec.title)}" aria-label="Expand ${esc(spec.title)}">⤢</button>
          </span>
        </div>
        <div class="chart-body">${built.svgHtml}</div>
      </div>`;

    builtMeta.push({ spec, built, cardHtml });
  }

  // Write all complete cards + SVGs in a single atomic DOM update.
  gridEl.innerHTML = builtMeta.map((b) => b.cardHtml).join("");

  const mounted: MountedChart[] = [];
  for (const item of builtMeta) {
    const svgEl = gridEl.querySelector<SVGSVGElement>(
      `.chart-card[data-chart="${CSS.escape(item.spec.id)}"] svg.m-chart`,
    );
    if (!svgEl) continue;
    mounted.push({
      spec: item.spec,
      svg: svgEl,
      linesLayer: svgEl.querySelector<SVGGElement>(".lines-layer"),
      areasLayer: svgEl.querySelector<SVGGElement>(".areas-layer"),
      crosshair: svgEl.querySelector(".crosshair") as SVGLineElement,
      dotsGroup: svgEl.querySelector(".hover-dots") as SVGGElement,
      width: item.built.width,
      height: item.built.height,
      left: item.built.left,
      right: item.built.right,
      head: item.built.head,
      plot: item.built.plot,
      max: item.built.max,
      from,
      to,
      yOf: item.built.yOf,
    });
  }

  bindHoverInteraction(mounted, meta, tip, signal, onHoverChange);
}

export const DEFAULT_EXPANDED_ASPECT = 2.4;
export const MIN_EXPANDED_ASPECT = 1.6;
export const MAX_EXPANDED_ASPECT = 2.8;

/** Clamps a source chart aspect ratio (width / height) to a readable landscape range. */
export function clampExpandedAspect(ratio: number | null | undefined): number {
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0) {
    return DEFAULT_EXPANDED_ASPECT;
  }
  return Math.max(MIN_EXPANDED_ASPECT, Math.min(MAX_EXPANDED_ASPECT, ratio));
}

/**
 * Computes the largest rectangle of the requested aspect ratio that fits inside
 * `availW × availH` without distorting the chart's proportions.
 */
export function fitAspectRect(
  availW: number,
  availH: number,
  aspectRatio: number,
): { width: number; height: number } {
  const safeW = Math.max(240, Math.floor(availW));
  const safeH = Math.max(140, Math.floor(availH));
  const ratio = clampExpandedAspect(aspectRatio);
  if (safeW / safeH > ratio) {
    const height = safeH;
    const width = Math.max(240, Math.min(safeW, Math.round(height * ratio)));
    return { width, height };
  }
  const width = safeW;
  const height = Math.max(140, Math.min(safeH, Math.round(width / ratio)));
  return { width, height };
}

/**
 * Renders a single large, aspect-ratio-preserving SVG chart centered inside
 * `containerEl` with the same closest-polyline hover highlighting and tooltip.
 */
export function renderExpandedMetricChart(
  containerEl: HTMLElement,
  spec: MetricChartSpec,
  meta: {
    from: number;
    to: number;
    stepMs: number;
    range: MetricsRange;
    aspectRatio?: number;
  },
  tip: MetricsTooltip,
  signal: AbortSignal,
  onHoverChange?: (hovering: boolean) => void,
): void {
  const cs =
    typeof getComputedStyle === "function"
      ? getComputedStyle(containerEl)
      : null;
  const padX = cs
    ? (Number.parseFloat(cs.paddingLeft) || 0) +
      (Number.parseFloat(cs.paddingRight) || 0)
    : 0;
  const padY = cs
    ? (Number.parseFloat(cs.paddingTop) || 0) +
      (Number.parseFloat(cs.paddingBottom) || 0)
    : 0;
  const availW = (containerEl.clientWidth || 900) - padX;
  const availH = (containerEl.clientHeight || 460) - padY;
  const { width: W, height: H } = fitAspectRect(
    availW,
    availH,
    meta.aspectRatio ?? DEFAULT_EXPANDED_ASPECT,
  );
  const built = buildChartSvg(spec, {
    ...meta,
    width: W,
    height: H,
    expanded: true,
  });
  containerEl.innerHTML = `<div class="chart-expand-frame" style="width:${W}px;height:${H}px">${built.svgHtml}</div>`;
  const svgEl = containerEl.querySelector<SVGSVGElement>("svg.m-chart");
  if (!svgEl) return;
  const mounted: MountedChart[] = [
    {
      spec,
      svg: svgEl,
      linesLayer: svgEl.querySelector<SVGGElement>(".lines-layer"),
      areasLayer: svgEl.querySelector<SVGGElement>(".areas-layer"),
      crosshair: svgEl.querySelector(".crosshair") as SVGLineElement,
      dotsGroup: svgEl.querySelector(".hover-dots") as SVGGElement,
      width: built.width,
      height: built.height,
      left: built.left,
      right: built.right,
      head: built.head,
      plot: built.plot,
      max: built.max,
      from: meta.from,
      to: meta.to,
      yOf: built.yOf,
    },
  ];
  bindHoverInteraction(mounted, meta, tip, signal, onHoverChange);
}
