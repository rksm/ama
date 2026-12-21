import { expect, test } from "bun:test";
import {
  antigravityLife,
  claudeLife,
  codexLife,
  lostCost,
  miss,
} from "./cache.ts";

const call = (time: number, prompt: number, read: number, life = 300) => ({
  time: time * 1000,
  prompt,
  read,
  life,
});

test("a call that read what the call before sent did not miss", () => {
  expect(miss(call(0, 100_000, 90_000), call(10, 101_000, 100_000))).toBe(null);
  // Fewer than 1,024 lost tokens are noise.
  expect(miss(call(0, 10_000, 0), call(10, 11_000, 8_977))).toBe(null);
  expect(miss(call(0, 10_000, 0), call(10, 11_000, 8_976))?.lost).toBe(1_024);
  // So are fewer than 5% of the possible read, whatever the cause.
  expect(miss(call(0, 100_000, 0), call(10, 101_000, 95_001))).toBe(null);
  expect(miss(call(0, 100_000, 0), call(10, 101_000, 95_000))?.lost).toBe(
    5_000,
  );
  expect(miss(call(0, 100_000, 0), call(9999, 101_000, 95_001), true)).toBe(
    null,
  );
});

test("a prompt that shrank below 0.8 of the one before was compacted: no miss", () => {
  expect(miss(call(0, 100_000, 0), call(10, 79_000, 0))).toBe(null);
  expect(miss(call(0, 100_000, 0), call(10, 80_000, 0))).toEqual({
    lost: 80_000,
    cause: "unexplained",
    gap: 10,
    life: 300,
  });
});

test("the cause: a branch's start, a pause past the life, or unexplained", () => {
  const before = call(0, 50_000, 49_000, 3600);
  expect(miss(before, call(600, 52_000, 0), true)?.cause).toBe("branch");
  expect(miss(before, call(600, 52_000, 0))).toEqual({
    lost: 50_000,
    cause: "unexplained",
    gap: 600,
    life: 3600,
  });
  expect(miss(before, call(3601, 52_000, 2_000))?.cause).toBe("pause");
  // Without a known life, the cache lives 5 minutes.
  const unknown = { ...before, life: null };
  expect(miss(unknown, call(301, 52_000, 0))).toMatchObject({
    cause: "pause",
    life: null,
  });
  expect(miss(unknown, call(299, 52_000, 0))?.cause).toBe("unexplained");
});

test("claudeLife reads the life that a call's writes asked for", () => {
  expect(claudeLife({ cache_creation: { ephemeral_1h_input_tokens: 5 } })).toBe(
    3600,
  );
  expect(
    claudeLife({
      cache_creation: {
        ephemeral_1h_input_tokens: 0,
        ephemeral_5m_input_tokens: 5,
      },
    }),
  ).toBe(300);
  expect(claudeLife({ cache_creation: {} })).toBe(null);
  expect(claudeLife(undefined)).toBe(null);
});

test("antigravityLife returns empirical lifetimes by model family, stripping effort suffixes", () => {
  expect(antigravityLife("gemini-4-neon")).toBe(3600);
  expect(antigravityLife("gemini-4-neon-xhigh")).toBe(3600);
  expect(antigravityLife("gemini-4-hydrogen-medium")).toBe(600);
  expect(antigravityLife("gemini-3.8-flash-low")).toBeNull();
  expect(antigravityLife(null)).toBeNull();
  expect(antigravityLife(undefined)).toBeNull();
});

test("codexLife knows measured models, including OpenAI and fast variants", () => {
  expect(codexLife("gpt-6.3-astra")).toBe(7200);
  expect(codexLife("openai/gpt-6.2-astra-fast")).toBe(7200);
  expect(codexLife("gpt-6.1-sol")).toBe(3600);
  expect(codexLife("gpt-5.6-sol")).toBe(1800);
  expect(codexLife("gpt-6-luna")).toBe(1800);
  expect(codexLife("gpt-7-astra")).toBeNull();
  expect(codexLife(null)).toBeNull();
  expect(codexLife(undefined)).toBeNull();
});

test("lostCost prices a lost token as a write, or as fresh input, over a read", () => {
  const price = { input: 5, cacheRead: 0.5, cacheWrite: 6.25 };
  expect(lostCost(1_000_000, true, price)).toBeCloseTo(5.75);
  expect(lostCost(1_000_000, false, price)).toBeCloseTo(4.5);
});
