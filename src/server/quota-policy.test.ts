import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QuotaAccount } from "../view/quota.ts";
import type { PoolPolicyView, QuotaPolicyView } from "../view/quota-policy.ts";
import { cannedProxy } from "./fixtures/quota.ts";
import type { Target } from "./machine.ts";
import { type AskProxy, Quota } from "./quota.ts";
import { QuotaEventLog } from "./quota-events.ts";
import {
  type AuthFileFields,
  loadQuotaPolicy,
  QuotaPolicyManager,
  quotaPolicyFile,
} from "./quota-policy.ts";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-30T22:00:00Z");

const here: Target = { id: "local", label: "here", ssh: null };
const config = (keyFile: string | null) => () => ({
  machine: null,
  url: "http://127.0.0.1:8317",
  keyFile,
  refreshMinutes: 5,
  autoRefresh: true,
});

function codexAccounts(now = NOW): QuotaAccount[] {
  return [
    {
      id: "codex-a.json",
      provider: "codex",
      label: "a@example.com",
      plan: "pro",
      disabled: false,
      coolingUntil: null,
      status: "active",
      message: "",
      observedAt: now,
      error: null,
      windows: [
        {
          name: "7d",
          used: 1,
          resetAt: now + 16 * HOUR,
          status: null,
          observedAt: now,
        },
      ],
      credits: { balance: 75000, unlimited: false },
      requests: { success: 100, failed: 0, recent: [] },
      priority: 0,
      weight: null,
    },
    {
      id: "codex-b.json",
      provider: "codex",
      label: "b@example.com",
      plan: "pro",
      disabled: false,
      coolingUntil: null,
      status: "active",
      message: "",
      observedAt: now,
      error: null,
      windows: [
        {
          name: "7d",
          used: 0.1,
          resetAt: now + 38 * HOUR,
          status: null,
          observedAt: now,
        },
      ],
      credits: { balance: 0, unlimited: false },
      requests: { success: 10, failed: 0, recent: [] },
      priority: 0,
      weight: null,
    },
  ];
}

