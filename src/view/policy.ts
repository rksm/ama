// Per-agent inter-agent communication and wait policies (BRIEF.org, "Communication policies").
// Shared by the runner, server, pages, and CLI, so this file imports no Bun, Node, or DOM APIs.
//
// Durations are stored as positive integer milliseconds (matching src/view/waits.ts).
// Parsers accept both duration strings (such as "30m", "2h", "90s") and integer milliseconds.

import { parseDuration, type Wait } from "./waits.ts";

/**
 * Communication and wait policy for an agent.
 * Unset or null fields are unrestricted.
 */
export interface AgentPolicy {
  /**
   * Outbound allowlist for `ama agent prompt`:
   * - null / undefined: any target
   * - []: none (outbound prompts disabled)
   * - list of ID, MACHINE:ID, "parent", or "children"
   */
  allowPrompt?: string[] | null;
  /**
   * Inbound allowlist for agent-to-agent prompts:
   * - null / undefined: any agent
   * - []: human only
   * - list of ID, MACHINE:ID, "parent", or "children"
   * Human prompts (without a sender) are always allowed.
   */
  allowFrom?: string[] | null;
  /** Minimum interval (ms) between successful outbound non-steer prompts. */
  promptCooldown?: number | null;
  /**
   * Whether outbound `--steer` is allowed:
   * - true / null / undefined: allowed with no steer cooldown
   * - false: blocked
   * - positive integer ms: allowed with a minimum interval between outbound steers
   */
  allowSteer?: boolean | number | null;
  /** Maximum concurrent active `ama wait` entries (integer >= 0). */
  maxWaits?: number | null;
  /**
   * Minimum interval (ms) for `--every` on `--check` waits AND minimum
   * `--by` lead time for reminder-only waits.
   */
  minWaitInterval?: number | null;
}

/**
 * Persisted runtime state for an agent's policy, kept in agent.json so
 * runner reloads and restarts preserve cooldowns and pending notices.
 */
export interface PolicyState {
  lastPromptAt?: number;
  lastSteerAt?: number;
  /** True when the policy changed live and the agent has not been told yet. */
  pendingNotice?: boolean;
}

/** An agent identity: local ID or remote MACHINE:ID. */
export interface PolicyActor {
  agent: string;
  machine?: string;
}

export interface PolicyMatchContext {
  /** This machine's host/label name used to normalize local entries. */
  localMachine: string;
  /** The policy owner's parent agent ID, or null. */
  parent: string | null;
  /** IDs of agents whose parent is the policy owner. */
  children?: ReadonlySet<string>;
}

const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/;
const ENTRY_RE =
  /^(?:([A-Za-z0-9][A-Za-z0-9.-]{0,63}):)?([a-z0-9][a-z0-9-]{0,31})$/;

/** Whether a string is a valid entry in `allowPrompt` or `allowFrom`. */
export function isPolicyEntry(value: string): boolean {
  if (value === "parent" || value === "children") return true;
  return ENTRY_RE.test(value);
}

/** Splits a non-keyword entry into `{ machine?, agent }`, or null when invalid. */
export function parsePolicyEntry(value: string): PolicyActor | null {
  const m = ENTRY_RE.exec(value);
  if (!m) return null;
  const [, machine, agent] = m;
  if (!agent) return null;
  return machine ? { machine, agent } : { agent };
}

/** Formats a `PolicyActor` as `ID` or `MACHINE:ID`. */
export function formatPolicyActor(actor: PolicyActor): string {
  return actor.machine ? `${actor.machine}:${actor.agent}` : actor.agent;
}

/** Formats a duration in ms concisely, such as "30m", "2h", "1h30m", or "45s". */
export function formatPolicyDuration(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  const d = Math.floor(totalSec / 86_400);
  const h = Math.floor((totalSec % 86_400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  let out = "";
  if (d > 0) out += `${d}d`;
  if (h > 0) out += `${h}h`;
  if (m > 0) out += `${m}m`;
  if (s > 0 || !out) out += `${s}s`;
  return out;
}

/** Formats remaining cooldown time for humans, rounding up to seconds or minutes. */
export function formatCooldownLeft(ms: number): string {
  if (ms <= 0) return "0s";
  if (ms < 60_000) return `${Math.ceil(ms / 1000)}s`;
  const totalMin = Math.ceil(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0 && m > 0) return `${h}h${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

/** Formats a UTC clock time such as "01:00 UTC". */
function utcClock(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm} UTC`;
}

/** Parses a duration string (such as "30m") or positive integer ms. */
export function parsePolicyDuration(
  value: unknown,
  field: string,
): { ms: number | null } | { error: string } {
  if (value === null || value === undefined || value === "") {
    return { ms: null };
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value <= 0) {
      return { error: `${field} must be a positive duration (e.g. 30m)` };
    }
    return { ms: value };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === "none" || trimmed === "off") {
      return { ms: null };
    }
    const ms = parseDuration(trimmed);
    if (ms === null) {
      return {
        error: `${field} takes a duration such as 30m, 2h, or 90s, not ${JSON.stringify(value)}`,
      };
    }
    return { ms };
  }
  return { error: `${field} must be a duration string, integer ms, or null` };
}

