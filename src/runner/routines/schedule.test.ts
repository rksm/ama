// The clock schedule's times (SCHEDULES.org, step 1): which cron time runs
// when the tick reaches it, which are skipped, the zone, and the digest's
// time in a routine's zone.

import { expect, test } from "bun:test";
import type { RoutineRecord } from "../../view/routines.ts";
import { afterCheck, afterPause, dueCheck } from "./gate.ts";
import { cronDue, cronNext, MOST_SKIPPED, machineClock } from "./schedule.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (iso: string) => Date.parse(iso);
const SEVEN = ["0 7 * * *"];

test("the next cron time is the earliest of the lines, in the routine's zone", () => {
  const from = at("2026-12-08T10:00:00Z");
  expect(cronNext(SEVEN, "UTC", from)).toBe(at("2026-12-09T07:00:00Z"));
  expect(cronNext(SEVEN, "America/New_York", from)).toBe(
    at("2026-12-08T12:00:00Z"),
  );
  expect(cronNext(["0 7 * * *", "30 10 * * *"], "UTC", from)).toBe(
    at("2026-12-08T10:30:00Z"),
  );
  // The swap leaves the process's zone as it was.
  const before = process.env.TZ;
  cronNext(SEVEN, "Asia/Tokyo", from);
  expect(process.env.TZ).toBe(before);
});

test("a cron time runs on time within 5 minutes, and later only within late", () => {
  const seven = at("2026-12-08T07:00:00Z");
  const clock = { late: null, tz: "UTC" };
  expect(cronDue(SEVEN, clock, seven, seven + 4 * MIN)).toEqual({
    run: seven,
    skipped: [],
  });
  const missed = cronDue(SEVEN, clock, seven, seven + 6 * MIN);
  expect(missed.run).toBeNull();
  expect(missed.skipped).toEqual([
    {
      planned: seven,
      why: "the cron time 2026-12-08 07:00 did not run: the machine was off, the timer did not run, or the routine was paused, and it passed more than 5 minutes ago",
    },
  ]);
  const late = { late: 2 * HOUR, tz: "UTC" };
  expect(cronDue(SEVEN, late, seven, seven + 90 * MIN).run).toBe(seven);
  expect(cronDue(SEVEN, late, seven, seven + 3 * HOUR).run).toBeNull();
});

test("of several missed cron times, the newest within the grace runs, and the others are skipped", () => {
  const start = at("2026-12-08T07:00:00Z");
  const hourly = ["0 * * * *"];
  const due = cronDue(
    hourly,
    { late: 2 * HOUR, tz: "UTC" },
    start,
    start + 5 * HOUR + 10 * MIN,
  );
  expect(due.run).toBe(at("2026-12-08T12:00:00Z"));
  expect(due.skipped.map((s) => new Date(s.planned).getUTCHours())).toEqual([
    7, 8, 9, 10, 11,
  ]);
  expect(due.skipped[0]?.why).toContain("it passed more than late: 2h ago");
  expect(due.skipped.at(-1)?.why).toBe(
    "the cron time 2026-12-08 11:00 did not run: the check for 2026-12-08 12:00, a newer one, ran for it",
  );
  // A week off: the oldest MOST_SKIPPED times one by one, the rest as one line.
  const week = cronDue(
    hourly,
    { late: null, tz: "UTC" },
    start,
    start + 7 * 24 * HOUR + 30 * MIN,
  );
  expect(week.run).toBeNull();
  expect(week.skipped.length).toBe(MOST_SKIPPED + 1);
  expect(week.skipped.at(-1)?.why).toStartWith(
    "the cron times from 2026-12-09 03:00 up to 2026-12-15 07:24 did not run",
  );
});

test("a check's retry runs when it is due; every keeps one check after a time off", () => {
  const settings = { every: null, cron: SEVEN, late: null, tz: "UTC" };
  const retry = at("2026-12-08T07:02:00Z");
  expect(dueCheck(settings, retry, 1, retry + 30 * MIN)).toEqual({
    run: retry,
    skipped: [],
  });
  const every = { every: 5 * MIN, cron: null, late: null, tz: null };
  const due = dueCheck(every, retry, 0, retry + 61 * MIN);
  expect(due.run).toBe(retry);
  expect(due.skipped[0]?.why).toStartWith("12 checks did not run");
});

test("a broken cron routine checks at the later of an hour and its next cron time", () => {
  const schedule = { every: null, cron: ["0 7 * * *"], tz: "UTC" };
  const now = at("2026-12-08T07:30:00Z");
  const r = {
    name: "bike-watch",
    failures: 3,
    broken: { since: now, reason: "x" },
  } as RoutineRecord;
  expect(afterCheck(r, schedule, now, "exit 1", now).record.nextCheck).toBe(
    at("2026-12-09T07:00:00Z"),
  );
  const hourly = { ...schedule, cron: ["*/10 * * * *"] };
  expect(afterCheck(r, hourly, now, "exit 1", now).record.nextCheck).toBe(
    now + HOUR,
  );
  // The first failures wait 2 minutes, as with every (P11).
  const first = { ...r, failures: 0, broken: null };
  expect(afterCheck(first, schedule, now, "exit 1", now).record.nextCheck).toBe(
    now + 2 * MIN,
  );
  expect(afterCheck(r, schedule, now, null, now).record.nextCheck).toBe(
    at("2026-12-09T07:00:00Z"),
  );
});

test("a pause's end checks an every routine at once, and keeps a cron time inside it", () => {
  const now = at("2026-12-08T09:00:00Z");
  const seven = at("2026-12-08T07:00:00Z");
  const every = { every: 5 * MIN, cron: null, tz: null };
  expect(afterPause(seven, every, now)).toBe(now);
  expect(afterPause(seven, { ...every, every: null, cron: SEVEN }, now)).toBe(
    seven,
  );
  expect(afterPause(now + HOUR, every, now)).toBe(now + HOUR);
});

test("a routine's digest time in its zone is the machine's clock time of that moment", () => {
  const now = at("2026-12-08T10:00:00Z");
  expect(machineClock("18:00", null, now)).toBe("18:00");
  const before = process.env.TZ;
  process.env.TZ = "Europe/Berlin";
  try {
    expect(machineClock("08:00", "America/New_York", now)).toBe("14:00");
    expect(machineClock("18:00", "UTC", now)).toBe("19:00");
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});
