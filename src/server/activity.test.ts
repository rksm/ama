import { expect, test } from "bun:test";
import type { Transcript } from "../ai/transcript.ts";
import type { PendingQuestion } from "../conversation/question.ts";
import type { TaskLines } from "../conversation/read.ts";
import type { Tasks } from "../conversation/tasks.ts";
import { trackActivity } from "./activity.ts";
import { record } from "./fixtures/record.ts";
import { until } from "./fixtures/until.ts";
import type { Target } from "./machine.ts";
import { agentOf, type RecordView } from "./records.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "storm", ssh: null };
/** The record's fields of an agent that another agent started. */
const subAgent = { runner: agentOf(record({ parent: "w1:p1" })).runner };

function agent(pane: string, patch: Partial<RecordView> = {}): RecordView {
  return {
    id: pane,
    workspaceId: "w1",
    harness: "claude",
    status: "idle",
    seq: 1,
    unread: false,
    runner: agentOf(record({})).runner,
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
  const store = new Store([local]);
  const reads: string[] = [];
  const read = async (a: RecordView): Promise<Transcript> => {
    reads.push(a.id);
    return {
      lastActivity: "2026-11-02T10:00:00.000Z",
      excerpt: null,
      firstPrompt: null,
      context: { tokens: 420_000, window: 1_000_000 },
    };
  };
  const model = async () => ({ model: "claude-opus-5-5", effort: "high" });
  const stop = trackActivity(store, [local], read, undefined, model);
  const snapshot = (agents: RecordView[]) =>
    store.applySnapshot("local", { workspaces: [], agents });
  return { store, reads, stop, snapshot };
}

test("the transcript is read when an agent appears and after a status change only", async () => {
  const { store, reads, stop, snapshot } = setup();
  snapshot([agent("w1:p1")]);
  await Bun.sleep(5);
  expect(reads).toEqual(["w1:p1"]);
  expect(store.agent("local", "w1:p1")?.lastActivity).toBe(
    Date.parse("2026-11-02T10:00:00.000Z"),
  );
  expect(store.agent("local", "w1:p1")?.model).toEqual({
    model: "claude-opus-5-5",
    effort: "high",
  });

  // A change with a new name but the same status count reads nothing.
  store.applyAgents("local", [agent("w1:p1", { name: "x" })]);
  await Bun.sleep(5);
  expect(reads).toEqual(["w1:p1"]);

  store.applyAgents("local", [agent("w1:p1", { seq: 2 })]);
  await Bun.sleep(5);
  expect(reads).toEqual(["w1:p1", "w1:p1"]);

  // Another conversation, as after a switch, is another transcript.
  const conversation = {
    source: "s",
    agent: "claude" as const,
    kind: "id" as const,
    value: "other",
  };
  store.applyAgents("local", [agent("w1:p1", { seq: 2, conversation })]);
  await Bun.sleep(5);
  expect(reads).toEqual(["w1:p1", "w1:p1", "w1:p1"]);
  stop();
});

test("a status change sets the last activity only for an agent whose transcript gives no time", async () => {
  const store = new Store([local]);
  const message = "2026-11-02T10:00:00.000Z";
  const read = async (a: RecordView): Promise<Transcript> => ({
    lastActivity: a.id === "w1:p1" ? message : null,
    excerpt: null,
    firstPrompt: null,
    context: null,
  });
  const stop = trackActivity(store, [local], read);
  const snapshot = (seq: number) =>
    store.applySnapshot("local", {
      workspaces: [],
      agents: [agent("w1:p1", { seq: seq }), agent("w1:p2", { seq: seq })],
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

test("hidden sub-agents are never read", async () => {
  const { reads, stop, snapshot } = setup();
  snapshot([agent("w1:p1"), agent("w1:p2", subAgent)]);
  await Bun.sleep(5);
  expect(reads).toEqual(["w1:p1"]);
  stop();
});

test("queued reads of agents that left are dropped, and stop drops the rest", async () => {
  const store = new Store([local]);
  const reads: string[] = [];
  let release = () => {};
  const read = async (a: RecordView): Promise<Transcript> => {
    reads.push(a.id);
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
  store.applySnapshot("local", { workspaces: [], agents });
  await Bun.sleep(1);
  expect(reads).toHaveLength(4);

  // w1:p4 leaves while its read waits; then tracking stops.
  store.applyAgents(
    "local",
    agents.filter((a) => a.id !== "w1:p4"),
  );
  stop();
  release();
  await Bun.sleep(5);
  expect(reads).toHaveLength(4);
});

test("the tasks of a working Claude agent are read again while it works, from the lines of the last read", async () => {
  const store = new Store([local]);
  const polls: string[] = [];
  /** The end of the lines that each read of w1:p1 got from the read before. */
  const given: (number | null)[] = [];
  const tasks = async (
    a: RecordView,
    _ssh: Target["ssh"],
    kept?: TaskLines,
  ): Promise<{ tasks: Tasks; kept: TaskLines }> => {
    polls.push(a.id);
    if (a.id === "w1:p1") given.push(kept?.end ?? null);
    return {
      tasks: {
        list: [{ id: "1", subject: "Build", active: null, status: "pending" }],
        background: [],
      },
      kept: { file: "f", end: given.length, text: "" },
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
  const agents = (p1: Partial<RecordView>) => [
    agent("w1:p1", { status: "working", conversation: claude, ...p1 }),
    agent("w1:p2", { status: "idle", conversation: claude }),
    agent("w1:p3", {
      harness: "codex",
      status: "working",
      conversation: { ...claude, agent: "codex", value: "t1" },
    }),
    agent("w1:p4", {
      harness: "antigravity",
      status: "working",
      conversation: { ...claude, agent: "antigravity", value: "a1" },
    }),
  ];
  store.applySnapshot("local", { workspaces: [], agents: agents({}) });
  await Bun.sleep(35);
  // The turn's end reads from the last lines too, which then go.
  store.applyAgents("local", agents({ status: "idle", seq: 2 }));
  await Bun.sleep(5);
  store.applyAgents("local", agents({ status: "working", seq: 3 }));
  await Bun.sleep(5);
  stop();
  expect(given.at(-1)).toBeNull();
  expect(given.slice(0, -1)).toEqual(
    given.slice(0, -1).map((_, i) => (i === 0 ? null : i)),
  );
  // Each agent once at its first sight; then only the working Claude and Antigravity agents.
  expect(polls.filter((p) => p !== "w1:p1" && p !== "w1:p4").sort()).toEqual([
    "w1:p2",
    "w1:p3",
  ]);
  expect(given.length).toBeGreaterThan(4);
  expect(polls.filter((p) => p === "w1:p4").length).toBeGreaterThan(2);
  expect(store.agent("local", "w1:p1")?.tasks?.list[0]?.subject).toBe("Build");
  expect(store.agent("local", "w1:p4")?.tasks?.list[0]?.subject).toBe("Build");
});

test("a runner's agent takes its request, context, and model from its record", async () => {
  const { store, reads, stop, snapshot } = setup();
  const runner = (seq: number, requests: unknown[]) =>
    agent("a1", {
      status: requests.length ? "blocked" : "idle",
      seq: seq,
      runner: {
        activity: "working",
        requests: requests as never,
        queue: [],
        rev: 1,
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
        needsRestart: null,
        background: [],
      },
    });
  snapshot([runner(1, [{ id: "r1", kind: "choice", question, endsAt: null }])]);
  await until(
    () => store.agent("local", "a1")?.model?.effort === "high",
    "the transcript's read",
  );
  stop();
  expect(reads).toEqual(["a1"]);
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
