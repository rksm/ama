import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dayOf,
  type RoutineRecord,
  type RoutineRun,
  type RoutineSettings,
  type RoutineUse,
  weekOf,
} from "../../view/routines.ts";
import type { Harness } from "../record.ts";
import { checkLimits, routinePools, runLimit } from "./limits.ts";
import { readRun, routineStateDir, writeRun } from "./store.ts";

const settings: RoutineSettings = {
  every: 5 * 60_000,
  cron: null,
  late: null,
  tz: null,
  once: false,
  by: null,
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
const known = {
  unpriced: [],
  shares: [{ provider: "claude", name: "Claude, 7 days", share: 0.04 }],
};

test("a routine's share counts the pools of its run's model and of its triage (P29)", () => {
  const triage = { ask: "A bike?", wakeOn: ["bike"] };
  const gate = { ...settings.gate, triage };
  const run = (model: string | null) => ({ ...settings.run, model });
  const pools = (s: typeof settings, harness: Harness | null) =>
    routinePools(s, harness, "gpt-6-luna");
  expect(pools(settings, "claude")).toEqual(["claude"]);
  expect(pools({ ...settings, gate }, "claude")).toEqual(["claude", "codex"]);
  // The triage's model of config.yaml, also by an alias.
  expect(routinePools({ ...settings, gate }, "pi", "haiku")).toEqual([
    "claude",
  ]);
  // The model decides, as Claude Code on a GPT model draws on Codex's.
  expect(pools({ ...settings, run: run("gpt-6-sol") }, "claude")).toEqual([
    "codex",
  ]);
  expect(pools({ ...settings, run: run("sonnet") }, "claude")).toEqual([
    "claude",
  ]);
  expect(
    pools({ ...settings, run: run("claude-opus-5-5") }, "antigravity"),
  ).toEqual(["antigravity"]);
  // A profile that the machine does not know, or Pi's, has no pool.
  expect(pools(settings, null)).toEqual([]);
  expect(pools(settings, "pi")).toEqual([]);
});

test("a run starts within every limit", () => {
  expect(runLimit(settings, use, known, 10)).toEqual({ limit: null, over: [] });
});

test("the first limit that a routine reached is the reason it waits", () => {
  const holds = (...args: Parameters<typeof runLimit>) => {
    const { limit, over } = runLimit(...args);
    expect(over).toEqual([]);
    return limit;
  };
  expect(
    holds(
      { ...settings, budget: { ...settings.budget, runsPerDay: null } },
      use,
      known,
      10,
    ),
  ).toBe("ROUTINE.md names no budget.runs-per-day");
  // All four limits of P12.
  expect(
    holds(
      { ...settings, budget: { ...settings.budget, dollarsPerRun: null } },
      use,
      known,
      10,
    ),
  ).toBe("ROUTINE.md names no budget.dollars-per-run");
  expect(holds(settings, { ...use, runs: 3 }, known, 10)).toBe(
    "3 of 3 runs today",
  );
  expect(holds(settings, use, null, 10)).toBe(
    "no quota snapshot yet: no dashboard sent this machine its prices and rates",
  );
  expect(holds(settings, use, { ...known, unpriced: ["gpt-6-luna"] }, 10)).toBe(
    "no price for gpt-6-luna, so the week's dollars are unknown",
  );
  expect(holds(settings, { ...use, dollars: 2.001 }, known, 10)).toBe(
    "$2.00 of $2.00 this week",
  );
  const codex = { provider: "codex", name: "Codex, 7 days", share: 0.1 };
  expect(
    holds(settings, use, { ...known, shares: [...known.shares, codex] }, 10),
  ).toBe(
    "the machine's routines took 10.0% of Codex, 7 days, their share is 10%",
  );
  // A share of 0 lets no run start, also without a pool's rate.
  expect(holds(settings, use, { ...known, shares: [] }, 0)).toBe(
    "the machine's share for routines is 0%",
  );
});

test("soft limits warn of each counted limit that a routine passed, and let it run", () => {
  const codex = { provider: "codex", name: "Codex, 7 days", share: 0.12 };
  const opus = { provider: "claude", name: "Claude, 7 days, Opus", share: 0.2 };
  const passed = { ...use, runs: 4, dollars: 2.5 };
  const shares = { ...known, shares: [...known.shares, codex, opus] };
  expect(runLimit(settings, passed, shares, 10, true)).toEqual({
    limit: null,
    over: [
      { key: "runs 2026-12-06", text: "4 of 3 runs today" },
      { key: "dollars 2026-11-30", text: "$2.50 of $2.00 this week" },
      {
        key: "share Codex, 7 days 2026-11-30",
        text: "the machine's routines took 12.0% of Codex, 7 days, their share is 10%",
      },
      // Each week of a pool tells by itself.
      {
        key: "share Claude, 7 days, Opus 2026-11-30",
        text: "the machine's routines took 20.0% of Claude, 7 days, Opus, their share is 10%",
      },
    ],
  });
  // A soft limit warns once a run passed it: at 3 of 3 the next run starts, with no warning yet.
  expect(runLimit(settings, { ...use, runs: 3 }, known, 10, true)).toEqual({
    limit: null,
    over: [],
  });
});

test("with soft limits, what is missing or cannot be checked still holds the routine", () => {
  const passed = { ...use, runs: 4 };
  const soft = (...args: Parameters<typeof runLimit>) =>
    runLimit(args[0], args[1], args[2], args[3], true);
  expect(
    soft(
      { ...settings, budget: { ...settings.budget, dollarsPerWeek: null } },
      passed,
      known,
      10,
    ),
  ).toEqual({ limit: "ROUTINE.md names no budget.dollars-per-week", over: [] });
  expect(soft(settings, passed, null, 10).limit).toStartWith(
    "no quota snapshot yet",
  );
  expect(
    soft(settings, passed, { ...known, unpriced: ["gpt-6-luna"] }, 10),
  ).toEqual({
    limit: "no price for gpt-6-luna, so the week's dollars are unknown",
    over: [],
  });
  expect(soft(settings, passed, known, 0)).toEqual({
    limit: "the machine's share for routines is 0%",
    over: [],
  });
});

let dir = "";
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-limits-"));
});

