import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoAnswer } from "../conversation/read.ts";
import {
  type QuotaAccount,
  type QuotaJson,
  quotaPools,
} from "../view/quota.ts";
import { parseConfig } from "./config.ts";
import {
  ANSWERED_AT,
  cannedProxy,
  claudeAndGpt,
  claudeUsage,
  codexUsage,
  FAILING,
  gemini,
} from "./fixtures/quota.ts";
import type { Target } from "./machine.ts";
import {
  type AskProxy,
  antigravityWindows,
  claudeWindows,
  codexLive,
  pushQuotaSnapshot,
  Quota,
  QuotaPusher,
  readAccounts,
  readRouting,
} from "./quota.ts";
import { QuotaPolicyManager } from "./quota-policy.ts";

// The proxy's answer of 2026-11-28 14:43 UTC, with made-up names.
const answer = await Bun.file(
  new URL("fixtures/quota-auth-files.json", import.meta.url),
).json();
const at = Date.parse("2026-11-28T14:43:49Z");

describe("readAccounts", () => {
  const accounts = readAccounts(answer, at);
  const byId = (id: string) =>
    accounts.find((a) => a.id === id) as QuotaAccount;

  test("reads Claude's windows from the newest response that named each", () => {
    // Its newest response named only 7d; the 5h window came from an older
    // one for another model, whose reset had passed.
    const usual = byId("claude-2.json");
    expect(usual.windows.map((w) => [w.name, w.used])).toEqual([["7d", 0.02]]);
    const happy = byId("claude-4.json");
    expect(happy.windows.map((w) => [w.name, w.used, w.status])).toEqual([
      ["5h", 0.26, "allowed"],
      ["7d", 0.51, "allowed"],
      // Only its Fable responses name this window (7d_oi normalized to 7d_fable).
      ["7d_fable", 0.51, "allowed"],
    ]);
    expect(happy.windows[1]?.resetAt).toBe(1796342400_000);
  });

  test("keeps a model's own window and the cooldown of an account at its limit", () => {
    const limited = byId("claude-1.json");
    expect(limited.windows.map((w) => [w.name, w.used])).toEqual([
      ["5h", 1.01],
      ["7d", 0.25],
      ["7d_fable", 0.28],
    ]);
    expect(limited.coolingUntil).toBe(Date.parse("2026-11-28T16:20:16.041Z"));
    expect(limited.status).toBe("error");
    // The cooldowns of single models stay apart from the account's.
    expect(limited.modelCooldowns?.map((c) => [c.model, c.reason])).toEqual([
      ["claude-fable-5-2", "credential_quota"],
      ["claude-opus-5-5", "quota"],
    ]);
    expect(limited.excludedModels).toEqual([]);
  });

  test("reads excluded_models from the file, its metadata, or its attributes", () => {
    const excluded = (file: Record<string, unknown>) =>
      readAccounts({ files: [{ id: "c", provider: "claude", ...file }] }, at)[0]
        ?.excludedModels;
    expect(excluded({ excluded_models: ["claude-fable-*"] })).toEqual([
      "claude-fable-*",
    ]);
    expect(excluded({ metadata: { excluded_models: ["gpt-*", 3] } })).toEqual([
      "gpt-*",
    ]);
    expect(
      excluded({ attributes: { excluded_models: "claude-fable-*, gpt-*" } }),
    ).toEqual(["claude-fable-*", "gpt-*"]);
  });

  test("reads Codex's weekly window by its minutes, its plan, and its credits", () => {
    const codex = byId("codex-5.json");
    expect(codex.windows).toEqual([
      {
        name: "7d",
        used: 1,
        resetAt: 1796134299_000,
        status: null,
        observedAt: Date.parse("2026-11-28T14:43:47.850Z"),
      },
    ]);
    expect(codex.plan).toBe("pro");
    expect(codex.credits).toEqual({ balance: 44294.86957, unlimited: false });
  });

  test("gives an account without quota headers no windows", () => {
    const gemini = byId("antigravity-0.json");
    expect(gemini.windows).toEqual([]);
    expect(gemini.observedAt).toBeNull();
    expect(gemini.requests.success).toBe(615);
  });

  test("counts a window whose reset passed as unused", () => {
    const [account] = readAccounts(
      {
        files: [
          {
            id: "c",
            provider: "claude",
            quota: {
              observed_at: "2026-11-28T10:00:00Z",
              signals: {
                "Anthropic-Ratelimit-Unified-5h-Utilization": "0.9",
                "Anthropic-Ratelimit-Unified-5h-Reset": String(at / 1000 - 60),
              },
            },
          },
        ],
      },
      at,
    );
    expect(account?.windows[0]).toMatchObject({
      name: "5h",
      used: 0,
      status: null,
    });
  });

  test("refuses an answer without accounts", () => {
    expect(() => readAccounts({ error: "invalid management key" }, at)).toThrow(
      "no accounts",
    );
  });
});

