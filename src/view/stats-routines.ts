// Routines on the stats page (BRIEF.org, "Stats"): what each machine's
// routines did and cost. `ama routine stats` prints each routine as rows
// with a time and a few numbers, GET /api/routines/stats carries them, and the page
// counts them for any span, as it counts turns. The numbers come only from
// the routines' own records (src/runner/routines/), never from their
// agents' turns, so that no dollar counts twice in one number. Of the
// page's filter, the range and the machine apply, and the model only to
// the calls' cost; the other dimensions do not.

import {
  type CallKind,
  dayOf,
  type RoutineState,
  type Verdict,
} from "./routines.ts";
import {
  type Bucket,
  buckets,
  type Dimension,
  fmt,
  OTHER,
  perBucket,
  quantile,
  type Series,
  type Span,
  type StatsFilter,
  sum,
  type Unit,
} from "./stats.ts";

/** A line of usage.jsonl: its time, kind of call, model, and dollars, null without a price. */
export type CallRow = [
  at: number,
  kind: CallKind,
  model: string,
  dollars: number | null,
];

/**
 * A run: its number, start, end (null while open), verdict (null while
 * open), dollars (null until priced), the questions it asked Robert, how
 * long his answers took in ms (null where the run kept no such time), and
 * since when it waits for him now, or null.
 */
export type RunRow = [
  n: number,
  startedAt: number,
  endedAt: number | null,
  verdict: Verdict | null,
  dollars: number | null,
  asked: number,
  waited: number | null,
  asking: number | null,
];

/**
 * A new event, once its fate was decided, and whether it passed the gate.
 * events.jsonl holds each one, whatever found it: a check, the listener,
 * the inbox, or Robert's run now.
 */
export type EventRow = [at: number, passed: 0 | 1];

/**
 * What the log book says that the stats count: a result that Robert
 * marked wrong, a change that he undid, and a message, by what became of
 * it (sent, kept for the digest, or not sent).
 */
export type Mark = "wrong" | "undo" | "sent" | "digest" | "not-sent";
export type MarkRow = [at: number, mark: Mark];

/** One routine as `ama routine stats` prints it. */
export interface RoutineStatsJson {
  name: string;
  /** The machine's label, as the dashboard knows it; the machine itself prints its session. */
  machine: string;
  /** Its state, or "removed" for a routine that Robert removed, whose record lies aside. */
  state: RoutineState | "removed";
  /** When Robert removed it, for a removed routine: a later routine may take its name. */
  removed?: number;
  calls: CallRow[];
  runs: RunRow[];
  /** When a check failed. */
  failedChecks: number[];
  events: EventRow[];
  marks: MarkRow[];
}

/**
 * A routine's key in the rows: <machine>/<name> (routineKey), and for a
 * removed routine with the time of its removal, to the second, so that a
 * later routine of its name, also one removed the same day, counts apart.
 */
export function statsKey(
  r: Pick<RoutineStatsJson, "machine" | "name" | "removed">,
): string {
  if (r.removed === undefined) return `${r.machine}/${r.name}`;
  const time = new Date(r.removed).toTimeString().slice(0, 8);
  return `${r.machine}/${r.name} (removed ${dayOf(r.removed)} ${time})`;
}

/** What GET /api/routines/stats answers: the routines of every machine, and the machines that failed. */
export interface RoutinesStatsJson {
  routines: RoutineStatsJson[];
  errors: { machine: string; error: string }[];
}

// ---- the rows as the page counts them ----

/** How a run ended, or "open" while it runs. A run that waits for Robert is needs-you. */
export type RunEnd = Verdict | "open";
export const RUN_ENDS: readonly RunEnd[] = [
  "done",
  "quiet",
  "needs-you",
  "failed",
  "unknown",
  "open",
];

