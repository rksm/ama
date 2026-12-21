// The quota of Robert's model accounts (BRIEF.org, "Quota"). All his
// harnesses reach their models through CLIProxyAPI. Its management API
// lists the accounts (GET /v0/management/auth-files), with their cooldowns
// and the rate-limit headers of their last responses, and asks a provider
// with an account's own token (POST /v0/management/api-call), as the
// proxy's web UI does for its quota page. Of the proxy's config
// (GET /v0/management/config), which holds keys, the server keeps only the
// routing strategy and the session affinity. The proxy takes these routes only
// from its own machine, so the server runs curl there, over SSH for another
// machine, with the key on stdin and never on a command line.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { NoAnswer, runScript, shellQuote } from "../conversation/read.ts";
import type { Env } from "../runner/paths.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  extractErrorDetail,
  isAuthError,
  parseWindow,
  proxyErrorMessage,
  type QuotaAccount,
  type QuotaJson,
  type QuotaSnapshot,
  type QuotaWindow,
  quotaPools,
} from "../view/quota.ts";
import {
  accountPolicyWindows,
  isCapacity,
  type ProxyRoutingConfig,
} from "../view/quota-policy.ts";
import { checkAction, errorResponse } from "./checks.ts";
import type { Config } from "./config.ts";
import type { LogBuffer } from "./log-buffer.ts";
import type { Target } from "./machine.ts";
import type { QuotaHistory } from "./quota-history.ts";
import {
  type AuthFileFields,
  isOverridePriority,
  QuotaPolicyManager,
} from "./quota-policy.ts";
import type { ProxySessions } from "./quota-sessions.ts";
import { writeRuntimeFile } from "./runtime-file.ts";

/** How often the server looks whether a page is open and the answer old. */
const TICK_MS = 60_000;
/** Cap for setTimeout so multi-day reset wake-ups never overflow 32-bit timers. */
const MAX_WAKE_MS = 24 * 3_600_000;

/** A request to the proxy's management API: the list of accounts, its config, a provider call, or a patch of an auth file's priority or excluded models. */
export type ProxyRequest =
  | { path: "auth-files" }
  | { path: "config" }
  | { path: "api-call"; body: ApiCall }
  | { path: "auth-files/fields"; body: { name: string } & AuthFileFields };

/** What api-call sends for an account. The proxy puts the account's token in place of $TOKEN$. */
interface ApiCall {
  auth_index: string;
  method: "GET" | "POST";
  url: string;
  header: Record<string, string>;
  data?: string;
}

/** Sends a request to the proxy and returns its JSON. */
export type AskProxy = (
  config: Config["quota"],
  target: Target,
  request: ProxyRequest,
) => Promise<unknown>;

/**
 * The proxy's management key from quota.key-file. A key of one line cannot
 * end the quoted here-document that carries it early.
 */
export async function readKey(config: Config["quota"]): Promise<string> {
  const file = config.keyFile ?? "";
  const key = (
    await readFile(
      file.startsWith("~/") ? join(homedir(), file.slice(2)) : file,
      "utf8",
    )
  ).trim();
  if (!key || key.includes("\n"))
    throw new Error(`${file} holds no key of one line`);
  return key;
}

async function askProxy(
  config: Config["quota"],
  target: Target,
  request: ProxyRequest,
): Promise<unknown> {
  const key = await readKey(config);
  // A body of one line of JSON cannot end its here-document early either.
  const url = shellQuote(`${config.url}/v0/management/${request.path}`);
  const curl = "curl -sS --fail-with-body --max-time 30 -H @/dev/fd/3";
  const script =
    request.path === "auth-files" || request.path === "config"
      ? [
          `${curl} ${url} 3<<'AMA_KEY'`,
          `Authorization: Bearer ${key}`,
          "AMA_KEY",
        ]
      : request.path === "auth-files/fields"
        ? [
            `${curl} -X PATCH -H 'Content-Type: application/json' --data-binary @- ${url} 3<<'AMA_KEY' <<'AMA_BODY'`,
            `Authorization: Bearer ${key}`,
            "AMA_KEY",
            JSON.stringify(request.body),
            "AMA_BODY",
          ]
        : [
            `${curl} -H 'Content-Type: application/json' --data-binary @- ${url} 3<<'AMA_KEY' <<'AMA_BODY'`,
            `Authorization: Bearer ${key}`,
            "AMA_KEY",
            JSON.stringify(request.body),
            "AMA_BODY",
          ];
  const text = await runScript(
    `${script.join("\n")}\n`,
    target.ssh,
    undefined,
    "asking CLIProxyAPI",
  );
  if (text === null) throw new Error("curl could not ask CLIProxyAPI");
  return JSON.parse(text);
}

export interface QuotaStatus {
  on: boolean;
  polling: boolean;
  lastFetchedAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  usageStreamConnected: boolean;
}

class RateLimited extends Error {
  constructor(
    message: string,
    readonly retryAt: number,
  ) {
    super(message);
  }
}

function retryAfter(headers: unknown): number {
  if (!isObject(headers)) return 0;
  const values = headers["Retry-After"] ?? headers["retry-after"];
  const value = text(Array.isArray(values) ? values[0] : values);
  if (/^\d+$/.test(value)) {
    const until = Date.now() + Number(value) * 1000;
    return Number.isSafeInteger(until) ? until : 0;
  }
  return Date.parse(value) || 0;
}

