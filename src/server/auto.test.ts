import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { startAutoSummaries } from "./auto.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { record } from "./fixtures/record.ts";
import { type AgentStatus, agentOf, type RecordView } from "./records.ts";
import type { RefreshRequest } from "./refresh.ts";
import { Store, type StoredSummary, summaryKey } from "./state.ts";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const wait = (ms: number) => jest.advanceTimersByTime(ms);

// config.yaml's default times, in ms.
const AGENT_MS = DEFAULT_CONFIG.autoSummaries.delay * 1000;
const LINE_MS = DEFAULT_CONFIG.autoSummaries.lineQuiet * 1000;
const LINE_MAX_MS = DEFAULT_CONFIG.autoSummaries.lineMax * 1000;

function agent(pane: string, status: AgentStatus, seq: number): RecordView {
  return {
    id: pane,
    workspaceId: "w1",
    harness: "claude",
    status: status,
    seq: seq,
    unread: false,
    runner: agentOf(record({})).runner,
  };
}

/**
 * A store with two idle agents, the automatic summaries, and a log of what
 * they ask the refresher. As in the server, they start before the first
 * snapshot.
 */
function setup(
  autoSummaries = true,
  summaries: Record<string, StoredSummary> = {},
) {
  const store = new Store([{ id: "local", label: "storm" }]);
  for (const [key, summary] of Object.entries(summaries))
    store.setSummary(key, summary);
  store.setSettings({ autoSummaries });
  store.setStatus("local", "online");
  const calls: string[] = [];
  const stop = startAutoSummaries(store, {
    refresh: (request: RefreshRequest) => {
      calls.push(`summarize ${request.paneId}`);
      return { queued: 1, done: Promise.resolve() };
    },
    refreshLine: (_target, workspaceId) => {
      calls.push(`line ${workspaceId}`);
    },
  });
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "first", number: 1, folder: "/work" }],
    agents: [agent("w1:p1", "idle", 1), agent("w1:p2", "idle", 1)],
  });
  let seq = 1;
  /** Sets both agents' statuses, idle unless named. Each call counts up the status count. */
  const set = (statuses: Record<string, AgentStatus>) => {
    seq++;
    store.applyAgents(
      "local",
      ["w1:p1", "w1:p2"].map((pane) =>
        agent(pane, statuses[pane] ?? "idle", seq),
      ),
    );
  };
  return { store, calls, set, stop };
}

test("a turn's start and its end each summarize the agent once, after the delay", () => {
  const { calls, set } = setup();
  set({ "w1:p1": "working" });
  wait(AGENT_MS - 1);
  expect(calls).toEqual([]);
  wait(1);
  expect(calls).toEqual(["summarize w1:p1"]);

  // Within a turn, a dialog changes nothing.
  set({ "w1:p1": "blocked" });
  wait(AGENT_MS);
  expect(calls).toEqual(["summarize w1:p1"]);

  set({ "w1:p1": "idle" });
  wait(AGENT_MS);
  expect(calls).toEqual(["summarize w1:p1", "summarize w1:p1"]);
});

test("an agent whose summary is outdated when the server first sees it gets a summary, while the switch is on", () => {
  // The first agent worked while the server was down: its status count moved on.
  const summary = (stateChangeSeq: number): StoredSummary => ({
    summary: { work: "Work", status: "in_progress", next: "Next.", links: [] },
    ranAt: 1,
    lastActivity: null,
    stateChangeSeq,
    effort: "low",
    runMs: 1,
  });
  const summaries = {
    "local w1:p1": summary(0),
    "local w1:p2": summary(1),
  };
  const on = setup(true, summaries);
  wait(AGENT_MS);
  expect(on.calls).toEqual(["summarize w1:p1"]);
  // The next sight is no first one.
  on.set({});
  wait(AGENT_MS);
  expect(on.calls).toEqual(["summarize w1:p1"]);

  const off = setup(false, summaries);
  wait(AGENT_MS);
  expect(off.calls).toEqual([]);
});

test("first sight of an unsummarized running agent starts its initial summary promptly", () => {
  const { store, calls } = setup();
  store.applyAgents("local", [agent("w1:new", "working", 1)]);
  wait(AGENT_MS);
  expect(calls).toEqual(["summarize w1:new"]);
});

test("changes during the delay join one summary", () => {
  const { calls, set } = setup();
  set({ "w1:p1": "working" });
  set({ "w1:p1": "idle" });
  set({ "w1:p1": "working" });
  wait(AGENT_MS);
  expect(calls).toEqual(["summarize w1:p1"]);
});

