// Persistent multi-resolution time-series store for per-machine OS system
// metrics (CPU, load, memory, swap, network, disk I/O, disk space, and agent
// counts). Persists compact tuples to `machine-metrics.json` in `--state-dir`
// with 7-day retention and automatic thinning:
//   - last 2 h:  full resolution (~10 s samples)
//   - 2 h – 24 h: 1-minute averages
//   - 24 h – 7 d: 10-minute averages

import { join } from "node:path";
import {
  type MachineMetricSample,
  METRICS_RANGES,
  type MetricsRange,
} from "../shared/status.ts";
import { loadJson } from "./saved.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Total retention horizon (7 days). */
export const METRICS_KEEP_MS = 7 * DAY;
/** Full-resolution retention horizon (2 hours). */
export const METRICS_FINE_MS = 2 * HOUR;
/** Medium-resolution retention horizon (24 hours, 1-minute buckets). */
export const METRICS_MEDIUM_MS = 24 * HOUR;
const MEDIUM_STEP_MS = MINUTE;
const COARSE_STEP_MS = 10 * MINUTE;
/** Default minimum interval between disk writes (60 s). */
const DEFAULT_SAVE_INTERVAL_MS = 60_000;
/** Prune/thin cadence per machine to avoid re-scanning on every 10 s sample. */
const THIN_EVERY_SAMPLES = 30;

/** Compact persisted tuple matching `MachineMetricSample`. */
export type MetricTuple = [
  at: number,
  cpuPct: number | null,
  cpus: number | null,
  load1: number | null,
  memUsedBytes: number | null,
  memTotalBytes: number | null,
  swapUsedBytes: number | null,
  swapTotalBytes: number | null,
  netRxBytesPerSec: number | null,
  netTxBytesPerSec: number | null,
  diskReadBytesPerSec: number | null,
  diskWriteBytesPerSec: number | null,
  diskFreeBytes: number | null,
  diskTotalBytes: number | null,
  openAgents: number | null,
  workingAgents: number | null,
];

export interface SavedMachineMetrics {
  v: 1;
  machines: Record<string, MetricTuple[]>;
}

export interface RangeSpec {
  range: MetricsRange;
  spanMs: number;
  stepMs: number;
}

export const RANGE_SPECS: Record<MetricsRange, RangeSpec> = {
  "15m": { range: "15m", spanMs: 15 * MINUTE, stepMs: 10_000 },
  "1h": { range: "1h", spanMs: HOUR, stepMs: 30_000 },
  "6h": { range: "6h", spanMs: 6 * HOUR, stepMs: 3 * MINUTE },
  "24h": { range: "24h", spanMs: DAY, stepMs: 10 * MINUTE },
  "7d": { range: "7d", spanMs: 7 * DAY, stepMs: HOUR },
};

export function isMetricsRange(value: string): value is MetricsRange {
  return (METRICS_RANGES as readonly string[]).includes(value);
}

export function machineMetricsFile(stateDir: string): string {
  return join(stateDir, "machine-metrics.json");
}

const isNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const isOptNum = (v: unknown): v is number | null => v === null || isNum(v);
const r1 = (n: number): number => Math.round(n * 10) / 10;
const r2 = (n: number): number => Math.round(n * 100) / 100;

export function sampleToTuple(s: MachineMetricSample): MetricTuple {
  return [
    Math.floor(s.at),
    s.cpuPct === null ? null : r1(s.cpuPct),
    s.cpus,
    s.load1 === null ? null : r2(s.load1),
    s.memUsedBytes === null ? null : Math.round(s.memUsedBytes),
    s.memTotalBytes === null ? null : Math.round(s.memTotalBytes),
    s.swapUsedBytes === null ? null : Math.round(s.swapUsedBytes),
    s.swapTotalBytes === null ? null : Math.round(s.swapTotalBytes),
    s.netRxBytesPerSec === null ? null : r1(s.netRxBytesPerSec),
    s.netTxBytesPerSec === null ? null : r1(s.netTxBytesPerSec),
    s.diskReadBytesPerSec === null ? null : r1(s.diskReadBytesPerSec),
    s.diskWriteBytesPerSec === null ? null : r1(s.diskWriteBytesPerSec),
    s.diskFreeBytes === null ? null : Math.round(s.diskFreeBytes),
    s.diskTotalBytes === null ? null : Math.round(s.diskTotalBytes),
    s.openAgents ?? null,
    s.workingAgents ?? null,
  ];
}

export function tupleToSample(t: MetricTuple): MachineMetricSample {
  return {
    at: t[0],
    cpuPct: t[1],
    cpus: t[2],
    load1: t[3],
    memUsedBytes: t[4],
    memTotalBytes: t[5],
    swapUsedBytes: t[6],
    swapTotalBytes: t[7],
    netRxBytesPerSec: t[8],
    netTxBytesPerSec: t[9],
    diskReadBytesPerSec: t[10],
    diskWriteBytesPerSec: t[11],
    diskFreeBytes: t[12],
    diskTotalBytes: t[13],
    ...(t[14] !== null ? { openAgents: t[14] } : {}),
    ...(t[15] !== null ? { workingAgents: t[15] } : {}),
  };
}

