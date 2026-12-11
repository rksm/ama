// Persistent state and CLIProxyAPI patch runner for the quota routing policy.
// Stores the per-pool enabled and resetPending flags, when each pool was
// turned on, the excluded_models that ama wrote (managedExclusions), and
// Robert's overrides and capacities of single accounts in quota-policy.json
// inside --state-dir; the proxy's own current priorities
// serve as hysteresis memory for +1/+2.

import { errorMessage } from "../shared/errors.ts";
import type { QuotaAccount } from "../view/quota.ts";
import {
  evaluateQuotaPolicy,
  isCapacity,
  OVERRIDE_PRIORITIES,
  type PolicyOverride,
  type PoolPolicyRuntime,
  type QuotaPolicyView,
} from "../view/quota-policy.ts";
import { emptyEventSummary, type QuotaEventLog } from "./quota-events.ts";
import { loadJson } from "./saved.ts";

/** How long an enabled pool may go without a successful apply before it counts as stale, when the caller names no limit. */
export const DEFAULT_STALE_MS = 10 * 60_000;

export interface SavedQuotaPolicy {
  /** Pools whose automatic priority policy is enabled, by provider name. */
  enabled: Record<string, boolean>;
  /** Pools turned off whose reset to priority 0 has not yet been confirmed on CLIProxyAPI. */
  resetPending: Record<string, boolean>;
  /** The excluded_models that ama wrote and so may clear, by account id. The proxy's list of accounts does not report the field, so this record is all that ama knows of it. */
  managedExclusions: Record<string, string[]>;
  /** When each enabled pool was turned on, in ms. A pool turned on before ama recorded it has none. */
  enabledSince?: Record<string, number>;
  /** Robert's overrides, by account id. An apply drops each whose time ended. */
  overrides?: Record<string, PolicyOverride>;
  /** Robert's capacities, by account id: the share of the quota that routing plans on, until he removes it. */
  capacities?: Record<string, number>;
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
  enabledSince: {},
  overrides: {},
  capacities: {},
});

/** The priorities that an override may set: -3 to +3 (the tiers' -2 to +2, plus ±3 to untie an account). */
export const isOverridePriority = (v: unknown): v is number =>
  typeof v === "number" && OVERRIDE_PRIORITIES.some((o) => o.priority === v);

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
    const enabledSince: Record<string, number> = {};
    if (isObject(data.enabledSince)) {
      for (const [k, v] of Object.entries(data.enabledSince)) {
        if (k && typeof v === "number" && Number.isFinite(v) && v > 0)
          enabledSince[k] = v;
      }
    }
    const overrides: Record<string, PolicyOverride> = {};
    if (isObject(data.overrides)) {
      for (const [k, v] of Object.entries(data.overrides)) {
        if (
          k &&
          isObject(v) &&
          isOverridePriority(v.priority) &&
          (v.until === null || (typeof v.until === "number" && v.until > 0))
        )
          overrides[k] = { priority: v.priority, until: v.until };
      }
    }
    const capacities: Record<string, number> = {};
    if (isObject(data.capacities)) {
      for (const [k, v] of Object.entries(data.capacities)) {
        if (k && isCapacity(v)) capacities[k] = v;
      }
    }
    return {
      enabled: boolMap(data.enabled),
      resetPending: boolMap(data.resetPending),
      managedExclusions,
      enabledSince,
      overrides,
      capacities,
    };
  });
}

