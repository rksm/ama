// The prompt cache's one rule: at best, a model call reads from the cache
// everything that the call before it sent. That is its possible read. A call
// that reads less missed, and the miss has a cause. The stats, the
// conversation's dividers, and the mode line all ask this module.
//
// The page imports this file, so it uses no Bun or DOM APIs.

/** One model call, as the rule sees it. */
export type Call = {
  /** When the call came, in ms. */
  time: number;
  /** The tokens sent: fresh input + cache read + cache write. */
  prompt: number;
  /** The tokens read from the cache. */
  read: number;
  /**
   * How long the cache lives, in seconds, as the call's writes asked for
   * it, or null when unknown. A conversation keeps the last life that one of
   * its calls named, so for the call before, pass that life (see `miss`).
   */
  life: number | null;
};

export type Cause = "pause" | "branch" | "unexplained";

export type Miss = {
  /** The tokens the call could have read but did not. */
  lost: number;
  cause: Cause;
  /** Seconds since the call before. */
  gap: number;
  /** The cache's life that the rule assumed, in seconds, or null when unknown (5 minutes then). */
  life: number | null;
};

/** The cache's life when no call named one. */
const DEFAULT_LIFE = 300;
/**
 * Fewer lost tokens are noise of the providers' caches, such as Codex's
 * 128-token cache blocks: a miss loses at least 1,024 tokens and 5% of its
 * possible read. A real miss, after a pause or at a branch's start, loses
 * nearly all of it.
 */
const MIN_LOST = 1024;
const MIN_LOST_SHARE = 0.05;

/**
 * The miss of `call` against the call before it, or null when it read all
 * it could. `previous.life` is the life that the conversation last named, at
 * or before the previous call. `branch` says that `call` is a branch's
 * first call and `previous` the last call of the history its fork copied.
 */
export function miss(previous: Call, call: Call, branch = false): Miss | null {
  // A prompt that shrank this much was compacted or rewound.
  if (call.prompt < 0.8 * previous.prompt) return null;
  const possible = Math.min(previous.prompt, call.prompt);
  const lost = possible - call.read;
  if (lost < Math.max(MIN_LOST, MIN_LOST_SHARE * possible)) return null;
  const gap = Math.max(0, (call.time - previous.time) / 1000);
  const life = previous.life;
  const cause: Cause = branch
    ? "branch"
    : gap > (life ?? DEFAULT_LIFE)
      ? "pause"
      : "unexplained";
  return { lost, cause, gap, life };
}

/**
 * The cache's life that a Claude usage object asked for, in seconds, or
 * null when the call wrote nothing. Works on transcript lines and on the
 * SDK's messages alike.
 */
export function claudeLife(
  usage:
    | {
        cache_creation?: {
          ephemeral_1h_input_tokens?: number;
          ephemeral_5m_input_tokens?: number;
        } | null;
      }
    | null
    | undefined,
): number | null {
  const c = usage?.cache_creation;
  if ((c?.ephemeral_1h_input_tokens ?? 0) > 0) return 3600;
  if ((c?.ephemeral_5m_input_tokens ?? 0) > 0) return 300;
  return null;
}

/**
 * What `lost` tokens cost in dollars, with prices in dollars per million
 * tokens: writing them again over reading them when the call wrote to the
 * cache, else reading them fresh over reading them from the cache.
 * lessismore: the price list's cache-write price is the 5-minute one, so
 * 1-hour writes (twice the input price, not 1.25 times) count too low.
 * Revisit when the price list carries a 1-hour write price.
 */
export function lostCost(
  lost: number,
  wrote: boolean,
  price: { input: number; cacheRead: number; cacheWrite: number },
): number {
  const each = (wrote ? price.cacheWrite : price.input) - price.cacheRead;
  return (lost * each) / 1e6;
}
