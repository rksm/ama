import { expect, test } from "bun:test";
import type { HerdrAgent } from "../herdr/client.ts";
import { type Change, Store } from "./state.ts";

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

function storeWithLog() {
  const store = new Store(7, [{ id: "local", label: "storm" }]);
  const changes: Change[] = [];
  store.listen((change) => changes.push(change));
  return { store, changes };
}

const snapshot = {
  workspaces: [
    { workspace_id: "w2", label: "second", number: 2 },
    { workspace_id: "w1", label: "first", number: 1 },
  ],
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

test("a poll pushes only the agent whose status changed and stamps its activity", () => {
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
  expect(change.upsert[0]?.lastActivity).toBe(5_000);
  expect(change.remove).toEqual([]);
});

test("a new title pushes the agent but keeps its last activity", () => {
  const { store, changes } = storeWithLog();
  store.applyAgents("local", [agent("w1:p1")], 1_000);
  store.applyAgents("local", [agent("w1:p1", { state_change_seq: 2 })], 2_000);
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
