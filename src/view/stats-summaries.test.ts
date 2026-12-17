import { expect, test } from "bun:test";
import { DEFAULT_FILTER } from "./stats.ts";
import {
  type PricedSummary,
  selectSummaries,
  summaryTotals,
} from "./stats-summaries.ts";

test("one call per summary, across models, missing reports and unpriced tokens", () => {
  const call: PricedSummary = {
    at: 100,
    machine: "storm",
    use: "workers",
    trigger: "periodic",
    model: "gpt-test",
    effort: "low",
    fast: false,
    tokens: { input: 80, cacheRead: 20, cacheWrite: 5, output: 7 },
    cost: 0.11,
    failed: false,
  };
  const calls = [
    call,
    { ...call, at: 200, model: "unpriced", cost: null },
    {
      ...call,
      at: 300,
      machine: "airy",
      tokens: null,
      failed: true,
      cost: null,
    },
  ];
  expect(summaryTotals(calls)).toEqual({
    calls: 3,
    input: 160,
    cacheRead: 40,
    cacheWrite: 10,
    output: 14,
    tokens: 224,
    cost: 0.11,
    priced: 1,
    perCall: 0.11,
    missing: 1,
    failed: 1,
  });
  expect(
    summaryTotals(selectSummaries(calls, DEFAULT_FILTER, [200, 400])).cost,
  ).toBeNull();
  expect(
    selectSummaries(
      calls,
      { ...DEFAULT_FILTER, only: { machine: ["storm"], model: ["gpt-test"] } },
      [100, 400],
    ),
  ).toEqual([call]);
  expect(selectSummaries(calls, DEFAULT_FILTER, [100, 200])).toEqual([call]);
});
