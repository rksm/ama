import { expect, test } from "bun:test";
import type { Transcript } from "../ai/transcript.ts";
import type { PendingQuestion } from "../conversation/question.ts";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import { trackActivity } from "./activity.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "storm", ssh: null };
const tabs = [
  { tab_id: "w1:t1", label: "1" },
  { tab_id: "w1:t2", label: "[sub cl] worker" },
];

function agent(pane: string, patch: Partial<HerdrAgent> = {}): HerdrAgent {
  return {
    pane_id: pane,
    workspace_id: "w1",
    tab_id: "w1:t1",
    agent: "claude",
    agent_status: "idle",
    state_change_seq: 1,
    ...patch,
  };
}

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

function setup() {
  const store = new Store(7, [local]);
  const reads: string[] = [];
  const asks: string[] = [];
  const read = async (a: HerdrAgent): Promise<Transcript> => {
    reads.push(a.pane_id);
    return {
      lastActivity: "2026-11-02T10:00:00.000Z",
      excerpt: null,
      firstPrompt: null,
      context: { tokens: 420_000, window: 1_000_000 },
    };
  };
  const ask = async (a: HerdrAgent) => {
    asks.push(a.pane_id);
    return question;
  };
  const stop = trackActivity(store, [local], read, ask);
  const snapshot = (agents: HerdrAgent[]) =>
    store.applySnapshot("local", { workspaces: [], tabs, agents });
  return { store, reads, asks, stop, snapshot };
}

test("the transcript is read when an agent appears and after a status change only", async () => {
  const { store, reads, stop, snapshot } = setup();
  snapshot([agent("w1:p1")]);
  await Bun.sleep(5);
  expect(reads).toEqual(["w1:p1"]);
  expect(store.agent("local", "w1:p1")?.lastActivity).toBe(
    Date.parse("2026-11-02T10:00:00.000Z"),
  );
  expect(store.agent("local", "w1:p1")?.context).toEqual({
    tokens: 420_000,
    window: 1_000_000,
  });

  // A poll with a new title but the same status count reads nothing.
  store.applyAgents("local", [
    agent("w1:p1", { terminal_title_stripped: "x" }),
  ]);
  await Bun.sleep(5);
  expect(reads).toEqual(["w1:p1"]);

  store.applyAgents("local", [agent("w1:p1", { state_change_seq: 2 })]);
  await Bun.sleep(5);
  expect(reads).toEqual(["w1:p1", "w1:p1"]);
  stop();
});

test("the question is read only for a blocked agent", async () => {
  const { store, asks, stop, snapshot } = setup();
  snapshot([agent("w1:p1")]);
  await Bun.sleep(5);
  expect(asks).toEqual([]);

  store.applyAgents("local", [
    agent("w1:p1", { agent_status: "blocked", state_change_seq: 2 }),
  ]);
  await Bun.sleep(5);
  expect(asks).toEqual(["w1:p1"]);
  expect(store.agent("local", "w1:p1")?.question).toEqual(question);
  stop();
});

test("hidden sub-agents are never read", async () => {
  const { reads, stop, snapshot } = setup();
  snapshot([agent("w1:p1"), agent("w1:p2", { tab_id: "w1:t2" })]);
  await Bun.sleep(5);
  expect(reads).toEqual(["w1:p1"]);
  stop();
});

test("queued reads of agents that left are dropped, and stop drops the rest", async () => {
  const store = new Store(7, [local]);
  const reads: string[] = [];
  let release = () => {};
  const read = async (a: HerdrAgent): Promise<Transcript> => {
    reads.push(a.pane_id);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      lastActivity: null,
      excerpt: null,
      firstPrompt: null,
      context: null,
    };
  };
  const stop = trackActivity(store, [local], read);
  const agents = Array.from({ length: 6 }, (_, i) => agent(`w1:p${i}`));
  store.applySnapshot("local", { workspaces: [], tabs, agents });
  await Bun.sleep(1);
  expect(reads).toHaveLength(4);

  // w1:p4 leaves while its read waits; then tracking stops.
  store.applyAgents(
    "local",
    agents.filter((a) => a.pane_id !== "w1:p4"),
  );
  stop();
  release();
  await Bun.sleep(5);
  expect(reads).toHaveLength(4);
});
