import { describe, expect, test } from "bun:test";
import type { QuotaAccount, QuotaJson, QuotaWindow } from "./quota.ts";
import {
  accountGroupWindows,
  accountPolicyWindows,
  evaluateAccountPolicy,
  evaluateQuotaPolicy,
  FABLE_MODELS,
  POLICY_RULES,
  type PoolPolicyRuntime,
  paceAvailable,
  routingDrift,
  simulateQuotaPolicy,
} from "./quota-policy.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-30T22:00:00Z");

function win(
  name: string,
  used: number,
  resetInMs: number | null,
  observedAt = NOW,
): QuotaWindow {
  return {
    name,
    used,
    resetAt: resetInMs === null ? null : NOW + resetInMs,
    status: "allowed",
    observedAt,
  };
}

function acct(
  id: string,
  windows: QuotaWindow[],
  overrides: Partial<QuotaAccount> = {},
): QuotaAccount {
  return {
    id,
    provider: "claude",
    label: `${id}@example.com`,
    plan: "max",
    disabled: false,
    coolingUntil: null,
    status: "active",
    message: "",
    observedAt: NOW,
    error: null,
    windows,
    credits: null,
    requests: { success: 10, failed: 0, recent: [] },
    priority: 0,
    weight: null,
    ...overrides,
  };
}

describe("accountPolicyWindows", () => {
  test("selects unqualified weekly and short windows and ignores model/group windows", () => {
    const a = acct("c1", [
      win("7d", 0.4, 3 * DAY),
      win("7d_opus", 0.99, 3 * DAY),
      win("5h", 0.25, 2 * HOUR),
      win("gemini 7d", 0.8, 2 * DAY),
    ]);
    const { weekly, short } = accountPolicyWindows(a, NOW);
    expect(weekly?.name).toBe("7d");
    expect(weekly?.used).toBe(0.4);
    expect(weekly?.elapsed).toBeCloseTo(4 / 7, 5);
    expect(weekly?.deficit).toBeCloseTo(4 / 7 - 0.4, 5);
    expect(short?.name).toBe("5h");
    expect(short?.used).toBe(0.25);
  });

  test("returns null weekly for Antigravity group-qualified windows", () => {
    const a = acct(
      "ag1",
      [win("gemini 7d", 0.3, 3 * DAY), win("gemini 5h", 0.1, 2 * HOUR)],
      { provider: "antigravity" },
    );
    expect(accountPolicyWindows(a, NOW)).toEqual({ weekly: null, short: null });
    expect(accountGroupWindows(a, NOW)).toEqual([
      {
        group: "gemini",
        weekly: expect.objectContaining({ name: "gemini 7d", used: 0.3 }),
        short: expect.objectContaining({ name: "gemini 5h", used: 0.1 }),
      },
    ]);
  });

  test("extracts Antigravity groups ordered with gemini first", () => {
    const a = acct(
      "ag1",
      [
        win("claude 5h", 0, null),
        win("claude 7d", 0, null),
        win("gemini 5h", 0.03, 2 * HOUR),
        win("gemini 7d", 0.25, 3 * DAY),
      ],
      { provider: "antigravity" },
    );
    const groups = accountGroupWindows(a, NOW);
    expect(groups.map((g) => [g.group, g.weekly.name, g.short?.name])).toEqual([
      ["gemini", "gemini 7d", "gemini 5h"],
      ["claude", "claude 7d", "claude 5h"],
    ]);
  });
});