export class Quota {
  private readonly claudeBackoff = new Map<
    string,
    { minutes: number; until: number; error: string | null }
  >();
  private last: QuotaJson | null = null;
  private lastError: string | null = null;
  private lastErrorAt: number | null = null;
  private running: Promise<QuotaJson> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;

  constructor(
    private readonly config: () => Config["quota"],
    /** The server's machines, which change in place with config.yaml. */
    private readonly targets: Target[],
    /** Gets each new answer, or the error of a failed fetch, for the pages. */
    private readonly publish: (
      quota: QuotaJson | null,
      error: string | null,
    ) => void,
    /** Tests pass a stand-in, so no check reaches the proxy. */
    private readonly ask: AskProxy = askProxy,
    /** Takes a sample of each answer, for the forecast; without it, an answer has no history. */
    private readonly history?: QuotaHistory,
    /** Per-pool routing policy toggles and patch runner. */
    private readonly policy: QuotaPolicyManager = new QuotaPolicyManager(),
    /** Which account served each session last; without it, an answer names no sessions. */
    private readonly sessions: ProxySessions | null = null,
    /** Optional log buffer for quota poll and seed events. */
    private readonly log: LogBuffer | null = null,
  ) {}

  get on(): boolean {
    return this.config().keyFile !== null;
  }

  /** Runtime status of the quota poller and usage stream, for /status. */
  status(): QuotaStatus {
    return {
      on: this.on,
      polling: this.running !== null,
      lastFetchedAt: this.last?.fetchedAt ?? null,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt,
      usageStreamConnected: this.sessions?.connected ?? false,
    };
  }

  /**
   * Fetches anew once the answer is older than config.yaml's
   * quota.refresh-minutes, while a page is open or any agent is working
   * and quota.auto-refresh holds, so pages and agents stay fresh without
   * asking the providers when everything is idle. While any pool's routing
   * policy is on or resetting, it fetches and applies anyway: clients that
   * ama does not see, such as Herdr's agents, keep using the proxy. It also
   * schedules a wake-up right after the next account reset or cooldown end.
   */
  start(active: () => boolean): void {
    this.started = true;
    const check = () => {
      if (!this.on) this.sessions?.stop();
      if (
        this.on &&
        (this.policy.hasActiveWork() || (this.config().autoRefresh && active()))
      )
        this.get().catch(() => {});
    };
    check();
    this.timer = setInterval(check, TICK_MS);
    this.scheduleWake();
  }

  stop(): void {
    this.started = false;
    this.sessions?.stop();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
  }

  /** How long an enabled pool may go without a successful apply: two of config.yaml's refreshes. */
  private staleAfterMs(): number {
    return 2 * this.config().refreshMinutes * 60_000;
  }

