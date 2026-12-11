// Prompt cache keep-warm rules (BRIEF.org, "Keep cache warm"): shared by
// the runner, the server, the pages, and the CLI. No Bun or DOM APIs.
//
// Only Claude Code agents support keep-warm (plus the fake harness in tests):
// Claude's 1-hour cache has a reliable sliding TTL (~99% hit rate inside 55m)
// and a 37-73x write-to-read ratio, whereas implicit caches on Codex and
// Antigravity evict probabilistically and Pi warms its own cache.

import { parseBy } from "./waits.ts";

/** Persisted keep-warm schedule on an agent's record. */
export interface KeepWarm {
  /** Deadline (ms since epoch): stop refreshing once the cache covers this time or once `until` passes. */
  until: number;
  /** How many keep-warm refreshes succeeded since keep-warm was turned on. */
  pings: number;
  /** When the last keep-warm refresh ran (ms since epoch), or absent before the first. */
  lastAt?: number;
}

/** The prompt cache call fields needed to compute refresh timing and estimates. */
export interface KeepWarmCache {
  at: number;
  prompt: number;
  read: number;
  life: number | null;
  estimated?: boolean;
}

/** Maximum keep-warm horizon (24 hours) so a typo cannot ping indefinitely. */
export const MAX_KEEP_WARM_MS = 24 * 3_600_000;

/** Quick-pick duration presets offered in the Keep cache warm dialog. */
export const KEEP_WARM_PRESETS = ["2h", "4h", "8h", "12h"] as const;

/** Default pre-filled duration in the Keep cache warm dialog. */
export const DEFAULT_KEEP_WARM_DURATION = "4h";

/** Message shown when keep-warm is invoked on a harness that does not support it. */
export const UNSUPPORTED_KEEP_WARM =
  "Keep cache warm is only supported for Claude Code agents";

/** The prompt sent via Claude's `/btw` side question to refresh the prompt cache. */
export const KEEP_WARM_PROMPT = "Cache keep-warm ping. Reply with ok.";

/** Whether the harness supports keeping its prompt cache warm. */
export function canKeepWarm(harness: string | null | undefined): boolean {
  return harness === "claude" || harness === "fake";
}

/**
 * How far before cache expiry (in ms) the runner sends a keep-warm refresh:
 * 5 minutes before expiry for a 1-hour cache, or 15% of the cache life for
 * shorter caches (such as 45s on a 5-minute cache, or 150ms on a 1s test cache).
 */
export function keepWarmLeadMs(lifeSeconds: number): number {
  const lifeMs = lifeSeconds * 1000;
  return Math.min(5 * 60_000, Math.max(1, Math.floor(lifeMs * 0.15)));
}

/**
 * When the next keep-warm refresh should fire (ms since epoch), or null when
 * no refresh is needed (the cache already covers `keepWarm.until`, the cache
 * has no known lifetime, or the deadline passed).
 */
export function nextKeepWarmPingAt(
  cache: KeepWarmCache | undefined,
  keepWarm: KeepWarm | undefined,
  now: number,
): number | null {
  if (!cache || cache.life === null || !keepWarm) return null;
  if (keepWarm.until <= now) return null;
  const expiry = cache.at + cache.life * 1000;
  if (expiry >= keepWarm.until) return null;
  return Math.max(now, expiry - keepWarmLeadMs(cache.life));
}

/** Whether a keep-warm schedule is still active at `now`. */
export function isKeepingWarm(
  keepWarm: KeepWarm | undefined,
  now: number,
): keepWarm is KeepWarm {
  return keepWarm !== undefined && keepWarm.until > now;
}

/**
 * Parses a keep-warm duration or clock deadline (such as `2h`, `90m`, `1h30m`,
 * `18:00`, or `2026-12-12 09:00`) into an epoch deadline in ms, capped at
 * `MAX_KEEP_WARM_MS`.
 */
export function parseKeepWarmUntil(
  text: string,
  now: number,
): { until: number } | { error: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      error: "Give a duration (such as 2h, 4h, 90m) or a time (such as 18:00)",
    };
  }
  let until: number;
  try {
    until = parseBy(trimmed, now);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { error: msg.replace(/^--by\s+/, "") };
  }
  if (until - now > MAX_KEEP_WARM_MS) {
    return { error: "Keep cache warm can be set for at most 24 hours at once" };
  }
  return { until };
}

/**
 * Estimates how many keep-warm refreshes are needed between `cache` and
 * `until`, and their approximate API cost compared to one cold miss when a
 * price is available.
 */
export function keepWarmEstimate(
  cache: KeepWarmCache,
  until: number,
  now: number,
  price: {
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
  } | null,
): { pings: number; pingUsd: number | null; coldUsd: number | null } {
  if (cache.life === null || cache.life <= 0) {
    return { pings: 0, pingUsd: null, coldUsd: null };
  }
  const lifeMs = cache.life * 1000;
  const stepMs = Math.max(1, lifeMs - keepWarmLeadMs(cache.life));
  let expiry = cache.at + lifeMs;
  let pings = 0;
  // Walk forward by the actual refresh cadence until the cache covers `until`.
  while (expiry < until && pings < 200) {
    const fireAt = Math.max(now, expiry - keepWarmLeadMs(cache.life));
    pings += 1;
    expiry = fireAt + lifeMs;
    if (fireAt + stepMs <= fireAt) break;
  }
  if (!price) return { pings, pingUsd: null, coldUsd: null };
  // A 1h Claude write costs 2x input (not the 1.25x 5m write in the price list).
  const writePrice = cache.life >= 3600 ? price.input * 2 : price.cacheWrite;
  const coldUsd =
    (cache.prompt * Math.max(0, writePrice - price.cacheRead)) / 1e6;
  // Each /btw ping reads the cached prefix and sends ~450 uncached prompt tokens + ~10 output tokens.
  const perPingUsd =
    (cache.prompt * price.cacheRead + 450 * price.input + 10 * price.output) /
    1e6;
  return { pings, pingUsd: pings * perPingUsd, coldUsd };
}

/** Short remaining duration for mode-line and overview displays, such as "45m" or "3h 40m". */
export function formatKeepWarmLeft(ms: number): string {
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}