/** Parses an allowSteer value: boolean, duration string, positive integer ms, or null. */
export function parseAllowSteer(
  value: unknown,
): { value: boolean | number | null } | { error: string } {
  if (value === null || value === undefined || value === true) {
    return { value: null };
  }
  if (value === false) return { value: false };
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value <= 0) {
      return {
        error: "allowSteer must be true, false, or a positive duration",
      };
    }
    return { value };
  }
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (
      trimmed === "" ||
      trimmed === "true" ||
      trimmed === "on" ||
      trimmed === "allow"
    ) {
      return { value: null };
    }
    if (
      trimmed === "false" ||
      trimmed === "off" ||
      trimmed === "deny" ||
      trimmed === "no"
    ) {
      return { value: false };
    }
    const ms = parseDuration(trimmed);
    if (ms === null) {
      return {
        error: `allowSteer takes true, false, or a duration such as 2h, not ${JSON.stringify(value)}`,
      };
    }
    return { value: ms };
  }
  return { error: "allowSteer must be true, false, or a duration" };
}

/** Parses an allowlist value: null/undefined (any), array of entries, or comma-separated string. */
export function parsePolicyList(
  value: unknown,
  field: string,
): { list: string[] | null } | { error: string } {
  if (value === null || value === undefined) return { list: null };
  let items: string[];
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === "any" || trimmed === "*") {
      return { list: null };
    }
    if (trimmed === "none") return { list: [] };
    items = trimmed
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (Array.isArray(value)) {
    if (!value.every((v) => typeof v === "string")) {
      return { error: `${field} must be a list of agent IDs` };
    }
    items = value.map((s) => s.trim()).filter(Boolean);
  } else {
    return { error: `${field} must be a list of agent IDs or null` };
  }
  for (const item of items) {
    if (!isPolicyEntry(item)) {
      return {
        error: `${field} has invalid entry ${JSON.stringify(item)}: use an agent ID, MACHINE:ID, parent, or children`,
      };
    }
  }
  return { list: [...new Set(items)] };
}

/** Parses maxWaits: null/undefined (unlimited) or integer >= 0. */
export function parseMaxWaits(
  value: unknown,
): { max: number | null } | { error: string } {
  if (value === null || value === undefined || value === "") {
    return { max: null };
  }
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "" || trimmed === "none" || trimmed === "unlimited") {
      return { max: null };
    }
    if (!/^\d+$/.test(trimmed)) {
      return {
        error: `maxWaits must be an integer >= 0, not ${JSON.stringify(value)}`,
      };
    }
    return { max: Number(trimmed) };
  }
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return { max: value };
  }
  return { error: "maxWaits must be an integer >= 0 or null" };
}

const POLICY_KEYS = new Set([
  "allowPrompt",
  "allowFrom",
  "promptCooldown",
  "allowSteer",
  "maxWaits",
  "minWaitInterval",
]);

/**
 * Parses and validates a policy object (accepting duration strings or ms).
 * Returns `{ policy: null }` when no restrictions are set.
 */
