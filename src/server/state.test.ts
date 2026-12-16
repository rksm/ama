import { expect, test } from "bun:test";
import { ClosedList } from "./closed.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { record } from "./fixtures/record.ts";
import { agentOf, type RecordView, type RunnerFields } from "./records.ts";
import {
  type Change,
  isOutdated,
  lineKey,
  Store,
  summaryKey,
} from "./state.ts";

function agent(paneId: string, patch: Partial<RecordView> = {}): RecordView {
  return {
    id: paneId,
    workspaceId: "w1",
    harness: "claude",
    status: "idle",
    seq: 1,
    unread: false,
    runner: agentOf(record({})).runner,
    ...patch,
  };
}

function storeWithLog() {
  const store = new Store([{ id: "local", label: "storm" }]);
  store.applySnapshot("local", { workspaces: [], agents: [] });
  const changes: Change[] = [];
  store.listen((change) => changes.push(change));
  return { store, changes };
}

const snapshot = {
  workspaces: [
    { id: "w2", label: "second", number: 2, folder: "/work" },
    { id: "w1", label: "first", number: 1, folder: "/work" },
  ],
  agents: [agent("w1:p1"), agent("w2:p1", { workspaceId: "w2" })],
};

test("a snapshot fills the target's workspaces in order and its agents", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", snapshot);

  const [target] = store.state().targets;
  expect(target?.workspaces.map((w) => w.label)).toEqual(["first", "second"]);
  expect(target?.agents.map((a) => a.record.id)).toEqual(["w1:p1", "w2:p1"]);
  expect(target?.agents[0]?.lastActivity).toBeNull();
  expect(changes.map((c) => c.type)).toEqual(["target", "agents"]);
});

test("Clippy's mark goes into the state, the saved state, and one change per change of the mark", () => {
  const { store, changes } = storeWithLog();
  const clippy = { target: "local", agent: "clippy-k7m2x" };
  store.setClippy(clippy);
  store.setClippy({ ...clippy });
  expect(store.state().clippy).toEqual(clippy);
  expect(store.saved().clippy).toEqual(clippy);
  store.setClippy(null);
  expect(changes).toEqual([
    { type: "clippy", clippy },
    { type: "clippy", clippy: null },
  ]);
  const saved = { ...store.saved(), clippy };
  expect(new Store([], saved).clippy()).toEqual(clippy);
});

test("a machine that config.yaml adds or drops comes and goes with its agents", () => {
  const { store, changes } = storeWithLog();
  store.changeTargets([], [{ id: "airy", label: "airy" }]);
  store.applySnapshot("airy", snapshot);
  expect(store.state().targets.map((t) => [t.id, t.agents.length])).toEqual([
    ["local", 0],
    ["airy", 2],
  ]);
  store.changeTargets(["airy"], []);
  expect(store.state().targets.map((t) => t.id)).toEqual(["local"]);
  // Each change sends the pages the whole state, which they take in place of theirs.
  expect(changes.filter((c) => c.type === "state")).toHaveLength(2);
});

test("the same agents again push nothing", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", snapshot);
  changes.length = 0;

  const same = snapshot.agents.map((a) => ({ ...a }));
  store.applySnapshot("local", { ...snapshot, agents: same });
  store.applyAgents("local", same);

  expect(changes).toEqual([]);
});

test("a move in the machine's list pushes the agents with their new places", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", snapshot);
  expect(store.agent("local", "w2:p1")?.order).toBe(1);
  changes.length = 0;

  store.applyAgents("local", [...snapshot.agents].reverse());

  const [change] = changes;
  if (change?.type !== "agents") throw new Error("expected an agents change");
  expect(change.upsert.map((a) => [a.record.id, a.order])).toEqual([
    ["w2:p1", 0],
    ["w1:p1", 1],
  ]);
});

test("a poll pushes only the agent whose status changed, without a last activity", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", snapshot, 1_000);
  changes.length = 0;

  store.applyAgents(
    "local",
    [
      agent("w1:p1", { status: "working", seq: 2 }),
      agent("w2:p1", { workspaceId: "w2" }),
    ],
    5_000,
  );

  expect(changes).toHaveLength(1);
  const change = changes[0];
  if (change?.type !== "agents") throw new Error("expected an agents change");
  expect(change.upsert.map((a) => a.record.id)).toEqual(["w1:p1"]);
  expect(change.upsert[0]?.record.status).toBe("working");
  // The activity tracker sets it after reading the transcript.
  expect(change.upsert[0]?.lastActivity).toBeNull();
  expect(change.remove).toEqual([]);
});

