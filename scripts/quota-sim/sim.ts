// A Monte Carlo world of CLIProxyAPI routing one pool of accounts, for
// comparing quota routing policies. A policy sees the pool as the same
// QuotaAccount objects that ama's server builds, so ama's own policy
// (src/view/quota-policy.ts) runs unchanged.
//
// The world models:
// - 2 to 6 accounts, with fixed or on-use weekly clocks and even, clustered,
//   random, or asymmetric reset phases
// - a 5h window at ~8% of the weekly cap, and the proxy's 429 cooldowns
// - Codex's credits: at 100% weekly it spends credits instead of a 429
// - a diurnal, bursty load: day-to-day swings, bursts of workers, and
//   heavy-tailed conversations
// - the proxy's routing: 24h session affinity outranks priority, the highest
//   priority tier takes new sessions and failovers, smooth round-robin inside
//   a tier, which bound requests charge too, and restarts that drop affinity
// - the prompt cache's rebuild cost when a conversation fails over
// - the policy's polls every `pollMs`, and 60 s after each reset or cooldown end

import type { QuotaAccount } from "../../src/view/quota.ts";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;

/** The world advances in steps of one minute, so a poll can come every minute. */
const STEP = MINUTE;
/** A conversation's turns come 5, 10, or 15 minutes apart. */
const TURN_GAP = 5 * MINUTE;
/** A blocked turn tries again after this long, or gives up with RETRY_GIVE_UP. */
const RETRY_GAP = 5 * MINUTE;
const RETRY_GIVE_UP = 0.25;
/** A conversation's mean cost: 1.2% of one account's week (~15% of its 5h). */
const MEAN_SESSION_COST = 0.012;

/** Robert's Claude use per hour of the day, from quota.json's usual curve, with mean 1. */
const DIURNAL = (() => {
  const raw = [
    0.0823, 0.0563, 0.0042, 0.0016, 0.002, 0.0005, 0.0029, 0.0056, 0.0263,
    0.0809, 0.0916, 0.12, 0.1408, 0.2022, 0.1635, 0.1523, 0.0994, 0.0857,
    0.1095, 0.0756, 0.0699, 0.0743, 0.0321, 0.0495,
  ];
  const mean = raw.reduce((a, b) => a + b, 0) / raw.length;
  return raw.map((v) => v / mean);
})();

export interface Regime {
  name: string;
  accounts: number;
  /** Mean weekly demand as a share of the pool's capacity (0.8 = 80% of N accounts). */
  loadFactor: number;
  /** Sigma of the lognormal day-to-day demand. */
  dayVariance: number;
  /** Chance per busy hour of a burst of 3 to 6 new conversations. */
  burstProbPerHr: number;
  /** Whether the accounts have a 5h window (Claude) or not (Codex here). */
  has5h: boolean;
  /** The 5h cap as a share of the weekly cap. */
  cap5hOf7d: number;
  /** Whether a full week spends credits instead of a 429 (Codex). */
  creditsOverflow: boolean;
  /** "fixed" weekly resets, or "on-use": a week starts at the first request after the last one ended. */
  clockMode: "fixed" | "on-use";
  phaseMode: "even" | "clustered" | "random" | "asymmetric";
  weeks: number;
  /** Weeks at the start that the metrics leave out. */
  warmupWeeks: number;
  affinityTtlMs: number;
  /** Mean proxy restarts per week, each of which drops every session's affinity. */
  restartsPerWeek: number;
}

/** All amounts of work are in account-weeks: 1 is one account's whole weekly cap. */
export interface Metrics {
  servedSubWork: number;
  totalDemand: number;
  /** Share of the demand that found every account cooling. */
  blockedPct: number;
  /** Hours in which every account was cooling. */
  dryoutHours: number;
  creditsBurned: number;
  /** Credits spent while another ready account still had weekly quota. */
  avoidableCredits: number;
  /** Weekly quota that went unused at a reset. */
  expiredQuota: number;
  meanUtilAtReset: number;
  /** Conversations that failed over to another account, so rebuilt their cache. */
  failovers5h: number;
  failovers7d: number;
  cacheOverhead: number;
  /** Priority changes that the proxy would get, per day. */
  patchesPerDay: number;
  /** Mean of the daily largest gap between two weekly resets: 168/N is even, ~168 is clustered. */
  maxResetGapHours: number;
}

/** A policy maps the pool's accounts to their priorities, in the same order. */
export type Policy = (accounts: QuotaAccount[], now: number) => number[];

interface Account {
  id: number;
  used7d: number;
  /** Null while an on-use clock waits for its first request. */
  reset7d: number | null;
  used5h: number;
  reset5h: number | null;
  coolingUntil: number | null;
  priority: number;
}

