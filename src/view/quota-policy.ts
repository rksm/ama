// Cache-aware quota routing policy for CLIProxyAPI (priority-only, per-pool).
// Shared between the server (evaluation + patching) and the quota page
// (visualization + explanation), so it uses no Bun, Node, or DOM API.

import {
  forecastAccounts,
  hourOfWeek,
  isAuthError,
  parseWindow,
  proxyErrorMessage,
  type QuotaAccount,
  type QuotaJson,
  type QuotaWindow,
  quotaTime,
  windowSpan,
} from "./quota.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Policy thresholds — single source of truth shared by the evaluator, HTTP API,
 * and UI explainer.
 */
export const POLICY_RULES = {
  /** Required drain rate ((1 - used) / (1 - elapsed)) to enter +1. */
  urgency1Enter: 1.25,
  /** Required drain rate to stay at +1 (hysteresis via currentPriority >= 1). */
  urgency1Exit: 1.08,
  /** Required drain rate to enter +2. */
  urgency2Enter: 1.75,
  /** Required drain rate to stay at +2 (hysteresis via currentPriority >= 2). */
  urgency2Exit: 1.35,
  /** Floor on (1 - elapsed) when computing urgency, avoiding spikes in the final ~5h. */
  urgencyMinRem: 0.03,
  /** Weekly utilization AND elapsed cut for -1 near-limit protection (monotonic). */
  nearWeekly: 0.95,
  /** Short-window (e.g. 5h) utilization ceiling above which +1 promotion is withheld. */
  shortPromote1Max: 0.35,
  /** Short-window utilization ceiling above which +2 promotion is withheld. */
  shortPromote2Max: 0.5,
  /** Short-window utilization that demotes an account to -1 near-limit. */
  shortNear: 0.65,
  /** Minimum time left on the short window for shortNear / pressure-valve demotion to apply. */
  shortNearMinLeftMs: 30 * MINUTE,
  /** Relative 5h pressure valve: minimum 5h utilization before comparing against coolest live peer. */
  shortValveMin: 0.4,
  /** Relative 5h pressure valve: demote to -1 when this far ahead of the pool's coolest live peer. */
  shortValveGap: 0.25,
  /** Minimum circular separation between weekly resets before waking an idle account (on-use clocks). */
  declusterSepMs: 18 * HOUR,
  /** Maximum observation age when a live fetch errored before holding current priority. */
  staleErrorMs: 15 * MINUTE,
  /** Delay after an account's reset or cooldown end before waking up to re-apply. */
  wakeAfterResetMs: MINUTE,
} as const;

export type PolicyTier =
  | "expiring"
  | "behind"
  | "normal"
  | "near"
  | "over"
  | "hold"
  | "disabled";

export type PolicyAction =
  | "keep"
  | "set"
  | "would-set"
  | "reset"
  | "hold"
  | "skip";

export interface PolicyTierInfo {
  priority: number;
  tier: Exclude<PolicyTier, "hold" | "disabled">;
  label: string;
  summary: string;
  condition: string;
}

/** The five active priority tiers, highest first, centered on CLIProxyAPI's default 0. */
export const POLICY_TIERS: readonly PolicyTierInfo[] = [
  {
    priority: 2,
    tier: "expiring",
    label: "Use now",
    summary: "Needs >= 1.75x normal pace to finish before weekly reset",
    condition:
      "Required weekly drain rate >= 1.75x (stays until < 1.35x), and 5h < 50%",
  },
  {
    priority: 1,
    tier: "behind",
    label: "Use first",
    summary: "Needs >= 1.25x normal pace; drain before quota expires",
    condition:
      "Required weekly drain rate >= 1.25x (stays until < 1.08x), and 5h < 35%",
  },
  {
    priority: 0,
    tier: "normal",
    label: "Normal",
    summary: "Balanced across tied accounts via weighted round-robin",
    condition:
      "On pace, ahead of pace under 95%, or idle without reset clustering; also default / off",
  },
  {
    priority: -1,
    tier: "near",
    label: "Near limit",
    summary: "Protected from new sessions so bound chats finish cleanly",
    condition:
      "Weekly >= 95% before 95% elapsed (> 8.4h left), 5h >= 65% (or >= 40% and +25 pts hotter than coolest peer) with > 30m left, or idle within 18h of another reset",
  },
  {
    priority: -2,
    tier: "over",
    label: "Over limit",
    summary: "Exhausted, cooling down, or spending paid credits",
    condition: "Weekly or 5h >= 100%, or account in cooldown",
  },
];

export interface PolicyConstraintInfo {
  id: string;
  title: string;
  detail: string;
}

