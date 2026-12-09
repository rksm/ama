// Pure data model and calculations for the Routines timeline page
// (/routines/timeline, src/page/routines-timeline.ts). No DOM code, so
// bun test runs it directly.
//
// Each routine becomes one swimlane spanning [rangeStart, rangeEnd] around
// `now`: past runs, non-run watch/gate checks (quiet, filtered/triaged,
// failed, skipped, batched), silent/paused bands, and projected future
// activations (cron, interval, broken retries, and once deadlines). Dense
// quiet checks coalesce into clusters on wider zooms.

import { sortRoutines } from "../view/routine-order.ts";
import {
  type CheckLine,
  type EventRow,
  isPaused,
  isSilent,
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
} from "./routines-text.ts";
import { dueTimes, scheduleSays } from "./schedule-rules.ts";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Supported timeline zoom levels. */
export const ZOOMS = ["6h", "24h", "7d"] as const;
export type ZoomLevel = (typeof ZOOMS)[number];

/** Visibility of non-run watch/gate activations. */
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
  end: number;
  open: boolean;
  asks: boolean;
  waitingSince: number | null;
  run: RoutineRun;
}

export type CheckKind = "quiet" | "filtered" | "failed" | "skipped";

/** A single watch/gate check that did not start a run (or failed/skipped). */
export interface CheckItem {
  kind: "check";
  id: string;
  routineKey: string;
  at: number;
  checkKind: CheckKind;
  check: CheckLine;
  matchedEvents: EventRow[];
}

/** Dense quiet/filtered checks collapsed into one marker on wider zooms. */
export interface ClusterItem {
  kind: "cluster";
  id: string;
  routineKey: string;
  at: number;
  start: number;
  end: number;
  count: number;
  quietCount: number;
  filteredCount: number;
  checks: CheckLine[];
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
  graceMs: number | null;
  held: boolean;
  heldReason: string | null;
  /** Number of interval checks represented when coalesced on wide zooms. */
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
/** Maximum future items requested from dueTimes before coalescing. */
const MAX_CRON_PROJECTIONS = 96;
/** Threshold at which quiet checks coalesce inside a cluster bucket. */
const CLUSTER_MIN = 3;

/** Classifies a CheckLine that did not wake a run. */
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
  if (s.gate.triage) parts.push("triage");
  if (s.gate.batch) parts.push(`batch ${shortSpan(s.gate.batch)}`);
  if (s.once) parts.push("once");
  return parts.join(" · ");
}

/** Compact span such as "5m", "2h", "3d". */
export function shortSpan(ms: number): string {
  const abs = Math.abs(ms);
  if (abs < MINUTE) return `${Math.max(1, Math.round(abs / 1000))}s`;
  if (abs < HOUR) return `${Math.max(1, Math.round(abs / MINUTE))}m`;
  if (abs < DAY) {
    const h = Math.floor(abs / HOUR);
    const m = Math.round((abs % HOUR) / MINUTE);
    return m > 0 && h < 6 ? `${h}h ${m}m` : `${Math.round(abs / HOUR)}h`;
  }
  const d = Math.floor(abs / DAY);
  const h = Math.round((abs % DAY) / HOUR);
  return h > 0 && d < 3 ? `${d}d ${h}h` : `${Math.round(abs / DAY)}d`;
}

/** Relative time string from `now`, such as "in 12m", "2h ago", or "now". */
export function formatRelative(at: number, now: number): string {
  const diff = at - now;
  if (Math.abs(diff) < 45_000) return "now";
  return diff > 0 ? `in ${shortSpan(diff)}` : `${shortSpan(-diff)} ago`;
}

/** Matches decided/waiting EventRows that arrived near a check's timestamp. */
function eventsNearCheck(check: CheckLine, allEvents: EventRow[]): EventRow[] {
  return allEvents.filter(
    (e) =>
      Math.abs(e.at - check.at) <= 65_000 &&
      (e.fate.kind === "dropped" ||
        e.fate.kind === "triaged" ||
        e.fate.kind === "waits" ||
        e.fate.kind === "triage"),
  );
}

/** Converts RoutineSettings.every ms into a short duration string for dueTimes. */
function everyText(ms: number): string {
  if (ms % DAY === 0) return `${ms / DAY}d`;
  if (ms % HOUR === 0) return `${ms / HOUR}h`;
  if (ms % MINUTE === 0) return `${ms / MINUTE}m`;
  return `${Math.max(1, Math.round(ms / 1000))}s`;
}