describe("evaluateAccountPolicy", () => {
  test("promotes by Urgency Wedge (+1 >= 1.25x, +2 >= 1.75x) and avoids Day-1 false positives / Day-6 blind spots", () => {
    // Day 1 false positive: 6d left (elapsed 14.3%), 2% used -> 12.3 pts behind, but urgency 1.14x -> 0
    const day1 = evaluateAccountPolicy(
      acct("d1", [win("7d", 0.02, 6 * DAY)]),
      NOW,
    );
    expect(day1.recommendedPriority).toBe(0);
    expect(day1.tier).toBe("normal");

    // Mid-week behind pace: 2d left (rem 28.6%), 55% used -> urgency = 0.45 / 0.286 = 1.57x -> +1
    const behind = evaluateAccountPolicy(
      acct("a", [win("7d", 0.55, 2 * DAY)]),
      NOW,
    );
    expect(behind.recommendedPriority).toBe(1);
    expect(behind.tier).toBe("behind");

    // Day-6 blind spot caught: 16h left (rem 9.52%), 82% used -> only 8.5 pts behind, but urgency = 0.18 / 0.0952 = 1.89x -> +2
    const day6 = evaluateAccountPolicy(
      acct("b", [win("7d", 0.82, 16 * HOUR)]),
      NOW,
    );
    expect(day6.recommendedPriority).toBe(2);
    expect(day6.tier).toBe("expiring");
  });

  test("applies urgency hysteresis via currentPriority (1.08x for +1, 1.35x for +2)", () => {
    // 3d left (rem 42.9%), 50% used -> urgency = 0.50 / 0.429 = 1.167x (between 1.08x and 1.25x)
    const w1 = [win("7d", 0.5, 3 * DAY)];
    expect(
      evaluateAccountPolicy(acct("a", w1, { priority: 0 }), NOW)
        .recommendedPriority,
    ).toBe(0);
    expect(
      evaluateAccountPolicy(acct("a", w1, { priority: 1 }), NOW)
        .recommendedPriority,
    ).toBe(1);
    // Below 1.08x -> drops back to 0 even if currently +1 (56% used -> 0.44 / 0.429 = 1.03x)
    expect(
      evaluateAccountPolicy(
        acct("a", [win("7d", 0.56, 3 * DAY)], { priority: 1 }),
        NOW,
      ).recommendedPriority,
    ).toBe(0);

    // 2d left (rem 28.6%), 57% used -> urgency = 0.43 / 0.286 = 1.505x (between 1.35x and 1.75x)
    const w2 = [win("7d", 0.57, 2 * DAY)];
    expect(
      evaluateAccountPolicy(acct("b", w2, { priority: 1 }), NOW)
        .recommendedPriority,
    ).toBe(1);
    expect(
      evaluateAccountPolicy(acct("b", w2, { priority: 2 }), NOW)
        .recommendedPriority,
    ).toBe(2);
  });

  test("enforces 5h promotion gates (35% for +1, 50% for +2)", () => {
    // +1 account (urgency 1.57x) gated at 5h = 38% (>= 35%) -> 0
    const gated1 = evaluateAccountPolicy(
      acct("a", [win("7d", 0.55, 2 * DAY), win("5h", 0.38, 3 * HOUR)]),
      NOW,
    );
    expect(gated1.recommendedPriority).toBe(0);
    expect(gated1.tier).toBe("normal");
    expect(gated1.reason).toContain("held at normal");

    // +2 account (urgency 2.5x) still promotes at 5h = 42% (< 50%), held at 55% (>= 50%)
    const ok2 = evaluateAccountPolicy(
      acct("b", [win("7d", 0.2, 2 * DAY), win("5h", 0.42, 3 * HOUR)]),
      NOW,
    );
    expect(ok2.recommendedPriority).toBe(2);

    const gated2 = evaluateAccountPolicy(
      acct("c", [win("7d", 0.2, 2 * DAY), win("5h", 0.55, 3 * HOUR)]),
      NOW,
    );
    expect(gated2.recommendedPriority).toBe(0);
    expect(gated2.reason).toContain("held at normal");
  });

  test("demotes to -1 when weekly >= 95% before 95% elapsed, and relaxes in final 5%", () => {
    // 93% used at 57% elapsed now stays 0 (below 95%)
    const below95 = evaluateAccountPolicy(
      acct("a", [win("7d", 0.93, 3 * DAY)]),
      NOW,
    );
    expect(below95.recommendedPriority).toBe(0);

    // 96% used at 57% elapsed -> -1
    const earlyNear = evaluateAccountPolicy(
      acct("b", [win("7d", 0.96, 3 * DAY)]),
      NOW,
    );
    expect(earlyNear.recommendedPriority).toBe(-1);
    expect(earlyNear.tier).toBe("near");

    // 6h left -> elapsed = 96.4% >= 95%, used = 96% -> relaxes back to 0
    const lateNear = evaluateAccountPolicy(
      acct("c", [win("7d", 0.96, 6 * HOUR)]),
      NOW,
    );
    expect(lateNear.recommendedPriority).toBe(0);
    expect(lateNear.tier).toBe("normal");
  });

  test("demotes to -1 when 5h >= 65% with > 30m left, or via relative 5h pressure valve", () => {
    const hot = evaluateAccountPolicy(
      acct("a", [win("7d", 0.3, 4 * DAY), win("5h", 0.68, 2 * HOUR)]),
      NOW,
    );
    expect(hot.recommendedPriority).toBe(-1);
    expect(hot.tier).toBe("near");

    const soonReset = evaluateAccountPolicy(
      acct("b", [win("7d", 0.5, 4 * DAY), win("5h", 0.9, 20 * MINUTE)]),
      NOW,
    );
    expect(soonReset.recommendedPriority).toBe(0);
    expect(soonReset.tier).toBe("normal");

    // Relative 5h pressure valve: 45% vs coolest live peer at 0% (gap 45 pts >= 25 pts) -> -1
    const valveHit = evaluateAccountPolicy(
      acct("c", [win("7d", 0.4, 4 * DAY), win("5h", 0.45, 2 * HOUR)]),
      NOW,
      { minLive5h: 0, declusterActive: false, fableRoom: 0 },
    );
    expect(valveHit.recommendedPriority).toBe(-1);
    expect(valveHit.tier).toBe("near");
    expect(valveHit.reason).toContain("hotter than coolest peer");

    // No trigger when peer is close (45% vs 30% -> 15 pts < 25 pts)
    const valveMiss = evaluateAccountPolicy(
      acct("d", [win("7d", 0.4, 4 * DAY), win("5h", 0.45, 2 * HOUR)]),
      NOW,
      { minLive5h: 0.3, declusterActive: false, fableRoom: 0 },
    );
    expect(valveMiss.recommendedPriority).toBe(0);
  });

  test("demotes over-limit and cooling accounts to -2 and warns on Codex credits", () => {
    const cooling = evaluateAccountPolicy(
      acct("a", [win("7d", 0.4, 3 * DAY)], { coolingUntil: NOW + 2 * HOUR }),
      NOW,
    );
    expect(cooling.recommendedPriority).toBe(-2);
    expect(cooling.tier).toBe("over");

    const codexCredits = evaluateAccountPolicy(
      acct("c", [win("7d", 1, 16 * HOUR)], {
        provider: "codex",
        credits: { balance: 75000, unlimited: false },
      }),
      NOW,
    );
    expect(codexCredits.recommendedPriority).toBe(-2);
    expect(codexCredits.tier).toBe("over");
    expect(codexCredits.reason).toContain("credits");
    expect(codexCredits.warnings.length).toBe(1);
  });

  test("holds current priority when live fetch errored and headers are stale", () => {
    const stale = evaluateAccountPolicy(
      acct("a", [win("7d", 0.2, 12 * HOUR, NOW - 20 * MINUTE)], {
        priority: 1,
        error: "500",
        observedAt: NOW - 20 * MINUTE,
      }),
      NOW,
    );
    expect(stale.tier).toBe("hold");
    expect(stale.recommendedPriority).toBe(1);
    expect(stale.reason).toContain("with stale numbers");

    // Never-observed account with an error says "with no quota numbers"
    const noNumbers = evaluateAccountPolicy(
      acct("c", [], {
        priority: 0,
        error: "api.anthropic.com answered 429: Rate limited",
        observedAt: null,
      }),
      NOW,
    );
    expect(noNumbers.tier).toBe("hold");
    expect(noNumbers.reason).toContain("with no quota numbers");

    // Proxy auth error surfaces directly and warns to re-authenticate or disable
    const authErr = evaluateAccountPolicy(
      acct("d", [], {
        priority: 0,
        status: "error",
        message: "unauthorized (refresh token invalid)",
        error: "unauthorized (refresh token invalid)",
        observedAt: null,
      }),
      NOW,
    );
    expect(authErr.tier).toBe("hold");
    expect(authErr.recommendedPriority).toBe(0);
    expect(authErr.reason).toBe(
      "Proxy auth error (unauthorized (refresh token invalid)); holding priority 0",
    );
    expect(authErr.warnings.some((w) => w.includes("re-authenticate"))).toBe(
      true,
    );

    // Fresh headers despite transient error still evaluate normally
    const freshError = evaluateAccountPolicy(
      acct("b", [win("7d", 0.2, 12 * HOUR, NOW - 5 * MINUTE)], {
        priority: 0,
        error: "500",
        observedAt: NOW - 5 * MINUTE,
      }),
      NOW,
    );
    expect(freshError.tier).toBe("expiring");
    expect(freshError.recommendedPriority).toBe(2);
  });

  test("warns on proxy weight 0 without altering priority logic", () => {
    const d = evaluateAccountPolicy(
      acct("a", [win("7d", 0.5, 4 * DAY)], { weight: 0 }),
      NOW,
    );
    expect(d.warnings.some((w) => w.includes("weight is 0"))).toBe(true);
  });
});

