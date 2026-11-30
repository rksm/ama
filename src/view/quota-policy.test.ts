import { describe, expect, test } from "bun:test";
import type { QuotaAccount, QuotaJson, QuotaWindow } from "./quota.ts";
import {
  accountPolicyWindows,
  evaluateAccountPolicy,
  evaluateQuotaPolicy,
  POLICY_RULES,
  paceAvailable,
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
  });
});

describe("evaluateAccountPolicy", () => {
  test("promotes behind-pace account (> 24h left) to +1 and expiring (<= 24h left) to +2", () => {
    // 5 days elapsed (71.4%), 50% used -> 21.4 pts behind, 2d left -> +1
    const behind = evaluateAccountPolicy(
      acct("a", [win("7d", 0.5, 2 * DAY)]),
      NOW,
    );
    expect(behind.recommendedPriority).toBe(1);
    expect(behind.tier).toBe("behind");

    // 6.5 days elapsed (92.9%), 70% used -> 22.9 pts behind, 12h left -> +2
    const expiring = evaluateAccountPolicy(
      acct("b", [win("7d", 0.7, 12 * HOUR)]),
      NOW,
    );
    expect(expiring.recommendedPriority).toBe(2);
    expect(expiring.tier).toBe("expiring");
  });

  test("applies hysteresis via currentPriority > 0 (10% enter, 3% stay)", () => {
    // 4 days elapsed (57.1%), 51% used -> 6.1 pts behind (between 3% and 10%)
    const w = [win("7d", 0.51, 3 * DAY)];
    const fromNormal = evaluateAccountPolicy(
      acct("a", w, { priority: 0 }),
      NOW,
    );
    expect(fromNormal.recommendedPriority).toBe(0);
    expect(fromNormal.tier).toBe("normal");

    const fromPromoted = evaluateAccountPolicy(
      acct("a", w, { priority: 1 }),
      NOW,
    );
    expect(fromPromoted.recommendedPriority).toBe(1);
    expect(fromPromoted.tier).toBe("behind");

    // Below 3% deficit -> drops back to 0 even if currently +1
    const caughtUp = evaluateAccountPolicy(
      acct("a", [win("7d", 0.56, 3 * DAY)], { priority: 1 }),
      NOW,
    );
    expect(caughtUp.recommendedPriority).toBe(0);
    expect(caughtUp.tier).toBe("normal");
  });

  test("promotes a held +1 account to +2 once <= 24h remain", () => {
    // 6.5 days elapsed (92.9%), 88% used -> 4.9 pts behind; held because priority === 1
    const heldExpiring = evaluateAccountPolicy(
      acct("a", [win("7d", 0.88, 12 * HOUR)], { priority: 1 }),
      NOW,
    );
    expect(heldExpiring.recommendedPriority).toBe(2);
    expect(heldExpiring.tier).toBe("expiring");
  });

  test("withholds +1/+2 promotion when 5h window is >= 50%", () => {
    const gated = evaluateAccountPolicy(
      acct("a", [win("7d", 0.2, 12 * HOUR), win("5h", 0.55, 3 * HOUR)]),
      NOW,
    );
    expect(gated.recommendedPriority).toBe(0);
    expect(gated.tier).toBe("normal");
    expect(gated.reason).toContain("held at normal");
  });

  test("demotes to -1 when weekly >= 92% before 92% elapsed, and relaxes in final 8%", () => {
    // 3 days left -> elapsed = 57% < 92%, used = 93% -> -1
    const earlyNear = evaluateAccountPolicy(
      acct("a", [win("7d", 0.93, 3 * DAY)]),
      NOW,
    );
    expect(earlyNear.recommendedPriority).toBe(-1);
    expect(earlyNear.tier).toBe("near");

    // 10h left -> elapsed = 94% >= 92%, used = 95% -> relaxes back to 0
    const lateNear = evaluateAccountPolicy(
      acct("b", [win("7d", 0.95, 10 * HOUR)]),
      NOW,
    );
    expect(lateNear.recommendedPriority).toBe(0);
    expect(lateNear.tier).toBe("normal");
  });

  test("demotes to -1 when 5h >= 85% with > 30m left, but not when resetting within 30m", () => {
    const hot = evaluateAccountPolicy(
      acct("a", [win("7d", 0.3, 4 * DAY), win("5h", 0.88, 2 * HOUR)]),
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

    // Disabled (preview)
    const preview = evaluateQuotaPolicy(accounts, {}, NOW);
    const codex = preview.pools.find((p) => p.provider === "codex");
    expect(codex?.eligible).toBe(true);
    expect(codex?.enabled).toBe(false);
    expect(codex?.pendingChanges).toBe(2);
    expect(
      codex?.accounts.map((a) => [a.id, a.recommendedPriority, a.action]),
    ).toEqual([
      ["codex-b", 1, "would-set"],
      ["codex-a", -2, "would-set"],
    ]);
    expect(preview.nextWakeAt).toBeNull(); // no enabled pools

    const ag = preview.pools.find((p) => p.provider === "antigravity");
    expect(ag?.eligible).toBe(false);
    expect(ag?.ineligibleReason).toBe("Only 1 enabled account");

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
      ["codex-b", 1, "set"],
      ["codex-a", -2, "set"],
    ]);
    expect(live.nextWakeAt).toBe(
      NOW + 16 * HOUR + POLICY_RULES.wakeAfterResetMs,
    );

    // Turning off with non-zero priorities sets action: "reset"
    const [codexA, codexB] = accounts;
    const accountsPatched = [
      ...(codexA ? [{ ...codexA, priority: -2 }] : []),
      ...(codexB ? [{ ...codexB, priority: 1 }] : []),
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

  test("routes simulated spend to +1 account first before touching 0 accounts", () => {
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

  test("steers spend away from an account once it hits the -1 (92%) protection cut", () => {
    const a = acct("a", [win("7d", 0.9, 4 * DAY)]);
    const b = acct("b", [win("7d", 0.4, 4 * DAY)]);
    const q = quotaJson([a, b], 0.06);

    const sim = simulateQuotaPolicy(q, {}, NOW, 6 * HOUR, "recent");
    const usedA = sim.accounts.find((x) => x.id === "a")?.windows[0]?.used ?? 0;
    const usedB = sim.accounts.find((x) => x.id === "b")?.windows[0]?.used ?? 0;

    expect(usedA).toBeCloseTo(0.93, 2);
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
});