  /** Schedules a one-shot refresh at the next wake-up of any enabled pool: before a weekly reset, or after a reset or cooldown end. */
  private scheduleWake(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (!this.started || !this.on) return;
    const wakeAt = this.last?.policy?.nextWakeAt ?? null;
    if (wakeAt === null) return;
    const delay = Math.min(MAX_WAKE_MS, Math.max(1000, wakeAt - Date.now()));
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      if (!this.started || !this.on) return;
      // Not before the wake-up: a fetch just ahead of a pre-reset wake-up
      // would name that wake-up again.
      if (Date.now() < wakeAt) {
        this.scheduleWake();
        return;
      }
      this.get(true).catch(() => {});
    }, delay);
  }

  /** The accounts and pools, at most quota.refresh-minutes old, or new with `force`. Throws when the proxy cannot answer. */
  get(force = false): Promise<QuotaJson> {
    const maxAge = this.config().refreshMinutes * 60_000;
    if (!force && this.last && Date.now() - this.last.fetchedAt < maxAge)
      return Promise.resolve(this.last);
    this.running ??= this.fetch()
      .then(
        (quota) => {
          this.last = quota;
          this.lastError = null;
          const errored = quota.accounts.filter((a) => a.error).length;
          if (errored > 0) {
            this.log?.warn(
              "quota",
              `Polled ${quota.accounts.length} account(s) (${errored} with errors)`,
            );
          } else {
            this.log?.info(
              "quota",
              `Polled ${quota.accounts.length} account(s)`,
            );
          }
          this.publish(quota, null);
          this.scheduleWake();
          this.seed(quota);
          return quota;
        },
        (err) => {
          const msg = errorMessage(err);
          this.lastError = msg;
          this.lastErrorAt = Date.now();
          this.log?.error("quota", `Quota poll failed: ${msg}`);
          // The policy has not applied since the last answer, so its pools
          // may have turned stale.
          if (this.last?.policy)
            this.last = {
              ...this.last,
              policy: {
                ...this.policy.evaluate(
                  this.last.accounts,
                  Date.now(),
                  this.staleAfterMs(),
                ),
                proxyRouting: this.last.policy.proxyRouting ?? null,
              },
            };
          this.publish(this.last, msg);
          throw err;
        },
      )
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /** Runs the history's seed, if it wants to, and sends the answer again with what the history then says. */
  private seed(quota: QuotaJson): void {
    this.history?.seed(quota).then(
      (ran) => {
        const history = this.history;
        if (!ran || !history || !this.last) return;
        this.last = { ...this.last, history: history.summaries(this.last) };
        this.publish(this.last, null);
      },
      (err) => {
        const msg = errorMessage(err);
        this.log?.error("quota", `Quota seed failed: ${msg}`);
        console.error(`ama: the quota's seed failed: ${msg}`);
      },
    );
  }

  private async fetch(): Promise<QuotaJson> {
    const config = this.config();
    const target = this.targets.find((t) =>
      config.machine === null ? t.ssh === null : t.label === config.machine,
    );
    if (!target) throw new Error(`no machine ${config.machine} to ask`);
    this.sessions?.start(config, target);
    const fetchedAt = Date.now();
    const [answer, proxyRouting] = await Promise.all([
      this.ask(config, target, { path: "auth-files" }),
      this.ask(config, target, { path: "config" })
        .then(readRouting)
        .catch(
          (err): ProxyRoutingConfig => ({
            strategy: null,
            sessionAffinity: null,
            sessionAffinityTtlMs: null,
            // A parse error can quote the answer, which holds keys.
            error:
              err instanceof SyntaxError
                ? "the proxy's config is no JSON"
                : errorMessage(err),
          }),
        ),
    ]);
    const accounts = readAccounts(answer, fetchedAt);
    const files = (answer as { files: Record<string, unknown>[] }).files;
    await Promise.all(
      accounts.map(async (account, i) => {
        // Disabled accounts are excluded from pools, and accounts with an
        // invalid/revoked OAuth credential in CLIProxyAPI would only fail (or
        // trigger 429s) on live polling and mask the underlying auth error.
        if (account.disabled) return;
        const proxyErr = proxyErrorMessage(account, fetchedAt);
        if (isAuthError(account, fetchedAt)) {
          account.error = proxyErr;
          return;
        }
        const backoff =
          account.provider === "claude"
            ? this.claudeBackoff.get(account.id)
            : undefined;
        if (backoff && fetchedAt < backoff.until) {
          account.error = backoff.error
            ? `${backoff.error} Quota checks paused until ${new Date(backoff.until).toLocaleTimeString()}.`
            : null;
          // The proxy may have seen newer usage since the last live poll.
          const previous = this.last?.accounts.find((a) => a.id === account.id);
          if (previous) keepNewerWindows(account, previous, fetchedAt);
          return;
        }
        const file = files[i] as Record<string, unknown>;
        const ask = (call: Omit<ApiCall, "auth_index">) =>
          this.askProvider(config, target, {
            ...call,
            auth_index: text(file.auth_index),
          });
        try {
          const live = await askLive(account.provider, file, ask, fetchedAt);
          if (live) {
            // The usage APIs can leave out a model's own window that the
            // headers name, as Anthropic's does Fable's 7d_oi, so it stays
            // until its reset.
            const kept = account.windows.filter((w) => {
              const parsed = parseWindow(w.name);
              return (
                (parsed?.before || parsed?.after) &&
                !live.windows.some((l) => l.name === w.name) &&
                w.resetAt !== null &&
                w.resetAt > fetchedAt
              );
            });
            Object.assign(account, live, {
              plan: live.plan ?? account.plan,
              windows: [...live.windows, ...kept],
              observedAt: fetchedAt,
            });
          }
          account.windows.sort((a, b) => a.name.localeCompare(b.name));
          if (backoff) {
            backoff.minutes -= config.refreshMinutes;
            if (backoff.minutes <= config.refreshMinutes)
              this.claudeBackoff.delete(account.id);
            else {
              backoff.until = fetchedAt + backoff.minutes * 60_000;
              backoff.error = null;
            }
          }
        } catch (err) {
          account.error = errorMessage(err);
          if (
            account.provider === "claude" &&
            (err instanceof RateLimited || backoff)
          ) {
            const base = config.refreshMinutes;
            const current = backoff?.minutes ?? base;
            const minutes =
              err instanceof RateLimited
                ? Math.max(base, Math.min(60, current * 2))
                : current;
            const until = Math.max(
              fetchedAt + minutes * 60_000,
              err instanceof RateLimited ? err.retryAt : 0,
            );
            this.claudeBackoff.set(account.id, {
              minutes,
              until,
              error: account.error,
            });
          }
        }
      }),
    );
    const policyView = await this.policy.apply(
      accounts,
      async (name, fields) => {
        await this.ask(config, target, {
          path: "auth-files/fields",
          body: { name, ...fields },
        });
      },
      Date.now(),
      this.staleAfterMs(),
    );
    const quota = {
      fetchedAt,
      accounts,
      // lessismore: the sessions are those of the last fetch, up to
      // quota.refresh-minutes old. Revisit when the page shows them live.
      sessions:
        this.sessions?.list(fetchedAt, proxyRouting.sessionAffinityTtlMs) ?? [],
      pools: quotaPools(accounts, fetchedAt),
      policy: { ...policyView, proxyRouting },
    };
    return { ...quota, history: this.history?.add(quota) ?? [] };
  }

  /** Calls a provider with an account's token, and returns the JSON of its answer. */
  private async askProvider(
    config: Config["quota"],
    target: Target,
    body: ApiCall,
  ): Promise<unknown> {
    const answer = (await this.ask(config, target, {
      path: "api-call",
      body,
    })) as {
      status_code?: unknown;
      header?: unknown;
      body?: unknown;
    };
    const status = Number(answer?.status_code);
    if (!(status >= 200 && status < 300)) {
      const detail = extractErrorDetail(text(answer?.body));
      const base = `${new URL(body.url).host} answered ${status || "nothing"}`;
      const message = detail ? `${base}: ${detail}` : base;
      if (status === 429)
        throw new RateLimited(message, retryAfter(answer.header));
      throw new Error(message);
    }
    return JSON.parse(text(answer.body));
  }

  /** GET answers the last answer, or a new one when it is older than quota.refresh-minutes; POST fetches anew. */
  async respond(req: Request): Promise<Response> {
    if (req.method === "POST") {
      const refused = checkAction(req);
      if (refused) return refused;
    } else if (req.method !== "GET")
      return errorResponse(405, "Method not allowed");
    if (!this.on)
      return errorResponse(
        404,
        "Quota is off: config.yaml's quota names no key-file",
      );
    try {
      return Response.json(await this.get(req.method === "POST"));
    } catch (err) {
      return errorResponse(
        502,
        `Could not ask CLIProxyAPI: ${errorMessage(err)}`,
      );
    }
  }

  /**
   * GET /api/quota/policy returns the evaluated policy view (rules, tiers,
   * constraints, per-pool toggle state, and per-account recommendations).
   * POST /api/quota/policy toggles a pool ({ provider, enabled }) or forces an
   * immediate evaluation/application ({ action: "apply" }).
   */
  async respondPolicy(req: Request): Promise<Response> {
    if (req.method === "POST") {
      const refused = checkAction(req);
      if (refused) return refused;
    } else if (req.method !== "GET") {
      return errorResponse(405, "Method not allowed");
    }
    if (!this.on) {
      return errorResponse(
        404,
        "Quota is off: config.yaml's quota names no key-file",
      );
    }
    if (req.method === "GET") {
      try {
        const quota = await this.get(false);
        return Response.json(
          quota.policy ??
            this.policy.evaluate(
              quota.accounts,
              Date.now(),
              this.staleAfterMs(),
            ),
        );
      } catch (err) {
        return errorResponse(
          502,
          `Could not ask CLIProxyAPI: ${errorMessage(err)}`,
        );
      }
    }
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return errorResponse(400, "Invalid JSON body");
    }
    if (!isObject(body)) {
      return errorResponse(400, "JSON body must be an object");
    }
    if (
      typeof body.provider === "string" &&
      typeof body.enabled === "boolean"
    ) {
      const provider = body.provider.trim();
      if (!provider) return errorResponse(400, "provider must be non-empty");
      this.policy.setEnabled(provider, body.enabled);
    } else if (
      typeof body.account === "string" &&
      (body.priority === null || isOverridePriority(body.priority))
    ) {
      const now = Date.now();
      const account = this.last?.accounts.find((a) => a.id === body.account);
      if (!account)
        return errorResponse(404, `No account ${body.account} in the quota`);
      // The override lasts until the account's week resets, as the
      // policy sees the week now.
      this.policy.setOverride(
        account.id,
        body.priority === null
          ? null
          : {
              priority: body.priority,
              until: accountPolicyWindows(account, now).weekly?.resetAt ?? null,
            },
      );
    } else if (
      typeof body.account === "string" &&
      (body.capacity === null || isCapacity(body.capacity))
    ) {
      // A capacity of an account that left the proxy may still go.
      if (
        body.capacity !== null &&
        !this.last?.accounts.some((a) => a.id === body.account)
      )
        return errorResponse(404, `No account ${body.account} in the quota`);
      this.policy.setCapacity(body.account, body.capacity);
    } else if (body.action !== "apply") {
      return errorResponse(
        400,
        'Expected { "provider": string, "enabled": boolean }, { "account": string, "priority": -3 to 3 or null }, { "account": string, "capacity": 0.01 to 0.99 in whole percents, or null }, or { "action": "apply" }',
      );
    }
    try {
      // Wait for any fetch started before this toggle so the new toggle state
      // is guaranteed to apply on a fresh fetch.
      if (this.running) await this.running.catch(() => {});
      const quota = await this.get(true);
      return Response.json({
        ok: true,
        policy:
          quota.policy ??
          this.policy.evaluate(quota.accounts, Date.now(), this.staleAfterMs()),
      });
    } catch (err) {
      return errorResponse(
        502,
        `Could not apply quota policy: ${errorMessage(err)}`,
      );
    }
  }
}

