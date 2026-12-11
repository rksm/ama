// Pure data model and calculations for the Routines timeline page
// (/routines/timeline, src/page/routines-timeline.ts). No DOM code, so
// bun test runs it directly.
//
// Each routine becomes one swimlane spanning [rangeStart, rangeEnd] around
// `now`: past runs, checks that woke no run (quiet, filtered/triaged,
// failed, skipped, batched), silent/paused bands, snapshot history floor,
// and projected future activations (cron in the routine's timezone, interval,
// broken retries, and once deadlines). Contiguous quiet checks coalesce into
// clusters on wider zooms without spanning over intervening runs or failures.

import { sortRoutines } from "../view/routine-order.ts";
import {
  type CheckLine,
  EVENTS_LISTED,
  type EventRow,
  folderChanges,
  isPaused,
  isSilent,
  LATE_GRACE,
  type LogEntry,
  type RoutineEvent,
  type RoutineRun,
  type RoutineView,
  routineKey,
} from "../view/routines.ts";
import {
  batchNote,
  byText,
  clock,
  isReminder,
  schedule,
  sum,
  triggerOf,
  waitsFor,
} from "./routines-text.ts";
import { type Cron, parseCron, scheduleSays } from "./schedule-rules.ts";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Continuous zoom bounds (wheel / touchpad pinch / +/-). */
export const MIN_SPAN_MS = 30 * MINUTE;
export const MAX_SPAN_MS = 14 * DAY;
/** Default fraction of the visible span placed before `now` when not on a preset. */
const DEFAULT_PAST_FRAC = 0.625;

/** Snapshot caps from src/runner/routines/commands.ts (readLines 200 / newest 20 runs). */
export const CHECKS_SNAPSHOT_CAP = 200;
export const RUNS_SNAPSHOT_CAP = 20;
/** Runner retry backoff once a routine is broken (D25 / D61, gate.ts). */
const BROKEN_WAIT = HOUR;

/** Supported timeline zoom levels. */
export const ZOOMS = ["6h", "24h", "7d"] as const;
export type ZoomLevel = (typeof ZOOMS)[number];

/** Visibility of the checks that woke no run. */
export const WATCH_MODES = ["all", "filtered", "off"] as const;
export type WatchMode = (typeof WATCH_MODES)[number];

export interface ZoomConfig {
  id: ZoomLevel;
  label: string;
  spanMs: number;
  pastMs: number;
  futureMs: number;
  /** Width of quiet-check clustering bucket, or 0 for individual ticks. */
  clusterMs: number;
  /** Width of fleet load/collision sparkline bucket. */
  bucketMs: number;
}

export const ZOOM_CONFIG: Record<ZoomLevel, ZoomConfig> = {
  "6h": {
    id: "6h",
    label: "6h",
    spanMs: 6 * HOUR,
    pastMs: 4 * HOUR,
    futureMs: 2 * HOUR,
    clusterMs: 0,
    bucketMs: 10 * MINUTE,
  },
  "24h": {
    id: "24h",
    label: "24h",
    spanMs: 24 * HOUR,
    pastMs: 15 * HOUR,
    futureMs: 9 * HOUR,
    clusterMs: 60 * MINUTE,
    bucketMs: 30 * MINUTE,
  },
  "7d": {
    id: "7d",
    label: "7d",
    spanMs: 7 * DAY,
    pastMs: 4 * DAY,
    futureMs: 3 * DAY,
    clusterMs: 6 * HOUR,
    bucketMs: 3 * HOUR,
  },
};

export interface TimelineScale {
  clusterMs: number;
  bucketMs: number;
  stepUnit: "min" | "hour" | "day";
  step: number;
  majorEvery: number;
  labelDays: boolean;
}

/** Clamps a continuous viewport time span to [MIN_SPAN_MS, MAX_SPAN_MS]. */
export function clampSpan(spanMs: number): number {
  if (!Number.isFinite(spanMs)) return ZOOM_CONFIG["24h"].spanMs;
  return Math.round(Math.max(MIN_SPAN_MS, Math.min(MAX_SPAN_MS, spanMs)));
}

/** Matching preset for `spanMs` (within 1 minute), or null when zoomed to a custom scale. */
export function presetForSpan(spanMs: number): ZoomLevel | null {
  for (const z of ZOOMS) {
    if (Math.abs(spanMs - ZOOM_CONFIG[z].spanMs) < MINUTE) return z;
  }
  return null;
}

/** Default past portion of `spanMs` when centered on `now` (`panMs === 0`). */
export function pastMsForSpan(spanMs: number): number {
  const preset = presetForSpan(spanMs);
  return preset
    ? ZOOM_CONFIG[preset].pastMs
    : Math.round(spanMs * DEFAULT_PAST_FRAC);
}

/** Adaptive ruler stepping, quiet-check clustering, and load-strip bucket width for any span. */
export function scaleForSpan(spanMs: number): TimelineScale {
  if (spanMs <= 1.5 * HOUR) {
    return {
      clusterMs: 0,
      bucketMs: 2 * MINUTE,
      stepUnit: "min",
      step: 5,
      majorEvery: 15,
      labelDays: false,
    };
  }
  if (spanMs <= 4 * HOUR) {
    return {
      clusterMs: 0,
      bucketMs: 5 * MINUTE,
      stepUnit: "min",
      step: 15,
      majorEvery: 60,
      labelDays: false,
    };
  }
  if (spanMs <= 10 * HOUR) {
    return {
      clusterMs: 0,
      bucketMs: 10 * MINUTE,
      stepUnit: "min",
      step: 30,
      majorEvery: 60,
      labelDays: false,
    };
  }
  if (spanMs <= 36 * HOUR) {
    return {
      clusterMs: 60 * MINUTE,
      bucketMs: 30 * MINUTE,
      stepUnit: "hour",
      step: 2,
      majorEvery: 4,
      labelDays: false,
    };
  }
  if (spanMs <= 4 * DAY) {
    return {
      clusterMs: 3 * HOUR,
      bucketMs: HOUR,
      stepUnit: "hour",
      step: 6,
      majorEvery: 24,
      labelDays: true,
    };
  }
  if (spanMs <= 10 * DAY) {
    return {
      clusterMs: 6 * HOUR,
      bucketMs: 3 * HOUR,
      stepUnit: "hour",
      step: 12,
      majorEvery: 24,
      labelDays: true,
    };
  }
  return {
    clusterMs: 12 * HOUR,
    bucketMs: 6 * HOUR,
    stepUnit: "day",
    step: 1,
    majorEvery: 1,
    labelDays: true,
  };
}

