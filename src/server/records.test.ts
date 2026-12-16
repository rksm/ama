import { expect, test } from "bun:test";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PendingQuestion } from "../conversation/question.ts";
import {
  type AgentRecord,
  type AgentRequest,
  PROTO,
  type Workspace,
} from "../runner/record.ts";
import { groupDigests, groupOf, rowTag } from "../view/table.ts";
import { type ClosedEntry, ClosedList } from "./closed.ts";
import { agentOf, followMachine, machineSnapshot } from "./records.ts";
import { Store, type StoredSummary, summaryKey } from "./state.ts";

function record(id: string, fields: Partial<AgentRecord> = {}): AgentRecord {
  return {
    proto: PROTO,
    rev: 1,
    id,
    session: "s1",
    harness: "fake",
    profile: { name: "test", command: "fake", args: [], env: {} },
    cwd: "/work",
    name: `agent ${id}`,
    workspace: { id: "w1", name: "one", folder: "/work" },
    parent: null,
    createdAt: 1000,
    model: null,
    effort: null,
    permissionMode: null,
    conversation: null,
    activity: "idle",
    requests: [],
    turns: 0,
    readTurns: 0,
    seq: 3,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: null,
    closed: null,
    ...fields,
  };
}

const conversation = (value: string) => ({
  source: "ama:fake",
  agent: "fake",
  kind: "id" as const,
  value,
  configDir: "",
});

const request = { id: "r1" } as AgentRequest;

const workspace = (id: string, order: number): Workspace => ({
  id,
  name: `space ${id}`,
  folder: "/work",
  order,
});

const byId = <T extends { id: string }>(list: T[]) =>
  new Map(list.map((item) => [item.id, item]));

test("a record's status follows BRIEF.org's Status and unread", () => {
  const status = (fields: Partial<AgentRecord>) =>
    agentOf(record("a1", fields)).status;
  expect(status({ activity: "working", requests: [request] })).toBe("blocked");
  expect(status({ activity: "idle", requests: [request] })).toBe("blocked");
  expect(status({ activity: "starting" })).toBe("working");
  expect(status({ activity: "working", turns: 2 })).toBe("working");
  expect(status({ activity: "idle", turns: 2, readTurns: 1 })).toBe("idle");
  expect(status({ activity: "idle", turns: 2, readTurns: 2 })).toBe("idle");
  // Unread is an idle agent with a turn that nobody has read.
  const unread = (fields: Partial<AgentRecord>) =>
    agentOf(record("a1", fields)).unread;
  expect(unread({ activity: "idle", turns: 2, readTurns: 1 })).toBe(true);
  expect(unread({ activity: "idle", turns: 2, readTurns: 2 })).toBe(false);
  expect(unread({ activity: "working", turns: 2, readTurns: 1 })).toBe(false);
  expect(
    unread({ activity: "idle", turns: 2, readTurns: 1, requests: [request] }),
  ).toBe(false);
});

test("a record becomes the agent that the view knows, under the record's names", () => {
  const agent = agentOf(
    record("a1", {
      seq: 7,
      parent: "a0",
      conversation: conversation("c1"),
      requests: [request],
      turns: 2,
      readTurns: 1,
      notes: [{ at: 5, text: "declined" }],
    }),
  );
  expect(agent).toMatchObject({
    id: "a1",
    workspaceId: "w1",
    harness: "fake",
    name: "agent a1",
    cwd: "/work",
    seq: 7,
    conversation: { agent: "fake", value: "c1" },
    runner: {
      requests: [request],
      queue: [],
      turns: 2,
      readTurns: 1,
      parent: "a0",
      profile: "test",
      notes: [{ at: 5, text: "declined" }],
      closed: null,
    },
  });
  expect(agentOf(record("a2")).conversation).toBeUndefined();
  // The MCP servers that need a sign-in or failed, for the agent's badge.
  expect(agentOf(record("a2")).runner).not.toHaveProperty("mcpIssues");
  const issues = [{ name: "docs", status: "needs-auth" as const }];
  expect(agentOf(record("a3", { mcpIssues: issues })).runner.mcpIssues).toEqual(
    issues,
  );
});

