// Persistent state and CLIProxyAPI patch runner for the quota routing policy.
// Stores only per-pool enabled and resetPending flags in quota-policy.json
// inside --state-dir; the proxy's own current priorities serve as hysteresis
// memory for +1/+2.

import { errorMessage } from "../shared/errors.ts";
import type { QuotaAccount } from "../view/quota.ts";
import {
  evaluateQuotaPolicy,
  type PoolPolicyRuntime,
  type QuotaPolicyView,
} from "../view/quota-policy.ts";
import { loadJson } from "./saved.ts";

export interface SavedQuotaPolicy {
  /** Pools whose automatic priority policy is enabled, by provider name. */
  enabled: Record<string, boolean>;
  /** Pools turned off whose reset to priority 0 has not yet been confirmed on CLIProxyAPI. */
  resetPending: Record<string, boolean>;
}

export function quotaPolicyFile(stateDir: string): string {
  return `${stateDir}/quota-policy.json`;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Loads saved quota policy toggles, ignoring malformed entries. */
export function loadQuotaPolicy(file: string): Promise<SavedQuotaPolicy> {
  const empty: SavedQuotaPolicy = { enabled: {}, resetPending: {} };
  return loadJson(file, empty, (data) => {
    if (!isObject(data)) throw new Error("not a quota policy state");
    const boolMap = (raw: unknown): Record<string, boolean> => {
      if (!isObject(raw)) return {};
      const out: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k && v === true) out[k] = true;
      }
      return out;
    };
    return {
      enabled: boolMap(data.enabled),
      resetPending: boolMap(data.resetPending),
    };
  });
}

/** Sends a priority update for one auth file to CLIProxyAPI. */
export type PatchAccountPriority = (
  name: string,
  priority: number,
) => Promise<void>;

export class QuotaPolicyManager {
  private readonly enabled: Record<string, boolean>;
  private readonly resetPending: Record<string, boolean>;
  private readonly lastAppliedAt = new Map<string, number>();
  private readonly lastError = new Map<string, string>();
  private readonly accountErrors = new Map<string, Record<string, string>>();

  constructor(
    initial: SavedQuotaPolicy = { enabled: {}, resetPending: {} },
    private readonly onSave: () => void = () => {},
  ) {
    this.enabled = { ...initial.enabled };
    this.resetPending = { ...initial.resetPending };
  }

  saved(): SavedQuotaPolicy {
    return {
      enabled: { ...this.enabled },
      resetPending: { ...this.resetPending },
    };
  }

  isEnabled(provider: string): boolean {
    return this.enabled[provider] === true;
  }

  hasActiveWork(): boolean {
    return (
      Object.values(this.enabled).some(Boolean) ||
      Object.values(this.resetPending).some(Boolean)
    );
  }

  /** Enables or disables the policy for one provider pool and persists the change. */
  setEnabled(provider: string, enabled: boolean): void {
    if (enabled) {
      this.enabled[provider] = true;
      delete this.resetPending[provider];
    } else {
      delete this.enabled[provider];
      this.resetPending[provider] = true;
    }
    this.lastError.delete(provider);
    this.accountErrors.delete(provider);
    this.onSave();
  }

  private runtimeFor(
    accounts: QuotaAccount[],
  ): Record<string, PoolPolicyRuntime> {
    const providers = new Set<string>([
      ...accounts.map((a) => a.provider),
      ...Object.keys(this.enabled),
      ...Object.keys(this.resetPending),
    ]);
    const out: Record<string, PoolPolicyRuntime> = {};
    for (const provider of providers) {
      out[provider] = {
        enabled: this.enabled[provider] === true,
        resetPending: this.resetPending[provider] === true,
        lastAppliedAt: this.lastAppliedAt.get(provider) ?? null,
        lastError: this.lastError.get(provider) ?? null,
        accountErrors: this.accountErrors.get(provider),
      };
    }
    return out;
  }

  /** Evaluates the current policy view without patching the proxy. */
  evaluate(accounts: QuotaAccount[], now: number): QuotaPolicyView {
    return evaluateQuotaPolicy(accounts, this.runtimeFor(accounts), now);
  }

  /**
   * Evaluates and applies priority changes for enabled pools (and resets
   * priorities to 0 for pools with resetPending). Mutates `account.priority`
   * in-place for each account patched successfully and returns the post-apply
   * policy view.
   */
  async apply(
    accounts: QuotaAccount[],
    patchPriority: PatchAccountPriority,
    now: number,
  ): Promise<QuotaPolicyView> {
    const initial = this.evaluate(accounts, now);
    const byId = new Map(accounts.map((a) => [a.id, a]));
    let dirty = false;

    for (const pool of initial.pools) {
      if (!pool.enabled && !pool.resetPending) continue;
      if (pool.enabled && !pool.eligible) {
        this.lastError.delete(pool.provider);
        continue;
      }

      const patches = pool.accounts.filter((d) =>
        pool.enabled
          ? d.action === "set" && d.targetPriority !== null
          : d.action === "reset",
      );

      let poolError: string | null = null;
      const failedAccounts: Record<string, string> = {};
      for (const decision of patches) {
        const target = pool.enabled ? (decision.targetPriority as number) : 0;
        try {
          await patchPriority(decision.id, target);
          const acct = byId.get(decision.id);
          if (acct) acct.priority = target;
        } catch (err) {
          const msg = errorMessage(err);
          failedAccounts[decision.id] = msg;
          poolError ??= `${decision.label}: ${msg}`;
        }
      }

      if (poolError) {
        this.lastError.set(pool.provider, poolError);
        this.accountErrors.set(pool.provider, failedAccounts);
      } else {
        this.lastError.delete(pool.provider);
        this.accountErrors.delete(pool.provider);
        this.lastAppliedAt.set(pool.provider, now);
        if (!pool.enabled && this.resetPending[pool.provider]) {
          const allZero = accounts
            .filter((a) => a.provider === pool.provider && !a.disabled)
            .every((a) => (a.priority ?? 0) === 0);
          if (allZero) {
            delete this.resetPending[pool.provider];
            dirty = true;
          }
        }
      }
    }

    if (dirty) this.onSave();
    return this.evaluate(accounts, now);
  }
}