/**
 * Scales `spanMs` by `factor` while keeping the timestamp under `anchorFrac`
 * (0 = left edge, 1 = right edge of the track) stationary in place.
 */
export function zoomAround(
  spanMs: number,
  panMs: number,
  now: number,
  factor: number,
  anchorFrac: number,
): { spanMs: number; panMs: number } {
  const nextSpan = clampSpan(spanMs * factor);
  if (nextSpan === spanMs) return { spanMs, panMs };
  const frac = Math.max(0, Math.min(1, anchorFrac));
  const oldStart = now - pastMsForSpan(spanMs) + panMs;
  const anchorTime = oldStart + frac * spanMs;
  const newStart = anchorTime - frac * nextSpan;
  const nextPan = Math.round(newStart - (now - pastMsForSpan(nextSpan)));
  return { spanMs: nextSpan, panMs: nextPan };
}

export interface TimelineOptions {
  showRuns: boolean;
  watchMode: WatchMode;
  showFuture: boolean;
  clusterMs: number;
}

/** A past or currently running agent wake on a lane. */
export interface RunItem {
  kind: "run";
  id: string;
  routineKey: string;
  at: number;
  start: number;
  /** True end of the run (or `now` while open). */
  end: number;
  open: boolean;
  asks: boolean;
  /**
   * The spans in which the run waited for Robert, oldest first, drawn as
   * dotted tethers between its stretches of work. An asking run's last one
   * ends at `end`.
   */
  waits: [number, number][];
  run: RoutineRun;
}

export type CheckKind = "quiet" | "filtered" | "failed" | "skipped";

/** A single check that did not start a run (or failed/skipped/filtered alongside a wake). */
export interface CheckItem {
  kind: "check";
  id: string;
  routineKey: string;
  at: number;
  checkKind: CheckKind;
  check: CheckLine;
  matchedEvents: EventRow[];
}

/** Contiguous quiet checks collapsed into one marker on wider zooms. */
export interface ClusterItem {
  kind: "cluster";
  id: string;
  routineKey: string;
  at: number;
  start: number;
  end: number;
  count: number;
}

/** Events that passed the gate and wait for a batch window or run. */
export interface BatchItem {
  kind: "batch";
  id: string;
  routineKey: string;
  at: number;
  flushAt: number | null;
  waiting: RoutineEvent[];
  pending: RoutineEvent[];
  reason: string;
}

/** A pushed (inbox) event arriving outside a regular check, e.g. during silent. */
export interface PushedItem {
  kind: "pushed";
  id: string;
  routineKey: string;
  at: number;
  event: EventRow;
  silent: boolean;
}

export type FutureKind = "cron" | "interval" | "retry" | "deadline";

/** A projected upcoming activation or once-routine deadline. */
export interface FutureItem {
  kind: "future";
  id: string;
  routineKey: string;
  at: number;
  futureKind: FutureKind;
  /** Effective late grace in ms (at least LATE_GRACE when cron), or null. */
  graceMs: number | null;
  /** Whether grace came from an explicit `late:` setting in ROUTINE.md. */
  customGrace: boolean;
  held: boolean;
  heldReason: string | null;
  /** Number of scheduled occurrences represented when coalesced on wide zooms. */
  stepCount: number;
  label: string;
}

export type TimelineItem =
  | RunItem
  | CheckItem
  | ClusterItem
  | BatchItem
  | PushedItem
  | FutureItem;

/** A silent or paused window drawn behind a lane's markers. */
export interface StatusBand {
  kind: "silent" | "paused";
  start: number;
  end: number;
  until: number | null;
  heldCount: number;
}

/** One routine's swimlane on the timeline. */
export interface TimelineLane {
  key: string;
  view: RoutineView;
  scheduleSummary: string;
  bands: StatusBand[];
  items: TimelineItem[];
  /** Unsampled, unheld cron/deadline timestamps in [rangeStart, rangeEnd] for exact collision detection. */
  futurePeerTimes: number[];
  /** Oldest loaded timestamp when the machine's snapshot hit its check/run cap, else null. */
  historyFloor: number | null;
  /** Number of items in this lane that represent real activity or upcoming work. */
  activityCount: number;
}

/** One bucket of the fleet load & collision strip above the lanes. */
export interface LoadBucket {
  start: number;
  end: number;
  pastRuns: number;
  futureCount: number;
  futureRoutines: string[];
  collision: boolean;
}

/** A tick on the horizontal time ruler. */
export interface RulerTick {
  at: number;
  pct: number;
  major: boolean;
  dayStart: boolean;
  label: string;
  dayLabel: string;
}

/** Cap on projected future items per lane so high-frequency schedules stay crisp. */
const MAX_FUTURE_PER_LANE = 36;
/** Safety cap on unsampled cron occurrences per window (> 20,160 minutes in a 14d window). */
const MAX_UNSAMPLED_CRON = 22_000;
/** Threshold at which contiguous quiet checks coalesce inside a cluster bucket. */
const CLUSTER_MIN = 3;

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(zone: string | null): Intl.DateTimeFormat {
  const key = zone ?? "__local__";
  let fmt = FORMATTERS.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      ...(zone ? { timeZone: zone } : {}),
      year: "numeric",
      month: "numeric",
      day: "numeric",
      weekday: "short",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    });
    FORMATTERS.set(key, fmt);
  }
  return fmt;
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  dow: number;
  hour: number;
  minute: number;
}

/** Reads wall-clock components of `ms` in IANA `zone` (or local zone when null). */
function wallClockOf(ms: number, zone: string | null): WallClock {
  const parts = zoneFormatter(zone).formatToParts(new Date(ms));
  let year = 0;
  let month = 1;
  let day = 1;
  let dow = 0;
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "weekday") dow = WEEKDAY_INDEX[p.value] ?? 0;
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
  }
  return { year, month, day, dow, hour, minute };
}