describe("an account's capacity", () => {
  // 2 days left of the week, so 71% of it gone.
  const at = (used: number[], capacity?: number) =>
    evaluateAccountPolicy(
      acct(
        "a",
        [
          win("7d", used[0] ?? 0, 2 * DAY),
          win("5h", used[1] ?? 0, 3 * HOUR),
          win("7d_oi", used[2] ?? 0, 2 * DAY),
        ],
        capacity === undefined ? {} : { capacity },
      ),
      NOW,
    );

  test("the policy reads each window against it", () => {
    const full = at([0.3, 0.1]);
    const half = at([0.3, 0.1], 0.5);
    expect(full.weekly?.used).toBe(0.3);
    expect(half.weekly?.used).toBe(0.6);
    expect(half.short?.used).toBe(0.2);
    // 70% left of the full quota needs 2.45x pace, 40% of the capacity 1.4x.
    expect([full.recommendedPriority, half.recommendedPriority]).toEqual([
      2, 1,
    ]);
    expect(half.reason).toEndWith(", at a capacity of 50%");
  });

  test("used up at the capacity is over the limit, also in the 5 h window", () => {
    expect(at([0.5, 0.1], 0.5)).toMatchObject({
      recommendedPriority: -2,
      reason: "Weekly limit reached (100%), at a capacity of 50%",
    });
    expect(at([0.3, 0.5], 0.5)).toMatchObject({
      recommendedPriority: -2,
      reason: "5h limit reached (100%), at a capacity of 50%",
    });
    expect(at([0.3, 0.4], 0.5).recommendedPriority).toBe(-1);
    expect(at([0.3, 0.4]).recommendedPriority).toBe(2);
  });

  test("a window reads a whole percent of it exactly, as 30% of 75% does 40%", () => {
    expect(at([0.3, 0.3], 0.75).short?.used).toBe(0.4);
  });

  test("a Codex account at its capacity spends no credits until its week is used up", () => {
    const codex = (used: number) =>
      evaluateAccountPolicy(
        acct("c", [win("7d", used, 2 * DAY)], {
          provider: "codex",
          capacity: 0.6,
          credits: { balance: 100, unlimited: false },
        }),
        NOW,
      );
    expect(codex(0.6)).toMatchObject({
      recommendedPriority: -2,
      reason: "Weekly limit reached (100%), at a capacity of 60%",
      warnings: [],
    });
    expect(codex(1).reason).toBe(
      "Weekly limit reached (100% — spends credits), at a capacity of 60%",
    );
  });

  test("a cooldown's reason names no capacity", () => {
    const d = evaluateAccountPolicy(
      acct("a", [win("7d", 0.3, 2 * DAY)], {
        capacity: 0.5,
        coolingUntil: NOW + HOUR,
      }),
      NOW,
    );
    expect(d.reason).toStartWith("In cooldown until");
    expect(d.reason).not.toContain("capacity");
  });

  test("Fable's own week counts against it too", () => {
    expect(at([0.3, 0.1, 0.5], 0.5).warnings).toEqual([]);
    expect(at([0.3, 0.1, 0.5], 0.5).reason).toContain("Fable's 7d_oi at 100%");
  });
});

