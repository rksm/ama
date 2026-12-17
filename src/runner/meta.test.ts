import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isStoredSummary,
  type StoredLine,
  type StoredSummary,
} from "../view/meta.ts";
import {
  changeAgentLabels,
  changeAgentPins,
  changeWorkspaceLabels,
  claimAgentSummary,
  claimWorkspaceLine,
  readAgentMeta,
  readProgress,
  readWorkspace,
  releaseSummaryLease,
  renameSessionLabel,
  setAgentManualStatus,
  setAgentSilence,
  setAgentSummary,
  setWorkspaceLine,
  unsilenceSession,
} from "./meta.ts";
import {
  agentDir,
  type Env,
  type SessionPaths,
  sessionPaths,
} from "./paths.ts";
import {
  type AgentRecord,
  PROTO,
  writeRecord,
  writeWorkspace,
} from "./record.ts";

let root: string;
let paths: SessionPaths;

function makeRecord(
  id: string,
  workspaceId: string,
  closed = false,
): AgentRecord {
  return {
    proto: PROTO,
    rev: 0,
    id,
    session: "test",
    harness: "fake",
    profile: { name: "fake", command: "fake", args: [], env: {} },
    cwd: "/tmp",
    name: id,
    workspace: { id: workspaceId, name: "ws", folder: "/tmp" },
    parent: null,
    createdAt: 1000,
    model: null,
    effort: null,
    permissionMode: null,
    conversation: {
      source: "fake",
      agent: "fake",
      kind: "id",
      value: `conv-${id}`,
      configDir: "/tmp",
    },
    activity: closed ? "closed" : "idle",
    requests: [],
    turns: 1,
    readTurns: 1,
    seq: 2,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: null,
    closed: closed
      ? { at: 2000, by: "request", reason: "closed", turn: false, call: null }
      : null,
  };
}

