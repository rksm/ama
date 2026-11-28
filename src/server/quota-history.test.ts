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

const empty = (): SavedHistory => ({ last: {}, samples: {} });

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
  });

  test("keeps 5 weeks, and one sample an hour before the last 2 days, with the use of the samples it merges", () => {
    const history = new QuotaHistory({
      last: {},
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
      });
      expect(await loadQuotaHistory(join(dir, "none.json"))).toEqual(empty());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