/**
 * The routing that the proxy runs, from its config, and nothing else of the
 * config: the rest holds keys. The proxy reads the routing as
 * normalizedRoutingRuntimeState in its sdk/cliproxy/service_config.go does:
 * a strategy's aliases name it, and any other runs as round-robin; a time
 * to live of session affinity that is no positive Go duration runs as 1h,
 * and one under a second as a second.
 */
export function readRouting(data: unknown): ProxyRoutingConfig {
  if (!isObject(data)) throw new Error("the proxy's config is no object");
  const routing = isObject(data.routing) ? data.routing : {};
  const strategy = text(routing.strategy).trim().toLowerCase();
  const affinity = routing["session-affinity"] === true;
  const ttl = goDuration(text(routing["session-affinity-ttl"]).trim());
  return {
    strategy: ["weighted-round-robin", "weightedroundrobin", "wrr"].includes(
      strategy,
    )
      ? "weighted-round-robin"
      : ["fill-first", "fillfirst", "ff"].includes(strategy)
        ? "fill-first"
        : "round-robin",
    sessionAffinity: affinity,
    sessionAffinityTtlMs: !affinity
      ? null
      : ttl === null || ttl <= 0
        ? 3_600_000
        : Math.max(1000, ttl),
  };
}

const GO_UNITS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

