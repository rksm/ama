// The seed of the quota's history (BRIEF.org, "The forecast"): while a
// window's history is shorter than a week, the server estimates the weeks
// before it from the transcripts, so the last 24 hours, a usual week, and
// the mean so far show at once. It counts every model call of Claude Code
// and Codex in their default folders on each machine (src/conversation/
// usage.ts), and the turns that the stats page reads for the other
// harnesses. A pool window's use is its calls' tokens, weighed by the API
// prices' ratios, times a rate that makes its accounts' current windows
// come out at their use now. The transcripts do not say which account
// served a call, so each account takes an even share.

import { onMachine } from "../conversation/query.ts";
import { NoAnswer } from "../conversation/read.ts";
import {
  CALL_BUCKET_MS,
  CALLS_TIMEOUT_MS,
  type Call,
  readCalls,
} from "../conversation/usage.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  forecastAccounts,
  modelPool,
  poolUsage,
  type QuotaJson,
  weightOf,
  windowBinds,
  windowSpan,
} from "../view/quota.ts";
import type { Target } from "./machine.ts";
import type { Sample } from "./quota-history.ts";
import type { Stats } from "./stats.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** How far back the seed reaches: as long as the history keeps its samples. */
export const SEED_MS = 35 * DAY;
/** The buckets in which the seed sums the calls. */
const BUCKET_MS = CALL_BUCKET_MS;
/**
 * The seed's version. A history whose estimates came from an older one
 * drops them and seeds again, once. 2: reads the machines side by side,
 * with time enough for agent-1 and the Macs, where 1 read only storm.
 * v3 deduplicates Codex calls and subtracts cache writes from fresh input.
 */
export const SEED_VERSION = 3;

/** A model call or a turn, for the pool that served it. */
export interface Spend {
  provider: string;
  /** An Antigravity group, such as "gemini", or null. */
  group: string | null;
  model: string;
  at: number;
  /** Its tokens, weighed by weightOf. */
  weight: number;
}

/** Reads a machine's model calls, as readCalls does. Tests pass a stand-in, so that no check reads Robert's transcripts. */
export type ReadCalls = (ssh: Target["ssh"], days: number) => Promise<Call[]>;

export { weightOf };

/** Reads a machine's 5-minute token sums on its machine (or directly for this machine). */
export function readMachineCalls(
  ssh: Target["ssh"],
  days: number,
): Promise<Call[]> {
  return onMachine(
    ssh,
    "quota-seed",
    { days },
    () => readCalls(null, days),
    undefined,
    CALLS_TIMEOUT_MS,
  );
}

/**
 * The spends of the last weeks: each machine's calls, and the stats' turns
 * of the harnesses that the calls do not cover. A machine in `offline`,
 * which the dashboard knows is offline, gets no read. On it, and on a
 * machine whose calls could not be read, the stats' Claude Code and Codex
 * turns stand in.
 */
export async function readSpends(
  stats: Stats,
  targets: Target[],
  read: ReadCalls = readMachineCalls,
  offline: ReadonlySet<string> = new Set(),
): Promise<Spend[]> {
  await stats.refresh();
  const spends: Spend[] = [];
  const push = (harness: string, model: string, at: number, weight: number) => {
    // Antigravity serves Gemini models from one group of its own, and the
    // others from its group of Claude and GPT models.
    const pool =
      harness === "antigravity"
        ? {
            provider: "antigravity",
            group: model.startsWith("gemini") ? "gemini" : "claude",
          }
        : modelPool(model);
    if (pool && weight > 0) spends.push({ ...pool, model, at, weight });
  };
  const readOn = new Set<string>();
  await Promise.all(
    targets
      .filter((target) => !offline.has(target.id))
      .map(async (target) => {
        try {
          for (const call of await read(target.ssh, SEED_MS / DAY))
            push(call.harness, call.model, call.at, weightOf(call));
          readOn.add(target.id);
        } catch (err) {
          // A machine that sleeps or went away is no error: its turns stand in.
          if (err instanceof NoAnswer)
            console.warn(
              `ama: ${target.label} did not answer the quota's seed: ${errorMessage(err)}`,
            );
          else
            console.error(
              `ama: the quota's seed could not read ${target.label}: ${errorMessage(err)}`,
            );
        }
      }),
  );
  for (const [key, scan] of Object.entries(stats.saved())) {
    const [machine = "", harness = ""] = key.split("|");
    if ((harness === "claude" || harness === "codex") && readOn.has(machine))
      continue;
    for (const turn of scan.fold.turns)
      if (turn.model) push(harness, turn.model, turn.at, weightOf(turn));
  }
  return spends;
}