export function parsePolicy(
  raw: unknown,
): { policy: AgentPolicy | null } | { error: string } {
  if (raw === null || raw === undefined) return { policy: null };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "policy must be an object or null" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!POLICY_KEYS.has(key)) {
      return { error: `unknown policy field ${JSON.stringify(key)}` };
    }
  }
  const next: AgentPolicy = {};
  if ("allowPrompt" in obj) {
    const r = parsePolicyList(obj.allowPrompt, "allowPrompt");
    if ("error" in r) return r;
    if (r.list !== null) next.allowPrompt = r.list;
  }
  if ("allowFrom" in obj) {
    const r = parsePolicyList(obj.allowFrom, "allowFrom");
    if ("error" in r) return r;
    if (r.list !== null) next.allowFrom = r.list;
  }
  if ("promptCooldown" in obj) {
    const r = parsePolicyDuration(obj.promptCooldown, "promptCooldown");
    if ("error" in r) return r;
    if (r.ms !== null) next.promptCooldown = r.ms;
  }
  if ("allowSteer" in obj) {
    const r = parseAllowSteer(obj.allowSteer);
    if ("error" in r) return r;
    if (r.value !== null && r.value !== true) next.allowSteer = r.value;
  }
  if ("maxWaits" in obj) {
    const r = parseMaxWaits(obj.maxWaits);
    if ("error" in r) return r;
    if (r.max !== null) next.maxWaits = r.max;
  }
  if ("minWaitInterval" in obj) {
    const r = parsePolicyDuration(obj.minWaitInterval, "minWaitInterval");
    if ("error" in r) return r;
    if (r.ms !== null) next.minWaitInterval = r.ms;
  }
  return { policy: normalizePolicy(next) };
}

/**
 * Parses a partial policy patch (where omitted keys are left alone and explicit
 * null/unrestricted values clear those fields).
 */
export function parsePolicyPatch(
  raw: unknown,
): { patch: AgentPolicy } | { error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: "policy patch must be an object" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!POLICY_KEYS.has(key)) {
      return { error: `unknown policy field ${JSON.stringify(key)}` };
    }
  }
  const patch: AgentPolicy = {};
  if ("allowPrompt" in obj) {
    const r = parsePolicyList(obj.allowPrompt, "allowPrompt");
    if ("error" in r) return r;
    patch.allowPrompt = r.list;
  }
  if ("allowFrom" in obj) {
    const r = parsePolicyList(obj.allowFrom, "allowFrom");
    if ("error" in r) return r;
    patch.allowFrom = r.list;
  }
  if ("promptCooldown" in obj) {
    const r = parsePolicyDuration(obj.promptCooldown, "promptCooldown");
    if ("error" in r) return r;
    patch.promptCooldown = r.ms;
  }
  if ("allowSteer" in obj) {
    const r = parseAllowSteer(obj.allowSteer);
    if ("error" in r) return r;
    patch.allowSteer = r.value;
  }
  if ("maxWaits" in obj) {
    const r = parseMaxWaits(obj.maxWaits);
    if ("error" in r) return r;
    patch.maxWaits = r.max;
  }
  if ("minWaitInterval" in obj) {
    const r = parsePolicyDuration(obj.minWaitInterval, "minWaitInterval");
    if ("error" in r) return r;
    patch.minWaitInterval = r.ms;
  }
  return { patch };
}

/**
 * Strips unrestricted/default fields and deduplicates lists.
 * Returns null when the policy imposes no restrictions.
 */