interface Session {
  /** The account that affinity binds the conversation to, or null. */
  accountId: number | null;
  /** The account that holds the conversation's prompt cache, which a restart does not change. */
  cachedOn: number | null;
  /** The due turn met a block and waits to retry, so its demand counts once. */
  blocked: boolean;
  lastTurnAt: number;
  turnsLeft: number;
  turnCost: number;
  /** The context so far, which a failover must read again without the cache. */
  context: number;
  nextTurnAt: number;
}

/** Mulberry32: a seeded PRNG, so each policy meets the same worlds. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randn(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * rng());
}

function poisson(rng: () => number, lambda: number): number {
  if (lambda <= 0) return 0;
  if (lambda > 20) {
    return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * randn(rng)));
  }
  const limit = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rng();
  } while (p > limit);
  return k - 1;
}

const isReady = (a: Account, now: number) =>
  a.coolingUntil === null || a.coolingUntil <= now;

/** The account as ama's server sees it after a fresh quota fetch. */
function quotaAccount(a: Account, regime: Regime, now: number): QuotaAccount {
  const windows = [
    {
      name: "7d",
      used: a.used7d,
      resetAt: a.reset7d,
      status: null,
      observedAt: now,
    },
  ];
  if (regime.has5h) {
    windows.push({
      name: "5h",
      used: a.used5h,
      resetAt: a.reset5h,
      status: null,
      observedAt: now,
    });
  }
  return {
    id: `account-${a.id}`,
    provider: regime.creditsOverflow ? "codex" : "claude",
    label: `account ${a.id}`,
    plan: null,
    disabled: false,
    coolingUntil:
      a.coolingUntil !== null && a.coolingUntil > now ? a.coolingUntil : null,
    status: "active",
    message: "",
    observedAt: now,
    error: null,
    windows,
    credits: regime.creditsOverflow ? { balance: 100, unlimited: false } : null,
    requests: { success: 0, failed: 0, recent: [] },
    priority: a.priority,
    weight: null,
  };
}