/** The sum of the spends from `since` on, up to each time: the use between two times is a difference. */
function cumulative(
  spends: Spend[],
  since: number,
  now: number,
): (t: number) => number {
  const n = Math.ceil((now - since) / BUCKET_MS) + 1;
  const sums = new Float64Array(n + 1);
  for (const s of spends) {
    const i = Math.floor((s.at - since) / BUCKET_MS);
    if (i >= 0 && i < n) sums[i + 1] = (sums[i + 1] ?? 0) + s.weight;
  }
  for (let i = 1; i <= n; i++) sums[i] = (sums[i] ?? 0) + (sums[i - 1] ?? 0);
  return (t) => {
    const x = Math.min(n, Math.max(0, (t - since) / BUCKET_MS));
    const i = Math.floor(x);
    const low = sums[i] ?? 0;
    return low + ((sums[i + 1] ?? low) - low) * (x - i);
  };
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * Calibrates each pool window's conversion rate from token weight (weightOf)
 * to base plan units, using the spends in
 * the accounts' current windows. Keys are "<provider> <window>".
 */
export function calibrateRates(
  quota: Omit<QuotaJson, "history">,
  spends: Spend[],
  now: number,
): Record<string, number> {
  const since = now - SEED_MS;
  const rates: Record<string, number> = {};
  for (const pool of quota.pools)
    for (const w of pool.windows) {
      const fit = fitWindow(quota, pool.provider, w.name, spends, since, now);
      if (fit) rates[`${pool.provider} ${w.name}`] = fit.rate;
    }
  return rates;
}

function fitWindow(
  quota: Omit<QuotaJson, "history">,
  provider: string,
  name: string,
  spends: Spend[],
  since: number,
  now: number,
) {
  const span = windowSpan(name);
  const accounts = forecastAccounts(quota.accounts, provider, name, now);
  const own = spends.filter(
    (s) =>
      s.provider === provider &&
      s.at >= since &&
      windowBinds(name, s.model, s.group),
  );
  if (!span || !accounts.length || !own.length) return null;
  const n = accounts.length;
  const sum = cumulative(own, since, now);
  const spent = (from: number, to: number) => sum(to) - sum(from);
  // The rate, in base plan units per weight, at which the spends of the
  // accounts' current windows come to their use now.
  const used = accounts.reduce((total, a) => total + a.used * a.units, 0);
  const current =
    accounts.reduce((total, a) => total + spent(a.resetAt - span, now), 0) / n;
  if (used < 0.005 || current <= 0) return null;
  return { span, accounts, own, spent, rate: used / current };
}

/**
 * The estimated samples of each pool window, one an hour from its first
 * spend up to `ends[key]`, its first measured sample. A window whose
 * accounts used nothing, or whose current windows hold no spend, gets none.
 * A weekly window resets at its account's reset, a week apart; a window of
 * 5 hours starts with a request, so its estimate counts the last 5 hours.
 */
export function estimate(
  quota: Omit<QuotaJson, "history">,
  spends: Spend[],
  now: number,
  ends: Record<string, number>,
): Record<string, Sample[]> {
  const since = now - SEED_MS;
  const estimates: Record<string, Sample[]> = {};
  for (const pool of quota.pools)
    for (const w of pool.windows) {
      const key = `${pool.provider} ${w.name}`;
      const fit = fitWindow(quota, pool.provider, w.name, spends, since, now);
      if (!fit) continue;
      const { span, accounts, own, spent, rate } = fit;
      const n = accounts.length;
      const samples: Sample[] = [];
      const first = Math.min(...own.map((s) => s.at));
      const end = ends[key] ?? now;
      for (let t = Math.ceil(first / HOUR) * HOUR; t < end; t += HOUR) {
        const mean = poolUsage(
          accounts.map((a) => {
            const from =
              span > DAY
                ? a.resetAt - span * Math.ceil((a.resetAt - t) / span)
                : t - span;
            return {
              units: a.units,
              used: ((rate / n) * spent(from, t)) / a.units,
            };
          }),
        );
        samples.push([
          t,
          round(mean),
          samples.length ? round(rate * spent(t - HOUR, t)) : null,
        ]);
      }
      if (samples.length) estimates[key] = samples;
    }
  return estimates;
}