export function normalizePolicy(
  policy: AgentPolicy | null | undefined,
): AgentPolicy | null {
  if (!policy) return null;
  const out: AgentPolicy = {};
  if (Array.isArray(policy.allowPrompt)) {
    out.allowPrompt = [...new Set(policy.allowPrompt)];
  }
  if (Array.isArray(policy.allowFrom)) {
    out.allowFrom = [...new Set(policy.allowFrom)];
  }
  if (typeof policy.promptCooldown === "number" && policy.promptCooldown > 0) {
    out.promptCooldown = policy.promptCooldown;
  }
  if (
    policy.allowSteer === false ||
    (typeof policy.allowSteer === "number" && policy.allowSteer > 0)
  ) {
    out.allowSteer = policy.allowSteer;
  }
  if (typeof policy.maxWaits === "number" && policy.maxWaits >= 0) {
    out.maxWaits = policy.maxWaits;
  }
  if (
    typeof policy.minWaitInterval === "number" &&
    policy.minWaitInterval > 0
  ) {
    out.minWaitInterval = policy.minWaitInterval;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Whether a policy imposes at least one restriction. */
export function hasPolicy(policy: AgentPolicy | null | undefined): boolean {
  return normalizePolicy(policy) !== null;
}

/**
 * Merges a partial policy patch onto a base policy.
 * Explicit `null` (or `allowSteer: true`) clears that field; omitted fields stay as in `base`.
 */
export function mergePolicy(
  base: AgentPolicy | null | undefined,
  patch: AgentPolicy,
): AgentPolicy | null {
  const merged: AgentPolicy = { ...(base ?? {}) };
  if ("allowPrompt" in patch) merged.allowPrompt = patch.allowPrompt;
  if ("allowFrom" in patch) merged.allowFrom = patch.allowFrom;
  if ("promptCooldown" in patch) merged.promptCooldown = patch.promptCooldown;
  if ("allowSteer" in patch) merged.allowSteer = patch.allowSteer;
  if ("maxWaits" in patch) merged.maxWaits = patch.maxWaits;
  if ("minWaitInterval" in patch)
    merged.minWaitInterval = patch.minWaitInterval;
  return normalizePolicy(merged);
}

/** Strict validator for stored `AgentPolicy` in `agent.json` (durations must be positive integer ms). */
export function isPolicy(value: unknown): value is AgentPolicy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!POLICY_KEYS.has(key)) return false;
  }
  const checkList = (v: unknown) =>
    v === undefined ||
    v === null ||
    (Array.isArray(v) &&
      v.every((s) => typeof s === "string" && isPolicyEntry(s)));
  const checkMs = (v: unknown) =>
    v === undefined ||
    v === null ||
    (typeof v === "number" && Number.isInteger(v) && v > 0);
  const checkSteer = (v: unknown) =>
    v === undefined ||
    v === null ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isInteger(v) && v > 0);
  const checkMax = (v: unknown) =>
    v === undefined ||
    v === null ||
    (typeof v === "number" && Number.isInteger(v) && v >= 0);
  return (
    checkList(obj.allowPrompt) &&
    checkList(obj.allowFrom) &&
    checkMs(obj.promptCooldown) &&
    checkSteer(obj.allowSteer) &&
    checkMax(obj.maxWaits) &&
    checkMs(obj.minWaitInterval)
  );
}

/** Strict validator for stored `PolicyState` in `agent.json`. */
export function isPolicyState(value: unknown): value is PolicyState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (
      key !== "lastPromptAt" &&
      key !== "lastSteerAt" &&
      key !== "pendingNotice"
    ) {
      return false;
    }
  }
  const isOptTime = (v: unknown) =>
    v === undefined || (typeof v === "number" && Number.isInteger(v));
  const isOptBool = (v: unknown) => v === undefined || typeof v === "boolean";
  return (
    isOptTime(obj.lastPromptAt) &&
    isOptTime(obj.lastSteerAt) &&
    isOptBool(obj.pendingNotice)
  );
}

/** Normalizes an entry against `localMachine` so bare ID and `localMachine:ID` compare equal. */
function normalizeEntry(entry: string, localMachine: string): string {
  if (entry === "parent" || entry === "children") return entry;
  const parsed = parsePolicyEntry(entry);
  if (!parsed) return entry;
  if (!parsed.machine || parsed.machine === localMachine) return parsed.agent;
  return `${parsed.machine}:${parsed.agent}`;
}

/**
 * Checks whether `actor` matches an allowlist entry list.
 * Bare IDs match local actors (with no machine or `machine === localMachine`).
 * `MACHINE:ID` matches that machine (or local when `MACHINE === localMachine`).
 * `"parent"` matches `ctx.parent`; `"children"` matches any ID in `ctx.children`.
 */
export function matchesPolicyList(
  list: readonly string[],
  actor: PolicyActor,
  ctx: PolicyMatchContext,
): boolean {
  const actorMachine = actor.machine ?? ctx.localMachine;
  const actorLocal = actorMachine === ctx.localMachine;
  for (const entry of list) {
    if (entry === "parent") {
      if (!ctx.parent) continue;
      const parentParsed = parsePolicyEntry(ctx.parent);
      if (parentParsed?.machine) {
        if (
          parentParsed.agent === actor.agent &&
          parentParsed.machine === actorMachine
        ) {
          return true;
        }
      } else if (actor.agent === ctx.parent) {
        // Record.parent stores bare ID even across machines (remoteCallerFlags).
        return true;
      }
      continue;
    }
    if (entry === "children") {
      if (ctx.children?.has(actor.agent)) return true;
      continue;
    }
    const parsed = parsePolicyEntry(entry);
    if (!parsed) continue;
    if (parsed.agent !== actor.agent) continue;
    if (parsed.machine) {
      if (parsed.machine === actorMachine) return true;
    } else if (actorLocal) {
      return true;
    }
  }
  return false;
}

/**
 * Returns errors explaining how `child` is looser than `parent`, or `[]` when
 * `child` is at least as strict as `parent` on every field.
 */