test("a changed record pushes the agent but keeps its last activity", () => {
  const { store, changes } = storeWithLog();
  store.applyAgents("local", [agent("w1:p1")], 1_000);
  store.addActivity("local", agent("w1:p1"), 2_000);
  changes.length = 0;

  store.applyAgents(
    "local",
    [agent("w1:p1", { seq: 2, name: "Other" })],
    3_000,
  );

  const change = changes[0];
  if (change?.type !== "agents") throw new Error("expected an agents change");
  expect(change.upsert[0]?.lastActivity).toBe(2_000);
});

test("an agent that is gone is removed", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", snapshot);
  changes.length = 0;

  store.applyAgents("local", [agent("w1:p1")]);

  expect(changes).toEqual([
    { type: "agents", target: "local", upsert: [], remove: ["w2:p1"] },
  ]);
  expect(store.state().targets[0]?.agents).toHaveLength(1);
});

test("a status is pushed once, until it changes", () => {
  const { store, changes } = storeWithLog();
  store.setStatus("local", "offline", "no route to host", 9_000);
  store.setStatus("local", "offline", "no route to host", 9_000);
  store.setStatus("local", "online");

  expect(
    changes.map((c) => (c.type === "target" ? c.target.status : c.type)),
  ).toEqual(["offline", "online"]);
  expect(store.state().targets[0]).toMatchObject({
    status: "online",
    error: null,
    retryAt: null,
  });
});

/** The record's fields of an agent that w1:p1 started. */
const sub = { runner: agentOf(record({ parent: "w1:p1" })).runner };

const withSubAgents = {
  workspaces: [
    { id: "w1", label: "main", number: 1, folder: "/work" },
    { id: "w2", label: "only sub-agents", number: 2, folder: "/work" },
  ],
  agents: [
    agent("w1:p1"),
    agent("w1:p2", sub),
    agent("w2:p1", { ...sub, workspaceId: "w2" }),
  ],
};

const shownPanes = (store: Store) =>
  store.state().targets[0]?.agents.map((a) => a.record.id);

test("hidden sub-agents are not in the state, and their changes push nothing", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", withSubAgents);
  expect(shownPanes(store)).toEqual(["w1:p1"]);
  expect(store.state().showSubAgents).toBe(false);
  changes.length = 0;

  store.applyAgents("local", [
    agent("w1:p1"),
    agent("w1:p2", { ...sub, status: "working", seq: 2 }),
    agent("w2:p1", { ...sub, workspaceId: "w2" }),
  ]);

  expect(changes).toEqual([]);
  expect(store.agent("local", "w1:p2")).toBeUndefined();
});

test("the switch shows and hides sub-agents at once, with no old activity", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", withSubAgents);
  // A status change while hidden leaves no last activity behind.
  store.applyAgents("local", [
    agent("w1:p1"),
    agent("w1:p2", { ...sub, seq: 2 }),
    agent("w2:p1", { ...sub, workspaceId: "w2" }),
  ]);
  changes.length = 0;

  store.setSettings({ showSubAgents: true });
  expect(changes[0]).toEqual({
    type: "settings",
    showSubAgents: true,
    autoSummaries: false,
    staleDaysOverride: null,
  });
  const shown = changes[1];
  if (shown?.type !== "agents") throw new Error("expected an agents change");
  expect(shown.upsert.map((a) => [a.record.id, a.lastActivity])).toEqual([
    ["w1:p2", null],
    ["w2:p1", null],
  ]);
  expect(shownPanes(store)).toEqual(["w1:p1", "w1:p2", "w2:p1"]);
  changes.length = 0;

  store.setSettings({ showSubAgents: false });
  const hidden = changes[1];
  if (hidden?.type !== "agents") throw new Error("expected an agents change");
  expect(hidden.remove).toEqual(["w1:p2", "w2:p1"]);
  expect(shownPanes(store)).toEqual(["w1:p1"]);
});

const stored = (lastActivity: number | null, ranAt = 1_000) => ({
  summary: { work: "w", status: "done" as const, next: "n", links: [] },
  ranAt,
  lastActivity,
  stateChangeSeq: 1,
  effort: "low",
  runMs: 10,
});

test("a summary is outdated when the agent did something after it ran", () => {
  // stored() ran at status count 1.
  expect(isOutdated(null, 5, 1)).toBe(false);
  expect(isOutdated(stored(5), null, 1)).toBe(false);
  expect(isOutdated(stored(5), 5, 1)).toBe(false);
  expect(isOutdated(stored(5), 6, 1)).toBe(true);
  expect(isOutdated(stored(null), 6, 1)).toBe(true);
  // Work while the server was down, by an agent without transcript times.
  expect(isOutdated(stored(null), null, 2)).toBe(true);
});