describe("quotaPools", () => {
  test("averages each window over the accounts that named it, each up to 100%", () => {
    const pools = quotaPools(readAccounts(answer, at), at);
    const claude = pools.find((p) => p.provider === "claude");
    expect(claude?.accounts).toBe(4);
    expect(claude?.usable).toBe(3);
    // Two accounts named the 5h window: one at 101%, which counts as 100%,
    // and one at 26%. The two that named none stay out.
    const fiveHours = claude?.windows.find((w) => w.name === "5h");
    expect(fiveHours?.known).toBe(2);
    expect(fiveHours?.used).toBeCloseTo((1 + 0.26) / 2);
    const sevenDays = claude?.windows.find((w) => w.name === "7d");
    expect(sevenDays?.known).toBe(4);
    expect(sevenDays?.used).toBeCloseTo((0.25 + 0.02 + 0.07 + 0.51) / 4);
    expect(pools.find((p) => p.provider === "codex")?.windows).toEqual([
      { name: "7d", used: (1 + 0.07) / 2, resetAt: 1796134299_000, known: 2 },
    ]);
    expect(pools.find((p) => p.provider === "antigravity")?.windows).toEqual(
      [],
    );
  });

  test("leaves a disabled account out", () => {
    const account = (used: number, disabled: boolean): QuotaAccount => ({
      id: String(used),
      provider: "claude",
      label: "",
      plan: null,
      disabled,
      coolingUntil: null,
      status: "active",
      message: "",
      observedAt: at,
      error: null,
      windows: [
        { name: "7d", used, resetAt: null, status: null, observedAt: at },
      ],
      credits: null,
      requests: { success: 0, failed: 0, recent: [] },
    });
    const [pool] = quotaPools(
      [account(0.5, false), account(1, false), account(0.9, true)],
      at,
    );
    expect(pool?.windows[0]).toMatchObject({ used: 0.75, known: 2 });
    expect(pool?.accounts).toBe(2);
  });
});

describe("the providers' answers", () => {
  test("Claude names its windows in percent, including Fable from limits or iguana_necktie", () => {
    expect(claudeWindows(claudeUsage, at).map((w) => [w.name, w.used])).toEqual(
      [
        ["7d", 0.04],
        ["7d_opus", 0.12],
      ],
    );
    const reset = "2026-12-05T13:59:59Z";
    // Modern `limits` array: prefers the active weekly_scoped Fable entry and skips legacy iguana_necktie.
    const fromLimits = claudeWindows(
      {
        seven_day: { utilization: 95, resets_at: reset },
        iguana_necktie: { utilization: 41, resets_at: reset },
        limits: [
          null,
          {
            kind: "weekly_scoped",
            percent: 12,
            resets_at: reset,
            is_active: false,
            scope: { model: { display_name: "Fable 5" } },
          },
          {
            kind: "weekly_scoped",
            percent: 79,
            resets_at: reset,
            is_active: true,
            scope: { model: { display_name: "Fable" } },
          },
          {
            kind: "weekly_scoped",
            percent: 30,
            resets_at: reset,
            is_active: true,
            scope: { model: { display_name: "Sonnet" } },
          },
          {
            kind: "session",
            percent: 50,
            resets_at: reset,
            is_active: true,
            scope: { model: { display_name: "Fable" } },
          },
        ],
      },
      at,
    );
    expect(fromLimits.map((w) => [w.name, w.used, w.resetAt])).toEqual([
      ["7d", 0.95, Date.parse(reset)],
      ["7d_fable", 0.79, Date.parse(reset)],
    ]);
    // Falls back to legacy `iguana_necktie` when `limits` has no valid Fable entry.
    const fromLegacy = claudeWindows(
      {
        iguana_necktie: { utilization: 41, resets_at: reset },
        limits: [
          {
            kind: "weekly_scoped",
            percent: null,
            resets_at: reset,
            is_active: true,
            scope: { model: { display_name: "Fable 5" } },
          },
        ],
      },
      at,
    );
    expect(fromLegacy.map((w) => [w.name, w.used])).toEqual([
      ["7d_fable", 0.41],
    ]);
    // Dollar-denominated `iguana_necktie` (cloud session credits) is ignored as Fable quota.
    const dollarOnly = claudeWindows(
      {
        iguana_necktie: {
          utilization: 5,
          resets_at: reset,
          limit_dollars: 100,
          used_dollars: 5,
        },
      },
      at,
    );
    expect(dollarOnly).toEqual([]);
  });

  test("Codex names its weekly window, its plan, and its credits", () => {
    expect(codexLive(codexUsage, at)).toEqual({
      windows: [
        {
          name: "7d",
          used: 1,
          resetAt: 1796134299_000,
          status: null,
          observedAt: at,
        },
      ],
      plan: "pro",
      credits: { balance: 43443.6786635, unlimited: false },
    });
  });

  test("Antigravity names a group's windows by the share that remains", () => {
    const windows = antigravityWindows({ groups: [gemini, claudeAndGpt] }, at);
    expect(
      windows.map((w) => [w.name, Math.round(w.used * 1000) / 1000]),
    ).toEqual([
      ["gemini 7d", 0.246],
      ["gemini 5h", 0.022],
      ["claude 7d", 0.001],
      ["claude 5h", 0],
    ]);
  });
});

