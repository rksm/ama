import { describe, expect, test } from "bun:test";
import {
  type AgentMeta,
  applyAgentLabels,
  applyAgentPins,
  applyAgentSummary,
  applyManualStatus,
  applySilence,
  applyWorkspaceLabels,
  clearSilence,
  isEmptyMeta,
  isSummaryCurrent,
  mergeMissingAgentMeta,
  mergeMissingWorkspaceMeta,
  normalizeAgentMeta,
  renameLabelInMeta,
  renameLabelInWorkspace,
  type StoredLine,
  type StoredSummary,
} from "./meta.ts";

const sampleSummary = (
  overrides: Partial<StoredSummary> = {},
): StoredSummary => ({
  summary: {
    work: "Fix auth",
    status: "in_progress",
    next: "Run tests",
    links: [],
    labels: ["backend"],
  },
  ranAt: 1000,
  lastActivity: 900,
  conversation: "conv-1",
  stateChangeSeq: 3,
  effort: "low",
  runMs: 500,
  ...overrides,
});

describe("view/meta", () => {
  test("normalizeAgentMeta validates and drops bad fields without losing valid ones", () => {
    const raw = {
      labels: ["zebra", "alpha", "alpha"],
      removedLabels: ["bad label!"],
      summary: sampleSummary(),
      manualStatus: "done",
      silence: { at: 500, stateChangeSeq: 2 },
      pins: [{ block: "100.0.abc123", name: "Todo" }],
    };
    const meta = normalizeAgentMeta(raw);
    expect(meta.labels).toEqual(["alpha", "zebra"]);
    expect(meta.removedLabels).toBeUndefined();
    expect(meta.summary?.summary.work).toBe("Fix auth");
    expect(meta.manualStatus).toBe("done");
    expect(meta.silence).toEqual({ at: 500, stateChangeSeq: 2 });
    expect(meta.pins).toEqual([{ block: "100.0.abc123", name: "Todo" }]);
    expect(isEmptyMeta(meta)).toBe(false);
    expect(isEmptyMeta(normalizeAgentMeta({}))).toBe(true);
    expect(isEmptyMeta(normalizeAgentMeta("not an object"))).toBe(true);
  });

  test("applyAgentLabels tracks added labels and removed AI suppression", () => {
    let meta: AgentMeta = {};
    meta = applyAgentLabels(meta, ["urgent", "ama"], []);
    expect(meta).toEqual({ labels: ["ama", "urgent"] });

    meta = applyAgentLabels(meta, [], ["urgent", "backend"]);
    expect(meta).toEqual({
      labels: ["ama"],
      removedLabels: ["backend", "urgent"],
    });

    // Re-adding removes from removedLabels
    meta = applyAgentLabels(meta, ["backend"], []);
    expect(meta).toEqual({
      labels: ["ama", "backend"],
      removedLabels: ["urgent"],
    });
  });

  test("applyWorkspaceLabels adds, removes, and returns undefined when empty", () => {
    const added = applyWorkspaceLabels(undefined, ["infra", "urgent"], []);
    expect(added).toEqual(["infra", "urgent"]);
    expect(
      applyWorkspaceLabels(added, [], ["infra", "urgent"]),
    ).toBeUndefined();
  });

  test("summary clears manualStatus, manualStatus clears silence", () => {
    let meta: AgentMeta = {};
    meta = applySilence(meta, { at: 1000, stateChangeSeq: 2 });
    expect(meta.silence).toEqual({ at: 1000, stateChangeSeq: 2 });

    meta = applyManualStatus(meta, "done");
    expect(meta.manualStatus).toBe("done");
    expect(meta.silence).toBeUndefined();

    meta = applySilence(meta, { at: 1200, stateChangeSeq: 3 });
    meta = applyAgentSummary(meta, sampleSummary());
    expect(meta.manualStatus).toBeUndefined();
    expect(meta.silence).toEqual({ at: 1200, stateChangeSeq: 3 });
    expect(meta.summary?.summary.work).toBe("Fix auth");

    meta = clearSilence(meta);
    expect(meta.silence).toBeUndefined();
  });

  test("applyAgentPins pins, renames, and unpins", () => {
    let meta: AgentMeta = {};
    meta = applyAgentPins(meta, {
      action: "pin",
      block: "10.0.abc1",
      title: "First",
    });
    expect(meta.pins).toEqual([
      { block: "10.0.abc1", name: null, title: "First" },
    ]);
    meta = applyAgentPins(meta, {
      action: "rename",
      block: "10.0.abc1",
      name: "Plan",
    });
    expect(meta.pins?.[0]?.name).toBe("Plan");
    meta = applyAgentPins(meta, { action: "unpin", block: "10.0.abc1" });
    expect(meta.pins).toBeUndefined();
  });

  test("renameLabelInMeta updates labels, removedLabels, and summary AI labels", () => {
    const meta: AgentMeta = {
      labels: ["old", "keep"],
      removedLabels: ["old"],
      summary: sampleSummary({
        summary: {
          work: "w",
          status: "done",
          next: "n",
          links: [],
          labels: ["old", "ai"],
        },
      }),
    };
    const renamed = renameLabelInMeta(meta, "old", "new");
    expect(renamed.changed).toBe(true);
    expect(renamed.updated).toBe(true);
    expect(renamed.meta.labels).toEqual(["keep", "new"]);
    expect(renamed.meta.removedLabels).toEqual(["new"]);
    expect(renamed.meta.summary?.summary.labels).toEqual(["ai", "new"]);

    // Only removedLabels match -> updated=true, changed=false
    const onlyRemoved = renameLabelInMeta(
      { removedLabels: ["ghost"] },
      "ghost",
      null,
    );
    expect(onlyRemoved.updated).toBe(true);
    expect(onlyRemoved.changed).toBe(false);
    expect(onlyRemoved.meta.removedLabels).toBeUndefined();

    // Workspace rename/remove
    expect(renameLabelInWorkspace(["a", "b"], "a", "c")).toEqual({
      labels: ["b", "c"],
      changed: true,
    });
    expect(renameLabelInWorkspace(["a"], "a", null)).toEqual({
      labels: undefined,
      changed: true,
    });
  });

  test("mergeMissingAgentMeta and mergeMissingWorkspaceMeta preserve existing fields", () => {
    const merged = mergeMissingAgentMeta(
      { labels: ["machine"] },
      { labels: ["old"], manualStatus: "done" },
    );
    expect(merged.changed).toBe(true);
    expect(merged.meta).toEqual({ labels: ["machine"], manualStatus: "done" });

    const line: StoredLine = { line: "ws", ranAt: 10, effort: "low", runMs: 5 };
    const ws = mergeMissingWorkspaceMeta(
      { labels: ["keep"] },
      { labels: ["old"], line },
    );
    expect(ws.changed).toBe(true);
    expect(ws.meta).toEqual({ labels: ["keep"], line });
  });

  test("isSummaryCurrent matches seq, conversation, and lastActivity", () => {
    const s = sampleSummary({
      stateChangeSeq: 4,
      conversation: "c1",
      lastActivity: 1000,
    });
    expect(isSummaryCurrent(s, 4, "c1", 1000)).toBe(true);
    expect(isSummaryCurrent(s, 4, "c1", 900)).toBe(true);
    expect(isSummaryCurrent(s, 4, "c1", 1001)).toBe(false);
    expect(isSummaryCurrent(s, 5, "c1", 1000)).toBe(false);
    expect(isSummaryCurrent(s, 4, "c2", 1000)).toBe(false);
    expect(isSummaryCurrent(undefined, 4, "c1", 1000)).toBe(false);
  });
});
