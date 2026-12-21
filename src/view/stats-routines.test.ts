import { expect, test } from "bun:test";
import { DEFAULT_FILTER, type Span } from "./stats.ts";
import {
  failedShare,
  ROUTINE_FACTS,
  ROUTINE_MEASURES,
  type RoutineStatsJson,
  readRoutineRows,
  routineLines,
  selectRoutineRows,
  unpricedCalls,
} from "./stats-routines.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const now = Date.parse("2026-12-07T12:00:00Z");
const DAY = 24 * 60 * MIN;
const span: Span = [now - 7 * DAY, now];

const routines: RoutineStatsJson[] = [
  {
    name: "mail",
    machine: "storm",
    state: "on",
    calls: [
      [now - 10 * DAY, "run", "sonnet", 1],
      [now - 2 * DAY, "triage", "luna", 0.01],
      [now - 2 * DAY, "run", "sonnet", 0.2],
      [now - DAY, "run", "sonnet", 0.4],
      [now - DAY, "approver", "haiku", null],
    ],
    runs: [
      [1, now - 10 * DAY, now - 10 * DAY + MIN, "done", 1, 0, null, null],
      [2, now - 2 * DAY, now - 2 * DAY + 2 * MIN, "quiet", 0.2, 0, null, null],
      // Asked once, and Robert's answer took 10 minutes of its 14.
      [3, now - DAY, now - DAY + 14 * MIN, "done", 0.4, 1, 10 * MIN, null],
      [4, now - HOUR, null, "needs-you", null, 1, null, now - 30 * MIN],
    ],
    failedChecks: [now - DAY],
    // Five events, of which two passed the gate.
    events: [1, 1, 0, 0, 0].map((passed) => [now - 2 * DAY, passed as 0 | 1]),
    marks: [
      [now - DAY, "wrong"],
      [now - DAY, "sent"],
      [now - DAY, "digest"],
      [now - DAY, "not-sent"],
    ],
  },
  {
    name: "guard",
    machine: "agent-1",
    state: "broken",
    calls: [[now - 3 * DAY, "run", "opus", 2]],
    runs: [
      [1, now - 3 * DAY, now - 3 * DAY + 5 * MIN, "failed", 2, 0, null, null],
    ],
    failedChecks: [],
    events: [],
    marks: [[now - 3 * DAY, "undo"]],
  },
];

const rows = readRoutineRows(routines);
const week = selectRoutineRows(rows, DEFAULT_FILTER, span);

test("the stats of a span count only its rows: cost, runs by how they ended, failed checks, medians", () => {
  expect(ROUTINE_MEASURES.routineCost.value(week)).toBeCloseTo(2.61);
  expect(ROUTINE_MEASURES.routineRuns.value(week)).toBe(4);
  expect(ROUTINE_MEASURES.routineFailed.value(week)).toBe(1);
  expect(failedShare(week)).toBe(0.25);
  expect(ROUTINE_MEASURES.routineChecks.value(week)).toBe(1);
  // The median of 0.2, 0.4, and 2; the open run has no dollars yet.
  expect(ROUTINE_MEASURES.routinePerRun.value(week)).toBe(0.4);
  // 2, 4 (14 less the 10 of the wait), and 5 minutes.
  expect(ROUTINE_MEASURES.routineTime.value(week)).toBe(240);
  expect(unpricedCalls(week)).toEqual(["haiku"]);
  // The waiting run is needs-you, not open.
  // The verdicts keep their fixed order.
  expect(ROUTINE_MEASURES.routineRuns.split(week, "verdict")).toEqual([
    { key: "done", value: 1 },
    { key: "quiet", value: 1 },
    { key: "needs-you", value: 1 },
    { key: "failed", value: 1 },
  ]);
});