/** A Go duration such as "24h", "1.5h", or "2h30m", in ms, as time.ParseDuration reads it, or null. */
function goDuration(value: string): number | null {
  const match = /^([-+]?)(.+)$/.exec(value);
  if (!match) return null;
  const [, sign, rest = ""] = match;
  if (rest === "0") return 0;
  const parts = [...rest.matchAll(/(\d+\.?\d*|\.\d+)(ns|us|µs|μs|ms|h|m|s)/g)];
  if (!parts.length || parts.map((m) => m[0]).join("") !== rest) return null;
  const ms = parts.reduce(
    (sum, m) => sum + Number(m[1]) * (GO_UNITS[m[2] ?? ""] ?? 0),
    0,
  );
  // Go keeps a duration in 64 bits of nanoseconds, and refuses a longer one.
  if (!(ms * 1e6 < 2 ** 63)) return null;
  return sign === "-" ? -ms : ms;
}

/** The live part of an account: its windows, and its plan and credits where the provider names them. */
type Live = Pick<QuotaAccount, "windows" | "plan" | "credits">;

/**
 * Asks the account's provider for its quota now, with the requests of the
 * proxy's web UI. Null for a provider without such a request, such as xai.
 */
async function askLive(
  provider: string,
  file: Record<string, unknown>,
  ask: (call: Omit<ApiCall, "auth_index">) => Promise<unknown>,
  now: number,
): Promise<Live | null> {
  const token = { Authorization: "Bearer $TOKEN$" };
  if (provider === "claude") {
    const usage = await ask({
      method: "GET",
      url: "https://api.anthropic.com/api/oauth/usage",
      header: {
        ...token,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-cli/2.1.280 (external, cli)",
      },
    });
    return { windows: claudeWindows(usage, now), plan: null, credits: null };
  }
  if (provider === "codex") {
    const idToken = isObject(file.id_token) ? file.id_token : {};
    const accountId = text(idToken.chatgpt_account_id);
    const usage = await ask({
      method: "GET",
      url: "https://chatgpt.com/backend-api/wham/usage",
      header: {
        ...token,
        "User-Agent": "codex-tui/0.149.1",
        ...(accountId ? { "Chatgpt-Account-Id": accountId } : {}),
      },
    });
    return codexLive(usage, now);
  }
  if (provider === "antigravity") {
    // The three endpoints answer apart: on 2026-11-28 the daily one once
    // left out the Gemini group, and the production one called every
    // bucket unused. The web UI asks them in this order too.
    let first: QuotaWindow[] | null = null;
    let failure: unknown = null;
    for (const host of [
      "daily-cloudcode-pa.googleapis.com",
      "daily-cloudcode-pa.sandbox.googleapis.com",
      "cloudcode-pa.googleapis.com",
    ]) {
      try {
        const summary = await ask({
          method: "POST",
          url: `https://${host}/v1internal:retrieveUserQuotaSummary`,
          header: {
            ...token,
            "Content-Type": "application/json",
            "User-Agent":
              "antigravity/cli/1.5.18 (aidev_client; os_type=linux; arch=amd64)",
          },
          data: JSON.stringify({ project: text(file.project_id) }),
        });
        const windows = antigravityWindows(summary, now);
        if (windows.some((w) => w.name.startsWith("gemini")))
          return { windows, plan: null, credits: null };
        if (windows.length) first ??= windows;
      } catch (err) {
        failure ??= err;
      }
    }
    if (first) return { windows: first, plan: null, credits: null };
    throw failure ?? new Error("Google named no quota");
  }
  return null;
}

/** Parses a finite number or numeric string, or null. */
function finiteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Normalizes Anthropic's header alias `7d_oi` to `7d_fable` so live and header windows share one key. */
function claudeWindowName(name: string): string {
  return name.toLowerCase() === "7d_oi" ? "7d_fable" : name;
}

/**
 * Finds Fable's weekly limit in Claude's modern `limits` array (`kind:
 * "weekly_scoped"` and model display name "Fable" / "Fable 5"), preferring an
 * active entry.
 */
