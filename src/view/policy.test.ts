import { describe, expect, test } from "bun:test";
import {
  checkInboundPrompt,
  checkOutboundPrompt,
  checkPolicyModifyCaller,
  checkWaitPolicy,
  formatCooldownLeft,
  formatPolicyDuration,
  isPolicy,
  isPolicyState,
  matchesPolicyList,
  mergePolicy,
  normalizePolicy,
  parsePolicy,
  policyBadgeText,
  policyCooldownRemaining,
  policyLooserErrors,
  policyPromptSection,
  policyUpdateTag,
  stripPolicyUpdate,
  violatingWaits,
} from "./policy.ts";

describe("parsePolicy and validation", () => {
  test("parses duration strings and ms identically", () => {
    const r = parsePolicy({
      allowPrompt: ["neat-quail-debqf", "agent-3:lead-1", "parent", "children"],
      allowFrom: ["neat-quail-debqf"],
      promptCooldown: "30m",
      allowSteer: false,
      maxWaits: 1,
      minWaitInterval: "30m",
    });
    expect("error" in r).toBe(false);
    if ("error" in r) return;
    expect(r.policy).toEqual({
      allowPrompt: ["neat-quail-debqf", "agent-3:lead-1", "parent", "children"],
      allowFrom: ["neat-quail-debqf"],
      promptCooldown: 1_800_000,
      allowSteer: false,
      maxWaits: 1,
      minWaitInterval: 1_800_000,
    });
    expect(isPolicy(r.policy)).toBe(true);
  });

  test("normalizes unrestricted policy to null while preserving empty allowlists", () => {
    expect(normalizePolicy({})).toBeNull();
    expect(normalizePolicy({ allowSteer: true, maxWaits: null })).toBeNull();
    expect(normalizePolicy({ allowPrompt: [] })).toEqual({ allowPrompt: [] });
    expect(normalizePolicy({ allowFrom: [] })).toEqual({ allowFrom: [] });
  });

  test("accepts allowSteer cooldown duration", () => {
    const r = parsePolicy({ allowSteer: "2h" });
    expect("error" in r).toBe(false);
    if ("error" in r) return;
    expect(r.policy).toEqual({ allowSteer: 7_200_000 });
  });

  test("rejects unknown fields and invalid entries", () => {
    expect("error" in parsePolicy({ foo: 1 })).toBe(true);
    expect("error" in parsePolicy({ allowPrompt: ["BAD ID!"] })).toBe(true);
    expect("error" in parsePolicy({ promptCooldown: "-5m" })).toBe(true);
    expect("error" in parsePolicy({ maxWaits: -1 })).toBe(true);
    expect("error" in parsePolicy({ allowSteer: "maybe" })).toBe(true);
    expect(isPolicy({ promptCooldown: "30m" })).toBe(false);
    expect(isPolicyState({ lastPromptAt: 1000, pendingNotice: true })).toBe(
      true,
    );
    expect(isPolicyState({ bad: 1 })).toBe(false);
  });

  test("mergePolicy patches fields and clears with null", () => {
    const base = {
      allowPrompt: ["lead-1"],
      promptCooldown: 1_800_000,
      allowSteer: false as const,
      maxWaits: 1,
    };
    const next = mergePolicy(base, {
      promptCooldown: null,
      maxWaits: 3,
    });
    expect(next).toEqual({
      allowPrompt: ["lead-1"],
      allowSteer: false,
      maxWaits: 3,
    });
  });
});

