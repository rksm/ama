import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QuotaAccount } from "../view/quota.ts";
import { cannedProxy } from "./fixtures/quota.ts";
import type { Target } from "./machine.ts";
import { type AskProxy, Quota } from "./quota.ts";
import {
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

function codexAccounts(): QuotaAccount[] {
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
      observedAt: NOW,
      error: null,
      windows: [
        {
          name: "7d",
          used: 1,
          resetAt: NOW + 16 * HOUR,
          status: null,
          observedAt: NOW,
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
      observedAt: NOW,
      error: null,
      windows: [
        {
          name: "7d",
          used: 0.1,
          resetAt: NOW + 38 * HOUR,
          status: null,
          observedAt: NOW,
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
      });
      await writeFile(
        file,
        JSON.stringify({
          enabled: { claude: true, codex: false, bad: "yes" },
          resetPending: { codex: true },
        }),
      );
      expect(await loadQuotaPolicy(file)).toEqual({
        enabled: { claude: true },
        resetPending: { codex: true },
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
    const patches: [string, number][] = [];
    const patch = async (name: string, priority: number) => {
      patches.push([name, priority]);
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

  test("keeps resetPending and records lastError when a reset patch fails", async () => {
    const manager = new QuotaPolicyManager({
      enabled: {},
      resetPending: { codex: true },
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

describe("Quota /api/quota/policy", () => {
  test("toggles pool on and off against cannedProxy and publishes updated QuotaJson", async () => {
    const published: number[] = [];
    const manager = new QuotaPolicyManager();
    const proxy = cannedProxy();
    const seenPatches: { name: string; priority: number }[] = [];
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
});