describe("evaluateQuotaPolicy", () => {
  test("previews would-set when disabled, set when enabled, and reset when resetPending", () => {
    const accounts = [
      acct("codex-a", [win("7d", 1, 16 * HOUR)], {
        provider: "codex",
        credits: { balance: 75000, unlimited: false },
        priority: 0,
      }),
      acct("codex-b", [win("7d", 0.1, 38 * HOUR)], {
        provider: "codex",
        priority: 0,
      }),
      acct("ag-1", [win("gemini 7d", 0.3, 3 * DAY)], {
        provider: "antigravity",
      }),
    ];

    // Disabled (preview): codex-b needs 3.98x pace -> +2; codex-a at 100% -> -2
    const preview = evaluateQuotaPolicy(accounts, {}, NOW);
    const codex = preview.pools.find((p) => p.provider === "codex");
    expect(codex?.eligible).toBe(true);
    expect(codex?.enabled).toBe(false);
    expect(codex?.pendingChanges).toBe(2);
    expect(
      codex?.accounts.map((a) => [a.id, a.recommendedPriority, a.action]),
    ).toEqual([
      ["codex-b", 2, "would-set"],
      ["codex-a", -2, "would-set"],
    ]);
    expect(preview.nextWakeAt).toBeNull(); // no enabled pools

    const ag = preview.pools.find((p) => p.provider === "antigravity");
    expect(ag?.eligible).toBe(false);
    expect(ag?.ineligibleReason).toBe("Only 1 enabled account");
    expect(ag?.accounts).toHaveLength(1);
    expect(ag?.accounts[0]).toMatchObject({
      id: "ag-1#gemini",
      accountId: "ag-1",
      group: "gemini",
      label: "ag-1@example.com · gemini",
      action: "skip",
      targetPriority: null,
      recommendedPriority: 1,
      tier: "behind",
    });
    expect(ag?.accounts[0]?.weekly?.name).toBe("gemini 7d");

    // Enabled
    const live = evaluateQuotaPolicy(
      accounts,
      {
        codex: {
          enabled: true,
          resetPending: false,
          lastAppliedAt: null,
          lastError: null,
        },
      },
      NOW,
    );
    const codexLive = live.pools.find((p) => p.provider === "codex");
    expect(
      codexLive?.accounts.map((a) => [a.id, a.targetPriority, a.action]),
    ).toEqual([
      ["codex-b", 2, "set"],
      ["codex-a", -2, "set"],
    ]);
    // Two minutes before codex-a's weekly reset, to sample the week's end.
    expect(live.nextWakeAt).toBe(NOW + 16 * HOUR - POLICY_RULES.preResetWakeMs);

    // Turning off with non-zero priorities sets action: "reset"
    const [codexA, codexB] = accounts;
    const accountsPatched = [
      ...(codexA ? [{ ...codexA, priority: -2 }] : []),
      ...(codexB ? [{ ...codexB, priority: 2 }] : []),
    ];
    const resetting = evaluateQuotaPolicy(
      accountsPatched,
      {
        codex: {
          enabled: false,
          resetPending: true,
          lastAppliedAt: null,
          lastError: null,
        },
      },
      NOW,
    );
    expect(
      resetting.pools[0]?.accounts.map((a) => [
        a.id,
        a.targetPriority,
        a.action,
      ]),
    ).toEqual([
      ["codex-b", 0, "reset"],
      ["codex-a", 0, "reset"],
    ]);
  });

  test("applies pool-wide 5h pressure valve (omitted 5h counts as 0) and 18h idle de-clustering", () => {
    // Peer omits 5h (counts as 0%), hot account has 5h = 45% -> valve demotes hot to -1
    const valvePool = evaluateQuotaPolicy(
      [
        acct("cool-peer", [win("7d", 0.4, 4 * DAY)]),
        acct("hot-peer", [win("7d", 0.4, 4 * DAY), win("5h", 0.45, 2 * HOUR)]),
      ],
      {},
      NOW,
    ).pools[0];
    expect(valvePool?.minLive5h).toBe(0);
    expect(
      valvePool?.accounts.find((a) => a.id === "hot-peer")?.recommendedPriority,
    ).toBe(-1);

    // Idle account with active peer resetting in 10h (< 18h circular gap) -> held at -1
    const clustered = evaluateQuotaPolicy(
      [
        acct("active-peer", [win("7d", 0.5, 10 * HOUR)]),
        acct("idle-acct", [win("7d", 0, null)]),
      ],
      {},
      NOW,
    ).pools[0];
    expect(clustered?.declusterActive).toBe(true);
    expect(
      clustered?.accounts.find((a) => a.id === "idle-acct")
        ?.recommendedPriority,
    ).toBe(-1);

    // Separated by 3d (>= 18h) -> idle account stays 0
    const separated = evaluateQuotaPolicy(
      [
        acct("active-peer", [win("7d", 0.5, 3 * DAY)]),
        acct("idle-acct", [win("7d", 0, null)]),
      ],
      {},
      NOW,
    ).pools[0];
    expect(separated?.declusterActive).toBe(false);
    expect(
      separated?.accounts.find((a) => a.id === "idle-acct")
        ?.recommendedPriority,
    ).toBe(0);

    // Clustered (< 18h) but active peer has no room (>= 95% weekly) -> idle account stays 0
    const noRoom = evaluateQuotaPolicy(
      [
        acct("full-peer", [win("7d", 0.96, 10 * HOUR)]),
        acct("idle-acct", [win("7d", 0, null)]),
      ],
      {},
      NOW,
    ).pools[0];
    expect(noRoom?.declusterActive).toBe(false);
    expect(
      noRoom?.accounts.find((a) => a.id === "idle-acct")?.recommendedPriority,
    ).toBe(0);
  });
});

