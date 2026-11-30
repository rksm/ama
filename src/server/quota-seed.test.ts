import { describe, expect, test } from "bun:test";
import type { Call } from "../conversation/usage.ts";
import { type QuotaAccount, quotaPools } from "../view/quota.ts";
import type { Target } from "./machine.ts";
import {
  calibrateRates,
  estimate,
  readSpends,
  type Spend,
  weightOf,
} from "./quota-seed.ts";
import type { Stats } from "./stats.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = Date.parse("2026-11-28T20:00:00Z");

/** An answer of Claude accounts, with their week's use and reset in hours from now. */
function answer(windows: [used: number, hours: number, name?: string][]) {
  const accounts = windows.map(
    ([used, hours, name = "7d"], i): QuotaAccount => ({
      id: `claude-${i}.json`,
      provider: "claude",
      label: `claude-${i}`,
      plan: null,
      disabled: false,
      coolingUntil: null,
      status: "active",
      message: "",
      observedAt: now,
      error: null,
      windows: [
        {
          name,
          used,
          resetAt: now + hours * HOUR,
          status: null,
          observedAt: now,
        },
      ],
      credits: null,
      requests: { success: 0, failed: 0, recent: [] },
    }),
  );
  return { fetchedAt: now, accounts, pools: quotaPools(accounts, now) };
}

/** Claude spends of `weight` each hour, from `days` days before now. */
function hourly(days: number, weight: number): Spend[] {
  const spends: Spend[] = [];
  for (let at = now - days * DAY + HOUR / 2; at < now; at += HOUR)
    spends.push({
      provider: "claude",
      group: null,
      model: "claude-opus-5-5",
      at,
      weight,
    });
  return spends;
}

describe("the seed's estimates", () => {
  test("make the accounts' current windows come to their use now, and reset a week apart", () => {
    // Two accounts whose weeks began 48 hours ago, used 0.48 in all: the
    // 48 hours of spends at 100 each come to it, so 100 is 0.01 of an
    // account, and each account takes half.
    const quota = answer([
      [0.2, 120],
      [0.28, 120],
    ]);
    const ends = { "claude 7d": now - 2 * HOUR };
    const samples = estimate(quota, hourly(10, 100), now, ends)["claude 7d"];
    expect(samples?.[0]).toEqual([now - 10 * DAY + HOUR, 0.005, null]);
    expect(samples?.at(-1)?.[0]).toBe(now - 3 * HOUR);
    // Each hour's use, for the pool: 100 at the rate.
    expect(samples?.at(-1)?.[2]).toBeCloseTo(0.01, 6);
    // 45 hours into the week: each account took half of 45 × 100.
    expect(samples?.at(-1)?.[1]).toBeCloseTo(0.225, 6);
    // Just before the weeks began, the week before held 167 hours of it.
    const before = samples?.find(([t]) => t === now - 49 * HOUR);
    expect(before?.[1]).toBeCloseTo(0.835, 6);
  });

  test("count the last 5 hours for a window of 5 hours", () => {
    const quota = answer([[0.5, 3, "5h"]]);
    const samples = estimate(quota, hourly(2, 100), now, {})["claude 5h"];
    // The window began 2 hours ago: 200 is half the account, so each
    // past hour's mean holds the last 5 hours, up to the whole account.
    expect(samples?.at(-1)?.[1]).toBe(1);
    expect(samples?.find(([t]) => t === now - 45 * HOUR)?.[1]).toBe(0.75);
  });

  test("make none for a window without use now, or without spends in its current windows", () => {
    expect(estimate(answer([[0, 120]]), hourly(10, 100), now, {})).toEqual({});
    // The spends ended before the current week began.
    const old = hourly(10, 100).filter((s) => s.at < now - 3 * DAY);
    expect(estimate(answer([[0.3, 120]]), old, now, {})).toEqual({});
  });

  test("calibrateRates returns accounts per unit token weight per window", () => {
    const quota = answer([
      [0.2, 120],
      [0.28, 120],
    ]);
    // 48h of 100 weight/h = 4800 weight -> 0.48 accounts => rate = 0.0001 accounts/weight.
    const rates = calibrateRates(quota, hourly(10, 100), now);
    expect(rates["claude 7d"]).toBeCloseTo(0.0001, 8);
  });
});

describe("the seed's spends", () => {
  const target = (id: string): Target => ({ id, label: id, ssh: null });
  const call: Call = {
    harness: "claude",
    at: now,
    model: "claude-opus-5-5",
    input: 10,
    cacheRead: 1000,
    cacheWrite: 100,
    output: 20,
  };
  const turn = (model: string) => ({
    at: now - HOUR,
    model,
    input: 1,
    cacheRead: 0,
    cacheWrite: 0,
    output: 1,
  });
  const stats = {
    refresh: async () => {},
    saved: () => ({
      "local|claude|s1": { fold: { turns: [turn("claude-opus-5-5")] } },
      "local|antigravity|a1": { fold: { turns: [turn("gemini-4-neon")] } },
      "agent-1|claude|s2": { fold: { turns: [turn("claude-opus-5-5")] } },
    }),
  } as unknown as Stats;

  test("take each machine's calls, and the stats' turns that they do not cover", async () => {
    const spends = await readSpends(
      stats,
      [target("local"), target("agent-1")],
      async () => [call],
    );
    // Both machines' calls; the stats' Claude Code turns are in them, and
    // Antigravity's Gemini turn counts for its Gemini group.
    expect(spends).toEqual([
      {
        provider: "claude",
        group: null,
        model: "claude-opus-5-5",
        at: now,
        weight: weightOf(call),
      },
      {
        provider: "claude",
        group: null,
        model: "claude-opus-5-5",
        at: now,
        weight: weightOf(call),
      },
      {
        provider: "antigravity",
        group: "gemini",
        model: "gemini-4-neon",
        at: now - HOUR,
        weight: 6,
      },
    ]);
  });

  test("keep a machine's Claude Code turns from the stats when its calls could not be read", async () => {
    const spends = await readSpends(
      stats,
      [target("local"), target("agent-1")],
      async () => {
        throw new Error("agent-1 is down");
      },
    );
    expect(spends.map((s) => s.model).sort()).toEqual([
      "claude-opus-5-5",
      "claude-opus-5-5",
      "gemini-4-neon",
    ]);
  });
});
