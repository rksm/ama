import { describe, expect, test } from "bun:test";
import {
  modelPool,
  modelQuota,
  type QuotaAccount,
  type QuotaJson,
  quotaPools,
  shownWindow,
  windowBinds,
  windowLabel,
  windowShort,
  windowSpan,
} from "./quota.ts";

const now = Date.parse("2026-11-28T20:20:00Z");
const HOUR = 3_600_000;

/** An account with windows of these names and uses, resting until `cooling`. */
function account(
  provider: string,
  windows: [string, number][],
  cooling: number | null = null,
): QuotaAccount {
  return {
    id: `${provider}-${Math.random()}`,
    provider,
    label: provider,
    plan: null,
    disabled: false,
    coolingUntil: cooling,
    status: "active",
    message: "",
    observedAt: now,
    error: null,
    windows: windows.map(([name, used]) => ({
      name,
      used,
      resetAt: now + HOUR,
      status: null,
      observedAt: now,
    })),
    credits: null,
    requests: { success: 0, failed: 0, recent: [] },
  };
}

function json(accounts: QuotaAccount[]): QuotaJson {
  return { fetchedAt: now, accounts, pools: quotaPools(accounts, now) };
}

describe("a model's pool", () => {
  test("is the model's provider, not the harness's", () => {
    expect(modelPool("claude-fable-5-2")).toEqual({
      provider: "claude",
      group: null,
    });
    // Claude Code on a GPT model draws on the Codex accounts.
    expect(modelPool("gpt-6.2-sol")?.provider).toBe("codex");
    expect(modelPool("gemini-4-neon")).toEqual({
      provider: "antigravity",
      group: "gemini",
    });
    expect(modelPool("grok-5")?.provider).toBe("xai");
    expect(modelPool("xiaomi/mimo")).toBeNull();
  });

  test("binds the pool's windows, a model's own window, and an Antigravity group's", () => {
    expect(windowBinds("7d", "claude-fable-5-2", null)).toBe(true);
    expect(windowBinds("7d_opus", "claude-opus-5-5", null)).toBe(true);
    expect(windowBinds("7d_opus", "claude-fable-5-2", null)).toBe(false);
    expect(windowBinds("gemini 7d", "gemini-4-neon", "gemini")).toBe(true);
    expect(windowBinds("claude 7d", "gemini-4-neon", "gemini")).toBe(false);
    expect(windowBinds("gpt-6-astra 7d", "gpt-6-astra", null)).toBe(true);
    expect(windowBinds("gpt-6-astra 7d", "gpt-6.2-sol", null)).toBe(false);
  });
});

describe("a window's name", () => {
  test("reads as its span, its group or limit, and its model", () => {
    expect(windowSpan("5h")).toBe(5 * HOUR);
    expect(windowSpan("gemini 7d")).toBe(7 * 24 * HOUR);
    expect(windowSpan("7d_opus")).toBe(7 * 24 * HOUR);
    expect(windowLabel("5h")).toBe("5 hours");
    expect(windowLabel("7d_opus")).toBe("7 days, opus");
    expect(windowLabel("gemini 5h")).toBe("Gemini, 5 hours");
    expect(windowShort("7d_fable", "claude")).toBe("7d fable");
    expect(windowShort("gemini 7d", "antigravity")).toBe("7d");
    expect(windowShort("gpt-6-astra 7d", "codex")).toBe("7d gpt-6-astra");
  });
});

describe("what an agent shows", () => {
  const claude = [
    account("claude", [
      ["5h", 0.08],
      ["7d", 0.26],
      ["7d_fable", 0.28],
    ]),
    account("claude", [
      ["7d", 0.04],
      ["7d_fable", 0],
    ]),
    account("claude", [
      ["5h", 0.22],
      ["7d", 0.59],
      ["7d_fable", 0.53],
    ]),
  ];

  test("shows the fullest week that binds the model by default", () => {
    const fable = modelQuota(json(claude), "claude-fable-5-2", now);
    expect(fable?.week?.name).toBe("7d");
    expect(fable?.week?.used).toBeCloseTo((0.26 + 0.04 + 0.59) / 3);
    expect(fable?.windows.map((w) => w.name)).toEqual(["5h", "7d", "7d_fable"]);
    // An Opus agent has no window of Fable's.
    const opus = modelQuota(json(claude), "claude-opus-5-5", now);
    expect(opus?.windows.map((w) => w.name)).toEqual(["5h", "7d"]);
    expect(modelQuota(json(claude), "xiaomi/mimo", now)).toBeNull();
  });

  test("shows the window that Robert picked, when the model has it", () => {
    const fable = modelQuota(json(claude), "claude-fable-5-2", now);
    if (!fable) throw new Error("no quota");
    expect(shownWindow(fable, "5h")?.name).toBe("5h");
    expect(shownWindow(fable, "7d opus")?.name).toBe("7d");
    expect(shownWindow(fable, null)?.name).toBe("7d");
  });

  test("warns about each window with less than 10% left, also one that it does not show", () => {
    const tight = [
      account("claude", [
        ["5h", 0.92],
        ["7d", 0.3],
      ]),
      account("claude", [
        ["5h", 0.97],
        ["7d", 0.2],
      ]),
    ];
    const agent = modelQuota(json(tight), "claude-fable-5-2", now);
    expect(agent?.week?.name).toBe("7d");
    expect(agent?.near.map((w) => w.name)).toEqual(["5h"]);
  });

  test("is out while every account rests, until the first comes back", () => {
    const resting = [
      account("claude", [["7d", 0.3]], now + HOUR),
      account("claude", [["7d", 0.2]], now + 2 * HOUR),
    ];
    const agent = modelQuota(json(resting), "claude-fable-5-2", now);
    expect(agent?.out).toBe(true);
    expect(agent?.backAt).toBe(now + HOUR);
    expect(agent?.usable).toBe(0);
    // A cooldown ends by itself, before the next fetch.
    const later = modelQuota(
      json(resting),
      "claude-fable-5-2",
      now + 90 * 60_000,
    );
    expect(later?.out).toBe(false);
    expect(later?.usable).toBe(1);
  });

  test("is out for a pool without windows, such as xai's, too", () => {
    const xai = modelQuota(
      json([account("xai", [], now + 9 * 60_000)]),
      "grok-5",
      now,
    );
    expect(xai?.windows).toEqual([]);
    expect(xai?.out).toBe(true);
  });
});