describe("the 5h pressure valve's reference", () => {
  const pool = (accounts: QuotaAccount[]) => {
    const view = evaluateQuotaPolicy(accounts, {}, NOW).pools[0];
    const priority = (id: string) =>
      view?.accounts.find((a) => a.id === id)?.recommendedPriority;
    return { view, priority };
  };
  // On pace (urgency 1.18x), 5h at 45% with 2h left.
  const busy = () =>
    acct("a", [win("7d", 0.93, 10 * HOUR), win("5h", 0.45, 2 * HOUR)]);

  test("ignores an idle peer that de-clustering holds at -1", () => {
    const { view, priority } = pool([busy(), acct("b", [win("7d", 0, null)])]);
    expect(view?.declusterActive).toBe(true);
    expect(view?.minLive5h).toBe(0.45);
    expect(priority("a")).toBe(0);
    expect(priority("b")).toBe(-1);
  });

  test("ignores a peer at -1 near its weekly limit", () => {
    const { view, priority } = pool([
      acct("a", [win("7d", 0.5, 3 * DAY), win("5h", 0.45, 2 * HOUR)]),
      acct("b", [win("7d", 0.96, 3 * DAY)]),
    ]);
    expect(view?.minLive5h).toBe(0.45);
    expect(priority("a")).toBe(0);
    expect(priority("b")).toBe(-1);
  });

  test("ignores a peer of weight 0, which the proxy never routes to", () => {
    const { view, priority } = pool([
      acct("a", [win("7d", 0.5, 3 * DAY), win("5h", 0.45, 2 * HOUR)]),
      acct("b", [win("7d", 0.5, 3 * DAY)], { weight: 0 }),
    ]);
    expect(view?.minLive5h).toBe(0.45);
    expect(priority("a")).toBe(0);
  });

  test("still trips on a normal peer at 0", () => {
    const { view, priority } = pool([
      acct("a", [win("7d", 0.5, 3 * DAY), win("5h", 0.45, 2 * HOUR)]),
      acct("b", [win("7d", 0.5, 3 * DAY), win("5h", 0.1, 2 * HOUR)]),
    ]);
    expect(view?.minLive5h).toBe(0.1);
    expect(priority("a")).toBe(-1);
    expect(priority("b")).toBe(0);
  });
});

describe("Fable's own week", () => {
  // Behind pace (urgency 1.57x): +1 without Fable's week.
  const behind = (
    fable: QuotaWindow[],
    overrides: Partial<QuotaAccount> = {},
  ) => acct("a", [win("7d", 0.55, 2 * DAY), ...fable], overrides);
  const peer = (fableUsed: number, overrides: Partial<QuotaAccount> = {}) =>
    acct("b", [win("7d", 0.3, 3 * DAY), win("7d_oi", fableUsed, 3 * DAY)], {
      ...overrides,
    });
  const runtime = (
    over: Partial<PoolPolicyRuntime> = {},
  ): Record<string, PoolPolicyRuntime> => ({
    claude: {
      enabled: true,
      resetPending: false,
      lastAppliedAt: null,
      lastError: null,
      ...over,
    },
  });
  const decision = (
    accounts: QuotaAccount[],
    rt: Record<string, PoolPolicyRuntime> = runtime(),
  ) => {
    const pool = evaluateQuotaPolicy(accounts, rt, NOW).pools[0];
    return pool?.accounts.find((d) => d.id === "a");
  };
  const owned = { managedExclusions: { a: [FABLE_MODELS] } };

  test("near its cap withholds promotions but excludes nothing", () => {
    const d = decision([behind([win("7d_oi", 0.96, 2 * DAY)]), peer(0.2)]);
    expect(d?.recommendedPriority).toBe(0);
    expect(d?.reason).toContain("Fable's 7d_oi at 96%");
    expect(d?.recommendedExcludedModels).toBeNull();
    expect(d?.targetExcludedModels).toBeNull();
    // Without it, the account goes to +1.
    expect(decision([behind([]), peer(0.2)])?.recommendedPriority).toBe(1);
  });

  test("only windows that bind Fable count, so an Opus week does not", () => {
    const d = decision([behind([win("7d_opus", 1, 2 * DAY)]), peer(0.2)]);
    expect(d?.recommendedPriority).toBe(1);
    expect(d?.recommendedExcludedModels).toBeNull();
  });

  test("used up while peers have Fable room, ama excludes Fable once and lets the shared week promote", () => {
    const accounts = [behind([win("7d_oi", 1, 2 * DAY)]), peer(0.2)];
    const d = decision(accounts);
    expect(d?.recommendedExcludedModels).toEqual([FABLE_MODELS]);
    expect(d?.targetExcludedModels).toEqual([FABLE_MODELS]);
    expect(d?.recommendedPriority).toBe(1);
    expect(d?.warnings.join()).toContain(`ama excludes ${FABLE_MODELS}`);
    // Once ama owns it, the view says so, and it is no change to make.
    const mine = evaluateQuotaPolicy(
      [
        behind([win("7d_oi", 1, 2 * DAY)], { priority: 1 }),
        peer(0.2, { priority: 1 }),
      ],
      runtime(owned),
      NOW,
    ).pools[0];
    expect(mine?.accounts[0]?.managedExcludedModels).toEqual([FABLE_MODELS]);
    expect(mine?.accounts[0]?.targetExcludedModels).toEqual([FABLE_MODELS]);
    expect(mine?.pendingChanges).toBe(0);
    // Off, the pool only previews it and writes nothing.
    expect(decision(accounts, {})?.targetExcludedModels).toBeNull();
  });

  test("a Fable cooldown for quota counts as used up, but not one after an error or while the account cools down", () => {
    const cooldown = (reason: string) => ({
      modelCooldowns: [
        { model: "claude-fable-5-2", retryAt: NOW + HOUR, reason },
      ],
    });
    expect(
      decision([behind([], cooldown("quota")), peer(0.2)])
        ?.recommendedExcludedModels,
    ).toEqual([FABLE_MODELS]);
    expect(
      decision([behind([], cooldown("transient_error")), peer(0.2)])
        ?.recommendedExcludedModels,
    ).toBeNull();
    const cooling = decision([
      behind([], { ...cooldown("quota"), coolingUntil: NOW + HOUR }),
      peer(0.2),
    ]);
    expect(cooling?.recommendedPriority).toBe(-2);
    expect(cooling?.recommendedExcludedModels).toBeNull();
  });

  test("keeps Fable and caps at 0 when no peer serves Fable", () => {
    for (const other of [
      peer(1),
      peer(0.2, { excludedModels: [FABLE_MODELS] }),
      peer(0.2, { coolingUntil: NOW + HOUR }),
      peer(0.2, { weight: 0 }),
    ]) {
      const d = decision([behind([win("7d_oi", 1, 2 * DAY)]), other]);
      expect(d?.recommendedExcludedModels).toBeNull();
      expect(d?.recommendedPriority).toBe(0);
    }
  });

  test("keeps Fable when the shared week is near its limit", () => {
    const d = decision([
      acct("a", [win("7d", 0.96, 3 * DAY), win("7d_oi", 1, 3 * DAY)]),
      peer(0.2),
    ]);
    expect(d?.recommendedExcludedModels).toBeNull();
    expect(d?.recommendedPriority).toBe(-1);
  });

  test("leaves exclusions that the proxy reports alone and warns", () => {
    const d = decision([
      behind([win("7d_oi", 1, 2 * DAY)], { excludedModels: ["gpt-*"] }),
      peer(0.2),
    ]);
    expect(d?.recommendedExcludedModels).toBeNull();
    expect(d?.targetExcludedModels).toBeNull();
    expect(d?.recommendedPriority).toBe(0);
    expect(d?.warnings.join()).toContain("already excludes gpt-*");
  });

  test("clears ama's own exclusion once Fable has room again, the account is disabled, or the pool turns off", () => {
    const fresh = behind([win("7d_oi", 0.1, 2 * DAY)]);
    expect(
      decision([fresh, peer(0.2)], runtime(owned))?.targetExcludedModels,
    ).toEqual([]);
    expect(
      decision(
        [behind([win("7d_oi", 1, 2 * DAY)], { disabled: true }), peer(0.2)],
        runtime(owned),
      )?.targetExcludedModels,
    ).toEqual([]);
    const off = evaluateQuotaPolicy(
      [behind([win("7d_oi", 1, 2 * DAY)]), peer(0.2)],
      runtime({ ...owned, enabled: false, resetPending: true }),
      NOW,
    ).pools[0];
    expect(
      off?.accounts.find((d) => d.id === "a")?.targetExcludedModels,
    ).toEqual([]);
    expect(off?.pendingChanges).toBe(1);
    // Without ama's record, it writes nothing.
    expect(decision([fresh, peer(0.2)])?.targetExcludedModels).toBeNull();
  });

  test("wakes up when Fable's week resets", () => {
    const view = evaluateQuotaPolicy(
      [
        acct("a", [win("7d", 0.5, 3 * DAY), win("7d_oi", 1, 2 * HOUR)]),
        peer(0.2),
      ],
      runtime(),
      NOW,
    );
    expect(view.nextWakeAt).toBe(NOW + 2 * HOUR - POLICY_RULES.preResetWakeMs);
  });
});