test("the snapshot orders agents by workspace and start, and lists the workspaces in use", () => {
  const snapshot = machineSnapshot(
    byId([
      record("late", { createdAt: 3000 }),
      record("early", { createdAt: 2000 }),
      record("first", {
        workspace: { id: "w2", name: "two", folder: "/" },
      }),
      record("gone", {
        workspace: { id: "w3", name: "three", folder: "/" },
        closed: { at: 1, by: "request", reason: "", turn: false, call: null },
      }),
    ]),
    byId([workspace("w1", 2), workspace("w2", 1), workspace("w3", 0)]),
  );
  expect(snapshot.agents.map((a) => a.id)).toEqual(["first", "early", "late"]);
  // w3 has no open agent.
  expect(snapshot.workspaces).toEqual([
    { id: "w2", label: "space w2", number: 1, folder: "/work" },
    { id: "w1", label: "space w1", number: 2, folder: "/work" },
  ]);
});

function storeWith(records: AgentRecord[]): Store {
  const store = new Store([{ id: "box", label: "box" }]);
  store.applySnapshot(
    "box",
    machineSnapshot(byId(records), byId([workspace("w1", 1)])),
  );
  return store;
}

const shown = (store: Store) =>
  store.state().targets[0]?.agents.map((a) => a.record.id);

test("an agent with a parent is a sub-agent, which shows only with the switch", () => {
  const store = storeWith([record("a1"), record("a2", { parent: "a1" })]);
  expect(shown(store)).toEqual(["a1"]);
  store.setSettings({ showSubAgents: true });
  expect(shown(store)).toEqual(["a1", "a2"]);
});

test("labels, silences, and statuses hang on the agent's ID, also in another conversation", () => {
  const store = storeWith([record("a1", { conversation: conversation("c1") })]);
  const view = store.agent("box", "a1");
  if (!view) throw new Error("no agent");
  const key = summaryKey("box", view.record);
  expect(key).toBe("box a1");
  store.changeLabels(key, ["mine"], []);
  store.setManualStatus(key, "done");
  store.applySnapshot(
    "box",
    machineSnapshot(
      byId([record("a1", { conversation: conversation("c2") })]),
      byId([workspace("w1", 1)]),
    ),
  );
  expect(store.agent("box", "a1")).toMatchObject({
    labels: ["mine"],
    manualStatus: "done",
  });
});

test("a summary of another conversation than the agent's counts as none", () => {
  const records = (value: string) =>
    machineSnapshot(
      byId([record("a1", { conversation: conversation(value) })]),
      byId([workspace("w1", 1)]),
    );
  const store = new Store([{ id: "box", label: "box" }]);
  store.applySnapshot("box", records("c1"));
  const summary: StoredSummary = {
    summary: { work: "w", status: "done", next: "n", links: [], files: [] },
    ranAt: 1,
    lastActivity: null,
    conversation: "c1",
    stateChangeSeq: 3,
    effort: "low",
    runMs: 1,
  };
  store.setSummary("box a1", summary);
  expect(store.agent("box", "a1")?.summary).toEqual(summary);
  store.applySnapshot("box", records("c2"));
  expect(store.agent("box", "a1")?.summary).toBeNull();
});

test("a read of another conversation than the agent's is dropped", () => {
  const store = storeWith([record("a1", { conversation: conversation("c2") })]);
  const old = agentOf(record("a1", { conversation: conversation("c1") }));
  store.addActivity("box", old, 5000);
  expect(store.agent("box", "a1")?.lastActivity).toBeNull();
  const now = agentOf(record("a1", { conversation: conversation("c2") }));
  store.addActivity("box", now, 5000);
  expect(store.agent("box", "a1")?.lastActivity).toBe(5000);
});