test("a saved summary hangs on its agent's ID", () => {
  const key = summaryKey("local", agent("w1:p9"));
  expect(key).toBe("local w1:p9");
  const store = new Store([{ id: "local", label: "storm" }], {
    summaries: { [key]: stored(5) },
    lines: {},
    manualStatuses: {},
    silences: {},
    labels: {},
    removedLabels: {},
    pins: {},
  });
  store.applySnapshot("local", { workspaces: [], agents: [agent("w1:p9")] });
  expect(store.agent("local", "w1:p9")?.summary?.summary.work).toBe("w");
});

test("a status set by hand shows until the next summary, and is saved", () => {
  const { store, changes } = storeWithLog();
  store.applyAgents("local", [agent("w1:p1", { status: "working" })]);
  const key = summaryKey("local", agent("w1:p1"));
  changes.length = 0;

  store.setManualStatus(key, "done");
  expect(store.agent("local", "w1:p1")?.manualStatus).toBe("done");
  expect(store.saved().manualStatuses).toEqual({ [key]: "done" });
  expect(changes).toHaveLength(1);

  store.setSummary(key, stored(null));
  expect(store.agent("local", "w1:p1")?.manualStatus).toBeNull();
  expect(store.saved().manualStatuses).toEqual({});
});

/** Silences w1:p1 at `now`. */
function silence(store: Store, now: number): void {
  const view = store.agent("local", "w1:p1");
  if (!view) throw new Error("no agent w1:p1");
  store.silence(summaryKey("local", view.record), view, now);
}
const silenced = (store: Store) => store.agent("local", "w1:p1")?.silenced;

test("a silence holds through a summary and ends with newer activity", () => {
  const { store, changes } = storeWithLog();
  store.applyAgents("local", [agent("w1:p1")], 1_000);
  store.addActivity("local", agent("w1:p1"), 2_000);
  const key = summaryKey("local", agent("w1:p1"));
  changes.length = 0;

  silence(store, 3_000);
  expect(silenced(store)).toBe(true);
  expect(store.saved().silences).toEqual({
    [key]: { at: 3_000, stateChangeSeq: 1 },
  });
  expect(changes).toHaveLength(1);
  store.setSummary(key, stored(null));
  expect(silenced(store)).toBe(true);
  // A message from before the silence, read late, keeps it.
  store.addActivity("local", agent("w1:p1"), 2_500);
  expect(silenced(store)).toBe(true);

  store.addActivity("local", agent("w1:p1"), 4_000);
  expect(silenced(store)).toBe(false);
  expect(store.saved().silences).toEqual({});
});

test("hides ignore activity and expire even when the agent is idle", () => {
  const { store, changes } = storeWithLog();
  const record = agent("w1:p1");
  const key = summaryKey("local", record);
  store.applyAgents("local", [record], 1000);
  const view = store.agent("local", record.id);
  if (!view) throw new Error("missing agent");
  const now = Date.now();
  store.silence(key, view, now, now + 60000);
  store.applyAgents("local", [agent(record.id, { seq: 2 })], now + 1);
  store.expireSilences(now + 59999);
  expect(silenced(store)).toBe(true);
  changes.length = 0;
  store.expireSilences(now + 60000);
  expect(silenced(store)).toBe(false);
  expect(changes).toHaveLength(1);
  store.silence(key, view, now, "forever");
  store.expireSilences(now + 86400000);
  expect(silenced(store)).toBe(true);
});

test("a new status count ends a silence, and so does a status set by hand", () => {
  const { store } = storeWithLog();
  store.applyAgents("local", [agent("w1:p1", { unread: true })], 1_000);
  silence(store, 2_000);
  // Robert reads the finished agent, which turns it idle. The watch's
  // clock runs behind the silence, so only the count ends it.
  store.applyAgents("local", [agent("w1:p1", { seq: 2 })], 1_500);
  expect(silenced(store)).toBe(false);

  silence(store, 3_000);
  expect(silenced(store)).toBe(true);
  store.setManualStatus(summaryKey("local", agent("w1:p1")), "done");
  expect(silenced(store)).toBe(false);
  expect(store.saved().silences).toEqual({});
});

test("a saved silence holds after a restart until the agent did something", () => {
  const key = summaryKey("local", agent("w1:p1"));
  const restart = (seq: number) => {
    const store = new Store([{ id: "local", label: "storm" }], {
      summaries: {},
      lines: {},
      manualStatuses: {},
      silences: { [key]: { at: 2_000, stateChangeSeq: 1 } },
      labels: {},
      removedLabels: {},
      pins: {},
    });
    store.applySnapshot("local", {
      workspaces: [],
      agents: [agent("w1:p1", { seq: seq })],
    });
    return store;
  };
  const store = restart(1);
  expect(silenced(store)).toBe(true);
  // The activity tracker reads a message from after the silence.
  store.addActivity("local", agent("w1:p1"), 2_500);
  expect(silenced(store)).toBe(false);
  // The record counted a status change while the server was down.
  expect(silenced(restart(3))).toBe(false);
});