/** The page's POST that fetches anew. */
const post = () =>
  new Request("http://127.0.0.1:1/api/quota", {
    method: "POST",
    headers: {
      host: "127.0.0.1:1",
      origin: "http://127.0.0.1:1",
      "content-type": "application/json",
    },
    body: "{}",
  });

describe("Quota", () => {
  const here: Target = { id: "local", label: "storm", ssh: null };
  const config =
    (keyFile: string | null, refreshMinutes = 5) =>
    () => ({
      machine: null,
      url: "http://127.0.0.1:8317",
      keyFile,
      refreshMinutes,
      autoRefresh: true,
    });
  /** A proxy whose Google sandbox alone names the Gemini group, and whose first Claude account fails. */
  const proxy =
    (calls: string[]): AskProxy =>
    async (_, target, request) => {
      expect(target).toBe(here);
      if (request.path === "auth-files") return answer;
      if (request.path === "auth-files/fields") return { status: "ok" };
      if (request.path === "config") return {};
      const { url, auth_index } = request.body;
      calls.push(new URL(url).host);
      const ok = (body: unknown) => ({
        status_code: 200,
        body: JSON.stringify(body),
      });
      if (url.includes("anthropic"))
        return auth_index === FAILING
          ? { status_code: 500, body: "" }
          : ok(claudeUsage);
      if (url.includes("chatgpt")) return ok(codexUsage);
      if (url.includes("sandbox"))
        return ok({ groups: [gemini, claudeAndGpt] });
      return ok({ groups: [claudeAndGpt] });
    };

  test("answers 404 while config.yaml names no key file", async () => {
    const quota = new Quota(
      config(null),
      [here],
      () => {},
      () => Promise.reject(new Error("asked")),
    );
    expect(
      (await quota.respond(new Request("http://x/api/quota"))).status,
    ).toBe(404);
  });

  test("takes each provider's numbers now, and keeps the last response's when the provider fails", async () => {
    const calls: string[] = [];
    const published: unknown[] = [];
    const quota = new Quota(
      config("/key"),
      [here],
      (json) => published.push(json),
      proxy(calls),
    );
    const json = await quota.get();
    const byId = (id: string) => json.accounts.find((a) => a.id === id);
    expect(byId("claude-2.json")?.windows.map((w) => w.name)).toEqual([
      "7d",
      "7d_opus",
    ]);
    expect(byId("claude-2.json")?.observedAt).toBe(json.fetchedAt);
    const failed = byId("claude-1.json");
    expect(failed?.error).toBe("api.anthropic.com answered 500");
    expect(failed?.windows.map((w) => w.name)).toEqual([
      "5h",
      "7d",
      "7d_fable",
    ]);
    expect(byId("codex-5.json")?.credits?.balance).toBe(43443.6786635);
    // The daily endpoint named no Gemini group, so the sandbox's answer counts.
    expect(byId("antigravity-0.json")?.windows.map((w) => w.name)).toEqual([
      "claude 5h",
      "claude 7d",
      "gemini 5h",
      "gemini 7d",
    ]);
    expect(calls.filter((host) => host.includes("cloudcode"))).toEqual([
      "daily-cloudcode-pa.googleapis.com",
      "daily-cloudcode-pa.sandbox.googleapis.com",
    ]);
    expect(byId("xai-7.json")?.windows).toEqual([]);
    expect(published).toEqual([json]);
  });

  test("a test dashboard's stand-in moves the proxy's answers to now", async () => {
    const quota = new Quota(config("/key"), [here], () => {}, cannedProxy());
    const json = await quota.get();
    const limited = json.accounts.find((a) => a.id === "claude-1.json");
    // The cooldown ends as long after the fetch as after the fixture's answer.
    expect(
      Math.abs(
        (limited?.coolingUntil ?? 0) -
          json.fetchedAt -
          (Date.parse("2026-11-28T16:20:16.041Z") - ANSWERED_AT),
      ),
    ).toBeLessThan(5_000);
    expect(limited?.error).toBe("api.anthropic.com answered 500");
    const pool = (provider: string) =>
      json.pools.find((p) => p.provider === provider);
    expect(pool("claude")?.usable).toBe(3);
    expect(
      pool("antigravity")?.windows.find((w) => w.name === "gemini 7d")?.used,
    ).toBeCloseTo(0.246, 3);
    expect(pool("codex")?.windows[0]?.used).toBeCloseTo(1);
  });

  test("asks once for requests close together, and anew on a POST", async () => {
    const calls: string[] = [];
    const quota = new Quota(config("/key"), [here], () => {}, proxy(calls));
    const [a, b] = await Promise.all([quota.get(), quota.get()]);
    await quota.get();
    expect(a).toBe(b);
    const once = calls.length;
    expect((await quota.respond(post())).status).toBe(200);
    expect(calls.length).toBe(2 * once);
  });

  test("Claude 429s delay only that account, then successes shorten the wait", async () => {
    const attempts: number[] = [];
    const calls: string[] = [];
    const other = proxy(calls);
    const quota = new Quota(
      config("/key"),
      [here],
      () => {},
      async (config, target, request) => {
        if (request.path !== "api-call" || request.body.auth_index !== FAILING)
          return other(config, target, request);
        attempts.push(Math.round((Date.now() - at) / 60_000));
        if (attempts.length === 1) return { status_code: 429, body: "" };
        if (attempts.length === 2)
          return {
            status_code: 429,
            header: { "Retry-After": ["1500"] },
            body: "",
          };
        return { status_code: 200, body: JSON.stringify(claudeUsage) };
      },
    );
    const id = answer.files.find(
      (f: { auth_index: string }) => f.auth_index === FAILING,
    ).id;
    const poll = async (minute: number) => {
      setSystemTime(at + minute * 60_000);
      return (await quota.get(true)).accounts.find((a) => a.id === id);
    };
    try {
      await poll(0);
      expect((await poll(5))?.error).toContain("429");
      await poll(10);
      await poll(30);
      const recovered = await poll(35);
      expect(recovered?.error).toBeNull();
      expect((await poll(45))?.observedAt).toBe(recovered?.observedAt);
      await poll(50);
      await poll(55);
      await poll(60);
      await poll(65);
      expect(attempts).toEqual([0, 10, 35, 50, 60, 65]);
      expect(calls.filter((host) => host === "api.anthropic.com")).toHaveLength(
        3 * 10,
      );
    } finally {
      setSystemTime();
    }
  });

  test("asks anew once the answer is older than refresh-minutes", async () => {
    const calls: string[] = [];
    let minutes = 5;
    const quota = new Quota(
      () => ({ ...config("/key")(), refreshMinutes: minutes }),
      [here],
      () => {},
      proxy(calls),
    );
    const first = await quota.get();
    expect(await quota.get()).toBe(first);
    // A minute of 0 ms: config.yaml takes 1 at least, but the rule is the same.
    minutes = 0;
    expect(await quota.get()).not.toBe(first);
  });

  test("answers 502 when the proxy cannot answer, and keeps the last answer for the pages", async () => {
    let fail = false;
    const published: [unknown, string | null][] = [];
    const quota = new Quota(
      config("/key"),
      [here],
      (json, error) => published.push([json, error]),
      async (...args) => {
        if (fail) throw new Error("refused");
        return proxy([])(...args);
      },
    );
    const first = await quota.get();
    fail = true;
    await expect(quota.get(true)).rejects.toThrow("refused");
    // The same answer, with the policy evaluated anew for its stale flags.
    expect(published[1]?.[0]).toMatchObject({
      fetchedAt: first.fetchedAt,
      accounts: first.accounts,
    });
    expect(published[1]?.[1]).toBe("refused");
    const res = await quota.respond(post());
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain("refused");
  });

  test("skips live polling for disabled and auth-errored accounts, and includes JSON error details", async () => {
    const asked: string[] = [];
    const customProxy: AskProxy = async (_cfg, _target, request) => {
      if (request.path === "auth-files") {
        return {
          files: [
            {
              id: "claude-broken.json",
              provider: "claude",
              email: "broken@example.com",
              auth_index: "idx-broken",
              disabled: false,
              status: "error",
              status_message: "unauthorized (refresh token invalid)",
              quota: { cooldowns: [], snapshot: { headers: {} } },
              usage: {
                success_count: 0,
                failure_count: 0,
                recent_requests: [],
              },
            },
            {
              id: "claude-disabled.json",
              provider: "claude",
              email: "disabled@example.com",
              auth_index: "idx-disabled",
              disabled: true,
              status: "active",
              status_message: "",
              quota: { cooldowns: [], snapshot: { headers: {} } },
              usage: {
                success_count: 0,
                failure_count: 0,
                recent_requests: [],
              },
            },
            {
              id: "claude-429.json",
              provider: "claude",
              email: "ratelimited@example.com",
              auth_index: "idx-429",
              disabled: false,
              status: "error",
              status_message: "upstream 503",
              quota: { cooldowns: [], snapshot: { headers: {} } },
              usage: {
                success_count: 1,
                failure_count: 2,
                recent_requests: [],
              },
            },
          ],
        };
      }
      if (request.path === "auth-files/fields") return { status: "ok" };
      if (request.path === "config") throw new Error("no config route");
      asked.push(request.body.auth_index);
      return {
        status_code: 429,
        body: JSON.stringify({
          type: "error",
          error: {
            type: "rate_limit_error",
            message: "Rate limited. Please try again later.",
          },
        }),
      };
    };

    const quota = new Quota(config("/key"), [here], () => {}, customProxy);
    const json = await quota.get();
    const byId = (id: string) => json.accounts.find((a) => a.id === id);

    // Only the non-auth-errored active account is polled live.
    expect(asked).toEqual(["idx-429"]);
    expect(byId("claude-broken.json")?.error).toBe(
      "unauthorized (refresh token invalid)",
    );
    expect(byId("claude-disabled.json")?.error).toBeNull();
    expect(byId("claude-429.json")?.error).toBe(
      "api.anthropic.com answered 429: Rate limited. Please try again later.",
    );
    expect(byId("claude-429.json")?.message).toBe("upstream 503");
    // A proxy without the config route still answers the quota.
    expect(json.policy?.proxyRouting).toEqual({
      strategy: null,
      sessionAffinity: null,
      sessionAffinityTtlMs: null,
      error: "no config route",
    });
  });
});

