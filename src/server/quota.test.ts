import { describe, expect, test } from "bun:test";
import { type QuotaAccount, quotaPools } from "../view/quota.ts";
import { parseConfig } from "./config.ts";
import type { Target } from "./machine.ts";
import {
  type AskProxy,
  antigravityWindows,
  claudeWindows,
  codexLive,
  Quota,
  readAccounts,
} from "./quota.ts";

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
      // Only its Fable responses name this window.
      ["7d_oi", 0.51, "allowed"],
    ]);
    expect(happy.windows[1]?.resetAt).toBe(1796342400_000);
  });

  test("keeps a model's own window and the cooldown of an account at its limit", () => {
    const limited = byId("claude-1.json");
    expect(limited.windows.map((w) => [w.name, w.used])).toEqual([
      ["5h", 1.01],
      ["7d", 0.25],
      ["7d_oi", 0.28],
    ]);
    expect(limited.coolingUntil).toBe(Date.parse("2026-11-28T16:20:16.041Z"));
    expect(limited.status).toBe("error");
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

// What the providers answered on 2026-11-28, cut to the parts that count.
const claudeUsage = {
  five_hour: null,
  seven_day: { utilization: 4.0, resets_at: "2026-12-05T13:59:59.89+00:00" },
  seven_day_opus: {
    utilization: 12.0,
    resets_at: "2026-12-05T13:59:59.89+00:00",
  },
  seven_day_sonnet: null,
  extra_usage: { is_enabled: false, utilization: 0.0 },
};
const codexUsage = {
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
) => ({
  window,
  remainingFraction,
  resetTime,
});
const claudeAndGpt = {
  displayName: "Claude and GPT models",
  buckets: [
    bucket("weekly", 0.9986024, "2026-12-03T02:34:03Z"),
    bucket("5h", 1, null),
  ],
};
const gemini = {
  displayName: "Gemini Models",
  buckets: [
    bucket("weekly", 0.75429845, "2026-12-03T10:16:55Z"),
    bucket("5h", 0.9776493, "2026-11-28T23:52:28Z"),
  ],
};

describe("the providers' answers", () => {
  test("Claude names its windows in percent", () => {
    expect(claudeWindows(claudeUsage, at).map((w) => [w.name, w.used])).toEqual(
      [
        ["7d", 0.04],
        ["7d_opus", 0.12],
      ],
    );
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
      const { url, auth_index } = request.body;
      calls.push(new URL(url).host);
      const ok = (body: unknown) => ({
        status_code: 200,
        body: JSON.stringify(body),
      });
      if (url.includes("anthropic"))
        return auth_index === "d0ef6fed9a447567"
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
    expect(failed?.windows.map((w) => w.name)).toEqual(["5h", "7d", "7d_oi"]);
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
    expect(published[1]).toEqual([first, "refused"]);
    const res = await quota.respond(post());
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain("refused");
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