/** Why future triggers of a routine are currently held, or null. */
function futureHeldReason(view: RoutineView, now: number): string | null {
  const r = view.record;
  if (!r) return null;
  if (isPaused(r, now)) return "paused";
  if (isSilent(r, now)) return "silent (watching only, no runs)";
  if (r.openRun !== null) {
    const open = view.runs.find((x) => x.n === r.openRun);
    if (open?.verdict === "needs-you")
      return `held while run ${r.openRun} asks`;
    return `run ${r.openRun} is open`;
  }
  if (r.limit && !r.soft) return `held by limit: ${r.limit}`;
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

/** Projects future activations for a routine within (now, rangeEnd]. */
function projectFuture(
  view: RoutineView,
  key: string,
  now: number,
  rangeStart: number,
  rangeEnd: number,
): FutureItem[] {
  const s = view.settings;
  const r = view.record;
  if (!s || !r || r.ended) return [];

  const items: FutureItem[] = [];
  const windowStart = Math.max(now, rangeStart);
  const heldReason = futureHeldReason(view, now);
  const held = heldReason !== null;

  // Once-routine deadline flag (shown even if before/after other checks).
  const deadline = s.once && s.by !== null ? s.by : null;
  const upper = deadline !== null ? Math.min(rangeEnd, deadline) : rangeEnd;

  // 1. Broken routine retries (D25 / D61: once an hour or next cron time).
  if (r.broken && !isPaused(r, now)) {
    const first =
      r.nextCheck !== null && r.nextCheck > now ? r.nextCheck : now + HOUR;
    const span = Math.max(0, upper - first);
    const rawCount = first <= upper ? Math.floor(span / HOUR) + 1 : 0;
    const stride = Math.max(1, Math.ceil(rawCount / MAX_FUTURE_PER_LANE));
    for (
      let t = first, i = 0;
      t <= upper && items.length < MAX_FUTURE_PER_LANE;
      t += HOUR * stride, i++
    ) {
      if (t < windowStart) continue;
      items.push({
        kind: "future",
        id: `${key}:retry:${t}:${i}`,
        routineKey: key,
        at: t,
        futureKind: "retry",
        graceMs: null,
        held,
        heldReason,
        stepCount: stride,
        label:
          stride > 1
            ? `broken retry (every ${stride}h shown)`
            : "broken hourly retry",
      });
    }
  } else if (s.cron?.length && upper > windowStart) {
    // 2. Clock schedule (cron): seed with machine's exact next times, then
    // continue with browser-side dueTimes for the rest of the window.
    const times: number[] = [];
    const seen = new Set<number>();
    const addTime = (t: number) => {
      const rounded = Math.floor(t / MINUTE) * MINUTE;
      if (t <= now || t > upper || seen.has(rounded)) return;
      seen.add(rounded);
      times.push(t);
    };
    for (const t of view.schedule?.next ?? []) addTime(t);
    if (r.nextCheck !== null && r.nextCheck > now && r.nextCheck <= upper) {
      addTime(r.nextCheck);
    }
    const seedAfter = times.length ? Math.max(...times) : now;
    if (seedAfter < upper) {
      const projected = dueTimes(
        { every: null, cron: s.cron, by: null },
        new Date(seedAfter),
        MAX_CRON_PROJECTIONS,
      );
      for (const d of projected) {
        const t = d.getTime();
        if (t > upper) break;
        addTime(t);
      }
    }
    times.sort((a, b) => a - b);
    const inRange = times.filter((t) => t >= windowStart && t <= upper);
    const stride = Math.max(1, Math.ceil(inRange.length / MAX_FUTURE_PER_LANE));
    for (let i = 0; i < inRange.length; i += stride) {
      const t = inRange[i] as number;
      items.push({
        kind: "future",
        id: `${key}:cron:${t}`,
        routineKey: key,
        at: t,
        futureKind: "cron",
        graceMs: s.late,
        held,
        heldReason,
        stepCount: Math.min(stride, inRange.length - i),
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
      for (
        let t = first, count = 0;
        t <= upper && count < MAX_FUTURE_PER_LANE;
        t += s.every * stride, count++
      ) {
        items.push({
          kind: "future",
          id: `${key}:every:${t}`,
          routineKey: key,
          at: t,
          futureKind: "interval",
          graceMs: null,
          held,
          heldReason,
          stepCount: stride,
          label: `every ${everyText(s.every)}`,
        });
      }
    }
  }

  // 4. Once-routine deadline flag.
  if (deadline !== null && deadline >= rangeStart && deadline <= rangeEnd) {
    items.push({
      kind: "future",
      id: `${key}:deadline:${deadline}`,
      routineKey: key,
      at: deadline,
      futureKind: "deadline",
      graceMs: null,
      held: isPaused(r, now),
      heldReason: isPaused(r, now) ? "paused" : null,
      stepCount: 1,
      label: byText(view) || "deadline",
    });
  }

  return items;
}

/** Coalesces quiet checks into compact clusters when zoomed out. */
function coalesceQuietChecks(
  key: string,
  checks: CheckItem[],
  clusterMs: number,
): (CheckItem | ClusterItem)[] {
  if (clusterMs <= 0 || checks.length < CLUSTER_MIN) return checks;
  const out: (CheckItem | ClusterItem)[] = [];
  const buckets = new Map<number, CheckItem[]>();
  for (const item of checks) {
    if (item.checkKind !== "quiet") {
      out.push(item);
      continue;
    }
    const bucket = Math.floor(item.at / clusterMs);
    const list = buckets.get(bucket) ?? [];
    list.push(item);
    buckets.set(bucket, list);
  }
  for (const [bucket, list] of buckets) {
    if (list.length < CLUSTER_MIN) {
      out.push(...list);
      continue;
    }
    list.sort((a, b) => a.at - b.at);
    const first = list[0] as CheckItem;
    const last = list.at(-1) as CheckItem;
    out.push({
      kind: "cluster",
      id: `${key}:cluster:${bucket}`,
      routineKey: key,
      at: Math.round((first.at + last.at) / 2),
      start: first.at,
      end: last.at,
      count: list.length,
      quietCount: list.length,
      filteredCount: 0,
      checks: list.map((x) => x.check),
    });
  }
  return out;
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

  // 1. Runs (past & open).
  if (opts.showRuns) {
    for (const run of view.runs) {
      const start = run.startedAt;
      const open = run.endedAt === null && view.record?.openRun === run.n;
      const end =
        run.endedAt ?? (open ? Math.max(now, start + MINUTE) : start + MINUTE);
      if (end < rangeStart || start > rangeEnd) continue;
      const asks = run.verdict === "needs-you";
      items.push({
        kind: "run",
        id: `${key}:run:${run.n}`,
        routineKey: key,
        at: start,
        start,
        end,
        open,
        asks,
        waitingSince: asks ? (run.askedAt ?? start) : null,
        run,
      });
    }
  }

  // 2. Non-run watch/gate checks, batched waiting events, and silent pushed events.
  if (opts.watchMode !== "off") {
    const allEvents: EventRow[] = [
      ...(view.record?.waiting ?? []),
      ...(view.record?.pending ?? []),
      ...view.events,
    ];
    const checkItems: CheckItem[] = [];
    for (const c of view.checks) {
      if (c.at < rangeStart || c.at > rangeEnd) continue;
      // Checks that woke a run are already represented by the run itself,
      // unless they also failed or dropped/triaged other events.
      const checkKind = classifyCheck(c);
      if (c.woke !== null && checkKind === "quiet") continue;
      if (
        c.woke !== null &&
        checkKind === "filtered" &&
        sum(c.dropped) === 0 &&
        sum(c.triaged) === 0 &&
        !c.stderr
      ) {
        continue;
      }
      if (opts.watchMode === "filtered" && checkKind === "quiet") continue;
      checkItems.push({
        kind: "check",
        id: `${key}:check:${c.at}:${c.planned}`,
        routineKey: key,
        at: c.at,
        checkKind,
        check: c,
        matchedEvents:
          checkKind === "filtered" ? eventsNearCheck(c, allEvents) : [],
      });
    }
    items.push(...coalesceQuietChecks(key, checkItems, opts.clusterMs));

    // Pushed/inbox events that arrived without a matching check nearby (e.g. listener in silent mode).
    const checkTimes = view.checks.map((c) => c.at);
    const silentBand = bands.find((b) => b.kind === "silent");
    for (const e of allEvents) {
      if (e.source !== "inbox") continue;
      if (e.at < rangeStart || e.at > rangeEnd) continue;
      if (e.fate.kind === "woke") continue;
      if (checkTimes.some((t) => Math.abs(t - e.at) <= 65_000)) continue;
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

    // Waiting / batched events currently held in the gate.
    const r = view.record;
    if (r && (r.waiting.length > 0 || r.pending.length > 0)) {
      const first = r.waiting[0] ?? r.pending[0];
      if (first && first.at >= rangeStart && first.at <= rangeEnd) {
        const batchMs = view.settings?.gate.batch ?? 0;
        const flushAt =
          r.waiting.length > 0 && batchMs > 0 ? first.at + batchMs : null;
        const reason =
          batchNote(view, now) ??
          (r.pending.length > 0
            ? `${r.pending.length} waiting for triage`
            : `${r.waiting.length} waiting for next tick`);
        items.push({
          kind: "batch",
          id: `${key}:batch:${first.at}`,
          routineKey: key,
          at: first.at,
          flushAt: flushAt && flushAt <= rangeEnd ? flushAt : null,
          waiting: r.waiting,
          pending: r.pending,
          reason,
        });
      }
    }
  }

  // 3. Future scheduled activations.
  if (opts.showFuture) {
    items.push(...projectFuture(view, key, now, rangeStart, rangeEnd));
  }

  items.sort((a, b) => a.at - b.at);

  return {
    key,
    view,
    scheduleSummary: laneScheduleSummary(view),
    bands,
    items,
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
      lane.view.state === "asks" ||
      lane.view.state === "broken",
  );
}

/** Computes fleet-wide concurrency & upcoming schedule collision buckets. */
export function buildLoadStrip(
  lanes: TimelineLane[],
  rangeStart: number,
  rangeEnd: number,
  bucketMs: number,
): LoadBucket[] {
  const span = Math.max(MINUTE, rangeEnd - rangeStart);
  const count = Math.max(1, Math.min(240, Math.ceil(span / bucketMs)));
  const step = span / count;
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
      } else if (
        item.kind === "future" &&
        !item.held &&
        (item.futureKind === "cron" || item.futureKind === "deadline")
      ) {
        const idx = Math.floor((item.at - rangeStart) / step);
        if (idx >= 0 && idx < count) futureHit.add(idx);
      }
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

/** Other routines scheduled within `windowMs` (default 5 min) of `at`. */
export function collidingRoutines(
  lanes: TimelineLane[],
  routineKeySelf: string,
  at: number,
  windowMs = 5 * MINUTE,
): string[] {
  const names: string[] = [];
  for (const lane of lanes) {
    if (lane.key === routineKeySelf) continue;
    const hit = lane.items.some(
      (item) =>
        item.kind === "future" &&
        (item.futureKind === "cron" || item.futureKind === "deadline") &&
        Math.abs(item.at - at) <= windowMs,
    );
    if (hit) names.push(lane.view.name);
  }
  return names;
}

/** Computes major & minor ruler ticks across [rangeStart, rangeEnd]. */
export function computeTicks(
  rangeStart: number,
  rangeEnd: number,
  zoom: ZoomLevel,
): RulerTick[] {
  const span = Math.max(MINUTE, rangeEnd - rangeStart);
  const ticks: RulerTick[] = [];
  const stepMs =
    zoom === "6h" ? 30 * MINUTE : zoom === "24h" ? 2 * HOUR : 12 * HOUR;
  const majorMs = zoom === "6h" ? HOUR : zoom === "24h" ? 4 * HOUR : DAY;

  // Align to local wall clock so labels land cleanly on :00 / 00:00.
  const first = new Date(rangeStart);
  first.setSeconds(0, 0);
  if (zoom === "6h") {
    const rem = first.getMinutes() % 30;
    if (rem) first.setMinutes(first.getMinutes() + (30 - rem));
  } else if (zoom === "24h") {
    first.setMinutes(0);
    if (first.getTime() < rangeStart) first.setHours(first.getHours() + 1);
    if (first.getHours() % 2 !== 0) first.setHours(first.getHours() + 1);
  } else {
    first.setMinutes(0);
    const h = first.getHours();
    if (h === 0 && first.getTime() < rangeStart) first.setHours(12);
    else if (h > 0 && h <= 12) first.setHours(12);
    else if (h > 12) {
      first.setDate(first.getDate() + 1);
      first.setHours(0);
    }
  }

  let cur = first.getTime();
  while (cur <= rangeEnd) {
    const d = new Date(cur);
    const h = d.getHours();
    const m = d.getMinutes();
    const dayStart = h === 0 && m === 0;
    const major =
      zoom === "6h"
        ? m === 0
        : zoom === "24h"
          ? h % (majorMs / HOUR) === 0 && m === 0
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
      label: zoom === "7d" && dayStart ? dayLabel : hhmm,
      dayLabel,
    });
    // Advance via Date arithmetic for 7d so DST transitions keep midnight aligned.
    if (zoom === "7d") {
      const next = new Date(cur);
      next.setHours(next.getHours() + 12);
      cur = next.getTime();
    } else {
      cur += stepMs;
    }
  }
  return ticks;
}

/** One-line description of any timeline item for tooltips and screen readers. */
export function itemSummary(
  item: TimelineItem,
  routineName: string,
  now: number,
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
        const parts = [`${c.events - c.seen} new`];
        if (dropped) parts.push(`${dropped} dropped by rules`);
        if (triaged) parts.push(`${triaged} triaged out`);
        if (c.triageFailed) parts.push(`${c.triageFailed} triage failed`);
        return `${routineName} watch (${clock(c.at, now)}): ${parts.join(", ")} · no run`;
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
      return `${routineName} ${kind} ${clock(item.at, now)} (${rel})${held}`;
    }
  }
}
