import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QuotaSnapshot } from "../../view/quota.ts";
import type { RoutineRun } from "../../view/routines.ts";
import { readLines, readRun, routineStateDir } from "./store.ts";
import {
  countRun,
  dollarsOf,
  machineSnapshot,
  poolShares,
  routineCost,
  USAGE,
  type UsageLine,
} from "./usage.ts";

const DAY = 24 * 60 * 60_000;
const now = Date.parse("2026-12-06T12:00:00Z");
const week = (name: string) => ({ name, used: 0.3, resetAt: null, known: 2 });
const snapshot: QuotaSnapshot = {
  quota: {
    fetchedAt: now,
    accounts: [],
    pools: [
      {
        provider: "claude",
        accounts: 2,
        usable: 2,
        windows: [week("5h"), week("7d"), week("7d_oi")],
      },
    ],
    history: [],
  },
  error: null,
  rates: { "claude 5h": 1e-4, "claude 7d": 1e-6, "claude 7d_oi": 1e-5 },
  prices: {
    "anthropic/claude-opus-5.5": {
      input: 5,
      cacheRead: 0.5,
      cacheWrite: 6.25,
      output: 25,
    },
  },
};
const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
const lines: UsageLine[] = [
  {
    ...tokens,
    at: now - 3 * DAY,
    run: 1,
    model: "claude-opus-5-5",
    input: 1000,
    output: 100,
  },
  {
    ...tokens,
    at: now - DAY,
    run: null,
    model: "claude-fable-5-2",
    input: 2000,
  },
  // Older than a week: in no share.
  {
    ...tokens,
    at: now - 8 * DAY,
    run: 0,
    model: "claude-opus-5-5",
    input: 9000,
  },
  // Another pool's.
  { ...tokens, at: now - DAY, run: null, model: "gpt-6-luna", input: 5000 },
];

test("the dollars of the lines at the snapshot's prices, and the models without one", () => {
  const { dollars, unpriced } = dollarsOf(lines.slice(0, 2), snapshot);
  expect(dollars).toBeCloseTo(0.0075);
  expect(unpriced).toEqual(["claude-fable-5-2"]);
  expect(dollarsOf(lines.slice(0, 1), null)).toEqual({
    dollars: 0,
    unpriced: ["claude-opus-5-5"],
  });
});

test("the cost since the first call, by kind, and of the last 7 days", () => {
  const approver: UsageLine = {
    ...tokens,
    at: now - 2 * DAY,
    run: null,
    approver: true,
    model: "claude-opus-5-5",
    output: 1000,
  };
  // A tidy of memory.md counts apart, and toward the week's dollars.
  const tidy: UsageLine = { ...approver, approver: undefined, tidy: true };
  const cost = routineCost([...lines, approver, tidy], snapshot, now);
  expect(cost.since).toBe(now - 8 * DAY);
  // 1000 input and 100 output, and the old run's 9000 input.
  expect(cost.dollars.run).toBeCloseTo(0.0075 + 0.045);
  // Fable and Luna have no price.
  expect(cost.dollars.triage).toBe(0);
  expect(cost.dollars.approver).toBeCloseTo(0.025);
  expect(cost.dollars.tidy).toBeCloseTo(0.025);
  expect(cost.triageCalls).toBe(2);
  expect(cost.unpriced).toEqual(["claude-fable-5-2", "gpt-6-luna"]);
  expect(cost.week).toBeCloseTo(0.0075 + 0.025 + 0.025);
  expect(cost.weekUnpriced).toEqual(["claude-fable-5-2", "gpt-6-luna"]);
  expect(routineCost([], snapshot, now).since).toBeNull();
});

test("the share of each pool's week: the week's weight times the rate, over the accounts", () => {
  const shares = poolShares(lines, snapshot, now);
  expect(shares.map((s) => s.name)).toEqual([
    "Claude, 7 days",
    "Claude, 7 days, fable",
  ]);
  // (1000 + 5 × 100 + 2000) × 1e-6 / 2, and the Fable call alone.
  expect(shares[0]?.share).toBeCloseTo(0.00175);
  expect(shares[1]?.share).toBeCloseTo(0.01);
  // A window without a rate has no share.
  expect(poolShares(lines, { ...snapshot, rates: {} }, now)).toEqual([]);
});

