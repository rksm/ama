import { expect, test } from "bun:test";
import {
  canKeepWarm,
  formatKeepWarmLeft,
  isKeepingWarm,
  keepWarmEstimate,
  keepWarmLeadMs,
  MAX_KEEP_WARM_MS,
  nextKeepWarmPingAt,
  parseKeepWarmUntil,
} from "./keep-warm.ts";

const NOW = new Date("2026-12-11T09:00:00").getTime();
const MIN = 60_000;
const HOUR = 3_600_000;

test("only Claude (and fake in tests) support keep-warm", () => {
  expect(canKeepWarm("claude")).toBe(true);
  expect(canKeepWarm("fake")).toBe(true);
  expect(canKeepWarm("codex")).toBe(false);
  expect(canKeepWarm("antigravity")).toBe(false);
  expect(canKeepWarm("pi")).toBe(false);
  expect(canKeepWarm(null)).toBe(false);
  expect(canKeepWarm(undefined)).toBe(false);
});

test("lead time is 5 minutes for 1h cache and 15% for shorter caches", () => {
  expect(keepWarmLeadMs(3600)).toBe(5 * MIN);
  expect(keepWarmLeadMs(300)).toBe(45_000);
  expect(keepWarmLeadMs(1)).toBe(150);
});

test("nextKeepWarmPingAt fires 5m before expiry and returns null once cache covers deadline", () => {
  const cache = {
    at: NOW - 20 * MIN,
    prompt: 200_000,
    read: 198_000,
    life: 3600,
  };
  // Cache expires at NOW + 40m; keep warm until NOW + 3h -> fire at NOW + 35m.
  expect(
    nextKeepWarmPingAt(cache, { until: NOW + 3 * HOUR, pings: 0 }, NOW),
  ).toBe(NOW + 35 * MIN);
  // Keep warm until NOW + 30m -> cache already covers it -> no ping needed.
  expect(
    nextKeepWarmPingAt(cache, { until: NOW + 30 * MIN, pings: 0 }, NOW),
  ).toBeNull();
  // Deadline passed -> null.
  expect(
    nextKeepWarmPingAt(cache, { until: NOW - 1, pings: 0 }, NOW),
  ).toBeNull();
  // Unknown life -> null.
  expect(
    nextKeepWarmPingAt(
      { ...cache, life: null },
      { until: NOW + 3 * HOUR, pings: 0 },
      NOW,
    ),
  ).toBeNull();
});

test("isKeepingWarm checks deadline against now", () => {
  expect(isKeepingWarm(undefined, NOW)).toBe(false);
  expect(isKeepingWarm({ until: NOW, pings: 0 }, NOW)).toBe(false);
  expect(isKeepingWarm({ until: NOW + 1000, pings: 0 }, NOW)).toBe(true);
});

test("parseKeepWarmUntil accepts durations and clock times up to 24h", () => {
  expect(parseKeepWarmUntil("4h", NOW)).toEqual({ until: NOW + 4 * HOUR });
  expect(parseKeepWarmUntil("1h30m", NOW)).toEqual({ until: NOW + 90 * MIN });
  expect(parseKeepWarmUntil("18:00", NOW)).toEqual({
    until: new Date("2026-12-11T18:00:00").getTime(),
  });
  expect("error" in parseKeepWarmUntil("", NOW)).toBe(true);
  expect("error" in parseKeepWarmUntil("25h", NOW)).toBe(true);
  expect(parseKeepWarmUntil("24h", NOW)).toEqual({
    until: NOW + MAX_KEEP_WARM_MS,
  });
});

test("keepWarmEstimate counts pings and compares ping cost to 1h cold write", () => {
  const cache = {
    at: NOW - 10 * MIN,
    prompt: 200_000,
    read: 199_000,
    life: 3600,
  };
  const price = { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 };
  // Cache expires at +50m. Pings at +45m (-> +1h45m), +1h40m (-> +2h40m), +2h35m (-> +3h35m), +3h30m (-> +4h30m).
  const est = keepWarmEstimate(cache, NOW + 4 * HOUR, NOW, price);
  expect(est.pings).toBe(4);
  // Cold miss on 1h Opus: 200k * (8 - 0.2) / 1e6 = $1.56
  expect(est.coldUsd).toBeCloseTo(1.56, 2);
  // 4 pings at ~$0.042 each ≈ $0.17
  expect(est.pingUsd).toBeCloseTo(0.168, 2);
  // Already covered by current cache -> 0 pings
  expect(keepWarmEstimate(cache, NOW + 30 * MIN, NOW, price).pings).toBe(0);
});

test("formatKeepWarmLeft formats short and long horizons cleanly", () => {
  expect(formatKeepWarmLeft(30_000)).toBe("1m");
  expect(formatKeepWarmLeft(45 * MIN)).toBe("45m");
  expect(formatKeepWarmLeft(2 * HOUR)).toBe("2h");
  expect(formatKeepWarmLeft(3 * HOUR + 40 * MIN)).toBe("3h 40m");
});