function claudeFableLimit(
  usage: Record<string, unknown>,
  now: number,
): QuotaWindow | null {
  if (!Array.isArray(usage.limits)) return null;
  const candidates: { active: boolean; percent: number; resetsAt: unknown }[] =
    [];
  for (const item of usage.limits) {
    if (!isObject(item)) continue;
    if (text(item.kind).trim().toLowerCase() !== "weekly_scoped") continue;
    const scope = isObject(item.scope) ? item.scope : null;
    const model = scope && isObject(scope.model) ? scope.model : null;
    const displayName = text(model?.display_name).trim().toLowerCase();
    if (!/^fable(?:\b|$)/.test(displayName)) continue;
    const percent = finiteNumber(item.percent);
    if (percent === null) continue;
    candidates.push({
      active: item.is_active === true,
      percent,
      resetsAt: item.resets_at,
    });
  }
  const picked = candidates.find((c) => c.active) ?? candidates[0];
  return picked
    ? window("7d_fable", picked.percent / 100, time(picked.resetsAt), now)
    : null;
}

/** Whether a Claude usage object represents a dollar-denominated balance rather than a quota percentage. */
const isDollarWindow = (value: Record<string, unknown>): boolean =>
  finiteNumber(value.limit_dollars) !== null ||
  finiteNumber(value.used_dollars) !== null ||
  finiteNumber(value.remaining_dollars) !== null;

/**
 * Claude's usage: five_hour, seven_day, model-specific seven_day_* keys, and
 * Fable's weekly limit from the modern `limits` array or legacy `iguana_necktie`
 * key (ignoring dollar-denominated cloud-session credits), in percent.
 */
export function claudeWindows(usage: unknown, now: number): QuotaWindow[] {
  if (!isObject(usage)) throw new Error("Anthropic's answer is no object");
  const windows: QuotaWindow[] = Object.entries(usage).flatMap(
    ([key, value]) => {
      const match = /^(five_hour|seven_day)(?:_(.+))?$/.exec(key);
      const util = isObject(value) ? finiteNumber(value.utilization) : null;
      if (!match || !isObject(value) || util === null) return [];
      const span = match[1] === "five_hour" ? "5h" : "7d";
      const name = claudeWindowName(match[2] ? `${span}_${match[2]}` : span);
      return [window(name, util / 100, time(value.resets_at), now)];
    },
  );
  if (!windows.some((w) => w.name === "7d_fable")) {
    const modern = claudeFableLimit(usage, now);
    if (modern) {
      windows.push(modern);
    } else if (
      isObject(usage.iguana_necktie) &&
      !isDollarWindow(usage.iguana_necktie)
    ) {
      const util = finiteNumber(usage.iguana_necktie.utilization);
      if (util !== null) {
        windows.push(
          window(
            "7d_fable",
            util / 100,
            time(usage.iguana_necktie.resets_at),
            now,
          ),
        );
      }
    }
  }
  return windows;
}

/** Codex's usage: a primary and a secondary window, a limit of its own for some models, its plan, and its credits. */
export function codexLive(usage: unknown, now: number): Live {
  if (!isObject(usage)) throw new Error("OpenAI's answer is no object");
  const windowsOfLimit = (limit: unknown, name: string): QuotaWindow[] =>
    (isObject(limit) ? [limit.primary_window, limit.secondary_window] : [])
      .filter(isObject)
      .filter((w) => Number(w.limit_window_seconds) > 0)
      .map((w) => {
        const minutes = Number(w.limit_window_seconds) / 60;
        return window(
          name ? `${name} ${span(minutes)}` : span(minutes),
          Number(w.used_percent) / 100,
          seconds(w.reset_at),
          now,
        );
      });
  const additional = Array.isArray(usage.additional_rate_limits)
    ? usage.additional_rate_limits.filter(isObject)
    : [];
  const credits = isObject(usage.credits) ? usage.credits : null;
  const balance = Number(credits?.balance);
  return {
    windows: [
      ...windowsOfLimit(usage.rate_limit, ""),
      ...additional.flatMap((a) =>
        windowsOfLimit(a.rate_limit, text(a.limit_name) || "limit"),
      ),
    ],
    plan: text(usage.plan_type) || null,
    credits: credits && {
      balance: Number.isFinite(balance) ? balance : null,
      unlimited: credits.unlimited === true,
    },
  };
}

/**
 * Antigravity's quota summary: groups of models, such as "Gemini Models"
 * and "Claude and GPT models", each with a 5h and a weekly bucket, as the
 * share that remains. A window's name is its group's first word, in lower
 * case, and its span, such as "gemini 5h".
 */
export function antigravityWindows(
  summary: unknown,
  now: number,
): QuotaWindow[] {
  const groups =
    isObject(summary) && Array.isArray(summary.groups) ? summary.groups : [];
  return groups.filter(isObject).flatMap((group) => {
    const name =
      text(group.displayName).split(" ")[0]?.toLowerCase() || "group";
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    return buckets
      .filter((b) => isObject(b) && typeof b.remainingFraction === "number")
      .map((b: Record<string, unknown>) =>
        window(
          `${name} ${b.window === "weekly" ? "7d" : text(b.window)}`,
          1 - (b.remainingFraction as number),
          time(b.resetTime),
          now,
        ),
      );
  });
}

/** A window asked for at `now`. A window whose reset passed counts as unused. */
function window(
  name: string,
  used: number,
  resetAt: number | null,
  now: number,
): QuotaWindow {
  const passed = resetAt !== null && resetAt <= now;
  return {
    name,
    used: passed ? 0 : used,
    resetAt,
    status: null,
    observedAt: now,
  };
}