export function policyLooserErrors(
  parentPolicy: AgentPolicy | null | undefined,
  childPolicy: AgentPolicy | null | undefined,
  localMachine = "",
): string[] {
  const p = normalizePolicy(parentPolicy);
  if (!p) return [];
  const c = normalizePolicy(childPolicy);
  const errors: string[] = [];

  if (p.allowPrompt !== undefined && p.allowPrompt !== null) {
    if (!c || c.allowPrompt === undefined || c.allowPrompt === null) {
      errors.push(
        "allowPrompt cannot be unrestricted when parent restricts it",
      );
    } else {
      const parentSet = new Set(
        p.allowPrompt.map((e) => normalizeEntry(e, localMachine)),
      );
      const extra = c.allowPrompt.filter(
        (e) => !parentSet.has(normalizeEntry(e, localMachine)),
      );
      if (extra.length > 0) {
        errors.push(
          `allowPrompt cannot add ${extra.join(", ")} outside parent's allowlist`,
        );
      }
    }
  }

  if (p.allowFrom !== undefined && p.allowFrom !== null) {
    if (!c || c.allowFrom === undefined || c.allowFrom === null) {
      errors.push("allowFrom cannot be unrestricted when parent restricts it");
    } else {
      const parentSet = new Set(
        p.allowFrom.map((e) => normalizeEntry(e, localMachine)),
      );
      const extra = c.allowFrom.filter(
        (e) => !parentSet.has(normalizeEntry(e, localMachine)),
      );
      if (extra.length > 0) {
        errors.push(
          `allowFrom cannot add ${extra.join(", ")} outside parent's allowlist`,
        );
      }
    }
  }

  if (typeof p.promptCooldown === "number") {
    const cm = c?.promptCooldown;
    if (typeof cm !== "number" || cm < p.promptCooldown) {
      errors.push(
        `promptCooldown must be at least ${formatPolicyDuration(p.promptCooldown)}`,
      );
    }
  }

  if (p.allowSteer === false) {
    if (c?.allowSteer !== false) {
      errors.push("allowSteer cannot be enabled when parent disables it");
    }
  } else if (typeof p.allowSteer === "number") {
    const cs = c?.allowSteer;
    if (cs !== false && (typeof cs !== "number" || cs < p.allowSteer)) {
      errors.push(
        `allowSteer must be false or at least ${formatPolicyDuration(p.allowSteer)}`,
      );
    }
  }

  if (typeof p.maxWaits === "number") {
    const cm = c?.maxWaits;
    if (typeof cm !== "number" || cm > p.maxWaits) {
      errors.push(`maxWaits must be at most ${p.maxWaits}`);
    }
  }

  if (typeof p.minWaitInterval === "number") {
    const cm = c?.minWaitInterval;
    if (typeof cm !== "number" || cm < p.minWaitInterval) {
      errors.push(
        `minWaitInterval must be at least ${formatPolicyDuration(p.minWaitInterval)}`,
      );
    }
  }

  return errors;
}

export type PolicyDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

