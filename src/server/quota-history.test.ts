import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hourOfWeek, type QuotaAccount, quotaPools } from "../view/quota.ts";
import {
  loadQuotaHistory,
  QuotaHistory,
  type SavedHistory,
  summary,
} from "./quota-history.ts";
import { SEED_VERSION, type Spend } from "./quota-seed.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const start = Date.parse("2026-11-02T00:00:00Z");

/** An answer of two Claude accounts, with their week's use and reset. */
function answer(at: number, windows: [used: number, resetAt: number][]) {
  const accounts = windows.map(
    ([used, resetAt], i): QuotaAccount => ({
      id: `claude-${i}.json`,
      provider: "claude",
      label: `claude-${i}`,
      plan: null,
      disabled: false,
      coolingUntil: null,
      status: "active",
      message: "",
      observedAt: at,
      error: null,
      windows: [{ name: "7d", used, resetAt, status: null, observedAt: at }],
      credits: null,
      requests: { success: 0, failed: 0, recent: [] },
    }),
  );
  return { fetchedAt: at, accounts, pools: quotaPools(accounts, at) };
}

const empty = (): SavedHistory => ({
  last: {},
  samples: {},
  estimated: {},
  seed: 0,
  ends: {},
});

describe("the quota's history", () => {
  test("adds the pool's mean and the use since the last answer, all of an account's use after its reset", () => {
    const history = new QuotaHistory(empty());
    const reset = start + 2 * HOUR;
    history.add(
      answer(start, [
        [0.5, reset],
        [0.2, start + 5 * DAY],
      ]),
    );
    history.add(
      answer(start + HOUR, [
        [0.6, reset],
        [0.25, start + 5 * DAY],
      ]),
    );
    // The first account reset, and used 0.1 of its new week since.
    history.add(
      answer(start + 3 * HOUR, [
        [0.1, reset + 7 * DAY],
        [0.25, start + 5 * DAY],
      ]),
    );
    expect(history.saved().samples["claude 7d"]).toEqual([
      [start, 0.35, null],
      [start + HOUR, 0.425, 0.15],
      [start + 3 * HOUR, 0.175, 0.1],
    ]);
    expect(history.saved().last).toEqual({
      "claude-0.json 7d": [0.1, reset + 7 * DAY],
      "claude-1.json 7d": [0.25, start + 5 * DAY],
    });
    // The first account's week ended at the use that the history saw last.
    expect(history.saved().ends).toEqual({
      "claude 7d": [[reset, "claude-0.json", 0.6]],
    });
  });

  test("counts Pro 500 usage in Pro 200 units while preserving each account's own percentage", () => {
    const history = new QuotaHistory(empty());
    const sample = (at: number, used: number) => {
      const q = answer(at, [
        [1, start + 7 * DAY],
        [used, start + 7 * DAY],
      ]);
      for (const [i, a] of q.accounts.entries()) {
        a.provider = "codex";
        a.plan = i ? "promax" : "pro";
      }
      return history.add({ ...q, pools: quotaPools(q.accounts, at) })[0];
    };
    sample(start, 0);
    const h = sample(start + DAY, 0.24);
    expect(h?.recent).toBeCloseTo(0.6 / 24, 6);
    expect(h?.past.at(-1)?.[1]).toBeCloseTo(1.6 / 3.5, 4);
    expect(history.saved().last["claude-1.json 7d"]?.[0]).toBe(0.24);
  });

  test("keeps 5 weeks, and one sample an hour before the last 2 days, with the use of the samples it merges", () => {
    const history = new QuotaHistory({
      last: {},
      estimated: {},
      seed: 0,
      ends: {},
      samples: {
        "claude 7d": [
          [start - 40 * DAY, 0.1, 0.01],
          [start - 3 * DAY, 0.2, 0.01],
          [start - 3 * DAY + 20 * 60_000, 0.3, 0.02],
          [start - 3 * DAY + 40 * 60_000, 0.4, 0.03],
          [start - HOUR, 0.5, 0.04],
          [start - HOUR + 20 * 60_000, 0.5, 0],
        ],
      },
    });
    history.add(
      answer(start, [
        [0.5, start + DAY],
        [0.5, start + DAY],
      ]),
    );
    expect(history.saved().samples["claude 7d"]).toEqual([
      [start - 3 * DAY + 40 * 60_000, 0.4, 0.06],
      [start - HOUR, 0.5, 0.04],
      [start - HOUR + 20 * 60_000, 0.5, 0],
      [start, 0.5, null],
    ]);
  });

  test("gives the last 24 hours' pace once it holds a day, and spreads use over the hours between samples", () => {
    // A sample every 6 hours, with 0.6 of use each: 0.1 an hour.
    const samples: [number, number, number | null][] = [];
    for (let t = 0; t <= 30; t += 6)
      samples.push([start + t * HOUR, 0, t ? 0.6 : null]);
    const now = start + 30 * HOUR;
    expect(summary("claude", "7d", samples, now).recent).toBeCloseTo(0.1, 6);
    expect(
      summary("claude", "7d", samples.slice(0, 3), start + 12 * HOUR),
    ).toMatchObject({ recent: null, usual: null });
    // A window of 5 hours takes the last hour.
    expect(summary("claude", "5h", samples, now).recent).toBeCloseTo(0.1, 6);
  });

  test("gives a usual week once it holds a week, by the hour of the week", () => {
    // Every day, 0.5 of use between 09:00 and 10:00 UTC, and none else.
    const samples: [number, number, number | null][] = [[start, 0, null]];
    for (let d = 0; d < 8; d++) {
      samples.push([start + d * DAY + 9 * HOUR, 0, 0]);
      samples.push([start + d * DAY + 10 * HOUR, 0, 0.5]);
      samples.push([start + (d + 1) * DAY, 0, 0]);
    }
    const now = start + 8 * DAY;
    const usual = summary("claude", "7d", samples, now).usual ?? [];
    expect(usual).toHaveLength(168);
    expect(usual[hourOfWeek(start + 9 * HOUR)]).toBe(0.5);
    expect(usual[hourOfWeek(start + 3 * DAY + 9 * HOUR)]).toBe(0.5);
    expect(usual[hourOfWeek(start + 11 * HOUR)]).toBe(0);
  });

  test("gives a weekly window's use of each of the last 4 weeks that it covers", () => {
    // 15 days of 0.01 an hour, for two accounts: each week 1.68 accounts'
    // use, 84% of their limits.
    const samples: [number, number, number | null][] = [[start, 0, null]];
    for (let h = 1; h <= 15 * 24; h++)
      samples.push([start + h * HOUR, 0, 0.01]);
    const now = start + 15 * DAY;
    const { weeks } = summary("claude", "7d", samples, now, { units: 2 });
    expect(weeks).toEqual([null, null, 0.84, 0.84]);
    expect(summary("claude", "5h", samples, now).weeks).toEqual([]);
  });

  test("gives the mean so far, one an hour for a weekly window", () => {
    const samples: [number, number, number | null][] = [];
    for (let m = 0; m < 180; m += 20)
      samples.push([start + m * 60_000, m / 1000, null]);
    expect(
      summary("claude", "7d", samples, start + 3 * HOUR).past.map(([t]) => t),
    ).toEqual([start, start + HOUR, start + 2 * HOUR]);
    expect(
      summary("claude", "5h", samples, start + 3 * HOUR).past,
    ).toHaveLength(9);
  });

  test("puts the seed's estimates before a short history, once a run", async () => {
    const now = start + 10 * DAY;
    // Two accounts whose weeks began 48 hours ago, used 0.48 in all.
    const spends: Spend[] = [];
    for (let at = start + HOUR / 2; at < now; at += HOUR)
      spends.push({
        provider: "claude",
        group: null,
        model: "claude-opus-5-5",
        at,
        weight: 100,
      });
    let reads = 0;
    const history = new QuotaHistory(
      { last: {}, estimated: {}, seed: 0, ends: {}, samples: {} },
      () => {},
      async () => {
        reads++;
        return spends;
      },
    );
    const week = now + 120 * HOUR;
    history.add(
      answer(now - 2 * HOUR, [
        [0.2, week],
        [0.27, week],
      ]),
    );
    const quota = answer(now, [
      [0.2, week],
      [0.28, week],
    ]);
    history.add(quota);
    expect(await history.seed(quota)).toBe(true);
    const samples = history.saved().samples["claude 7d"] ?? [];
    expect(samples[0]?.[0]).toBe(start + HOUR);
    expect(samples.at(-2)).toEqual([now - 2 * HOUR, 0.235, null]);
    expect(history.saved().estimated).toEqual({ "claude 7d": now - 2 * HOUR });
    const [summary] = history.summaries(quota);
    expect(summary?.estimatedUntil).toBe(now - 2 * HOUR);
    // The estimates hold 10 days, so a usual week shows: an hour's 100 is
    // 0.01 of an account.
    expect(summary?.usual?.[hourOfWeek(now - 5 * HOUR)]).toBeCloseTo(0.01, 4);
    expect(await history.seed(quota)).toBe(false);
    expect(reads).toBe(1);
  });

  test("drops an older seed's estimates, and seeds again", async () => {
    const now = start + 10 * DAY;
    const week = now + 120 * HOUR;
    const measured = now - 2 * HOUR;
    const history = new QuotaHistory(
      {
        last: {},
        // The previous seed's estimates, before the measured samples.
        estimated: { "claude 7d": measured },
        seed: 2,
        ends: {},
        samples: {
          "claude 7d": [
            [now - 3 * DAY, 0.9, null],
            [now - 3 * DAY + HOUR, 0.9, 0.5],
            [measured, 0.235, null],
          ],
        },
      },
      () => {},
      async () => [
        {
          provider: "claude",
          group: null,
          model: "claude-opus-5-5",
          at: now - HOUR,
          weight: 100,
        },
      ],
    );
    const quota = answer(now, [
      [0.2, week],
      [0.28, week],
    ]);
    history.add(quota);
    expect(await history.seed(quota)).toBe(true);
    const { samples, estimated, seed } = history.saved();
    // The new seed's spends begin after the measured samples, so it makes
    // none, and the old estimates are gone.
    expect(samples["claude 7d"]).toEqual([
      [measured, 0.235, null],
      [now, 0.24, null],
    ]);
    expect(estimated).toEqual({ "claude 7d": 0 });
    expect(seed).toBe(SEED_VERSION);
  });

  test("seeds no window whose history holds a week", async () => {
    const history = new QuotaHistory(
      {
        last: {},
        estimated: {},
        seed: 0,
        ends: {},
        samples: { "claude 7d": [[start - 8 * DAY, 0.1, null]] },
      },
      () => {},
      async () => [],
    );
    expect(
      await history.seed(
        answer(start, [
          [0.2, start + DAY],
          [0.2, start + DAY],
        ]),
      ),
    ).toBe(false);
  });

  test("loads without the entries of the wrong shape", async () => {
    const dir = await mkdtemp(join(tmpdir(), "quota-history-"));
    try {
      const file = join(dir, "quota-history.json");
      await Bun.write(
        file,
        JSON.stringify({
          last: { "a 7d": [0.5, start], "b 7d": "full" },
          samples: {
            "claude 7d": [
              [start, 0.5, null],
              [start, "x", 1],
            ],
          },
        }),
      );
      expect(await loadQuotaHistory(file)).toEqual({
        last: { "a 7d": [0.5, start] },
        samples: { "claude 7d": [[start, 0.5, null]] },
        estimated: {},
        seed: 0,
        ends: {},
      });
      expect(await loadQuotaHistory(join(dir, "none.json"))).toEqual(empty());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("calibrates and persists token-weight rates even when history already holds a week", async () => {
    const now = start + 10 * DAY;
    const week = now + 120 * HOUR;
    const spends: Spend[] = [];
    for (let at = now - 48 * HOUR + HOUR / 2; at < now; at += HOUR)
      spends.push({
        provider: "claude",
        group: null,
        model: "claude-opus-5-5",
        at,
        weight: 100,
      });
    const history = new QuotaHistory(
      {
        last: {},
        estimated: {},
        seed: SEED_VERSION,
        ends: {},
        samples: { "claude 7d": [[now - 8 * DAY, 0.1, null]] },
      },
      () => {},
      async () => spends,
    );
    const quota = answer(now, [
      [0.2, week],
      [0.28, week],
    ]);
    expect(await history.seed(quota)).toBe(true);
    expect(history.rates()["claude 7d"]).toBeCloseTo(0.0001, 8);
    expect(history.saved().ratesAt).toBe(now);

    const dir = await mkdtemp(join(tmpdir(), "quota-history-rates-"));
    try {
      const file = join(dir, "quota-history.json");
      await Bun.write(file, JSON.stringify(history.saved()));
      const loaded = await loadQuotaHistory(file);
      expect(loaded.rates?.["claude 7d"]).toBeCloseTo(0.0001, 8);
      expect(loaded.ratesAt).toBe(now);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