test("the row of an agent whose runner is older than the dashboard offers Restart", () => {
  const holder = { pid: 6, proto: 1, version: "old", startedAt: 1 };
  const run = { pid: 7, version: "old", startedAt: 1, bootId: "b", holder };
  const store = storeWith([
    record("a1", { proto: PROTO - 1, run }),
    record("a2", { run }),
    // A runner from before the holder, and one whose holder is too old.
    record("a3", { run: { ...run, holder: undefined } }),
    record("a4", { run, needsRestart: "its holder is older" }),
  ]);
  expect(store.agent("box", "a1")?.restart).toBe(
    `Its runner is older than the dashboard: protocol ${PROTO - 1}, not ${PROTO}.`,
  );
  expect(store.agent("box", "a2")?.restart).toBeNull();
  expect(store.agent("box", "a3")?.restart).toBe(
    "A code change needs a Restart: its runner has no holder, so no code change reaches it.",
  );
  expect(store.agent("box", "a4")?.restart).toBe(
    "A code change needs a Restart: its holder is older.",
  );
  // A refusal of the runner of now says more.
  const a1 = store.agent("box", "a1")?.record;
  if (!a1) throw new Error("no agent");
  store.offerRestart("box", a1, "Its runner is too old for an action.");
  expect(store.agent("box", "a1")?.restart).toBe(
    "Its runner is too old for an action.",
  );
});

test("a dashboard that learns of a close after its restart keeps the agent's silence for a resume", () => {
  const store = storeWith([record("a1", { seq: 3 })]);
  const view = store.agent("box", "a1");
  if (!view) throw new Error("no agent");
  store.silence("box a1", view);
  const restarted = new Store([{ id: "box", label: "box" }], store.saved());
  // The close raised the record's count, as each close does.
  const closed = record("a1", {
    seq: 4,
    activity: "closed",
    closed: { at: 5, by: "request", reason: "", turn: false, call: null },
  });
  restarted.recordClosedRunner("box", agentOf(closed), "one");
  expect(restarted.silenceOf("box a1")).toBeDefined();
});

test("an agent that another dashboard forgets while the closed list loads stays forgotten", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-records-"));
  const closed = record("a1", {
    activity: "closed",
    closed: {
      at: Date.now(),
      by: "request",
      reason: "",
      turn: false,
      call: null,
    },
  });
  const snapshot = {
    type: "snapshot",
    proto: PROTO,
    session: "s1",
    agents: [],
    workspaces: [],
  };
  // The watch reports the forget while ama agent closed still runs, and the
  // listing then still names the agent.
  await writeFile(
    join(dir, "ama"),
    `#!/bin/sh
case "$2" in
  watch) echo '${JSON.stringify(snapshot)}'; sleep 0.2
    echo '{"type":"agent-gone","id":"a1"}'; exec cat >/dev/null ;;
  closed) sleep 0.5
    echo '${JSON.stringify({ group: groupOf("a1"), rows: [closed] })}'
    echo '{"end":true}' ;;
esac
`,
  );
  await chmod(join(dir, "ama"), 0o755);
  const list = new ClosedList([]);
  const store = new Store([{ id: "box", label: "box" }], undefined, list);
  const target = {
    id: "box",
    label: "box",
    session: "s1",
    ssh: ["env", `PATH=${dir}`],
  };
  const client = followMachine(target, store, list, { retryMs: 1_000 });
  await Bun.sleep(1_000);
  client.stop();
  expect(list.ofMachine("box")).toEqual([]);
  await rm(dir, { recursive: true });
});