/** Checks whether an agent may send an outbound `ama agent prompt`. */
export function checkOutboundPrompt(opts: {
  senderId: string;
  policy: AgentPolicy | null | undefined;
  state?: PolicyState | null;
  target: PolicyActor;
  steer: boolean;
  now: number;
  ctx: PolicyMatchContext;
  inFlight?: boolean;
}): PolicyDecision {
  const p = normalizePolicy(opts.policy);
  if (!p) return { allowed: true };

  if (p.allowPrompt !== undefined && p.allowPrompt !== null) {
    if (p.allowPrompt.length === 0) {
      return {
        allowed: false,
        reason: `refused by policy: ${opts.senderId} may not prompt other agents.`,
      };
    }
    if (!matchesPolicyList(p.allowPrompt, opts.target, opts.ctx)) {
      const targetName = formatPolicyActor(opts.target);
      return {
        allowed: false,
        reason: `refused by policy: ${opts.senderId} may only prompt ${p.allowPrompt.join(", ")} (not ${targetName}).`,
      };
    }
  }

  if (opts.steer) {
    if (p.allowSteer === false) {
      return {
        allowed: false,
        reason: `refused by policy: ${opts.senderId} is not allowed to use --steer.`,
      };
    }
    if (typeof p.allowSteer === "number") {
      if (opts.inFlight) {
        return {
          allowed: false,
          reason: `refused by policy: another --steer from ${opts.senderId} is already in flight (steer cooldown is ${formatPolicyDuration(p.allowSteer)}).`,
        };
      }
      const last = opts.state?.lastSteerAt;
      if (last !== undefined && last + p.allowSteer > opts.now) {
        const nextAt = last + p.allowSteer;
        const left = formatCooldownLeft(nextAt - opts.now);
        return {
          allowed: false,
          reason: `refused by policy: steer cooldown is ${formatPolicyDuration(p.allowSteer)}; next --steer allowed in ${left} (at ${utcClock(nextAt)}).`,
        };
      }
    }
    // Per decision A3: --steer bypasses promptCooldown and is gated only by allowSteer.
    return { allowed: true };
  }

  if (typeof p.promptCooldown === "number") {
    if (opts.inFlight) {
      return {
        allowed: false,
        reason: `refused by policy: another outbound prompt from ${opts.senderId} is already in flight (cooldown is ${formatPolicyDuration(p.promptCooldown)}). Batch findings into one digest.`,
      };
    }
    const last = opts.state?.lastPromptAt;
    if (last !== undefined && last + p.promptCooldown > opts.now) {
      const nextAt = last + p.promptCooldown;
      const left = formatCooldownLeft(nextAt - opts.now);
      return {
        allowed: false,
        reason: `refused by policy: prompt cooldown is ${formatPolicyDuration(p.promptCooldown)}; next prompt allowed in ${left} (at ${utcClock(nextAt)}). Batch findings into one digest.`,
      };
    }
  }

  return { allowed: true };
}

/** Checks whether a receiver agent accepts an inbound agent-to-agent prompt. */
export function checkInboundPrompt(opts: {
  receiverId: string;
  policy: AgentPolicy | null | undefined;
  sender: PolicyActor;
  ctx: PolicyMatchContext;
}): PolicyDecision {
  const p = normalizePolicy(opts.policy);
  if (!p || p.allowFrom === undefined || p.allowFrom === null) {
    return { allowed: true };
  }
  if (matchesPolicyList(p.allowFrom, opts.sender, opts.ctx)) {
    return { allowed: true };
  }
  const senderName = formatPolicyActor(opts.sender);
  return {
    allowed: false,
    reason: `refused by policy: ${opts.receiverId} does not accept prompts from ${senderName}.`,
  };
}

/**
 * Checks whether an agent caller is authorized to modify `targetId`'s policy.
 * Compares normalized `MACHINE:ID` against `localMachine`: an agent can never
 * modify its own policy, and only the target's parent may modify it.
 */
export function checkPolicyModifyCaller(opts: {
  caller: PolicyActor;
  targetId: string;
  targetParent: string | null;
  localMachine: string;
}): PolicyDecision {
  const callerMachine = opts.caller.machine ?? opts.localMachine;
  const callerLocal = callerMachine === opts.localMachine;
  if (callerLocal && opts.caller.agent === opts.targetId) {
    return {
      allowed: false,
      reason: `refused by policy: ${opts.targetId} cannot modify its own policy.`,
    };
  }
  if (!opts.targetParent) {
    return {
      allowed: false,
      reason: `refused by policy: only a human or ${opts.targetId}'s parent may modify its policy.`,
    };
  }
  const parentParsed = parsePolicyEntry(opts.targetParent);
  if (!parentParsed) {
    return {
      allowed: false,
      reason: `refused by policy: only a human or ${opts.targetId}'s parent may modify its policy.`,
    };
  }
  const parentMachine = parentParsed.machine ?? opts.localMachine;
  if (
    parentParsed.agent !== opts.caller.agent ||
    parentMachine !== callerMachine
  ) {
    return {
      allowed: false,
      reason: `refused by policy: only a human or ${opts.targetId}'s parent may modify its policy.`,
    };
  }
  return { allowed: true };
}