describe("Quota's fetch and its routing policy", () => {
  const here: Target = { id: "local", label: "storm", ssh: null };
  const config = (autoRefresh: boolean) => () => ({
    machine: null,
    url: "http://127.0.0.1:8317",
    keyFile: "/key",
    refreshMinutes: 5,
    autoRefresh,
  });

  test("keeps a model's own window from the headers that the usage API leaves out", async () => {
    const now = Date.now();
    const seconds = (ms: number) => String(Math.floor(ms / 1000));
    const proxy: AskProxy = async (_cfg, _target, request) => {
      if (request.path === "auth-files")
        return {
          files: [
            {
              id: "c",
              provider: "claude",
              auth_index: "c",
              model_quotas: {
                "claude-fable-5-2": {
                  observed_at: new Date(now - 60_000).toISOString(),
                  signals: {
                    "Anthropic-Ratelimit-Unified-7d_oi-Utilization": "0.97",
                    "Anthropic-Ratelimit-Unified-7d_oi-Reset": seconds(
                      now + 86_400_000,
                    ),
                    "Anthropic-Ratelimit-Unified-7d_xx-Utilization": "0.5",
                    "Anthropic-Ratelimit-Unified-7d_xx-Reset": seconds(
                      now - 60_000,
                    ),
                    "Anthropic-Ratelimit-Unified-7d_yy-Utilization": "1",
                  },
                },
              },
            },
          ],
        };
      if (request.path === "auth-files/fields") return { status: "ok" };
      const resetAt = new Date(now + 2 * 86_400_000).toISOString();
      return {
        status_code: 200,
        body: JSON.stringify({
          ...claudeUsage,
          seven_day: { ...claudeUsage.seven_day, resets_at: resetAt },
          seven_day_opus: { ...claudeUsage.seven_day_opus, resets_at: resetAt },
        }),
      };
    };
    const quota = new Quota(config(true), [here], () => {}, proxy);
    const json = await quota.get();
    // 7d_xx's reset passed, and 7d_yy names none, so both go.
    expect(json.accounts[0]?.windows.map((w) => [w.name, w.used])).toEqual([
      ["7d", 0.04],
      ["7d_fable", 0.97],
      ["7d_opus", 0.12],
    ]);

    // When live usage also returns Fable via `limits`, it replaces the cached 7d_oi header cleanly with no duplicate.
    const proxyWithLiveFable: AskProxy = async (_cfg, _target, request) => {
      if (request.path === "auth-files" || request.path === "auth-files/fields")
        return proxy(_cfg, _target, request);
      const resetAt = new Date(now + 2 * 86_400_000).toISOString();
      return {
        status_code: 200,
        body: JSON.stringify({
          ...claudeUsage,
          seven_day: { ...claudeUsage.seven_day, resets_at: resetAt },
          seven_day_opus: { ...claudeUsage.seven_day_opus, resets_at: resetAt },
          limits: [
            {
              kind: "weekly_scoped",
              percent: 79,
              resets_at: resetAt,
              is_active: true,
              scope: { model: { display_name: "Fable 5" } },
            },
          ],
        }),
      };
    };
    const liveQuota = new Quota(
      config(true),
      [here],
      () => {},
      proxyWithLiveFable,
    );
    const liveJson = await liveQuota.get();
    expect(liveJson.accounts[0]?.windows.map((w) => [w.name, w.used])).toEqual([
      ["7d", 0.04],
      ["7d_fable", 0.79],
      ["7d_opus", 0.12],
    ]);
  });

  /** Starts a Quota with nothing active, auto-refresh off, and the policy's state; returns the requests that its first tick sent. */
  async function firstTick(policy: QuotaPolicyManager): Promise<string[]> {
    const requests: string[] = [];
    const canned = cannedProxy();
    let fetched = () => {};
    const published = new Promise<void>((resolve) => {
      fetched = resolve;
    });
    const quota = new Quota(
      config(false),
      [here],
      () => fetched(),
      (cfg, target, request) => {
        if (request.path !== "api-call") requests.push(request.path);
        return canned(cfg, target, request);
      },
      undefined,
      policy,
    );
    quota.start(() => false);
    // A tick that fetches asks the proxy at once, before its first await.
    if (requests.length) await published;
    quota.stop();
    return requests;
  }

  test("fetches and applies while a pool's policy is on, with no page open and auto-refresh off", async () => {
    const policy = new QuotaPolicyManager();
    policy.setEnabled("claude", true);
    const requests = await firstTick(policy);
    expect(requests[0]).toBe("auth-files");
    // claude-1.json cools down, so it goes to -2.
    expect(requests).toContain("auth-files/fields");
  });

  test("fetches while a pool's reset is pending", async () => {
    const policy = new QuotaPolicyManager({
      enabled: {},
      resetPending: { claude: true },
      managedExclusions: {},
    });
    expect(await firstTick(policy)).toEqual(["auth-files", "config"]);
    expect(policy.saved().resetPending).toEqual({});
  });

  test("asks nothing with no policy work, no page open, and auto-refresh off", async () => {
    expect(await firstTick(new QuotaPolicyManager())).toEqual([]);
  });
});

