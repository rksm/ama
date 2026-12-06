import { expect, test } from "bun:test";
import { fixtureRoutines } from "../view/fixtures/routines.ts";
import type {
  RoutineEvent,
  RoutineRecord,
  RoutineSettings,
  RoutineView,
} from "../view/routines.ts";
import {
  batchNote,
  clock,
  counts,
  localTimes,
  logBook,
} from "./routines-text.ts";

const now = Date.now();
const json = (routines = fixtureRoutines(now)) => ({
  routines,
  errors: [],
  at: now,
});

test("what waits: bike-watch's open question and its script change, and infra-guard's unknown action; what is new: mail-filer's result", () => {
  expect(counts(json())).toEqual({ waits: 3, new: 1 });
  const routines = fixtureRoutines(now);
  for (const c of routines.flatMap((r) => r.changes)) c.state = "applied";
  expect(counts(json(routines)).waits).toBe(2);
  // An unknown action counts also once its entry has left the log.
  for (const r of routines) r.log = r.log.filter((e) => e.kind !== "unknown");
  expect(counts(json(routines)).waits).toBe(2);
  for (const r of routines) r.unknown = [];
  expect(counts(json(routines)).waits).toBe(1);
});

test("the phone's log book shows what waits first, and a quiet run only on trial", () => {
  const routines = fixtureRoutines(now);
  const [first, ...days] = logBook(routines, true);
  expect(first?.day).toBe("waits");
  expect(first?.lines.map((l) => l.view.name)).toEqual([
    "bike-watch",
    "infra-guard",
    "bike-watch",
  ]);
  const quietRuns = days
    .flatMap((d) => d.lines)
    .filter((l) => l.kind === "entry")
    .filter((l) => l.entry.kind === "run" && l.entry.verdict === "quiet");
  expect(quietRuns.length).toBeGreaterThan(0);
  expect(quietRuns.every((l) => l.view.record?.trial)).toBe(true);
  expect(logBook(routines)[0]?.day).not.toBe("waits");
});

test("a pause's end shows in local time, as the log book's other times", () => {
  const until = now + 3_600_000;
  expect(
    localTimes(`Paused until ${new Date(until).toISOString()}.`, now),
  ).toBe(`Paused until ${clock(until, now)}.`);
  expect(localTimes("Paused for good.", now)).toBe("Paused for good.");
});

test("events that wait for the batch say until when", () => {
  const view = structuredClone(
    fixtureRoutines(now).find(
      (r) => r.state === "on" && r.record?.openRun === null,
    ),
  ) as RoutineView;
  const record = view.record as RoutineRecord;
  view.settings = {
    ...(view.settings as RoutineSettings),
    gate: { triage: null, batch: 600_000 },
  };
  record.waiting = [];
  expect(batchNote(view, now)).toBeNull();
  record.waiting = [{ id: "a", at: now - 60_000 } as RoutineEvent];
  expect(batchNote(view, now)).toBe(
    `1 event waits for the batch until ${clock(now + 540_000, now)}`,
  );
  // Once the batch is over, the next tick wakes the run.
  expect(batchNote(view, now + 600_000)).toBeNull();
});