/** Checks whether an agent may create a new `ama wait`. */
export function checkWaitPolicy(opts: {
  policy: AgentPolicy | null | undefined;
  activeWaits: readonly Pick<Wait, "id">[];
  check: string | null;
  every: number;
  by: number;
  now: number;
}): PolicyDecision {
  const p = normalizePolicy(opts.policy);
  if (!p) return { allowed: true };
  const problems: string[] = [];

  if (typeof p.maxWaits === "number") {
    if (p.maxWaits === 0) {
      problems.push("maxWaits is 0 (waits are disabled)");
    } else if (opts.activeWaits.length >= p.maxWaits) {
      const ids = opts.activeWaits.map((w) => w.id).join(", ");
      problems.push(
        `maxWaits is ${p.maxWaits} (${opts.activeWaits.length} active: ${ids})`,
      );
    }
  }

  if (typeof p.minWaitInterval === "number") {
    const minText = formatPolicyDuration(p.minWaitInterval);
    if (opts.check !== null) {
      if (opts.every < p.minWaitInterval) {
        problems.push(
          `minWaitInterval is ${minText} (got --every ${formatPolicyDuration(opts.every)})`,
        );
      }
    } else {
      const lead = opts.by - opts.now;
      if (lead < p.minWaitInterval) {
        problems.push(
          `minWaitInterval is ${minText} (got reminder --by in ${formatPolicyDuration(Math.max(1000, lead))})`,
        );
      }
    }
  }

  if (problems.length > 0) {
    return {
      allowed: false,
      reason: `refused by policy: ${problems.join(", and ")}.`,
    };
  }
  return { allowed: true };
}

/**
 * Returns the IDs of active waits that violate a (possibly tightened) policy.
 * Used both on the machine when tightening policy live and in the UI preview.
 */
export function violatingWaits(
  waits: readonly Pick<
    Wait,
    "id" | "setAt" | "by" | "check" | "every" | "fired"
  >[],
  policy: AgentPolicy | null | undefined,
): string[] {
  const p = normalizePolicy(policy);
  if (!p) return [];
  const active = waits
    .filter((w) => w.fired === null)
    .slice()
    .sort((a, b) => a.setAt - b.setAt || a.id.localeCompare(b.id));
  const cancelled = new Set<string>();

  if (typeof p.minWaitInterval === "number") {
    for (const w of active) {
      const span = w.check !== null ? w.every : w.by - w.setAt;
      if (span < p.minWaitInterval) cancelled.add(w.id);
    }
  }

  if (typeof p.maxWaits === "number") {
    const kept = active.filter((w) => !cancelled.has(w.id));
    if (kept.length > p.maxWaits) {
      for (const w of kept.slice(p.maxWaits)) cancelled.add(w.id);
    }
  }

  return active.filter((w) => cancelled.has(w.id)).map((w) => w.id);
}

/** Returns cooldown remaining in ms for normal prompts and steers, or 0 when ready. */
export function policyCooldownRemaining(
  policy: AgentPolicy | null | undefined,
  state: PolicyState | null | undefined,
  now: number,
): { promptMs: number; steerMs: number } {
  const p = normalizePolicy(policy);
  let promptMs = 0;
  let steerMs = 0;
  if (
    p &&
    typeof p.promptCooldown === "number" &&
    state?.lastPromptAt !== undefined
  ) {
    promptMs = Math.max(0, state.lastPromptAt + p.promptCooldown - now);
  }
  if (
    p &&
    typeof p.allowSteer === "number" &&
    state?.lastSteerAt !== undefined
  ) {
    steerMs = Math.max(0, state.lastSteerAt + p.allowSteer - now);
  }
  return { promptMs, steerMs };
}

/** Human-readable lines summarizing each active rule of a policy. */
export function policySummaryLines(
  policy: AgentPolicy | null | undefined,
): string[] {
  const p = normalizePolicy(policy);
  if (!p) return [];
  const lines: string[] = [];
  if (p.allowPrompt !== undefined && p.allowPrompt !== null) {
    lines.push(
      p.allowPrompt.length === 0
        ? "Outbound prompts: disabled"
        : `Outbound prompts: only ${p.allowPrompt.join(", ")}`,
    );
  }
  if (p.allowFrom !== undefined && p.allowFrom !== null) {
    lines.push(
      p.allowFrom.length === 0
        ? "Inbound prompts: human only"
        : `Inbound prompts: only ${p.allowFrom.join(", ")} (plus human)`,
    );
  }
  if (typeof p.promptCooldown === "number") {
    lines.push(`Prompt cooldown: ${formatPolicyDuration(p.promptCooldown)}`);
  }
  if (p.allowSteer === false) {
    lines.push("Steer (--steer): disabled");
  } else if (typeof p.allowSteer === "number") {
    lines.push(`Steer cooldown: ${formatPolicyDuration(p.allowSteer)}`);
  }
  if (typeof p.maxWaits === "number") {
    lines.push(
      p.maxWaits === 0 ? "Waits: disabled" : `Max waits: ${p.maxWaits}`,
    );
  }
  if (typeof p.minWaitInterval === "number") {
    lines.push(`Min wait interval: ${formatPolicyDuration(p.minWaitInterval)}`);
  }
  return lines;
}

