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
  windowBinds,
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
  /** Lead before a weekly reset at which to wake up and fetch, so the history samples the week's last use. */
  preResetWakeMs: 2 * MINUTE,
  /** The shortest session affinity that the policy assumes: under it, a bound chat leaves its cached account too soon. */
  minAffinityMs: 4 * HOUR,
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

/**
 * Manual override priorities, highest first: the five tiers plus +3 and −3
 * to place one account above or below a tied tier.
 */
export const OVERRIDE_PRIORITIES: readonly {
  priority: number;
  label: string;
}[] = [
  { priority: 3, label: "Above +2" },
  ...POLICY_TIERS.map(({ priority, label }) => ({ priority, label })),
  { priority: -3, label: "Below −2" },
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
      "Only account priority is adjusted — never weight 0 or disabled. CLIProxyAPI's 24h session affinity outranks priority, so running conversations stay pinned to their cached account while new sessions follow the updated tiers. The one exception is Fable's exclusion, which acts before affinity, so bound Fable chats on that account move too.",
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
    id: "fable",
    title: "Fable's own week",
    detail:
      "Fable is the only Claude model with a weekly quota of its own (7d_oi). From 95% of it an account gets no +1 or +2. Once it is used up while the shared week has room and a peer still serves Fable, ama sets the account's excluded_models to claude-fable-*: new Fable sessions go to the peers, and the shared week may promote the account for the other models. ama clears only the exclusion that it wrote: when Fable resets, when no peer has Fable room, or when routing turns off.",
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

/**
 * Robert's own priority for one account, which replaces the policy's while
 * the pool's routing is on, until the account's week resets or he removes
 * it (BRIEF.org, "Manual overrides").
 */
export interface PolicyOverride {
  /** Priority from -3 to +3 (the tiers' -2 to +2, plus +3/-3 to untie an account). */
  priority: number;
  /** The account's weekly reset when he set it, in ms, or null for an account without one: then it lasts until he removes it. */
  until: number | null;
}

/** The override, if it still holds at `now`. */
export const liveOverride = (
  override: PolicyOverride | undefined,
  now: number,
): PolicyOverride | null =>
  override && (override.until === null || now < override.until)
    ? override
    : null;

/** Whether `v` is a capacity that Robert may set: a whole percent from 1% to 99%, since 100% is the full quota, which no capacity means. */
export const isCapacity = (v: unknown): v is number =>
  typeof v === "number" &&
  v >= 0.01 &&
  v <= 0.99 &&
  Math.abs(v * 100 - Math.round(v * 100)) < 1e-9;

/** What POST /api/quota/policy takes: a pool's switch, an apply now, an account's override, which a null priority removes, or an account's capacity, which null removes. */
export type QuotaPolicyRequest =
  | { provider: string; enabled: boolean }
  | { action: "apply" }
  | { account: string; priority: number | null }
  | { account: string; capacity: number | null };

export interface AccountPolicyDecision {
  id: string;
  /** Underlying CLIProxyAPI account id when this entry represents one window group (e.g. Antigravity's gemini/claude). Omit when `id` is the account id. */
  accountId?: string;
  /** Window group name (e.g. "gemini", "claude") for group-scoped pools without an account-wide weekly window. */
  group?: string;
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
  /** [FABLE_MODELS] while the policy wants new Fable sessions off this account, or null. */
  recommendedExcludedModels: string[] | null;
  /** The excluded_models that ama wrote and owns on this account, or null. The proxy's list of accounts does not report the field, so this is all that ama knows of it. */
  managedExcludedModels: string[] | null;
  /** The excluded_models that ama wants: its own exclusion, [] to clear it, or null to leave the proxy's list alone. */
  targetExcludedModels: string[] | null;
  /** Error from the last patch attempt for this account, or null. */
  lastError?: string | null;
  /** Robert's override that holds now, or null. While the pool's routing is on, it decides targetPriority; recommendedPriority stays the policy's. */
  override: PolicyOverride | null;
}

export interface PoolPolicyRuntime {
  enabled: boolean;
  resetPending: boolean;
  lastAppliedAt: number | null;
  lastError: string | null;
  /** Per-account patch errors from the last apply attempt, by account id. */
  accountErrors?: Record<string, string>;
  /** The excluded_models that ama wrote and owns, by account id. */
  managedExclusions?: Record<string, string[]>;
  /** When the pool's policy was last turned on, or null when unknown (turned on before ama recorded it). */
  enabledSince?: number | null;
  /** When the pool turns stale unless an apply succeeds first, or null when unknown. */
  staleAt?: number | null;
  /** The pool's routing events of the last 7 days. */
  events?: PoolEventSummary;
  /** Robert's overrides, by account id. */
  overrides?: Record<string, PolicyOverride>;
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
  /** Coolest 5h utilization among the accounts that the first pass leaves at priority 0 or above (0 when one omits 5h), or null. */
  minLive5h: number | null;
  /** Whether idle accounts are being held back at -1 to avoid clustering within 18h of another reset. */
  declusterActive: boolean;
  notes: string[];
  /** When the pool's policy was last turned on, or null when unknown. */
  enabledSince: number | null;
  /** When the pool turns stale unless an apply succeeds first, or null while it is off or ineligible. The page checks it against its own clock, since a server that stopped applying may stop sending answers too. */
  staleAt: number | null;
  /** Whether staleAt had passed when the server evaluated the view. */
  stale: boolean;
  /** The pool's routing events of the last 7 days. */
  events?: PoolEventSummary;
}

export interface QuotaPolicyView {
  evaluatedAt: number;
  rules: typeof POLICY_RULES;
  tiers: readonly PolicyTierInfo[];
  constraints: readonly PolicyConstraintInfo[];
  pools: PoolPolicyView[];
  /** Earliest scheduled wake-up across enabled eligible pools, or null. */
  nextWakeAt: number | null;
  /** CLIProxyAPI's routing configuration, or null before the server asked. */
  proxyRouting?: ProxyRoutingConfig | null;
  /** The newest recorded routing events, newest first. */
  recentEvents?: QuotaPolicyEvent[];
}

/** CLIProxyAPI's active routing configuration, as reported by GET /v0/management/config. */
export interface ProxyRoutingConfig {
  /** Active strategy: "round-robin", "weighted-round-robin", "fill-first", or null when unknown. */
  strategy: string | null;
  /** Whether universal session-sticky routing is enabled, or null when unknown. */
  sessionAffinity: boolean | null;
  /** How long session affinity keeps a chat on its account, in ms, as the proxy runs it, or null when affinity is off or unknown. */
  sessionAffinityTtlMs: number | null;
  /** Non-null when reading the proxy's config failed. */
  error?: string | null;
}

/** One recorded routing policy event in quota-policy-events.jsonl. */
export type QuotaPolicyEvent =
  | {
      at: number;
      kind: "patch";
      provider: string;
      accountId: string;
      label: string;
      tier: PolicyTier;
      fromPriority: number;
      toPriority: number;
      fromExcluded?: string[];
      toExcluded?: string[];
      reason: string;
    }
  | {
      /** The policy changed its priority for an account whose override the proxy keeps (BRIEF.org, "Manual overrides"). */
      at: number;
      kind: "held";
      provider: string;
      accountId: string;
      label: string;
      tier: PolicyTier;
      /** The policy's priority at the apply before, and now. */
      fromPriority: number;
      toPriority: number;
      /** The override's priority, which the account keeps. */
      override: number;
      reason: string;
    }
  | {
      at: number;
      kind: "cooldown";
      provider: string;
      accountId: string;
      label: string;
      scope: "credential" | "model";
      model?: string;
      reason?: string;
      retryAt: number;
    }
  | {
      at: number;
      kind: "credits";
      provider: string;
      accountId: string;
      label: string;
      balance: number;
      delta: number | null;
      unlimited: boolean;
    };

/** Compact rolling 7-day summary of recorded routing events for one provider pool. */
export interface PoolEventSummary {
  /** Priority / exclusion patches applied in the last 7 days. */
  patches: number;
  /** Credential-wide cooldown starts observed in the last 7 days. */
  credentialCooldowns: number;
  /** Model-scoped cooldown starts observed in the last 7 days. */
  modelCooldowns: number;
  /** Net Codex credits spent (positive = consumed) in the last 7 days, or null when no balance was seen in the last 35 days. */
  creditsSpent: number | null;
}

/**
 * How the proxy's routing differs from what the policy assumes, as plain
 * phrases, or none when it matches: weighted round-robin among tied
 * accounts, and session affinity that keeps a chat on its cached account
 * for hours.
 */
export function routingDrift(
  r: ProxyRoutingConfig | null | undefined,
): string[] {
  if (!r || r.error || r.strategy === null)
    return ["ama could not read the proxy's routing config"];
  const drift: string[] = [];
  if (r.strategy !== "weighted-round-robin")
    drift.push(
      `the strategy is ${r.strategy}, not weighted-round-robin, so tied accounts do not share by weight`,
    );
  if (r.sessionAffinity !== true)
    drift.push("session affinity is off, so a chat can leave its cache");
  else if (
    r.sessionAffinityTtlMs !== null &&
    r.sessionAffinityTtlMs < POLICY_RULES.minAffinityMs
  )
    drift.push(
      `session affinity lasts ${formatDuration(r.sessionAffinityTtlMs)}, under ${formatDuration(POLICY_RULES.minAffinityMs)}, so a chat can leave its cache`,
    );
  return drift;
}

const POOL_ORDER = ["claude", "codex", "antigravity", "xai"];

/**
 * The account's windows as the routing policy reads them: each window's use
 * against Robert's capacity of the account, so at a capacity of 60% a window
 * 30% used reads 50%, and 60% reads 100%, the policy's over-limit. The
 * look-ahead spends and fills the windows themselves, which the provider
 * limits at 100%. The quotient is rounded to 9 digits, so that 30% of 75%
 * reads 40%, as the rules' thresholds do, not 39.999…%.
 */
function policyWindows(account: QuotaAccount): QuotaWindow[] {
  const c = account.capacity;
  return c === undefined
    ? account.windows
    : account.windows.map((w) => ({
        ...w,
        used: Math.round((w.used / c) * 1e9) / 1e9,
      }));
}

function summarizeWindows(
  entries: { w: QuotaWindow; span: number }[],
  now: number,
): { weekly: PolicyWindowSummary | null; short: ShortWindowSummary | null } {
  if (!entries.length) return { weekly: null, short: null };

  // Longest span >= 2 days is the weekly budget window.
  const weeklyEntry = entries
    .filter((x) => x.span >= 2 * DAY)
    .sort((a, b) => b.span - a.span)[0];

  // Shortest other window is the short rate-limit guard (e.g. 5h).
  const shortEntry = entries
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
  for (const w of policyWindows(account)) {
    const parsed = parseWindow(w.name);
    const span = windowSpan(w.name);
    if (!parsed || parsed.before || parsed.after || !span) continue;
    unqualified.push({ w, span });
  }
  return summarizeWindows(unqualified, now);
}

/**
 * Extracts per-group weekly and short windows for providers whose quotas are
 * scoped to model groups (such as Antigravity's `gemini 7d`/`gemini 5h` and
 * `claude 7d`/`claude 5h`). Ordered with Gemini first, matching the quota page.
 */
export function accountGroupWindows(
  account: QuotaAccount,
  now: number,
): {
  group: string;
  weekly: PolicyWindowSummary;
  short: ShortWindowSummary | null;
}[] {
  const byGroup = new Map<string, { w: QuotaWindow; span: number }[]>();
  for (const w of policyWindows(account)) {
    const parsed = parseWindow(w.name);
    const span = windowSpan(w.name);
    if (!parsed?.before || parsed.after || !span) continue;
    const list = byGroup.get(parsed.before) ?? [];
    list.push({ w, span });
    byGroup.set(parsed.before, list);
  }
  const names = [...byGroup.keys()].sort(
    (a, b) =>
      Number(b === "gemini") - Number(a === "gemini") || a.localeCompare(b),
  );
  const out: {
    group: string;
    weekly: PolicyWindowSummary;
    short: ShortWindowSummary | null;
  }[] = [];
  for (const group of names) {
    const { weekly, short } = summarizeWindows(byGroup.get(group) ?? [], now);
    if (weekly) out.push({ group, weekly, short });
  }
  return out;
}

/** The warning of an account whose week is used up and that spends Codex credits. */
export const CREDITS_WARNING =
  "At 100% weekly with credits: existing bound sessions stay on this account via session affinity; new sessions go to higher-priority accounts.";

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
  /** Lowest 5h utilization among the pool's accounts at priority 0 or above with the valve off (omitted 5h counts as 0), or null. */
  minLive5h: number | null;
  /** True when waking an idle account now would cluster within declusterSepMs of an active reset while a peer has room. */
  declusterActive: boolean;
  /** How many live accounts of the pool still serve Fable. */
  fableRoom: number;
}