/** Converts wall-clock `(year, month, day, hour, minute)` in `zone` to epoch ms. */
function wallToEpoch(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  zone: string | null,
): number {
  if (!zone)
    return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
  const target = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const wc = wallClockOf(guess, zone);
    const asUtc = Date.UTC(
      wc.year,
      wc.month - 1,
      wc.day,
      wc.hour,
      wc.minute,
      0,
      0,
    );
    const diff = target - asUtc;
    if (diff === 0) return guess;
    guess += diff;
  }
  // Nonexistent DST spring-forward time (e.g. 02:30 when clocks jump 02:00 -> 03:00):
  // shift forward by the pre-gap offset to match Bun.cron's skipped-hour rule.
  const finalWc = wallClockOf(guess, zone);
  if (
    finalWc.year !== year ||
    finalWc.month !== month ||
    finalWc.day !== day ||
    finalWc.hour !== hour ||
    finalWc.minute !== minute
  ) {
    const before = guess - 2 * HOUR;
    const bwc = wallClockOf(before, zone);
    const offsetBefore =
      Date.UTC(bwc.year, bwc.month - 1, bwc.day, bwc.hour, bwc.minute, 0, 0) -
      before;
    return target - offsetBefore;
  }
  return guess;
}

/** Formats `at` in an IANA `zone` (matching `clock` style: HH:MM today, else weekday + HH:MM). */
export function zonedClock(
  at: number,
  now: number,
  zone: string | null,
): string {
  if (!zone) return clock(at, now);
  try {
    const a = wallClockOf(at, zone);
    const b = wallClockOf(now, zone);
    const time = `${String(a.hour).padStart(2, "0")}:${String(a.minute).padStart(2, "0")}`;
    if (a.year === b.year && a.month === b.month && a.day === b.day) {
      return time;
    }
    const days = Math.abs(now - at) / DAY;
    const day = new Date(at).toLocaleDateString("en-GB", {
      timeZone: zone,
      weekday: "short",
      ...(days > 6 && { day: "numeric", month: "short" }),
    });
    return `${day} ${time}`;
  } catch {
    return clock(at, now);
  }
}

/** Whether a parsed cron line matches the wall-clock calendar day `(month, day, dow)`. */
function cronOnDay(c: Cron, month: number, day: number, dow: number): boolean {
  if (c.month && !c.month.has(month)) return false;
  const domHit = c.dom?.has(day);
  const dowHit = c.dow?.has(dow);
  if (c.dom && c.dow) return domHit === true || dowHit === true;
  return domHit !== false && dowHit !== false;
}

/** Generates all cron occurrences of `crons` in `(afterMs, upperMs]` in `zone` (or local zone). */
function cronTimesInWindow(
  crons: Cron[],
  afterMs: number,
  upperMs: number,
  zone: string | null,
  maxCount = MAX_UNSAMPLED_CRON,
): number[] {
  if (!crons.length || upperMs <= afterMs) return [];
  const startWc = wallClockOf(afterMs, zone);
  // Start 1 calendar day earlier to stay safe across DST/offset edges.
  const baseDate = new Date(
    Date.UTC(startWc.year, startWc.month - 1, startWc.day - 1),
  );
  const totalDays = Math.min(400, Math.ceil((upperMs - afterMs) / DAY) + 3);
  const times = new Set<number>();

  for (let d = 0; d <= totalDays; d++) {
    const cur = new Date(baseDate.getTime() + d * DAY);
    const y = cur.getUTCFullYear();
    const m = cur.getUTCMonth() + 1;
    const day = cur.getUTCDate();
    const dow = cur.getUTCDay();

    // Fast path: on non-DST days, UTC offset is constant across all 24 hours.
    const dayStartUtc = Date.UTC(y, m - 1, day, 0, 0, 0, 0);
    const dayEndUtc = Date.UTC(y, m - 1, day, 23, 59, 0, 0);
    const startOffset = wallToEpoch(y, m, day, 0, 0, zone) - dayStartUtc;
    const endOffset = wallToEpoch(y, m, day, 23, 59, zone) - dayEndUtc;
    const constOffset = startOffset === endOffset ? startOffset : null;

    for (const c of crons) {
      if (!cronOnDay(c, m, day, dow)) continue;
      let hitThisCron = false;
      for (const h of c.hours) {
        for (const min of c.minutes) {
          const t =
            constOffset !== null
              ? dayStartUtc + h * HOUR + min * MINUTE + constOffset
              : wallToEpoch(y, m, day, h, min, zone);
          if (t > afterMs && t <= upperMs) {
            times.add(t);
            hitThisCron = true;
            if (maxCount === 1) break;
          }
        }
        if (maxCount === 1 && hitThisCron) break;
      }
    }
    if (times.size >= maxCount) break;
  }
  return [...times].sort((a, b) => a - b);
}

/** Classifies a CheckLine that did not wake a run (or had extra filter/failure info). */
export function classifyCheck(c: CheckLine): CheckKind {
  if (c.outcome === "failed") return "failed";
  if (c.outcome === "skipped") return "skipped";
  const dropped = sum(c.dropped) + sum(c.triaged);
  if (
    dropped > 0 ||
    c.triageFailed > 0 ||
    c.passed > 0 ||
    c.urgent > 0 ||
    c.events > c.seen ||
    c.stderr
  ) {
    return "filtered";
  }
  return "quiet";
}

/** Concise human-readable schedule summary for a lane's left gutter. */
export function laneScheduleSummary(view: RoutineView): string {
  const s = view.settings;
  if (!s) return view.error ? "config error" : "unconfigured";
  if (isReminder(view)) {
    const by = byText(view);
    return by ? `once · ${by}` : "one-time reminder";
  }
  const parts: string[] = [];
  if (s.cron?.length) {
    const words = scheduleSays(s.cron.join("; "));
    parts.push(words ? words.replace(/\.$/, "") : schedule(s));
  } else {
    parts.push(schedule(s));
  }
  // The trigger (D83) as the Ledger names it: on with its triage, or off.
  const trigger = triggerOf(view);
  if (trigger === "on")
    parts.push(s.gate.triage ? "trigger · triage" : "trigger");
  if (trigger === "off") parts.push("trigger off");
  if (s.gate.batch) parts.push(`batch ${shortSpan(s.gate.batch)}`);
  if (s.once) parts.push("once");
  return parts.join(" · ");
}