/** Short label for the overview pill and conversation mode-line segment. */
export function policyBadgeText(
  policy: AgentPolicy | null | undefined,
): string {
  const p = normalizePolicy(policy);
  if (!p) return "";
  const parts: string[] = [];
  if (typeof p.promptCooldown === "number") {
    parts.push(formatPolicyDuration(p.promptCooldown));
  }
  if (p.allowPrompt !== undefined && p.allowPrompt !== null) {
    parts.push(
      p.allowPrompt.length === 0
        ? "no out"
        : p.allowPrompt.length === 1
          ? `→${p.allowPrompt[0]}`
          : `→${p.allowPrompt.length}`,
    );
  }
  if (p.allowFrom !== undefined && p.allowFrom !== null && parts.length < 2) {
    parts.push(
      p.allowFrom.length === 0
        ? "human-only"
        : p.allowFrom.length === 1
          ? `←${p.allowFrom[0]}`
          : `←${p.allowFrom.length}`,
    );
  }
  if (parts.length === 0) {
    const count = policySummaryLines(p).length;
    return count === 1 ? "policy · 1 rule" : `policy · ${count} rules`;
  }
  return `policy · ${parts.slice(0, 2).join(" ")}`;
}

/** System prompt paragraph describing the agent's active policy on start/resume. */
export function policyPromptSection(
  policy: AgentPolicy | null | undefined,
): string {
  const lines = policySummaryLines(policy);
  if (lines.length === 0) return "";
  return [
    "Communication policy (enforced by ama):",
    ...lines.map((l) => `- ${l}`),
    "Respect these limits and batch findings instead of hitting refusals.",
  ].join("\n");
}

const POLICY_TAG_OPEN = "<ama-policy>\n";
const POLICY_TAG_CLOSE = "\n</ama-policy>";
const POLICY_TAG_RE = /^<ama-policy>\n([\s\S]*?)\n<\/ama-policy>(?:\n\n|$)/;

/**
 * Notice prepended to the next prompt when an agent's policy changes live
 * (without waking an idle agent).
 */
export function policyUpdateTag(
  policy: AgentPolicy | null | undefined,
): string {
  const lines = policySummaryLines(policy);
  const body =
    lines.length === 0
      ? "ama updated your communication policy: all restrictions were cleared."
      : [
          "ama updated your communication policy (enforced immediately):",
          ...lines.map((l) => `- ${l}`),
        ].join("\n");
  return `${POLICY_TAG_OPEN}${body}${POLICY_TAG_CLOSE}`;
}

/** Strips a leading `<ama-policy>…</ama-policy>` block from a prompt's text. */
export function stripPolicyUpdate(text: string): {
  notice: string | null;
  rest: string;
} {
  const m = POLICY_TAG_RE.exec(text);
  if (!m) return { notice: null, rest: text };
  return { notice: m[1] ?? "", rest: text.slice(m[0].length) };
}

/** Quick presets for the policy UI dialogs. */
export interface PolicyPreset {
  id: string;
  label: string;
  description: string;
  policy: AgentPolicy;
}

export const POLICY_PRESETS: readonly PolicyPreset[] = [
  {
    id: "auditor",
    label: "Digest auditor",
    description: "30m prompt cooldown, no --steer, 1 wait >= 30m",
    policy: {
      promptCooldown: 30 * 60_000,
      allowSteer: false,
      maxWaits: 1,
      minWaitInterval: 30 * 60_000,
    },
  },
  {
    id: "parent-only",
    label: "Parent only",
    description: "May only message and receive from parent, no --steer",
    policy: {
      allowPrompt: ["parent"],
      allowFrom: ["parent"],
      allowSteer: false,
    },
  },
  {
    id: "isolated",
    label: "Human only",
    description: "No outbound prompts, human-only inbox, no waits",
    policy: {
      allowPrompt: [],
      allowFrom: [],
      allowSteer: false,
      maxWaits: 0,
    },
  },
];

/** Whether a string is a valid machine or agent ID component (exported for tests). */
export const isAgentId = (v: string): boolean => AGENT_ID.test(v);
export const isMachineName = (v: string): boolean => MACHINE_NAME.test(v);
