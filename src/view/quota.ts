// The quota of Robert's model accounts, as GET /api/quota returns it
// (BRIEF.org, "Quota"), the rule that sums a provider's accounts into its
// pool, and the forecast's walk. The server reads the accounts from
// CLIProxyAPI (src/server/quota.ts). The pages and the CLI share this file,
// so it uses no Bun or DOM API.

import type { QuotaPolicyView } from "./quota-policy.ts";

/** A limit window of an account, as the account's newest response that named it said. */
export interface QuotaWindow {
  /** The window's name: Claude's own, such as "5h", "7d", or a model's "7d_oi", and for Codex its span, such as "7d", with a limit's name before it for a limit of its own. */
  name: string;
  /** The share used, from 0 on. An account over its limit can pass 1. */
  used: number;
  /** When the window starts anew, in ms, or null when the response did not say. */
  resetAt: number | null;
  /** The provider's verdict, such as "allowed", "allowed_warning", or "rejected", or null. */
  status: string | null;
  /** When the response came, in ms. */
  observedAt: number;
}

export interface QuotaAccount {
  /** The proxy's name of the account's file. */
  id: string;
  /** The proxy's provider: "claude", "codex", "antigravity", "xai", and so on. */
  provider: string;
  /** The account's label in the proxy, most often its email. */
  label: string;
  /** The account's plan, such as "pro", when the provider names it. */
  plan: string | null;
  disabled: boolean;
  /** Until when the proxy rests the account after it hit a limit, in ms, or null. */
  coolingUntil: number | null;
  /** The proxy's status of the account, such as "active" or "error", and its message. */
  status: string;
  message: string;
  /** When the numbers came: from the provider at the fetch, or else from the account's last response, in ms; null without numbers. */
  observedAt: number | null;
  /** Why the provider gave no numbers at the fetch, so the windows are those of the last response, or null. */
  error: string | null;
  /** Empty for a provider whose responses carry no quota, such as Antigravity and xai. */
  windows: QuotaWindow[];
  /** Codex's credits, which it spends once a window is used up. */
  credits: { balance: number | null; unlimited: boolean } | null;
  /** The proxy's counts of requests: in all, and per 10 minutes, oldest first. */
  requests: {
    success: number;
    failed: number;
    recent: { time: string; success: number; failed: number }[];
  };
  /** The proxy's routing priority for this account (higher wins for new sessions; 0 is default). */
  priority?: number;
  /** The proxy's explicit routing weight for this account, or null when unset/default. */
  weight?: number | null;
  /** The models that the proxy keeps off this account (its excluded_models), such as "claude-fable-*". */
  excludedModels?: string[];
  /** The proxy's cooldowns of single models on this account, such as Fable's at its own weekly limit. */
  modelCooldowns?: { model: string; retryAt: number; reason?: string }[];
  /** Robert's capacity for routing, a share of the quota above 0 and below 1, or absent for the full quota. ama's own setting, not the proxy's: the routing policy reads each window against it (BRIEF.org, "Capacity"). */
  capacity?: number;
}

/** A window of a pool: the mean of its accounts' use. */
export interface PoolWindow {
  name: string;
  used: number;
  /** The earliest reset of the accounts in the mean, in ms, or null. */
  resetAt: number | null;
  /** How many accounts the mean holds. */
  known: number;
}

/** A provider's accounts, which an agent of that provider uses in turn. */
export interface QuotaPool {
  provider: string;
  /** The accounts that are not disabled. */
  accounts: number;
  /** Total allowance in base plan units. Older snapshots counted each account once. */
  units?: number;
  /** Of these, the ones that no cooldown rests. */
  usable: number;
  windows: PoolWindow[];
}

/**
 * The newest request of a harness session through the proxy, which names
 * the account that the proxy's session affinity pinned the session to, or
 * that a failover moved it to.
 */
export interface QuotaSession {
  /** The harness's ID of the session: Claude Code's session, Codex's thread. */
  id: string;
  /** The account, as QuotaAccount.id names it. */
  account: string;
  model: string;
  /** When the request came, in ms. */
  at: number;
  /** The open or closed ama agent whose conversation the session is, workers included, or null for a session without one, such as a harness that an agent ran itself. */
  agent: { name: string; address: string; closed: boolean } | null;
}