let dir = "";
let env: Record<string, string> = {};
const session = `ama-test-${process.pid}-1`;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-usage-"));
  env = {
    AMA_STATE_DIR: join(dir, "state"),
    AMA_RUNTIME_DIR: join(dir, "run"),
  };
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("the routines keep a copy of the machine's snapshot for after a reboot", async () => {
  expect(await machineSnapshot(session, env)).toBeNull();
  await mkdir(env.AMA_RUNTIME_DIR as string, { recursive: true });
  const file = join(env.AMA_RUNTIME_DIR as string, "quota.json");
  await writeFile(file, JSON.stringify(snapshot));
  expect((await machineSnapshot(session, env))?.rates).toEqual(snapshot.rates);
  // A newer snapshot without prices keeps the saved ones.
  const { prices: _, ...bare } = snapshot;
  await writeFile(
    file,
    JSON.stringify({ ...bare, quota: { ...bare.quota, fetchedAt: now + 1 } }),
  );
  expect((await machineSnapshot(session, env))?.prices).toEqual(
    snapshot.prices,
  );
  await rm(file);
  expect((await machineSnapshot(session, env))?.quota?.fetchedAt).toBe(now + 1);
});

test("a closed run's tokens count once per model, and its dollars once every model has a price", async () => {
  const state = routineStateDir(session, "bike-watch", env);
  const ctx = {
    name: "bike-watch",
    session,
    folder: dir,
    state,
    env,
    problems: [],
  };
  const run = {
    n: 1,
    agent: "bike-watch-r1",
    endedAt: now,
    dollars: null,
  } as RoutineRun;
  const opus = { ...tokens, model: "claude-opus-5-5", input: 1000 };
  const fable = { ...tokens, model: "claude-fable-5-2", input: 2000 };
  const read = async () => [opus, fable];
  const counted = async () =>
    (await readLines<UsageLine>(state, USAGE)).map((l) => l.model);

  await countRun(ctx, { ...run, endedAt: null }, snapshot, read);
  expect(await counted()).toEqual([]);
  // Fable has no price: the run's dollars stay unknown, and it counts again.
  await countRun(ctx, run, snapshot, read);
  await countRun(ctx, run, snapshot, read);
  expect(await counted()).toEqual(["claude-opus-5-5", "claude-fable-5-2"]);
  expect(await readRun(state, 1)).toBeNull();
  // Without a snapshot the tokens count too, and a model whose line a
  // crash lost gets it back.
  await rm(join(state, USAGE));
  await countRun(ctx, { ...run, n: 2 }, null, async () => [opus]);
  await countRun(ctx, { ...run, n: 2 }, null, read);
  expect(await counted()).toEqual(["claude-opus-5-5", "claude-fable-5-2"]);
  // With every price, the dollars mark the run as counted. They come from
  // the stored lines, also once ama forgot the run's agent.
  const priced: QuotaSnapshot = {
    ...snapshot,
    prices: {
      ...snapshot.prices,
      "anthropic/claude-fable-5.2": { ...tokens, input: 10 },
    },
  };
  await countRun(ctx, { ...run, n: 2 }, priced, async () => []);
  expect((await readRun(state, 2))?.dollars).toBeCloseTo(0.025);
  // A correction opened run 2 again, and its next close adds only the
  // tokens of its later calls.
  await countRun(ctx, { ...run, n: 2 }, priced, async () => [
    { ...opus, input: 1500 },
    fable,
  ]);
  expect(
    (await readLines<UsageLine>(state, USAGE)).map((l) => [l.model, l.input]),
  ).toEqual([
    ["claude-opus-5-5", 1000],
    ["claude-fable-5-2", 2000],
    ["claude-opus-5-5", 500],
  ]);
  expect((await readRun(state, 2))?.dollars).toBeCloseTo(0.0275);
});