test("a close and a resume keep a summary up to date and a silence, and a turn ends both", () => {
  const { store } = storeWithLog();
  const key = summaryKey("local", agent("w1:p1"));
  store.applyAgents("local", [agent("w1:p1")], 1_000);
  store.addActivity("local", agent("w1:p1"), 2_000);
  store.setSummary(key, stored(2_000));
  silence(store, 3_000);
  const view = () => store.agent("local", "w1:p1");
  // The runner closes and resumes without a change of its status count, and
  // the activity tracker reads the same transcript again.
  store.applyAgents("local", [], 4_000);
  store.applyAgents("local", [agent("w1:p1")], 5_000);
  store.addActivity("local", agent("w1:p1"), 2_000);
  expect(view()).toMatchObject({ outdated: false, silenced: true });

  store.applyAgents("local", [agent("w1:p1", { status: "working", seq: 2 })]);
  expect(view()).toMatchObject({ outdated: true, silenced: false });
});

test("the resume of an agent whose runner died in a turn makes its summary outdated", () => {
  const { store } = storeWithLog();
  const key = summaryKey("local", agent("w1:p1"));
  store.applyAgents("local", [agent("w1:p1", { status: "working" })], 1_000);
  store.setSummary(key, stored(null));
  silence(store, 2_000);
  expect(store.agent("local", "w1:p1")?.outdated).toBe(false);
  // The runner counts the cut turn at the resume.
  store.applyAgents("local", [], 3_000);
  store.applyAgents("local", [agent("w1:p1", { seq: 2 })], 4_000);
  expect(store.agent("local", "w1:p1")).toMatchObject({
    outdated: true,
    silenced: false,
  });
});

test("unsilence all ends every silence, also of gone agents, and keeps statuses set by hand", () => {
  const { store } = storeWithLog();
  store.applySnapshot("local", snapshot);
  const w2 = agent("w2:p1", { workspaceId: "w2" });
  store.setManualStatus(summaryKey("local", w2), "done");
  silence(store, 1_000);
  const view = store.agent("local", "w2:p1");
  if (!view) throw new Error("no agent w2:p1");
  store.silence(summaryKey("local", w2), view, 1_000);
  // w1:p1 goes, and its silence stays saved.
  store.applyAgents("local", [w2]);
  expect(Object.keys(store.saved().silences)).toHaveLength(2);

  expect(store.unsilenceAll()).toBe(1);
  expect(store.saved().silences).toEqual({});
  expect(store.agent("local", "w2:p1")).toMatchObject({
    silenced: false,
    manualStatus: "done",
  });
});

test("transcript activity moves last activity forward and marks the summary outdated", () => {
  const { store, changes } = storeWithLog();
  store.applyAgents("local", [agent("w1:p1")], 1_000);
  const key = summaryKey("local", agent("w1:p1"));
  store.setSummary(key, stored(null, 2_000));
  changes.length = 0;

  store.addActivity("local", agent("w1:p1"), 3_000);
  expect(store.agent("local", "w1:p1")).toMatchObject({
    lastActivity: 3_000,
    outdated: true,
  });
  // An older time changes nothing.
  store.addActivity("local", agent("w1:p1"), 2_500);
  expect(store.agent("local", "w1:p1")?.lastActivity).toBe(3_000);
  // A read for an agent session that has left the pane is dropped.
  const other = agent("w1:p1", {
    conversation: { source: "s", agent: "claude", kind: "id", value: "old" },
  });
  store.addActivity("local", other, 9_000);
  expect(store.agent("local", "w1:p1")?.lastActivity).toBe(3_000);
  expect(changes).toHaveLength(1);
});

test("progress, errors, and lines reach the views and the SSE stream", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", snapshot);
  changes.length = 0;
  const key = summaryKey("local", agent("w1:p1"));

  store.setProgress(key, "running");
  expect(store.agent("local", "w1:p1")?.progress).toBe("running");
  store.setError(key, "codex failed");
  store.setProgress(key, null);
  expect(store.agent("local", "w1:p1")).toMatchObject({
    progress: null,
    error: "codex failed",
  });

  store.setLine("local workspace w1", {
    line: "All done.",
    ranAt: 1,
    effort: "low",
    runMs: 1,
  });
  const w1 = store.state().targets[0]?.workspaces.find((w) => w.id === "w1");
  expect(w1?.line?.line).toBe("All done.");
  expect(changes.map((c) => c.type)).toEqual([
    "agents",
    "agents",
    "agents",
    "target",
  ]);
  expect(Object.keys(store.saved().lines)).toEqual(["local workspace w1"]);
});

