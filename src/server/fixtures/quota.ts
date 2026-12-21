// The proxy's answers of 2026-11-28 for the quota (BRIEF.org, "Quota"), with
// made-up names: its list of accounts (quota-auth-files.json) and what the
// providers answered. The unit tests read them as they are, and
// cannedProxy() answers a test dashboard with them, moved to now.

import type { Call } from "../../conversation/usage.ts";
import type { AskProxy } from "../quota.ts";
import type { ReadCalls } from "../quota-seed.ts";
import type { WatchUsage } from "../quota-sessions.ts";

/** When the proxy listed the accounts of quota-auth-files.json. */
export const ANSWERED_AT = Date.parse("2026-11-28T14:43:49Z");

/** Anthropic's usage of an account, cut to the parts that count. */
export const claudeUsage = {
  five_hour: null,
  seven_day: { utilization: 4.0, resets_at: "2026-12-05T13:59:59.89+00:00" },
  seven_day_opus: {
    utilization: 12.0,
    resets_at: "2026-12-05T13:59:59.89+00:00",
  },
  seven_day_sonnet: null,
  extra_usage: { is_enabled: false, utilization: 0.0 },
};

/** OpenAI's usage of a Codex account at its weekly limit, with its credits. */
export const codexUsage = {
  plan_type: "pro",
  rate_limit: {
    primary_window: {
      used_percent: 100,
      limit_window_seconds: 604800,
      reset_at: 1796134299,
    },
    secondary_window: null,
  },
  additional_rate_limits: null,
  credits: { has_credits: true, unlimited: false, balance: "43443.6786635000" },
};

const bucket = (
  window: string,
  remainingFraction: number,
  resetTime: string | null,
) => ({ window, remainingFraction, resetTime });

/** Google's groups of an Antigravity account. */
export const claudeAndGpt = {
  displayName: "Claude and GPT models",
  buckets: [
    bucket("weekly", 0.9986024, "2026-12-03T02:34:03Z"),
    bucket("5h", 1, null),
  ],
};
export const gemini = {
  displayName: "Gemini Models",
  buckets: [
    bucket("weekly", 0.75429845, "2026-12-03T10:16:55Z"),
    bucket("5h", 0.9776493, "2026-11-28T23:52:28Z"),
  ],
};

/** The auth index of the Claude account whose provider fails, so it keeps its last response's numbers. */
export const FAILING = "d0ef6fed9a447567";

/**
 * A proxy for a test dashboard: the list of accounts and the providers'
 * answers, with every time moved by as much as now is after ANSWERED_AT, so
 * the cooldowns and resets stay as far off as they were. The first Claude
 * account's provider fails, and only Google's sandbox names the Gemini
 * group, as in the unit tests. It reads no key.
 */
export function cannedProxy(): AskProxy {
  const list = Bun.file(new URL("quota-auth-files.json", import.meta.url));
  // The patched priorities, by auth file. The proxy's list reports them,
  // but not excluded_models.
  const priorities = new Map<string, number>();
  return async (_config, _target, request) => {
    const moved = <T>(value: T): T => shifted(value, Date.now() - ANSWERED_AT);
    if (request.path === "auth-files/fields") {
      const { name, priority } = request.body;
      if (priority !== undefined) priorities.set(name, priority);
      return { status: "ok" };
    }
    if (request.path === "auth-files") {
      const data = moved(
        (await list.json()) as { files: Record<string, unknown>[] },
      );
      data.files = data.files.map((f) => {
        const priority = priorities.get(typeof f.id === "string" ? f.id : "");
        return priority === undefined ? f : { ...f, priority };
      });
      return data;
    }
    if (request.path === "config")
      return {
        routing: {
          strategy: "weighted-round-robin",
          "session-affinity": true,
          "session-affinity-ttl": "24h",
        },
      };
    const { url, auth_index } = request.body;
    const ok = (body: unknown) => ({
      status_code: 200,
      body: JSON.stringify(moved(body)),
    });
    if (url.includes("anthropic"))
      return auth_index === FAILING
        ? { status_code: 500, body: "" }
        : ok(claudeUsage);
    // Give the second Codex account a larger plan for mixed-pool checks.
    if (url.includes("chatgpt"))
      return ok(
        auth_index === "0500167299c8c50e"
          ? { ...codexUsage, plan_type: "promax" }
          : codexUsage,
      );
    if (url.includes("sandbox")) return ok({ groups: [gemini, claudeAndGpt] });
    return ok({ groups: [claudeAndGpt] });
  };
}

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;
/** Unix seconds of these years, as the headers and OpenAI write a reset. */
const SECONDS = (n: number) => n > 1.5e9 && n < 2.5e9;

/** `value` with each time in it moved by `ms`: ISO times, and Unix seconds as numbers or texts. */
function shifted<T>(value: T, ms: number): T {
  const s = Math.round(ms / 1000);
  const move = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (ISO.test(v)) return new Date(Date.parse(v) + ms).toISOString();
      if (/^\d{10}$/.test(v) && SECONDS(Number(v)))
        return String(Number(v) + s);
      return v;
    }
    if (typeof v === "number" && Number.isInteger(v) && SECONDS(v))
      return v + s;
    if (Array.isArray(v)) return v.map(move);
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, move(x)]),
      );
    return v;
  };
  return move(value) as T;
}

/**
 * A stand-in for a machine's model calls (src/conversation/usage.ts), so
 * that a test dashboard's seed reads no transcript: a Claude Code call every
 * 15 minutes over the last 8 days, which gives the seed a week to estimate.
 */
export function cannedCalls(): ReadCalls {
  return async () => {
    const calls: Call[] = [];
    const now = Date.now();
    for (let at = now - 8 * 86_400_000; at < now; at += 15 * 60_000)
      calls.push({
        harness: "claude",
        at,
        model: "claude-opus-5-5",
        input: 10,
        cacheRead: 40_000,
        cacheWrite: 2_000,
        output: 1_000,
      });
    return calls;
  };
}

/**
 * A stand-in for the proxy's usage stream: it hands over the records that
 * `records` gives at the stream's start, which the first fetch makes, and
 * then waits until the stream stops.
 */
export function cannedUsage(
  records: () => Promise<unknown[]> = async () => [],
): WatchUsage {
  return async (_config, _target, signal, onRecord) => {
    for (const record of await records()) onRecord(record);
    await new Promise((resolve) =>
      signal.addEventListener("abort", resolve, { once: true }),
    );
  };
}
