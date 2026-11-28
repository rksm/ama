import { describe, expect, test } from "bun:test";
import { type QuotaAccount, quotaPools } from "../view/quota.ts";
import { parseConfig } from "./config.ts";
import type { Target } from "./machine.ts";
import { Quota, readAccounts } from "./quota.ts";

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

describe("Quota", () => {
  const here: Target = { id: "local", label: "storm", ssh: null };
  const config = (keyFile: string | null) => () => ({
    machine: null,
    url: "http://127.0.0.1:8317",
    keyFile,
  });

  test("answers 404 while config.yaml names no key file", async () => {
    const quota = new Quota(config(null), [here], () =>
      Promise.reject(new Error("asked")),
    );
    expect(
      (await quota.respond(new Request("http://x/api/quota"))).status,
    ).toBe(404);
  });

  test("asks the proxy once for requests close together", async () => {
    let asked = 0;
    const quota = new Quota(config("/key"), [here], async (_, target) => {
      asked++;
      expect(target).toBe(here);
      return answer;
    });
    const [a, b] = await Promise.all([quota.get(), quota.get()]);
    await quota.get();
    expect(asked).toBe(1);
    expect(a).toBe(b);
    expect(a.accounts).toHaveLength(8);
  });

  test("answers 502 when the proxy cannot answer", async () => {
    const quota = new Quota(config("/key"), [here], () =>
      Promise.reject(new Error("refused")),
    );
    const res = await quota.respond(new Request("http://x/api/quota"));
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
    });
  });

  test("refuses a machine that machines lacks, and a URL with a path", () => {
    expect(() => parseConfig("quota: {machine: nope}")).toThrow(
      "quota.machine",
    );
    expect(() => parseConfig("quota: {url: http://x/v0}")).toThrow("quota.url");
  });
});