test("another conversation of the agent starts without the old last activity", () => {
  const { store } = storeWithLog();
  store.applyAgents("local", [agent("w1:p1")], 1_000);
  store.addActivity("local", agent("w1:p1"), 5_000);
  expect(store.agent("local", "w1:p1")?.lastActivity).toBe(5_000);

  const restored = agent("w1:p1", {
    seq: 2,
    conversation: { source: "s", agent: "claude", kind: "id", value: "old" },
  });
  store.applyAgents("local", [restored], 6_000);
  expect(store.agent("local", "w1:p1")?.lastActivity).toBeNull();
});

test("labels stay with an agent and with a workspace, and a rename reaches agents that are gone", () => {
  const { store, changes } = storeWithLog();
  const first = agent("w1:p1");
  store.applySnapshot("local", { ...snapshot, agents: [first] });
  const key = summaryKey("local", first);
  changes.length = 0;

  expect(store.changeLabels(key, ["urgent", "herdr"], [])).toEqual([
    "herdr",
    "urgent",
  ]);
  expect(store.changeLabels(lineKey("local", "w1"), ["topic"], [])).toEqual([
    "topic",
  ]);
  expect(changes.map((c) => c.type)).toEqual(["agents", "target"]);
  const labels = () => {
    const [target] = store.state().targets;
    return [
      target?.agents[0]?.labels,
      target?.workspaces.find((w) => w.id === "w1")?.labels,
    ];
  };
  expect(labels()).toEqual([["herdr", "urgent"], ["topic"]]);

  // A rename also reaches an agent that is gone. Onto a label that exists, it merges.
  store.applyAgents("local", []);
  expect(store.renameLabel("urgent", "herdr")).toBe(1);
  expect(store.renameLabel("topic", "herdr")).toBe(1);
  store.applyAgents("local", [first]);
  expect(labels()).toEqual([["herdr"], ["herdr"]]);

  // Without its last label, an entry leaves the file.
  expect(store.renameLabel("herdr", null)).toBe(2);
  expect(labels()).toEqual([[], []]);
  expect(store.saved().labels).toEqual({});
});

test("a started agent gets its start's labels once its machine lists it, for a minute at most", () => {
  const { store } = storeWithLog();
  const labels = () => store.state().targets[0]?.agents[0]?.labels;
  store.labelStarted("local", "w1:p1", ["urgent"], 0);
  store.labelStarted("local", "w1:p2", ["herdr"], 0);
  // The machine lists the agent only once its runner wrote the record.
  store.applyAgents("local", [], 1000);
  store.applyAgents("local", [agent("w1:p1")], 2000);
  expect(labels()).toEqual(["urgent"]);
  // They are the agent's own from then on, and Robert can take them off.
  store.changeLabels(summaryKey("local", agent("w1:p1")), [], ["urgent"]);
  store.applyAgents("local", [agent("w1:p1")], 3000);
  expect(labels()).toEqual([]);

  // No agent came within the minute.
  store.applyAgents("local", [], 61_000);
  store.applyAgents("local", [agent("w1:p2")], 62_000);
  expect(labels()).toEqual([]);
});

test("a rule's label follows the agent's folder, its workspace's name, and config.yaml", () => {
  const { store, changes } = storeWithLog();
  const rules = (
    ...rules: { label: string; folder?: string; workspace?: string }[]
  ) =>
    store.setConfig(
      { ...DEFAULT_CONFIG, labels: { ...DEFAULT_CONFIG.labels, rules } },
      null,
    );
  const labels = () =>
    store.state().targets[0]?.agents.map((a) => a.ruleLabels.join(" "));
  const agents = [
    agent("w1:p1", { cwd: "/home/sample/projects/herdr" }),
    agent("w2:p1", { workspaceId: "w2", cwd: "/tmp" }),
  ];
  store.applySnapshot("local", { ...snapshot, agents });
  expect(labels()).toEqual(["", ""]);

  changes.length = 0;
  rules(
    { label: "herdr", folder: "~/projects/herdr" },
    { label: "two", workspace: "second" },
  );
  expect(labels()).toEqual(["herdr", "two"]);
  expect(changes.map((c) => c.type)).toEqual(["config", "agents"]);
  // The same rules again push no agents.
  changes.length = 0;
  rules(
    { label: "herdr", folder: "~/projects/herdr" },
    { label: "two", workspace: "second" },
  );
  expect(changes.map((c) => c.type)).toEqual(["config"]);

  // The agent moves to another folder, and the workspace gets another name.
  store.applySnapshot("local", {
    ...snapshot,
    workspaces: [{ id: "w2", label: "renamed", number: 2, folder: "/work" }],
    agents: [agent("w1:p1", { cwd: "/tmp" }), agents[1] as RecordView],
  });
  expect(labels()).toEqual(["", ""]);
});

