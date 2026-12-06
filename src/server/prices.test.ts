import { expect, test } from "bun:test";
import { priceOf } from "../view/quota.ts";
import { Prices, readOpenRouter } from "./prices.ts";

/** OpenRouter's answer, cut down to what the reader takes. */
const ANSWER = {
  data: [
    {
      id: "anthropic/claude-opus-5.5",
      pricing: {
        prompt: "0.000004",
        completion: "0.00002",
        input_cache_read: "0.0000002",
        input_cache_write: "0.000005",
      },
    },
    {
      id: "anthropic/claude-opus-5.5:batch",
      pricing: { prompt: "0.000002", completion: "0.00001" },
    },
    {
      id: "~anthropic/claude-opus-latest",
      pricing: { prompt: "0.000004", completion: "0.00002" },
    },
    {
      id: "anthropic/claude-opus-5",
      pricing: { prompt: "0.000005", completion: "0.000025" },
    },
    {
      id: "google/gemini-4-neon",
      pricing: {
        prompt: "0.000003",
        completion: "0.000015",
        input_cache_read: "0.00000015",
      },
    },
    {
      id: "openai/gpt-6.2-astra",
      pricing: { prompt: "0.000008", completion: "0.00004" },
    },
    {
      id: "openai/gpt-6.2-astra-pro",
      pricing: { prompt: "0.00008", completion: "0.0004" },
    },
    { id: "no/price", pricing: {} },
  ],
};

test("OpenRouter's list gives each model's prices per million tokens, without variants and aliases", () => {
  expect(readOpenRouter(ANSWER)).toEqual({
    "anthropic/claude-opus-5.5": {
      input: 4,
      cacheRead: 0.2,
      cacheWrite: 5,
      output: 20,
    },
    // Without a price for the cache, a cached token costs as a fresh one.
    "anthropic/claude-opus-5": {
      input: 5,
      cacheRead: 5,
      cacheWrite: 5,
      output: 25,
    },
    "google/gemini-4-neon": {
      input: 3,
      cacheRead: 0.15,
      cacheWrite: 3,
      output: 15,
    },
    "openai/gpt-6.2-astra": {
      input: 8,
      cacheRead: 8,
      cacheWrite: 8,
      output: 40,
    },
    "openai/gpt-6.2-astra-pro": {
      input: 80,
      cacheRead: 80,
      cacheWrite: 80,
      output: 400,
    },
  });
  expect(() => readOpenRouter({ error: "busy" })).toThrow("no models");
  expect(() => readOpenRouter({ data: [] })).toThrow("no prices");
});

test("a transcript's model name finds its price in the list", () => {
  const prices = readOpenRouter(ANSWER);
  // The transcript writes "-" where the list writes ".", and names no provider.
  expect(priceOf("claude-opus-5-5", prices)?.from).toBe(
    "anthropic/claude-opus-5.5",
  );
  expect(priceOf("claude-opus-5-5-20261101", prices)?.from).toBe(
    "anthropic/claude-opus-5.5",
  );
  expect(priceOf("claude-opus-5", prices)?.from).toBe(
    "anthropic/claude-opus-5",
  );
  // Antigravity's name ends in the effort.
  expect(priceOf("gemini-4-neon-xhigh", prices)?.from).toBe(
    "google/gemini-4-neon",
  );
  expect(priceOf("gpt-6.2-astra", prices)?.input).toBe(8);
  expect(priceOf("gpt-6.2-astra-pro", prices)?.input).toBe(80);
  expect(priceOf("gpt-7", prices)).toBeNull();
});

test("Robert's own price wins over the fetched one, and a failed fetch keeps the last list", async () => {
  let answer: unknown = ANSWER;
  let saves = 0;
  const prices = new Prices(
    null,
    () => saves++,
    async () => answer,
  );
  const own = {
    "claude-opus": { input: 1, cacheRead: 1, cacheWrite: 1, output: 1 },
  };
  expect(prices.of("gpt-6.2-astra", own)).toBeNull();
  expect(prices.of("claude-opus-5-5", own)).toMatchObject({
    input: 1,
    from: "config.yaml",
  });
  const list = await prices.fetch();
  expect(list.source).toBe("https://openrouter.ai/api/v1/models");
  expect(saves).toBe(1);
  expect(prices.of("gpt-6.2-astra", own)).toMatchObject({
    input: 8,
    from: "openai/gpt-6.2-astra",
  });
  expect(prices.of("claude-opus-5-5", {})?.from).toBe(
    "anthropic/claude-opus-5.5",
  );
  answer = { data: "down" };
  await expect(prices.fetch()).rejects.toThrow("no models");
  expect(prices.fetched).toBe(list);
  expect(saves).toBe(1);
});