/** The pattern that ama writes into an account's excluded_models to take Fable off it. */
export const FABLE_MODELS = "claude-fable-*";

/**
 * Fable's own weekly use on a Claude account, or null without one. Fable is
 * the only Claude model with a weekly quota of its own: a model's 7-day
 * window that binds Fable (windowBinds), as 7d_oi in Anthropic's headers.
 * The proxy's Fable cooldown for quota counts as 100%, unless the whole
 * account cools down, which says nothing of Fable. Other cooldowns, such as
 * one after a 503, say nothing of its quota either.
 */
export function fableQuota(
  account: QuotaAccount,
  now: number,
): { used: number; resetAt: number | null; detail: string } | null {
  if (account.provider !== "claude") return null;
  const cooling = account.coolingUntil !== null && account.coolingUntil > now;
  const cooldown = cooling
    ? undefined
    : account.modelCooldowns?.find(
        (c) =>
          c.model.startsWith("claude-fable-") &&
          c.reason === "quota" &&
          c.retryAt > now,
      );
  if (cooldown)
    return {
      used: 1,
      resetAt: cooldown.retryAt,
      detail: `Fable in cooldown until ${quotaTime(cooldown.retryAt, now)}`,
    };
  let top: QuotaWindow | null = null;
  for (const w of policyWindows(account)) {
    if (!parseWindow(w.name)?.after || windowSpan(w.name) !== 7 * DAY) continue;
    if (!windowBinds(w.name, "claude-fable", null)) continue;
    if (w.resetAt !== null && w.resetAt <= now) continue;
    if (!top || w.used > top.used) top = w;
  }
  return (
    top && {
      used: top.used,
      resetAt: top.resetAt,
      detail: `Fable's ${top.name} at ${pct(top.used)}`,
    }
  );
}