/** Key operational constraints reflected in the policy, for UI explanation. */
export const POLICY_CONSTRAINTS: readonly PolicyConstraintInfo[] = [
  {
    id: "pace-vs-earliest",
    title: "Why required drain rate, not earliest reset",
    detail:
      "An account resetting soonest may already be nearly full, while a parallel elapsed-minus-used gap misses late-week waste and over-triggers on Day 1. Measuring required burn rate (remaining quota / remaining week) radiates cleanly from (100%, 100%) and targets genuine expiry risk.",
  },
  {
    id: "caching",
    title: "Prompt caching stays intact",
    detail:
      "Only account priority is adjusted — never weight 0 or disabled. CLIProxyAPI's 24h session affinity outranks priority, so running conversations stay pinned to their cached account while new sessions follow the updated tiers.",
  },
  {
    id: "ties",
    title: "Tied tiers absorb bursts",
    detail:
      "Accounts with equal urgency share the same priority tier so CLIProxyAPI's weighted round-robin spreads new sessions, bursts, and post-restart rebinds across them instead of slamming a single account.",
  },
  {
    id: "short-guard",
    title: "5h window is a pressure valve, not a budget",
    detail:
      "A 5h window is only ~8% of a weekly cap and bound sessions carry momentum. Keeping promotions below 35%/50% and stepping away at 65% (or +25 pts above the coolest live peer) avoids mid-session 429 failovers.",
  },
  {
    id: "decluster",
    title: "One-time 18h de-clustering on reset",
    detail:
      "For on-use weekly clocks, if waking an idle account would land its next reset within 18h of an active peer's reset, it waits at -1 while peers have room — cutting multi-day blackouts without stretching active cycles.",
  },
  {
    id: "codex-credits",
    title: "Credits accounts keep bound chats",
    detail:
      "Codex accounts at 100% weekly spend credits instead of returning 429, so priority -2 steers all new sessions to accounts with free quota while existing bound sessions finish on their cached account.",
  },
];

export interface PolicyWindowSummary {
  name: string;
  used: number;
  elapsed: number | null;
  /** elapsed - used (positive means behind pace / unused quota at risk). */
  deficit: number | null;
  /** Required drain rate relative to normal full-week pace: (1 - used) / max(0.03, 1 - elapsed). */
  urgency: number | null;
  spanMs: number;
  resetAt: number | null;
  timeLeftMs: number | null;
}

export interface ShortWindowSummary {
  name: string;
  used: number;
  resetAt: number | null;
  timeLeftMs: number | null;
}

export interface AccountPolicyDecision {
  id: string;
  label: string;
  provider: string;
  disabled: boolean;
  /** Current priority reported by CLIProxyAPI (0 when unset). */
  currentPriority: number;
  /** Current weight reported by CLIProxyAPI, or null when unset/default. */
  currentWeight: number | null;
  /** Priority recommended by the policy (currentPriority when held, null when disabled). */
  recommendedPriority: number | null;
  /** Priority to write to CLIProxyAPI right now (null when off and not resetting, or skipped). */
  targetPriority: number | null;
  tier: PolicyTier;
  action: PolicyAction;
  /** Plain-English explanation of this account's tier. */
  reason: string;
  weekly: PolicyWindowSummary | null;
  short: ShortWindowSummary | null;
  warnings: string[];
  /** Error from the last priority patch attempt for this account, or null. */
  lastError?: string | null;
}

export interface PoolPolicyRuntime {
  enabled: boolean;
  resetPending: boolean;
  lastAppliedAt: number | null;
  lastError: string | null;
  /** Per-account patch errors from the last apply attempt, by account id. */
  accountErrors?: Record<string, string>;
}

export interface PoolPolicyView {
  provider: string;
  eligible: boolean;
  ineligibleReason: string | null;
  enabled: boolean;
  resetPending: boolean;
  accounts: AccountPolicyDecision[];
  /** Accounts whose proxy priority differs from targetPriority (or recommendedPriority while off). */
  pendingChanges: number;
  lastAppliedAt: number | null;
  lastError: string | null;
  /** Earliest wake-up (60s after an account's reset or cooldown end), or null. */
  nextWakeAt: number | null;
  /** Coolest live account's 5h utilization in this pool (0 when a live account omits 5h), or null. */
  minLive5h: number | null;
  /** Whether idle accounts are being held back at -1 to avoid clustering within 18h of another reset. */
  declusterActive: boolean;
  notes: string[];
}

export interface QuotaPolicyView {
  evaluatedAt: number;
  rules: typeof POLICY_RULES;
  tiers: readonly PolicyTierInfo[];
  constraints: readonly PolicyConstraintInfo[];
  pools: PoolPolicyView[];
  /** Earliest scheduled wake-up across enabled eligible pools, or null. */
  nextWakeAt: number | null;
}

const POOL_ORDER = ["claude", "codex", "antigravity", "xai"];

/**
 * Extracts the account-wide weekly and short windows for policy evaluation.
 * Model- or group-specific windows (with `before` or `after` in parseWindow)
 * stay out because CLIProxyAPI's priority is per-account, not per-model.
 */