/** Compact span such as "5m", "2h", "3d", carrying overflows cleanly (never "60s" or "1h 60m"). */
export function shortSpan(ms: number): string {
  const abs = Math.abs(ms);
  const secs = Math.max(1, Math.round(abs / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.round(abs / MINUTE);
  if (mins < 60) return `${mins}m`;
  const totalHours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (totalHours < 24) {
    if (totalHours < 6 && remMins > 0) return `${totalHours}h ${remMins}m`;
    const roundedH = Math.round(mins / 60);
    return roundedH >= 24 ? `${Math.round(roundedH / 24)}d` : `${roundedH}h`;
  }
  const hours = Math.round(abs / HOUR);
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  if (days < 3 && remHours > 0) return `${days}d ${remHours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** Relative time string from `now`, such as "in 12m", "2h ago", or "now". */
export function formatRelative(at: number, now: number): string {
  const diff = at - now;
  if (Math.abs(diff) < 45_000) return "now";
  return diff > 0 ? `in ${shortSpan(diff)}` : `${shortSpan(-diff)} ago`;
}

/** Matches decided/waiting EventRows that belong to a check (exact tick timestamp first, tight 5s fallback). */
function eventsForCheck(check: CheckLine, allEvents: EventRow[]): EventRow[] {
  const eligible = (e: EventRow) =>
    e.fate.kind === "dropped" ||
    e.fate.kind === "triaged" ||
    e.fate.kind === "waits" ||
    e.fate.kind === "triage";
  const exact = allEvents.filter((e) => e.at === check.at && eligible(e));
  if (exact.length) return exact;
  return allEvents.filter(
    (e) => Math.abs(e.at - check.at) <= 5_000 && eligible(e),
  );
}

/** Formats `RoutineSettings.every` ms into a compact display string (e.g. "5m", "2h", "1d"). */
function everyLabel(ms: number): string {
  if (ms % DAY === 0) return `${ms / DAY}d`;
  if (ms % HOUR === 0) return `${ms / HOUR}h`;
  if (ms % MINUTE === 0) return `${ms / MINUTE}m`;
  return `${Math.max(1, Math.round(ms / 1000))}s`;
}

/**
 * Why a projected occurrence at timestamp `at` is held, or null if it will run.
 * Timed/indefinite holds (`paused`, `silent`, asking run) apply across the
 * window; transient present-state holds (working `openRun`, uncommitted folder
 * changes, or a short-horizon `limit`) only hold near-term fires so a brief
 * working run does not blank out future days' fleet load and peer collisions.
 */
function heldReasonAt(
  view: RoutineView,
  at: number,
  now: number,
  hasChanges: boolean,
  isImmediate: boolean,
): string | null {
  const r = view.record;
  if (!r) return null;
  if (isPaused(r, at)) return "paused";
  if (isSilent(r, at)) return "silent (checking only, no runs)";
  if (r.openRun !== null) {
    const open = view.runs.find((x) => x.n === r.openRun);
    if (open?.verdict === "needs-you")
      return `held while run ${r.openRun} asks`;
    if (isImmediate) return `run ${r.openRun} is open`;
  }
  if (hasChanges && isImmediate)
    return "held while its folder has changes that are not committed";
  // record.limit holds both hard limits and non-counted limits on soft routines (limits.ts).
  if (r.limit) {
    const lower = r.limit.toLowerCase();
    const inScope =
      isImmediate ||
      (lower.includes("week")
        ? at - now <= 7 * DAY
        : lower.includes("day")
          ? at - now <= DAY
          : false);
    if (inScope) return `held by limit: ${r.limit}`;
  }
  return null;
}

/** Builds silent/paused status bands overlapping [rangeStart, rangeEnd]. */
function buildBands(
  view: RoutineView,
  now: number,
  rangeStart: number,
  rangeEnd: number,
): StatusBand[] {
  const r = view.record;
  if (!r) return [];
  const bands: StatusBand[] = [];
  const heldCount = r.waiting.length + r.pending.length;
  if (isSilent(r, now) && r.silent) {
    const start = Math.max(rangeStart, r.silent.since);
    const end = Math.min(rangeEnd, r.silent.until ?? rangeEnd);
    if (end > start) {
      bands.push({
        kind: "silent",
        start,
        end,
        until: r.silent.until,
        heldCount,
      });
    }
  }
  if (isPaused(r, now) && r.paused) {
    const start = Math.max(rangeStart, r.paused.since);
    const end = Math.min(rangeEnd, r.paused.until ?? rangeEnd);
    if (end > start) {
      bands.push({
        kind: "paused",
        start,
        end,
        until: r.paused.until,
        heldCount,
      });
    }
  }
  return bands;
}

/** Computes effective timezone for a routine, or null for browser local. */
export function routineZone(view: RoutineView): string | null {
  const z = view.schedule?.zone ?? view.settings?.tz ?? null;
  if (!z) return null;
  try {
    zoneFormatter(z);
    return z;
  } catch {
    return null;
  }
}

/** Projects future activations and unsampled collision timestamps within [rangeStart, rangeEnd]. */
function projectFuture(
  view: RoutineView,
  key: string,
  now: number,
  rangeStart: number,
  rangeEnd: number,
  hasChanges: boolean,
): { items: FutureItem[]; peerTimes: number[] } {
  const s = view.settings;
  const r = view.record;
  if (!s || !r || r.ended) return { items: [], peerTimes: [] };

  const items: FutureItem[] = [];
  const peerTimes: number[] = [];
  const windowStart = Math.max(now, rangeStart);
  const zone = routineZone(view);
  const deadline = s.once && s.by !== null ? s.by : null;
  const upper = deadline !== null ? Math.min(rangeEnd, deadline) : rangeEnd;

  const parsedCrons: Cron[] = (s.cron ?? [])
    .map(parseCron)
    .filter((c): c is Cron => typeof c !== "string");

  // 1. Broken routine retries (D25 / D61: keep broken routines on retry branch even while paused).
  if (r.broken) {
    let t =
      r.nextCheck !== null && r.nextCheck > now
        ? r.nextCheck
        : now + BROKEN_WAIT;
    const retries: number[] = [];
    if (s.cron?.length) {
      if (t <= upper) {
        if (t >= windowStart) retries.push(t);
        if (parsedCrons.length) {
          // Single-pass cron scan in (t, upper] — avoids per-step Intl overhead
          // and naturally stops when the next cron fire lies past `upper`.
          const cronHits = cronTimesInWindow(parsedCrons, t, upper, zone);
          let ci = 0;
          while (retries.length < MAX_UNSAMPLED_CRON) {
            while (ci < cronHits.length && (cronHits[ci] as number) <= t) ci++;
            if (ci >= cronHits.length) break;
            const nextCron = cronHits[ci] as number;
            t = Math.max(t + BROKEN_WAIT, nextCron);
            if (t > upper) break;
            if (t >= windowStart) retries.push(t);
          }
        }
      }
    } else {
      if (t < windowStart) {
        t += Math.ceil((windowStart - t) / BROKEN_WAIT) * BROKEN_WAIT;
      }
      while (t <= upper && retries.length < MAX_UNSAMPLED_CRON) {
        retries.push(t);
        t += BROKEN_WAIT;
      }
    }
    const stride = Math.max(1, Math.ceil(retries.length / MAX_FUTURE_PER_LANE));
    for (let i = 0; i < retries.length; i += stride) {
      const at = retries[i] as number;
      const isImmediate = i === 0 && at - now <= 2 * HOUR;
      const heldReason = heldReasonAt(view, at, now, hasChanges, isImmediate);
      const count = Math.min(stride, retries.length - i);
      items.push({
        kind: "future",
        id: `${key}:retry:${at}`,
        routineKey: key,
        at,
        futureKind: "retry",
        graceMs: null,
        customGrace: false,
        held: heldReason !== null,
        heldReason,
        stepCount: count,
        label: s.cron?.length ? "broken cron retry" : "broken hourly retry",
      });
    }
  } else if (s.cron?.length && upper > windowStart) {
    // 2. Clock schedule (cron): always preserve machine-computed schedule.next / nextCheck
    // even if a Bun.cron line cannot be parsed locally, and fill remaining window via parseCron.
    const times: number[] = [];
    const seen = new Set<number>();
    const addTime = (t: number) => {
      const rounded = Math.floor(t / MINUTE) * MINUTE;
      if (t <= now || t < windowStart || t > upper || seen.has(rounded)) return;
      seen.add(rounded);
      times.push(t);
    };
    for (const t of view.schedule?.next ?? []) addTime(t);
    if (r.nextCheck !== null) addTime(r.nextCheck);
    if (parsedCrons.length) {
      const walked = cronTimesInWindow(
        parsedCrons,
        Math.max(now, windowStart - MINUTE),
        upper,
        zone,
      );
      for (const t of walked) addTime(t);
    }
    times.sort((a, b) => a - b);

    // Record unsampled unheld occurrences for accurate fleet load & peer collision checks.
    for (let i = 0; i < times.length; i++) {
      const t = times[i] as number;
      const isImmediate = i === 0 && t - now <= 2 * HOUR;
      if (heldReasonAt(view, t, now, hasChanges, isImmediate) === null) {
        peerTimes.push(t);
      }
    }

    const effectiveGrace = Math.max(LATE_GRACE, s.late ?? 0);
    const stride = Math.max(1, Math.ceil(times.length / MAX_FUTURE_PER_LANE));
    for (let i = 0; i < times.length; i += stride) {
      const at = times[i] as number;
      const isImmediate = i === 0 && at - now <= 2 * HOUR;
      const heldReason = heldReasonAt(view, at, now, hasChanges, isImmediate);
      items.push({
        kind: "future",
        id: `${key}:cron:${at}`,
        routineKey: key,
        at,
        futureKind: "cron",
        graceMs: effectiveGrace,
        customGrace: s.late !== null && s.late > LATE_GRACE,
        held: heldReason !== null,
        heldReason,
        stepCount: Math.min(stride, times.length - i),
        label: s.cron.join("; "),
      });
    }
  } else if (s.every !== null && s.every > 0 && upper > windowStart) {
    // 3. Interval schedule (every): project from nextCheck or lastCheck + every.
    let first =
      r.nextCheck !== null && r.nextCheck > now
        ? r.nextCheck
        : (r.lastCheck ?? now) + s.every;
    if (first <= now) {
      const missed = Math.floor((now - first) / s.every) + 1;
      first += missed * s.every;
    }
    if (first < windowStart) {
      const skip = Math.ceil((windowStart - first) / s.every);
      first += skip * s.every;
    }
    if (first <= upper) {
      const total = Math.floor((upper - first) / s.every) + 1;
      const stride = Math.max(1, Math.ceil(total / MAX_FUTURE_PER_LANE));
      for (let i = 0; i < total; i += stride) {
        const at = first + i * s.every;
        if (at > upper) break;
        const isImmediate = i === 0 && at - now <= 2 * HOUR;
        const heldReason = heldReasonAt(view, at, now, hasChanges, isImmediate);
        items.push({
          kind: "future",
          id: `${key}:every:${at}`,
          routineKey: key,
          at,
          futureKind: "interval",
          graceMs: null,
          customGrace: false,
          held: heldReason !== null,
          heldReason,
          stepCount: Math.min(stride, total - i),
          label: `every ${everyLabel(s.every)}`,
        });
      }
    }
  }

  // 4. Once-routine deadline flag (applies full hold checks at deadline).
  if (deadline !== null && deadline >= rangeStart && deadline <= rangeEnd) {
    const isImmediate = deadline - now <= 2 * HOUR;
    const heldReason = heldReasonAt(
      view,
      deadline,
      now,
      hasChanges,
      isImmediate,
    );
    if (heldReason === null) peerTimes.push(deadline);
    items.push({
      kind: "future",
      id: `${key}:deadline:${deadline}`,
      routineKey: key,
      at: deadline,
      futureKind: "deadline",
      graceMs: null,
      customGrace: false,
      held: heldReason !== null,
      heldReason,
      stepCount: 1,
      label: byText(view) || "deadline",
    });
  }

  return { items, peerTimes };
}

/**
 * Coalesces contiguous sequences of quiet checks into clusters on wider zooms,
 * never spanning over an intervening run, failure, or filtered check.
 */
function coalesceContiguousQuiet(
  key: string,
  checks: CheckItem[],
  interruptTimes: number[],
  clusterMs: number,
): (CheckItem | ClusterItem)[] {
  if (clusterMs <= 0 || checks.length < CLUSTER_MIN) return checks;
  const sorted = [...checks].sort((a, b) => a.at - b.at);
  const interrupts = [...interruptTimes].sort((a, b) => a - b);
  const out: (CheckItem | ClusterItem)[] = [];
  let quietRun: CheckItem[] = [];
  let runIdx = 0;

  const flushRun = () => {
    if (!quietRun.length) return;
    const buckets = new Map<number, CheckItem[]>();
    for (const item of quietRun) {
      const b = Math.floor(item.at / clusterMs);
      const list = buckets.get(b) ?? [];
      list.push(item);
      buckets.set(b, list);
    }
    for (const [bucket, list] of buckets) {
      if (list.length < CLUSTER_MIN) {
        out.push(...list);
        continue;
      }
      const first = list[0] as CheckItem;
      const last = list.at(-1) as CheckItem;
      out.push({
        kind: "cluster",
        id: `${key}:cluster:${bucket}:${runIdx++}`,
        routineKey: key,
        at: Math.round((first.at + last.at) / 2),
        start: first.at,
        end: last.at,
        count: list.length,
      });
    }
    quietRun = [];
  };

  for (const item of sorted) {
    if (item.checkKind !== "quiet") {
      flushRun();
      out.push(item);
      continue;
    }
    const prev = quietRun.at(-1);
    if (prev && interrupts.some((t) => t > prev.at && t < item.at)) {
      flushRun();
    }
    quietRun.push(item);
  }
  flushRun();
  return out;
}

/** Computes the oldest covered timestamp across enabled layers that hit their snapshot cap. */
function computeHistoryFloor(
  view: RoutineView,
  opts: Pick<TimelineOptions, "showRuns" | "watchMode">,
): number | null {
  let floor: number | null = null;
  const raise = (ts: number) => {
    if (Number.isFinite(ts)) floor = floor === null ? ts : Math.max(floor, ts);
  };
  if (opts.watchMode !== "off") {
    if (view.checks.length >= CHECKS_SNAPSHOT_CAP) {
      raise(
        view.checks.reduce((min, c) => (c.at < min ? c.at : min), Infinity),
      );
    }
    if (view.events.length >= EVENTS_LISTED && view.checks.length === 0) {
      raise(
        view.events.reduce((min, e) => (e.at < min ? e.at : min), Infinity),
      );
    }
  }
  if (opts.showRuns && view.runs.length >= RUNS_SNAPSHOT_CAP) {
    raise(
      view.runs.reduce(
        (min, r) => (r.startedAt < min ? r.startedAt : min),
        Infinity,
      ),
    );
  }
  return floor;
}

/**
 * The run's answered waits for Robert. A run from before 2026-12-10 kept
 * only their sum: when it asked once, its question's log book entry gives
 * the wait's start.
 */
function pastWaits(run: RoutineRun, log: LogEntry[]): [number, number][] {
  if (run.waits) return [...run.waits];
  if (!run.waited) return [];
  const asked = log.filter(
    (e) => e.kind === "run" && e.run === run.n && e.verdict === "needs-you",
  );
  const at = asked.length === 1 ? asked[0]?.at : undefined;
  return at === undefined ? [] : [[at, at + run.waited]];
}

/** Builds one swimlane for `view` over [rangeStart, rangeEnd]. */
export function buildLane(
  view: RoutineView,
  now: number,
  rangeStart: number,
  rangeEnd: number,
  opts: TimelineOptions,
): TimelineLane {
  const key = routineKey(view);
  const items: TimelineItem[] = [];
  const bands = buildBands(view, now, rangeStart, rangeEnd);
  const hasChanges = folderChanges(view).length > 0;
  // Collect run start/end timestamps regardless of opts.showRuns so hiding runs
  // never causes quiet checks on either side of a real run to coalesce into one cluster.
  const runInterrupts: number[] = [];
  for (const run of view.runs) {
    runInterrupts.push(run.startedAt);
    if (run.endedAt !== null) runInterrupts.push(run.endedAt);
  }

  // 1. Runs (past & open).
  if (opts.showRuns) {
    for (const run of view.runs) {
      const start = run.startedAt;
      const open = run.endedAt === null && view.record?.openRun === run.n;
      const end =
        run.endedAt ?? (open ? Math.max(now, start + MINUTE) : start + MINUTE);
      if (end < rangeStart || start > rangeEnd) continue;
      const asks = open && run.verdict === "needs-you";
      const waits = pastWaits(run, view.log);
      if (asks) waits.push([Math.max(start, run.askedAt ?? start), end]);
      items.push({
        kind: "run",
        id: `${key}:run:${run.n}`,
        routineKey: key,
        at: start,
        start,
        end,
        open,
        asks,
        waits,
        run,
      });
    }
  }

  // 2. Checks that woke no run, batched waiting events, and standalone pushed events.
  if (opts.watchMode !== "off") {
    const allEvents: EventRow[] = [
      ...(view.record?.waiting ?? []),
      ...(view.record?.pending ?? []),
      ...view.events,
    ];
    const attachedEventIds = new Set<string>();
    const checkItems: CheckItem[] = [];
    // Stable IDs keyed by (at, planned) so rolling 200-check refreshes never shift check IDs.
    const seenCheckKeys = new Map<string, number>();

    for (const c of view.checks) {
      if (c.at < rangeStart || c.at > rangeEnd) continue;
      const checkKind = classifyCheck(c);
      // Skip checks that only woke a run without dropping, triaging, failing triage, or writing stderr.
      if (c.woke !== null && checkKind === "quiet") continue;
      if (
        c.woke !== null &&
        checkKind === "filtered" &&
        sum(c.dropped) === 0 &&
        sum(c.triaged) === 0 &&
        c.triageFailed === 0 &&
        !c.stderr
      ) {
        continue;
      }
      if (opts.watchMode === "filtered" && checkKind === "quiet") continue;
      const matched =
        checkKind === "filtered" ? eventsForCheck(c, allEvents) : [];
      for (const e of matched) attachedEventIds.add(e.id);
      const baseId = `${key}:check:${c.at}:${c.planned}`;
      const dup = seenCheckKeys.get(baseId) ?? 0;
      seenCheckKeys.set(baseId, dup + 1);
      checkItems.push({
        kind: "check",
        id: dup === 0 ? baseId : `${baseId}:${dup}`,
        routineKey: key,
        at: c.at,
        checkKind,
        check: c,
        matchedEvents: matched,
      });
    }
    items.push(
      ...coalesceContiguousQuiet(
        key,
        checkItems,
        runInterrupts,
        opts.clusterMs,
      ),
    );

    // Waiting / batched events currently held in the gate.
    const r = view.record;
    if (r && (r.waiting.length > 0 || r.pending.length > 0)) {
      const first = r.waiting[0] ?? r.pending[0];
      const batchMs = view.settings?.gate.batch ?? 0;
      const canBatchFlush =
        r.waiting.length > 0 &&
        batchMs > 0 &&
        !isPaused(r, now) &&
        !isSilent(r, now) &&
        !r.waiting.some((e) => e.source === "deadline");
      const rawFlush = canBatchFlush && first ? first.at + batchMs : null;
      const batchEnd = Math.max(now, rawFlush ?? now);
      if (first && batchEnd >= rangeStart && first.at <= rangeEnd) {
        for (const e of r.waiting) attachedEventIds.add(e.id);
        for (const e of r.pending) attachedEventIds.add(e.id);
        const wait = waitsFor(view, now);
        const reason =
          batchNote(view, now) ??
          wait?.text ??
          (r.pending.length > 0
            ? `${r.pending.length} waiting for triage`
            : `${r.waiting.length} waiting for next tick`);
        items.push({
          kind: "batch",
          id: `${key}:batch:${first.at}`,
          routineKey: key,
          at: first.at,
          flushAt: rawFlush,
          waiting: r.waiting,
          pending: r.pending,
          reason,
        });
      }
    }

    // Standalone pushed (inbox) events not already attached to a rendered check or batch.
    const silentBand = bands.find((b) => b.kind === "silent");
    for (const e of allEvents) {
      if (e.source !== "inbox") continue;
      if (e.at < rangeStart || e.at > rangeEnd) continue;
      if (e.fate.kind === "woke" || attachedEventIds.has(e.id)) continue;
      const inSilent =
        silentBand !== undefined &&
        e.at >= silentBand.start &&
        e.at <= silentBand.end;
      items.push({
        kind: "pushed",
        id: `${key}:pushed:${e.id}:${e.at}`,
        routineKey: key,
        at: e.at,
        event: e,
        silent: inSilent,
      });
    }
  }

  // 3. Future scheduled activations.
  let futurePeerTimes: number[] = [];
  if (opts.showFuture) {
    const projected = projectFuture(
      view,
      key,
      now,
      rangeStart,
      rangeEnd,
      hasChanges,
    );
    items.push(...projected.items);
    futurePeerTimes = projected.peerTimes;
  }

  items.sort((a, b) => a.at - b.at);

  return {
    key,
    view,
    scheduleSummary: laneScheduleSummary(view),
    bands,
    items,
    futurePeerTimes,
    historyFloor: computeHistoryFloor(view, opts),
    activityCount: items.length,
  };
}

/** Builds all visible swimlanes sorted by urgency/state (same default as Ledger). */
export function buildTimeline(
  routines: RoutineView[],
  now: number,
  rangeStart: number,
  rangeEnd: number,
  opts: TimelineOptions & { machine: string | null; activeOnly: boolean },
): TimelineLane[] {
  const ordered = sortRoutines(routines, "needs-you").filter(
    (r) => opts.machine === null || r.machine === opts.machine,
  );
  const lanes = ordered.map((view) =>
    buildLane(view, now, rangeStart, rangeEnd, opts),
  );
  if (!opts.activeOnly) return lanes;
  return lanes.filter(
    (lane) =>
      lane.activityCount > 0 ||
      lane.bands.length > 0 ||
      (lane.historyFloor !== null && lane.historyFloor > rangeStart) ||
      lane.view.state === "asks" ||
      lane.view.state === "broken",
  );
}

/** Shared bucket geometry for the fleet load strip and inspector collision checks. */
function loadStripStep(
  rangeStart: number,
  rangeEnd: number,
  bucketMs: number,
): { count: number; step: number } {
  const span = Math.max(MINUTE, rangeEnd - rangeStart);
  const count = Math.max(1, Math.min(240, Math.ceil(span / bucketMs)));
  return { count, step: span / count };
}

/** Computes fleet-wide concurrency & upcoming schedule collision buckets from unsampled times. */
export function buildLoadStrip(
  lanes: TimelineLane[],
  rangeStart: number,
  rangeEnd: number,
  bucketMs: number,
): LoadBucket[] {
  const { count, step } = loadStripStep(rangeStart, rangeEnd, bucketMs);
  const buckets: LoadBucket[] = Array.from({ length: count }, (_, i) => ({
    start: rangeStart + i * step,
    end: rangeStart + (i + 1) * step,
    pastRuns: 0,
    futureCount: 0,
    futureRoutines: [],
    collision: false,
  }));

  for (const lane of lanes) {
    const futureHit = new Set<number>();
    const runHit = new Set<number>();
    for (const item of lane.items) {
      if (item.kind === "run") {
        const i0 = Math.max(0, Math.floor((item.start - rangeStart) / step));
        const i1 = Math.min(
          count - 1,
          Math.floor((Math.max(item.start, item.end) - rangeStart) / step),
        );
        for (let i = i0; i <= i1; i++) runHit.add(i);
      }
    }
    for (const t of lane.futurePeerTimes) {
      const idx = Math.floor((t - rangeStart) / step);
      if (idx >= 0 && idx < count) futureHit.add(idx);
    }
    for (const i of runHit) {
      const b = buckets[i];
      if (b) b.pastRuns++;
    }
    for (const i of futureHit) {
      const b = buckets[i];
      if (b) {
        b.futureCount++;
        b.futureRoutines.push(lane.view.name);
      }
    }
  }
  for (const b of buckets) b.collision = b.futureCount >= 2;
  return buckets;
}

/** Other unheld routines scheduled in the same load-strip bucket as `at`. */
export function collidingInBucket(
  lanes: TimelineLane[],
  routineKeySelf: string,
  at: number,
  rangeStart: number,
  rangeEnd: number,
  bucketMs: number,
): string[] {
  const { count, step } = loadStripStep(rangeStart, rangeEnd, bucketMs);
  const targetIdx = Math.floor((at - rangeStart) / step);
  if (targetIdx < 0 || targetIdx >= count) return [];
  const names: string[] = [];
  for (const lane of lanes) {
    if (lane.key === routineKeySelf) continue;
    if (
      lane.futurePeerTimes.some(
        (t) => Math.floor((t - rangeStart) / step) === targetIdx,
      )
    ) {
      names.push(lane.view.name);
    }
  }
  return names;
}

/** Other unheld routines scheduled within `windowMs` of `at`, using unsampled occurrences. */
export function collidingRoutines(
  lanes: TimelineLane[],
  routineKeySelf: string,
  at: number,
  windowMs = 5 * MINUTE,
): string[] {
  const names: string[] = [];
  for (const lane of lanes) {
    if (lane.key === routineKeySelf) continue;
    if (lane.futurePeerTimes.some((t) => Math.abs(t - at) <= windowMs)) {
      names.push(lane.view.name);
    }
  }
  return names;
}

/** Computes major & minor ruler ticks across [rangeStart, rangeEnd] with DST-safe local stepping. */
export function computeTicks(
  rangeStart: number,
  rangeEnd: number,
  zoomOrSpan?: ZoomLevel | number,
): RulerTick[] {
  const span = Math.max(MINUTE, rangeEnd - rangeStart);
  const scaleSpan =
    typeof zoomOrSpan === "string"
      ? ZOOM_CONFIG[zoomOrSpan].spanMs
      : typeof zoomOrSpan === "number"
        ? zoomOrSpan
        : span;
  const scale = scaleForSpan(scaleSpan);
  const ticks: RulerTick[] = [];

  const cursor = new Date(rangeStart);
  cursor.setSeconds(0, 0);

  if (scale.stepUnit === "min") {
    const rem = cursor.getMinutes() % scale.step;
    if (rem) cursor.setMinutes(cursor.getMinutes() + (scale.step - rem));
    while (cursor.getTime() < rangeStart) {
      cursor.setMinutes(cursor.getMinutes() + scale.step);
    }
  } else if (scale.stepUnit === "hour") {
    cursor.setMinutes(0);
    const rem = cursor.getHours() % scale.step;
    if (rem) cursor.setHours(cursor.getHours() + (scale.step - rem));
    while (cursor.getTime() < rangeStart) {
      cursor.setHours(cursor.getHours() + scale.step);
    }
  } else {
    cursor.setHours(0, 0, 0, 0);
    while (cursor.getTime() < rangeStart) {
      cursor.setDate(cursor.getDate() + scale.step);
      cursor.setHours(0, 0, 0, 0);
    }
  }

  let cur = cursor.getTime();
  while (cur <= rangeEnd) {
    const d = new Date(cur);
    const h = d.getHours();
    const m = d.getMinutes();
    const dayStart = h === 0 && m === 0;
    const major =
      scale.stepUnit === "min"
        ? scale.majorEvery >= 60
          ? m === 0
          : m % scale.majorEvery === 0
        : scale.stepUnit === "hour"
          ? scale.majorEvery >= 24
            ? dayStart
            : h % scale.majorEvery === 0 && m === 0
          : dayStart;
    const hhmm = d.toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
    });
    const dayLabel = d.toLocaleDateString("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
    });
    ticks.push({
      at: cur,
      pct: ((cur - rangeStart) / span) * 100,
      major,
      dayStart,
      label: scale.labelDays && dayStart ? dayLabel : hhmm,
      dayLabel,
    });

    const next = new Date(cur);
    if (scale.stepUnit === "min") {
      next.setMinutes(next.getMinutes() + scale.step);
    } else if (scale.stepUnit === "hour") {
      next.setHours(next.getHours() + scale.step, 0, 0, 0);
      // Re-align onto step-aligned local hours after a DST spring-forward/fall-back.
      const rem = next.getHours() % scale.step;
      if (rem !== 0) {
        next.setHours(next.getHours() + (scale.step - rem), 0, 0, 0);
      }
    } else {
      next.setDate(next.getDate() + scale.step);
      next.setHours(0, 0, 0, 0);
    }
    const nextMs = next.getTime();
    // Monotonic guard across fall-back repeated hours.
    const fallbackMs =
      scale.stepUnit === "min"
        ? scale.step * MINUTE
        : scale.stepUnit === "hour"
          ? HOUR
          : DAY;
    cur = nextMs > cur ? nextMs : cur + fallbackMs;
  }
  return ticks;
}

/** One-line description of any timeline item for tooltips and screen readers. */
export function itemSummary(
  item: TimelineItem,
  routineName: string,
  now: number,
  zone: string | null = null,
): string {
  switch (item.kind) {
    case "run": {
      const state = item.open
        ? item.asks
          ? "asks you"
          : "working"
        : (item.run.verdict ?? "done");
      const cost =
        item.run.dollars !== null ? ` · $${item.run.dollars.toFixed(2)}` : "";
      const line = item.run.line ? ` — ${item.run.line}` : "";
      return `${routineName} run ${item.run.n} (${state}${cost})${line}`;
    }
    case "check": {
      const c = item.check;
      if (item.checkKind === "failed")
        return `${routineName} check failed (${c.failure?.kind ?? "error"}): ${c.failure?.detail ?? ""}`;
      if (item.checkKind === "skipped")
        return `${routineName} check skipped: ${c.skipped ?? ""}`;
      if (item.checkKind === "filtered") {
        const dropped = sum(c.dropped);
        const triaged = sum(c.triaged);
        const parts = [`${Math.max(0, c.events - c.seen)} new`];
        if (dropped) parts.push(`${dropped} dropped by rules`);
        if (triaged) parts.push(`${triaged} triaged out`);
        if (c.triageFailed) parts.push(`${c.triageFailed} triage failed`);
        const outcome = c.woke !== null ? `woke run ${c.woke}` : "no run";
        return `${routineName} check (${clock(c.at, now)}): ${parts.join(", ")} · ${outcome}`;
      }
      return `${routineName} quiet check (${clock(c.at, now)}): ${c.events} seen, 0 new`;
    }
    case "cluster":
      return `${routineName}: ${item.count} quiet checks (${clock(item.start, now)} – ${clock(item.end, now)})`;
    case "batch":
      return `${routineName}: ${item.reason}`;
    case "pushed":
      return `${routineName} pushed${item.silent ? " (silent)" : ""}: ${item.event.title}`;
    case "future": {
      const rel = formatRelative(item.at, now);
      const kind =
        item.futureKind === "deadline"
          ? "once deadline"
          : item.futureKind === "retry"
            ? "broken retry"
            : "scheduled";
      const held = item.heldReason ? ` (${item.heldReason})` : "";
      // Only a routine's own late: draws a visible late window.
      const late =
        item.customGrace && item.graceMs
          ? `; if missed, it may still run until ${zonedClock(item.at + item.graceMs, now, zone)}`
          : "";
      return `${routineName} ${kind} ${zonedClock(item.at, now, zone)} (${rel})${held}${late}`;
    }
  }
}
