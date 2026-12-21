// Prompt cache keep-warm rules (BRIEF.org, "Keep cache warm"): shared by
// the runner, the server, the pages, and the CLI. No Bun or DOM APIs.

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

export const MAX_KEEP_WARM_MS = 24 * 3_600_000;
export const CODEX_MAX_KEEP_WARM_MS = 4 * 3_600_000;
export const KEEP_WARM_SKEW_MS = 60_000;
export const KEEP_WARM_PRESETS = ["2h", "4h", "8h", "12h"] as const;
export const CODEX_KEEP_WARM_PRESETS = ["1h", "2h", "3h", "4h"] as const;
export const DEFAULT_KEEP_WARM_DURATION = "4h";

// Astra hit at 60-minute gaps and missed at 65. Schedule inside that window
// even though the dashboard estimates a two-hour ceiling for these models.
export const CODEX_KEEP_WARM_WINDOW_MS = 55 * 60_000;
export const CODEX_KEEP_WARM_STEP_MS = 50 * 60_000;
export const KEEP_WARM_PROMPT = "Cache keep-warm ping. Reply with ok.";
export const CODEX_KEEP_WARM_PROMPT =
  "Cache keep-warm ping. Reply with ok. Do not use tools.";

export const UNSUPPORTED_KEEP_WARM =
  "Keep cache warm is only supported for Claude Code and Codex (GPT-6 Astra) agents";
export const UNSUPPORTED_CODEX_KEEP_WARM =
  "Keep cache warm on Codex is only supported for GPT-6 Astra models";

const ASTRA_MODELS = new Set(["gpt-6-astra", "gpt-6.2-astra", "gpt-6.3-astra"]);

export function isCodexKeepWarmModel(
  model: string | null | undefined,
): boolean {
  return (
    !!model &&
    ASTRA_MODELS.has(model.replace(/^openai\//, "").replace(/-fast$/, ""))
  );
}

export function canKeepWarm(
  harness: string | null | undefined,
  model?: string | null,
): boolean {
  return (
    harness === "claude" ||
    harness === "fake" ||
    (harness === "codex" && isCodexKeepWarmModel(model))
  );
}

export function keepWarmUnsupportedReason(
  harness: string | null | undefined,
  model?: string | null,
): string | null {
  if (canKeepWarm(harness, model)) return null;
  return harness === "codex"
    ? UNSUPPORTED_CODEX_KEEP_WARM
    : UNSUPPORTED_KEEP_WARM;
}

export function maxKeepWarmMs(harness?: string | null): number {
  return harness === "codex" ? CODEX_MAX_KEEP_WARM_MS : MAX_KEEP_WARM_MS;
}

/** A deadline from another machine may be slightly ahead of our clock. */
export function clampKeepWarmUntil(
  until: number,
  now: number,
  harness?: string | null,
): number | null {
  const max = maxKeepWarmMs(harness);
  if (until - now > max + KEEP_WARM_SKEW_MS) return null;
  return Math.min(until, now + max);
}

export function keepWarmPresets(harness?: string | null) {
  return harness === "codex" ? CODEX_KEEP_WARM_PRESETS : KEEP_WARM_PRESETS;
}

export function keepWarmLimitError(
  harness?: string | null,
  action = "keep-warm",
): string {
  const where = harness === "codex" ? " on Codex" : "";
  return `${action}${where} can be set for at most ${maxKeepWarmMs(harness) / 3_600_000} hours at once`;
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

function cadence(life: number | null, harness?: string | null) {
  if (life === null || life <= 0) return null;
  if (harness === "codex") {
    return {
      windowMs: CODEX_KEEP_WARM_WINDOW_MS,
      stepMs: CODEX_KEEP_WARM_STEP_MS,
    };
  }
  const windowMs = life * 1000;
  return { windowMs, stepMs: windowMs - keepWarmLeadMs(life) };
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
  harness?: string | null,
): number | null {
  if (!cache || !keepWarm || keepWarm.until <= now) return null;
  const timing = cadence(cache.life, harness);
  if (!timing || cache.at + timing.windowMs >= keepWarm.until) return null;
  return Math.max(now, cache.at + timing.stepMs);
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
 * `18:00`, or `2026-12-12 09:00`) into an epoch deadline in ms, capped by harness.
 */
export function parseKeepWarmUntil(
  text: string,
  now: number,
  harness?: string | null,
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
  if (until - now > maxKeepWarmMs(harness)) {
    return { error: keepWarmLimitError(harness, "Keep cache warm") };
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
  harness?: string | null,
): { pings: number; pingUsd: number | null; coldUsd: number | null } {
  const timing = cadence(cache.life, harness);
  if (!timing) return { pings: 0, pingUsd: null, coldUsd: null };
  let at = cache.at;
  let pings = 0;
  while (at + timing.windowMs < until && pings < 200) {
    at = Math.max(now, at + timing.stepMs);
    pings += 1;
  }
  if (!price) return { pings, pingUsd: null, coldUsd: null };
  // Codex pays the input rate on a miss. Claude's 1h write costs 2x input.
  const codex = harness === "codex";
  const coldPrice = codex
    ? price.input
    : timing.windowMs >= 3_600_000
      ? price.input * 2
      : price.cacheWrite;
  const coldUsd =
    (cache.prompt * Math.max(0, coldPrice - price.cacheRead)) / 1e6;
  // thread/sample and /btw add different amounts of uncached input and output.
  const perPingUsd =
    (cache.prompt * price.cacheRead +
      (codex ? 30 : 450) * price.input +
      (codex ? 5 : 10) * price.output) /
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