export function accountPolicyWindows(
  account: QuotaAccount,
  now: number,
): { weekly: PolicyWindowSummary | null; short: ShortWindowSummary | null } {
  const unqualified: { w: QuotaWindow; span: number }[] = [];
  for (const w of account.windows) {
    const parsed = parseWindow(w.name);
    const span = windowSpan(w.name);
    if (!parsed || parsed.before || parsed.after || !span) continue;
    unqualified.push({ w, span });
  }
  if (!unqualified.length) return { weekly: null, short: null };

  // Longest span >= 2 days is the weekly budget window.
  const weeklyEntry = unqualified
    .filter((x) => x.span >= 2 * DAY)
    .sort((a, b) => b.span - a.span)[0];

  // Shortest other unqualified window is the short rate-limit guard (e.g. 5h).
  const shortEntry = unqualified
    .filter((x) => x !== weeklyEntry && x.span < (weeklyEntry?.span ?? 2 * DAY))
    .sort((a, b) => a.span - b.span)[0];

  let weekly: PolicyWindowSummary | null = null;
  if (weeklyEntry) {
    const { w, span } = weeklyEntry;
    const active = w.resetAt !== null && w.resetAt > now;
    const used = active
      ? Math.max(0, w.used)
      : w.resetAt !== null
        ? 0
        : Math.max(0, w.used);
    const resetAt = active ? w.resetAt : null;
    const timeLeftMs = resetAt !== null ? Math.max(0, resetAt - now) : null;
    const elapsed =
      timeLeftMs !== null
        ? Math.min(1, Math.max(0, 1 - timeLeftMs / span))
        : null;
    const deficit = elapsed !== null ? elapsed - used : null;
    const urgency =
      elapsed !== null
        ? Math.max(0, 1 - used) /
          Math.max(POLICY_RULES.urgencyMinRem, 1 - elapsed)
        : null;
    weekly = {
      name: w.name,
      used,
      elapsed,
      deficit,
      urgency,
      spanMs: span,
      resetAt,
      timeLeftMs,
    };
  }

  let short: ShortWindowSummary | null = null;
  if (shortEntry) {
    const { w } = shortEntry;
    const active = w.resetAt !== null && w.resetAt > now;
    const used = active
      ? Math.max(0, w.used)
      : w.resetAt !== null
        ? 0
        : Math.max(0, w.used);
    const resetAt = active ? w.resetAt : null;
    const timeLeftMs = resetAt !== null ? Math.max(0, resetAt - now) : null;
    short = { name: w.name, used, resetAt, timeLeftMs };
  }

  return { weekly, short };
}

function hasCredits(account: QuotaAccount): boolean {
  return Boolean(
    account.credits &&
      (account.credits.unlimited || (account.credits.balance ?? 0) > 0),
  );
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
const pts = (v: number) => `${Math.round(v * 100)} pts`;

function formatDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / MINUTE));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

export interface PoolPolicyContext {
  /** Lowest 5h utilization among live accounts in the pool (omitted 5h counts as 0), or null. */
  minLive5h: number | null;
  /** True when waking an idle account now would cluster within declusterSepMs of an active reset while a peer has room. */
  declusterActive: boolean;
}

function isHoldAccount(account: QuotaAccount, now: number): boolean {
  if (isAuthError(account, now)) return true;
  const staleError =
    account.error !== null &&
    (account.observedAt === null ||
      now - account.observedAt > POLICY_RULES.staleErrorMs);
  const neverObserved =
    account.observedAt === null && account.windows.length === 0;
  return staleError || neverObserved;
}

/** Precomputes pool-wide 5h pressure valve and reset de-clustering context for enabled accounts. */
export function computePoolContext(
  enabledAccounts: QuotaAccount[],
  now: number,
): PoolPolicyContext {
  let minLive5h: number | null = null;
  let hasActivePeerWithRoom = false;
  const activeResets: { resetAt: number; spanMs: number }[] = [];

  for (const a of enabledAccounts) {
    const { weekly, short } = accountPolicyWindows(a, now);
    if (weekly?.resetAt && weekly.resetAt > now) {
      activeResets.push({ resetAt: weekly.resetAt, spanMs: weekly.spanMs });
    }
    const cooling = a.coolingUntil !== null && a.coolingUntil > now;
    if (cooling || isHoldAccount(a, now)) continue;
    if (
      (weekly !== null && weekly.used >= 1) ||
      (short !== null && short.used >= 1)
    )
      continue;
    const sUsed = short?.resetAt ? short.used : 0;
    minLive5h = minLive5h === null ? sUsed : Math.min(minLive5h, sUsed);
    if (
      weekly?.resetAt &&
      weekly.resetAt > now &&
      weekly.used < POLICY_RULES.nearWeekly &&
      sUsed < POLICY_RULES.shortNear
    ) {
      hasActivePeerWithRoom = true;
    }
  }

  let declusterActive = false;
  if (hasActivePeerWithRoom) {
    for (const { resetAt, spanMs } of activeResets) {
      const diff = Math.abs((now + spanMs - resetAt) % spanMs);
      const circ = Math.min(diff, spanMs - diff);
      if (circ < POLICY_RULES.declusterSepMs) {
        declusterActive = true;
        break;
      }
    }
  }

  return { minLive5h, declusterActive };
}

