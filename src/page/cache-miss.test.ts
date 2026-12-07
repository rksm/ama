import { expect, test } from "bun:test";
import { missText } from "./cache-miss.ts";

const opus = { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 };

test("a miss names its cause, time, tokens, and dollars when priced", () => {
  const pause = {
    lost: 241_029,
    cause: "pause" as const,
    gap: 48 * 60 + 10,
    life: 300,
    model: "claude-opus-5-5",
    wrote: true,
  };
  expect(missText(pause, opus)).toBe(
    "cache miss · 48 min pause, the cache lived 5 min · 241,029 tokens written again · ≈ $1.39",
  );
  expect(missText({ ...pause, life: null }, null)).toBe(
    "cache miss · 48 min pause, the cache's life is unknown · 241,029 tokens written again",
  );
  expect(
    missText({ ...pause, cause: "branch", gap: 12 * 60, lost: 194_231 }, null),
  ).toBe(
    "cache miss at the branch's start · its block was 12 min old · 194,231 tokens written again",
  );
  expect(
    missText(
      { ...pause, cause: "unexplained", gap: 125, lost: 63_000, wrote: false },
      opus,
    ),
  ).toBe(
    "cache miss · 2 min after the call before, cause unknown · 63,000 tokens read fresh · ≈ $0.28",
  );
  expect(missText({ ...pause, gap: 2 * 3600 + 5 * 60 }, null)).toStartWith(
    "cache miss · 2 h 5 min pause",
  );
});
