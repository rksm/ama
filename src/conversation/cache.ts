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
   * Cache lifetime in seconds at the time of this call, as reported by the
   * provider or estimated from the model's cache hits, or null if unknown.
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
 * Empirical prompt-cache lifetimes in seconds for Antigravity model families
 * (keyed by family name without effort suffix). Gemini's implicit cache reports
 * no TTL over ACP or in `transcript_full.jsonl` (docs/antigravity/SHORTCOMINGS.org,
 * item 14).
 *
 * Re-measure from local transcripts and print an updated table with:
 *   just agy-cache-life
 */
export const ANTIGRAVITY_CACHE_LIFE: Readonly<Record<string, number>> = {
  // 2026-12-07 on storm (n=1,976 pauses): 84% hit in 15–60m (up to 56.1m), 0/53 past 60m.
  "gemini-4-neon": 3600,
  // 2026-12-07 on storm (n=70 pauses): 88% hit in 3–10m (up to 38.1m), 2/22 past 10m.
  "gemini-4-hydrogen": 600,
};

/**
 * Empirical prompt-cache lifetime in seconds for an Antigravity model ID (with
 * or without an effort suffix such as `-xhigh`), or null when that family has
 * no clear measured ceiling.
 */
export function antigravityLife(
  model: string | null | undefined,
): number | null {
  if (!model) return null;
  const base = model.replace(/-(?:low|medium|high|xhigh|max)$/, "");
  return Object.hasOwn(ANTIGRAVITY_CACHE_LIFE, base)
    ? (ANTIGRAVITY_CACHE_LIFE[base] ?? null)
    : null;
}

/**
 * Empirical prompt-cache lifetimes in seconds for Codex models on ChatGPT
 * OAuth (`chatgpt.com/backend-api/codex/responses`). The OAuth backend reports
 * `prompt_cache_retention: "24h"` as an upper bound and zeroes out
 * `cache_write_tokens_details`, while real caches decay over 30m–3h depending
 * on model family.
 *
 * Re-measure from local rollouts and print an updated table with:
 *   just codex-cache-life
 */
export const CODEX_CACHE_LIFE: Readonly<Record<string, number>> = {
  // 2026-12-12 on storm (4,183 sessions):
  // gpt-6-astra (n=1,797): 84–96% hit up to 2h, 67% 2–3h, 33% 3–4h, 2% 4h+.
  "gpt-6-astra": 7200,
  // gpt-6.2-astra (n=341): 85–100% up to 1h, 75% 1–3h, 0% 4h+.
  "gpt-6.2-astra": 7200,
  // gpt-6.3-astra (n=34 so far): 100% up to 30m; same Astra family + 24h OAuth retention.
  "gpt-6.3-astra": 7200,
  // gpt-6-sol (n=58): 80–100% up to 1h, 50% 60–90m.
  "gpt-6-sol": 3600,
  // gpt-6.1-sol (n=415): 93–100% up to 1h, 50% 60–90m, 0% 4h+.
  "gpt-6.1-sol": 3600,
  // gpt-6.2-sol (n=109): 100% up to 15m and 30–60m, 0% 3h+.
  "gpt-6.2-sol": 3600,
  // gpt-6-luna (n=22): 100% up to 30m, 0/7 past 30m.
  "gpt-6-luna": 1800,
  // gpt-5.6-sol (n=2,698): 84–97% up to 30m, 50% 30–60m, 24% 60–90m, 0% 2h+.
  "gpt-5.6-sol": 1800,
};

/**
 * Empirical prompt-cache lifetime in seconds for a Codex model ID (with or
 * without an `openai/` prefix or `-fast` suffix), or null when that model has
 * no clear measured ceiling.
 */
export function codexLife(model: string | null | undefined): number | null {
  if (!model) return null;
  const base = model.replace(/^openai\//, "").replace(/-fast$/, "");
  return Object.hasOwn(CODEX_CACHE_LIFE, base)
    ? (CODEX_CACHE_LIFE[base] ?? null)
    : null;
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