const excludesFable = (account: QuotaAccount) =>
  account.excludedModels?.includes(FABLE_MODELS) === true;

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

/**
 * Precomputes the pool's reset de-clustering and Fable room for enabled
 * accounts. The 5h pressure valve stays off (minLive5h null): it needs the
 * accounts' tiers first, which evaluatePool computes.
 */
export function computePoolContext(
  enabledAccounts: QuotaAccount[],
  now: number,
): PoolPolicyContext {
  let hasActivePeerWithRoom = false;
  let fableRoom = 0;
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
    const serves = (a.weight ?? 1) > 0 && !excludesFable(a);
    if (serves && (fableQuota(a, now)?.used ?? 0) < 1) fableRoom++;
    const sUsed = short?.resetAt ? short.used : 0;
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

  return { minLive5h: null, declusterActive, fableRoom };
}

type BaseDecision = Omit<
  AccountPolicyDecision,
  | "targetPriority"
  | "action"
  | "managedExcludedModels"
  | "targetExcludedModels"
  | "override"
>;

/**
 * Evaluates a pool's accounts in two passes. The first runs with the 5h
 * pressure valve off. The coolest 5h among the accounts that it leaves at
 * priority 0 or above is the valve's reference, so an account that the
 * policy holds back itself, as an idle one at -1 for de-clustering, cannot
 * push a busy peer down to its own tier. The second pass runs with the valve.
 */
