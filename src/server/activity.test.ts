import { expect, test } from "bun:test";
import type { Transcript } from "../ai/transcript.ts";
import type { PendingQuestion } from "../conversation/question.ts";
import type { Tasks } from "../conversation/tasks.ts";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import { trackActivity } from "./activity.ts";
import { until } from "./fixtures/until.ts";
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
  const model = async () => ({ model: "claude-opus-5-5", effort: "high" });
  const stop = trackActivity(store, [local], read, ask, undefined, model);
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
  expect(store.agent("local", "w1:p1")?.model).toEqual({
    model: "claude-opus-5-5",
    effort: "high",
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

test("a status change sets the last activity only for an agent whose transcript gives no time", async () => {
  const store = new Store(7, [local]);
  const message = "2026-11-02T10:00:00.000Z";
  const read = async (a: HerdrAgent): Promise<Transcript> => ({
    lastActivity: a.pane_id === "w1:p1" ? message : null,
    excerpt: null,
    firstPrompt: null,
    context: null,
  });
  const stop = trackActivity(store, [local], read);
  const snapshot = (seq: number) =>
    store.applySnapshot("local", {
      workspaces: [],
      tabs,
      agents: [
        agent("w1:p1", { state_change_seq: seq }),
        agent("w1:p2", { state_change_seq: seq }),
      ],
    });
  snapshot(7);
  await Bun.sleep(5);
  // An agent the store first shows has no status change to count.
  expect(store.agent("local", "w1:p2")?.lastActivity).toBeNull();

  // A Herdr restart resets the status counts.
  const before = Date.now();
  snapshot(1);
  await Bun.sleep(5);
  expect(store.agent("local", "w1:p1")?.lastActivity).toBe(Date.parse(message));
  expect(store.agent("local", "w1:p2")?.lastActivity).toBeGreaterThanOrEqual(
    before,
  );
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

test("a blocked agent without a question is asked once more", async () => {
  const store = new Store(7, [local]);
  const read = async (): Promise<Transcript> => ({
    lastActivity: null,
    excerpt: null,
    firstPrompt: null,
    context: null,
  });
  // Claude writes the question's call after the first read.
  const answers = [null, question, null];
  let asks = 0;
  const ask = async () => answers[asks++] ?? null;
  const stop = trackActivity(
    store,
    [local],
    read,
    ask,
    undefined,
    undefined,
    10_000,
    10,
  );
  store.applySnapshot("local", {
    workspaces: [],
    tabs,
    agents: [agent("w1:p1", { agent_status: "blocked" })],
  });
  await Bun.sleep(5);
  expect(asks).toBe(1);
  expect(store.agent("local", "w1:p1")?.question).toBeNull();
  await Bun.sleep(40);
  expect(asks).toBe(2);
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

test("the tasks of a working Claude agent are read again while it works", async () => {
  const store = new Store(7, [local]);
  const polls: string[] = [];
  const tasks = async (a: HerdrAgent): Promise<Tasks | null> => {
    polls.push(a.pane_id);
    return {
      list: [{ id: "1", subject: "Build", active: null, status: "pending" }],
      background: [],
    };
  };
  const read = async (): Promise<Transcript> => ({
    lastActivity: null,
    excerpt: null,
    firstPrompt: null,
    context: null,
  });
  // Only an online machine's agents are polled.
  store.setStatus("local", "online");
  const stop = trackActivity(
    store,
    [local],
    read,
    undefined,
    tasks,
    async () => ({ model: null, effort: null }),
    10,
  );
  const claude = {
    source: "herdr:claude",
    agent: "claude",
    kind: "id" as const,
    value: "s1",
  };
  store.applySnapshot("local", {
    workspaces: [],
    tabs,
    agents: [
      agent("w1:p1", { agent_status: "working", agent_session: claude }),
      agent("w1:p2", { agent_status: "idle", agent_session: claude }),
      agent("w1:p3", {
        agent: "codex",
        agent_status: "working",
        agent_session: { ...claude, agent: "codex", value: "t1" },
      }),
    ],
  });
  await Bun.sleep(35);
  stop();
  // Each agent once at its first sight; then only the working Claude agent.
  expect(polls.filter((p) => p !== "w1:p1").sort()).toEqual(["w1:p2", "w1:p3"]);
  expect(polls.filter((p) => p === "w1:p1").length).toBeGreaterThan(2);
  expect(store.agent("local", "w1:p1")?.tasks?.list[0]?.subject).toBe("Build");
});

test("a runner's agent takes its request, context, and model from its record, and its screen stays unread", async () => {
  const { store, reads, asks, stop, snapshot } = setup();
  const runner = (seq: number, requests: unknown[]) =>
    agent("a1", {
      agent_status: requests.length ? "blocked" : "idle",
      state_change_seq: seq,
      runner: {
        requests: requests as never,
        queue: [],
        turns: 1,
        readTurns: 1,
        parent: null,
        profile: "claude",
        notes: [],
        closed: null,
        model: "claude-haiku-5-5",
        effort: null,
        permissionMode: null,
        asks: false,
        context: { tokens: 1_000, window: 200_000 },
        run: null,
        rewind: null,
        proto: 1,
      },
    });
  snapshot([runner(1, [{ id: "r1", kind: "choice", question, endsAt: null }])]);
  await until(
    () => store.agent("local", "a1")?.model?.effort === "high",
    "the transcript's read",
  );
  stop();
  expect(reads).toEqual(["a1"]);
  expect(asks).toEqual([]);
  const view = store.agent("local", "a1");
  // The form names the request by its ID, and the record names the harness.
  expect(view?.question).toEqual({
    ...question,
    agent: "claude",
    callId: "r1",
    kind: "choice",
    endsAt: null,
  });
  expect(view?.context).toEqual({ tokens: 1_000, window: 200_000 });
  // The record's model wins, and the transcript names the effort.
  expect(view?.model).toEqual({ model: "claude-haiku-5-5", effort: "high" });

  // The question goes with the request.
  snapshot([runner(2, [])]);
  expect(store.agent("local", "a1")?.question).toBeNull();
});