test("a summary that is current by then is not run again", () => {
  const { store, calls, set } = setup();
  set({ "w1:p1": "working" });
  const view = store.agent("local", "w1:p1");
  if (!view) throw new Error("no agent");
  // A Refresh click summarizes the agent during the delay.
  store.setSummary(summaryKey("local", view.record), {
    summary: { work: "Work", status: "in_progress", next: "Next.", links: [] },
    ranAt: Date.now(),
    lastActivity: view.lastActivity,
    stateChangeSeq: view.record.seq,
    effort: "low",
    runMs: 1,
  });
  wait(AGENT_MS);
  expect(calls).toEqual([]);
});

test("a summary waits while the agent's job runs, since that job may predate the change", () => {
  const { store, calls, set } = setup();
  set({ "w1:p1": "working" });
  const view = store.agent("local", "w1:p1");
  if (!view) throw new Error("no agent");
  const key = summaryKey("local", view.record);
  // A job of an earlier request runs when the delay ends.
  store.setProgress(key, "running");
  wait(AGENT_MS);
  expect(calls).toEqual([]);
  // It ends with a summary from before the change, which is outdated.
  store.setProgress(key, null);
  wait(AGENT_MS);
  expect(calls).toEqual(["summarize w1:p1"]);
});

test("the workspace line waits for a quiet spell after its agents' summaries", () => {
  const { calls, set } = setup();
  set({ "w1:p1": "working" });
  wait(AGENT_MS);
  set({ "w1:p1": "working", "w1:p2": "working" });
  wait(AGENT_MS);
  // p1's quiet spell would be over now, but p2's summary started it again.
  wait(LINE_MS - AGENT_MS);
  expect(calls).toEqual(["summarize w1:p1", "summarize w1:p2"]);
  wait(AGENT_MS);
  expect(calls).toEqual(["summarize w1:p1", "summarize w1:p2", "line w1"]);
});

test("a busy workspace still gets its line, 30 minutes after the first summary", () => {
  const { calls, set } = setup();
  const lines = () => calls.filter((c) => c.startsWith("line")).length;
  set({ "w1:p1": "working" });
  wait(AGENT_MS); // The first summary: the line waits from now on.
  // The agent starts or ends a turn every 4 minutes, so no quiet spell comes.
  for (let round = 1; round <= 7; round++) {
    set({ "w1:p1": round % 2 ? "idle" : "working" });
    wait(4 * 60_000);
  }
  set({ "w1:p1": "working" });
  wait(LINE_MAX_MS - 28 * 60_000 - 1);
  expect(lines()).toBe(0);
  wait(1);
  expect(lines()).toBe(1);
});

test("each wait takes config.yaml's times as they are when it starts", () => {
  const { store, calls, set } = setup();
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      autoSummaries: {
        ...DEFAULT_CONFIG.autoSummaries,
        delay: 5,
        lineQuiet: 60,
        lineMax: 600,
      },
    },
    null,
  );
  set({ "w1:p1": "working" });
  wait(5_000);
  expect(calls).toEqual(["summarize w1:p1"]);
  wait(60_000);
  expect(calls).toEqual(["summarize w1:p1", "line w1"]);
});

test("while the switch is off nothing runs, and turning it off cancels what waits", () => {
  const off = setup(false);
  off.set({ "w1:p1": "working" });
  wait(LINE_MS);
  expect(off.calls).toEqual([]);
  off.stop();

  const on = setup();
  on.set({ "w1:p1": "working" });
  wait(AGENT_MS);
  on.set({ "w1:p1": "working", "w1:p2": "working" });
  on.store.setSettings({ autoSummaries: false });
  wait(LINE_MS);
  // p2's summary and the line both waited.
  expect(on.calls).toEqual(["summarize w1:p1"]);
});

test("an agent that leaves, and stop, cancel what waits", () => {
  const { store, calls, set, stop } = setup();
  set({ "w1:p1": "working", "w1:p2": "working" });
  // p1 leaves: Herdr lists only p2.
  store.applyAgents("local", [agent("w1:p2", "working", 9)]);
  wait(AGENT_MS);
  expect(calls).toEqual(["summarize w1:p2"]);

  set({ "w1:p2": "idle" });
  stop();
  wait(LINE_MS);
  expect(calls).toEqual(["summarize w1:p2"]);
});

function running() {
  const instance = setup();
  const { store, calls, set } = instance;
  const one = agent("w1:p1", "working", 2);
  set({ "w1:p1": "working" });
  wait(AGENT_MS);
  calls.length = 0;
  const at = Date.now();
  store.addActivity("local", one, at);
  store.setSummary(summaryKey("local", one), {
    summary: {
      work: "Ship",
      status: "needs_you",
      next: "May I deploy?",
      links: [],
    },
    lastActivity: at,
    stateChangeSeq: 2,
    ranAt: at,
    effort: "low",
    runMs: 1,
  });
  return {
    ...instance,
    one,
    at,
    summaries: () => calls.filter((c) => c.startsWith("summarize")),
  };
}

