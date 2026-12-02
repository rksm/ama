// Persistent state and CLIProxyAPI patch runner for the quota routing policy.
// Stores the per-pool enabled and resetPending flags and the excluded_models
// that ama wrote (managedExclusions) in quota-policy.json inside --state-dir;
// the proxy's own current priorities serve as hysteresis memory for +1/+2.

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
  /** The excluded_models that ama wrote and so may clear, by account id. The proxy's list of accounts does not report the field, so this record is all that ama knows of it. */
  managedExclusions: Record<string, string[]>;
}

export function quotaPolicyFile(stateDir: string): string {
  return `${stateDir}/quota-policy.json`;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const empty = (): SavedQuotaPolicy => ({
  enabled: {},
  resetPending: {},
  managedExclusions: {},
});

/** Loads saved quota policy toggles, ignoring malformed entries. */
export function loadQuotaPolicy(file: string): Promise<SavedQuotaPolicy> {
  return loadJson(file, empty(), (data) => {
    if (!isObject(data)) throw new Error("not a quota policy state");
    const boolMap = (raw: unknown): Record<string, boolean> => {
      if (!isObject(raw)) return {};
      const out: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k && v === true) out[k] = true;
      }
      return out;
    };
    const managedExclusions: Record<string, string[]> = {};
    if (isObject(data.managedExclusions)) {
      for (const [k, v] of Object.entries(data.managedExclusions)) {
        const models = Array.isArray(v)
          ? v.filter((m): m is string => typeof m === "string" && m !== "")
          : [];
        if (k && models.length) managedExclusions[k] = models;
      }
    }
    return {
      enabled: boolMap(data.enabled),
      resetPending: boolMap(data.resetPending),
      managedExclusions,
    };
  });
}

/** The fields of an auth file that the policy patches; a patch names only those that change. */
export interface AuthFileFields {
  priority?: number;
  excluded_models?: string[];
}

/** Sends a patch of one auth file's fields to CLIProxyAPI. */
export type PatchAccount = (
  name: string,
  fields: AuthFileFields,
) => Promise<void>;

export class QuotaPolicyManager {
  private readonly enabled: Record<string, boolean>;
  private readonly resetPending: Record<string, boolean>;
  private readonly managedExclusions: Record<string, string[]>;
  /** The accounts whose exclusion this run wrote. An owned one that it did not write, as after a restart or a failed write, goes out again once. */
  private readonly sentExclusions = new Set<string>();
  private readonly lastAppliedAt = new Map<string, number>();
  private readonly lastError = new Map<string, string>();
  private readonly accountErrors = new Map<string, Record<string, string>>();

  constructor(
    initial: SavedQuotaPolicy = empty(),
    private readonly onSave: () => void = () => {},
  ) {
    this.enabled = { ...initial.enabled };
    this.resetPending = { ...initial.resetPending };
    this.managedExclusions = { ...initial.managedExclusions };
  }

  saved(): SavedQuotaPolicy {
    return {
      enabled: { ...this.enabled },
      resetPending: { ...this.resetPending },
      managedExclusions: { ...this.managedExclusions },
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
        managedExclusions: this.managedExclusions,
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
   * priorities to 0 for pools with resetPending), and writes or clears ama's
   * own excluded_models. Sends one patch per account with the fields that
   * change. Mutates `account.priority` in place for each account patched
   * successfully and returns the post-apply view.
   */
  async apply(
    accounts: QuotaAccount[],
    patch: PatchAccount,
    now: number,
  ): Promise<QuotaPolicyView> {
    const initial = this.evaluate(accounts, now);
    const byId = new Map(accounts.map((a) => [a.id, a]));
    let dirty = false;

    for (const pool of initial.pools) {
      let poolError: string | null = null;
      const failedAccounts: Record<string, string> = {};
      // Clears first, so that Fable is not off two accounts at once.
      const clearsFirst = [...pool.accounts].sort(
        (a, b) =>
          Number(a.targetExcludedModels?.length !== 0) -
          Number(b.targetExcludedModels?.length !== 0),
      );
      for (const decision of clearsFirst) {
        const fields: AuthFileFields = {};
        if (decision.action === "set" || decision.action === "reset")
          fields.priority = decision.targetPriority ?? 0;
        const models = decision.targetExcludedModels;
        if (models && !(models.length && this.sentExclusions.has(decision.id)))
          fields.excluded_models = models;
        if (fields.priority === undefined && !fields.excluded_models) continue;
        if (fields.excluded_models?.length) {
          // Owned before the write, so that a lost answer cannot leave an
          // exclusion that ama does not know of.
          this.managedExclusions[decision.id] = fields.excluded_models;
          this.onSave();
        } else if (fields.excluded_models) {
          // A clear whose answer is lost may still have landed, so the
          // exclusion goes out again once it is wanted again.
          this.sentExclusions.delete(decision.id);
        }
        try {
          await patch(decision.id, fields);
          const acct = byId.get(decision.id);
          if (fields.priority !== undefined && acct)
            acct.priority = fields.priority;
          if (fields.excluded_models?.length) {
            this.sentExclusions.add(decision.id);
          } else if (fields.excluded_models) {
            delete this.managedExclusions[decision.id];
            dirty = true;
          }
        } catch (err) {
          const msg = errorMessage(err);
          failedAccounts[decision.id] = msg;
          poolError ??= `${decision.label}: ${msg}`;
        }
      }

      if (poolError) {
        this.lastError.set(pool.provider, poolError);
        this.accountErrors.set(pool.provider, failedAccounts);
        continue;
      }
      this.lastError.delete(pool.provider);
      this.accountErrors.delete(pool.provider);
      if (pool.enabled ? !pool.eligible : !pool.resetPending) continue;
      this.lastAppliedAt.set(pool.provider, now);
      if (!pool.enabled && this.resetPending[pool.provider]) {
        const done = accounts
          .filter((a) => a.provider === pool.provider)
          .every(
            (a) =>
              (a.disabled || (a.priority ?? 0) === 0) &&
              !this.managedExclusions[a.id],
          );
        if (done) {
          delete this.resetPending[pool.provider];
          dirty = true;
        }
      }
    }

    // A pool that left the proxy has nothing left to reset.
    for (const provider of Object.keys(this.resetPending)) {
      if (accounts.some((a) => a.provider === provider)) continue;
      delete this.resetPending[provider];
      dirty = true;
    }

    if (dirty) this.onSave();
    return this.evaluate(accounts, now);
  }
}