describe("the wake-ups and the stale flag", () => {
  const on = (
    over: Partial<PoolPolicyRuntime> = {},
  ): Record<string, PoolPolicyRuntime> => ({
    claude: {
      enabled: true,
      resetPending: false,
      lastAppliedAt: null,
      lastError: null,
      ...over,
    },
  });
  const reset = NOW + 16 * HOUR;
  const accounts = (now: number) => [
    acct("a", [win("7d", 0.5, reset - NOW)], { observedAt: now }),
    acct("b", [win("7d", 0.3, 3 * DAY)], { observedAt: now }),
  ];

  test("wakes up two minutes before a weekly reset, and a minute after it once that passed", () => {
    expect(evaluateQuotaPolicy(accounts(NOW), on(), NOW).nextWakeAt).toBe(
      reset - POLICY_RULES.preResetWakeMs,
    );
    // The fetch of the pre-reset wake-up runs at or after it.
    for (const now of [reset - POLICY_RULES.preResetWakeMs, reset - MINUTE])
      expect(evaluateQuotaPolicy(accounts(now), on(), now).nextWakeAt).toBe(
        reset + POLICY_RULES.wakeAfterResetMs,
      );
  });

  test("takes no pre-reset wake-up for a short window", () => {
    const view = evaluateQuotaPolicy(
      [
        acct("a", [win("5h", 0.2, HOUR), win("7d", 0.5, 3 * DAY)]),
        acct("b", [win("7d", 0.3, 3 * DAY)]),
      ],
      on(),
      NOW,
    );
    expect(view.nextWakeAt).toBe(NOW + HOUR + POLICY_RULES.wakeAfterResetMs);
  });

  test("names a pool stale only while it is on and eligible, and passes enabledSince and events on", () => {
    const events = {
      patches: 2,
      credentialCooldowns: 1,
      modelCooldowns: 0,
      creditsSpent: null,
    };
    const view = evaluateQuotaPolicy(
      accounts(NOW),
      on({ staleAt: NOW - 1, enabledSince: NOW - DAY, events }),
      NOW,
    );
    expect(view.pools[0]).toMatchObject({
      staleAt: NOW - 1,
      stale: true,
      enabledSince: NOW - DAY,
      events,
    });
    const off = evaluateQuotaPolicy(
      accounts(NOW),
      on({ enabled: false, staleAt: NOW - 1 }),
      NOW,
    );
    expect(off.pools[0]?.stale).toBe(false);
    expect(off.pools[0]?.staleAt).toBeNull();
    expect(off.pools[0]?.enabledSince).toBeNull();
    const alone = evaluateQuotaPolicy(
      accounts(NOW).slice(0, 1),
      on({ staleAt: NOW - 1 }),
      NOW,
    );
    expect(alone.pools[0]?.eligible).toBe(false);
    expect(alone.pools[0]?.stale).toBe(false);
  });
});