describe("matchesPolicyList", () => {
  const ctx = {
    localMachine: "agent-3",
    parent: "lead-1",
    children: new Set(["worker-a", "worker-b"]),
  };

  test("matches local ID and local MACHINE:ID interchangeably", () => {
    expect(
      matchesPolicyList(
        ["neat-quail-debqf"],
        { agent: "neat-quail-debqf" },
        ctx,
      ),
    ).toBe(true);
    expect(
      matchesPolicyList(
        ["neat-quail-debqf"],
        { machine: "agent-3", agent: "neat-quail-debqf" },
        ctx,
      ),
    ).toBe(true);
    expect(
      matchesPolicyList(
        ["agent-3:neat-quail-debqf"],
        { agent: "neat-quail-debqf" },
        ctx,
      ),
    ).toBe(true);
    expect(
      matchesPolicyList(
        ["neat-quail-debqf"],
        { machine: "storm", agent: "neat-quail-debqf" },
        ctx,
      ),
    ).toBe(false);
  });

  test("matches cross-machine MACHINE:ID", () => {
    expect(
      matchesPolicyList(
        ["storm:boss-1"],
        { machine: "storm", agent: "boss-1" },
        ctx,
      ),
    ).toBe(true);
    expect(matchesPolicyList(["storm:boss-1"], { agent: "boss-1" }, ctx)).toBe(
      false,
    );
  });

  test("resolves parent and children keywords", () => {
    expect(matchesPolicyList(["parent"], { agent: "lead-1" }, ctx)).toBe(true);
    expect(
      matchesPolicyList(["parent"], { machine: "storm", agent: "lead-1" }, ctx),
    ).toBe(true);
    expect(matchesPolicyList(["parent"], { agent: "other-1" }, ctx)).toBe(
      false,
    );
    expect(matchesPolicyList(["children"], { agent: "worker-a" }, ctx)).toBe(
      true,
    );
    expect(matchesPolicyList(["children"], { agent: "stranger-1" }, ctx)).toBe(
      false,
    );
  });
});

describe("checkOutboundPrompt", () => {
  const ctx = { localMachine: "agent-3", parent: "lead-1" };
  const now = Date.UTC(2026, 11, 19, 0, 38, 0);

  test("enforces allowPrompt allowlist and empty list", () => {
    expect(
      checkOutboundPrompt({
        senderId: "auditor",
        policy: { allowPrompt: [] },
        target: { agent: "lead-1" },
        steer: false,
        now,
        ctx,
      }),
    ).toEqual({
      allowed: false,
      reason: "refused by policy: auditor may not prompt other agents.",
    });

    const denied = checkOutboundPrompt({
      senderId: "auditor",
      policy: { allowPrompt: ["neat-quail-debqf"] },
      target: { agent: "release-1" },
      steer: false,
      now,
      ctx,
    });
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.reason).toContain("may only prompt neat-quail-debqf");
      expect(denied.reason).toContain("release-1");
    }
  });

  test("enforces promptCooldown and allows --steer bypass per A3", () => {
    const policy = {
      allowPrompt: ["lead-1"],
      promptCooldown: 30 * 60_000,
      allowSteer: 2 * 3_600_000,
    };
    const state = { lastPromptAt: now - 8 * 60_000 };

    const normal = checkOutboundPrompt({
      senderId: "auditor",
      policy,
      state,
      target: { agent: "lead-1" },
      steer: false,
      now,
      ctx,
    });
    expect(normal.allowed).toBe(false);
    if (!normal.allowed) {
      expect(normal.reason).toContain("prompt cooldown is 30m");
      expect(normal.reason).toContain("22m");
      expect(normal.reason).toContain("01:00 UTC");
    }

    // --steer bypasses promptCooldown and checks only allowSteer
    const steerOk = checkOutboundPrompt({
      senderId: "auditor",
      policy,
      state,
      target: { agent: "lead-1" },
      steer: true,
      now,
      ctx,
    });
    expect(steerOk).toEqual({ allowed: true });

    // --steer blocked when allowSteer cooldown is active
    const steerBlocked = checkOutboundPrompt({
      senderId: "auditor",
      policy,
      state: { ...state, lastSteerAt: now - 30 * 60_000 },
      target: { agent: "lead-1" },
      steer: true,
      now,
      ctx,
    });
    expect(steerBlocked.allowed).toBe(false);
    if (!steerBlocked.allowed) {
      expect(steerBlocked.reason).toContain("steer cooldown is 2h");
    }
  });

  test("blocks --steer when allowSteer is false", () => {
    const res = checkOutboundPrompt({
      senderId: "auditor",
      policy: { allowSteer: false },
      target: { agent: "lead-1" },
      steer: true,
      now,
      ctx,
    });
    expect(res).toEqual({
      allowed: false,
      reason: "refused by policy: auditor is not allowed to use --steer.",
    });
  });

  test("blocks concurrent in-flight outbound prompt when cooldown is set", () => {
    const res = checkOutboundPrompt({
      senderId: "auditor",
      policy: { promptCooldown: 60_000 },
      target: { agent: "lead-1" },
      steer: false,
      now,
      ctx,
      inFlight: true,
    });
    expect(res.allowed).toBe(false);
  });
});