test("a closed agent's entry names its workspace as the workspace's file does now", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-records-"));
  // The record names the workspace "one", which was renamed since.
  const closed = record("a1", {
    activity: "closed",
    closed: {
      at: Date.now(),
      by: "request",
      reason: "",
      turn: false,
      call: null,
    },
  });
  const snapshot = {
    type: "snapshot",
    proto: PROTO,
    session: "s1",
    agents: [],
    workspaces: [{ ...workspace("w1", 1), name: "renamed" }],
  };
  await writeFile(
    join(dir, "ama"),
    `#!/bin/sh
case "$2" in
  watch) echo '${JSON.stringify(snapshot)}'; exec cat >/dev/null ;;
  closed) sleep 0.2
    echo '${JSON.stringify({ group: groupOf("a1"), rows: [closed] })}'
    echo '{"end":true}' ;;
esac
`,
  );
  await chmod(join(dir, "ama"), 0o755);
  const list = new ClosedList([]);
  const store = new Store([{ id: "box", label: "box" }], undefined, list);
  const target = {
    id: "box",
    label: "box",
    session: "s1",
    ssh: ["env", `PATH=${dir}`],
  };
  const client = followMachine(target, store, list, { retryMs: 1_000 });
  for (let i = 0; i < 100 && list.ofMachine("box").length === 0; i++) {
    await Bun.sleep(50);
  }
  client.stop();
  expect(list.ofMachine("box").map((e) => e.workspaceLabel)).toEqual([
    "renamed",
  ]);
  await rm(dir, { recursive: true });
});

function closedRecord(id: string, closedAt: number): AgentRecord {
  return record(id, {
    activity: "closed",
    closed: {
      at: closedAt,
      by: "request",
      reason: "done",
      turn: false,
      call: null,
    },
  });
}

function pickDistinctIds(count: number): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let i = 1; ids.length < count; i++) {
    const id = `sync-${i}`;
    const g = groupOf(id);
    if (seen.has(g)) continue;
    seen.add(g);
    ids.push(id);
  }
  return ids;
}

function closedEntry(rec: AgentRecord, tag?: string): ClosedEntry {
  return {
    closedAt: rec.closed?.at ?? 1_000,
    target: "box",
    machine: "box",
    record: agentOf(rec),
    workspaceLabel: "one",
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
    ...(tag !== undefined && { tag }),
  };
}

async function waitForFile(path: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await stat(path).catch(() => null)) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

const emptySnapshot = {
  type: "snapshot",
  proto: PROTO,
  session: "s1",
  agents: [],
  workspaces: [],
};

test("syncClosed with an unchanged list calls neither recordClosed nor forget", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-sync-same-"));
  const [a, b] = pickDistinctIds(2) as [string, string];
  const recA = closedRecord(a, 2_000);
  const recB = closedRecord(b, 3_000);
  const stdinFile = join(dir, "stdin.json");
  const doneFile = join(dir, "done");
  await writeFile(
    join(dir, "ama"),
    `#!/bin/sh
case "$2" in
  watch) echo '${JSON.stringify(emptySnapshot)}'; exec cat >/dev/null ;;
  closed)
    cat > '${stdinFile}'
    echo '{"end":true}'
    touch '${doneFile}' ;;
esac
`,
  );
  await chmod(join(dir, "ama"), 0o755);

  let saves = 0;
  const list = new ClosedList(
    [closedEntry(recA, rowTag(recA)), closedEntry(recB, rowTag(recB))],
    () => saves++,
  );
  const store = new Store([{ id: "box", label: "box" }], undefined, list);
  const recorded: string[] = [];
  const origRecord = store.recordClosedRunner.bind(store);
  store.recordClosedRunner = (...args) => {
    recorded.push(args[1].id);
    return origRecord(...args);
  };
  const forgotten: string[] = [];
  const origForget = list.forget.bind(list);
  list.forget = (...args) => {
    forgotten.push(args[1]);
    return origForget(...args);
  };

  const client = followMachine(
    {
      id: "box",
      label: "box",
      session: "s1",
      ssh: ["env", `PATH=${dir}:${process.env.PATH ?? ""}`],
    },
    store,
    list,
    { retryMs: 1_000 },
  );
  try {
    await waitForFile(doneFile);
    await Bun.sleep(50);
    expect(JSON.parse(await readFile(stdinFile, "utf8"))).toEqual({
      groups: groupDigests([
        [a, rowTag(recA)],
        [b, rowTag(recB)],
      ]),
    });
    expect(recorded).toEqual([]);
    expect(forgotten).toEqual([]);
    expect(saves).toBe(0);
    expect(
      list
        .ofMachine("box")
        .map((e) => e.record.id)
        .sort(),
    ).toEqual([a, b].sort());
  } finally {
    client.stop();
    await rm(dir, { recursive: true });
  }
});