const signed = (p: number) => (p > 0 ? `+${p}` : String(p));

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
  private readonly enabledSince: Record<string, number>;
  private readonly overrides: Record<string, PolicyOverride>;
  private readonly capacities: Record<string, number>;
  /** A pool that this run never applied counts as stale from here or from its enabledSince, whichever is later. */
  private readonly startedAt = Date.now();
  /** The accounts whose exclusion this run wrote. An owned one that it did not write, as after a restart or a failed write, goes out again once. */
  private readonly sentExclusions = new Set<string>();
  private readonly lastAppliedAt = new Map<string, number>();
  private readonly lastError = new Map<string, string>();
  private readonly accountErrors = new Map<string, Record<string, string>>();
  /** The policy's priority for each account at the last apply, so that the log names each change that an override holds off. */
  private readonly recommended = new Map<string, number>();

  constructor(
    initial: SavedQuotaPolicy = empty(),
    private readonly onSave: () => void = () => {},
    /** Records patches, cooldowns, and credits; without it, the view names no events. */
    private readonly events?: QuotaEventLog,
  ) {
    this.enabled = { ...initial.enabled };
    this.resetPending = { ...initial.resetPending };
    this.managedExclusions = { ...initial.managedExclusions };
    this.enabledSince = { ...initial.enabledSince };
    this.overrides = { ...initial.overrides };
    this.capacities = { ...initial.capacities };
  }

  saved(): SavedQuotaPolicy {
    return {
      enabled: { ...this.enabled },
      resetPending: { ...this.resetPending },
      managedExclusions: { ...this.managedExclusions },
      enabledSince: { ...this.enabledSince },
      overrides: { ...this.overrides },
      capacities: { ...this.capacities },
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
      if (!this.enabled[provider]) {
        this.enabledSince[provider] = Date.now();
        // An apply before, such as the last turn-off's reset, says nothing of this run.
        this.lastAppliedAt.delete(provider);
      }
      this.enabled[provider] = true;
      delete this.resetPending[provider];
    } else {
      delete this.enabled[provider];
      delete this.enabledSince[provider];
      this.resetPending[provider] = true;
    }
    this.lastError.delete(provider);
    this.accountErrors.delete(provider);
    this.onSave();
  }

  /** Sets an account's override, or removes it with null, and persists the change. */
  setOverride(accountId: string, override: PolicyOverride | null): void {
    if (override) this.overrides[accountId] = override;
    else delete this.overrides[accountId];
    this.onSave();
  }

  /** Sets an account's capacity, or removes it with null, and persists the change. */
  setCapacity(accountId: string, capacity: number | null): void {
    if (capacity === null) delete this.capacities[accountId];
    else this.capacities[accountId] = capacity;
    this.onSave();
  }

  /**
   * Evaluates the current policy view without patching the proxy. A pool
   * turns stale `staleAfterMs` after its last successful apply, or else
   * after its start: when it was turned on, or when the server started,
   * whichever is later. While its applies since that start all failed, it
   * is stale at once. The view says so only for a pool that is on and
   * eligible. Sets each account's capacity in place, so that the quota's
   * answer carries it to the page's look-ahead.
   */
  evaluate(
    accounts: QuotaAccount[],
    now: number,
    staleAfterMs = DEFAULT_STALE_MS,
  ): QuotaPolicyView {
    for (const a of accounts) {
      const capacity = this.capacities[a.id];
      if (capacity === undefined) delete a.capacity;
      else a.capacity = capacity;
    }
    const events = this.events?.summary(now);
    const providers = new Set<string>([
      ...accounts.map((a) => a.provider),
      ...Object.keys(this.enabled),
      ...Object.keys(this.resetPending),
    ]);
    const runtime: Record<string, PoolPolicyRuntime> = {};
    for (const provider of providers) {
      const lastAppliedAt = this.lastAppliedAt.get(provider) ?? null;
      const lastError = this.lastError.get(provider) ?? null;
      const enabledSince = this.enabledSince[provider] ?? null;
      const since = Math.max(enabledSince ?? 0, this.startedAt);
      const failing = lastError !== null && lastAppliedAt === null;
      runtime[provider] = {
        enabled: this.enabled[provider] === true,
        resetPending: this.resetPending[provider] === true,
        lastAppliedAt,
        lastError,
        accountErrors: this.accountErrors.get(provider),
        managedExclusions: this.managedExclusions,
        enabledSince,
        overrides: this.overrides,
        staleAt: failing ? since : (lastAppliedAt ?? since) + staleAfterMs,
        ...(events && {
          events: events.byProvider[provider] ?? emptyEventSummary(),
        }),
      };
    }
    return {
      ...evaluateQuotaPolicy(accounts, runtime, now),
      ...(events && { recentEvents: events.recent }),
    };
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
    staleAfterMs = DEFAULT_STALE_MS,
  ): Promise<QuotaPolicyView> {
    this.events?.observe(accounts, now);
    let dirty = false;
    for (const [id, override] of Object.entries(this.overrides))
      if (override.until !== null && override.until <= now) {
        delete this.overrides[id];
        dirty = true;
      }
    const initial = this.evaluate(accounts, now, staleAfterMs);
    const byId = new Map(accounts.map((a) => [a.id, a]));

    // The policy runs on under an override: its changes go into the log.
    for (const pool of initial.pools) {
      if (!pool.enabled || !pool.eligible) continue;
      for (const d of pool.accounts) {
        if (d.recommendedPriority === null || d.tier === "hold") continue;
        const before = this.recommended.get(d.id);
        this.recommended.set(d.id, d.recommendedPriority);
        if (
          d.override &&
          before !== undefined &&
          before !== d.recommendedPriority
        )
          this.events?.held({
            at: now,
            provider: pool.provider,
            accountId: d.id,
            label: d.label,
            tier: d.tier,
            fromPriority: before,
            toPriority: d.recommendedPriority,
            override: d.override.priority,
            reason: d.reason,
          });
      }
    }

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
          this.events?.patched({
            at: now,
            provider: pool.provider,
            accountId: decision.id,
            label: decision.label,
            tier: decision.tier,
            fromPriority: decision.currentPriority,
            toPriority: fields.priority ?? decision.currentPriority,
            ...(fields.excluded_models && {
              fromExcluded: decision.managedExcludedModels ?? [],
              toExcluded: fields.excluded_models,
            }),
            reason:
              decision.action === "reset"
                ? "Routing turned off: back to priority 0"
                : decision.override
                  ? `Manual override; the policy says ${signed(decision.recommendedPriority ?? 0)}: ${decision.reason}`
                  : decision.reason,
          });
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

      // A pool turned on or off while this apply ran keeps what the turn
      // set: this apply's result belongs to the state before it.
      if ((this.enabled[pool.provider] === true) !== pool.enabled) continue;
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
    return this.evaluate(accounts, now, staleAfterMs);
  }
}