describe("checkInboundPrompt", () => {
  const ctx = { localMachine: "agent-3", parent: "lead-1" };

  test("enforces allowFrom including empty human-only list", () => {
    expect(
      checkInboundPrompt({
        receiverId: "auditor",
        policy: { allowFrom: ["neat-quail-debqf"] },
        sender: { agent: "lab-8h" },
        ctx,
      }),
    ).toEqual({
      allowed: false,
      reason: "refused by policy: auditor does not accept prompts from lab-8h.",
    });

    expect(
      checkInboundPrompt({
        receiverId: "auditor",
        policy: { allowFrom: ["neat-quail-debqf"] },
        sender: { agent: "neat-quail-debqf" },
        ctx,
      }),
    ).toEqual({ allowed: true });

    expect(
      checkInboundPrompt({
        receiverId: "auditor",
        policy: { allowFrom: [] },
        sender: { agent: "neat-quail-debqf" },
        ctx,
      }).allowed,
    ).toBe(false);
  });
});

describe("checkPolicyModifyCaller", () => {
  test("normalizes caller and parent MACHINE:ID against localMachine", () => {
    // Local self-modification refused
    const selfRes = checkPolicyModifyCaller({
      caller: { agent: "child-1" },
      targetId: "child-1",
      targetParent: "lead-1",
      localMachine: "agent-3",
    });
    expect(selfRes.allowed).toBe(false);
    if (!selfRes.allowed)
      expect(selfRes.reason).toContain("cannot modify its own policy");

    // Local parent (bare or explicit localMachine) allowed
    expect(
      checkPolicyModifyCaller({
        caller: { agent: "lead-1" },
        targetId: "child-1",
        targetParent: "lead-1",
        localMachine: "agent-3",
      }),
    ).toEqual({ allowed: true });
    expect(
      checkPolicyModifyCaller({
        caller: { machine: "agent-3", agent: "lead-1" },
        targetId: "child-1",
        targetParent: "lead-1",
        localMachine: "agent-3",
      }),
    ).toEqual({ allowed: true });

    // Remote caller with same bare name as local parent MUST be denied
    const remoteSpoof = checkPolicyModifyCaller({
      caller: { machine: "storm", agent: "lead-1" },
      targetId: "child-1",
      targetParent: "lead-1",
      localMachine: "agent-3",
    });
    expect(remoteSpoof.allowed).toBe(false);

    // Explicit cross-machine parent MACHINE:ID matches only that machine
    expect(
      checkPolicyModifyCaller({
        caller: { machine: "storm", agent: "lead-1" },
        targetId: "child-1",
        targetParent: "storm:lead-1",
        localMachine: "agent-3",
      }),
    ).toEqual({ allowed: true });
    expect(
      checkPolicyModifyCaller({
        caller: { agent: "lead-1" },
        targetId: "child-1",
        targetParent: "storm:lead-1",
        localMachine: "agent-3",
      }).allowed,
    ).toBe(false);
  });
});