function isTuple(v: unknown): v is MetricTuple {
  if (!Array.isArray(v) || v.length < 14) return false;
  if (!isNum(v[0]) || v[0] <= 0) return false;
  for (let i = 1; i < 14; i++) {
    if (!isOptNum(v[i])) return false;
  }
  if (v.length >= 15 && v[14] !== undefined && !isOptNum(v[14])) return false;
  if (v.length >= 16 && v[15] !== undefined && !isOptNum(v[15])) return false;
  return true;
}

export function loadMachineMetrics(file: string): Promise<SavedMachineMetrics> {
  const empty: SavedMachineMetrics = { v: 1, machines: {} };
  return loadJson(file, empty, (data) => {
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new Error("machine metrics must be an object");
    }
    const obj = data as Partial<SavedMachineMetrics>;
    if (
      typeof obj.machines !== "object" ||
      obj.machines === null ||
      Array.isArray(obj.machines)
    ) {
      throw new Error("machine metrics missing machines map");
    }
    const machines: Record<string, MetricTuple[]> = {};
    for (const [id, list] of Object.entries(obj.machines)) {
      if (!Array.isArray(list)) continue;
      const valid: MetricTuple[] = [];
      for (const item of list) {
        if (!isTuple(item)) continue;
        valid.push([
          item[0],
          item[1],
          item[2],
          item[3],
          item[4],
          item[5],
          item[6],
          item[7],
          item[8],
          item[9],
          item[10],
          item[11],
          item[12],
          item[13],
          item[14] ?? null,
          item[15] ?? null,
        ]);
      }
      if (valid.length > 0) {
        valid.sort((a, b) => a[0] - b[0]);
        machines[id] = valid;
      }
    }
    return { v: 1, machines };
  });
}

function avg(
  items: readonly MachineMetricSample[],
  pick: (s: MachineMetricSample) => number | null | undefined,
  round: (n: number) => number,
): number | null {
  let sum = 0;
  let count = 0;
  for (const s of items) {
    const v = pick(s);
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      sum += v;
      count++;
    }
  }
  return count > 0 ? round(sum / count) : null;
}

function lastNonNull(
  items: readonly MachineMetricSample[],
  pick: (s: MachineMetricSample) => number | null | undefined,
): number | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const v = pick(items[i] as MachineMetricSample);
    if (v !== null && v !== undefined && Number.isFinite(v)) return v;
  }
  return null;
}

/** Merges a group of samples within one time bucket into one averaged sample. */
export function mergeSamples(
  items: readonly MachineMetricSample[],
  at: number,
): MachineMetricSample {
  const openAgents = avg(items, (s) => s.openAgents, Math.round);
  const workingAgents = avg(items, (s) => s.workingAgents, Math.round);
  return {
    at,
    cpuPct: avg(items, (s) => s.cpuPct, r1),
    cpus: lastNonNull(items, (s) => s.cpus),
    load1: avg(items, (s) => s.load1, r2),
    memUsedBytes: avg(items, (s) => s.memUsedBytes, Math.round),
    memTotalBytes: lastNonNull(items, (s) => s.memTotalBytes),
    swapUsedBytes: avg(items, (s) => s.swapUsedBytes, Math.round),
    swapTotalBytes: lastNonNull(items, (s) => s.swapTotalBytes),
    netRxBytesPerSec: avg(items, (s) => s.netRxBytesPerSec, r1),
    netTxBytesPerSec: avg(items, (s) => s.netTxBytesPerSec, r1),
    diskReadBytesPerSec: avg(items, (s) => s.diskReadBytesPerSec, r1),
    diskWriteBytesPerSec: avg(items, (s) => s.diskWriteBytesPerSec, r1),
    diskFreeBytes: lastNonNull(items, (s) => s.diskFreeBytes),
    diskTotalBytes: lastNonNull(items, (s) => s.diskTotalBytes),
    ...(openAgents !== null ? { openAgents } : {}),
    ...(workingAgents !== null ? { workingAgents } : {}),
  };
}

/**
 * Thins one machine's samples according to multi-tier retention:
 *   - drops samples older than 7 d
 *   - averages 24 h – 7 d into 10 m buckets
 *   - averages 2 h – 24 h into 1 m buckets
 *   - keeps the last 2 h at full resolution
 */
export function thinSamples(
  samples: readonly MachineMetricSample[],
  now: number,
): MachineMetricSample[] {
  const keepCutoff = now - METRICS_KEEP_MS;
  const fineCutoff = now - METRICS_FINE_MS;
  const mediumCutoff = now - METRICS_MEDIUM_MS;

  const out: MachineMetricSample[] = [];
  let bucketKey: number | null = null;
  let bucketStep = 0;
  let bucketItems: MachineMetricSample[] = [];

  const flushBucket = () => {
    if (bucketItems.length === 0) return;
    if (bucketItems.length === 1) {
      out.push(bucketItems[0] as MachineMetricSample);
    } else {
      const last = bucketItems[bucketItems.length - 1] as MachineMetricSample;
      out.push(mergeSamples(bucketItems, last.at));
    }
    bucketItems = [];
    bucketKey = null;
    bucketStep = 0;
  };

  for (const s of samples) {
    if (s.at < keepCutoff) continue;
    if (s.at >= fineCutoff) {
      flushBucket();
      out.push(s);
      continue;
    }
    const step = s.at < mediumCutoff ? COARSE_STEP_MS : MEDIUM_STEP_MS;
    const key = Math.floor(s.at / step);
    if (bucketKey !== key || bucketStep !== step) {
      flushBucket();
      bucketKey = key;
      bucketStep = step;
    }
    bucketItems.push(s);
  }
  flushBucket();
  return out;
}

