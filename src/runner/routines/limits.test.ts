import { expect, test } from "bun:test";
import type { RoutineSettings, RoutineUse } from "../../view/routines.ts";
import { runLimit } from "./limits.ts";

const settings: RoutineSettings = {
  every: 5 * 60_000,
  gate: { triage: null, batch: 0 },
  run: { profile: "routine", model: null, effort: null, maxMinutes: 10 },
  may: { write: [], run: [], askFirst: [] },
  tell: { at: "now" },
  budget: { runsPerDay: 3, dollarsPerWeek: 2, dollarsPerRun: 0.5 },
  keep: {},
};
const use: RoutineUse = {
  day: "2026-12-06",
  runs: 1,
  week: "2026-11-30",
  dollars: 0.5,
};
const claude = { name: "Claude, 7 days", share: 0.04 };

test("a run starts within every limit", () => {
  expect(runLimit(settings, use, [claude], 10)).toBeNull();
});

test("the first limit that a routine reached is the reason it waits", () => {
  expect(
    runLimit(
      { ...settings, budget: { ...settings.budget, runsPerDay: null } },
      use,
      [claude],
      10,
    ),
  ).toBe("ROUTINE.md names no budget.runs-per-day");
  expect(runLimit(settings, { ...use, runs: 3 }, [claude], 10)).toBe(
    "3 of 3 runs today",
  );
  expect(runLimit(settings, use, null, 10)).toBe(
    "no quota snapshot yet: no dashboard sent this machine its prices and rates",
  );
  expect(runLimit(settings, { ...use, dollars: 2.001 }, [claude], 10)).toBe(
    "$2.00 of $2.00 this week",
  );
  expect(
    runLimit(
      settings,
      use,
      [claude, { name: "Codex, 7 days", share: 0.1 }],
      10,
    ),
  ).toBe(
    "the machine's routines took 10.0% of Codex, 7 days, their share is 10%",
  );
  // A share of 0 lets no run start.
  expect(runLimit(settings, use, [{ ...claude, share: 0 }], 0)).toContain(
    "their share is 0%",
  );
});