test("a meta agent and a routine's keeper carry the label ama, a worker the label worker, besides the labels of the rules", () => {
  const { store } = storeWithLog();
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      labels: {
        ...DEFAULT_CONFIG.labels,
        rules: [{ label: "dev", folder: "/src/ama*" }],
      },
      scratchDir: "/scratch",
    },
    null,
  );
  const runner = (profile: string, parent: string | null = null) => {
    // The fields that the store reads.
    const fields: Partial<RunnerFields> = {
      requests: [],
      queue: [],
      parent,
      profile,
      closed: null,
    };
    return fields as RunnerFields;
  };
  store.applySnapshot("local", {
    ...snapshot,
    agents: [
      agent("w1:p1", { cwd: "/src/ama.meta-x", runner: runner("meta") }),
      agent("w1:p2", { cwd: "/src/ama", runner: runner("claude") }),
      // A worker that the meta agent started, with its profile and folder.
      agent("w1:p3", { cwd: "/src/ama.meta-x", runner: runner("meta", "p1") }),
      agent("w1:p4", { cwd: "/scratch/p4", runner: runner("claude") }),
      agent("mail-keeper", { cwd: "/r/mail", runner: runner("claude") }),
      agent("mail-r1", { cwd: "/r/mail", runner: runner("claude") }),
    ],
  });
  expect(store.agent("local", "mail-keeper")?.ruleLabels).toEqual(["ama"]);
  expect(store.agent("local", "mail-r1")?.ruleLabels).toEqual([]);
  expect(store.agent("local", "w1:p4")?.ruleLabels).toEqual(["scratch"]);
  expect(store.agent("local", "w1:p1")?.ruleLabels).toEqual(["ama", "dev"]);
  expect(store.agent("local", "w1:p2")?.ruleLabels).toEqual(["dev"]);
  // Its worker shows only with the sub-agents, as a worker and no meta agent.
  expect(store.agent("local", "w1:p3")).toBeUndefined();
  store.setSettings({ showSubAgents: true });
  expect(store.agent("local", "w1:p3")?.ruleLabels).toEqual(["dev", "worker"]);
  // A summary picks neither of the store's own labels for another agent.
  expect(store.labelChoices("any")).toEqual(["dev"]);
});

test("a label of the AI stays off once taken off, comes back when added by hand, and follows a rename", () => {
  const { store } = storeWithLog();
  store.applySnapshot("local", snapshot);
  const key = summaryKey("local", agent("w1:p1"));
  const view = () => store.agent("local", "w1:p1");
  const summarize = (...labels: string[]) =>
    store.setSummary(key, {
      ...stored(null),
      summary: { ...stored(null).summary, labels },
    });

  summarize("herdr", "urgent");
  expect(view()?.aiLabels).toEqual(["herdr", "urgent"]);
  store.changeLabels(key, [], ["urgent"]);
  // The next summary gives it again, and it stays off.
  summarize("herdr", "urgent");
  expect(view()?.aiLabels).toEqual(["herdr"]);
  expect(store.saved().removedLabels).toEqual({ [key]: ["urgent"] });

  // Added by hand, it is the agent's own, and the AI's again.
  store.changeLabels(key, ["urgent"], []);
  expect([view()?.labels, view()?.aiLabels]).toEqual([
    ["urgent"],
    ["herdr", "urgent"],
  ]);
  expect(store.saved().removedLabels).toEqual({});

  // A rename reaches the summary's labels, and a removal takes them off.
  expect(store.renameLabel("herdr", "dashboard")).toBe(1);
  expect(view()?.aiLabels).toEqual(["dashboard", "urgent"]);
  expect(store.renameLabel("urgent", null)).toBe(1);
  expect([view()?.labels, view()?.aiLabels]).toEqual([[], ["dashboard"]]);
});