interface Of {
  /** The routine's key, <machine>/<name> (routineKey). */
  routine: string;
  machine: string;
}
export interface StatCall extends Of {
  at: number;
  kind: CallKind;
  model: string;
  dollars: number | null;
}
export interface StatRun extends Of {
  /** When it started. */
  at: number;
  n: number;
  endedAt: number | null;
  end: RunEnd;
  dollars: number | null;
  asked: number;
  waited: number | null;
  asking: number | null;
}
export interface StatCheck extends Of {
  at: number;
}
export interface StatEvent extends Of {
  at: number;
  passed: boolean;
}
export interface StatMark extends Of {
  at: number;
  mark: Mark;
}

/** The routines' rows, each list oldest first. */
export interface RoutineRows {
  calls: StatCall[];
  runs: StatRun[];
  failedChecks: StatCheck[];
  events: StatEvent[];
  marks: StatMark[];
}

const byTime = (a: { at: number }, b: { at: number }) => a.at - b.at;

/** The rows of the routines, oldest first. */
export function readRoutineRows(
  routines: readonly RoutineStatsJson[],
): RoutineRows {
  const rows: RoutineRows = {
    calls: [],
    runs: [],
    failedChecks: [],
    events: [],
    marks: [],
  };
  for (const r of routines) {
    const of = { routine: statsKey(r), machine: r.machine };
    for (const [at, kind, model, dollars] of r.calls)
      rows.calls.push({ ...of, at, kind, model, dollars });
    for (const [
      n,
      at,
      endedAt,
      verdict,
      dollars,
      asked,
      waited,
      asking,
    ] of r.runs)
      rows.runs.push({
        ...of,
        at,
        n,
        endedAt,
        // A run that asks has its verdict before its end.
        end:
          endedAt === null && verdict !== "needs-you"
            ? "open"
            : (verdict ?? "open"),
        dollars,
        asked,
        waited,
        asking,
      });
    for (const at of r.failedChecks) rows.failedChecks.push({ ...of, at });
    for (const [at, passed] of r.events)
      rows.events.push({ ...of, at, passed: passed === 1 });
    for (const [at, mark] of r.marks) rows.marks.push({ ...of, at, mark });
  }
  rows.calls.sort(byTime);
  rows.runs.sort(byTime);
  rows.failedChecks.sort(byTime);
  rows.events.sort(byTime);
  rows.marks.sort(byTime);
  return rows;
}

/**
 * The rows that pass the filter's machine, and its model for the calls, in
 * the span, or of all time without one. `except` leaves out a dimension's
 * filter, so that its split can widen it again.
 */
export function selectRoutineRows(
  rows: RoutineRows,
  filter: StatsFilter,
  span: Span | null,
  except?: Dimension,
): RoutineRows {
  const machines = except === "machine" ? undefined : filter.only.machine;
  const models = except === "model" ? undefined : filter.only.model;
  const keep = (r: { at: number; machine: string }) =>
    (!span || (r.at >= span[0] && r.at < span[1])) &&
    (!machines?.length || machines.includes(r.machine));
  return {
    calls: rows.calls.filter(
      (c) => keep(c) && (!models?.length || models.includes(c.model)),
    ),
    runs: rows.runs.filter(keep),
    failedChecks: rows.failedChecks.filter(keep),
    events: rows.events.filter(keep),
    marks: rows.marks.filter(keep),
  };
}

// ---- the stats of the section "Routines" ----

const failed = (r: StatRun) => r.end === "failed" || r.end === "unknown";
/**
 * How long an ended run worked, in seconds: without its waits for Robert
 * where it kept them. lessismore: a run that Robert corrected counts the
 * time between its first end and his correction too. Revisit when
 * corrections come often enough to move the median.
 */
const worked = (r: StatRun) =>
  r.endedAt === null ? null : (r.endedAt - r.at - (r.waited ?? 0)) / 1000;
const dollarsOf = (calls: readonly StatCall[]) =>
  sum(calls, (c) => c.dollars ?? 0);