/**
 * Downsamples `samples` within `[from, to]` onto aligned `stepMs` buckets so
 * multiple machines share identical X timestamps for synchronized hover charts.
 */
export function bucketSamples(
  samples: readonly MachineMetricSample[],
  from: number,
  to: number,
  stepMs: number,
): MachineMetricSample[] {
  const buckets = new Map<number, MachineMetricSample[]>();
  for (const s of samples) {
    if (s.at < from || s.at > to) continue;
    const key = Math.floor(s.at / stepMs) * stepMs;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(s);
  }
  const keys = [...buckets.keys()].sort((a, b) => a - b);
  return keys.map((bucketStart) => {
    const items = buckets.get(bucketStart) as MachineMetricSample[];
    return mergeSamples(items, bucketStart);
  });
}

export class MachineMetricsHistory {
  private readonly series = new Map<string, MachineMetricSample[]>();
  private readonly addsSinceThin = new Map<string, number>();
  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly saveIntervalMs: number;
  private readonly now: () => number;

  constructor(
    initial: SavedMachineMetrics,
    private readonly save: () => void = () => {},
    opts: { saveIntervalMs?: number; now?: () => number } = {},
  ) {
    this.saveIntervalMs = opts.saveIntervalMs ?? DEFAULT_SAVE_INTERVAL_MS;
    this.now = opts.now ?? (() => Date.now());
    const cutoff = this.now() - METRICS_KEEP_MS;
    for (const [id, tuples] of Object.entries(initial.machines)) {
      const samples = tuples
        .map(tupleToSample)
        .filter((s) => s.at >= cutoff)
        .sort((a, b) => a.at - b.at);
      if (samples.length > 0) this.series.set(id, samples);
    }
  }

  /** Appends one sample for `machineId` and schedules a throttled disk save. */
  add(machineId: string, sample: MachineMetricSample): void {
    let list = this.series.get(machineId);
    if (!list) {
      list = [];
      this.series.set(machineId, list);
    }
    const last = list[list.length - 1];
    if (last && sample.at < last.at) {
      // Ignore out-of-order older sample.
      return;
    }
    if (last && sample.at === last.at) {
      list[list.length - 1] = sample;
    } else {
      list.push(sample);
    }
    const adds = (this.addsSinceThin.get(machineId) ?? 0) + 1;
    if (adds >= THIN_EVERY_SAMPLES) {
      this.addsSinceThin.set(machineId, 0);
      const thinned = thinSamples(list, this.now());
      if (thinned.length > 0) this.series.set(machineId, thinned);
      else this.series.delete(machineId);
    } else {
      this.addsSinceThin.set(machineId, adds);
    }
    this.scheduleSave();
  }

  /** Most recent sample recorded for `machineId`, or null. */
  latest(machineId: string): MachineMetricSample | null {
    const list = this.series.get(machineId);
    return list && list.length > 0 ? (list[list.length - 1] ?? null) : null;
  }

  /** Returns downsampled points for `machineId` over `[from, to]` at `stepMs`. */
  points(
    machineId: string,
    range: MetricsRange,
    now = this.now(),
  ): {
    from: number;
    to: number;
    stepMs: number;
    points: MachineMetricSample[];
  } {
    const spec = RANGE_SPECS[range];
    const to = now;
    const from = now - spec.spanMs;
    const list = this.series.get(machineId) ?? [];
    return {
      from,
      to,
      stepMs: spec.stepMs,
      points: bucketSamples(list, from, to, spec.stepMs),
    };
  }

  /** Serializes thinned history for `machine-metrics.json`. */
  saved(): SavedMachineMetrics {
    const now = this.now();
    const machines: Record<string, MetricTuple[]> = {};
    for (const [id, list] of this.series) {
      const thinned = thinSamples(list, now);
      if (thinned.length > 0) {
        this.series.set(id, thinned);
        machines[id] = thinned.map(sampleToTuple);
      } else {
        this.series.delete(id);
      }
    }
    return { v: 1, machines };
  }

  /** Flushes any pending throttled save immediately (call on server shutdown). */
  flush(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.dirty) {
      this.dirty = false;
      this.save();
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveIntervalMs <= 0) {
      this.dirty = false;
      this.save();
      return;
    }
    if (this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (this.dirty) {
        this.dirty = false;
        this.save();
      }
    }, this.saveIntervalMs);
    this.saveTimer.unref?.();
  }
}