test("syncClosed applies a missed close and a forget in two groups, leaving other groups untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-sync-diff-"));
  const [kept, forgottenId, missed, untagged] = pickDistinctIds(4) as [
    string,
    string,
    string,
    string,
  ];
  const recKept = closedRecord(kept, 1_000);
  const recForgotten = closedRecord(forgottenId, 2_000);
  const recMissed = closedRecord(missed, 3_000);
  const recUntagged = closedRecord(untagged, 4_000);
  const stdinFile = join(dir, "stdin.json");
  const doneFile = join(dir, "done");
  await writeFile(
    join(dir, "ama"),
    `#!/bin/sh
case "$2" in
  watch) echo '${JSON.stringify(emptySnapshot)}'; exec cat >/dev/null ;;
  closed)
    cat > '${stdinFile}'
    echo '${JSON.stringify({ group: groupOf(forgottenId), rows: [] })}'
    echo '${JSON.stringify({ group: groupOf(missed), rows: [recMissed] })}'
    echo '${JSON.stringify({ group: groupOf(untagged), rows: [recUntagged] })}'
    echo '{"end":true}'
    touch '${doneFile}' ;;
esac
`,
  );
  await chmod(join(dir, "ama"), 0o755);

  const list = new ClosedList([
    closedEntry(recKept, rowTag(recKept)),
    closedEntry(recForgotten, rowTag(recForgotten)),
    // Simulates an entry from an older closed.json without a tag.
    closedEntry(recUntagged),
  ]);
  const store = new Store([{ id: "box", label: "box" }], undefined, list);
  const recorded: string[] = [];
  const origRecord = store.recordClosedRunner.bind(store);
  store.recordClosedRunner = (...args) => {
    recorded.push(args[1].id);
    return origRecord(...args);
  };

  const client = followMachine(
    {
      id: "box",
      label: "box",
      session: "s1",
      ssh: ["env", `PATH=${dir}:${process.env.PATH ?? ""}`],
    },
    store,
    list,
    { retryMs: 1_000 },
  );
  try {
    await waitForFile(doneFile);
    for (let i = 0; i < 100 && !list.find("box", missed); i++) {
      await Bun.sleep(20);
    }
    expect(JSON.parse(await readFile(stdinFile, "utf8"))).toEqual({
      groups: groupDigests([
        [kept, rowTag(recKept)],
        [forgottenId, rowTag(recForgotten)],
        [untagged, ""],
      ]),
    });
    expect(
      list
        .ofMachine("box")
        .map((e) => e.record.id)
        .sort(),
    ).toEqual([kept, missed, untagged].sort());
    expect(list.find("box", forgottenId)).toBeUndefined();
    expect(list.find("box", missed)?.tag).toBe(rowTag(recMissed));
    expect(list.find("box", untagged)?.tag).toBe(rowTag(recUntagged));
    // The unchanged group was never re-recorded.
    expect(recorded.sort()).toEqual([missed, untagged].sort());
  } finally {
    client.stop();
    await rm(dir, { recursive: true });
  }
});

