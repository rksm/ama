import { expect, test } from "bun:test";
import {
  dayOf,
  type EventLine,
  type RoutineRecord,
  type RoutineRun,
  type RoutineSettings,
  weekOf,
} from "../../view/routines.ts";
import {
  addNew,
  afterCheck,
  batchOver,
  firstCheck,
  missedChecks,
  nextCheck,
  onceEnd,
  sortEvents,
} from "./gate.ts";

const MIN = 60_000;
const now = Date.parse("2026-12-06T12:00:00Z");

function record(over: Partial<RoutineRecord> = {}): RoutineRecord {
  return {
    name: "bike-watch",
    createdAt: now,
    trial: null,
    paused: null,
    nextCheck: now,
    lastCheck: null,
    failures: 0,
    broken: null,
    waiting: [],
    pending: [],
    unseen: [],
    openRun: null,
    runs: 0,
    keeper: null,
    use: { day: dayOf(now), runs: 0, week: weekOf(now), dollars: 0 },
    readUntil: now,
    keeperTold: null,
    limit: null,
    ...over,
  };
}

const watch = (line: EventLine) => ({
  line,
  source: "watch" as const,
  planned: now,
});

test("a second look at an event, and the script's drops by reason", () => {
  const lines = [
    watch({ id: "a", title: "A" }),
    watch({ id: "b", drop: "over 900 €" }),
    watch({ id: "c", drop: "over 900 €" }),
    watch({ id: "d", drop: "too far" }),
    watch({ id: "a", title: "A again" }),
    watch({ id: "e", urgent: true }),
  ];
  const first = sortEvents(lines, new Set(), now);
  expect(first.fresh.map((e) => [e.id, e.title, e.urgent])).toEqual([
    ["a", "A", false],
    ["e", "e", true],
  ]);
  expect(first.drops).toEqual({ "over 900 €": 2, "too far": 1 });
  expect(first.seen).toBe(1);
  expect(first.newIds).toEqual(["a", "b", "c", "d", "e"]);
  const second = sortEvents(lines, new Set(first.newIds), now);
  expect(second.fresh).toEqual([]);
  expect(second.seen).toBe(6);
  // A crash between the record and the seen-list adds nothing twice.
  expect(addNew(first.fresh, first.fresh).length).toBe(2);
});

test("a flood of new events all pass to the triage, each once", () => {
  const flood = Array.from({ length: 500 }, (_, i) => watch({ id: `x${i}` }));
  const sorted = sortEvents(flood, new Set(), now);
  expect(sorted.fresh.length).toBe(500);
  expect(new Set(sorted.newIds).size).toBe(500);
});

test("the batch waits from the first passed event", () => {
  const settings = {
    gate: { triage: null, batch: 15 * MIN },
  } as RoutineSettings;
  const [event] = sortEvents([watch({ id: "a" })], new Set(), now).fresh;
  if (!event) throw new Error("no event");
  const r = record({ waiting: [event] });
  expect(batchOver(r, settings, now + 14 * MIN)).toBe(false);
  expect(batchOver(r, settings, now + 15 * MIN)).toBe(true);
  expect(batchOver(record(), settings, now + 60 * MIN)).toBe(false);
});

test("one check after a missed time, with the line of why the others did not run", () => {
  expect(nextCheck(now, 5 * MIN, now + MIN)).toBe(now + 5 * MIN);
  expect(nextCheck(now, 5 * MIN, now + 3 * 60 * MIN)).toBe(
    now + 3 * 60 * MIN + 5 * MIN,
  );
  expect(missedChecks(now, 5 * MIN, now + 4 * MIN)).toBeNull();
  expect(missedChecks(now, 5 * MIN, now + 61 * MIN)).toStartWith(
    "12 checks did not run",
  );
});

const EVERY_5M = { every: 5 * MIN, cron: null, tz: null };

test("a failed check waits 2, 4, and 8 minutes, breaks at the third, then checks hourly", () => {
  let r = record({ nextCheck: now });
  const waits: number[] = [];
  const told: string[] = [];
  let t = now;
  for (let i = 0; i < 5; i++) {
    const after = afterCheck(r, EVERY_5M, t, "exit 1: no login", t);
    r = after.record;
    waits.push(((r.nextCheck ?? 0) - t) / MIN);
    told.push(...after.tell.map((m) => m.why));
    t = r.nextCheck ?? 0;
  }
  expect(waits).toEqual([2, 4, 8, 60, 60]);
  expect(told).toEqual(["broken"]);
  expect(r.broken?.reason).toBe("exit 1: no login");
  expect(r.failures).toBe(5);
  const works = afterCheck(r, EVERY_5M, t, null, t);
  expect(works.record.broken).toBeNull();
  expect(works.record.failures).toBe(0);
  expect(works.record.nextCheck).toBe(t + 5 * MIN);
  expect(works.tell.map((m) => m.why)).toEqual(["works"]);
  expect(works.log).toEqual([
    { at: t, routine: "bike-watch", kind: "works", failures: 5 },
  ]);
});

test("a once routine ends after a run that is not quiet, after its deadline's run, and not after a pause", () => {
  const run = (verdict: string, endsOnce?: true, deadline = false) =>
    ({
      n: 4,
      verdict,
      endsOnce,
      events: deadline ? [{ id: "d", source: "deadline" }] : [],
    }) as unknown as RoutineRun;
  expect(onceEnd(run("quiet", true))).toBeNull();
  expect(onceEnd(run("done", true))).toBe("run 4 ended done");
  expect(onceEnd(run("quiet", true, true))).toBe(
    "its deadline's run 4 ended quiet",
  );
  // A run of a routine without once, or one that Robert's pause stopped.
  expect(onceEnd(run("failed"))).toBeNull();
});

test("a routine's first check: now for every, its next cron time, or none", () => {
  const every = { every: 5 * MIN, cron: null, tz: null };
  expect(firstCheck(every, now)).toBe(now);
  expect(firstCheck({ ...every, every: null }, now)).toBeNull();
  expect(
    firstCheck({ every: null, cron: ["0 12 * * *"], tz: "UTC" }, now),
  ).toBe(now);
});