describe("checkWaitPolicy and violatingWaits", () => {
  const now = 1_000_000;

  test("enforces maxWaits and minWaitInterval for check and reminder waits", () => {
    const policy = { maxWaits: 1, minWaitInterval: 30 * 60_000 };
    const denied = checkWaitPolicy({
      policy,
      activeWaits: [{ id: "8kj4un" }],
      check: "true",
      every: 2 * 60_000,
      by: now + 60 * 60_000,
      now,
    });
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.reason).toContain("maxWaits is 1 (1 active: 8kj4un)");
      expect(denied.reason).toContain(
        "minWaitInterval is 30m (got --every 2m)",
      );
    }

    const reminderDenied = checkWaitPolicy({
      policy: { minWaitInterval: 30 * 60_000 },
      activeWaits: [],
      check: null,
      every: 2 * 60_000,
      by: now + 2 * 60_000,
      now,
    });
    expect(reminderDenied.allowed).toBe(false);
    if (!reminderDenied.allowed) {
      expect(reminderDenied.reason).toContain("reminder --by in 2m");
    }

    const reminderOk = checkWaitPolicy({
      policy,
      activeWaits: [],
      check: null,
      every: 2 * 60_000,
      by: now + 30 * 60_000,
      now,
    });
    expect(reminderOk).toEqual({ allowed: true });
  });

  test("violatingWaits finds short-interval and excess waits", () => {
    const waits = [
      {
        id: "w1",
        setAt: 100,
        by: 100 + 60 * 60_000,
        check: "true",
        every: 2 * 60_000,
        fired: null,
      },
      {
        id: "w2",
        setAt: 200,
        by: 200 + 60 * 60_000,
        check: "true",
        every: 30 * 60_000,
        fired: null,
      },
      {
        id: "w3",
        setAt: 300,
        by: 300 + 60 * 60_000,
        check: null,
        every: 2 * 60_000,
        fired: null,
      },
      {
        id: "w4",
        setAt: 400,
        by: 400 + 5 * 60_000,
        check: null,
        every: 2 * 60_000,
        fired: null,
      },
      {
        id: "w5",
        setAt: 500,
        by: 500 + 5 * 60_000,
        check: null,
        every: 2 * 60_000,
        fired: { at: 600, why: "done" },
      },
    ];
    // w1 fails minWaitInterval (every 2m < 30m)
    // w4 fails minWaitInterval (reminder span 5m < 30m)
    // w5 is already fired -> ignored
    // remaining w2, w3 -> maxWaits 1 keeps w2 (oldest), cancels w3
    expect(
      violatingWaits(waits, { maxWaits: 1, minWaitInterval: 30 * 60_000 }),
    ).toEqual(["w1", "w3", "w4"]);
  });
});

describe("policyLooserErrors (parent -> child inheritance)", () => {
  test("allows equal or stricter policies and rejects looser ones", () => {
    const parent = {
      allowPrompt: ["lead-1", "worker-1"],
      allowFrom: ["lead-1"],
      promptCooldown: 30 * 60_000,
      allowSteer: 2 * 3_600_000,
      maxWaits: 2,
      minWaitInterval: 30 * 60_000,
    };

    expect(policyLooserErrors(parent, parent, "agent-3")).toEqual([]);
    expect(
      policyLooserErrors(
        parent,
        {
          allowPrompt: ["lead-1"],
          allowFrom: [],
          promptCooldown: 60 * 60_000,
          allowSteer: false,
          maxWaits: 0,
          minWaitInterval: 60 * 60_000,
        },
        "agent-3",
      ),
    ).toEqual([]);

    const errs = policyLooserErrors(
      parent,
      {
        allowPrompt: ["lead-1", "other-2"],
        allowFrom: null,
        promptCooldown: 10 * 60_000,
        allowSteer: 30 * 60_000,
        maxWaits: 5,
        minWaitInterval: 5 * 60_000,
      },
      "agent-3",
    );
    expect(errs.length).toBe(6);
  });
});

describe("formatting and prompt tags", () => {
  test("formats durations, badges, prompt section, and update tags", () => {
    expect(formatPolicyDuration(90_000)).toBe("1m30s");
    expect(formatPolicyDuration(1_800_000)).toBe("30m");
    expect(formatCooldownLeft(61_000)).toBe("2m");
    expect(
      policyBadgeText({ promptCooldown: 1_800_000, allowPrompt: ["lead-1"] }),
    ).toBe("policy · 30m →lead-1");
    expect(
      policyCooldownRemaining(
        { promptCooldown: 60_000, allowSteer: 120_000 },
        { lastPromptAt: 1000, lastSteerAt: 1000 },
        31_000,
      ),
    ).toEqual({ promptMs: 30_000, steerMs: 90_000 });

    const section = policyPromptSection({
      promptCooldown: 1_800_000,
      allowSteer: false,
    });
    expect(section).toContain("Communication policy (enforced by ama):");
    expect(section).toContain("Prompt cooldown: 30m");

    const tag = policyUpdateTag({ maxWaits: 1 });
    const full = `${tag}\n\nHello agent`;
    const stripped = stripPolicyUpdate(full);
    expect(stripped.notice).toContain("Max waits: 1");
    expect(stripped.rest).toBe("Hello agent");
  });
});