function keepNewerWindows(
  account: QuotaAccount,
  previous: QuotaAccount,
  now: number,
): void {
  const windows = new Map(account.windows.map((w) => [w.name, w]));
  for (const w of previous.windows) {
    if (w.resetAt !== null && w.resetAt <= now) continue;
    const current = windows.get(w.name);
    if (!current || current.observedAt < w.observedAt) windows.set(w.name, w);
  }
  account.windows = [...windows.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  account.observedAt =
    Math.max(account.observedAt ?? 0, previous.observedAt ?? 0) || null;
}

/** One response's rate-limit headers, as the proxy keeps them for an account and for each of its models. */
interface Observation {
  observed_at?: unknown;
  signals?: Record<string, unknown>;
}

/**
 * The accounts of the proxy's list, with the windows of their last
 * responses' headers, which the live calls replace. Each window comes from
 * the newest response that named it, and a window whose reset passed counts
 * as unused. The proxy is trusted less than the server, so a field of the
 * wrong type counts as missing.
 */
export function readAccounts(data: unknown, now: number): QuotaAccount[] {
  const files = (data as { files?: unknown } | null)?.files;
  if (!Array.isArray(files)) throw new Error("the answer holds no accounts");
  return files.map((file: Record<string, unknown>) => {
    const provider = text(file.provider);
    const observations = [
      file.quota,
      ...Object.values(isObject(file.model_quotas) ? file.model_quotas : {}),
    ]
      .filter(isObject)
      .map((o: Observation) => ({
        at: time(o.observed_at),
        signals: isObject(o.signals) ? o.signals : {},
      }))
      .filter(
        (o): o is { at: number; signals: Record<string, unknown> } =>
          o.at !== null,
      )
      .sort((a, b) => b.at - a.at);
    const windows = new Map<string, QuotaWindow>();
    for (const o of observations)
      for (const w of windowsOf(provider, o.signals, o.at))
        if (!windows.has(w.name))
          windows.set(
            w.name,
            w.resetAt !== null && w.resetAt <= now
              ? { ...w, used: 0, status: null }
              : w,
          );
    const newest = observations[0]?.signals ?? {};
    const cooldowns = Array.isArray(file.cooldowns) ? file.cooldowns : [];
    const cooling = cooldowns
      .filter((c) => isObject(c) && c.scope === "credential")
      .map((c) => time(c.retry_at))
      .filter((at): at is number => at !== null);
    const modelCooldowns = cooldowns
      .filter((c) => isObject(c) && c.scope === "model")
      .flatMap((c: Record<string, unknown>) => {
        const retryAt = time(c.retry_at);
        const model = text(c.model_key);
        const reason = text(c.reason);
        return model && retryAt !== null
          ? [{ model, retryAt, ...(reason && { reason }) }]
          : [];
      });
    const balance = Number(newest["X-Codex-Credits-Balance"]);
    const recent = Array.isArray(file.recent_requests)
      ? file.recent_requests
      : [];
    return {
      id: text(file.id),
      provider,
      label: text(file.label) || text(file.email) || text(file.id),
      plan: text(newest["X-Codex-Plan-Type"]) || null,
      disabled: file.disabled === true,
      coolingUntil: cooling.length ? Math.max(...cooling) : null,
      status: text(file.status),
      message: text(file.status_message),
      observedAt: observations[0]?.at ?? null,
      error: null,
      windows: [...windows.values()].sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
      credits:
        newest["X-Codex-Credits-Balance"] === undefined
          ? null
          : {
              balance: Number.isFinite(balance) ? balance : null,
              unlimited:
                text(newest["X-Codex-Credits-Unlimited"]).toLowerCase() ===
                "true",
            },
      requests: {
        success: count(file.success),
        failed: count(file.failed),
        recent: recent.filter(isObject).map((r) => ({
          time: text(r.time),
          success: count(r.success),
          failed: count(r.failed),
        })),
      },
      priority: integer(file.priority) ?? 0,
      weight: integer(file.weight),
      excludedModels: excludedModels(file),
      modelCooldowns,
    };
  });
}

/**
 * An auth file's excluded_models: its own field, or its metadata's, or its
 * attributes' as a list with commas, as the proxy keeps it in each place.
 */
function excludedModels(file: Record<string, unknown>): string[] {
  const metadata = isObject(file.metadata) ? file.metadata : {};
  const attributes = isObject(file.attributes) ? file.attributes : {};
  for (const value of [
    file.excluded_models,
    metadata.excluded_models,
    attributes.excluded_models,
  ]) {
    const list = Array.isArray(value)
      ? value.map(text)
      : typeof value === "string"
        ? value.split(",")
        : null;
    if (list) return list.map((m) => m.trim()).filter(Boolean);
  }
  return [];
}

const CLAUDE_WINDOW = /^Anthropic-Ratelimit-Unified-(.+)-Utilization$/;
const CODEX_WINDOW = /^X-Codex-(?:(.+)-)?(Primary|Secondary)-Used-Percent$/;

/**
 * The windows that one response's headers name. Claude names each window,
 * such as 5h, 7d, or a model's own 7d_oi, with its use as a fraction and its
 * reset in seconds. Codex names a primary and a secondary window by their
 * minutes, with the use in percent, and leaves a window of 0 minutes unused;
 * a limit of its own, such as one for a model, has its name before them.
 */
function windowsOf(
  provider: string,
  signals: Record<string, unknown>,
  observedAt: number,
): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  for (const [header, value] of Object.entries(signals)) {
    const used = Number(value);
    if (!Number.isFinite(used)) continue;
    const claude = provider === "claude" && CLAUDE_WINDOW.exec(header);
    if (claude) {
      const raw = claude[1] as string;
      const head = `Anthropic-Ratelimit-Unified-${raw}`;
      windows.push({
        name: claudeWindowName(raw),
        used,
        resetAt: seconds(signals[`${head}-Reset`]),
        status: text(signals[`${head}-Status`]) || null,
        observedAt,
      });
    }
    const codex = provider === "codex" && CODEX_WINDOW.exec(header);
    if (codex) {
      const [, limit, which] = codex;
      const head = `X-Codex-${limit ? `${limit}-` : ""}${which}`;
      const minutes = Number(signals[`${head}-Window-Minutes`]);
      if (!(minutes > 0)) continue;
      const after = Number(signals[`${head}-Reset-After-Seconds`]);
      const limitName =
        limit && (text(signals[`X-Codex-${limit}-Limit-Name`]) || limit);
      windows.push({
        name: limitName ? `${limitName} ${span(minutes)}` : span(minutes),
        used: used / 100,
        resetAt:
          seconds(signals[`${head}-Reset-At`]) ??
          (after > 0 ? observedAt + after * 1000 : null),
        status: null,
        observedAt,
      });
    }
  }
  return windows;
}