/** Evaluates one account's recommended tier and priority under the policy. */
export function evaluateAccountPolicy(
  account: QuotaAccount,
  now: number,
  poolCtx?: PoolPolicyContext,
): Omit<AccountPolicyDecision, "targetPriority" | "action"> {
  const currentPriority = account.priority ?? 0;
  const currentWeight = account.weight ?? null;
  const warnings: string[] = [];

  if (currentWeight !== null && currentWeight <= 0) {
    warnings.push(
      `Proxy weight is ${currentWeight} (excludes account even for bound sessions); ama leaves weight untouched.`,
    );
  }

  const { weekly, short } = accountPolicyWindows(account, now);

  // 1. Disabled -> skip
  if (account.disabled) {
    return {
      id: account.id,
      label: account.label,
      provider: account.provider,
      disabled: true,
      currentPriority,
      currentWeight,
      recommendedPriority: null,
      tier: "disabled",
      reason: "Disabled in CLIProxyAPI",
      weekly,
      short,
      warnings,
    };
  }

  // 2. Active credential cooldown from CLIProxyAPI itself always demotes to -2,
  // even if the provider's live /usage endpoint failed to answer.
  if (account.coolingUntil !== null && account.coolingUntil > now) {
    return {
      id: account.id,
      label: account.label,
      provider: account.provider,
      disabled: false,
      currentPriority,
      currentWeight,
      recommendedPriority: -2,
      tier: "over",
      reason: `In cooldown until ${quotaTime(account.coolingUntil, now)}`,
      weekly,
      short,
      warnings,
    };
  }

  // 3. Hold priority unchanged if CLIProxyAPI reports an auth error, if live
  // fetch failed and last observation is stale, or if no quota observation has
  // ever been seen for this account.
  const proxyErr = proxyErrorMessage(account, now);
  if (isAuthError(account, now) && proxyErr) {
    warnings.push(
      `Auth error (${proxyErr}) — re-authenticate or disable this account in CLIProxyAPI.`,
    );
    return {
      id: account.id,
      label: account.label,
      provider: account.provider,
      disabled: false,
      currentPriority,
      currentWeight,
      recommendedPriority: currentPriority,
      tier: "hold",
      reason: `Proxy auth error (${proxyErr}); holding priority ${currentPriority}`,
      weekly,
      short,
      warnings,
    };
  }

  const staleError =
    account.error !== null &&
    (account.observedAt === null ||
      now - account.observedAt > POLICY_RULES.staleErrorMs);
  const neverObserved =
    account.observedAt === null && account.windows.length === 0;
  if (staleError || neverObserved) {
    let reason: string;
    if (staleError) {
      const detail =
        proxyErr && !account.error?.includes(proxyErr)
          ? `${proxyErr}; ${account.error}`
          : account.error;
      const freshness =
        account.observedAt === null
          ? "with no quota numbers"
          : "with stale numbers";
      reason = `Provider error (${detail}) ${freshness}; holding priority ${currentPriority}`;
    } else if (proxyErr) {
      reason = `Proxy error (${proxyErr}) with no quota numbers; holding priority ${currentPriority}`;
    } else {
      reason = "No quota numbers observed yet; holding current priority";
    }
    return {
      id: account.id,
      label: account.label,
      provider: account.provider,
      disabled: false,
      currentPriority,
      currentWeight,
      recommendedPriority: currentPriority,
      tier: "hold",
      reason,
      weekly,
      short,
      warnings,
    };
  }

  // 4. Over limit -> -2
  if (weekly !== null && weekly.used >= 1) {
    const credits = hasCredits(account);
    if (credits) {
      warnings.push(
        "At 100% weekly with credits: existing bound sessions stay on this account via session affinity; new sessions go to higher-priority accounts.",
      );
    }
    return {
      id: account.id,
      label: account.label,
      provider: account.provider,
      disabled: false,
      currentPriority,
      currentWeight,
      recommendedPriority: -2,
      tier: "over",
      reason: credits
        ? "Weekly limit reached (100% — spends credits)"
        : "Weekly limit reached (100%)",
      weekly,
      short,
      warnings,
    };
  }
  if (short !== null && short.used >= 1) {
    return {
      id: account.id,
      label: account.label,
      provider: account.provider,
      disabled: false,
      currentPriority,
      currentWeight,
      recommendedPriority: -2,
      tier: "over",
      reason: `${short.name} limit reached (100%)`,
      weekly,
      short,
      warnings,
    };
  }

  // 5. Monotonic weekly near-limit cut -> -1
  if (
    weekly !== null &&
    weekly.used >= POLICY_RULES.nearWeekly &&
    weekly.elapsed !== null &&
    weekly.elapsed < POLICY_RULES.nearWeekly
  ) {
    return {
      id: account.id,
      label: account.label,
      provider: account.provider,
      disabled: false,
      currentPriority,
      currentWeight,
      recommendedPriority: -1,
      tier: "near",
      reason: `Reached ${pct(weekly.used)} of ${weekly.name} before ${pct(POLICY_RULES.nearWeekly)} elapsed (${pct(weekly.elapsed)} elapsed)`,
      weekly,
      short,
      warnings,
    };
  }

  // 6. Absolute 5h near-limit guard -> -1
  if (
    short !== null &&
    short.used >= POLICY_RULES.shortNear &&
    short.timeLeftMs !== null &&
    short.timeLeftMs > POLICY_RULES.shortNearMinLeftMs
  ) {
    return {
      id: account.id,
      label: account.label,
      provider: account.provider,
      disabled: false,
      currentPriority,
      currentWeight,
      recommendedPriority: -1,
      tier: "near",
      reason: `${short.name} at ${pct(short.used)} with ${formatDuration(short.timeLeftMs)} left`,
      weekly,
      short,
      warnings,
    };
  }

  // 7. Relative 5h pressure valve -> -1
  if (
    poolCtx?.minLive5h !== null &&
    poolCtx?.minLive5h !== undefined &&
    short !== null &&
    short.resetAt !== null &&
    short.used >= POLICY_RULES.shortValveMin &&
    short.used - poolCtx.minLive5h >= POLICY_RULES.shortValveGap &&
    short.timeLeftMs !== null &&
    short.timeLeftMs > POLICY_RULES.shortNearMinLeftMs
  ) {
    return {
      id: account.id,
      label: account.label,
      provider: account.provider,
      disabled: false,
      currentPriority,
      currentWeight,
      recommendedPriority: -1,
      tier: "near",
      reason: `${short.name} at ${pct(short.used)} (${pts(short.used - poolCtx.minLive5h)} hotter than coolest peer) with ${formatDuration(short.timeLeftMs)} left`,
      weekly,
      short,
      warnings,
    };
  }

  // 8. Urgency Wedge -> +2 (urgent) or +1 (behind pace)
  const u2Thresh =
    currentPriority >= 2
      ? POLICY_RULES.urgency2Exit
      : POLICY_RULES.urgency2Enter;
  const u1Thresh =
    currentPriority >= 1
      ? POLICY_RULES.urgency1Exit
      : POLICY_RULES.urgency1Enter;
  const shortUsed = short?.resetAt ? short.used : 0;
  const activeWeekly =
    weekly !== null && weekly.resetAt !== null && weekly.urgency !== null;
  const wants2 = activeWeekly && (weekly.urgency as number) >= u2Thresh;
  const wants1 = activeWeekly && (weekly.urgency as number) >= u1Thresh;

  if (wants2 && weekly !== null && weekly.urgency !== null) {
    if (shortUsed < POLICY_RULES.shortPromote2Max) {
      return {
        id: account.id,
        label: account.label,
        provider: account.provider,
        disabled: false,
        currentPriority,
        currentWeight,
        recommendedPriority: 2,
        tier: "expiring",
        reason: `Needs ${weekly.urgency.toFixed(2)}× pace (${pct(Math.max(0, 1 - weekly.used))} left in ${formatDuration(weekly.timeLeftMs ?? 0)})`,
        weekly,
        short,
        warnings,
      };
    }
  } else if (wants1 && weekly !== null && weekly.urgency !== null) {
    if (shortUsed < POLICY_RULES.shortPromote1Max) {
      return {
        id: account.id,
        label: account.label,
        provider: account.provider,
        disabled: false,
        currentPriority,
        currentWeight,
        recommendedPriority: 1,
        tier: "behind",
        reason: `Needs ${weekly.urgency.toFixed(2)}× pace (${pct(weekly.used)} used vs ${pct(weekly.elapsed ?? 0)} elapsed)`,
        weekly,
        short,
        warnings,
      };
    }
  }

  // 9. One-time 18h de-clustering for idle accounts (on-use clocks) -> -1
  const isIdle = !weekly || (weekly.resetAt === null && weekly.used === 0);
  if (poolCtx?.declusterActive && isIdle) {
    return {
      id: account.id,
      label: account.label,
      provider: account.provider,
      disabled: false,
      currentPriority,
      currentWeight,
      recommendedPriority: -1,
      tier: "near",
      reason:
        "Idle — holding back so its next week does not cluster within 18h of another reset",
      weekly,
      short,
      warnings,
    };
  }

  // 10. Normal -> 0
  let reason: string;
  if (!weekly || weekly.resetAt === null) {
    reason = "Idle — no active weekly window";
  } else if (wants2 && short !== null) {
    reason = `Urgent (${weekly.urgency?.toFixed(2)}× pace), held at normal while ${short.name} is at ${pct(shortUsed)}`;
  } else if (wants1 && short !== null) {
    reason = `Behind ${weekly.name} pace (${weekly.urgency?.toFixed(2)}×), held at normal while ${short.name} is at ${pct(shortUsed)}`;
  } else if (weekly.used >= POLICY_RULES.nearWeekly) {
    reason = `At ${pct(weekly.used)} in final ${formatDuration(weekly.timeLeftMs ?? 0)} before reset`;
  } else if (weekly.deficit !== null && weekly.deficit <= -0.05) {
    reason = `Ahead of pace by ${pts(-weekly.deficit)} (${pct(weekly.used)} used vs ${pct(weekly.elapsed ?? 0)} elapsed)`;
  } else {
    reason = `On pace (${pct(weekly.used)} used vs ${pct(weekly.elapsed ?? 0)} elapsed)`;
  }

  return {
    id: account.id,
    label: account.label,
    provider: account.provider,
    disabled: false,
    currentPriority,
    currentWeight,
    recommendedPriority: 0,
    tier: "normal",
    reason,
    weekly,
    short,
    warnings,
  };
}