const sampleSummary = (seq = 2, ranAt = 3000): StoredSummary => ({
  summary: {
    work: "Build meta",
    status: "in_progress",
    next: "Test",
    links: [],
    labels: ["backend"],
  },
  ranAt,
  lastActivity: 2500,
  conversation: "conv-a1",
  stateChangeSeq: seq,
  effort: "low",
  runMs: 200,
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-meta-test-"));
  const env: Env = {
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "runtime"),
  };
  paths = sessionPaths("test", env);
  await mkdir(paths.agents, { recursive: true });
  await mkdir(paths.workspaces, { recursive: true });
  await mkdir(paths.sockets, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function seedAgent(id: string, workspaceId = "w1", closed = false) {
  const dir = agentDir(paths, id);
  await mkdir(dir, { recursive: true });
  await writeRecord(dir, makeRecord(id, workspaceId, closed));
  return dir;
}

async function seedWorkspace(id = "w1") {
  await writeWorkspace(paths.workspaces, {
    id,
    name: "Workspace",
    folder: "/tmp",
    order: 0,
  });
}

describe("runner/meta", () => {
  test("agent labels, pins, status, silence, and summary persist in meta.json", async () => {
    const dir = await seedAgent("a1");
    expect(await readAgentMeta(dir)).toEqual({});

    await changeAgentLabels(paths, "a1", ["urgent", "ama"], []);
    await changeAgentPins(paths, "a1", {
      action: "pin",
      block: "10.0.abc1",
      title: "Steps",
    });
    await setAgentSilence(paths, "a1", { at: 2000, stateChangeSeq: 2 });
    expect(await readAgentMeta(dir)).toEqual({
      labels: ["ama", "urgent"],
      pins: [{ block: "10.0.abc1", name: null, title: "Steps" }],
      silence: { at: 2000, stateChangeSeq: 2 },
    });

    // Manual status clears silence
    await setAgentManualStatus(paths, "a1", "done");
    expect((await readAgentMeta(dir)).silence).toBeUndefined();
    expect((await readAgentMeta(dir)).manualStatus).toBe("done");

    // Summary clears manualStatus
    await setAgentSummary(paths, "a1", sampleSummary());
    const afterSummary = await readAgentMeta(dir);
    expect(afterSummary.manualStatus).toBeUndefined();
    expect(afterSummary.summary?.summary.work).toBe("Build meta");
  });

  test("progress stays with its conversation and repeated summaries keep its time", async () => {
    const dir = await seedAgent("a1");
    const summary = sampleSummary();
    const first = { at: 1000, text: "Built", block: "12.0.abc" };
    const next = { at: 2000, text: "Tested", block: "34.1.def" };
    const save = (value: StoredSummary) => setAgentSummary(paths, "a1", value);
    expect(isStoredSummary({ ...summary, milestone: first })).toBe(true);
    for (const bad of [{ at: 1.5 }, { block: "bad" }, { text: " " }])
      expect(
        isStoredSummary({ ...summary, milestone: { ...first, ...bad } }),
      ).toBe(false);
    await save(summary);
    expect(await readProgress(dir, "conv-a1")).toEqual([]);
    await save({ ...summary, milestone: first });
    await save({ ...summary, milestone: { ...next, text: first.text } });
    expect((await save(summary)).summary?.milestone).toEqual(first);
    await save({ ...summary, milestone: next });
    await save({ ...summary, milestone: first });
    expect((await readAgentMeta(dir)).summary?.milestone).toEqual(next);
    const other = { ...summary, conversation: "/other/session" };
    expect((await save(other)).summary?.milestone).toBeUndefined();
    await save({ ...other, milestone: first });
    expect(await readProgress(dir, other.conversation)).toEqual([first]);
    expect((await save(summary)).summary?.milestone).toEqual(next);
    expect(await readProgress(dir, "conv-a1")).toEqual([next, first]);
  });

  test("a lead and its workers can cite the same block address in different conversations", async () => {
    const dir = await seedAgent("a1");
    const milestone = { at: 1000, block: "12.0.abc", text: "Ship on Friday" };
    const related = { ...milestone, worker: "cloud:review", text: "Confirmed" };
    const teamMilestone = {
      ...milestone,
      at: 2000,
      text: "Build and review passed",
      worker: "local:build",
      related: [related],
    };
    const summary = { ...sampleSummary(), milestone, teamMilestone };
    expect(isStoredSummary(summary)).toBe(true);
    expect(
      isStoredSummary({
        ...summary,
        teamMilestone: { ...teamMilestone, worker: "bad" },
      }),
    ).toBe(false);
    const saved = await setAgentSummary(paths, "a1", summary);
    expect(saved.summary?.milestone).toEqual(teamMilestone);
    expect(saved.summary?.teamMilestone).toBeUndefined();
    await setAgentSummary(paths, "a1", { ...summary, teamMilestone: related });
    expect(await readProgress(dir, "conv-a1")).toEqual([
      teamMilestone,
      milestone,
    ]);
  });

  test("grouping history retains every source and passes one headline per outcome to the next summary", async () => {
    const dir = await seedAgent("a1");
    const summary = sampleSummary();
    const milestone = { at: 1000, block: "12.0.a", text: "Relay delay traced" };
    const teamMilestone = {
      at: 2000,
      block: "12.0.a",
      worker: "lab:tester",
      text: "Relay tests pass",
    };
    await setAgentSummary(paths, "a1", {
      ...summary,
      milestone,
      teamMilestone,
    });
    const keys = ["#12.0.a", "lab:tester#12.0.a"];
    const title = "Relay fix clears delay";
    const outcome = { key: "#12.0.a", title };
    expect(
      isStoredSummary({ ...summary, outcomes: [{ title, keys: [""] }] }),
    ).toBe(false);
    const grouped = await setAgentSummary(paths, "a1", {
      ...summary,
      outcomes: [{ title, keys }],
    });
    expect(grouped.summary?.outcomes).toBeUndefined();
    expect(grouped.summary?.milestone).toEqual({ ...teamMilestone, outcome });
    const claim = await claimAgentSummary(paths, "a1", {
      owner: "one",
      seq: 10,
      conversation: "conv-a1",
      lastActivity: 4000,
    });
    expect(claim).toEqual({
      ok: true,
      progress: [{ ...outcome, title: teamMilestone.text }],
    });
    await setAgentSummary(
      paths,
      "a1",
      {
        ...summary,
        outcomes: [{ title: "Stale", keys: ["#12.0.a", "#99.0.x"] }],
      },
      "one",
    );
    expect(await readProgress(dir, "conv-a1")).toEqual([
      { ...teamMilestone, outcome },
      { ...milestone, outcome },
    ]);
  });

  test("workspace label removal also removes from open agents in that workspace", async () => {
    await seedWorkspace("w1");
    const openDir = await seedAgent("a1", "w1", false);
    const closedDir = await seedAgent("a2", "w1", true);
    await changeAgentLabels(paths, "a1", ["shared", "own"], []);
    await changeAgentLabels(paths, "a2", ["shared"], []);

    const added = await changeWorkspaceLabels(paths, "w1", ["shared"], []);
    expect(added.workspace.labels).toEqual(["shared"]);

    const removed = await changeWorkspaceLabels(paths, "w1", [], ["shared"]);
    expect(removed.workspace.labels).toBeUndefined();
    expect(Object.keys(removed.updatedAgents)).toEqual(["a1"]);
    expect((await readAgentMeta(openDir)).labels).toEqual(["own"]);
    expect((await readAgentMeta(openDir)).removedLabels).toEqual(["shared"]);
    // Closed agent untouched by workspace label remove
    expect((await readAgentMeta(closedDir)).labels).toEqual(["shared"]);
  });

  test("renameSessionLabel updates open agents, closed agents, and workspaces", async () => {
    await seedWorkspace("w1");
    const d1 = await seedAgent("a1", "w1", false);
    const d2 = await seedAgent("a2", "w1", true);
    await changeWorkspaceLabels(paths, "w1", ["old"], []);
    await changeAgentLabels(paths, "a1", ["old"], []);
    await setAgentSummary(paths, "a2", sampleSummary());
    await changeAgentLabels(paths, "a2", [], ["old"]); // in removedLabels

    const res = await renameSessionLabel(paths, "old", "fresh");
    expect(res.changed).toBe(2); // w1 + a1 (a2 only had it in removedLabels)
    expect((await readWorkspace(paths.workspaces, "w1"))?.labels).toEqual([
      "fresh",
    ]);
    expect((await readAgentMeta(d1)).labels).toEqual(["fresh"]);
    expect((await readAgentMeta(d2)).removedLabels).toEqual(["fresh"]);

    // Renaming AI label inside closed agent's summary
    const resAi = await renameSessionLabel(paths, "backend", null);
    expect(resAi.changed).toBe(1);
    expect((await readAgentMeta(d2)).summary?.summary.labels).toEqual([]);
  });

  test("unsilenceSession clears silences across agents", async () => {
    const d1 = await seedAgent("a1");
    const d2 = await seedAgent("a2");
    await setAgentSilence(paths, "a1", { at: 1000, stateChangeSeq: 2 });

    const res = await unsilenceSession(paths);
    expect(res.cleared).toEqual(["a1"]);
    expect((await readAgentMeta(d1)).silence).toBeUndefined();
    expect((await readAgentMeta(d2)).silence).toBeUndefined();
  });

  test("agent summary leases coordinate across dashboards and respect force and expiry", async () => {
    await seedAgent("a1");
    const first = await claimAgentSummary(paths, "a1", {
      owner: "dash-a",
      seq: 2,
      conversation: "conv-a1",
      lastActivity: 2500,
      now: 10_000,
      ttlMs: 60_000,
    });
    expect(first).toEqual({ ok: true });

    // Second dashboard sees busy
    const second = await claimAgentSummary(paths, "a1", {
      owner: "dash-b",
      seq: 2,
      conversation: "conv-a1",
      lastActivity: 2500,
      now: 20_000,
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("busy");

    // Force bypasses lease
    const forced = await claimAgentSummary(paths, "a1", {
      owner: "dash-b",
      seq: 2,
      conversation: "conv-a1",
      lastActivity: 2500,
      force: true,
      now: 20_000,
    });
    expect(forced).toEqual({ ok: true });

    // Writing summary releases lease and marks agent current
    await setAgentSummary(paths, "a1", sampleSummary(2, 25_000), "dash-b");
    const afterWrite = await claimAgentSummary(paths, "a1", {
      owner: "dash-a",
      seq: 2,
      conversation: "conv-a1",
      lastActivity: 2500,
      now: 26_000,
    });
    expect(afterWrite.ok).toBe(false);
    if (!afterWrite.ok) expect(afterWrite.reason).toBe("current");

    // Newer seq can claim again; expiry also allows takeover
    const nextTurn = await claimAgentSummary(paths, "a1", {
      owner: "dash-a",
      seq: 3,
      conversation: "conv-a1",
      lastActivity: 3000,
      now: 30_000,
      ttlMs: 5_000,
    });
    expect(nextTurn).toEqual({ ok: true });

    const afterExpiry = await claimAgentSummary(paths, "a1", {
      owner: "dash-b",
      seq: 3,
      conversation: "conv-a1",
      lastActivity: 3000,
      now: 36_000,
    });
    expect(afterExpiry).toEqual({ ok: true });
    await releaseSummaryLease(paths, "agent", "a1", "dash-b");
  });

  test("workspace line leases coordinate across dashboards", async () => {
    await seedWorkspace("w1");
    const c1 = await claimWorkspaceLine(paths, "w1", {
      owner: "dash-a",
      latestAgentRanAt: 1000,
      now: 5000,
    });
    expect(c1).toEqual({ ok: true });

    const c2 = await claimWorkspaceLine(paths, "w1", {
      owner: "dash-b",
      latestAgentRanAt: 1000,
      now: 6000,
    });
    expect(c2.ok).toBe(false);
    if (!c2.ok) expect(c2.reason).toBe("busy");

    const line: StoredLine = {
      line: "All green",
      ranAt: 7000,
      effort: "low",
      runMs: 100,
    };
    await setWorkspaceLine(paths, "w1", line, "dash-a");

    const c3 = await claimWorkspaceLine(paths, "w1", {
      owner: "dash-b",
      latestAgentRanAt: 1000,
      now: 8000,
    });
    expect(c3.ok).toBe(false);
    if (!c3.ok) expect(c3.reason).toBe("current");
  });
});