export interface QuotaJson {
  /** When the server asked the proxy and the providers, in ms. */
  fetchedAt: number;
  accounts: QuotaAccount[];
  /** The sessions that the proxy served within its session affinity's time, newest first. */
  sessions?: QuotaSession[];
  pools: QuotaPool[];
  /** What the server's saved answers say of each pool's windows, for the forecast. */
  history: WindowHistory[];
  /** Evaluation and live state of the per-pool quota routing policy. */
  policy?: QuotaPolicyView;
}

/** A model's price in dollars per million tokens, as pushed in quota.json for notional cost estimates. */
export interface QuotaPrice {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** The models' prices, as the server sends them to the runners and the pages. */
export interface QuotaPrices {
  /** config.yaml's stats.prices overrides (checked before `prices`, matching Prices.of). */
  ownPrices?: Record<string, QuotaPrice>;
  /** Fetched model prices for main providers (dollars per million tokens) for local notional cost estimates. */
  prices?: Record<string, QuotaPrice>;
}

/** What the server pushes to each machine's runtime folder (quota.json) and sends on /api/events. */
export interface QuotaSnapshot extends QuotaPrices {
  quota: QuotaJson | null;
  error: string | null;
  /** Quota units used per unit token weight (weightOf), by "<provider> <window>" (from quota-seed calibration). */
  rates?: Record<string, number>;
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
export function priceOf<P extends QuotaPrice>(
  model: string,
  prices: Record<string, P>,
): (P & { from: string }) | null {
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

/** A model's price from a quota snapshot: Robert's own first, then the fetched one. */
export function snapshotPrice(
  model: string,
  snapshot: QuotaPrices | null,
): QuotaPrice | null {
  return (
    (snapshot?.ownPrices && priceOf(model, snapshot.ownPrices)) ||
    (snapshot?.prices && priceOf(model, snapshot.prices)) ||
    null
  );
}

/** A call's or turn's tokens, weighed by API price ratios: cache read 0.1, cache write 1.25, output 5. */
export const weightOf = (t: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}): number => t.input + 0.1 * t.cacheRead + 1.25 * t.cacheWrite + 5 * t.output;

const AUTH_ERROR_PATTERN =
  /\b(unauthori[sz]ed|invalid[_ -]?grant|refresh token|token.*(invalid|expired|revoked)|invalid.*token|re-?auth|authentication|account.*suspended)\b/i;

/**
 * Extracts a short, single-line error detail from a provider or proxy message
 * (JSON error body or plain text), or null when empty.
 */
export function extractErrorDetail(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let text = trimmed;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const nested =
        parsed.error && typeof parsed.error === "object"
          ? (parsed.error as Record<string, unknown>)
          : null;
      const picked =
        (typeof nested?.message === "string" && nested.message) ||
        (typeof parsed.message === "string" && parsed.message) ||
        (typeof parsed.detail === "string" && parsed.detail) ||
        (typeof parsed.error === "string" && parsed.error) ||
        (typeof parsed.error_description === "string" &&
          parsed.error_description);
      if (picked) text = picked;
    } catch {
      // Keep raw text when not valid JSON.
    }
  }
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return null;
  return compact.length > 160 ? `${compact.slice(0, 159)}…` : compact;
}

/**
 * The proxy's non-cooldown error message for an active account (e.g.
 * "unauthorized (refresh token invalid)"), or null when the account is
 * disabled, healthy, or merely resting in a quota cooldown.
 */
export function proxyErrorMessage(
  account: Pick<
    QuotaAccount,
    "disabled" | "status" | "message" | "coolingUntil"
  >,
  now: number,
): string | null {
  if (account.disabled) return null;
  if (account.status !== "error") return null;
  if ((account.coolingUntil ?? 0) > now) return null;
  return extractErrorDetail(account.message);
}

/**
 * Whether CLIProxyAPI reports an authentication / credential error on this
 * account (e.g. invalid refresh token), rather than a transient fetch failure
 * or quota cooldown.
 */
export function isAuthError(
  account: Pick<
    QuotaAccount,
    "disabled" | "status" | "message" | "coolingUntil"
  >,
  now: number,
): boolean {
  const msg = proxyErrorMessage(account, now);
  return msg !== null && AUTH_ERROR_PATTERN.test(msg);
}