test("The store remembers each model's window from the records, open and closed, under either name", () => {
  const store = new Store([{ id: "local", label: "storm" }]);
  const ran = (id: string, fields: Parameters<typeof record>[0]) =>
    agentOf(record({ id, ...fields }));
  store.applySnapshot("local", {
    workspaces: [],
    agents: [
      ran("a1", {
        harness: "claude",
        model: "opus",
        context: { tokens: 5, window: 1_000_000 },
      }),
      // A record can name the model as the transcript does.
      ran("a5", {
        harness: "claude",
        model: "claude-sonnet-5-5",
        context: { tokens: 5, window: 200_000 },
      }),
      // A variant of a model, which resolves to the model's name.
      ran("a7", {
        harness: "claude",
        model: "claude-sonnet-5-5[1m]",
        context: { tokens: 5, window: 1_000_000 },
      }),
      // Before its first turn, a record names no context.
      ran("a2", { harness: "codex", model: "gpt-6-luna", context: null }),
      // A hidden sub-agent counts too.
      ran("a3", {
        harness: "codex",
        model: "gpt-6-sol",
        parent: "a1",
        context: { tokens: 5, window: 475_000 },
      }),
    ],
  });
  store.recordClosedRunner(
    "local",
    ran("a4", {
      harness: "pi",
      model: "openrouter/z/glm",
      context: { tokens: 5, window: 1_048_576 },
      closed: { at: 2000, by: "exit", reason: "", turn: false, call: null },
    }),
    "one",
  );
  const window = (harness: string, id: string, model = id) =>
    store.modelWindow(harness, { id, model });
  expect(window("claude", "opus", "claude-opus-5-5")).toBe(1_000_000);
  expect(window("claude", "sonnet", "claude-sonnet-5-5")).toBe(200_000);
  expect(window("claude", "claude-sonnet-5-5[1m]", "claude-sonnet-5-5")).toBe(
    1_000_000,
  );
  expect(window("codex", "gpt-6-sol")).toBe(475_000);
  expect(window("pi", "openrouter/z/glm")).toBe(1_048_576);
  expect(window("codex", "gpt-6-luna")).toBeNull();
  // An old closed record does not override what an open one named.
  store.recordClosedRunner(
    "local",
    ran("a6", {
      harness: "claude",
      model: "opus",
      context: { tokens: 5, window: 200_000 },
      closed: { at: 1000, by: "exit", reason: "", turn: false, call: null },
    }),
    "one",
  );
  expect(window("claude", "opus")).toBe(1_000_000);
  // A window belongs to its harness's model.
  expect(window("pi", "opus")).toBeNull();
});

test("a machine names its closed kin: each closed parent of a shown agent, up its line, and the closed branches of those and of shown agents", () => {
  const closed = new ClosedList([]);
  const store = new Store([{ id: "local", label: "storm" }], undefined, closed);
  const ran = (id: string, fields: Parameters<typeof record>[0] = {}) =>
    agentOf(record({ id, ...fields }));
  const gone = {
    at: 2000,
    by: "exit" as const,
    reason: "",
    turn: false,
    call: null,
  };
  const close = (id: string, fields: Parameters<typeof record>[0] = {}) =>
    store.recordClosedRunner(
      "local",
      ran(id, { ...fields, closed: gone }),
      "one",
    );
  const kin = () =>
    store.state().targets[0]?.closedKin?.map((a) => a.record.id);

  // root (closed) > mid (closed) > leaf (open); open has a closed branch.
  store.applySnapshot("local", {
    workspaces: [],
    agents: [ran("leaf", { branch: { parent: "mid", turns: 2 } }), ran("open")],
  });
  expect(kin()).toBeUndefined();
  close("root");
  close("mid", { branch: { parent: "root", turns: 1 } });
  close("side", { branch: { parent: "open", turns: 1 } });
  // A closed branch of a closed parent counts on that parent's row.
  close("aside", { branch: { parent: "mid", turns: 1 } });
  // Not kin: a closed agent on its own, a closed worker, and a closed
  // branch of an agent that the machine does not list.
  close("alone");
  close("worker", { parent: "open" });
  close("lost", { branch: { parent: "nobody", turns: 1 } });
  expect(kin()).toEqual(["aside", "mid", "root", "side"]);
  // What the dashboard knew at the close shows on the row.
  expect(store.state().targets[0]?.closedKin?.[1]?.record.runner).toEqual(
    expect.objectContaining({ branch: { parent: "root", turns: 1 } }),
  );

  // A forget takes an agent out, and the line above it with it.
  closed.forget("local", "mid");
  expect(kin()).toEqual(["side"]);
  // Without the open agents, nothing is kin.
  store.applySnapshot("local", { workspaces: [], agents: [] });
  expect(kin()).toBeUndefined();
});

test("staleDaysOverride overrides config.staleDays, survives config reloads, saves, and resets to config", () => {
  const { store, changes } = storeWithLog();
  expect(store.state().staleDays).toBe(7);
  expect(store.state().staleDaysOverride).toBeNull();
  expect(store.saved().staleDaysOverride).toBeUndefined();

  store.setSettings({ staleDaysOverride: 0.5 });
  expect(store.state().staleDays).toBe(0.5);
  expect(store.state().staleDaysOverride).toBe(0.5);
  expect(store.saved().staleDaysOverride).toBe(0.5);
  expect(changes.at(-1)).toEqual({
    type: "settings",
    showSubAgents: false,
    autoSummaries: false,
    staleDaysOverride: 0.5,
  });

  // Changing config.yaml does not clobber the dynamic override.
  store.setConfig({ ...store.getConfig(), staleDays: 3 }, null);
  expect(store.state().staleDays).toBe(0.5);

  // Resetting the override falls back to the current config value.
  store.setSettings({ staleDaysOverride: null });
  expect(store.state().staleDays).toBe(3);
  expect(store.state().staleDaysOverride).toBeNull();
  expect(store.saved().staleDaysOverride).toBeUndefined();
});

