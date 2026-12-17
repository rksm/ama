import { expect, test } from "bun:test";
import { editTeam, isTeamEdit } from "../view/team-settings.ts";
import {
  buildView,
  DEFAULT_FILTERS,
  viewJson,
  visibleTeam,
} from "../view/view.ts";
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

test("a missed step has its own clock, independent of other workers, and dismissal sticks to its source", () => {
  const { store, worker } = setup();
  const id = "lab:worker";
  const member = () =>
    store.agent("local", "lead")?.team?.find((m) => m.id === id);
  const stamp = member()?.stamp;
  if (!stamp) throw new Error("Missing worker stamp");
  const at = Date.now();
  const followUp = { at, block: "1.0.a", text: "Review the build" };
  const digest = {
    id,
    stamp,
    work: "Build",
    next: "Waiting on review",
    followUp,
    result: { at, block: "2.0.b", text: "Built" },
  };
  const summary = {
    summary: {
      work: "Ship",
      status: "in_progress" as const,
      next: "Review",
      links: [],
    },
    lastActivity: at,
    ranAt: at,
    conversation: null,
    stateChangeSeq: 1,
    runMs: 1,
    effort: "low",
    teamTopics: { [id]: "Release" },
    team: [digest],
  };
  store.applyAgentMeta("local", "lead", { summary });
  expect(member()).toMatchObject({ ...digest, topic: "Release" });
  const minute = 60_000;
  const reports = (now: number) =>
    buildView(store.state(), { ...DEFAULT_FILTERS, checkOnly: true }, now)
      .shown;
  store.setMemberActivity("remote", worker, {
    conversation: null,
    at: at + 14 * minute,
    background: false,
  });
  expect(reports(at + 15 * minute - 1)).toHaveLength(0);
  expect(reports(at + 15 * minute)[0]?.advisory).toContain(followUp.text);
  const lead = store.agent("local", "lead");
  if (!lead) throw new Error("Missing lead");
  const working = {
    ...lead,
    record: { ...lead.record, status: "working" as const },
  };
  const due = (view: typeof lead, minutes: number) =>
    visibleTeam(view, at + minutes * minute)?.find((m) => m.id === id)
      ?.followUp;
  expect(due(working, 59)).toBeUndefined();
  expect(due(working, 60)).toEqual(followUp);
  expect(due({ ...lead, phaseSince: at + 10 * minute }, 20)).toBeUndefined();
  const handoff = {
    ...lead,
    summary: {
      ...summary,
      summary: {
        ...summary.summary,
        waitingOn: { ...followUp, text: "Build team" },
      },
    },
  };
  expect(due(handoff, 60)).toBeUndefined();
  expect(due(handoff, 24 * 60)).toEqual(followUp);
  const wait = {
    id: "1",
    agent: "lead",
    setAt: at,
    by: at + 2 * 60 * minute,
    check: null,
    every: 0,
    prompt: "Check",
    fired: null,
    error: null,
  };
  expect(
    due(
      {
        ...lead,
        record: {
          ...lead.record,
          runner: { ...lead.record.runner, waits: [wait] },
        },
      },
      60,
    ),
  ).toBeUndefined();
  const dismissed = editTeam(
    { summary },
    { action: "dismiss", id, block: followUp.block },
    [],
  );
  store.applyAgentMeta("local", "lead", dismissed);
  expect(member()?.followUp).toBeUndefined();
  expect(member()?.result).toEqual(digest.result);
  store.applyAgentMeta("local", "lead", {
    ...dismissed,
    summary: {
      ...summary,
      team: [{ ...digest, followUp: { ...followUp, block: "3.0.c" } }],
    },
  });
  expect(member()?.followUp?.block).toBe("3.0.c");
  store.applyAgents("remote", [
    {
      ...worker,
      conversation: {
        agent: "claude",
        source: "herdr:claude",
        kind: "id",
        value: "new",
      },
    },
  ]);
  expect(member()?.followUp).toBeUndefined();
  expect(member()?.topic).toBe("Release");
});