/**
 * What the server's saved answers say of a pool's window
 * (src/server/quota-history.ts). Paces count base plan units per hour.
 */
export interface WindowHistory {
  provider: string;
  name: string;
  /** The pool's use per hour over the last 24 hours, or the last hour for a window of 5 hours; null while the history is shorter. */
  recent: number | null;
  /** The pool's use per hour at each hour of the week (hourOfWeek), over the saved weeks; null before a week of history. */
  usual: number[] | null;
  /** The pool's mean at past times, as the forecast counts it: [ms, share used], oldest first. */
  past: [number, number][];
  /** The time before which the samples are the seed's estimates from the transcripts, or null. */
  estimatedUntil: number | null;
  /** For a weekly window: the pool's use in each of the last 4 seven-day spans, oldest first, as a share of its accounts' limits, or null for a span that the history does not cover. */
  weeks: (number | null)[];
  /** For a weekly window: each account's use when one of its windows reset, the last that the history saw, oldest first. */
  ends: { account: string; at: number; used: number }[];
}

// OpenAI ranks the Pro tiers but publishes no exact weekly ratio. Use the
// price ratio as an estimate until we have comparable usage measurements.
const PRO_MAX_UNITS = 500 / 200;

export function planUnits(a: QuotaAccount): number {
  return a.provider === "codex" && a.plan === "promax" ? PRO_MAX_UNITS : 1;
}

export function planEstimate(pool: QuotaPool): string | null {
  return pool.units !== undefined && pool.units !== pool.accounts
    ? `Estimated allowance for Pro 500 (promax) is ${PRO_MAX_UNITS}× Pro 200, based on price.`
    : null;
}

/** Each account reports a fraction of its own allowance. */
export function poolUsage(windows: { used: number; units: number }[]): number {
  let used = 0;
  let total = 0;
  for (const w of windows) {
    used += Math.min(w.used, 1) * w.units;
    total += w.units;
  }
  return used / total;
}

/**
 * A pool's window is the mean use, weighted by plan, of the
 * accounts that named it, each counted up to 100%. A disabled account adds
 * nothing. An account in cooldown counts with its use, since it is used up
 * too. An account that did not name a window, as Claude leaves out the 5h
 * window while the 7d one binds, stays out of that window's mean.
 */
export function quotaPools(accounts: QuotaAccount[], now: number): QuotaPool[] {
  const providers = [...new Set(accounts.map((a) => a.provider))].sort();
  return providers.map((provider) => {
    const pool = accounts.filter((a) => a.provider === provider && !a.disabled);
    const names = [
      ...new Set(pool.flatMap((a) => a.windows.map((w) => w.name))),
    ];
    return {
      provider,
      accounts: pool.length,
      units: pool.reduce((sum, a) => sum + planUnits(a), 0),
      usable: pool.filter((a) => (a.coolingUntil ?? 0) <= now).length,
      windows: names.sort().map((name) => {
        const windows = pool.flatMap((a) =>
          a.windows
            .filter((w) => w.name === name)
            .map((w) => ({ ...w, units: planUnits(a) })),
        );
        const resets = windows
          .map((w) => w.resetAt)
          .filter((at): at is number => at !== null && at > now);
        return {
          name,
          used: poolUsage(windows),
          resetAt: resets.length ? Math.min(...resets) : null,
          known: windows.length,
        };
      }),
    };
  });
}

// ---------------------------------------------------------------------------
// What an agent shows of its pool (BRIEF.org, "Quota"): the pages share it.

/** A window with less than 10% left warns. */
export const WARN_USED = 0.9;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * The pool that a model draws on: the model decides it, not the harness, so
 * Claude Code on a GPT model draws on the Codex accounts. An Antigravity
 * model draws on its group's windows, as "gemini 7d". Null for a model that
 * no pool serves.
 */
export function modelPool(
  model: string,
): { provider: string; group: string | null } | null {
  const m = model.toLowerCase();
  if (m.startsWith("claude-")) return { provider: "claude", group: null };
  if (/^(gpt-|o\d)/.test(m)) return { provider: "codex", group: null };
  if (m.startsWith("gemini-"))
    return { provider: "antigravity", group: "gemini" };
  if (m.startsWith("grok-")) return { provider: "xai", group: null };
  return null;
}

