import { expect, test } from "bun:test";
import { fixtureRoutines } from "./fixtures/routines.ts";
import { failureWait, quietDays, ROUTINE_STATES } from "./routines.ts";

test("the fixtures show every state once or more", () => {
  const states = new Set(fixtureRoutines(Date.now()).map((r) => r.state));
  expect([...states].sort()).toEqual([...ROUTINE_STATES].sort());
});

test("a failed check waits 2, 4, and 8 minutes, then an hour", () => {
  expect([0, 1, 2, 3, 4, 9].map((n) => failureWait(n) / 60_000)).toEqual([
    0, 2, 4, 8, 60, 60,
  ]);
});

test("a day's quiet line counts the new events and the drops", () => {
  const bike = fixtureRoutines(Date.now()).find((r) => r.name === "bike-watch");
  const days = quietDays(bike?.checks ?? []);
  expect(days.length).toBeGreaterThan(0);
  expect(days.reduce((n, d) => n + d.dropped, 0)).toBe(2);
});