/** A split of a stat's rows, by a key of each row. A filter's dimension is a click away. */
export interface Split {
  label: string;
  dimension?: Dimension;
}
const SPLITS = {
  routine: { label: "routine" },
  kind: { label: "kind of call" },
  model: { label: "model", dimension: "model" },
  machine: { label: "machine", dimension: "machine" },
  verdict: { label: "verdict" },
} satisfies Record<string, Split>;
export type SplitId = keyof typeof SPLITS;
export const splitOf = (id: SplitId): Split => SPLITS[id];

/**
 * A stat of the routines: its value over the selected rows, its values
 * over time stacked or drawn by `stack`, and its splits.
 */
export interface RoutineMeasure {
  label: string;
  format: (n: number | null) => string;
  /** Its values add up over buckets and groups, so it draws as stacked columns; else as lines. */
  adds: boolean;
  less?: boolean;
  /** The split that its chart stacks by. */
  stack: SplitId;
  splits: SplitId[];
  value(rows: RoutineRows): number | null;
  /** Its value in each of the span's buckets. */
  over(rows: RoutineRows, span: Span, unit: Unit): (number | null)[];
  /** Its values over the span's buckets, of each of the `top` largest groups of a split and "other". */
  series(
    rows: RoutineRows,
    span: Span,
    unit: Unit,
    by: SplitId,
    top?: number,
  ): Series;
  /** Its value for each value of a split, the largest first. */
  split(
    rows: RoutineRows,
    by: SplitId,
  ): { key: string; value: number | null }[];
}

/** A measure of one kind of row, with the keys of its splits. */
function measure<T extends { at: number }>(def: {
  label: string;
  format: (n: number | null) => string;
  adds: boolean;
  less?: boolean;
  rows: (r: RoutineRows) => T[];
  of: (rows: readonly T[]) => number | null;
  keys: Partial<Record<SplitId, (row: T) => string>>;
  stack: SplitId;
}): RoutineMeasure {
  const { rows, of, keys, adds } = def;
  /** The value in each bucket: 0 or none in an empty one. */
  const perBuckets = (list: readonly T[], all: readonly Bucket[]) =>
    perBucket(list, all).map((x) => (x.length ? of(x) : adds ? 0 : null));
  const groups = (all: readonly T[], by: SplitId) => {
    const key = keys[by] ?? (() => "");
    const map = new Map<string, T[]>();
    for (const row of all) {
      const k = key(row);
      const list = map.get(k);
      if (list) list.push(row);
      else map.set(k, [row]);
    }
    const ranked = [...map].map(([key, rows]) => ({
      key,
      rows,
      value: of(rows),
    }));
    // The verdicts keep their fixed order; the others go largest first.
    return ranked.sort((a, b) =>
      by === "verdict"
        ? RUN_ENDS.indexOf(a.key as RunEnd) - RUN_ENDS.indexOf(b.key as RunEnd)
        : (b.value ?? 0) - (a.value ?? 0) || b.rows.length - a.rows.length,
    );
  };
  return {
    label: def.label,
    format: def.format,
    adds,
    ...(def.less !== undefined && { less: def.less }),
    stack: def.stack,
    splits: Object.keys(keys) as SplitId[],
    value: (r) => of(rows(r)),
    over: (r, span, unit) => perBuckets(rows(r), buckets(span, unit)),
    series(r, span, unit, by, top = 6) {
      const all = buckets(span, unit);
      const values = (list: readonly T[]) => perBuckets(list, all);
      const ranked = groups(rows(r), by);
      const rest = ranked
        .slice(top)
        .flatMap((g) => g.rows)
        .sort(byTime);
      return {
        buckets: all,
        groups: [
          ...ranked
            .slice(0, top)
            .map((g) => ({ key: g.key, values: values(g.rows) })),
          ...(rest.length ? [{ key: OTHER, values: values(rest) }] : []),
        ],
      };
    },
    split: (r, by) =>
      groups(rows(r), by).map(({ key, value }) => ({ key, value })),
  };
}