export function evaluatePool(
  accounts: QuotaAccount[],
  now: number,
): { context: PoolPolicyContext; decisions: BaseDecision[] } {
  const context = computePoolContext(
    accounts.filter((a) => !a.disabled),
    now,
  );
  const first = accounts.map((a) => evaluateAccountPolicy(a, now, context));
  let minLive5h: number | null = null;
  for (const d of first) {
    if (d.recommendedPriority === null || d.recommendedPriority < 0) continue;
    if (d.tier === "hold") continue;
    // The proxy never routes to an account of weight 0.
    if (d.currentWeight !== null && d.currentWeight <= 0) continue;
    const used = d.short?.resetAt ? d.short.used : 0;
    minLive5h = minLive5h === null ? used : Math.min(minLive5h, used);
  }
  if (minLive5h === null) return { context, decisions: first };
  const valved = { ...context, minLive5h };
  return {
    context: valved,
    decisions: accounts.map((a) => evaluateAccountPolicy(a, now, valved)),
  };
}

/** Evaluates one account's (or group's) recommended tier and priority under the policy. */
export function evaluateAccountPolicy(
  account: QuotaAccount,
  now: number,
  poolCtx?: PoolPolicyContext,
  groupEntry?: {
    group: string;
    weekly: PolicyWindowSummary;
    short: ShortWindowSummary | null;
  },
): BaseDecision {
  const currentPriority = account.priority ?? 0;
  const currentWeight = account.weight ?? null;
  const warnings: string[] = [];

  if (currentWeight !== null && currentWeight <= 0) {
    warnings.push(
      `Proxy weight is ${currentWeight} (excludes account even for bound sessions); ama leaves weight untouched.`,
    );
  }

  const { weekly, short } = groupEntry
    ? { weekly: groupEntry.weekly, short: groupEntry.short }
    : accountPolicyWindows(account, now);

  // Fable's own week. Once it is used up while the shared week has room and
  // a peer still serves Fable, ama excludes Fable here, so its new sessions
  // go to the peers and the other models may drain the shared week. Short of
  // that, Fable near or at its cap only withholds promotions.
  const excludedModels = account.excludedModels ?? [];
  const fable = account.disabled ? null : fableQuota(account, now);
  const manual = excludedModels.filter((m) => m !== FABLE_MODELS);
  const excludeFable =
    fable !== null &&
    fable.used >= 1 &&
    (weekly?.used ?? 0) < POLICY_RULES.nearWeekly &&
    (poolCtx?.fableRoom ?? 0) > 0 &&
    manual.length === 0;
  const capFable =
    fable !== null && fable.used >= POLICY_RULES.nearWeekly && !excludeFable;
  if (excludeFable) {
    warnings.push(
      `${fable.detail}: ama excludes ${FABLE_MODELS} here, so new Fable sessions go to peers with Fable room while other models use this account's shared week.`,
    );
  } else if (fable !== null && fable.used >= 1 && manual.length > 0) {
    warnings.push(
      `${fable.detail}, but the proxy already excludes ${manual.join(", ")} here; ama adds no exclusion of its own.`,
    );
  }

  const cooling = account.coolingUntil !== null && account.coolingUntil > now;
  const decide = (
    recommendedPriority: number | null,
    tier: PolicyTier,
    reason: string,
  ): BaseDecision => ({
    id: groupEntry ? `${account.id}#${groupEntry.group}` : account.id,
    ...(groupEntry && { accountId: account.id, group: groupEntry.group }),
    label: groupEntry
      ? `${account.label} · ${groupEntry.group}`
      : account.label,
    provider: account.provider,
    disabled: account.disabled,
    currentPriority,
    currentWeight,
    recommendedPriority,
    tier,
    // The numbers of the reason are those against the capacity.
    reason:
      account.capacity === undefined ||
      tier === "disabled" ||
      tier === "hold" ||
      cooling
        ? reason
        : `${reason}, at a capacity of ${pct(account.capacity)}`,
    weekly,
    short,
    warnings,
    recommendedExcludedModels: excludeFable ? [FABLE_MODELS] : null,
  });

  // 1. Disabled -> skip
  if (account.disabled)
    return decide(null, "disabled", "Disabled in CLIProxyAPI");

  // 2. Active credential cooldown from CLIProxyAPI itself always demotes to -2,
  // even if the provider's live /usage endpoint failed to answer.
  if (cooling && account.coolingUntil !== null) {
    return decide(
      -2,
      "over",
      `In cooldown until ${quotaTime(account.coolingUntil, now)}`,
    );
  }

  // 3. Hold priority unchanged if CLIProxyAPI reports an auth error, if live
  // fetch failed and last observation is stale, or if no quota observation has
  // ever been seen for this account.
  const proxyErr = proxyErrorMessage(account, now);
  if (isAuthError(account, now) && proxyErr) {
    warnings.push(
      `Auth error (${proxyErr}) — re-authenticate or disable this account in CLIProxyAPI.`,
    );
    return decide(
      currentPriority,
      "hold",
      `Proxy auth error (${proxyErr}); holding priority ${currentPriority}`,
    );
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
    return decide(currentPriority, "hold", reason);
  }

  // 4. Over limit -> -2
  if (weekly !== null && weekly.used >= 1) {
    // Credits pay only once the week itself is used up, not the capacity.
    const credits =
      hasCredits(account) && weekly.used * (account.capacity ?? 1) >= 1 - 1e-6;
    if (credits) warnings.push(CREDITS_WARNING);
    return decide(
      -2,
      "over",
      credits
        ? "Weekly limit reached (100% — spends credits)"
        : "Weekly limit reached (100%)",
    );
  }
  if (short !== null && short.used >= 1) {
    return decide(-2, "over", `${short.name} limit reached (100%)`);
  }

  // 5. Monotonic weekly near-limit cut -> -1
  if (
    weekly !== null &&
    weekly.used >= POLICY_RULES.nearWeekly &&
    weekly.elapsed !== null &&
    weekly.elapsed < POLICY_RULES.nearWeekly
  ) {
    return decide(
      -1,
      "near",
      `Reached ${pct(weekly.used)} of ${weekly.name} before ${pct(POLICY_RULES.nearWeekly)} elapsed (${pct(weekly.elapsed)} elapsed)`,
    );
  }

  // 6. Absolute 5h near-limit guard -> -1
  if (
    short !== null &&
    short.used >= POLICY_RULES.shortNear &&
    short.timeLeftMs !== null &&
    short.timeLeftMs > POLICY_RULES.shortNearMinLeftMs
  ) {
    return decide(
      -1,
      "near",
      `${short.name} at ${pct(short.used)} with ${formatDuration(short.timeLeftMs)} left`,
    );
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
    return decide(
      -1,
      "near",
      `${short.name} at ${pct(short.used)} (${pts(short.used - poolCtx.minLive5h)} hotter than coolest peer) with ${formatDuration(short.timeLeftMs)} left`,
    );
  }

  // 8. Urgency Wedge -> +2 (urgent) or +1 (behind pace), unless the 5h
  // window or Fable's own week holds the promotion back.
  const u2Thresh =
    currentPriority >= 2
      ? POLICY_RULES.urgency2Exit
      : POLICY_RULES.urgency2Enter;
  const u1Thresh =
    currentPriority >= 1
      ? POLICY_RULES.urgency1Exit
      : POLICY_RULES.urgency1Enter;
  const shortUsed = short?.resetAt ? short.used : 0;
  const urgency =
    weekly !== null && weekly.resetAt !== null ? weekly.urgency : null;
  const wants2 = urgency !== null && urgency >= u2Thresh;
  const wants1 = urgency !== null && urgency >= u1Thresh;
  const promote = wants2
    ? shortUsed < POLICY_RULES.shortPromote2Max
      ? 2
      : 0
    : wants1 && shortUsed < POLICY_RULES.shortPromote1Max
      ? 1
      : 0;

  if (weekly !== null && urgency !== null && promote > 0 && !capFable) {
    return promote === 2
      ? decide(
          2,
          "expiring",
          `Needs ${urgency.toFixed(2)}× pace (${pct(Math.max(0, 1 - weekly.used))} left in ${formatDuration(weekly.timeLeftMs ?? 0)})`,
        )
      : decide(
          1,
          "behind",
          `Needs ${urgency.toFixed(2)}× pace (${pct(weekly.used)} used vs ${pct(weekly.elapsed ?? 0)} elapsed)`,
        );
  }

  // 9. One-time 18h de-clustering for idle accounts (on-use clocks) -> -1
  const isIdle = !weekly || (weekly.resetAt === null && weekly.used === 0);
  if (poolCtx?.declusterActive && isIdle) {
    return decide(
      -1,
      "near",
      "Idle — holding back so its next week does not cluster within 18h of another reset",
    );
  }

  // 10. Normal -> 0
  let reason: string;
  if (!weekly || weekly.resetAt === null) {
    reason = "Idle — no active weekly window";
  } else if (promote > 0 && fable !== null) {
    reason = `Behind ${weekly.name} pace (${weekly.urgency?.toFixed(2)}×), held at normal while ${fable.detail}`;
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
  return decide(0, "normal", reason);
}

/**
 * Computes the next scheduled wake-up timestamp (ms) for a pool's enabled
 * accounts: a minute after each reset or cooldown end, and for a weekly
 * window also two minutes before its reset, so the history samples the
 * week's last use. Once that pre-reset wake has passed, the reset's own
 * wake follows.
 */
function poolNextWake(accounts: QuotaAccount[], now: number): number | null {
  let earliest: number | null = null;
  const consider = (at: number | null, weekly = false) => {
    if (at === null || at <= now) return;
    const before = at - POLICY_RULES.preResetWakeMs;
    const wake =
      weekly && before > now ? before : at + POLICY_RULES.wakeAfterResetMs;
    if (earliest === null || wake < earliest) earliest = wake;
  };
  for (const a of accounts) {
    if (a.disabled) continue;
    consider(a.coolingUntil);
    consider(fableQuota(a, now)?.resetAt ?? null, true);
    const { weekly, short } = accountPolicyWindows(a, now);
    consider(weekly?.resetAt ?? null, true);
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

    const { context: poolCtx, decisions: bases } = eligible
      ? evaluatePool(poolAccounts, now)
      : {
          context: { minLive5h: null, declusterActive: false, fableRoom: 0 },
          decisions: poolAccounts.flatMap((a) => {
            if (!hasWeekly && !a.disabled) {
              const groups = accountGroupWindows(a, now);
              if (groups.length)
                return groups.map((g) =>
                  evaluateAccountPolicy(a, now, undefined, g),
                );
            }
            return [evaluateAccountPolicy(a, now)];
          }),
        };

    const decisions: AccountPolicyDecision[] = bases.map((base) => {
      const lastError = base.group
        ? null
        : (rt.accountErrors?.[base.id] ?? null);
      const live = rt.enabled && eligible;
      // ama clears only the exclusion that it wrote.
      const managedExcludedModels = base.group
        ? null
        : (rt.managedExclusions?.[base.id] ?? null);
      const wanted =
        live && base.tier === "hold"
          ? managedExcludedModels !== null
          : live && base.recommendedExcludedModels !== null;
      const targetExcludedModels = wanted
        ? [FABLE_MODELS]
        : managedExcludedModels
          ? []
          : null;
      const override = base.group
        ? null
        : liveOverride(rt.overrides?.[base.id], now);
      const next = (
        targetPriority: number | null,
        action: PolicyAction,
      ): AccountPolicyDecision => ({
        ...base,
        targetPriority,
        action,
        managedExcludedModels,
        targetExcludedModels,
        lastError,
        override,
      });
      if (base.disabled) return next(null, "skip");
      if (live) {
        // Robert's word wins over the policy, also over a hold.
        if (override)
          return next(
            override.priority,
            override.priority === base.currentPriority ? "keep" : "set",
          );
        if (base.tier === "hold") return next(base.currentPriority, "hold");
        const target = base.recommendedPriority ?? 0;
        return next(target, target === base.currentPriority ? "keep" : "set");
      }
      if (!rt.enabled && rt.resetPending && !base.group) {
        return next(0, base.currentPriority === 0 ? "keep" : "reset");
      }
      // Policy is off and neutral: show preview of what enabling would do.
      if (!eligible) return next(null, "skip");
      if (base.tier === "hold") return next(null, "hold");
      return next(
        null,
        base.recommendedPriority !== null &&
          base.recommendedPriority !== base.currentPriority
          ? "would-set"
          : "keep",
      );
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
        d.action === "set" ||
        d.action === "reset" ||
        d.action === "would-set" ||
        (d.targetExcludedModels !== null &&
          d.targetExcludedModels.length > 0 !==
            (d.managedExcludedModels !== null)),
    ).length;

    const notes: string[] = [];
    if (
      provider === "codex" &&
      decisions.some((d) => !d.disabled && d.warnings.includes(CREDITS_WARNING))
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
      enabledSince: rt.enabledSince ?? null,
      staleAt: rt.enabled && eligible ? (rt.staleAt ?? null) : null,
      stale:
        rt.enabled &&
        eligible &&
        rt.staleAt !== undefined &&
        rt.staleAt !== null &&
        now >= rt.staleAt,
      ...(rt.events && { events: rt.events }),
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

/** Whether at least one pool with weekly windows has rate data for `pace`. */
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
    for (const { weeklyName } of poolWeeklyStreams(enabled, now)) {
      const h = json.history.find(
        (x) => x.provider === provider && x.name === weeklyName,
      );
      if (pace === "recent" && h?.recent !== null && h?.recent !== undefined)
        return true;
      if (pace === "usual" && h?.usual !== null && h?.usual !== undefined)
        return true;
    }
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

/**
 * The weekly window streams that a pool's enabled accounts track for pace
 * simulation: either its account-wide weekly window (routed when >= 2 accounts),
 * or each group-scoped weekly window (e.g. Antigravity's `gemini 7d`, `claude 7d`).
 */
function poolWeeklyStreams(
  enabled: QuotaAccount[],
  now: number,
): { weeklyName: string; group: string | null; routed: boolean }[] {
  if (!enabled.length) return [];
  const accountWide = poolWeeklyWindowName(enabled, now);
  if (accountWide) {
    return [
      { weeklyName: accountWide, group: null, routed: enabled.length >= 2 },
    ];
  }
  const seen = new Map<string, string>();
  for (const a of enabled) {
    for (const g of accountGroupWindows(a, now)) {
      if (!seen.has(g.group)) seen.set(g.group, g.weekly.name);
    }
  }
  return [...seen.entries()]
    .sort(
      ([a], [b]) =>
        Number(b === "gemini") - Number(a === "gemini") || a.localeCompare(b),
    )
    .map(([group, weeklyName]) => ({ weeklyName, group, routed: false }));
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

function windowSummaryAt(
  account: QuotaAccount,
  weeklyName: string | null,
  t: number,
): PolicyWindowSummary | null {
  if (weeklyName === null) return accountPolicyWindows(account, t).weekly;
  const w = policyWindows(account).find((x) => x.name === weeklyName);
  const span = w ? windowSpan(w.name) : null;
  return w && span ? summarizeWindows([{ w, span }], t).weekly : null;
}

function trailPoint(
  account: QuotaAccount,
  weeklyName: string | null,
  t: number,
): PolicyTrailPoint {
  const w = windowSummaryAt(account, weeklyName, t);
  const cool = account.coolingUntil !== null && account.coolingUntil > t;
  if (!w || w.elapsed === null) return { elapsed: null, used: 0, out: cool };
  return {
    elapsed: w.elapsed,
    used: Math.min(1, w.used),
    out: cool || w.used >= 1,
  };
}

interface TrailEntry {
  key: string;
  account: QuotaAccount;
  /** Specific group weekly window name, or null for account-wide weekly windows. */
  weeklyName: string | null;
}

function trailEntries(accounts: QuotaAccount[], now: number): TrailEntry[] {
  const hasWideByProvider = new Set<string>();
  for (const a of accounts) {
    if (!a.disabled && accountPolicyWindows(a, now).weekly !== null) {
      hasWideByProvider.add(a.provider);
    }
  }
  const out: TrailEntry[] = [];
  for (const a of accounts) {
    if (a.disabled) continue;
    if (!hasWideByProvider.has(a.provider)) {
      const groups = accountGroupWindows(a, now);
      if (groups.length) {
        for (const g of groups) {
          out.push({
            key: `${a.id}#${g.group}`,
            account: a,
            weeklyName: g.weekly.name,
          });
        }
        continue;
      }
    }
    out.push({ key: a.id, account: a, weeklyName: null });
  }
  return out;
}

/**
 * Simulates where the routing policy takes each pool `aheadMs` into the future
 * under `pace` ("idle" = clock only; "recent" | "window" | "usual" = hourly
 * forecast spend routed to the highest priority tier first and shared evenly
 * across tied accounts in that tier, or spread across accounts for pace-only pools).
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
      for (const entry of trailEntries(json.accounts, now)) {
        const p0 = trailPoint(entry.account, entry.weeklyName, now);
        const p1 = trailPoint(entry.account, entry.weeklyName, end);
        const w0 = windowSummaryAt(entry.account, entry.weeklyName, now);
        const resetCrossed = Boolean(w0?.resetAt && w0.resetAt <= end);
        trails[entry.key] = resetCrossed ? [[p0], [p1]] : [[p0, p1]];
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
  const activeStreams: {
    provider: string;
    weeklyName: string;
    group: string | null;
    routed: boolean;
    span: number;
    rate: (t: number) => number;
  }[] = [];
  const missingPacePools: string[] = [];

  for (const provider of providers) {
    const enabled = simAccounts.filter(
      (a) => a.provider === provider && !a.disabled,
    );
    const streams = poolWeeklyStreams(enabled, now);
    if (!streams.length) continue;
    let anyRate = false;
    for (const s of streams) {
      const span = windowSpan(s.weeklyName);
      if (!span) continue;
      const rate = poolPaceRate(json, provider, s.weeklyName, pace, now);
      if (rate) {
        activeStreams.push({ provider, ...s, span, rate });
        anyRate = true;
      }
    }
    if (!anyRate) missingPacePools.push(provider);
  }

  const entries = trailEntries(simAccounts, now);
  const trails: Record<string, PolicyTrailPoint[][]> = {};
  for (const entry of entries) {
    trails[entry.key] = [[trailPoint(entry.account, entry.weeklyName, now)]];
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

    // Clear expired windows and cooldowns at step start.
    for (const a of simAccounts) {
      if (a.disabled) continue;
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

    for (const {
      provider,
      weeklyName,
      group,
      routed,
      span,
      rate,
    } of activeStreams) {
      const enabled = simAccounts.filter(
        (a) => a.provider === provider && !a.disabled,
      );

      // Apply the policy's recommended priority tiers at time t for routable pools.
      const prio = routed
        ? new Map(
            evaluatePool(enabled, t).decisions.map((d) => [
              d.id,
              d.recommendedPriority ?? 0,
            ]),
          )
        : null;
      if (prio) {
        for (const a of enabled) a.priority = prio.get(a.id) ?? 0;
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
        const tier = prio
          ? (() => {
              const bestPrio = Math.max(
                ...candidates.map((a) => prio.get(a.id) ?? 0),
              );
              return candidates.filter(
                (a) => (prio.get(a.id) ?? 0) === bestPrio,
              );
            })()
          : candidates;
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
          if (group === null && w.used >= 1 - 1e-9 && !hasCredits(a)) {
            a.coolingUntil = w.resetAt;
          }
        }
      }
    }

    // Record step end positions; split polyline if an entry crossed a reset.
    const resets = entries.map((entry) => {
      const wBefore = windowSummaryAt(entry.account, entry.weeklyName, t);
      return Boolean(wBefore?.resetAt && wBefore.resetAt <= next);
    });
    for (const a of simAccounts) {
      if (a.disabled) continue;
      for (const w of a.windows) {
        if (w.resetAt !== null && w.resetAt <= next) {
          w.used = 0;
          w.resetAt = null;
        }
      }
      if (a.coolingUntil !== null && a.coolingUntil <= next) {
        a.coolingUntil = null;
      }
    }
    entries.forEach((entry, i) => {
      const segs = trails[entry.key];
      if (!segs) return;
      const pt = trailPoint(entry.account, entry.weeklyName, next);
      if (resets[i]) {
        segs.push([pt]);
      } else {
        segs[segs.length - 1]?.push(pt);
      }
    });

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