/** A window's span from its minutes, such as "5h" for 300 and "7d" for 10080. */
const span = (minutes: number) =>
  minutes % 1440 === 0
    ? `${minutes / 1440}d`
    : minutes % 60 === 0
      ? `${minutes / 60}h`
      : `${minutes}m`;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const count = (v: unknown): number => (typeof v === "number" && v >= 0 ? v : 0);
/** A signed integer from a number or numeric string, or null. */
function integer(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^-?\d+$/.test(v.trim()))
    return Number.parseInt(v.trim(), 10);
  return null;
}
/** An ISO time, in ms, or null. */
function time(v: unknown): number | null {
  const at = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isFinite(at) ? at : null;
}
/** A time in Unix seconds, as a number or a text, in ms, or null. */
function seconds(v: unknown): number | null {
  const s =
    typeof v === "number" || (typeof v === "string" && v !== "")
      ? Number(v)
      : 0;
  return Number.isFinite(s) && s > 0 ? s * 1000 : null;
}

/** Writes one quota snapshot to a machine's runtime folder (quota.json). */
export type PushQuota = (
  target: Target,
  snapshot: QuotaSnapshot,
) => Promise<void>;

/** Writes the latest quota snapshot into the target's runtime folder, so local and remote agents read it without calling the dashboard HTTP API. */
export function pushQuotaSnapshot(
  target: Target,
  snapshot: QuotaSnapshot,
  env: Env = process.env,
): Promise<void> {
  return writeRuntimeFile(target, "quota.json", JSON.stringify(snapshot), env);
}

/**
 * Keeps each online machine's runtime quota.json up to date, serializing
 * writes per machine so fast publishes never race. A machine that does not
 * answer, such as a Mac that sleeps while its watch still shows it online,
 * gets the next snapshot, or the newest one when it comes online again
 * (sync), so its silence is a warning, not an error.
 */
export class QuotaPusher {
  private latest: QuotaSnapshot | null = null;
  private stopped = false;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly queued = new Map<string, Target>();

  constructor(
    private readonly push: PushQuota = pushQuotaSnapshot,
    private readonly onError: (target: Target, err: unknown) => void = (
      target,
      err,
    ) => {
      if (err instanceof NoAnswer)
        console.warn(
          `ama: ${target.label} did not answer the quota's push: ${errorMessage(err)}`,
        );
      else
        console.error(
          `ama: pushing quota to ${target.label} failed: ${errorMessage(err)}`,
        );
    },
  ) {}

  /** Records the newest snapshot and pushes it to every online target. */
  update(snapshot: QuotaSnapshot, online: readonly Target[]): void {
    this.latest = snapshot;
    for (const target of online) this.send(target);
  }

  /** Pushes the newest snapshot to a target that just came online. */
  sync(target: Target): void {
    if (this.latest) this.send(target);
  }

  private send(target: Target): void {
    if (this.stopped || !this.latest) return;
    if (this.inFlight.has(target.id)) {
      this.queued.set(target.id, target);
      return;
    }
    const snapshot = this.latest;
    const task = this.push(target, snapshot)
      .catch((err) => {
        if (!this.stopped) this.onError(target, err);
      })
      .finally(() => {
        this.inFlight.delete(target.id);
        const next = this.queued.get(target.id);
        this.queued.delete(target.id);
        if (next && !this.stopped) this.send(next);
      });
    this.inFlight.set(target.id, task);
  }

  stop(): void {
    this.stopped = true;
    this.queued.clear();
  }

  async flushed(): Promise<void> {
    await Promise.all([...this.inFlight.values()]);
  }
}
