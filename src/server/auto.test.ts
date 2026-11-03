import { expect, test } from "bun:test";
import type { AgentStatus, HerdrAgent } from "../herdr/client.ts";
import { startAutoSummaries } from "./auto.ts";
import type { RefreshRequest } from "./refresh.ts";
import { Store, summaryKey } from "./state.ts";

const DELAYS = { agentMs: 30, lineMs: 150 };
const AFTER_AGENT = DELAYS.agentMs + 10;

function agent(pane: string, status: AgentStatus, seq: number): HerdrAgent {
  return {
    pane_id: pane,
    workspace_id: "w1",
    tab_id: "w1:t1",
    agent: "claude",
    agent_status: status,
    state_change_seq: seq,
  };
}

/**
 * A store with two idle agents, the automatic summaries, and a log of what
 * they ask the refresher. As in the server, they start before the first
 * snapshot.
 */
function setup(autoSummaries = true) {
  const store = new Store(7, [{ id: "local", label: "storm" }]);
  store.setSettings({ autoSummaries });
  const calls: string[] = [];
  const stop = startAutoSummaries(
    store,
    {
      refresh: (request: RefreshRequest) => {
        calls.push(`summarize ${request.paneId}`);
        return { queued: 1, done: Promise.resolve() };
      },
      refreshLine: (_target, workspaceId) => {
        calls.push(`line ${workspaceId}`);
      },
    },
    DELAYS,
  );
  store.applySnapshot("local", {
    workspaces: [{ workspace_id: "w1", label: "first", number: 1 }],
    tabs: [{ tab_id: "w1:t1", label: "1" }],
    agents: [agent("w1:p1", "idle", 1), agent("w1:p2", "idle", 1)],
  });
  let seq = 1;
  /** Sets the agents' statuses, idle unless named. Each call counts up Herdr's status count. */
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

test("a turn's start and its end each summarize the agent once, after the delay", async () => {
  const { calls, set, stop } = setup();
  set({ "w1:p1": "working" });
  expect(calls).toEqual([]);
  await Bun.sleep(AFTER_AGENT);
  expect(calls).toEqual(["summarize w1:p1"]);

  // Within a turn, a dialog changes nothing.
  set({ "w1:p1": "blocked" });
  await Bun.sleep(AFTER_AGENT);
  expect(calls).toEqual(["summarize w1:p1"]);

  set({ "w1:p1": "done" });
  await Bun.sleep(AFTER_AGENT);
  expect(calls).toEqual(["summarize w1:p1", "summarize w1:p1"]);
  stop();
});

test("changes during the delay join one summary", async () => {
  const { calls, set, stop } = setup();
  set({ "w1:p1": "working" });
  set({ "w1:p1": "idle" });
  set({ "w1:p1": "working" });
  await Bun.sleep(AFTER_AGENT);
  expect(calls).toEqual(["summarize w1:p1"]);
  stop();
});

test("a summary that is current by then is not run again", async () => {
  const { store, calls, set, stop } = setup();
  set({ "w1:p1": "working" });
  const view = store.agent("local", "w1:p1");
  if (!view) throw new Error("no agent");
  // A Refresh click summarizes the agent during the delay.
  store.setSummary(summaryKey("local", view.herdr), {
    summary: { work: "Work", status: "in_progress", next: "Next.", links: [] },
    ranAt: Date.now(),
    lastActivity: view.lastActivity,
    stateChangeSeq: view.herdr.state_change_seq,
    effort: "low",
    runMs: 1,
  });
  await Bun.sleep(AFTER_AGENT);
  expect(calls).toEqual([]);
  stop();
});

test("the workspace line waits for a quiet spell after its agents' summaries", async () => {
  const { calls, set, stop } = setup();
  // p1's summary starts at 30 ms, p2's at 70 ms.
  set({ "w1:p1": "working" });
  await Bun.sleep(AFTER_AGENT);
  set({ "w1:p1": "working", "w1:p2": "working" });
  // At 200 ms, p1's quiet spell would be over, but p2's summary started it again.
  await Bun.sleep(160);
  expect(calls).toEqual(["summarize w1:p1", "summarize w1:p2"]);
  await Bun.sleep(50);
  expect(calls).toEqual(["summarize w1:p1", "summarize w1:p2", "line w1"]);
  stop();
});

test("while the switch is off, nothing runs, and turning it off cancels what waits", async () => {
  const off = setup(false);
  off.set({ "w1:p1": "working" });
  await Bun.sleep(AFTER_AGENT);
  expect(off.calls).toEqual([]);
  off.stop();

  const on = setup();
  on.set({ "w1:p1": "working" });
  on.store.setSettings({ autoSummaries: false });
  await Bun.sleep(AFTER_AGENT);
  expect(on.calls).toEqual([]);
  on.stop();
});
