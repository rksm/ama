import { expect, test } from "bun:test";
import {
  canKeepWarm,
  clampKeepWarmUntil,
  formatKeepWarmLeft,
  isKeepingWarm,
  keepWarmEstimate,
  keepWarmLeadMs,
  keepWarmPresets,
  keepWarmUnsupportedReason,
  MAX_KEEP_WARM_MS,
  nextKeepWarmPingAt,
  parseKeepWarmUntil,
  UNSUPPORTED_CODEX_KEEP_WARM,
  UNSUPPORTED_KEEP_WARM,
} from "./keep-warm.ts";

const NOW = new Date("2026-12-11T09:00:00").getTime();
const MIN = 60_000;
const HOUR = 3_600_000;

test("Claude, fake and the measured Codex Astra models support keep-warm", () => {
  expect(canKeepWarm("claude")).toBe(true);
  expect(canKeepWarm("fake")).toBe(true);
  for (const model of [
    "gpt-6-astra",
    "gpt-6.2-astra-fast",
    "openai/gpt-6.3-astra-fast",
  ]) {
    expect(canKeepWarm("codex", model)).toBe(true);
    expect(keepWarmUnsupportedReason("codex", model)).toBeNull();
  }
  for (const model of [
    null,
    "gpt-6-luna",
    "gpt-6.1-astra",
    "__proto__",
    "constructor",
  ]) {
    expect(keepWarmUnsupportedReason("codex", model)).toBe(
      UNSUPPORTED_CODEX_KEEP_WARM,
    );
  }
  expect(keepWarmUnsupportedReason("pi", "gpt-6-astra")).toBe(
    UNSUPPORTED_KEEP_WARM,
  );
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

test("Codex caps durations and clock times at four hours", () => {
  expect(keepWarmPresets("codex")).toEqual(["1h", "2h", "3h", "4h"]);
  expect(parseKeepWarmUntil("4h", NOW, "codex")).toEqual({
    until: NOW + 4 * HOUR,
  });
  for (const text of ["4h1m", "13:01", "5h"]) {
    expect(parseKeepWarmUntil(text, NOW, "codex")).toEqual({
      error: "Keep cache warm on Codex can be set for at most 4 hours at once",
    });
  }
});

test("remote deadlines allow up to a minute of skew without extending the cap", () => {
  for (const [harness, hours] of [
    ["codex", 4],
    ["claude", 24],
  ] as const) {
    const cap = NOW + hours * HOUR;
    expect(clampKeepWarmUntil(cap - MIN, NOW, harness)).toBe(cap - MIN);
    expect(clampKeepWarmUntil(cap + MIN, NOW, harness)).toBe(cap);
    expect(clampKeepWarmUntil(cap + MIN + 1, NOW, harness)).toBeNull();
  }
});

test("Codex schedules no refresh without a positive cache lifetime", () => {
  for (const life of [null, 0]) {
    const cache = { at: NOW, prompt: 120_000, read: 119_000, life };
    const kw = { until: NOW + 4 * HOUR, pings: 0 };
    expect(nextKeepWarmPingAt(cache, kw, NOW, "codex")).toBeNull();
    expect(keepWarmEstimate(cache, kw.until, NOW, null, "codex").pings).toBe(0);
  }
});

test("Codex covers 55 minutes per sample, refreshing every 50 minutes from the actual ping", () => {
  const cache = { at: NOW, prompt: 120_000, read: 119_000, life: 7200 };
  const kw = { until: NOW + 55 * MIN, pings: 0 };
  expect(nextKeepWarmPingAt(cache, kw, NOW, "codex")).toBeNull();
  kw.until = NOW + 3 * HOUR;
  expect(nextKeepWarmPingAt(cache, kw, NOW, "codex")).toBe(NOW + 50 * MIN);
  expect(keepWarmEstimate(cache, kw.until, NOW, null, "codex").pings).toBe(3);
  cache.at -= 70 * MIN;
  expect(nextKeepWarmPingAt(cache, kw, NOW, "codex")).toBe(NOW);
  const price = { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 };
  const est = keepWarmEstimate(cache, kw.until, NOW, price, "codex");
  // Now, +50m, +100m and +150m.
  expect(est.pings).toBe(4);
  expect(est.coldUsd).toBeCloseTo(0.456, 6);
  expect(est.pingUsd).toBeCloseTo(0.09688, 6);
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
