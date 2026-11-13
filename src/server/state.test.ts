import { expect, test } from "bun:test";
import type { PendingQuestion } from "../conversation/question.ts";
import type { HerdrAgent } from "../herdr/client.ts";
import { ClosedList } from "./closed.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import {
  type Change,
  isOutdated,
  isSubAgentTab,
  lineKey,
  Store,
  summaryKey,
} from "./state.ts";

function agent(paneId: string, patch: Partial<HerdrAgent> = {}): HerdrAgent {
  return {
    pane_id: paneId,
    workspace_id: "w1",
    tab_id: "w1:t1",
    agent: "claude",
    agent_status: "idle",
    terminal_title_stripped: "Some task",
    state_change_seq: 1,
    ...patch,
  };
}

/** Every agent's tab, w1:t1, as a snapshot names it. */
const TABS = [{ tab_id: "w1:t1", label: "1" }];

function storeWithLog() {
  const store = new Store(7, [{ id: "local", label: "storm" }]);
  store.applySnapshot("local", { workspaces: [], tabs: TABS, agents: [] });
  const changes: Change[] = [];
  store.listen((change) => changes.push(change));
  return { store, changes };
}

const snapshot = {
  workspaces: [
    { workspace_id: "w2", label: "second", number: 2 },
    { workspace_id: "w1", label: "first", number: 1 },
  ],
  tabs: TABS,
  agents: [agent("w1:p1"), agent("w2:p1", { workspace_id: "w2" })],
};

test("a snapshot fills the target's workspaces in order and its agents", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", snapshot);

  const [target] = store.state().targets;
  expect(target?.workspaces.map((w) => w.label)).toEqual(["first", "second"]);
  expect(target?.agents.map((a) => a.herdr.pane_id)).toEqual([
    "w1:p1",
    "w2:p1",
  ]);
  expect(target?.agents[0]?.lastActivity).toBeNull();
  expect(changes.map((c) => c.type)).toEqual(["target", "agents"]);
});

test("the same agents again push nothing, even when unused fields change", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", snapshot);
  changes.length = 0;

  const noisy = snapshot.agents.map((a) => ({
    ...a,
    revision: 99,
    focused: true,
  }));
  store.applySnapshot("local", { ...snapshot, agents: noisy });
  store.applyAgents("local", noisy);

  expect(changes).toEqual([]);
});

test("a tab rename pushes the agents in the tab with its new label", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", snapshot);
  expect(store.agent("local", "w1:p1")?.tabLabel).toBe("1");
  changes.length = 0;

  const tabs = [{ tab_id: "w1:t1", label: "parser" }];
  store.applySnapshot("local", { ...snapshot, tabs });

  const [change] = changes;
  if (change?.type !== "agents") throw new Error("expected an agents change");
  expect(change.upsert.map((a) => [a.herdr.pane_id, a.tabLabel])).toEqual([
    ["w1:p1", "parser"],
    ["w2:p1", "parser"],
  ]);
});

test("a move in Herdr's list pushes the agents with their new places", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", snapshot);
  expect(store.agent("local", "w2:p1")?.order).toBe(1);
  changes.length = 0;

  store.applyAgents("local", [...snapshot.agents].reverse());

  const [change] = changes;
  if (change?.type !== "agents") throw new Error("expected an agents change");
  expect(change.upsert.map((a) => [a.herdr.pane_id, a.order])).toEqual([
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
      agent("w1:p1", { agent_status: "working", state_change_seq: 2 }),
      agent("w2:p1", { workspace_id: "w2" }),
    ],
    5_000,
  );

  expect(changes).toHaveLength(1);
  const change = changes[0];
  if (change?.type !== "agents") throw new Error("expected an agents change");
  expect(change.upsert.map((a) => a.herdr.pane_id)).toEqual(["w1:p1"]);
  expect(change.upsert[0]?.herdr.agent_status).toBe("working");
  // The activity tracker sets it after reading the transcript.
  expect(change.upsert[0]?.lastActivity).toBeNull();
  expect(change.remove).toEqual([]);
});