/** Computes the next scheduled wake-up timestamp (ms) for a pool's enabled accounts. */
function poolNextWake(accounts: QuotaAccount[], now: number): number | null {
  let earliest: number | null = null;
  const consider = (at: number | null) => {
    if (at === null || at <= now) return;
    const wake = at + POLICY_RULES.wakeAfterResetMs;
    if (earliest === null || wake < earliest) earliest = wake;
  };
  for (const a of accounts) {
    if (a.disabled) continue;
    consider(a.coolingUntil);
    const { weekly, short } = accountPolicyWindows(a, now);
    consider(weekly?.resetAt ?? null);
    consider(short?.resetAt ?? null);
  }
  return earliest;
}

/**
 * Evaluates the quota routing policy across all provider pools.
 * Pure function: produces the exact view served by GET /api/quota and
 * GET /api/quota/policy, and used by the server to decide which patches to send.
 */
export function evaluateQuotaPolicy(
  accounts: QuotaAccount[],
  runtimeByProvider: Record<string, PoolPolicyRuntime>,
  now: number,
): QuotaPolicyView {
  const providers = [...new Set(accounts.map((a) => a.provider))].sort(
    (a, b) => {
      const ia = POOL_ORDER.indexOf(a);
      const ib = POOL_ORDER.indexOf(b);
      if (ia !== -1 || ib !== -1) {
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      }
      return a.localeCompare(b);
    },
  );

  const pools: PoolPolicyView[] = providers.map((provider) => {
    const poolAccounts = accounts.filter((a) => a.provider === provider);
    const enabledAccounts = poolAccounts.filter((a) => !a.disabled);
    const hasWeekly = enabledAccounts.some(
      (a) => accountPolicyWindows(a, now).weekly !== null,
    );

    let eligible = true;
    let ineligibleReason: string | null = null;
    if (enabledAccounts.length < 2) {
      eligible = false;
      ineligibleReason =
        enabledAccounts.length === 1
          ? "Only 1 enabled account"
          : "No enabled accounts";
    } else if (!hasWeekly) {
      eligible = false;
      ineligibleReason = "No account-wide weekly quota windows";
    }

    const rt: PoolPolicyRuntime = runtimeByProvider[provider] ?? {
      enabled: false,
      resetPending: false,
      lastAppliedAt: null,
      lastError: null,
    };

    const poolCtx: PoolPolicyContext = eligible
      ? computePoolContext(enabledAccounts, now)
      : { minLive5h: null, declusterActive: false };

    const decisions: AccountPolicyDecision[] = poolAccounts.map((a) => {
      const base = evaluateAccountPolicy(
        a,
        now,
        eligible ? poolCtx : undefined,
      );
      const lastError = rt.accountErrors?.[a.id] ?? null;
      if (base.disabled) {
        return { ...base, targetPriority: null, action: "skip", lastError };
      }
      if (rt.enabled && eligible) {
        if (base.tier === "hold") {
          return {
            ...base,
            targetPriority: base.currentPriority,
            action: "hold",
            lastError,
          };
        }
        const target = base.recommendedPriority ?? 0;
        return {
          ...base,
          targetPriority: target,
          action: target === base.currentPriority ? "keep" : "set",
          lastError,
        };
      }
      if (!rt.enabled && rt.resetPending) {
        return {
          ...base,
          targetPriority: 0,
          action: base.currentPriority === 0 ? "keep" : "reset",
          lastError,
        };
      }
      // Policy is off and neutral: show preview of what enabling would do.
      if (!eligible) {
        return { ...base, targetPriority: null, action: "skip", lastError };
      }
      if (base.tier === "hold") {
        return { ...base, targetPriority: null, action: "hold", lastError };
      }
      return {
        ...base,
        targetPriority: null,
        action:
          base.recommendedPriority !== null &&
          base.recommendedPriority !== base.currentPriority
            ? "would-set"
            : "keep",
        lastError,
      };
    });

    // Sort: enabled first, then highest recommended priority, then soonest weekly reset, then label/id.
    decisions.sort((a, b) => {
      if (a.disabled !== b.disabled) return a.disabled ? 1 : -1;
      const pa = a.recommendedPriority ?? -999;
      const pb = b.recommendedPriority ?? -999;
      if (pa !== pb) return pb - pa;
      const ra = a.weekly?.resetAt ?? Number.POSITIVE_INFINITY;
      const rb = b.weekly?.resetAt ?? Number.POSITIVE_INFINITY;
      if (ra !== rb) return ra - rb;
      return a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
    });

    const pendingChanges = decisions.filter(
      (d) =>
        d.action === "set" || d.action === "reset" || d.action === "would-set",
    ).length;

    const notes: string[] = [];
    if (
      provider === "codex" &&
      decisions.some(
        (d) => !d.disabled && d.tier === "over" && d.warnings.length > 0,
      )
    ) {
      notes.push(
        "Bound Codex sessions stay on their current account via 24h session affinity; priority -2 steers new sessions to accounts with free weekly quota.",
      );
    }

    return {
      provider,
      eligible,
      ineligibleReason,
      enabled: rt.enabled,
      resetPending: rt.resetPending,
      accounts: decisions,
      pendingChanges,
      lastAppliedAt: rt.lastAppliedAt,
      lastError: rt.lastError,
      nextWakeAt: eligible ? poolNextWake(poolAccounts, now) : null,
      minLive5h: poolCtx.minLive5h,
      declusterActive: poolCtx.declusterActive,
      notes,
    };
  });

  const nextWakes = pools
    .filter((p) => p.enabled && p.eligible && p.nextWakeAt !== null)
    .map((p) => p.nextWakeAt as number);

  return {
    evaluatedAt: now,
    rules: POLICY_RULES,
    tiers: POLICY_TIERS,
    constraints: POLICY_CONSTRAINTS,
    pools,
    nextWakeAt: nextWakes.length ? Math.min(...nextWakes) : null,
  };
}