describe("routingDrift", () => {
  const routing = {
    strategy: "weighted-round-robin",
    sessionAffinity: true,
    sessionAffinityTtlMs: DAY,
  };

  test("finds none in the routing that the policy assumes", () => {
    expect(routingDrift(routing)).toEqual([]);
    expect(
      routingDrift({ ...routing, sessionAffinityTtlMs: 4 * HOUR }),
    ).toEqual([]);
  });

  test("names another strategy, affinity off or short, and a config that ama could not read", () => {
    expect(
      routingDrift({
        ...routing,
        strategy: "fill-first",
        sessionAffinityTtlMs: HOUR,
      }),
    ).toEqual([
      "the strategy is fill-first, not weighted-round-robin, so tied accounts do not share by weight",
      "session affinity lasts 1h, under 4h, so a chat can leave its cache",
    ]);
    expect(
      routingDrift({
        ...routing,
        sessionAffinity: false,
        sessionAffinityTtlMs: null,
      }),
    ).toEqual(["session affinity is off, so a chat can leave its cache"]);
    for (const r of [
      null,
      undefined,
      {
        strategy: null,
        sessionAffinity: null,
        sessionAffinityTtlMs: null,
        error: "refused",
      },
    ])
      expect(routingDrift(r)).toEqual([
        "ama could not read the proxy's routing config",
      ]);
  });
});

describe("simulateQuotaPolicy", () => {
  function quotaJson(
    accounts: QuotaAccount[],
    recent: number | null = 0.05,
  ): QuotaJson {
    return {
      fetchedAt: NOW,
      accounts,
      pools: [],
      history:
        recent === null
          ? []
          : [
              {
                provider: "claude",
                name: "7d",
                recent,
                usual: null,
                past: [],
                estimatedUntil: null,
                weeks: [],
                ends: [],
              },
            ],
    };
  }

  test("uses plan units for both historical and current-window spend in the routing preview", () => {
    const a = acct("c", [win("7d", 0.4, 4 * DAY)], {
      provider: "codex",
      plan: "promax",
    });
    const q = quotaJson([a], 0.1);
    for (const h of q.history) h.provider = "codex";
    const preview = (pace: "recent" | "window") =>
      simulateQuotaPolicy(q, {}, NOW, 6 * HOUR, pace).accounts[0]?.windows[0]
        ?.used;
    expect(preview("recent")).toBeCloseTo(0.4 + 0.6 / 2.5);
    expect(preview("window")).toBeCloseTo(0.4 + (0.4 * 6) / 72);
  });

  test("routes simulated spend to +1/+2 account first before touching 0 accounts", () => {
    const a = acct("a", [win("7d", 0.2, 2 * DAY)]);
    const b = acct("b", [win("7d", 0.4, 4 * DAY)]);
    const q = quotaJson([a, b], 0.05);

    const sim = simulateQuotaPolicy(q, {}, NOW, 10 * HOUR, "recent");
    const simA = sim.accounts.find((x) => x.id === "a");
    const simB = sim.accounts.find((x) => x.id === "b");
    const usedA = simA?.windows.find((w) => w.name === "7d")?.used ?? 0;
    const usedB = simB?.windows.find((w) => w.name === "7d")?.used ?? 0;

    expect(usedA).toBeCloseTo(0.7, 2);
    expect(usedB).toBeCloseTo(0.4, 2);
    expect(a.windows[0]?.used).toBe(0.2);
    expect(sim.trails.a?.[0]?.length).toBeGreaterThan(2);
  });

  test("steers spend away from an account once it hits the -1 (95%) protection cut", () => {
    const a = acct("a", [win("7d", 0.93, 4 * DAY)]);
    const b = acct("b", [win("7d", 0.4, 4 * DAY)]);
    const q = quotaJson([a, b], 0.06);

    const sim = simulateQuotaPolicy(q, {}, NOW, 6 * HOUR, "recent");
    const usedA = sim.accounts.find((x) => x.id === "a")?.windows[0]?.used ?? 0;
    const usedB = sim.accounts.find((x) => x.id === "b")?.windows[0]?.used ?? 0;

    // a shares the first hour (+0.03 -> 0.96 >= 0.95), then drops to -1 so b takes the remaining 5 hours.
    expect(usedA).toBeCloseTo(0.96, 2);
    expect(usedB).toBeCloseTo(0.73, 2);
  });

  test("splits polyline trails across weekly reset and reports paceAvailable", () => {
    const a = acct("a", [win("7d", 0.8, 4 * HOUR)]);
    const b = acct("b", [win("7d", 0.4, 4 * DAY)]);
    const q = quotaJson([a, b], 0.02);

    expect(paceAvailable(q, "idle", NOW)).toBe(true);
    expect(paceAvailable(q, "window", NOW)).toBe(true);
    expect(paceAvailable(q, "recent", NOW)).toBe(true);
    expect(paceAvailable(q, "usual", NOW)).toBe(false);

    const sim = simulateQuotaPolicy(q, {}, NOW, 8 * HOUR, "recent");
    expect(sim.trails.a?.length).toBe(2);
  });

  test("simulates single-account and group-scoped (Antigravity) pools for pace estimation", () => {
    const solo = acct("codex-solo", [win("7d", 0.2, 3 * DAY)], {
      provider: "codex",
    });
    const ag = acct(
      "ag-1",
      [
        win("gemini 7d", 0.25, 4 * HOUR),
        win("gemini 5h", 0.05, 2 * HOUR),
        win("claude 7d", 0, null),
        win("claude 5h", 0, null),
      ],
      { provider: "antigravity" },
    );
    const q: QuotaJson = {
      fetchedAt: NOW,
      accounts: [solo, ag],
      pools: [],
      history: [
        {
          provider: "antigravity",
          name: "gemini 7d",
          recent: 0.05,
          usual: null,
          past: [],
          estimatedUntil: null,
          weeks: [],
          ends: [],
        },
        {
          provider: "antigravity",
          name: "claude 7d",
          recent: 0,
          usual: null,
          past: [],
          estimatedUntil: null,
          weeks: [],
          ends: [],
        },
      ],
    };

    expect(paceAvailable(q, "recent", NOW)).toBe(true);
    expect(paceAvailable(q, "usual", NOW)).toBe(false);

    // Recent pace: Antigravity gemini advances and resets across 8h; claude stays idle; solo codex lacks recent history.
    const sim = simulateQuotaPolicy(q, {}, NOW, 8 * HOUR, "recent");
    expect(sim.missingPacePools).toEqual(["codex"]);
    expect(sim.trails["ag-1#gemini"]?.length).toBe(2);
    expect(sim.trails["ag-1#claude"]?.length).toBe(1);
    const agPool = sim.view.pools.find((p) => p.provider === "antigravity");
    expect(agPool?.eligible).toBe(false);
    const geminiAfter = agPool?.accounts.find((d) => d.id === "ag-1#gemini");
    // 4h after reset at 0.05/h -> ~0.20 used in the new window
    expect(geminiAfter?.weekly?.used).toBeCloseTo(0.2, 2);
    const claudeAfter = agPool?.accounts.find((d) => d.id === "ag-1#claude");
    expect(claudeAfter?.weekly?.used).toBe(0);
    expect(claudeAfter?.weekly?.resetAt).toBeNull();

    // Window pace also simulates single-account Codex without mutating input.
    const winSim = simulateQuotaPolicy(q, {}, NOW, 10 * HOUR, "window");
    expect(winSim.missingPacePools).toEqual([]);
    const codexAfter = winSim.view.pools
      .find((p) => p.provider === "codex")
      ?.accounts.find((d) => d.id === "codex-solo");
    expect(codexAfter?.weekly?.used).toBeGreaterThan(0.2);
    expect(solo.windows[0]?.used).toBe(0.2);
    expect(winSim.trails["codex-solo"]?.[0]?.length).toBeGreaterThan(2);

    // Idle look-ahead also builds trails for Antigravity groups without cross-group leakage.
    const idleSim = simulateQuotaPolicy(q, {}, NOW, 2 * HOUR, "idle");
    expect(idleSim.trails["ag-1#gemini"]?.[0]?.length).toBe(2);
  });

  test("group-scoped pool reaching 100% does not put sibling group into cooldown", () => {
    const ag = acct(
      "ag-1",
      [win("gemini 7d", 0.95, 2 * DAY), win("claude 7d", 0.1, 3 * DAY)],
      { provider: "antigravity" },
    );
    const q: QuotaJson = {
      fetchedAt: NOW,
      accounts: [ag],
      pools: [],
      history: [
        {
          provider: "antigravity",
          name: "gemini 7d",
          recent: 0.05,
          usual: null,
          past: [],
          estimatedUntil: null,
          weeks: [],
          ends: [],
        },
        {
          provider: "antigravity",
          name: "claude 7d",
          recent: 0.01,
          usual: null,
          past: [],
          estimatedUntil: null,
          weeks: [],
          ends: [],
        },
      ],
    };

    const sim = simulateQuotaPolicy(q, {}, NOW, 4 * HOUR, "recent");
    const agPool = sim.view.pools.find((p) => p.provider === "antigravity");
    const gemini = agPool?.accounts.find((d) => d.id === "ag-1#gemini");
    const claude = agPool?.accounts.find((d) => d.id === "ag-1#claude");
    expect(gemini?.tier).toBe("over");
    expect(claude?.tier).not.toBe("over");
    expect(claude?.weekly?.used).toBeCloseTo(0.14, 2);
  });
});