describe("the proxy's routing, the stale alarm, and the wake-ups", () => {
  const here: Target = { id: "local", label: "storm", ssh: null };
  const config = () => ({
    machine: null,
    url: "http://127.0.0.1:8317",
    keyFile: "/key",
    refreshMinutes: 5,
    autoRefresh: false,
  });

  test("keeps only the routing of the proxy's config, as the proxy runs it", () => {
    const H = 3_600_000;
    const routing = (r: Record<string, unknown>) =>
      readRouting({ "api-keys": ["secret"], routing: { secret: "x", ...r } });
    expect(
      routing({
        strategy: "fill-first",
        "session-affinity": true,
        "session-affinity-ttl": "24h",
      }),
    ).toEqual({
      strategy: "fill-first",
      sessionAffinity: true,
      sessionAffinityTtlMs: 24 * H,
    });
    expect(readRouting({ "api-keys": ["secret"] })).toEqual({
      strategy: "round-robin",
      sessionAffinity: false,
      sessionAffinityTtlMs: null,
    });
    // The proxy's aliases, and a strategy that it does not know.
    for (const [given, runs] of [
      [" WRR ", "weighted-round-robin"],
      ["WeightedRoundRobin", "weighted-round-robin"],
      ["ff", "fill-first"],
      ["rr", "round-robin"],
      ["", "round-robin"],
    ] as const)
      expect(routing({ strategy: given }).strategy).toBe(runs);
    // A TTL that is no positive Go duration runs as 1h; under 1 s, as 1 s.
    for (const [given, runs] of [
      [undefined, H],
      ["7d", H],
      ["0", H],
      ["-2h", H],
      ["2h30m", 2.5 * H],
      ["1.5h", 1.5 * H],
      ["10ms", 1000],
      // Go's limit: 64 bits of nanoseconds.
      ["2562047h", 2562047 * H],
      ["2562048h", H],
    ] as const)
      expect(
        routing({ "session-affinity": true, "session-affinity-ttl": given })
          .sessionAffinityTtlMs,
      ).toBe(runs);
    expect(() => readRouting("nope")).toThrow("no object");
  });

  test("names the proxy's routing in the policy view, and keeps the fetch when the config is strange", async () => {
    const quota = new Quota(config, [here], () => {}, cannedProxy());
    expect((await quota.get()).policy?.proxyRouting).toEqual({
      strategy: "weighted-round-robin",
      sessionAffinity: true,
      sessionAffinityTtlMs: 24 * 3_600_000,
    });
    const canned = cannedProxy();
    const odd = new Quota(
      config,
      [here],
      () => {},
      async (...args) => (args[2].path === "config" ? null : canned(...args)),
    );
    expect((await odd.get()).policy?.proxyRouting?.error).toBe(
      "the proxy's config is no object",
    );
  });

  test("names an enabled pool stale once the proxy failed for more than two refreshes", async () => {
    const start = Date.now();
    let fail = false;
    const canned = cannedProxy();
    const published: [QuotaJson | null, string | null][] = [];
    const policy = new QuotaPolicyManager();
    policy.setEnabled("claude", true);
    const quota = new Quota(
      config,
      [here],
      (json, error) => published.push([json, error]),
      async (...args) => {
        if (fail) throw new Error("refused");
        return canned(...args);
      },
      undefined,
      policy,
    );
    const claudeStale = () =>
      published.at(-1)?.[0]?.policy?.pools.find((p) => p.provider === "claude")
        ?.stale;
    try {
      await quota.get();
      expect(claudeStale()).toBe(false);
      fail = true;
      // Each get fetches anew, since the answer is older than 5 minutes.
      setSystemTime(start + 9 * 60_000);
      await expect(quota.get()).rejects.toThrow("refused");
      expect(claudeStale()).toBe(false);
      setSystemTime(start + 11 * 60_000);
      await expect(quota.get()).rejects.toThrow("refused");
      expect(published.at(-1)?.[1]).toBe("refused");
      expect(claudeStale()).toBe(true);
    } finally {
      setSystemTime();
    }
  });

  test("wakes up two minutes before a weekly reset, and once more a minute after it", async () => {
    const reset = Date.now() + 2 * 60_000 + 1_200;
    const proxy: AskProxy = async (_cfg, _target, request) => {
      if (request.path === "auth-files")
        return {
          files: ["a", "b"].map((id) => ({
            id,
            provider: "claude",
            auth_index: id,
          })),
        };
      if (request.path === "config") return {};
      if (request.path === "auth-files/fields") return { status: "ok" };
      return {
        status_code: 200,
        body: JSON.stringify({
          seven_day: {
            utilization: 50,
            resets_at: new Date(reset).toISOString(),
          },
        }),
      };
    };
    const wakes: (number | null)[] = [];
    const policy = new QuotaPolicyManager();
    policy.setEnabled("claude", true);
    const quota = new Quota(
      config,
      [here],
      (json) => wakes.push(json?.policy?.nextWakeAt ?? null),
      proxy,
      undefined,
      policy,
    );
    quota.start(() => false);
    try {
      await Bun.sleep(2_000);
    } finally {
      quota.stop();
    }
    expect(wakes).toEqual([reset - 2 * 60_000, reset + 60_000]);
  });
});