export function runWorld(
  regime: Regime,
  policy: Policy,
  seed: number,
  pollMs: number,
): Metrics {
  // The world's own draws, the same for every policy, and the draws whose
  // count depends on the routing, so the policies' worlds stay paired.
  const world = mulberry32(seed);
  const luck = mulberry32(seed ^ 0x5bd1e995);
  const totalMs = regime.weeks * WEEK;
  const measureStart = regime.warmupWeeks * WEEK;

  const accounts: Account[] = [];
  for (let i = 0; i < regime.accounts; i++) {
    let offset: number;
    if (regime.phaseMode === "even") {
      offset = ((i + 0.5) / regime.accounts) * WEEK;
    } else if (regime.phaseMode === "clustered") {
      // Resets within a 36h band, like Robert's Claude pool.
      offset = 2 * DAY + world() * 36 * HOUR;
    } else if (regime.phaseMode === "asymmetric") {
      offset = ((i + 1) / (regime.accounts + 1)) * WEEK;
    } else {
      offset = world() * WEEK;
    }
    offset = Math.round(offset);
    let used: number;
    if (regime.phaseMode === "asymmetric") {
      // One account near its cap, the others fresh.
      used = i === 0 ? 0.92 : 0.1;
    } else {
      const share = (1 - offset / WEEK) * regime.loadFactor;
      used = Math.min(0.85, Math.max(0, share * (0.6 + 0.8 * world())));
    }
    accounts.push({
      id: i,
      used7d: used,
      reset7d: offset,
      used5h: 0,
      reset5h: null,
      coolingUntil: null,
      priority: 0,
    });
  }

  // Day-to-day demand: autocorrelated lognormal with mean 1.
  const dayMult: number[] = [];
  let z = 0;
  const sigma = regime.dayVariance;
  for (let d = 0; d < regime.weeks * 7 + 2; d++) {
    z = 0.5 * z + Math.sqrt(0.75) * randn(world);
    dayMult.push(Math.exp(sigma * z - 0.5 * sigma * sigma));
  }

  const sessionsPerStep =
    (regime.accounts * regime.loadFactor) / MEAN_SESSION_COST / (WEEK / STEP);
  const restartProb = regime.restartsPerWeek / (WEEK / STEP);
  const sessions: Session[] = [];

  let servedSubWork = 0;
  let totalDemand = 0;
  let blockedWork = 0;
  let dryoutSteps = 0;
  let creditsBurned = 0;
  let avoidableCredits = 0;
  let expiredQuota = 0;
  let resets = 0;
  let utilAtReset = 0;
  let failovers5h = 0;
  let failovers7d = 0;
  let cacheOverhead = 0;
  let patches = 0;
  let gapSamples = 0;
  let gapHours = 0;

  /**
   * Smooth round-robin credits, every account with weight 1. The proxy keeps
   * them in memory per set of candidates, so a new set starts even, and a
   * restart drops them all (selector_weighted.go).
   */
  const credits = new Map<string, Map<number, number>>();
  function creditsOf(tier: Account[]): Map<number, number> {
    const key = tier.map((a) => a.id).join(",");
    let set = credits.get(key);
    if (!set) {
      set = new Map();
      credits.set(key, set);
    }
    return set;
  }

  /** The proxy's pick for a new or failed-over session. */
  function pickAccount(now: number): Account | null {
    const ready = accounts.filter((a) => isReady(a, now));
    if (ready.length === 0) return null;
    const top = Math.max(...ready.map((a) => a.priority));
    const tier = ready.filter((a) => a.priority === top);
    const credit = creditsOf(tier);
    let best: Account | null = null;
    for (const a of tier) {
      credit.set(a.id, (credit.get(a.id) ?? 0) + 1);
      if (best === null || (credit.get(a.id) ?? 0) > (credit.get(best.id) ?? 0))
        best = a;
    }
    if (best) credit.set(best.id, (credit.get(best.id) ?? 0) - tier.length);
    return best;
  }

  /** A bound request still moves its tier's round-robin, as selector_weighted.go does. */
  function chargeBound(bound: Account, now: number): void {
    const peers = accounts.filter(
      (a) => a.priority === bound.priority && isReady(a, now),
    );
    if (peers.length <= 1) return;
    const credit = creditsOf(peers);
    const next = peers.map((a) => {
      const change = a === bound ? 1 - peers.length : 1;
      return [a.id, (credit.get(a.id) ?? 0) + change] as const;
    });
    // The proxy takes the whole charge only while every credit stays within
    // 32 rounds of the set's weight, so the credits always sum to zero.
    const cap = 32 * peers.length;
    if (next.every(([, c]) => Math.abs(c) <= cap))
      for (const [id, c] of next) credit.set(id, c);
  }

  function poll(now: number): void {
    const priorities = policy(
      accounts.map((a) => quotaAccount(a, regime, now)),
      now,
    );
    accounts.forEach((a, i) => {
      const p = priorities[i] ?? 0;
      if (p === a.priority) return;
      a.priority = p;
      if (now >= measureStart) patches++;
    });
  }

  let nextPoll = 0;
  let wakeAt = Number.POSITIVE_INFINITY;

  for (let now = 0; now < totalMs; now += STEP) {
    const measuring = now >= measureStart;

    // 1. Resets and cooldown ends; the policy wakes 60 s after each.
    for (const a of accounts) {
      if (a.coolingUntil !== null && a.coolingUntil <= now) {
        wakeAt = Math.min(wakeAt, a.coolingUntil + MINUTE);
        a.coolingUntil = null;
      }
      if (a.reset5h !== null && a.reset5h <= now) {
        wakeAt = Math.min(wakeAt, a.reset5h + MINUTE);
        a.used5h = 0;
        a.reset5h = null;
      }
      if (a.reset7d !== null && a.reset7d <= now) {
        wakeAt = Math.min(wakeAt, a.reset7d + MINUTE);
        if (measuring) {
          const used = Math.min(1, a.used7d);
          expiredQuota += 1 - used;
          utilAtReset += used;
          resets++;
        }
        a.used7d = 0;
        a.reset7d = regime.clockMode === "fixed" ? a.reset7d + WEEK : null;
      }
    }

    // 2. The policy's poll or wake-up.
    if (now >= nextPoll || now >= wakeAt) {
      poll(now);
      nextPoll = now + pollMs;
      wakeAt = Number.POSITIVE_INFINITY;
    }

    // 3. A proxy restart drops every session's affinity.
    if (world() < restartProb) {
      for (const s of sessions) s.accountId = null;
      credits.clear();
    }

    // 4. New conversations, with an occasional burst of workers.
    const hour = Math.floor((now % DAY) / HOUR);
    const diurnal = DIURNAL[hour] ?? 1;
    let spawned = poisson(
      world,
      sessionsPerStep * diurnal * (dayMult[Math.floor(now / DAY)] ?? 1),
    );
    if (diurnal > 0.5 && world() < regime.burstProbPerHr * (STEP / HOUR)) {
      spawned += 3 + Math.floor(world() * 4);
    }
    for (let k = 0; k < spawned; k++) {
      // Lognormal with mean MEAN_SESSION_COST.
      const cost = MEAN_SESSION_COST * Math.exp(0.9 * randn(world) - 0.405);
      const turns = Math.round(3 + world() * 14);
      sessions.push({
        accountId: null,
        cachedOn: null,
        blocked: false,
        lastTurnAt: now,
        turnsLeft: turns,
        turnCost: cost / turns,
        context: 0,
        nextTurnAt: now,
      });
    }

    // 5. The turns that are due.
    if (measuring && !accounts.some((a) => isReady(a, now))) dryoutSteps++;

    for (let si = sessions.length - 1; si >= 0; si--) {
      const s = sessions[si];
      if (!s || s.nextTurnAt > now) continue;
      const demand = s.turnCost;
      if (measuring && !s.blocked) totalDemand += demand;

      let target: Account | null;
      let failover: "5h" | "7d" | null = null;
      const bound =
        s.accountId !== null && now - s.lastTurnAt <= regime.affinityTtlMs
          ? accounts[s.accountId]
          : undefined;
      if (bound && isReady(bound, now)) {
        target = bound;
        chargeBound(bound, now);
      } else {
        if (bound) failover = bound.used7d >= 1 ? "7d" : "5h";
        target = pickAccount(now);
      }

      if (target === null) {
        // A turn blocked before measuring counts its demand when it comes due
        // again inside the span, as its service does.
        if (measuring && !s.blocked) blockedWork += demand;
        s.blocked = measuring;
        s.nextTurnAt = now + RETRY_GAP;
        if (luck() < RETRY_GIVE_UP) sessions.splice(si, 1);
        continue;
      }

      // A move to another account within the affinity's span, by a
      // failover or after a restart, reads the whole context again without
      // the cache.
      s.blocked = false;
      let rebuild = 0;
      const moved =
        s.cachedOn !== null &&
        s.cachedOn !== target.id &&
        now - s.lastTurnAt <= regime.affinityTtlMs;
      if (moved && s.context > 0) {
        rebuild = Math.min(0.0015, s.context * 0.08);
        if (measuring) {
          cacheOverhead += rebuild;
          if (failover === "5h") failovers5h++;
          else if (failover === "7d") failovers7d++;
        }
      }

      const charge = demand + rebuild;
      const before = target.used7d;
      if (target.reset7d === null) target.reset7d = now + WEEK;
      if (regime.has5h && target.reset5h === null) {
        target.reset5h = now + 5 * HOUR;
      }
      target.used7d += charge;
      if (regime.has5h) target.used5h += charge / regime.cap5hOf7d;

      s.accountId = target.id;
      s.cachedOn = target.id;
      s.lastTurnAt = now;
      s.context += demand;
      s.turnsLeft--;
      s.nextTurnAt = now + (1 + Math.floor(luck() * 3)) * TURN_GAP;

      if (measuring) {
        if (regime.creditsOverflow && target.used7d > 1) {
          const sub = Math.max(0, 1 - before);
          const credits = Math.max(0, charge - sub);
          servedSubWork += Math.min(demand, sub);
          creditsBurned += credits;
          const t = target;
          const freeElsewhere = accounts.some(
            (a) => a !== t && a.used7d < 1 && isReady(a, now),
          );
          if (freeElsewhere) avoidableCredits += credits;
        } else {
          servedSubWork += demand;
        }
      }

      // The request that crosses a cap sends the account into cooldown.
      if (!regime.creditsOverflow && target.used7d >= 1) {
        target.coolingUntil = target.reset7d;
      } else if (regime.has5h && target.used5h >= 1) {
        target.coolingUntil = Math.max(
          target.coolingUntil ?? 0,
          target.reset5h ?? now + 5 * HOUR,
        );
      }

      if (s.turnsLeft <= 0) sessions.splice(si, 1);
    }

    // 6. Once a day, the largest gap between two weekly resets.
    if (measuring && now % DAY === 0) {
      const phases = accounts
        .map((a) => ((a.reset7d ?? now + WEEK) - now) % WEEK)
        .sort((a, b) => a - b);
      let maxGap = 0;
      phases.forEach((p, i) => {
        const next = phases[i + 1] ?? (phases[0] ?? 0) + WEEK;
        maxGap = Math.max(maxGap, next - p);
      });
      gapHours += maxGap / HOUR;
      gapSamples++;
    }
  }

  return {
    servedSubWork,
    totalDemand,
    blockedPct: totalDemand > 0 ? blockedWork / totalDemand : 0,
    dryoutHours: (dryoutSteps * STEP) / HOUR,
    creditsBurned,
    avoidableCredits,
    expiredQuota,
    meanUtilAtReset: resets > 0 ? utilAtReset / resets : 0,
    failovers5h,
    failovers7d,
    cacheOverhead,
    patchesPerDay: patches / ((totalMs - measureStart) / DAY),
    maxResetGapHours: gapSamples > 0 ? gapHours / gapSamples : 0,
  };
}
