// The clock schedule's times (ROUTINES.org, "Cron times"): which cron time runs
// when the tick reaches it, which are skipped, the zone, and the digest's
// time in a routine's zone.

import { expect, test } from "bun:test";
import type { RoutineRecord } from "../../view/routines.ts";
import { afterCheck, afterPause, dueCheck, replanned } from "./gate.ts";
import {
  cronDue,
  cronNext,
  cronTimes,
  digestAt,
  MOST_SKIPPED,
  zoneOf,
} from "./schedule.ts";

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
      why: "the cron time 2026-12-08 07:00 did not run: the machine was off, the timer did not run, or the routine was paused, and it passed more than 5m ago",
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
  expect(due.skipped[0]?.why).toContain("it passed more than 2h ago");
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
    "the cron time 2026-12-09 03:00 and any later ones up to 2026-12-15 07:24 did not run",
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

test("a schedule change plans the next check anew", () => {
  const now = at("2026-12-08T09:00:00Z");
  const weekAhead = { nextCheck: now + 7 * 24 * HOUR, failures: 0 };
  // To every: within the new interval.
  expect(replanned(weekAhead, 5 * MIN, now)).toBe(now + 5 * MIN);
  // An every routine's check stays when it comes sooner, and never moves into the past.
  expect(replanned({ nextCheck: now + MIN, failures: 0 }, 5 * MIN, now)).toBe(
    now + MIN,
  );
  expect(replanned({ nextCheck: now - HOUR, failures: 0 }, 5 * MIN, now)).toBe(
    now,
  );
  // A cron routine looks from now on, or from a time that is due already.
  expect(replanned(weekAhead, null, now)).toBe(now);
  expect(replanned({ nextCheck: now - HOUR, failures: 0 }, null, now)).toBe(
    now - HOUR,
  );
  // A failing routine checks at once.
  expect(replanned({ ...weekAhead, failures: 4 }, 24 * HOUR, now)).toBe(now);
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

/** Runs `fn` with the machine's zone set to `tz`. */
function onMachineIn<T>(tz: string, fn: () => T): T {
  const before = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

test("a routine's digest time in its zone falls on the machine's day, also across clock changes", () => {
  onMachineIn("Europe/Berlin", () => {
    const now = at("2026-12-08T10:00:00Z");
    expect(digestAt("18:00", null, now)).toBe(at("2026-12-08T17:00:00Z"));
    expect(digestAt("08:00", "America/New_York", now)).toBe(
      at("2026-12-08T13:00:00Z"),
    );
    // On 2026-03-29, Berlin's day is 23 hours long, from 23:00Z to 22:00Z,
    // and 18:00 in New York is 22:00Z on the 28th and on the 29th: it
    // falls on Berlin's days before and after, and on none that day.
    expect(
      digestAt("18:00", "America/New_York", at("2026-03-29T04:00:00Z")),
    ).toBeNull();
    // 01:00 UTC falls in Berlin's repeated hour on 2026-10-25, once.
    expect(digestAt("01:00", "UTC", at("2026-10-25T00:00:00Z"))).toBe(
      at("2026-10-25T01:00:00Z"),
    );
  });
});

test("a cron time that a clock change skips runs at the next valid minute, also beside another line", () => {
  onMachineIn("UTC", () => {
    // On 2026-03-29, Berlin's clocks go from 02:00 to 03:00 (01:00Z).
    const half = at("2026-03-29T01:30:00Z"); // 02:30, moved to 03:30 CEST
    const tz = "Europe/Berlin";
    expect(cronNext(["30 2 * * *"], tz, at("2026-03-29T00:59:00Z"))).toBe(half);
    // The tick reaches it on time after the jump.
    expect(
      cronDue(["30 2 * * *"], { late: null, tz }, half, half + 60_000).run,
    ).toBe(half);
    // Also for a line whose hour before the jump ran already.
    expect(cronNext(["30 1,2 * * *"], tz, at("2026-03-29T01:00:00Z"))).toBe(
      half,
    );
    // 03:00 CEST comes first, and 02:30's moved time stays after it.
    expect(
      cronTimes(
        ["30 2 * * *", "0 3 * * *"],
        tz,
        at("2026-03-29T00:59:00Z"),
        Infinity,
        2,
      ),
    ).toEqual([at("2026-03-29T01:00:00Z"), half]);
  });
});

test("a zone's name is the tz database's, and an offset is none", () => {
  expect(zoneOf("america/new_york")).toBe("America/New_York");
  expect(zoneOf("Europe/Berlin")).toBe("Europe/Berlin");
  expect(zoneOf("+02:00")).toBeNull();
  expect(zoneOf("2026-03-01T10:00Z")).toBeNull();
  expect(zoneOf("Mars/Olympus")).toBeNull();
});
