// The quota's history, for the forecast (BRIEF.org, "The forecast"). After
// each fetch, the server adds a sample of each pool window: the pool's mean
// and the use since the sample before, which it takes from each account's
// last numbers. It keeps 5 weeks of samples in quota-history.json in the
// state folder, every sample of the last 2 days and one an hour before
// them, and derives from them what each answer carries: the pace of the
// last 24 hours, the pace of a usual week, and the mean so far. While a
// window's history is shorter than a week, the seed (quota-seed.ts) puts
// estimates from the transcripts before its first sample, once a run.

import {
  forecastAccounts,
  hourOfWeek,
  type QuotaJson,
  type WindowHistory,
  windowSpan,
} from "../view/quota.ts";
import { estimate, SEED_MS, SEED_VERSION, type Spend } from "./quota-seed.ts";
import { loadJson } from "./saved.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** How long the history keeps its samples, which is as far as the seed reaches. */
const KEEP_MS = SEED_MS;
/** Samples older than this merge into one an hour. */
const FINE_MS = 2 * DAY;

/** A sample of a pool's window: when, the pool's mean then, and the use since the sample before, in accounts, or null when no account had numbers before. */
export type Sample = [at: number, used: number, gain: number | null];

export interface SavedHistory {
  /** Each account's last numbers of each window, by "<account id> <window>": its use, up to 1, and its reset. */
  last: Record<string, [used: number, resetAt: number]>;
  /** Each pool window's samples, by "<provider> <window>", oldest first. */
  samples: Record<string, Sample[]>;
  /** For each pool window that the seed reached: the time before which its samples are estimates, or 0 when it made none. */
  estimated: Record<string, number>;
  /** The version of the seed that made the estimates (SEED_VERSION), 0 before any. */
  seed: number;
}

export function quotaHistoryFile(stateDir: string): string {
  return `${stateDir}/quota-history.json`;
}

const isNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The saved history, without the entries of the wrong shape that a hand edit can leave. */
export function loadQuotaHistory(file: string): Promise<SavedHistory> {
  const empty = { last: {}, samples: {}, estimated: {}, seed: 0 };
  return loadJson(file, empty, (data) => {
    if (!isObject(data) || !isObject(data.last) || !isObject(data.samples))
      throw new Error("not a quota history");
    const last = Object.entries(data.last).filter(
      (e): e is [string, [number, number]] =>
        Array.isArray(e[1]) &&
        e[1].length === 2 &&
        isNumber(e[1][0]) &&
        isNumber(e[1][1]),
    );
    const samples = Object.entries(data.samples).map(
      ([key, list]): [string, Sample[]] => [
        key,
        (Array.isArray(list) ? list : []).filter(
          (s): s is Sample =>
            Array.isArray(s) &&
            s.length === 3 &&
            isNumber(s[0]) &&
            isNumber(s[1]) &&
            (s[2] === null || isNumber(s[2])),
        ),
      ],
    );
    // A history from before the seed has none.
    const estimated = Object.entries(
      isObject(data.estimated) ? data.estimated : {},
    ).filter((e): e is [string, number] => isNumber(e[1]));
    return {
      last: Object.fromEntries(last),
      samples: Object.fromEntries(samples),
      estimated: Object.fromEntries(estimated),
      // The first seed wrote no version.
      seed: isNumber(data.seed) ? data.seed : estimated.length ? 1 : 0,
    };
  });
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;

export class QuotaHistory {
  /** The seed runs once a run of the server. */
  private seeded = false;

  constructor(
    private data: SavedHistory,
    private readonly save: () => void = () => {},
    /** The spends of the last weeks, for the seed; without it, no seed runs. */
    private readonly spends?: () => Promise<Spend[]>,
  ) {}

  saved(): SavedHistory {
    return this.data;
  }

  /** Adds a sample of each window of the answer's pools, and returns what the history says of each then. */
  add(quota: Omit<QuotaJson, "history">): WindowHistory[] {
    const now = quota.fetchedAt;
    const last: SavedHistory["last"] = {};
    for (const pool of quota.pools)
      for (const w of pool.windows) {
        const accounts = forecastAccounts(
          quota.accounts,
          pool.provider,
          w.name,
          now,
        );
        if (!accounts.length) continue;
        // An account's use since its last numbers: all of it after a reset.
        let gain: number | null = null;
        for (const a of accounts) {
          const key = `${a.id} ${w.name}`;
          const before = this.data.last[key];
          if (before)
            gain =
              (gain ?? 0) +
              (now >= before[1] ? a.used : Math.max(0, a.used - before[0]));
          last[key] = [a.used, a.resetAt];
        }
        const used =
          accounts.reduce((sum, a) => sum + a.used, 0) / accounts.length;
        const key = `${pool.provider} ${w.name}`;
        this.data.samples[key] = [
          ...(this.data.samples[key] ?? []),
          [now, round(used), gain === null ? null : round(gain)],
        ];
      }
    this.data.last = last;
    for (const [key, samples] of Object.entries(this.data.samples)) {
      const kept = thin(samples, now);
      if (kept.length) this.data.samples[key] = kept;
      else {
        delete this.data.samples[key];
        delete this.data.estimated[key];
      }
    }
    this.save();
    return this.summaries(quota);
  }

  /**
   * Puts the seed's estimates before the first sample of each window of the
   * answer whose history is shorter than a week and that no seed reached,
   * once a run. Resolves to whether it ran.
   */
  async seed(quota: Omit<QuotaJson, "history">): Promise<boolean> {
    const now = quota.fetchedAt;
    const keys = quota.pools.flatMap((pool) =>
      pool.windows.map((w) => `${pool.provider} ${w.name}`),
    );
    if (this.seeded || !this.spends) return false;
    if (this.data.seed < SEED_VERSION) this.dropEstimates();
    const short = keys.filter(
      (key) =>
        !(key in this.data.estimated) &&
        now - (this.data.samples[key]?.[0]?.[0] ?? now) < 7 * DAY,
    );
    if (!short.length) return false;
    this.seeded = true;
    const spends = await this.spends();
    // The samples may have grown while the spends were read.
    const ends = Object.fromEntries(
      short.map((key) => [key, this.data.samples[key]?.[0]?.[0] ?? now]),
    );
    const estimates = estimate(quota, spends, now, ends);
    for (const key of short) {
      const made = estimates[key] ?? [];
      this.data.samples[key] = [...made, ...(this.data.samples[key] ?? [])];
      this.data.estimated[key] = made.length ? (ends[key] ?? now) : 0;
    }
    this.save();
    return true;
  }

  /** Drops the estimates of an older seed, so that the seed runs again, and keeps the measured samples. */
  private dropEstimates(): void {
    for (const [key, until] of Object.entries(this.data.estimated)) {
      const kept = (this.data.samples[key] ?? []).filter(([t]) => t >= until);
      if (kept.length) this.data.samples[key] = kept;
      else delete this.data.samples[key];
    }
    this.data.estimated = {};
    this.data.seed = SEED_VERSION;
  }

  /** What the history says of each window of the answer's pools, at its fetch. */
  summaries(quota: Omit<QuotaJson, "history">): WindowHistory[] {
    return quota.pools.flatMap((pool) =>
      pool.windows.map((w) => {
        const key = `${pool.provider} ${w.name}`;
        return summary(
          pool.provider,
          w.name,
          this.data.samples[key] ?? [],
          quota.fetchedAt,
          this.data.estimated[key] || null,
        );
      }),
    );
  }
}

/** The samples of the last 5 weeks, with those before the last 2 days merged into one an hour: the newer time and mean, and the use of both. */
function thin(samples: Sample[], now: number): Sample[] {
  const kept: Sample[] = [];
  for (const s of samples) {
    if (s[0] < now - KEEP_MS) continue;
    const before = kept[kept.length - 1];
    if (
      before &&
      s[0] < now - FINE_MS &&
      Math.floor(before[0] / HOUR) === Math.floor(s[0] / HOUR)
    )
      kept[kept.length - 1] = [
        s[0],
        s[1],
        before[2] === null || s[2] === null ? null : round(before[2] + s[2]),
      ];
    else kept.push(s);
  }
  return kept;
}

/**
 * What a window's samples say at `now`. The use of a sample spreads evenly
 * over the time since the sample before, also over hours without an open
 * page, since the use only grows within a window.
 */
export function summary(
  provider: string,
  name: string,
  samples: Sample[],
  now: number,
  estimatedUntil: number | null = null,
): WindowHistory {
  const weekly = (windowSpan(name) ?? 0) > DAY;
  const spans: { from: number; to: number; gain: number }[] = [];
  for (let k = 1; k < samples.length; k++) {
    const [from] = samples[k - 1] as Sample;
    const [to, , gain] = samples[k] as Sample;
    if (gain !== null && to > from) spans.push({ from, to, gain });
  }
  const first = samples[0]?.[0] ?? now;

  // The last 24 hours, or the last hour for a window of 5 hours.
  const recentMs = weekly ? DAY : HOUR;
  let recent: number | null = null;
  if (now - first >= recentMs) {
    let use = 0;
    let covered = 0;
    for (const s of spans) {
      const part = Math.min(s.to, now) - Math.max(s.from, now - recentMs);
      if (part <= 0) continue;
      use += (s.gain * part) / (s.to - s.from);
      covered += part;
    }
    if (covered) recent = round(use / (covered / HOUR));
  }

  // A usual week: the use at each hour of the week, over the hours covered.
  let usual: number[] | null = null;
  if (now - first >= 7 * DAY) {
    const use = new Array<number>(168).fill(0);
    const covered = new Array<number>(168).fill(0);
    for (const s of spans)
      for (let t = s.from; t < s.to; ) {
        const next = Math.min(s.to, (Math.floor(t / HOUR) + 1) * HOUR);
        const h = hourOfWeek(t);
        use[h] = (use[h] ?? 0) + (s.gain * (next - t)) / (s.to - s.from);
        covered[h] = (covered[h] ?? 0) + (next - t) / HOUR;
        t = next;
      }
    usual = use.map((u, h) => (covered[h] ? round(u / (covered[h] ?? 1)) : 0));
  }

  // The mean so far, as far back as the quota page's time axis reaches: one
  // a hour for a weekly window, one per 5 minutes for a window of 5 hours.
  const since = now - (weekly ? 8 * DAY : DAY);
  const unit = weekly ? HOUR : 5 * 60_000;
  const past: [number, number][] = [];
  for (const [at, used] of samples) {
    if (at < since) continue;
    const before = past[past.length - 1];
    if (before && Math.floor(before[0] / unit) === Math.floor(at / unit))
      continue;
    past.push([at, used]);
  }
  return { provider, name, recent, usual, past, estimatedUntil };
}