test("checkLimits counts a run only once it is no longer open, and a bad config is the reason", async () => {
  const session = `ama-test-${process.pid}-1`;
  const env = {
    AMA_STATE_DIR: join(dir, "state"),
    AMA_RUNTIME_DIR: join(dir, "run"),
    AMA_CONFIG: join(dir, "config.yaml"),
  };
  await mkdir(env.AMA_RUNTIME_DIR, { recursive: true });
  await writeFile(
    join(env.AMA_RUNTIME_DIR, "quota.json"),
    JSON.stringify({
      quota: { fetchedAt: 1, accounts: [], pools: [], history: [] },
      error: null,
    }),
  );
  const state = routineStateDir(session, "bike-watch", env);
  const ctx = {
    name: "bike-watch",
    session,
    folder: dir,
    state,
    env,
    problems: [],
  };
  const now = Date.now();
  // A verdict is in, but the agent's turn has not ended: the run is open.
  await writeRun(state, {
    n: 1,
    agent: "bike-watch-r1",
    endedAt: now,
    dollars: null,
  } as RoutineRun);
  const record = {
    runs: 1,
    openRun: 1,
    use: { day: dayOf(now), runs: 1, week: weekOf(now), dollars: 0 },
  } as RoutineRecord;
  expect((await checkLimits(ctx, record, settings, now)).limit).toBeNull();
  expect((await readRun(state, 1))?.dollars).toBeNull();
  await checkLimits(ctx, { ...record, openRun: null }, settings, now);
  expect((await readRun(state, 1))?.dollars).toBe(0);

  await writeFile(env.AMA_CONFIG, "routines:\n  share: 15%\n");
  expect((await checkLimits(ctx, record, settings, now)).limit).toStartWith(
    "config.yaml: routines.share must be a percent",
  );
});