/** A pool's name for people, such as "Claude" for "claude". */
export function poolName(provider: string): string {
  const names: Record<string, string> = {
    claude: "Claude",
    codex: "Codex",
    antigravity: "Antigravity",
    xai: "xAI",
  };
  return (
    names[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1)
  );
}

/**
 * A window's name, read: the group or limit before its span, as Antigravity's
 * "gemini 7d" and Codex's "<limit> 7d", the span, and the model after it, as
 * Claude's "7d_opus".
 */
export function parseWindow(name: string): {
  before: string | null;
  count: number;
  unit: string;
  after: string | null;
} | null {
  const m = /^(?:(.+) )?(\d+)([mhd])(?:_(.+))?$/.exec(name);
  if (!m) return null;
  return {
    before: m[1] ?? null,
    count: Number(m[2]),
    unit: m[3] as string,
    after: m[4] ?? null,
  };
}

/** A window's span in ms, such as 5 hours for "5h" and "gemini 5h", or null. */
export function windowSpan(name: string): number | null {
  const w = parseWindow(name);
  if (!w) return null;
  const unit = { m: 60_000, h: 3_600_000, d: DAY }[w.unit] ?? 0;
  return w.count * unit;
}

/** Anthropic's names of a model's own window that differ from the model's: its headers name Fable's week "7d_oi". */
const WINDOW_MODELS: Record<string, string> = { oi: "fable" };

const windowModel = (after: string | null): string | null =>
  after ? (WINDOW_MODELS[after.toLowerCase()] ?? after) : null;

/** A window's name for the quota page, such as "7 days", "7 days, fable", or "Gemini, 5 hours". */
export function windowLabel(name: string): string {
  const w = parseWindow(name);
  if (!w) return name;
  const units = { m: "minute", h: "hour", d: "day" }[w.unit] ?? w.unit;
  const span = `${w.count} ${units}${w.count === 1 ? "" : "s"}`;
  const before =
    w.before && w.before.charAt(0).toUpperCase() + w.before.slice(1);
  return [before, span, windowModel(w.after)].filter(Boolean).join(", ");
}

/**
 * A window's short name for a mode line, such as "7d" or "7d fable". An
 * Antigravity group goes, since an agent's model names it.
 */
export function windowShort(name: string, provider: string): string {
  const w = parseWindow(name);
  if (!w) return name;
  const span = `${w.count}${w.unit}`;
  const before = provider === "antigravity" ? null : w.before;
  return [span, windowModel(w.after), before].filter(Boolean).join(" ");
}

/**
 * Whether a pool's window binds a model: the pool's own windows, such as
 * Claude's "5h" and "7d", bind every model; a model's own window, as
 * "7d_opus", binds the models that it names (WINDOW_MODELS), and so does a
 * limit of its own, as Codex's "<limit> 7d"; an Antigravity model binds its
 * group's.
 */
export function windowBinds(
  name: string,
  model: string,
  group: string | null,
): boolean {
  const w = parseWindow(name);
  if (!w) return false;
  const m = model.toLowerCase();
  if (group) return w.before === group && !w.after;
  if (w.before) return m.includes(w.before.toLowerCase());
  const after = windowModel(w.after);
  if (after) return m.includes(after.toLowerCase());
  return true;
}

/** What an agent on a model shows of its pool. */
export interface ModelQuota {
  provider: string;
  /** The windows of the pool that bind the model. */
  windows: PoolWindow[];
  /** The weekly window that shows by default: the fullest of the model's 7-day windows. */
  week: PoolWindow | null;
  /** The windows with less than 10% left, the fullest first. */
  near: PoolWindow[];
  /** Every account of the pool rests in a cooldown now. */
  out: boolean;
  /** When the first resting account comes back, while out, or null. */
  backAt: number | null;
  /** The accounts of the pool that are not disabled. */
  accounts: number;
  /** Of these, the ones that no cooldown rests now. */
  usable: number;
}