test("syncClosed ignores a cut-off --groups answer without an end line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-sync-cutoff-"));
  const [kept, missed] = pickDistinctIds(2) as [string, string];
  const recKept = closedRecord(kept, 1_000);
  const recMissed = closedRecord(missed, 2_000);
  const doneFile = join(dir, "done");
  await writeFile(
    join(dir, "ama"),
    `#!/bin/sh
case "$2" in
  watch) echo '${JSON.stringify(emptySnapshot)}'; exec cat >/dev/null ;;
  closed)
    echo '${JSON.stringify({ group: groupOf(kept), rows: [] })}'
    echo '${JSON.stringify({ group: groupOf(missed), rows: [recMissed] })}'
    touch '${doneFile}' ;;
esac
`,
  );
  await chmod(join(dir, "ama"), 0o755);

  let saves = 0;
  const list = new ClosedList(
    [closedEntry(recKept, rowTag(recKept))],
    () => saves++,
  );
  const store = new Store([{ id: "box", label: "box" }], undefined, list);
  const client = followMachine(
    {
      id: "box",
      label: "box",
      session: "s1",
      ssh: ["env", `PATH=${dir}:${process.env.PATH ?? ""}`],
    },
    store,
    list,
    { retryMs: 1_000 },
  );
  try {
    await waitForFile(doneFile);
    await Bun.sleep(50);
    expect(list.ofMachine("box").map((e) => e.record.id)).toEqual([kept]);
    expect(saves).toBe(0);
  } finally {
    client.stop();
    await rm(dir, { recursive: true });
  }
});

test("syncClosed falls back to plain ama agent closed on an older machine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-sync-fallback-"));
  const [kept, goneId, missed] = pickDistinctIds(3) as [string, string, string];
  const recKept = closedRecord(kept, 1_000);
  const recGone = closedRecord(goneId, 2_000);
  const recMissed = closedRecord(missed, 3_000);
  const callsFile = join(dir, "calls.log");
  const doneFile = join(dir, "done");
  await writeFile(
    join(dir, "ama"),
    `#!/bin/sh
case "$2" in
  watch) echo '${JSON.stringify(emptySnapshot)}'; exec cat >/dev/null ;;
  closed)
    echo "$*" >> '${callsFile}'
    if [ "$3" = "--groups" ]; then
      echo "ama: Unknown option '--groups'" >&2
      exit 2
    fi
    echo '${JSON.stringify(recKept)}'
    echo '${JSON.stringify(recMissed)}'
    touch '${doneFile}' ;;
esac
`,
  );
  await chmod(join(dir, "ama"), 0o755);

  const list = new ClosedList([
    closedEntry(recKept, rowTag(recKept)),
    closedEntry(recGone, rowTag(recGone)),
  ]);
  const store = new Store([{ id: "box", label: "box" }], undefined, list);
  const client = followMachine(
    {
      id: "box",
      label: "box",
      session: "s1",
      ssh: ["env", `PATH=${dir}:${process.env.PATH ?? ""}`],
    },
    store,
    list,
    { retryMs: 1_000 },
  );
  try {
    await waitForFile(doneFile);
    for (let i = 0; i < 100 && !list.find("box", missed); i++) {
      await Bun.sleep(20);
    }
    expect(
      list
        .ofMachine("box")
        .map((e) => e.record.id)
        .sort(),
    ).toEqual([kept, missed].sort());
    expect(list.find("box", goneId)).toBeUndefined();
    expect(list.find("box", missed)?.tag).toBe(rowTag(recMissed));
    const calls = (await readFile(callsFile, "utf8")).trim().split("\n");
    expect(calls).toEqual([
      "agent closed --groups --session s1",
      "agent closed --session s1",
    ]);
  } finally {
    client.stop();
    await rm(dir, { recursive: true });
  }
});