describe("loadQuotaPolicy", () => {
  test("returns empty defaults when missing and filters malformed values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ama-policy-"));
    try {
      const file = quotaPolicyFile(dir);
      expect(await loadQuotaPolicy(file)).toEqual({
        enabled: {},
        resetPending: {},
        managedExclusions: {},
        enabledSince: {},
        overrides: {},
        capacities: {},
      });
      await writeFile(
        file,
        JSON.stringify({
          enabled: { claude: true, codex: false, bad: "yes" },
          resetPending: { codex: true },
          managedExclusions: {
            "claude-1.json": ["claude-fable-*"],
            "claude-2.json": [],
            "claude-3.json": "claude-fable-*",
          },
          enabledSince: { claude: NOW, codex: "yesterday", xai: -1 },
          overrides: {
            "claude-1.json": { priority: 3, until: NOW },
            "claude-2.json": { priority: -3, until: null },
            "claude-3.json": { priority: 4, until: NOW },
            "claude-4.json": { priority: -4, until: NOW },
            "claude-5.json": { priority: 1 },
          },
          capacities: {
            "claude-1.json": 0.6,
            "claude-2.json": 1,
            "claude-3.json": 0,
            "claude-4.json": "half",
          },
        }),
      );
      expect(await loadQuotaPolicy(file)).toEqual({
        enabled: { claude: true },
        resetPending: { codex: true },
        managedExclusions: { "claude-1.json": ["claude-fable-*"] },
        enabledSince: { claude: NOW },
        overrides: {
          "claude-1.json": { priority: 3, until: NOW },
          "claude-2.json": { priority: -3, until: null },
        },
        capacities: { "claude-1.json": 0.6 },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("QuotaPolicyManager", () => {
  test("patches only changed priorities when enabled and resets to 0 when turned off", async () => {
    let saves = 0;
    const manager = new QuotaPolicyManager(undefined, () => {
      saves++;
    });
    const patches: [string, number | undefined][] = [];
    const patch = async (name: string, fields: AuthFileFields) => {
      patches.push([name, fields.priority]);
    };

    // Disabled initially: zero patches, preview only.
    const accounts = codexAccounts();
    const preview = await manager.apply(accounts, patch, NOW);
    expect(patches).toEqual([]);
    expect(preview.pools[0]?.pendingChanges).toBe(2);

    // Enable codex: patches both accounts and updates in-memory priorities.
    manager.setEnabled("codex", true);
    expect(saves).toBe(1);
    const applied = await manager.apply(accounts, patch, NOW);
    expect(patches).toEqual([
      ["codex-b.json", 2],
      ["codex-a.json", -2],
    ]);
    expect(applied.pools[0]?.pendingChanges).toBe(0);
    expect(applied.pools[0]?.lastAppliedAt).toBe(NOW);
    expect(applied.pools[0]?.lastError).toBeNull();
    expect(accounts.map((a) => a.priority)).toEqual([-2, 2]);

    // Second apply with unchanged state sends no patches.
    patches.length = 0;
    await manager.apply(accounts, patch, NOW);
    expect(patches).toEqual([]);

    // Disable codex: sets resetPending and resets both accounts to 0.
    manager.setEnabled("codex", false);
    expect(manager.saved().resetPending).toEqual({ codex: true });
    const resetView = await manager.apply(accounts, patch, NOW + 1000);
    expect(patches).toEqual([
      ["codex-b.json", 0],
      ["codex-a.json", 0],
    ]);
    expect(accounts.map((a) => a.priority)).toEqual([0, 0]);
    expect(manager.saved().resetPending).toEqual({});
    expect(resetView.pools[0]?.resetPending).toBe(false);
  });

  test("patches an override's priority, and drops the override at its time", async () => {
    let saves = 0;
    const manager = new QuotaPolicyManager(undefined, () => {
      saves++;
    });
    const patches: [string, number | undefined][] = [];
    const patch = async (name: string, fields: AuthFileFields) => {
      patches.push([name, fields.priority]);
    };
    manager.setEnabled("codex", true);
    manager.setOverride("codex-a.json", { priority: 1, until: NOW + HOUR });
    expect(saves).toBe(2);
    const accounts = codexAccounts();
    const view = await manager.apply(accounts, patch, NOW);
    expect(patches).toEqual([
      ["codex-b.json", 2],
      ["codex-a.json", 1],
    ]);
    expect(
      view.pools[0]?.accounts.find((a) => a.id === "codex-a.json")?.override,
    ).toEqual({ priority: 1, until: NOW + HOUR });

    patches.length = 0;
    await manager.apply(accounts, patch, NOW + HOUR);
    expect(patches).toEqual([["codex-a.json", -2]]);
    expect(manager.saved().overrides).toEqual({});
    expect(saves).toBe(3);
  });

  test("logs the policy's changes that an override holds off", async () => {
    const events = new QuotaEventLog(null);
    const manager = new QuotaPolicyManager(undefined, undefined, events);
    manager.setEnabled("codex", true);
    manager.setOverride("codex-a.json", { priority: 1, until: NOW + HOUR });
    await manager.apply(codexAccounts(), async () => {}, NOW);
    const patch = events
      .summary(NOW)
      .recent.find((e) => e.kind === "patch" && e.accountId === "codex-a.json");
    expect(patch?.kind === "patch" && patch.reason).toStartWith(
      "Manual override; the policy says -2: ",
    );
    expect(events.summary(NOW).recent.some((e) => e.kind === "held")).toBe(
      false,
    );

    // codex-a's week is no longer used up, so the policy wants it higher.
    const fresh = codexAccounts(NOW + 1000).map((a) =>
      a.id === "codex-a.json"
        ? {
            ...a,
            priority: 1,
            windows: a.windows.map((w) => ({ ...w, used: 0.1 })),
          }
        : { ...a, priority: 2 },
    );
    const view = await manager.apply(fresh, async () => {}, NOW + 1000);
    const a = view.pools[0]?.accounts.find((d) => d.id === "codex-a.json");
    expect(a?.targetPriority).toBe(1);
    const held = events
      .summary(NOW + 1000)
      .recent.filter((e) => e.kind === "held");
    expect(held).toEqual([
      expect.objectContaining({
        accountId: "codex-a.json",
        fromPriority: -2,
        toPriority: a?.recommendedPriority,
        override: 1,
      }),
    ]);
    expect(a?.recommendedPriority).not.toBe(-2);
  });

  test("keeps resetPending and records lastError when a reset patch fails", async () => {
    const manager = new QuotaPolicyManager({
      enabled: {},
      resetPending: { codex: true },
      managedExclusions: {},
    });
    const accounts = codexAccounts().map((a, i) => ({
      ...a,
      priority: i === 0 ? -2 : 1,
    }));
    const failing = async (name: string) => {
      if (name === "codex-a.json") throw new Error("proxy down");
    };
    const res = await manager.apply(accounts, failing, NOW);
    expect(res.pools[0]?.lastError).toContain("proxy down");
    expect(res.pools[0]?.resetPending).toBe(true);
    expect(manager.saved().resetPending).toEqual({ codex: true });
  });
});

describe("QuotaPolicyManager's enabledSince, stale flag, and events", () => {
  const MINUTE = 60_000;
  const STALE = 10 * MINUTE;
  const codexPool = (view: { pools: { provider: string }[] }) =>
    view.pools.find((p) => p.provider === "codex") as PoolPolicyView;

  test("records when a pool was turned on, keeps it while it stays on, and drops it when turned off", () => {
    const manager = new QuotaPolicyManager();
    const before = Date.now();
    manager.setEnabled("codex", true);
    const since = manager.saved().enabledSince?.codex ?? 0;
    expect(since).toBeGreaterThanOrEqual(before);
    manager.setEnabled("codex", true);
    expect(manager.saved().enabledSince).toEqual({ codex: since });
    expect(codexPool(manager.evaluate(codexAccounts(), NOW)).enabledSince).toBe(
      since,
    );
    manager.setEnabled("codex", false);
    expect(manager.saved().enabledSince).toEqual({});
  });

  test("leaves enabledSince unknown for a pool turned on before ama recorded it", () => {
    const manager = new QuotaPolicyManager({
      enabled: { codex: true },
      resetPending: {},
      managedExclusions: {},
    });
    expect(
      codexPool(manager.evaluate(codexAccounts(), NOW)).enabledSince,
    ).toBeNull();
  });

  test("names a pool stale once no apply succeeded within the limit", async () => {
    const start = Date.now();
    const manager = new QuotaPolicyManager({
      enabled: { codex: true },
      resetPending: {},
      managedExclusions: {},
    });
    const stale = (now: number) =>
      codexPool(manager.evaluate(codexAccounts(start), now, STALE)).stale;
    // Never applied in this run: counted from the run's start.
    expect(stale(start + STALE - 1000)).toBe(false);
    expect(stale(start + STALE + 1000)).toBe(true);
    const applied = start + 20 * MINUTE;
    await manager.apply(codexAccounts(applied), async () => {}, applied, STALE);
    expect(stale(applied + STALE - 1)).toBe(false);
    expect(stale(applied + STALE)).toBe(true);
    expect(
      codexPool(manager.evaluate(codexAccounts(applied), applied, STALE))
        .staleAt,
    ).toBe(applied + STALE);
  });

  test("keeps a turn-on that came while a reset was applying from the reset's result", async () => {
    const manager = new QuotaPolicyManager();
    const now = Date.now();
    manager.setEnabled("codex", false);
    const accounts = codexAccounts(now).map((a) => ({ ...a, priority: 1 }));
    let turned = false;
    await manager.apply(
      accounts,
      async () => {
        if (!turned) manager.setEnabled("codex", true);
        turned = true;
      },
      now,
      STALE,
    );
    const pool = codexPool(manager.evaluate(accounts, Date.now(), STALE));
    expect(pool.enabled).toBe(true);
    expect(pool.lastAppliedAt).toBeNull();
    expect(manager.saved().resetPending).toEqual({});
  });

  test("counts a pool turned on again from then, not from the turn-off's reset", async () => {
    const manager = new QuotaPolicyManager();
    const start = Date.now();
    manager.setEnabled("codex", false);
    await manager.apply(codexAccounts(start), async () => {}, start, STALE);
    manager.setEnabled("codex", true);
    const pool = codexPool(
      manager.evaluate(codexAccounts(start), start + 5 * MINUTE, STALE),
    );
    expect(pool.lastAppliedAt).toBeNull();
    expect(pool.stale).toBe(false);
    expect(pool.staleAt).toBeGreaterThanOrEqual(start + STALE);
  });

  test("names a pool stale at once when its applies in this run all failed", async () => {
    const manager = new QuotaPolicyManager({
      enabled: { codex: true },
      resetPending: {},
      managedExclusions: {},
    });
    const now = Date.now();
    const view = await manager.apply(
      codexAccounts(now),
      async () => {
        throw new Error("proxy down");
      },
      now,
      STALE,
    );
    expect(codexPool(view).lastError).toContain("proxy down");
    expect(codexPool(view).stale).toBe(true);
  });

  test("logs each patch that the proxy took, with the observations, into the view", async () => {
    const events = new QuotaEventLog(null);
    const manager = new QuotaPolicyManager(undefined, () => {}, events);
    manager.setEnabled("codex", true);
    const accounts = codexAccounts();
    const view = await manager.apply(accounts, async () => {}, NOW);
    expect(view.recentEvents?.map((e) => [e.kind, e.accountId])).toEqual([
      ["patch", "codex-a.json"],
      ["patch", "codex-b.json"],
      ["credits", "codex-b.json"],
      ["credits", "codex-a.json"],
    ]);
    expect(view.recentEvents?.[0]).toMatchObject({
      kind: "patch",
      provider: "codex",
      tier: "over",
      fromPriority: 0,
      toPriority: -2,
    });
    expect(codexPool(view).events).toEqual({
      patches: 2,
      credentialCooldowns: 0,
      modelCooldowns: 0,
      creditsSpent: 0,
    });
    // A failed patch logs nothing.
    manager.setEnabled("codex", false);
    await manager.apply(
      accounts,
      async () => {
        throw new Error("proxy down");
      },
      NOW,
    );
    expect(events.summary(NOW).byProvider.codex?.patches).toBe(2);
  });
});

describe("QuotaPolicyManager and Fable's exclusion", () => {
  const DAY = 24 * HOUR;
  /** A Claude account as the proxy lists it: with no excluded_models, which its list never reports. */
  const claude = (
    id: string,
    fableUsed: number,
    overrides: Partial<QuotaAccount> = {},
  ): QuotaAccount => ({
    ...(codexAccounts()[1] as QuotaAccount),
    id,
    provider: "claude",
    label: id,
    credits: null,
    windows: [
      {
        name: "7d",
        used: 0.55,
        resetAt: NOW + 2 * DAY,
        status: null,
        observedAt: NOW,
      },
      {
        name: "7d_oi",
        used: fableUsed,
        resetAt: NOW + 2 * DAY,
        status: null,
        observedAt: NOW,
      },
    ],
    ...overrides,
  });

  test("writes ama's exclusion once, owns it, and clears it once Fable has room", async () => {
    const manager = new QuotaPolicyManager();
    manager.setEnabled("claude", true);
    const patches: [string, AuthFileFields][] = [];
    const patch = async (name: string, fields: AuthFileFields) => {
      patches.push([name, fields]);
    };
    // Each round reads the accounts anew, as each fetch does.
    await manager.apply([claude("a", 1), claude("b", 0.2)], patch, NOW);
    // a keeps +1 from the shared week; b is behind as well.
    expect(patches).toEqual([
      ["a", { priority: 1, excluded_models: ["claude-fable-*"] }],
      ["b", { priority: 1 }],
    ]);
    expect(manager.saved().managedExclusions).toEqual({
      a: ["claude-fable-*"],
    });

    // The exclusion holds: no patch, although the list shows none.
    patches.length = 0;
    const prioritized = { priority: 1 };
    await manager.apply(
      [claude("a", 1, prioritized), claude("b", 0.2, prioritized)],
      patch,
      NOW,
    );
    expect(patches).toEqual([]);

    // b's Fable runs out too, so no peer serves Fable: ama clears its own.
    const view = await manager.apply(
      [claude("a", 1, prioritized), claude("b", 1, prioritized)],
      patch,
      NOW,
    );
    expect(patches).toEqual([
      ["a", { priority: 0, excluded_models: [] }],
      ["b", { priority: 0 }],
    ]);
    expect(manager.saved().managedExclusions).toEqual({});
    expect(view.pools[0]?.pendingChanges).toBe(0);
  });

  test("owns an exclusion before the write, and writes it again after a failure", async () => {
    let saved = {};
    const manager = new QuotaPolicyManager(undefined, () => {
      saved = manager.saved().managedExclusions;
    });
    manager.setEnabled("claude", true);
    const accounts = () => [claude("a", 1), claude("b", 0.2)];
    const failing = async (name: string) => {
      expect(saved).toEqual({ a: ["claude-fable-*"] });
      if (name === "a") throw new Error("lost answer");
    };
    const view = await manager.apply(accounts(), failing, NOW);
    expect(view.pools[0]?.lastError).toContain("lost answer");
    expect(manager.saved().managedExclusions).toEqual({
      a: ["claude-fable-*"],
    });
    const patches: [string, AuthFileFields][] = [];
    await manager.apply(
      accounts(),
      async (name, fields) => {
        patches.push([name, fields]);
      },
      NOW,
    );
    expect(patches[0]).toEqual([
      "a",
      { priority: 1, excluded_models: ["claude-fable-*"] },
    ]);
  });

  test("turning the pool off clears priorities and ama's exclusions before the reset ends", async () => {
    const manager = new QuotaPolicyManager({
      enabled: {},
      resetPending: { claude: true },
      managedExclusions: { a: ["claude-fable-*"] },
    });
    const accounts = () => [
      claude("a", 1, { priority: 1 }),
      claude("b", 0.2, { disabled: true }),
    ];
    let fail = true;
    const patches: [string, AuthFileFields][] = [];
    const patch = async (name: string, fields: AuthFileFields) => {
      if (fail) throw new Error("proxy down");
      patches.push([name, fields]);
    };
    await manager.apply(accounts(), patch, NOW);
    expect(manager.saved().resetPending).toEqual({ claude: true });
    expect(manager.saved().managedExclusions).toEqual({
      a: ["claude-fable-*"],
    });
    fail = false;
    await manager.apply(accounts(), patch, NOW);
    expect(patches).toEqual([["a", { priority: 0, excluded_models: [] }]]);
    expect(manager.saved()).toEqual({
      enabled: {},
      resetPending: {},
      managedExclusions: {},
      enabledSince: {},
      overrides: {},
      capacities: {},
    });
  });

  test("ends the reset of a pool that left the proxy, but keeps the record of a missing account", async () => {
    const manager = new QuotaPolicyManager({
      enabled: {},
      resetPending: { claude: true },
      managedExclusions: { gone: ["claude-fable-*"] },
    });
    await manager.apply(codexAccounts(), async () => {}, NOW);
    expect(manager.saved()).toEqual({
      enabled: {},
      resetPending: {},
      managedExclusions: { gone: ["claude-fable-*"] },
      enabledSince: {},
      overrides: {},
      capacities: {},
    });
    expect(manager.hasActiveWork()).toBe(false);
  });

  test("sends a clear before a new exclusion, and the exclusion again after a clear whose answer was lost", async () => {
    // b owns an exclusion whose Fable came back; a's Fable runs out.
    const manager = new QuotaPolicyManager({
      enabled: { claude: true },
      resetPending: {},
      managedExclusions: { b: ["claude-fable-*"] },
    });
    const prioritized = { priority: 1 };
    const patches: [string, AuthFileFields][] = [];
    let lose = false;
    const patch = async (name: string, fields: AuthFileFields) => {
      patches.push([name, fields]);
      if (lose) throw new Error("lost answer");
    };
    await manager.apply(
      [claude("a", 1, prioritized), claude("b", 0.2, prioritized)],
      patch,
      NOW,
    );
    expect(patches).toEqual([
      ["b", { excluded_models: [] }],
      ["a", { excluded_models: ["claude-fable-*"] }],
    ]);

    // b's Fable runs out too: a's clear lands, but its answer is lost.
    patches.length = 0;
    lose = true;
    await manager.apply(
      [claude("a", 1, prioritized), claude("b", 1, prioritized)],
      patch,
      NOW,
    );
    // b's Fable comes back, so a's exclusion is wanted again and goes out.
    lose = false;
    patches.length = 0;
    await manager.apply(
      [claude("a", 1, prioritized), claude("b", 0.2, prioritized)],
      patch,
      NOW,
    );
    expect(patches).toEqual([["a", { excluded_models: ["claude-fable-*"] }]]);
  });

  test("after a restart, sends each owned exclusion that it still wants once", async () => {
    const before = new QuotaPolicyManager();
    before.setEnabled("claude", true);
    const accounts = () => [
      claude("a", 1, { priority: 1 }),
      claude("b", 0.2, { priority: 1 }),
    ];
    await before
      .apply(
        accounts(),
        async () => {
          throw new Error("proxy down");
        },
        NOW,
      )
      .catch(() => {});
    const after = new QuotaPolicyManager(before.saved());
    const patches: [string, AuthFileFields][] = [];
    const patch = async (name: string, fields: AuthFileFields) => {
      patches.push([name, fields]);
    };
    await after.apply(accounts(), patch, NOW);
    await after.apply(accounts(), patch, NOW);
    expect(patches).toEqual([["a", { excluded_models: ["claude-fable-*"] }]]);
  });
});

describe("Quota /api/quota/policy", () => {
  test("toggles pool on and off against cannedProxy and publishes updated QuotaJson", async () => {
    const published: number[] = [];
    const manager = new QuotaPolicyManager();
    const proxy = cannedProxy();
    const seenPatches: { name: string; priority?: number }[] = [];
    const spyProxy: AskProxy = (cfg, target, req) => {
      if (req.path === "auth-files/fields") seenPatches.push(req.body);
      return proxy(cfg, target, req);
    };
    const quota = new Quota(
      config("/key"),
      [here],
      (q) => {
        if (q?.policy) published.push(q.policy.evaluatedAt);
      },
      spyProxy,
      undefined,
      manager,
    );

    // GET returns preview with claude and codex off by default.
    const getRes = await quota.respondPolicy(
      new Request("http://127.0.0.1:4791/api/quota/policy"),
    );
    expect(getRes.status).toBe(200);
    const initial = (await getRes.json()) as {
      pools: {
        provider: string;
        enabled: boolean;
        accounts: {
          currentPriority: number;
          recommendedPriority: number | null;
        }[];
      }[];
    };
    expect(initial.pools.find((p) => p.provider === "claude")?.enabled).toBe(
      false,
    );
    expect(seenPatches).toEqual([]);

    // POST without Origin/X-AMA-Action is refused by checkAction.
    const refused = await quota.respondPolicy(
      new Request("http://127.0.0.1:4791/api/quota/policy", {
        method: "POST",
        body: JSON.stringify({ provider: "claude", enabled: true }),
      }),
    );
    expect(refused.status).toBe(403);

    // POST toggle on for claude applies recommended priorities to cannedProxy.
    const onRes = await quota.respondPolicy(
      new Request("http://127.0.0.1:4791/api/quota/policy", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:4791",
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:4791",
        },
        body: JSON.stringify({ provider: "claude", enabled: true }),
      }),
    );
    expect(onRes.status).toBe(200);
    const onBody = (await onRes.json()) as {
      ok: boolean;
      policy: {
        pools: {
          provider: string;
          enabled: boolean;
          pendingChanges: number;
          accounts: { id: string; currentPriority: number; tier: string }[];
        }[];
      };
    };
    expect(onBody.ok).toBe(true);
    const claudeOn = onBody.policy.pools.find((p) => p.provider === "claude");
    expect(claudeOn?.enabled).toBe(true);
    expect(claudeOn?.pendingChanges).toBe(0);
    // claude-1.json is in cooldown -> patched to -2.
    expect(
      seenPatches.some((p) => p.name === "claude-1.json" && p.priority === -2),
    ).toBe(true);

    // POST toggle off resets claude-1.json back to 0.
    seenPatches.length = 0;
    const offRes = await quota.respondPolicy(
      new Request("http://127.0.0.1:4791/api/quota/policy", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:4791",
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:4791",
        },
        body: JSON.stringify({ provider: "claude", enabled: false }),
      }),
    );
    expect(offRes.status).toBe(200);
    expect(
      seenPatches.some((p) => p.name === "claude-1.json" && p.priority === 0),
    ).toBe(true);
    expect(published.length).toBeGreaterThanOrEqual(3);
  });

  test("sets an account's override until its week resets, and removes it", async () => {
    const manager = new QuotaPolicyManager();
    const proxy = cannedProxy();
    const seenPatches: { name: string; priority?: number }[] = [];
    const spyProxy: AskProxy = (cfg, target, req) => {
      if (req.path === "auth-files/fields") seenPatches.push(req.body);
      return proxy(cfg, target, req);
    };
    const quota = new Quota(
      config("/key"),
      [here],
      () => {},
      spyProxy,
      undefined,
      manager,
    );
    const post = (body: unknown) =>
      quota.respondPolicy(
        new Request("http://127.0.0.1:4791/api/quota/policy", {
          method: "POST",
          headers: {
            Host: "127.0.0.1:4791",
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:4791",
          },
          body: JSON.stringify(body),
        }),
      );
    expect((await post({ provider: "claude", enabled: true })).status).toBe(
      200,
    );
    // claude-1.json is in cooldown, so the policy keeps it at -2.
    seenPatches.length = 0;
    const set = await post({ account: "claude-1.json", priority: 3 });
    expect(set.status).toBe(200);
    expect(seenPatches).toContainEqual({ name: "claude-1.json", priority: 3 });
    const until = manager.saved().overrides?.["claude-1.json"]?.until;
    expect(until).toBeGreaterThan(Date.now());

    seenPatches.length = 0;
    expect(
      (await post({ account: "claude-1.json", priority: -3 })).status,
    ).toBe(200);
    expect(seenPatches).toContainEqual({ name: "claude-1.json", priority: -3 });

    seenPatches.length = 0;
    expect(
      (await post({ account: "claude-1.json", priority: null })).status,
    ).toBe(200);
    expect(seenPatches).toContainEqual({ name: "claude-1.json", priority: -2 });
    expect(manager.saved().overrides).toEqual({});

    expect((await post({ account: "claude-1.json", priority: 4 })).status).toBe(
      400,
    );
    expect(
      (await post({ account: "claude-1.json", priority: -4 })).status,
    ).toBe(400);
    expect((await post({ account: "nobody.json", priority: 1 })).status).toBe(
      404,
    );
  });

  test("sets an account's capacity, which the policy reads each window against, and removes it", async () => {
    const manager = new QuotaPolicyManager();
    const quota = new Quota(
      config("/key"),
      [here],
      () => {},
      cannedProxy(),
      undefined,
      manager,
    );
    const post = (body: unknown) =>
      quota.respondPolicy(
        new Request("http://127.0.0.1:4791/api/quota/policy", {
          method: "POST",
          headers: {
            Host: "127.0.0.1:4791",
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:4791",
          },
          body: JSON.stringify(body),
        }),
      );
    const decision = async (res: Response) => {
      expect(res.status).toBe(200);
      const { policy } = (await res.json()) as { policy: QuotaPolicyView };
      return policy.pools
        .flatMap((p) => p.accounts)
        .find((d) => d.id === "claude-2.json");
    };
    const full = await decision(await post({ action: "apply" }));
    const capped = await decision(
      await post({ account: "claude-2.json", capacity: 0.5 }),
    );
    expect(manager.saved().capacities).toEqual({ "claude-2.json": 0.5 });
    expect(capped?.weekly?.used).toBeCloseTo((full?.weekly?.used ?? 0) * 2);
    expect(capped?.reason).toEndWith(", at a capacity of 50%");
    expect(
      (await quota.get()).accounts.find((a) => a.id === "claude-2.json")
        ?.capacity,
    ).toBe(0.5);

    const again = await decision(
      await post({ account: "claude-2.json", capacity: null }),
    );
    expect(manager.saved().capacities).toEqual({});
    expect(again?.weekly?.used).toBeCloseTo(full?.weekly?.used ?? 0);
    expect(
      (await quota.get()).accounts.find((a) => a.id === "claude-2.json")
        ?.capacity,
    ).toBeUndefined();

    for (const capacity of [0, 0.605, 1, 1.5, "half"])
      expect((await post({ account: "claude-2.json", capacity })).status).toBe(
        400,
      );
    expect((await post({ account: "nobody.json", capacity: 0.5 })).status).toBe(
      404,
    ); // A capacity of an account that left the proxy may still go.
    expect(
      (await post({ account: "nobody.json", capacity: null })).status,
    ).toBe(200);
  });
});