const runKeys = {
  routine: (r: StatRun) => r.routine,
  verdict: (r: StatRun) => r.end,
  machine: (r: StatRun) => r.machine,
};

export const ROUTINE_MEASURES = {
  routineCost: measure({
    label: "Routine cost",
    format: fmt.usd,
    adds: true,
    less: true,
    rows: (r) => r.calls,
    of: dollarsOf,
    keys: {
      routine: (c) => c.routine,
      kind: (c) => c.kind,
      model: (c) => c.model,
      machine: (c) => c.machine,
    },
    stack: "routine",
  }),
  routineRuns: measure({
    label: "Runs",
    format: fmt.num,
    adds: true,
    rows: (r) => r.runs,
    of: (runs) => runs.length,
    keys: runKeys,
    stack: "verdict",
  }),
  routineFailed: measure({
    label: "Failed runs",
    format: fmt.num,
    adds: true,
    less: true,
    rows: (r) => r.runs.filter(failed),
    of: (runs) => runs.length,
    keys: runKeys,
    stack: "verdict",
  }),
  routineChecks: measure({
    label: "Failed checks",
    format: fmt.num,
    adds: true,
    less: true,
    rows: (r) => r.failedChecks,
    of: (checks) => checks.length,
    keys: { routine: (c) => c.routine, machine: (c) => c.machine },
    stack: "routine",
  }),
  routinePerRun: measure({
    label: "Cost per run, median",
    format: fmt.usd,
    adds: false,
    less: true,
    rows: (r) => r.runs,
    of: (runs) =>
      quantile(
        runs.flatMap((r) => r.dollars ?? []),
        0.5,
      ),
    keys: { routine: runKeys.routine, machine: runKeys.machine },
    stack: "routine",
  }),
  routineTime: measure({
    label: "Time per run, median",
    format: fmt.span,
    adds: false,
    less: true,
    rows: (r) => r.runs,
    of: (runs) =>
      quantile(
        runs.flatMap((r) => worked(r) ?? []),
        0.5,
      ),
    keys: { routine: runKeys.routine, machine: runKeys.machine },
    stack: "routine",
  }),
} satisfies Record<string, RoutineMeasure>;
export type RoutineMeasureId = keyof typeof ROUTINE_MEASURES;

/** The share of the runs that failed or ended unknown, of all runs, or null without runs. */
export const failedShare = (rows: RoutineRows) =>
  rows.runs.length ? rows.runs.filter(failed).length / rows.runs.length : null;

const plural = (n: number, one: string, many = `${one}s`) =>
  `${fmt.num(n)} ${n === 1 ? one : many}`;