test("a machine's feed gives the store each agent's facts while they fit its conversation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-feed-"));
  const a1 = record("a1", { conversation: conversation("c1") });
  const { handled: _, ...row } = a1;
  const facts = {
    lastActivity: "2026-12-16T10:00:00.000Z",
    model: { model: "m1", effort: null },
    tasks: { list: [], background: [] },
    conversation: "c1",
  };
  const lines = [
    { type: "hello", proto: PROTO, feed: 1, session: "s1" },
    { type: "group", table: "agents", group: groupOf("a1"), rows: { a1: row } },
    { type: "ready", tables: ["agents", "workspaces", "unreadable"] },
    {
      type: "group",
      table: "facts",
      group: groupOf("a1"),
      rows: { a1: facts },
    },
    { type: "ready", tables: ["facts"] },
  ];
  const later = [
    {
      type: "set",
      table: "facts",
      key: "a1",
      fields: { lastActivity: "2026-12-16T10:05:00.000Z" },
      unset: [],
    },
    // Facts of another conversation wait for the agent to hold it.
    {
      type: "set",
      table: "facts",
      key: "a1",
      fields: { lastActivity: "2026-12-16T11:00:00.000Z", conversation: "c2" },
      unset: [],
    },
  ];
  const echo = (list: unknown[]) =>
    list.map((l) => `echo '${JSON.stringify(l)}'`).join("\n");
  await writeFile(
    join(dir, "ama"),
    `#!/bin/sh
case "$2" in
  feed) read have
${echo(lines)}
    sleep 0.3
${echo(later)}
    exec cat >/dev/null ;;
  closed) echo '{"end":true}' ;;
esac
`,
  );
  await chmod(join(dir, "ama"), 0o755);
  const list = new ClosedList([]);
  const store = new Store([{ id: "box", label: "box" }], undefined, list);
  const target = {
    id: "box",
    label: "box",
    session: "s1",
    ssh: ["env", `PATH=${dir}:${process.env.PATH ?? ""}`],
  };
  const client = followMachine(target, store, list, { retryMs: 1_000 });
  const view = () => store.agent("box", "a1");
  for (let i = 0; i < 100 && !view()?.lastActivity; i++) await Bun.sleep(20);
  expect(view()).toMatchObject({
    lastActivity: Date.parse("2026-12-16T10:00:00.000Z"),
    tasks: { list: [], background: [] },
  });
  await Bun.sleep(500);
  expect(view()?.lastActivity).toBe(Date.parse("2026-12-16T10:05:00.000Z"));
  client.stop();
  await rm(dir, { recursive: true });
});

test("a runner's agent takes its request, context, and model from its record", () => {
  const question: PendingQuestion = {
    agent: "claude",
    callId: "toolu_1",
    tool: "AskUserQuestion",
    questions: [
      {
        id: "Ship it?",
        header: "Ship",
        question: "Ship it?",
        options: [{ label: "Yes", description: "", preview: "" }],
        multiSelect: false,
        other: true,
      },
    ],
  };
  const make = (seq: number, requests: AgentRequest[]) =>
    record("a1", {
      harness: "claude",
      activity: "working",
      seq,
      requests,
      model: "claude-haiku-5-5",
      effort: null,
      context: { tokens: 1_000, window: 200_000 },
    });
  const store = storeWith([
    make(1, [
      {
        id: "r1",
        harnessId: "h1",
        kind: "choice",
        question,
        endsAt: null,
        endsWithPrompt: false,
      },
    ]),
  ]);
  const a1 = store.agent("box", "a1")?.record;
  if (!a1) throw new Error("no agent");
  store.setModel("box", a1, { model: "claude-opus-5-5", effort: "high" });
  const view = store.agent("box", "a1");
  expect(view?.question).toEqual({
    ...question,
    agent: "claude",
    callId: "r1",
    kind: "choice",
    endsAt: null,
  });
  expect(view?.context).toEqual({ tokens: 1_000, window: 200_000 });
  // The record's model wins, and the feed's model fact names the effort.
  expect(view?.model).toEqual({ model: "claude-haiku-5-5", effort: "high" });

  // The question goes with the request.
  store.applySnapshot(
    "box",
    machineSnapshot(byId([make(2, [])]), byId([workspace("w1", 1)])),
  );
  expect(store.agent("box", "a1")?.question).toBeNull();
});