/** What an agent on `model` shows of its pool at `now`, or null when no pool serves the model. */
export function modelQuota(
  quota: QuotaJson,
  model: string,
  now: number,
): ModelQuota | null {
  const which = modelPool(model);
  const pool = which && quota.pools.find((p) => p.provider === which.provider);
  if (!which || !pool) return null;
  const windows = pool.windows.filter((w) =>
    windowBinds(w.name, model, which.group),
  );
  const week = windows
    .filter((w) => windowSpan(w.name) === 7 * DAY)
    .reduce<PoolWindow | null>(
      (top, w) => (top && top.used >= w.used ? top : w),
      null,
    );
  // A cooldown ends by itself, so the accounts count at `now`, not at the fetch.
  const accounts = quota.accounts.filter(
    (a) => a.provider === which.provider && !a.disabled,
  );
  const resting = accounts
    .map((a) => a.coolingUntil ?? 0)
    .filter((until) => until > now);
  const out = accounts.length > 0 && resting.length === accounts.length;
  return {
    provider: which.provider,
    windows,
    week,
    near: windows
      .filter((w) => w.used >= WARN_USED)
      .sort((a, b) => b.used - a.used),
    out,
    backAt: out ? Math.min(...resting) : null,
    accounts: accounts.length,
    usable: accounts.length - resting.length,
  };
}

/**
 * The window that an agent's segment shows: the one that Robert picked, by
 * its short name, when the model has it, or else the week.
 */
export function shownWindow(
  quota: ModelQuota,
  picked: string | null,
): PoolWindow | null {
  const own =
    picked &&
    quota.windows.find((w) => windowShort(w.name, quota.provider) === picked);
  return own || quota.week || quota.windows[0] || null;
}

/** A reset's or a cooldown's time: 16:28 today, Fri 16:00 within six days, and Fri 11 Dec after. */
export function quotaTime(ms: number, now: number): string {
  const d = new Date(ms);
  const hm = d.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (d.toDateString() === new Date(now).toDateString()) return hm;
  const day = d.toLocaleDateString("en-GB", { weekday: "short" });
  if (Math.abs(ms - now) < 6 * DAY) return `${day} ${hm}`;
  return d.toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}

// ---------------------------------------------------------------------------
// The forecast (BRIEF.org, "The forecast"): whether a pool runs dry before
// its accounts reset, at three paces. The server's history and the quota
// page share it.

/**
 * The accounts that a forecast of a pool's window counts, at `now`: every
 * account that is not disabled, with its use up to 1 and its reset. One that
 * names no such window, or whose window has passed, has all its room, and a
 * window that would start with its next request.
 */
export function forecastAccounts(
  accounts: QuotaAccount[],
  provider: string,
  name: string,
  now: number,
): Forecast["accounts"] {
  const span = windowSpan(name) ?? 0;
  return accounts
    .filter((a) => a.provider === provider && !a.disabled)
    .map((a) => {
      const own = a.windows.find((w) => w.name === name);
      const units = planUnits(a);
      return own?.resetAt && own.resetAt > now
        ? { id: a.id, units, used: Math.min(1, own.used), resetAt: own.resetAt }
        : { id: a.id, units, used: 0, resetAt: now + span };
    });
}

/** The hour of the week of a time, 0 to 167, by which the usual week counts. Any week start serves, as long as the server and the page share it. */
export function hourOfWeek(ms: number): number {
  return Math.floor(ms / HOUR) % 168;
}

/** The pace that a forecast moves a pool on at: the last 24 hours (the last hour for a window of 5 hours), the window so far, or a usual week. */
export type Pace = "recent" | "window" | "usual";

export interface PaceForecast {
  pace: Pace;
  /** The pace now, in base plan units per hour, or null when the history is too short for it. */
  perHour: number | null;
  /** The highest mean ahead, up to 1, and when the pool reaches it. */
  peak: number;
  peakAt: number;
  /** When the pool runs dry, and when the next reset brings room back, or null. */
  dry: { from: number; until: number } | null;
  /** The pool's mean at each step from now to the end: [ms, share used]. */
  series: [number, number][];
  /** Each account's use when its current window resets, in the order of Forecast.accounts; empty without a pace. */
  atReset: number[];
}

export interface Forecast {
  /** The accounts that the forecast counts (forecastAccounts). */
  accounts: { id: string; units: number; used: number; resetAt: number }[];
  /** The pool's mean now, over these accounts. */
  used: number;
  /** When each account has reset once, where the forecast ends. */
  end: number;
  /** The pool goes on with credits once it runs dry, as Codex does. */
  credits: boolean;
  paces: PaceForecast[];
}

