import { expect, test } from "bun:test";
import { editTeam, isTeamEdit } from "../view/team-settings.ts";
import { buildView, DEFAULT_FILTERS, viewJson } from "../view/view.ts";
import { record } from "./fixtures/record.ts";
import { agentOf } from "./records.ts";
import { Store } from "./state.ts";

function setup() {
  const store = new Store([
    { id: "local", label: "home" },
    { id: "remote", label: "lab" },
  ]);
  for (const id of ["local", "remote"]) store.setStatus(id, "online");
  const lead = agentOf(record({ id: "lead" }));
  const worker = agentOf(
    record({ id: "worker", parent: "lead", activity: "working" }),
  );
  const helper = agentOf(record({ id: "helper", parent: "worker" }));
  const peer = agentOf(record({ id: "peer" }));
  store.applyAgents("local", [lead]);
  store.applyAgents("remote", [worker, helper, peer]);
  return { store, lead, worker, helper, peer };
}

test("a team spans machines and nested workers, without revealing extra overview rows", () => {
  const { store, worker, helper, peer } = setup();
  const lead = () => store.agent("local", "lead");
  expect(lead()?.workers).toBe(1);
  expect(lead()?.team?.map((m) => m.id)).toEqual(["lab:helper", "lab:worker"]);
  expect(store.agent("remote", "worker")).toBeUndefined();
  expect(store.worker("remote", "worker")?.record.id).toBe("worker");
  const linked = editTeam({}, { action: "add", id: "lab:peer" }, []);
  const moved = editTeam(
    linked,
    { action: "move", id: "lab:peer", topic: "Client" },
    [],
  );
  store.applyAgentMeta(
    "local",
    "lead",
    editTeam(moved, { action: "rename", from: "Client", topic: "Tests" }, [
      "lab:peer",
    ]),
  );
  expect(lead()?.team?.find((m) => m.linked)).toMatchObject({
    id: "lab:peer",
    topic: "Tests",
  });
  expect(peer.runner.parent).toBeNull();
  store.applyAgentMeta(
    "local",
    "lead",
    editTeam(moved, { action: "remove", id: "lab:peer" }, []),
  );
  expect(lead()?.team).toHaveLength(2);
  store.applyAgents("remote", [
    worker,
    helper,
    peer,
    agentOf(record({ id: "lead" })),
  ]);
  expect(lead()?.team).toBeUndefined();
  expect(store.agent("remote", "lead")?.workers).toBe(1);
  expect(isTeamEdit({ action: "move", id: "lab:peer", topic: "  " })).toBe(
    false,
  );
  expect(
    isTeamEdit({ action: "dismiss", id: "lab:peer", block: "not a block" }),
  ).toBe(false);
});

test("one hidden worker request surfaces the working lead exactly once and stays with its owner when shown", () => {
  const { store, worker, lead } = setup();
  const request = {
    id: "x",
    kind: "choice" as const,
    harnessId: "x",
    endsAt: null,
    endsWithPrompt: false,
    question: {
      agent: "fake" as const,
      tool: "ask",
      callId: "x",
      questions: [],
    },
  };
  store.applyAgents("local", [{ ...lead, status: "working" }]);
  store.applyAgents("remote", [
    {
      ...worker,
      status: "blocked",
      runner: { ...worker.runner, requests: [request] },
    },
  ]);
  const filters = {
    ...DEFAULT_FILTERS,
    statuses: ["blocked", "needs_you"] as const,
  };
  const rows = () =>
    buildView(
      store.state(),
      { ...filters, statuses: [...filters.statuses] },
      Date.now(),
    ).shown.map((r) => r.agent.record.id);
  expect(rows()).toEqual(["lead"]);
  const item = viewJson(store.state(), DEFAULT_FILTERS, Date.now()).groups[0]
    ?.agents[0];
  expect(item).toMatchObject({
    working: true,
    attention: "worker",
    requestCount: 1,
  });
  store.setSettings({ showSubAgents: true });
  expect(rows()).toEqual(["worker"]);
  store.setStatus("remote", "offline");
  expect(store.agent("local", "lead")?.team?.[0]?.state).toBe("State unknown");
});