test("a new title pushes the agent but keeps its last activity", () => {
  const { store, changes } = storeWithLog();
  store.applyAgents("local", [agent("w1:p1")], 1_000);
  store.addActivity("local", agent("w1:p1"), 2_000);
  changes.length = 0;

  store.applyAgents(
    "local",
    [agent("w1:p1", { state_change_seq: 2, terminal_title_stripped: "Other" })],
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

test("a sub-agent tab starts with [sub and a closing bracket", () => {
  for (const label of [
    "[sub cl] dashboard core",
    "[sub cx] review",
    "[sub]",
    "[sub cl]",
    "[sub  cl] two spaces",
  ]) {
    expect(isSubAgentTab(label)).toBe(true);
  }
  for (const label of [
    "[subway] trip",
    "[sub-cl] review",
    "[subcl] review",
    "[sub cl review", // no closing bracket
    "sub cl] review",
    "sub cl review",
    "[Sub cl] review",
    " [sub cl] review",
    "review [sub cl]",
    "[su] review",
    "",
  ]) {
    expect(isSubAgentTab(label)).toBe(false);
  }
});

const withSubAgents = {
  workspaces: [
    { workspace_id: "w1", label: "main", number: 1 },
    { workspace_id: "w2", label: "only sub-agents", number: 2 },
  ],
  tabs: [
    { tab_id: "w1:t1", label: "1" },
    { tab_id: "w1:t2", label: "[sub cl] worker" },
    { tab_id: "w2:t1", label: "[sub cx] review" },
  ],
  agents: [
    agent("w1:p1"),
    agent("w1:p2", { tab_id: "w1:t2" }),
    agent("w2:p1", { workspace_id: "w2", tab_id: "w2:t1" }),
  ],
};

const shownPanes = (store: Store) =>
  store.state().targets[0]?.agents.map((a) => a.herdr.pane_id);

test("hidden sub-agents are not in the state, and their changes push nothing", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", withSubAgents);
  expect(shownPanes(store)).toEqual(["w1:p1"]);
  expect(store.state().showSubAgents).toBe(false);
  changes.length = 0;

  store.applyAgents("local", [
    agent("w1:p1"),
    agent("w1:p2", {
      tab_id: "w1:t2",
      agent_status: "working",
      state_change_seq: 2,
    }),
    agent("w2:p1", { workspace_id: "w2", tab_id: "w2:t1" }),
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
    agent("w1:p2", { tab_id: "w1:t2", state_change_seq: 2 }),
    agent("w2:p1", { workspace_id: "w2", tab_id: "w2:t1" }),
  ]);
  changes.length = 0;

  store.setSettings({ showSubAgents: true });
  expect(changes[0]).toEqual({
    type: "settings",
    showSubAgents: true,
    autoSummaries: false,
  });
  const shown = changes[1];
  if (shown?.type !== "agents") throw new Error("expected an agents change");
  expect(shown.upsert.map((a) => [a.herdr.pane_id, a.lastActivity])).toEqual([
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

test("a tab rename moves an agent in or out of the sub-agents", () => {
  const { store, changes } = storeWithLog();
  store.applySnapshot("local", withSubAgents);
  changes.length = 0;

  const renamed = withSubAgents.tabs.map((t) =>
    t.tab_id === "w1:t2" ? { ...t, label: "worker" } : t,
  );
  store.applySnapshot("local", { ...withSubAgents, tabs: renamed });
  expect(shownPanes(store)).toEqual(["w1:p1", "w1:p2"]);

  store.applySnapshot("local", withSubAgents);
  expect(shownPanes(store)).toEqual(["w1:p1"]);
  expect(changes.map((c) => c.type === "agents" && c.remove)).toEqual([
    [],
    ["w1:p2"],
  ]);
});

test("an agent in a tab that no snapshot has named yet waits for one", () => {
  const { store } = storeWithLog();
  store.applySnapshot("local", withSubAgents);
  store.applyAgents("local", [agent("w3:p1", { tab_id: "w3:t1" })]);
  expect(shownPanes(store)).toEqual([]);

  const tabs = [...withSubAgents.tabs, { tab_id: "w3:t1", label: "new" }];
  store.applySnapshot("local", {
    ...withSubAgents,
    tabs,
    agents: [agent("w3:p1", { tab_id: "w3:t1" })],
  });
  expect(shownPanes(store)).toEqual(["w3:p1"]);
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

test("a saved summary follows its agent session, also into another pane", () => {
  const session = {
    source: "herdr:claude",
    agent: "claude",
    kind: "id" as const,
    value: "abc",
  };
  const key = summaryKey("local", agent("w1:p1", { agent_session: session }));
  const store = new Store(7, [{ id: "local", label: "storm" }], {
    summaries: { [key]: stored(5) },
    lines: {},
    manualStatuses: {},
    silences: {},
    labels: {},
    removedLabels: {},
  });
  store.applySnapshot("local", {
    workspaces: [],
    tabs: TABS,
    agents: [agent("w1:p9", { agent_session: session })],
  });
  expect(store.agent("local", "w1:p9")?.summary?.summary.work).toBe("w");
  // Without a session reference, the pane is the key.
  expect(summaryKey("local", agent("w1:p9"))).toBe("local pane w1:p9");
});

test("a status set by hand shows until the next summary, and is saved", () => {
  const { store, changes } = storeWithLog();
  store.applyAgents("local", [agent("w1:p1", { agent_status: "working" })]);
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
  store.silence(summaryKey("local", view.herdr), view, now);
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

test("a new status count ends a silence, and so does a status set by hand", () => {
  const { store } = storeWithLog();
  store.applyAgents("local", [agent("w1:p1", { agent_status: "done" })], 1_000);
  silence(store, 2_000);
  // Robert looks at the finished agent in Herdr, which turns it idle. The
  // poll's clock runs behind the silence, so only the count ends it.
  store.applyAgents("local", [agent("w1:p1", { state_change_seq: 2 })], 1_500);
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
    const store = new Store(7, [{ id: "local", label: "storm" }], {
      summaries: {},
      lines: {},
      manualStatuses: {},
      silences: { [key]: { at: 2_000, stateChangeSeq: 1 } },
      labels: {},
      removedLabels: {},
    });
    store.applySnapshot("local", {
      workspaces: [],
      tabs: TABS,
      agents: [agent("w1:p1", { state_change_seq: seq })],
    });
    return store;
  };
  const store = restart(1);
  expect(silenced(store)).toBe(true);
  // The activity tracker reads a message from after the silence.
  store.addActivity("local", agent("w1:p1"), 2_500);
  expect(silenced(store)).toBe(false);
  // Herdr counted a status change while the server was down.
  expect(silenced(restart(3))).toBe(false);
});

test("unsilence all ends every silence, also of gone agents, and keeps statuses set by hand", () => {
  const { store } = storeWithLog();
  store.applySnapshot("local", snapshot);
  const w2 = agent("w2:p1", { workspace_id: "w2" });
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
    agent_session: { source: "s", agent: "claude", kind: "id", value: "old" },
  });
  store.addActivity("local", other, 9_000);
  expect(store.agent("local", "w1:p1")?.lastActivity).toBe(3_000);
  expect(changes).toHaveLength(1);
});

test("a blocked agent's question holds until its status changes", () => {
  const { store, changes } = storeWithLog();
  const blocked = agent("w1:p1", {
    agent_status: "blocked",
    state_change_seq: 2,
  });
  store.applyAgents("local", [blocked]);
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
  changes.length = 0;

  store.setQuestion("local", blocked, question);
  expect(store.agent("local", "w1:p1")?.question).toEqual(question);
  expect(changes).toHaveLength(1);
  // A poll at the same status count keeps it.
  store.applyAgents("local", [{ ...blocked, terminal_title_stripped: "x" }]);
  expect(store.agent("local", "w1:p1")?.question).toEqual(question);

  // Blocked again at a new status count: the old question goes at once, and
  // a read that started before the change sets nothing.
  const again = { ...blocked, state_change_seq: 3 };
  store.applyAgents("local", [again]);
  expect(store.agent("local", "w1:p1")?.question).toBeNull();
  store.setQuestion("local", blocked, question);
  expect(store.agent("local", "w1:p1")?.question).toBeNull();

  // A question that holds ends when the agent works again.
  store.setQuestion("local", again, question);
  store.applyAgents("local", [
    { ...again, agent_status: "working", state_change_seq: 4 },
  ]);
  expect(store.agent("local", "w1:p1")?.question).toBeNull();
  // An agent that is not blocked takes none.
  store.setQuestion(
    "local",
    agent("w1:p1", { agent_status: "working", state_change_seq: 4 }),
    question,
  );
  expect(store.agent("local", "w1:p1")?.question).toBeNull();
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

test("another agent session in a pane starts without the old last activity", () => {
  const { store } = storeWithLog();
  store.applyAgents("local", [agent("w1:p1")], 1_000);
  store.addActivity("local", agent("w1:p1"), 5_000);
  expect(store.agent("local", "w1:p1")?.lastActivity).toBe(5_000);

  const restored = agent("w1:p1", {
    state_change_seq: 2,
    agent_session: { source: "s", agent: "claude", kind: "id", value: "old" },
  });
  store.applyAgents("local", [restored], 6_000);
  expect(store.agent("local", "w1:p1")?.lastActivity).toBeNull();
});

// ---------------------------------------------------------------------------
// Closed agents

const s = (value: string) => ({
  agent_session: {
    source: "herdr:claude",
    agent: "claude",
    kind: "id" as const,
    value,
  },
});

/** Workspace w1 with tab w1:t1 and sub-agent tab w1:t2, and workspace w2 with one tab and one agent. */
const layout = {
  workspaces: [
    { workspace_id: "w1", label: "first", number: 1 },
    { workspace_id: "w2", label: "second", number: 2 },
  ],
  tabs: [
    { tab_id: "w1:t1", label: "1" },
    { tab_id: "w1:t2", label: "[sub cl] worker" },
    { tab_id: "w2:t1", label: "solo" },
  ],
  agents: [
    agent("w1:p1", s("s1")),
    agent("w1:p2", { ...s("s2"), tab_id: "w1:t2" }),
    agent("w2:p1", { ...s("s3"), workspace_id: "w2", tab_id: "w2:t1" }),
  ],
};

function storeWithClosed() {
  const closed = new ClosedList([]);
  const store = new Store(
    7,
    [{ id: "local", label: "storm" }],
    undefined,
    closed,
  );
  store.applySnapshot("local", layout, 1_000);
  const panes = () => closed.saved().map((e) => e.herdr.pane_id);
  return { store, closed, panes };
}

test("an agent whose pane holds no agent any more is recorded with what the store knew", async () => {
  const { store, closed } = storeWithClosed();
  const key = summaryKey("local", agent("w1:p1", s("s1")));
  store.setSummary(key, stored(null, 2_000));
  store.addActivity("local", agent("w1:p1", s("s1")), 3_000);
  store.changeLabels(key, ["urgent"], []);
  store.changeLabels(lineKey("local", "w1"), ["herdr"], []);

  // The agent exited and left a shell, or its pane closed: either way,
  // Herdr's list no longer has an agent in the pane.
  store.applyAgents("local", layout.agents.slice(1), 9_000);

  const [entry, ...rest] = closed.saved();
  expect(rest).toEqual([]);
  expect(entry).toEqual({
    id: expect.any(String),
    closedAt: 9_000,
    closedBy: "herdr",
    target: "local",
    machine: "storm",
    herdr: agent("w1:p1", s("s1")),
    workspaceLabel: "first",
    tabLabel: "1",
    summary: stored(null, 2_000),
    manualStatus: null,
    // Its own label and its workspace's.
    labels: ["herdr", "urgent"],
    lastActivity: 3_000,
    outdated: true,
  });
  // Once gone, it is recorded once.
  store.applyAgents("local", layout.agents.slice(1), 10_000);
  expect(closed.saved()).toHaveLength(1);
});

test("an entry keeps the status set by hand, with or without a summary", () => {
  const { store, closed } = storeWithClosed();
  const [main, , solo] = layout.agents as [HerdrAgent, HerdrAgent, HerdrAgent];
  store.setSummary(summaryKey("local", main), stored(null));
  store.setManualStatus(summaryKey("local", main), "done");
  store.setManualStatus(summaryKey("local", solo), "in_progress");
  store.applyAgents("local", []);
  expect(
    closed
      .saved()
      .map((e) => [e.herdr.pane_id, e.summary !== null, e.manualStatus]),
  ).toEqual([
    ["w1:p1", true, "done"],
    ["w2:p1", false, "in_progress"],
  ]);
});

test("an entry keeps the labels of the last snapshot that held its agent", () => {
  const { store, closed } = storeWithClosed();
  // A rename while the agent runs shows in its entry.
  const renamed = layout.tabs.map((t) =>
    t.tab_id === "w2:t1" ? { ...t, label: "renamed" } : t,
  );
  store.applySnapshot("local", { ...layout, tabs: renamed });
  // Its pane was the workspace's last, so the next snapshot has neither the
  // tab nor the workspace.
  store.applySnapshot("local", {
    workspaces: layout.workspaces.slice(0, 1),
    tabs: layout.tabs.slice(0, 2),
    agents: layout.agents.slice(0, 2),
  });
  expect(
    closed.saved().map((e) => [e.workspaceLabel, e.tabLabel, e.herdr.pane_id]),
  ).toEqual([["second", "renamed", "w2:p1"]]);
});

test("sub-agents never count as closed, shown or hidden", () => {
  const { store, panes } = storeWithClosed();
  const [main, sub, solo] = layout.agents as [
    HerdrAgent,
    HerdrAgent,
    HerdrAgent,
  ];
  // A hidden sub-agent leaves.
  store.applyAgents("local", [main, solo]);
  // A shown one leaves.
  store.applyAgents("local", [main, sub, solo]);
  store.setSettings({ showSubAgents: true });
  expect(store.agent("local", sub.pane_id)).toBeDefined();
  store.applyAgents("local", [main, solo]);
  expect(panes()).toEqual([]);
});

test("hiding sub-agents, a rename into a sub-agent tab, and a new session in the pane are no closes", () => {
  const { store, panes } = storeWithClosed();
  store.setSettings({ showSubAgents: true });
  store.setSettings({ showSubAgents: false });
  const tabs = layout.tabs.map((t) =>
    t.tab_id === "w2:t1" ? { ...t, label: "[sub] solo" } : t,
  );
  store.applySnapshot("local", { ...layout, tabs });
  expect(store.agent("local", "w2:p1")).toBeUndefined();
  // As after Claude's /clear.
  store.applyAgents("local", [
    agent("w1:p1", s("s1-cleared")),
    ...layout.agents.slice(1),
  ]);
  expect(panes()).toEqual([]);
});

test("an agent in a tab that no snapshot named is not recorded", () => {
  const { store, panes } = storeWithClosed();
  store.setSettings({ showSubAgents: true });
  store.applyAgents("local", [
    ...layout.agents,
    agent("w3:p1", { tab_id: "w3:t1" }),
  ]);
  expect(store.agent("local", "w3:p1")).toBeDefined();
  store.applyAgents("local", layout.agents);
  expect(panes()).toEqual([]);
});

test("an agent whose session shows up again leaves the list, but not one without a session", () => {
  const closed = new ClosedList([]);
  const store = new Store(
    7,
    [
      { id: "local", label: "storm" },
      { id: "m1", label: "agent-1" },
    ],
    undefined,
    closed,
  );
  const tabs = [{ tab_id: "w1:t1", label: "1" }];
  const snap = (agents: HerdrAgent[]) => ({ workspaces: [], tabs, agents });
  store.applySnapshot("local", snap([agent("w1:p1", s("s1")), agent("w1:p2")]));
  store.applySnapshot("m1", snap([agent("w1:p1", s("s1"))]));
  store.applySnapshot("local", snap([]));
  store.applySnapshot("m1", snap([]));
  expect(closed.saved()).toHaveLength(3);

  // After a Herdr restart: the session is back, in another pane. A new agent
  // without a session in the old pane is not the same agent.
  store.applySnapshot("local", snap([agent("w1:p7", s("s1")), agent("w1:p2")]));
  expect(closed.saved().map((e) => [e.target, e.herdr.pane_id])).toEqual([
    ["local", "w1:p2"],
    ["m1", "w1:p1"],
  ]);
});

test("a close by the dashboard is marked, and the mark goes with it", () => {
  const { store, closed } = storeWithClosed();
  store.setClosing("local", "w1:p1", true);
  store.setClosing("local", "w2:p1", true);
  // The close of w2:p1 failed.
  store.setClosing("local", "w2:p1", false);
  store.applyAgents("local", []);
  // A new agent in the same pane closes in Herdr.
  store.applyAgents("local", [agent("w1:p1", s("s4"))]);
  store.applyAgents("local", []);
  expect(closed.saved().map((e) => [e.herdr.pane_id, e.closedBy])).toEqual([
    ["w1:p1", "dashboard"],
    ["w2:p1", "herdr"],
    ["w1:p1", "herdr"],
  ]);
});

test("a close mark ends with its pane, also when the store stopped showing the pane first", () => {
  const { store, closed } = storeWithClosed();
  const [main, sub, solo] = layout.agents as [
    HerdrAgent,
    HerdrAgent,
    HerdrAgent,
  ];
  // The dashboard closes a shown sub-agent, and sub-agents hide again
  // before the next poll.
  store.setSettings({ showSubAgents: true });
  store.setClosing("local", sub.pane_id, true);
  store.setSettings({ showSubAgents: false });
  store.applyAgents("local", [main, solo]);
  // Later, another agent gets the pane ID and closes in Herdr.
  const next = agent(sub.pane_id, s("s9"));
  store.applyAgents("local", [main, solo, next]);
  store.applyAgents("local", [main, solo]);
  expect(closed.saved().map((e) => [e.herdr.pane_id, e.closedBy])).toEqual([
    [sub.pane_id, "herdr"],
  ]);
});

test("labels stay with an agent's session and with a workspace, and a rename reaches sessions that are gone", () => {
  const { store, changes } = storeWithLog();
  const session = (value: string) => ({
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id" as const,
      value,
    },
  });
  const first = agent("w1:p1", session("one"));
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

  // Another session in the pane, as after /clear, has none of the agent's.
  store.applyAgents("local", [agent("w1:p1", session("two"))]);
  expect(labels()).toEqual([[], ["topic"]]);
  // A rename also reaches the first session, which is gone. Onto a label that exists, it merges.
  expect(store.renameLabel("urgent", "herdr")).toBe(1);
  expect(store.renameLabel("topic", "herdr")).toBe(1);
  store.applyAgents("local", [first]);
  expect(labels()).toEqual([["herdr"], ["herdr"]]);

  // Without its last label, an entry leaves the file.
  expect(store.renameLabel("herdr", null)).toBe(2);
  expect(labels()).toEqual([[], []]);
  expect(store.saved().labels).toEqual({});
});

test("an agent without a session keeps its labels with its pane, until its session shows up or it leaves", () => {
  const { store } = storeWithLog();
  const session = {
    agent_session: {
      source: "herdr:codex",
      agent: "codex",
      kind: "id" as const,
      value: "s1",
    },
  };
  const labels = () => store.state().targets[0]?.agents[0]?.labels;
  store.applySnapshot("local", { ...snapshot, agents: [agent("w1:p1")] });
  store.changeLabels(summaryKey("local", agent("w1:p1")), ["urgent"], []);
  // After a restart, a settings change before the first snapshot builds the
  // views from the store's own, empty list. That is no news from Herdr, so
  // the labels stay.
  const restarted = new Store(
    7,
    [{ id: "local", label: "storm" }],
    store.saved(),
  );
  restarted.setSettings({ showSubAgents: true });
  restarted.applySnapshot("local", { ...snapshot, agents: [agent("w1:p1")] });
  expect(restarted.state().targets[0]?.agents[0]?.labels).toEqual(["urgent"]);

  store.changeLabels(summaryKey("local", agent("w1:p1")), [], ["today"]);
  // Herdr reports the session at the agent's first prompt. The labels that
  // Robert took off move too.
  store.applyAgents("local", [agent("w1:p1", session)]);
  expect(labels()).toEqual(["urgent"]);
  expect(store.saved().labels).toEqual({ "local session s1": ["urgent"] });
  expect(store.saved().removedLabels).toEqual({
    "local session s1": ["today"],
  });

  // An agent that leaves without a session takes its labels along: a later
  // agent in a pane of the same ID has none.
  store.applyAgents("local", [agent("w1:p2")]);
  store.changeLabels(summaryKey("local", agent("w1:p2")), ["herdr"], []);
  store.applyAgents("local", []);
  store.applyAgents("local", [agent("w1:p2")]);
  expect(labels()).toEqual([]);
  expect(store.saved().labels).toEqual({ "local session s1": ["urgent"] });
  // A workspace's key remembers no removal.
  store.changeLabels(lineKey("local", "w1"), [], ["herdr"]);
  expect(Object.keys(store.saved().removedLabels)).toEqual([
    "local session s1",
  ]);
});

test("a started agent gets its start's labels once Herdr lists it, for a minute at most", () => {
  const { store } = storeWithLog();
  const labels = () => store.state().targets[0]?.agents[0]?.labels;
  store.labelStarted("local", "w1:p1", ["urgent"], 0);
  store.labelStarted("local", "w1:p2", ["herdr"], 0);
  // The pane holds a shell until the agent's process runs.
  store.applyAgents("local", [], 1000);
  store.applyAgents("local", [agent("w1:p1")], 2000);
  expect(labels()).toEqual(["urgent"]);
  // They are the agent's own from then on, and Robert can take them off.
  store.changeLabels(summaryKey("local", agent("w1:p1")), [], ["urgent"]);
  store.applyAgents("local", [agent("w1:p1")], 3000);
  expect(labels()).toEqual([]);

  // No agent came, and a later pane can have the same ID.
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
    agent("w2:p1", { workspace_id: "w2", cwd: "/tmp" }),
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
    workspaces: [{ workspace_id: "w2", label: "renamed", number: 2 }],
    agents: [agent("w1:p1", { cwd: "/tmp" }), agents[1] as HerdrAgent],
  });
  expect(labels()).toEqual(["", ""]);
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