// ---------------------------------------------------------------------------
// Policy look-ahead simulation (idle clock, or forecast paces routed by tier)

export type PolicyLookaheadPace = "idle" | "recent" | "window" | "usual";

export interface PolicyTrailPoint {
  elapsed: number | null;
  used: number;
  out: boolean;
}

export interface PolicySimulation {
  at: number;
  pace: PolicyLookaheadPace;
  view: QuotaPolicyView;
  accounts: QuotaAccount[];
  /** Polyline segments per account id (split on weekly resets so lines don't snap backward). */
  trails: Record<string, PolicyTrailPoint[][]>;
  /** Eligible providers that lacked history for the chosen pace (simulated as idle). */
  missingPacePools: string[];
}

/** Whether at least one eligible pool has rate data for `pace`. */
export function paceAvailable(
  json: QuotaJson,
  pace: PolicyLookaheadPace,
  now: number,
): boolean {
  if (pace === "idle" || pace === "window") return true;
  const providers = [...new Set(json.accounts.map((a) => a.provider))];
  for (const provider of providers) {
    const enabled = json.accounts.filter(
      (a) => a.provider === provider && !a.disabled,
    );
    if (enabled.length < 2) continue;
    const wName = poolWeeklyWindowName(enabled, now);
    if (!wName) continue;
    const h = json.history.find(
      (x) => x.provider === provider && x.name === wName,
    );
    if (pace === "recent" && h?.recent !== null && h?.recent !== undefined)
      return true;
    if (pace === "usual" && h?.usual !== null && h?.usual !== undefined)
      return true;
  }
  return false;
}