describe("config.yaml's quota", () => {
  test("takes a machine of machines and a key file", () => {
    const config = parseConfig(
      "machines: [{label: agent-1, ssh: agent-1, session: main}]\nquota: {machine: agent-1, key-file: ~/key}",
    );
    expect(config.quota).toEqual({
      machine: "agent-1",
      url: "http://127.0.0.1:8317",
      keyFile: "~/key",
      refreshMinutes: 5,
      autoRefresh: true,
    });
    expect(
      parseConfig("quota: {refresh-minutes: 2.5, auto-refresh: false}").quota,
    ).toMatchObject({ refreshMinutes: 2.5, autoRefresh: false });
  });

  test("refuses a machine that machines lacks, and a URL with a path", () => {
    expect(() => parseConfig("quota: {machine: nope}")).toThrow(
      "quota.machine",
    );
    expect(() => parseConfig("quota: {url: http://x/v0}")).toThrow("quota.url");
    expect(() => parseConfig("quota: {refresh-minutes: 0.5}")).toThrow(
      "quota.refresh-minutes",
    );
    expect(() => parseConfig("quota: {auto-refresh: 5}")).toThrow(
      "quota.auto-refresh",
    );
  });
});

describe("QuotaPusher and pushQuotaSnapshot", () => {
  test("writes quota.json atomically into a local machine's runtime folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ama-quota-push-"));
    try {
      const target: Target = { id: "local", label: "storm", ssh: null };
      await pushQuotaSnapshot(
        target,
        { quota: null, error: "offline" },
        { AMA_RUNTIME_DIR: dir },
      );
      const written = JSON.parse(
        await readFile(join(dir, "quota.json"), "utf8"),
      );
      expect(written).toEqual({ quota: null, error: "offline" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("serializes per-target pushes, keeps the latest snapshot, and syncs newly online targets", async () => {
    const a: Target = { id: "local", label: "storm", ssh: null };
    const b: Target = {
      id: "agent-1",
      label: "agent-1",
      ssh: ["ssh", "agent-1"],
    };
    let releaseFirst = () => {};
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const sent: { target: string; error: string | null }[] = [];
    let blocked = true;
    const pusher = new QuotaPusher(
      async (target, snapshot) => {
        if (target.id === "local" && blocked) {
          blocked = false;
          await firstGate;
        }
        sent.push({ target: target.id, error: snapshot.error });
      },
      () => {},
    );
    pusher.update({ quota: null, error: "first" }, [a]);
    pusher.update({ quota: null, error: "second" }, [a]);
    pusher.update({ quota: null, error: "third" }, [a]);
    releaseFirst();
    await pusher.flushed();
    // First push completes, queued intermediate update is coalesced to "third".
    expect(sent).toEqual([
      { target: "local", error: "first" },
      { target: "local", error: "third" },
    ]);
    // Machine b comes online later and receives the latest snapshot.
    pusher.sync(b);
    await pusher.flushed();
    expect(sent[2]).toEqual({ target: "agent-1", error: "third" });
    pusher.stop();
  });

  test("warns when a machine does not answer, and pushes the newest snapshot once it is online again", async () => {
    // A Mac that sleeps while its watch still shows it online.
    const airy: Target = { id: "airy", label: "airy", ssh: ["ssh", "airy"] };
    let asleep = true;
    const sent: (string | null)[] = [];
    const pusher = new QuotaPusher(async (_target, snapshot) => {
      if (asleep)
        throw new NoAnswer(
          "pushing quota to airy took more than 10 s, or the server stopped",
        );
      sent.push(snapshot.error);
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      pusher.update({ quota: null, error: "first" }, [airy]);
      await pusher.flushed();
      // The watch then finds airy offline, so the next update leaves it out.
      pusher.update({ quota: null, error: "second" }, []);
      asleep = false;
      // airy wakes, and the server syncs it as it comes online.
      pusher.sync(airy);
      await pusher.flushed();
      expect(sent).toEqual(["second"]);
      expect(warn.mock.calls.map(String)).toEqual([
        "ama: airy did not answer the quota's push: pushing quota to airy took more than 10 s, or the server stopped",
      ]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      pusher.stop();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  test("logs an error when a machine that answers fails the push", async () => {
    const pusher = new QuotaPusher(async () => {
      throw new Error("could not write quota.json on airy");
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      pusher.update({ quota: null, error: null }, [
        { id: "airy", label: "airy", ssh: ["ssh", "airy"] },
      ]);
      await pusher.flushed();
      expect(error.mock.calls.map(String)).toEqual([
        "ama: pushing quota to airy failed: could not write quota.json on airy",
      ]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      pusher.stop();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  test("Quota.start fetches immediately when active() holds", async () => {
    let calls = 0;
    const quota = new Quota(
      () => ({
        machine: null,
        url: "http://127.0.0.1:8317",
        keyFile: "/key",
        refreshMinutes: 5,
        autoRefresh: true,
      }),
      [{ id: "local", label: "storm", ssh: null }],
      () => {
        calls += 1;
      },
      cannedProxy(),
    );
    quota.start(() => true);
    await Bun.sleep(50);
    quota.stop();
    expect(calls).toBe(1);
  });
});
