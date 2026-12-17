import { describe, expect, test } from "bun:test";
import {
  extractErrorDetail,
  forecast,
  hourOfWeek,
  isAuthError,
  modelPool,
  modelQuota,
  proxyErrorMessage,
  type QuotaAccount,
  type QuotaJson,
  quotaPools,
  shownWindow,
  type WindowHistory,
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
  return {
    fetchedAt: now,
    accounts,
    pools: quotaPools(accounts, now),
    history: [],
  };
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
    // Anthropic's headers name Fable's own week 7d_oi.
    expect(windowBinds("7d_oi", "claude-fable-5-2", null)).toBe(true);
    expect(windowBinds("7d_oi", "claude-opus-5-5", null)).toBe(false);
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
    expect(windowLabel("7d_oi")).toBe("7 days, fable");
    expect(windowLabel("gemini 5h")).toBe("Gemini, 5 hours");
    expect(windowShort("7d_fable", "claude")).toBe("7d fable");
    expect(windowShort("7d_oi", "claude")).toBe("7d fable");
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

describe("the forecast", () => {
  const DAY = 24 * HOUR;
  /** A pool of accounts with a 7-day window each, used and resetting in so many hours. */
  function pool(
    windows: [used: number, hours: number][],
    history: Partial<WindowHistory> = {},
    name = "7d",
  ): QuotaJson {
    const accounts = windows.map(([used, hours]) => {
      const a = account("claude", [[name, used]]);
      (a.windows[0] as { resetAt: number }).resetAt = now + hours * HOUR;
      return a;
    });
    return {
      ...json(accounts),
      history: [
        {
          provider: "claude",
          name,
          recent: null,
          usual: null,
          past: [],
          estimatedUntil: null,
          weeks: [],
          ends: [],
          ...history,
        },
      ],
    };
  }
  const pace = (quota: QuotaJson, which: string, name = "7d") =>
    forecast(quota, "claude", name, now)?.paces.find((p) => p.pace === which);

  test("two full Pro 200 accounts and an empty Pro 500 leave 2.5 units until reset", () => {
    const q = pool(
      [
        [1, 96],
        [1, 96],
        [0, 96],
      ],
      { provider: "codex", recent: 0.05 },
    );
    for (const [i, a] of q.accounts.entries()) {
      a.provider = "codex";
      a.plan = i === 2 ? "promax" : "pro";
      a.capacity = 0.6;
      a.weight = 4;
    }
    const [codex] = quotaPools(q.accounts, now);
    expect(codex).toMatchObject({ accounts: 3, units: 4.5 });
    expect(codex?.windows[0]?.used).toBeCloseTo(2 / 4.5);
    const f = forecast(q, "codex", "7d", now);
    expect(f?.used).toBe(codex?.windows[0]?.used);
    expect(f?.paces[0]?.dry?.from).toBe(now + 50 * HOUR);
    expect(f?.paces[0]?.series[10]?.[1]).toBeCloseTo(2.5 / 4.5);
    expect(f?.paces[0]?.atReset).toEqual([1, 1, 1]);
  });

  test("runs dry at a fast pace, until the first reset brings room back", () => {
    // Room for one account, used at 0.1 an hour: dry after 10 hours.
    const quota = pool(
      [
        [0.5, 48],
        [0.5, 96],
      ],
      { recent: 0.1 },
    );
    const recent = pace(quota, "recent");
    expect(recent?.dry).toEqual({
      from: now + 10 * HOUR,
      until: now + 48 * HOUR,
    });
    expect(recent?.peak).toBe(1);
    // The window so far: 0.5 in 120 hours and 0.5 in 72 hours, which lasts.
    const window = pace(quota, "window");
    expect(window?.perHour).toBeCloseTo(0.5 / 120 + 0.5 / 72, 6);
    expect(window?.dry).toBeNull();
    // Without a week of history, the usual week has no pace.
    expect(pace(quota, "usual")).toMatchObject({ perHour: null, dry: null });
  });

  test("gives an account all its room back at its reset", () => {
    const quota = pool(
      [
        [0.9, 2],
        [0.9, 30],
      ],
      { recent: 0.03 },
    );
    const recent = pace(quota, "recent");
    expect(recent?.dry).toBeNull();
    // The highest mean comes just before the first reset.
    expect(recent?.peak).toBeCloseTo(0.93, 6);
    expect(recent?.peakAt).toBe(now + 2 * HOUR);
    // The chart drops at the reset.
    const at = (recent?.series ?? []).filter(([t]) => t === now + 2 * HOUR);
    expect(at.map(([, used]) => used)).toEqual([
      expect.closeTo(0.93, 6),
      expect.closeTo(0.465, 6),
    ]);
    expect(forecast(quota, "claude", "7d", now)?.end).toBe(now + 30 * HOUR);
    // Each account's use at its reset: the second takes the rest of the
    // pace after the first reset, and fills up.
    expect(recent?.atReset[0]).toBeCloseTo(0.93, 6);
    expect(recent?.atReset[1]).toBe(1);
  });

  test("walks a usual week by the hour of the week", () => {
    const usual = new Array<number>(168).fill(0);
    // Two hours of 0.4 an hour, from 23:00 UTC on.
    usual[hourOfWeek(now + 3 * HOUR)] = 0.4;
    usual[hourOfWeek(now + 4 * HOUR)] = 0.4;
    const quota = pool([[0, 10]], { usual }, "5h");
    const walked = pace(quota, "usual", "5h");
    expect(walked?.perHour).toBe(0);
    expect(walked?.dry).toBeNull();
    expect(walked?.peak).toBeCloseTo(0.8, 6);
    expect(hourOfWeek(now + 7 * DAY)).toBe(hourOfWeek(now));
  });

  test("counts an account without the window with all its room", () => {
    const named = account("claude", [["5h", 0.8]]);
    const none = account("claude", [["7d", 0.2]]);
    const quota = json([named, none]);
    expect(forecast(quota, "claude", "5h", now)?.used).toBeCloseTo(0.4, 6);
  });

  test("says whether the pool goes on with credits", () => {
    const codex = account("codex", [["7d", 1]]);
    expect(forecast(json([codex]), "codex", "7d", now)?.credits).toBe(false);
    codex.credits = { balance: 43_443, unlimited: false };
    expect(forecast(json([codex]), "codex", "7d", now)?.credits).toBe(true);
  });
});

describe("provider and proxy error classification", () => {
  test("extracts concise detail from JSON and plain-text error bodies", () => {
    expect(extractErrorDetail("")).toBeNull();
    expect(extractErrorDetail("   \n  ")).toBeNull();
    expect(
      extractErrorDetail(
        JSON.stringify({
          type: "error",
          error: {
            type: "rate_limit_error",
            message: "Rate limited. Retry later.",
          },
        }),
      ),
    ).toBe("Rate limited. Retry later.");
    expect(
      extractErrorDetail(JSON.stringify({ detail: "Invalid OAuth token" })),
    ).toBe("Invalid OAuth token");
    expect(
      extractErrorDetail("unauthorized\n  (refresh token invalid)  "),
    ).toBe("unauthorized (refresh token invalid)");
    const long = "x".repeat(200);
    const truncated = extractErrorDetail(long);
    expect(truncated?.length).toBe(160);
    expect(truncated?.endsWith("…")).toBe(true);
  });

  test("identifies non-cooldown proxy errors and auth errors", () => {
    const authBroken = {
      disabled: false,
      status: "error",
      message: "unauthorized (refresh token invalid)",
      coolingUntil: null,
    };
    expect(proxyErrorMessage(authBroken, now)).toBe(
      "unauthorized (refresh token invalid)",
    );
    expect(isAuthError(authBroken, now)).toBe(true);

    // Cooling accounts with status === "error" are in a quota cooldown, not a proxy error.
    const cooling = {
      disabled: false,
      status: "error",
      message: "unauthorized (refresh token invalid)",
      coolingUntil: now + HOUR,
    };
    expect(proxyErrorMessage(cooling, now)).toBeNull();
    expect(isAuthError(cooling, now)).toBe(false);

    // Disabled accounts are ignored.
    const disabled = { ...authBroken, disabled: true };
    expect(proxyErrorMessage(disabled, now)).toBeNull();
    expect(isAuthError(disabled, now)).toBe(false);

    // Non-auth proxy errors still surface via proxyErrorMessage, without triggering isAuthError.
    const transient = {
      disabled: false,
      status: "error",
      message: "upstream connection reset",
      coolingUntil: null,
    };
    expect(proxyErrorMessage(transient, now)).toBe("upstream connection reset");
    expect(isAuthError(transient, now)).toBe(false);
  });
});