function poolWeeklyWindowName(
  accounts: QuotaAccount[],
  now: number,
): string | null {
  for (const a of accounts) {
    const w = accountPolicyWindows(a, now).weekly;
    if (w) return w.name;
  }
  return null;
}

function poolPaceRate(
  json: QuotaJson,
  provider: string,
  weeklyName: string,
  pace: Exclude<PolicyLookaheadPace, "idle">,
  now: number,
): ((t: number) => number) | null {
  const span = windowSpan(weeklyName);
  if (!span) return null;
  if (pace === "window") {
    const accts = forecastAccounts(json.accounts, provider, weeklyName, now);
    if (!accts.length) return null;
    const sinceStart = accts.reduce(
      (sum, a) =>
        sum + a.used / (Math.max(span / 20, now - (a.resetAt - span)) / HOUR),
      0,
    );
    return () => sinceStart;
  }
  const h = json.history.find(
    (x) => x.provider === provider && x.name === weeklyName,
  );
  if (pace === "recent") {
    return h?.recent !== null && h?.recent !== undefined
      ? () => h.recent as number
      : null;
  }
  const usual = h?.usual ?? null;
  return usual ? (t: number) => usual[hourOfWeek(t)] ?? 0 : null;
}

function trailPoint(account: QuotaAccount, t: number): PolicyTrailPoint {
  const w = accountPolicyWindows(account, t).weekly;
  const cool = account.coolingUntil !== null && account.coolingUntil > t;
  if (!w || w.elapsed === null) return { elapsed: null, used: 0, out: cool };
  return {
    elapsed: w.elapsed,
    used: Math.min(1, w.used),
    out: cool || w.used >= 1,
  };
}

/**
 * Simulates where the routing policy takes each pool `aheadMs` into the future
 * under `pace` ("idle" = clock only; "recent" | "window" | "usual" = hourly
 * forecast spend routed to the highest priority tier first and shared evenly
 * across tied accounts in that tier).
 */
