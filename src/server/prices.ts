// The prices behind the stats page's estimated cost (BRIEF.org, "Stats").
//
// A model's price is Robert's own from config.yaml's stats.prices, or else
// the one of a public price list that the server fetches when he asks for
// it: OpenRouter's list of models, which names the price of each provider's
// models per token, without a key. prices.json in --state-dir keeps the
// fetched list.

import type { Price } from "./config.ts";
import { loadJson } from "./saved.ts";

/** OpenRouter's list of models, with each model's prices in dollars per token. */
export const PRICES_URL = "https://openrouter.ai/api/v1/models";

/** A fetched price list: where it is from, when, and each model's price by the list's own ID, such as "anthropic/claude-opus-5.5". */
export interface PriceList {
  source: string;
  fetchedAt: number;
  prices: Record<string, Price>;
}

/** A model's price, and where it is from: "config.yaml", or the model's ID in the fetched list. */
export type Priced = Price & { from: string };

export function pricesFile(stateDir: string): string {
  return `${stateDir}/prices.json`;
}

export function loadPrices(file: string): Promise<PriceList | null> {
  return loadJson(file, null, (data) => {
    const list = data as PriceList | null;
    if (list === null) return null;
    if (typeof list.fetchedAt !== "number" || typeof list.prices !== "object")
      throw new Error("not a price list");
    return list;
  });
}

/**
 * A model's name as the prices compare it: without its provider, in lower
 * case, and with "-" for ".". A transcript says "claude-opus-5-5" where the
 * list says "anthropic/claude-opus-5.5".
 */
const nameOf = (model: string) =>
  model
    .slice(model.lastIndexOf("/") + 1)
    .toLowerCase()
    .replaceAll(".", "-");

/**
 * The entry of `prices` for the model: the one of its own name, or of the
 * longest name that its name starts with, such as "gemini-4-neon" for
 * "gemini-4-neon-xhigh". Null without one.
 */
export function priceOf(
  model: string,
  prices: Record<string, Price>,
): Priced | null {
  const name = nameOf(model);
  let best: string | null = null;
  for (const key of Object.keys(prices)) {
    if (
      name.startsWith(nameOf(key)) &&
      nameOf(key).length > (best === null ? -1 : nameOf(best).length)
    )
      best = key;
  }
  const price = best === null ? undefined : prices[best];
  return best !== null && price ? { ...price, from: best } : null;
}

/**
 * The prices of OpenRouter's list of models, in dollars per million tokens.
 * A model without a price for the cache costs its input price there. The
 * list's variants of a model, such as ":batch", and its aliases, which start
 * with "~", are left out.
 */
// lessismore: a model's higher price for a long prompt, the list's
// `overrides`, is left out, so such a call counts too low. Revisit when the
// agents run prompts over a model's limit, such as 272k tokens for GPT.
export function readOpenRouter(data: unknown): Record<string, Price> {
  const models = (data as { data?: unknown } | null)?.data;
  if (!Array.isArray(models)) throw new Error("the answer holds no models");
  const perMillion = (text: unknown) =>
    typeof text === "string" && text !== "" && Number.isFinite(Number(text))
      ? Math.round(Number(text) * 1e12) / 1e6
      : null;
  const prices: Record<string, Price> = {};
  for (const model of models) {
    const { id, pricing } = (model ?? {}) as {
      id?: unknown;
      pricing?: Record<string, unknown>;
    };
    if (typeof id !== "string" || /^~|:/.test(id)) continue;
    const input = perMillion(pricing?.prompt);
    const output = perMillion(pricing?.completion);
    if (input === null || output === null) continue;
    prices[id] = {
      input,
      cacheRead: perMillion(pricing?.input_cache_read) ?? input,
      cacheWrite: perMillion(pricing?.input_cache_write) ?? input,
      output,
    };
  }
  if (Object.keys(prices).length === 0)
    throw new Error("the answer holds no prices");
  return prices;
}

/** Asks OpenRouter for its list of models. The request carries nothing of Robert's. */
async function fetchOpenRouter(): Promise<unknown> {
  const res = await fetch(PRICES_URL, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${PRICES_URL} answered ${res.status}`);
  return res.json();
}

export class Prices {
  constructor(
    private list: PriceList | null,
    private readonly save: () => void = () => {},
    /** Gets the source's answer. Tests pass a stand-in, so no check reaches the network. */
    private readonly ask: () => Promise<unknown> = fetchOpenRouter,
  ) {}

  /** What prices.json holds. */
  saved(): PriceList | null {
    return this.list;
  }

  /** The fetched list, or null before the first fetch. */
  get fetched(): PriceList | null {
    return this.list;
  }

  /** Fetches the price list anew. A failed fetch throws and keeps the last list. */
  async fetch(): Promise<PriceList> {
    this.list = {
      source: PRICES_URL,
      fetchedAt: Date.now(),
      prices: readOpenRouter(await this.ask()),
    };
    this.save();
    return this.list;
  }

  /** The model's price: Robert's `own`, or else the fetched one. */
  of(model: string, own: Record<string, Price>): Priced | null {
    const mine = priceOf(model, own);
    if (mine) return { ...mine, from: "config.yaml" };
    return this.list ? priceOf(model, this.list.prices) : null;
  }

  /**
   * Compact fetched price table for runtime quota.json snapshots, limited to
   * the main providers so the pushed file stays small.
   */
  forSnapshot(): Record<string, Price> {
    const out: Record<string, Price> = {};
    if (this.list) {
      for (const [id, price] of Object.entries(this.list.prices)) {
        if (/^(anthropic|openai|google|x-ai)\//.test(id)) {
          out[id] = price;
        }
      }
    }
    return out;
  }
}