/** The facts of the section: each a value and a note. */
export const ROUTINE_FACTS = {
  routineQuiet: {
    label: "Quiet runs",
    of: (rows: RoutineRows, _now: number): [string, string] => {
      const ended = rows.runs.filter(
        (r) => r.end !== "open" && r.end !== "needs-you",
      );
      const quiet = ended.filter((r) => r.end === "quiet").length;
      return ended.length
        ? [
            fmt.pct(quiet / ended.length),
            `${quiet} of ${plural(ended.length, "ended run")}: a wake for nothing, which a stricter gate saves`,
          ]
        : ["–", "no run ended"];
    },
  },
  routineFunnel: {
    label: "Events to runs",
    of: (rows: RoutineRows, _now: number): [string, string] => {
      const found = rows.events.length;
      const passed = rows.events.filter((e) => e.passed).length;
      return [
        fmt.num(found),
        `events found → ${fmt.num(passed)} passed the gate → ${fmt.num(rows.runs.length)} runs`,
      ];
    },
  },
  routineWaited: {
    label: "Runs that waited for you",
    // The runs that wait now come from `all`, so that a run that started
    // before the range still shows.
    of: (
      rows: RoutineRows,
      now: number,
      all: RoutineRows,
    ): [string, string] => {
      const asked = rows.runs.filter((r) => r.asked > 0);
      const waits = asked.flatMap((r) => r.waited ?? []);
      const waiting = all.runs.flatMap((r) =>
        r.asking === null ? [] : [r.asking],
      );
      const parts = [
        asked.length
          ? plural(
              sum(asked, (r) => r.asked),
              "question",
            )
          : "",
        waits.length
          ? `a run waited ${fmt.span((quantile(waits, 0.5) ?? 0) / 1000)} for your answers in the median of ${plural(waits.length, "run")}`
          : "",
        waiting.length
          ? `${fmt.num(waiting.length)} ${waiting.length === 1 ? "waits" : "wait"} now, the oldest for ${fmt.span((now - Math.min(...waiting)) / 1000)}`
          : "",
      ].filter(Boolean);
      return [fmt.num(asked.length), parts.join(" · ") || "none"];
    },
  },
  routineCorrections: {
    label: "Corrections",
    of: (rows: RoutineRows, _now: number): [string, string] => {
      const wrong = rows.marks.filter((m) => m.mark === "wrong").length;
      const undone = rows.marks.filter((m) => m.mark === "undo").length;
      return [
        fmt.num(wrong + undone),
        `${plural(wrong, "result")} marked wrong · ${plural(undone, "change")} undone`,
      ];
    },
  },
  routineMessages: {
    label: "Messages",
    of: (rows: RoutineRows, _now: number): [string, string] => {
      const n = (mark: Mark) =>
        rows.marks.filter((m) => m.mark === mark).length;
      return [
        fmt.num(n("sent")),
        `sent · ${fmt.num(n("digest"))} kept for the digest · ${fmt.num(n("not-sent"))} not sent`,
      ];
    },
  },
};
export type RoutineFactId = keyof typeof ROUTINE_FACTS;

// ---- the table "Routines in this span" ----

/** A routine's row of the table. */
export interface RoutineLine {
  key: string;
  machine: string;
  name: string;
  state: RoutineStatsJson["state"];
  /** Its runs in the span by how they ended, in the order of RUN_ENDS. */
  ends: { end: RunEnd; n: number }[];
  runs: number;
  failedChecks: number;
  found: number;
  cost: number;
  total: number;
  perRun: number | null;
  /** When its newest run started, or null. */
  lastRun: number | null;
}

/**
 * Each routine that passes the machine filter, with its numbers of the
 * span (`span`, the selected rows) and of all time (`all`, the rows without
 * the span), the costliest in the span first.
 */
export function routineLines(
  routines: readonly RoutineStatsJson[],
  span: RoutineRows,
  all: RoutineRows,
  filter: StatsFilter,
): RoutineLine[] {
  const machines = filter.only.machine;
  const of = <T extends Of>(list: readonly T[], key: string) =>
    list.filter((x) => x.routine === key);
  return routines
    .filter((r) => !machines?.length || machines.includes(r.machine))
    .map((r) => {
      const key = statsKey(r);
      const runs = of(span.runs, key);
      const failedChecks = of(span.failedChecks, key);
      return {
        key,
        machine: r.machine,
        name: r.name,
        state: r.state,
        ends: RUN_ENDS.map((end) => ({
          end,
          n: runs.filter((x) => x.end === end).length,
        })).filter((e) => e.n > 0),
        runs: runs.length,
        failedChecks: failedChecks.length,
        found: of(span.events, key).length,
        cost: dollarsOf(of(span.calls, key)),
        total: dollarsOf(of(all.calls, key)),
        perRun: ROUTINE_MEASURES.routinePerRun.value({ ...span, runs }),
        lastRun: of(all.runs, key).at(-1)?.at ?? null,
      };
    })
    .sort((a, b) => b.cost - a.cost || b.total - a.total);
}

/** The models of the routines' calls that have no price, whose dollars are unknown. */
export const unpricedCalls = (rows: RoutineRows): string[] =>
  [
    ...new Set(
      rows.calls.filter((c) => c.dollars === null).map((c) => c.model),
    ),
  ].sort();