describe("manual overrides", () => {
  const accounts = [
    acct("codex-a", [win("7d", 1, 16 * HOUR)], {
      provider: "codex",
      credits: { balance: 75000, unlimited: false },
    }),
    acct("codex-b", [win("7d", 0.1, 38 * HOUR)], { provider: "codex" }),
  ];
  const runtime = (enabled: boolean): Record<string, PoolPolicyRuntime> => ({
    codex: {
      enabled,
      resetPending: false,
      lastAppliedAt: null,
      lastError: null,
      overrides: { "codex-a": { priority: 2, until: NOW + 16 * HOUR } },
    },
  });
  const decisions = (view: ReturnType<typeof evaluateQuotaPolicy>) =>
    view.pools[0]?.accounts.map((a) => [
      a.id,
      a.recommendedPriority,
      a.targetPriority,
      a.action,
      a.override?.priority ?? null,
    ]);

  test("set the account's priority while routing is on, and keep the policy's own", () => {
    expect(
      decisions(evaluateQuotaPolicy(accounts, runtime(true), NOW)),
    ).toEqual([
      ["codex-b", 2, 2, "set", null],
      ["codex-a", -2, 2, "set", 2],
    ]);
  });

  test("end at the account's weekly reset", () => {
    const later = NOW + 16 * HOUR;
    expect(
      decisions(evaluateQuotaPolicy(accounts, runtime(true), later))?.find(
        (d) => d[0] === "codex-a",
      )?.[4],
    ).toBeNull();
  });

  test("wait while the pool's routing is off", () => {
    expect(
      decisions(evaluateQuotaPolicy(accounts, runtime(false), NOW)),
    ).toEqual([
      ["codex-b", 2, null, "would-set", null],
      ["codex-a", -2, null, "would-set", 2],
    ]);
  });

  test("allow +3 and -3 to untie an account above +2 or below -2", () => {
    const rt = (priority: number): Record<string, PoolPolicyRuntime> => ({
      codex: {
        enabled: true,
        resetPending: false,
        lastAppliedAt: null,
        lastError: null,
        overrides: { "codex-a": { priority, until: NOW + 16 * HOUR } },
      },
    });
    expect(decisions(evaluateQuotaPolicy(accounts, rt(3), NOW))).toEqual([
      ["codex-b", 2, 2, "set", null],
      ["codex-a", -2, 3, "set", 3],
    ]);
    expect(decisions(evaluateQuotaPolicy(accounts, rt(-3), NOW))).toEqual([
      ["codex-b", 2, 2, "set", null],
      ["codex-a", -2, -3, "set", -3],
    ]);
  });
});