test("the filter's machine applies to every row, and its model only to the calls", () => {
  const storm = selectRoutineRows(
    rows,
    { ...DEFAULT_FILTER, only: { machine: ["storm"], model: ["sonnet"] } },
    span,
  );
  expect(ROUTINE_MEASURES.routineCost.value(storm)).toBeCloseTo(0.6);
  expect(storm.runs).toHaveLength(3);
  // A split by model widens its own filter again.
  const models = selectRoutineRows(
    rows,
    { ...DEFAULT_FILTER, only: { model: ["sonnet"] } },
    span,
    "model",
  );
  expect(
    ROUTINE_MEASURES.routineCost.split(models, "model").map((g) => g.key),
  ).toEqual(["opus", "sonnet", "luna", "haiku"]);
});

test("the facts: quiet runs, the funnel, the runs that waited for Robert, corrections, and messages", () => {
  expect(ROUTINE_FACTS.routineQuiet.of(week, now)[0]).toBe("33%");
  expect(ROUTINE_FACTS.routineFunnel.of(week, now)).toEqual([
    "5",
    "events found → 2 passed the gate → 4 runs",
  ]);
  const all = selectRoutineRows(rows, DEFAULT_FILTER, null);
  const [asked, note] = ROUTINE_FACTS.routineWaited.of(week, now, all);
  expect(asked).toBe("2");
  expect(note).toBe(
    "2 questions · a run waited 10 min 00 s for your answers in the median of 1 run · 1 waits now, the oldest for 30 min 00 s",
  );
  // The run that waits started before the last 10 minutes, and still shows.
  const recent = selectRoutineRows(rows, DEFAULT_FILTER, [now - 10 * MIN, now]);
  expect(ROUTINE_FACTS.routineWaited.of(recent, now, all)).toEqual([
    "0",
    "1 waits now, the oldest for 30 min 00 s",
  ]);
  expect(ROUTINE_FACTS.routineCorrections.of(week, now)).toEqual([
    "2",
    "1 result marked wrong · 1 change undone",
  ]);
  expect(ROUTINE_FACTS.routineMessages.of(week, now)).toEqual([
    "1",
    "sent · 1 kept for the digest · 1 not sent",
  ]);
});

test("the table: each routine's span and all time, the costliest in the span first", () => {
  const all = selectRoutineRows(rows, DEFAULT_FILTER, null);
  const lines = routineLines(routines, week, all, DEFAULT_FILTER);
  expect(lines.map((l) => l.key)).toEqual(["agent-1/guard", "storm/mail"]);
  expect(lines[1]).toMatchObject({
    runs: 3,
    ends: [
      { end: "done", n: 1 },
      { end: "quiet", n: 1 },
      { end: "needs-you", n: 1 },
    ],
    failedChecks: 1,
    found: 5,
    // The upper one of the two in the middle, as the page's medians take it.
    perRun: 0.4,
    lastRun: now - HOUR,
  });
  expect(lines[1]?.cost).toBeCloseTo(0.61);
  expect(lines[1]?.total).toBeCloseTo(1.61);
  const onlyStorm = { ...DEFAULT_FILTER, only: { machine: ["storm"] } };
  expect(routineLines(routines, week, all, onlyStorm)).toHaveLength(1);
});

test("two removed routines of one name, removed the same day, count apart", () => {
  const removed = (at: number, dollars: number): RoutineStatsJson => ({
    name: "mail",
    machine: "storm",
    state: "removed",
    removed: at,
    calls: [[now - DAY, "run", "sonnet", dollars]],
    runs: [],
    failedChecks: [],
    events: [],
    marks: [],
  });
  const gone = [removed(now - 2 * HOUR, 1), removed(now - HOUR, 2)];
  const all = selectRoutineRows(readRoutineRows(gone), DEFAULT_FILTER, null);
  const lines = routineLines(gone, all, all, DEFAULT_FILTER);
  expect(new Set(lines.map((l) => l.key)).size).toBe(2);
  expect(lines.map((l) => l.total).sort()).toEqual([1, 2]);
});