test("a long turn batches tool events and skips unchanged, waiting and disconnected agents", () => {
  const { store, one, at, summaries } = running();
  const interval = 15 * 60_000;
  wait(60_000);
  store.addActivity("local", one, null, {
    actions: [{ at: at + 10, text: "Test command requested" }],
  });
  wait(interval - 60_001);
  expect(summaries()).toEqual([]);
  wait(1);
  expect(summaries()).toEqual(["summarize w1:p1"]);
  wait(interval);
  expect(summaries()).toHaveLength(1);
  const waiting = {
    ...one,
    runner: {
      ...one.runner,
      waits: [
        {
          id: "abc",
          agent: one.id,
          check: null,
          every: 60,
          fired: null,
          error: null,
          by: Date.now() + interval,
          setAt: at,
          prompt: "Watch CI",
        },
      ],
    },
  };
  store.applyAgents("local", [waiting]);
  store.addActivity("local", one, Date.now());
  wait(interval);
  expect(summaries()).toHaveLength(1);
  store.applyAgents("local", [one]);
  store.setStatus("local", "offline");
  store.addActivity("local", one, Date.now());
  wait(interval);
  expect(summaries()).toHaveLength(1);
});

test("a scheduled wait pauses the lead, but fresh team evidence still gets a batch", () => {
  const { store, one, at, summaries } = running();
  const interval = 15 * 60_000;
  const waiting = {
    ...one,
    runner: {
      ...one.runner,
      waits: [
        {
          id: "abc",
          agent: one.id,
          check: null,
          every: 60,
          fired: null,
          error: null,
          by: at + 2 * interval,
          setAt: at,
          prompt: "Watch CI",
        },
      ],
    },
  };
  const worker = agentOf(
    record({ id: "worker", parent: one.id, activity: "working" }),
  );
  store.applyAgents("local", [waiting, worker]);
  wait(60_000);
  store.setMemberActivity("local", worker, {
    conversation: null,
    background: false,
    at: Date.now(),
  });
  wait(interval - 60_001);
  expect(summaries()).toEqual([]);
  wait(1);
  expect(summaries()).toEqual(["summarize w1:p1"]);
});

test("a mid-turn reply from Robert brings a periodic check forward", () => {
  const { store, one, at, summaries } = running();
  store.addActivity("local", one, at + 1);
  store.addActivity("local", one, at + 2, {
    lastPrompt: { at: at + 2, origin: "user" },
  });
  wait(AGENT_MS);
  expect(summaries()).toEqual(["summarize w1:p1"]);
});

test("worker reports wait while a hidden worker runs, then refresh when the parent settles", () => {
  const { store, one, at, summaries } = running();
  const worker = agentOf(
    record({ id: "worker", parent: one.id, activity: "working" }),
  );
  const idle = agent(one.id, "idle", 3);
  store.applyAgents("local", [idle, worker]);
  store.addActivity("local", one, at + 1, {
    lastPrompt: { at: at + 1, origin: "worker" },
  });
  wait(AGENT_MS);
  store.applyAgents("local", [agent(one.id, "working", 4), worker]);
  wait(AGENT_MS);
  store.applyAgents("local", [agent(one.id, "idle", 5), worker]);
  wait(AGENT_MS);
  expect(summaries()).toEqual([]);
  store.applyAgents("local", [agent(one.id, "idle", 5)]);
  wait(AGENT_MS);
  expect(summaries()).toEqual(["summarize w1:p1"]);
});

test("linked reports batch during work and refresh an idle lead after the short delay", () => {
  const store = new Store([{ id: "local", label: "storm" }]);
  store.setSettings({ autoSummaries: true });
  store.setStatus("local", "online");
  const lead = agent("lead", "idle", 1);
  let at = Date.now() - 60_000;
  let active = false;
  store.listen((change) => {
    if (change.type !== "agents") return;
    for (const view of change.upsert) {
      view.team = [
        {
          id: "remote:worker",
          name: "Worker",
          topic: "Other",
          state: active ? "Working" : "Idle",
          active,
          at,
        },
      ];
      view.workers = Number(active);
    }
  });
  let calls = 0;
  const stop = startAutoSummaries(store, {
    refresh: () => ({ queued: ++calls, done: Promise.resolve() }),
    refreshLine: () => {},
  });
  store.applyAgents("local", [lead]);
  store.addActivity("local", lead, at);
  wait(AGENT_MS);
  expect(calls).toBe(0);
  const report = () => {
    at = Date.now();
    store.addActivity("local", lead, at);
  };
  active = true;
  report();
  wait(AGENT_MS);
  report();
  wait(15 * 60_000 - AGENT_MS - 1);
  expect(calls).toBe(0);
  wait(1);
  expect(calls).toBe(1);
  active = false;
  report();
  wait(AGENT_MS);
  expect(calls).toBe(2);
  report();
  wait(AGENT_MS);
  expect(calls).toBe(3);
  stop();
});
