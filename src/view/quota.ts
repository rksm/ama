// The quota of Robert's model accounts, as GET /api/quota returns it
// (BRIEF.org, "Quota"), and the rule that sums a provider's accounts into
// its pool. The server reads the accounts from CLIProxyAPI
// (src/server/quota.ts). The pages and the CLI share this file, so it uses
// no Bun or DOM API.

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
  /** Of these, the ones that no cooldown rests. */
  usable: number;
  windows: PoolWindow[];
}

export interface QuotaJson {
  /** When the server asked the proxy and the providers, in ms. */
  fetchedAt: number;
  accounts: QuotaAccount[];
  pools: QuotaPool[];
}

/**
 * Each provider's pool. The proxy hands a conversation's requests to one
 * account and the next conversation to another, so an agent draws on all
 * accounts of its provider alike. A pool's window is the mean use of the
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
      usable: pool.filter((a) => (a.coolingUntil ?? 0) <= now).length,
      windows: names.sort().map((name) => {
        const windows = pool.flatMap((a) =>
          a.windows.filter((w) => w.name === name),
        );
        const resets = windows
          .map((w) => w.resetAt)
          .filter((at): at is number => at !== null && at > now);
        return {
          name,
          used:
            windows.reduce((sum, w) => sum + Math.min(w.used, 1), 0) /
            windows.length,
          resetAt: resets.length ? Math.min(...resets) : null,
          known: windows.length,
        };
      }),
    };
  });
}