export function simulateQuotaPolicy(
  json: QuotaJson,
  runtimeByProvider: Record<string, PoolPolicyRuntime>,
  now: number,
  aheadMs: number,
  pace: PolicyLookaheadPace,
): PolicySimulation {
  const end = now + Math.max(0, aheadMs);
  if (aheadMs <= 0 || pace === "idle") {
    const view = evaluateQuotaPolicy(json.accounts, runtimeByProvider, end);
    const trails: Record<string, PolicyTrailPoint[][]> = {};
    if (aheadMs > 0) {
      for (const a of json.accounts) {
        if (a.disabled) continue;
        const p0 = trailPoint(a, now);
        const p1 = trailPoint(a, end);
        const w0 = accountPolicyWindows(a, now).weekly;
        const resetCrossed = Boolean(w0?.resetAt && w0.resetAt <= end);
        trails[a.id] = resetCrossed ? [[p0], [p1]] : [[p0, p1]];
      }
    }
    return {
      at: end,
      pace,
      view,
      accounts: json.accounts,
      trails,
      missingPacePools: [],
    };
  }

  // Deep-clone accounts and windows so simulation never mutates live state.
  const simAccounts: QuotaAccount[] = json.accounts.map((a) => ({
    ...a,
    windows: a.windows.map((w) => ({ ...w })),
  }));

  const providers = [...new Set(simAccounts.map((a) => a.provider))];
  const poolRates = new Map<
    string,
    { weeklyName: string; span: number; rate: (t: number) => number }
  >();
  const missingPacePools: string[] = [];

  for (const provider of providers) {
    const enabled = simAccounts.filter(
      (a) => a.provider === provider && !a.disabled,
    );
    if (enabled.length < 2) continue;
    const weeklyName = poolWeeklyWindowName(enabled, now);
    if (!weeklyName) continue;
    const span = windowSpan(weeklyName);
    if (!span) continue;
    const rate = poolPaceRate(json, provider, weeklyName, pace, now);
    if (rate) poolRates.set(provider, { weeklyName, span, rate });
    else missingPacePools.push(provider);
  }

  const trails: Record<string, PolicyTrailPoint[][]> = {};
  for (const a of simAccounts) {
    if (!a.disabled) trails[a.id] = [[trailPoint(a, now)]];
  }

  const findOrCreateWeekly = (
    a: QuotaAccount,
    name: string,
    t: number,
  ): QuotaWindow => {
    let w = a.windows.find((x) => x.name === name);
    if (!w) {
      w = { name, used: 0, resetAt: null, status: null, observedAt: t };
      a.windows.push(w);
    }
    return w;
  };

  for (let t = now; t < end; ) {
    const dt = Math.min(HOUR, end - t);
    const next = t + dt;

    for (const [provider, { weeklyName, span, rate }] of poolRates) {
      const enabled = simAccounts.filter(
        (a) => a.provider === provider && !a.disabled,
      );

      // Clear expired windows and cooldowns at step start.
      for (const a of enabled) {
        if (a.coolingUntil !== null && a.coolingUntil <= t) {
          a.coolingUntil = null;
        }
        for (const w of a.windows) {
          if (w.resetAt !== null && w.resetAt <= t) {
            w.used = 0;
            w.resetAt = null;
          }
        }
      }

      // Apply the policy's recommended priority tiers at time t (with hysteresis + pool context).
      const poolCtx = computePoolContext(enabled, t);
      const prio = new Map<string, number>();
      for (const a of enabled) {
        const d = evaluateAccountPolicy(a, t, poolCtx);
        const p = d.recommendedPriority ?? 0;
        prio.set(a.id, p);
        a.priority = p;
      }

      // Route step spend to highest priority tier with room, shared evenly on ties.
      let use = (rate(t) * dt) / HOUR;
      while (use > 1e-9) {
        const candidates = enabled.filter((a) => {
          if (a.coolingUntil !== null && a.coolingUntil > t) return false;
          const w = a.windows.find((x) => x.name === weeklyName);
          return !w || w.used < 1 - 1e-9;
        });
        if (!candidates.length) break;
        const bestPrio = Math.max(
          ...candidates.map((a) => prio.get(a.id) ?? 0),
        );
        const tier = candidates.filter(
          (a) => (prio.get(a.id) ?? 0) === bestPrio,
        );
        const share = use / tier.length;
        use = 0;
        for (const a of tier) {
          const w = findOrCreateWeekly(a, weeklyName, t);
          if (w.resetAt === null) w.resetAt = t + span;
          const take = Math.min(share, 1 - w.used);
          w.used += take;
          w.observedAt = next;
          a.observedAt = next;
          use += share - take;
          if (w.used >= 1 - 1e-9 && !hasCredits(a)) {
            a.coolingUntil = w.resetAt;
          }
        }
      }
    }

    // Record step end positions; split polyline if an account crossed a reset.
    for (const a of simAccounts) {
      if (a.disabled) continue;
      const segs = trails[a.id];
      if (!segs) continue;
      const wBefore = accountPolicyWindows(a, t).weekly;
      const resetNow = Boolean(wBefore?.resetAt && wBefore.resetAt <= next);
      if (resetNow) {
        for (const w of a.windows) {
          if (w.resetAt !== null && w.resetAt <= next) {
            w.used = 0;
            w.resetAt = null;
          }
        }
        if (a.coolingUntil !== null && a.coolingUntil <= next) {
          a.coolingUntil = null;
        }
        segs.push([trailPoint(a, next)]);
      } else {
        segs[segs.length - 1]?.push(trailPoint(a, next));
      }
    }

    t = next;
  }

  // Restore original proxy priorities on the cloned accounts only for diff display?
  // Keep original currentPriority from json.accounts so the console accurately
  // shows "current -> simulated recommended" rather than hiding the diff.
  const origPriority = new Map(
    json.accounts.map((a) => [a.id, a.priority ?? 0]),
  );
  for (const a of simAccounts) {
    a.priority = origPriority.get(a.id) ?? 0;
  }

  return {
    at: end,
    pace,
    view: evaluateQuotaPolicy(simAccounts, runtimeByProvider, end),
    accounts: simAccounts,
    trails,
    missingPacePools,
  };
}