test("runnerAgents gives closed runners a cacheKey and leaves open runners uncached", () => {
  const closed = new ClosedList([]);
  const store = new Store([{ id: "local", label: "storm" }], undefined, closed);
  const conv = (value: string) => ({
    source: "ama:claude",
    agent: "claude",
    kind: "id" as const,
    value,
    configDir: "/home/r/.claude",
  });
  store.applySnapshot("local", {
    workspaces: [],
    agents: [
      agentOf(record({ id: "open-1", cwd: "/p/a", conversation: conv("s1") })),
      agentOf(
        record({
          id: "sub-1",
          parent: "open-1",
          cwd: "/p/a",
          conversation: conv("s2"),
        }),
      ),
    ],
  });
  store.recordClosedRunner(
    "local",
    agentOf(
      record({
        id: "closed-1",
        cwd: "/p/a",
        conversation: conv("s3"),
        closed: { at: 2000, by: "exit", reason: "", turn: false, call: null },
      }),
    ),
    "one",
  );
  const runners = store.runnerAgents("local");
  expect(runners).toHaveLength(2);
  expect(runners[0]?.cwd).toBe("/p/a");
  expect(runners[0]?.cacheKey).toBeUndefined();
  expect(runners[1]?.cacheKey).toContain("closed-1");
  expect(runners[1]?.cacheKey).toContain("2000");
  expect(runners[1]?.cacheKey).toContain("/home/r/.claude");
});

test("machine-side metadata syncs open/closed agents, derives closed labels dynamically, and clears migrated keys from saved()", () => {
  const closed = new ClosedList([]);
  const store = new Store(
    [
      { id: "local", label: "storm" },
      { id: "old", label: "oldbox" },
    ],
    {
      summaries: {},
      lines: {},
      manualStatuses: {},
      silences: {},
      labels: {
        "local a1": ["legacy"],
        "old b1": ["keep-local"],
      },
      removedLabels: {},
      pins: {},
    },
    closed,
  );
  expect(store.hasPendingBackfill("local")).toBe(true);
  expect(store.pendingBackfillFor("local")).toEqual({
    agents: { a1: { labels: ["legacy"] } },
  });

  // While backfill is pending, saved() keeps legacy keys; once cleared on a meta-capable target, saved() omits them.
  store.applyMachineSnapshotMeta(
    "local",
    ["a1"],
    { a1: { labels: ["machine"], manualStatus: "done" } },
    [{ id: "w1", name: "one", folder: "/p", order: 0, labels: ["ws-tag"] }],
  );
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "one", number: 1, folder: "/p" }],
    agents: [
      agentOf(
        record({
          id: "a1",
          workspace: { id: "w1", name: "one", folder: "/p" },
        }),
      ),
    ],
  });
  expect(store.agent("local", "a1")?.labels).toEqual(["machine"]);
  expect(store.agent("local", "a1")?.manualStatus).toBe("done");
  expect(store.saved().labels["local a1"]).toEqual(["machine"]);

  store.clearBackfill("local");
  expect(store.saved().labels["local a1"]).toBeUndefined();
  expect(store.saved().labels["local workspace w1"]).toBeUndefined();
  expect(store.saved().labels["old b1"]).toEqual(["keep-local"]);

  // Closed agent derives labels dynamically from meta + workspace labels + rules
  store.recordClosedRunner(
    "local",
    agentOf(
      record({
        id: "c1",
        workspace: { id: "w1", name: "one", folder: "/p" },
        closed: {
          at: 3000,
          by: "request",
          reason: "done",
          turn: false,
          call: null,
        },
      }),
    ),
    "one",
    "tag1",
    { labels: ["own"], pins: [{ block: "10.0.abc1", name: "Note" }] },
  );
  expect(closed.find("local", "c1")?.labels).toEqual(["own", "ws-tag"]);
  expect(store.pinsOf("local c1")).toEqual([
    { block: "10.0.abc1", name: "Note" },
  ]);

  // Changing workspace labels updates closed agent labels dynamically
  store.applyWorkspaceMeta("local", {
    id: "w1",
    name: "one",
    folder: "/p",
    order: 0,
    labels: ["ws-new"],
  });
  expect(closed.find("local", "c1")?.labels).toEqual(["own", "ws-new"]);
});