export function windowRate(
  accounts: Forecast["accounts"],
  span: number,
  now: number,
): number {
  // Each account's use since its window began, per hour, at least over a
  // twentieth of the window, so a window that just began does not shoot up.
  return accounts.reduce(
    (sum, a) =>
      sum +
      (a.used * a.units) /
        (Math.max(span / 20, now - (a.resetAt - span)) / HOUR),
    0,
  );
}

/** Spend base plan units, returning the excess for the other accounts. */
export function spendQuota(
  window: { used: number },
  units: number,
  share: number,
): number {
  const take = Math.min(share, (1 - window.used) * units);
  window.used += take / units;
  return share - take;
}

/**
 * Where three paces take a pool's window from `now`, or null for a window
 * without a span or a pool without accounts. Each pace walks the pool on
 * in steps: the accounts with room share the step's use evenly, and an
 * account gets all its room back at its reset. The pool runs dry once no
 * account has room left. The walk ends when each account has reset once.
 */
export function forecast(
  quota: QuotaJson,
  provider: string,
  name: string,
  now: number,
): Forecast | null {
  const span = windowSpan(name);
  const accounts = forecastAccounts(quota.accounts, provider, name, now);
  if (!span || !accounts.length) return null;
  const history = quota.history.find(
    (h) => h.provider === provider && h.name === name,
  );
  const sinceStart = windowRate(accounts, span, now);
  const recent = history?.recent ?? null;
  const usual = history?.usual ?? null;
  const rates: [Pace, ((t: number) => number) | null][] = [
    ["recent", recent === null ? null : () => recent],
    ["window", () => sinceStart],
    ["usual", usual && ((t) => usual[hourOfWeek(t)] ?? 0)],
  ];
  const used = poolUsage(accounts);
  const end = Math.max(...accounts.map((a) => a.resetAt));
  return {
    accounts,
    used,
    end,
    credits: quota.accounts.some(
      (a) =>
        a.provider === provider &&
        !a.disabled &&
        (a.credits?.unlimited || (a.credits?.balance ?? 0) > 0),
    ),
    paces: rates.map(([pace, rate]) =>
      rate
        ? { pace, perHour: rate(now), ...walk(accounts, rate, span, now) }
        : {
            pace,
            perHour: null,
            peak: used,
            peakAt: now,
            dry: null,
            series: [],
            atReset: [],
          },
    ),
  };
}

/** A pace's walk: see forecast. */
function walk(
  start: Forecast["accounts"],
  rate: (t: number) => number,
  span: number,
  now: number,
): Pick<PaceForecast, "peak" | "peakAt" | "dry" | "series" | "atReset"> {
  const step = span > DAY ? HOUR : 5 * 60_000;
  const accounts = start.map((a) => ({ ...a }));
  const atReset: number[] = start.map(() => Number.NaN);
  const mean = () => poolUsage(accounts);
  const end = Math.max(...accounts.map((a) => a.resetAt));
  let peak = mean();
  let peakAt = now;
  let dry: PaceForecast["dry"] = null;
  const series: [number, number][] = [[now, peak]];
  for (let t = now; t < end; t += step) {
    let use = (rate(t) * step) / HOUR;
    // Shared evenly, and again among the rest once an account is full.
    while (use > 1e-9) {
      const open = accounts.filter((a) => a.used < 1);
      if (!open.length) break;
      const share = use / open.length;
      use = 0;
      for (const a of open) use += spendQuota(a, a.units, share);
    }
    const next = t + step;
    const m = mean();
    series.push([next, m]);
    if (!dry && accounts.every((a) => a.used >= 1 - 1e-9))
      dry = {
        from: next,
        until: Math.min(...accounts.map((a) => a.resetAt)),
      };
    if (!dry && m > peak) {
      peak = m;
      peakAt = next;
    }
    // The mean before a reset and after it, so that a chart drops there.
    const resetting = accounts.filter((a) => a.resetAt <= next);
    for (const a of resetting) {
      const i = accounts.indexOf(a);
      if (Number.isNaN(atReset[i])) atReset[i] = a.used;
      a.used = 0;
      a.resetAt += span;
    }
    if (resetting.length) series.push([next, mean()]);
  }
  return dry
    ? { peak: 1, peakAt: dry.from, dry, series, atReset }
    : { peak, peakAt, dry, series, atReset };
}
