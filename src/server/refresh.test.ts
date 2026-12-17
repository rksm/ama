import { expect, test } from "bun:test";
import type {
  AgentSummary,
  ModelOptions,
  SummaryInput,
} from "../ai/summary.ts";
import type { Transcript } from "../ai/transcript.ts";
import { DEFAULT_FILTERS } from "../view/view.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { metadataCommands } from "./fixtures/metadata.ts";
import { record } from "./fixtures/record.ts";
import type { MachineClient, Target } from "./machine.ts";
import { agentOf, type RecordView } from "./records.ts";
import {
  type RefreshClient,
  Refresher,
  SummariesOff,
  UnknownTarget,
} from "./refresh.ts";
import { lineKey, Store, type StoredSummary, summaryKey } from "./state.ts";
import { SummaryUsage } from "./summary-usage.ts";

const local: Target = { id: "local", label: "storm", ssh: null };

function agent(pane: string, patch: Partial<RecordView> = {}): RecordView {
  return {
    id: pane,
    workspaceId: "w1",
    harness: "claude",
    status: "idle",
    conversation: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: `session-${pane}`,
    },
    seq: 1,
    unread: false,
    runner: agentOf(record({})).runner,
    ...patch,
  };
}

const summary = (work: string): AgentSummary => ({
  work,
  status: "done",
  next: "Nothing.",
  links: [],
});

/**
 * A fake for the AI and Herdr calls. Each Codex call waits until the test
 * calls `finish()`, so a test can see what runs at once.
 */
class FakeAi implements RefreshClient {
  calls: string[] = [];
  inputs: SummaryInput[] = [];
  /** How each Codex call, of an agent or a line, was to run. */
  codex: ModelOptions[] = [];
  /** The statuses each workspace line got. */
  lineStatuses: string[][] = [];
  signals: AbortSignal[] = [];
  transcripts = new Map<string, Transcript>();
  running = 0;
  mostAtOnce = 0;
  failWith: string | undefined;
  /** The labels that each summary picks. */
  labels: string[] = [];
  private pending: (() => void)[] = [];

  async readTranscript(a: RecordView): Promise<Transcript> {
    this.calls.push(`transcript ${a.id}`);
    return (
      this.transcripts.get(a.id) ?? {
        lastActivity: "2026-11-02T10:00:00.000Z",
        excerpt: `User:\nWork on ${a.id}.`,
        firstPrompt: null,
        context: null,
      }
    );
  }

  summarizeAgent = async (
    input: SummaryInput,
    codex: ModelOptions,
    signal?: AbortSignal,
  ): Promise<AgentSummary> => {
    this.calls.push(`summarize ${input.agent.id}`);
    this.inputs.push(input);
    this.codex.push(codex);
    if (signal) this.signals.push(signal);
    await this.slot(signal);
    if (this.failWith) throw new Error(this.failWith);
    return {
      ...summary(`work of ${input.agent.id}`),
      labels: this.labels,
    };
  };

  summarizeWorkspace = async (
    workspace: string,
    summaries: AgentSummary[],
    codex: ModelOptions,
    signal?: AbortSignal,
  ): Promise<string> => {
    this.calls.push(`line ${workspace} (${summaries.length})`);
    this.codex.push(codex);
    this.lineStatuses.push(summaries.map((s) => s.status));
    await this.slot(signal);
    return `line of ${workspace}`;
  };

  /** Lets every waiting Codex call finish. */
  finish(): void {
    for (const resolve of this.pending.splice(0)) resolve();
  }

  private async slot(signal?: AbortSignal): Promise<void> {
    this.running++;
    this.mostAtOnce = Math.max(this.mostAtOnce, this.running);
    try {
      await new Promise<void>((resolve, reject) => {
        this.pending.push(resolve);
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    } finally {
      this.running--;
    }
  }
}

function summaryMachines() {
  const machine: MachineClient = {
    run: metadataCommands(),
    async call() {
      throw new Error("unexpected call");
    },
    stream: () => ({ stop() {} }),
    stop() {},
  };
  return new Map([["local", machine]]);
}

function setup(agents: RecordView[], concurrency = 6) {
  const store = new Store([local]);
  store.applySnapshot("local", {
    workspaces: [
      { id: "w1", label: "first", number: 1, folder: "/work" },
      { id: "w2", label: "second", number: 2, folder: "/work" },
    ],
    agents,
  });
  const ai = new FakeAi();

  const machines = summaryMachines();
  const refresher = new Refresher(store, [local], {
    client: ai,
    concurrency,
    machines,
  });
  return { store, ai, refresher, machines };
}

/** Lets the refresher's promises run, then lets the Codex calls finish, until nothing runs. */
async function settle(ai: FakeAi) {
  for (let i = 0; i < 20; i++) {
    await Bun.sleep(1);
    ai.finish();
  }
}

test("a refresh stores each summary with the fields BRIEF.org asks for", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1")]);
  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  });
  await settle(ai);

  const view = store.agent("local", "w1:p1");
  expect(view?.summary?.summary.work).toBe("work of w1:p1");
  expect(view?.summary?.lastActivity).toBe(
    Date.parse("2026-11-02T10:00:00.000Z"),
  );
  expect(view?.summary?.stateChangeSeq).toBe(1);
  expect(view?.summary?.effort).toBe("low");
  expect(view?.summary?.runMs).toBeGreaterThanOrEqual(0);
  expect(view?.progress).toBeNull();
  expect(view?.outdated).toBe(false);
});

test("a summary gets the agent's background tasks and its workers that still run, also hidden ones", async () => {
  const runner = (fields: Parameters<typeof record>[0]) =>
    agentOf(record(fields)).runner;
  const worker = (
    pane: string,
    status: RecordView["status"],
    background: string[] = [],
  ) =>
    agent(pane, {
      name: `worker ${pane}`,
      status,
      runner: runner({ parent: "w1:p1", background }),
    });
  const { ai, refresher, store } = setup([
    agent("w1:p1", {
      runner: runner({ background: ["Wait for the workers"] }),
    }),
    worker("w1:p2", "working"),
    worker("w1:p3", "idle", ["Watch the CI run"]),
    worker("w1:p4", "idle"),
    worker("w1:p5", "blocked"),
    // Another agent's worker.
    agent("w1:p6", { status: "working", runner: runner({ parent: "w1:p9" }) }),
  ]);
  // "Show sub-agents" is off, so the store hides the workers.
  expect(store.agent("local", "w1:p2")).toBeUndefined();
  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  });
  await settle(ai);
  expect(ai.inputs.map((i) => [i.background, i.workers])).toEqual([
    [["Wait for the workers"], ["worker w1:p2", "worker w1:p3"]],
  ]);
});

test("each Codex call runs as config.yaml's summaries section says right then", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1")]);
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      summaries: {
        provider: "codex",
        model: "gpt-x",
        effort: "none",
        fast: true,
        prompt: "Say it short.",
      },
    },
    null,
  );
  refresher.refresh({
    scope: "workspace",
    machine: "local",
    workspaceId: "w1",
    force: false,
  });
  await settle(ai);
  const codex = {
    program: "codex",
    model: "gpt-x",
    effort: "none",
    fast: true,
  } as const;
  // The agent's summary, then the workspace line.
  expect(ai.codex).toEqual([codex, codex]);
  expect(ai.inputs[0]?.instructions).toBe("Say it short.");
  expect(store.agent("local", "w1:p1")?.summary?.effort).toBe("none");
});

test("with the provider none, a refresh is refused, and waiting jobs make no Codex call", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1"), agent("w1:p2")], 1);
  refresher.refresh({ scope: "all", force: false });
  for (let i = 0; i < 100 && !ai.calls.includes("summarize w1:p1"); i++) {
    await Bun.sleep(1);
  }
  const off = { ...DEFAULT_CONFIG.summaries, provider: "none" as const };
  store.setConfig({ ...DEFAULT_CONFIG, summaries: off }, null);
  // The call that runs finishes. The second agent and the line make none.
  await settle(ai);
  expect(ai.calls.filter((c) => !c.startsWith("transcript"))).toEqual([
    "summarize w1:p1",
  ]);
  expect(store.agent("local", "w1:p2")?.progress).toBeNull();
  expect(() => refresher.refresh({ scope: "all", force: true })).toThrow(
    SummariesOff,
  );
});

test("refresh all with filters refreshes only the shown agents and their workspaces", async () => {
  const { ai, refresher } = setup([
    agent("w1:p1"),
    agent("w2:p2", { workspaceId: "w2" }),
  ]);
  const filters = { ...DEFAULT_FILTERS, workspace: "storm:w2" };
  expect(refresher.refresh({ scope: "all", filters, force: true }).queued).toBe(
    1,
  );
  await settle(ai);
  expect(ai.calls.filter((c) => !c.startsWith("transcript"))).toEqual([
    "summarize w2:p2",
    "line second (1)",
  ]);
});

test("refresh all skips agents without new activity, unless forced", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1"), agent("w1:p2")]);
  refresher.refresh({ scope: "all", force: false });
  await settle(ai);
  expect(ai.calls.filter((c) => c.startsWith("summarize"))).toHaveLength(2);

  // w1:p2 works: its status change makes its summary outdated.
  store.applyAgents("local", [agent("w1:p1"), agent("w1:p2", { seq: 2 })]);
  expect(store.agent("local", "w1:p2")?.outdated).toBe(true);
  ai.calls = [];
  // Both agents get a transcript read; only the one that worked gets Codex.
  expect(refresher.refresh({ scope: "all", force: false }).queued).toBe(2);
  await settle(ai);
  expect(ai.calls.filter((c) => c.startsWith("summarize"))).toEqual([
    "summarize w1:p2",
  ]);

  ai.calls = [];
  expect(refresher.refresh({ scope: "all", force: true }).queued).toBe(2);
  await settle(ai);
  expect(ai.calls.filter((c) => c.startsWith("summarize"))).toHaveLength(2);
});

test("a single agent always runs, and a workspace refresh covers only its agents", async () => {
  const { ai, refresher } = setup([
    agent("w1:p1"),
    agent("w2:p1", { workspaceId: "w2" }),
  ]);
  refresher.refresh({ scope: "all", force: false });
  await settle(ai);
  ai.calls = [];

  expect(
    refresher.refresh({
      scope: "agent",
      machine: "local",
      paneId: "w1:p1",
      force: false,
    }).queued,
  ).toBe(1);
  expect(
    refresher.refresh({
      scope: "workspace",
      machine: "local",
      workspaceId: "w2",
      force: true,
    }).queued,
  ).toBe(1);
  await settle(ai);
  expect(ai.calls.filter((c) => c.startsWith("summarize")).sort()).toEqual([
    "summarize w1:p1",
    "summarize w2:p1",
  ]);
});

test("no more than --concurrency Codex calls run at once", async () => {
  const agents = Array.from({ length: 7 }, (_, i) => agent(`w1:p${i}`));
  const { ai, refresher } = setup(agents, 3);
  refresher.refresh({ scope: "all", force: false });
  for (let i = 0; i < 10; i++) {
    await Bun.sleep(1);
    expect(ai.running).toBeLessThanOrEqual(3);
    ai.finish();
  }
  await settle(ai);
  expect(ai.mostAtOnce).toBe(3);
  expect(ai.calls.filter((c) => c.startsWith("summarize"))).toHaveLength(7);
});

test("an agent that is queued or running is not queued again", async () => {
  const { ai, refresher } = setup([agent("w1:p1")]);
  expect(refresher.refresh({ scope: "all", force: true }).queued).toBe(1);
  await Bun.sleep(1);
  expect(refresher.refresh({ scope: "all", force: true }).queued).toBe(0);
  expect(
    refresher.refresh({
      scope: "agent",
      machine: "local",
      paneId: "w1:p1",
      force: true,
    }).queued,
  ).toBe(0);
  await settle(ai);
  expect(ai.calls.filter((c) => c.startsWith("summarize"))).toHaveLength(1);
});

test("the workspace line runs once after its agents, and only for news", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1"), agent("w1:p2")]);
  refresher.refresh({
    scope: "workspace",
    machine: "local",
    workspaceId: "w1",
    force: false,
  });
  // A second refresh while the first one runs adds no second line.
  refresher.refresh({ scope: "all", force: false });
  await settle(ai);

  const lines = ai.calls.filter((c) => c.startsWith("line"));
  expect(lines).toEqual(["line first (2)"]);
  expect(ai.calls.indexOf("line first (2)")).toBeGreaterThan(
    ai.calls.lastIndexOf("summarize w1:p2"),
  );
  const w1 = store.state().targets[0]?.workspaces.find((w) => w.id === "w1");
  expect(w1?.line?.line).toBe("line of first");
  expect(w1?.progress).toBeNull();

  // Nothing new: no agent gets Codex, and neither does the line.
  ai.calls = [];
  refresher.refresh({ scope: "all", force: false });
  await settle(ai);
  expect(ai.calls.filter((c) => !c.startsWith("transcript"))).toEqual([]);
});

test("a status change during the transcript read leaves the summary outdated", async () => {
  const { store, ai, refresher } = setup([
    agent("w1:p1", { status: "working" }),
  ]);
  const read = ai.readTranscript.bind(ai);
  ai.readTranscript = async (a) => {
    // The turn ends while the read is on its way back.
    store.applyAgents("local", [agent("w1:p1", { unread: true, seq: 2 })]);
    return read(a);
  };
  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  });
  await settle(ai);
  const view = store.agent("local", "w1:p1");
  expect(view?.summary?.stateChangeSeq).toBe(1);
  expect(view?.outdated).toBe(true);
});

test("a line alone runs only for news, and not while the summaries are off", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1")]);
  const lines = () => ai.calls.filter((c) => c.startsWith("line"));
  // No summary yet: nothing to write a line from.
  refresher.refreshLine("local", "w1");
  await settle(ai);
  expect(lines()).toEqual([]);

  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  });
  await settle(ai);
  refresher.refreshLine("local", "w1");
  await settle(ai);
  expect(lines()).toEqual(["line first (1)"]);
  // The line is newer than every summary now.
  refresher.refreshLine("local", "w1");
  await settle(ai);
  expect(lines()).toEqual(["line first (1)"]);

  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  });
  await settle(ai);
  const off = { ...DEFAULT_CONFIG.summaries, provider: "none" as const };
  store.setConfig({ ...DEFAULT_CONFIG, summaries: off }, null);
  refresher.refreshLine("local", "w1");
  await settle(ai);
  expect(lines()).toEqual(["line first (1)"]);
});

test("the workspace line gets a status set by hand instead of the AI's", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1")]);
  // A single-agent refresh writes no line.
  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  });
  await settle(ai);
  store.applyAgentMeta("local", "w1:p1", {
    manualStatus: "needs_you",
    summary: store.agent("local", "w1:p1")?.summary ?? undefined,
  });
  // The summary is current, so it stays, and so does the status set by hand.
  refresher.refresh({
    scope: "workspace",
    machine: "local",
    workspaceId: "w1",
    force: false,
  });
  await settle(ai);
  expect(ai.lineStatuses).toEqual([["needs_you"]]);
  expect(store.agent("local", "w1:p1")?.manualStatus).toBe("needs_you");
});

test("an agent without a transcript gets no summary", async () => {
  const runner = {
    activity: "idle" as const,
    requests: [],
    queue: [],
    rev: 1,
    turns: 0,
    readTurns: 0,
    parent: null,
    profile: "fake",
    notes: [],
    closed: null,
    model: null,
    effort: null,
    permissionMode: null,
    asks: false,
    context: null,
    run: null,
    rewind: null,
    proto: 1,
    needsRestart: null,
    background: [],
  };
  const { ai, refresher, store } = setup([agent("w1:p1", { runner })]);
  ai.transcripts.set("w1:p1", {
    lastActivity: null,
    excerpt: null,
    firstPrompt: null,
    context: null,
  });
  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: true,
  });
  await settle(ai);
  expect(ai.calls).toEqual(["transcript w1:p1"]);
  expect(store.agent("local", "w1:p1")?.summary).toBeNull();
});

test("the summary gets the first prompt", async () => {
  const { ai, refresher } = setup([agent("w1:p1")]);
  ai.transcripts.set("w1:p1", {
    lastActivity: null,
    excerpt: "User:\nBook the photo test.",
    firstPrompt: "Move the GmbH seat to Berlin.",
    context: null,
  });
  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  });
  await settle(ai);
  expect(ai.inputs[0]?.firstPrompt).toBe("Move the GmbH seat to Berlin.");
  expect(ai.inputs[0]?.workspace).toBe("first");
});

test("a failed summary shows its error until a refresh works", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1")]);
  ai.failWith = "codex failed (exit 1)";
  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  });
  await settle(ai);
  expect(store.agent("local", "w1:p1")?.error).toBe("codex failed (exit 1)");
  expect(store.agent("local", "w1:p1")?.summary).toBeNull();

  ai.failWith = undefined;
  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  });
  await settle(ai);
  expect(store.agent("local", "w1:p1")?.error).toBeNull();
});

test("stop aborts the running calls and starts no queued ones", async () => {
  const agents = Array.from({ length: 4 }, (_, i) => agent(`w1:p${i}`));
  const { store, ai, refresher } = setup(agents, 2);
  refresher.refresh({ scope: "all", force: false });
  await Bun.sleep(5);
  expect(ai.running).toBe(2);

  refresher.stop();
  await Bun.sleep(5);
  expect(ai.signals.every((s) => s.aborted)).toBe(true);
  expect(ai.calls.filter((c) => c.startsWith("summarize"))).toHaveLength(2);
  const views = store.state().targets[0]?.agents ?? [];
  expect(views.map((v) => [v.progress, v.error])).toEqual(
    views.map(() => [null, null]),
  );
  expect(store.state().targets[0]?.workspaces.map((w) => w.progress)).toEqual([
    null,
    null,
  ]);
});

test("an agent that left before its turn is skipped", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1"), agent("w1:p2")], 1);
  refresher.refresh({ scope: "all", force: false });
  await Bun.sleep(1);
  // w1:p2 still waits for the one slot. Its pane closes.
  store.applyAgents("local", [agent("w1:p1")]);
  await settle(ai);
  expect(ai.calls).not.toContain("summarize w1:p2");
});

test("hidden sub-agents take no part in a refresh", async () => {
  const { ai, refresher } = setup([
    agent("w1:p1"),
    agent("w2:p2", {
      workspaceId: "w2",
      runner: agentOf(record({ parent: "w2:p1" })).runner,
    }),
  ]);
  refresher.refresh({ scope: "all", force: true });
  await settle(ai);
  expect(ai.calls.some((c) => c.includes("w2:p2"))).toBe(false);
  expect(() =>
    refresher.refresh({
      scope: "agent",
      machine: "local",
      paneId: "w2:p2",
      force: false,
    }),
  ).toThrow(UnknownTarget);
});

test("a refresh of something the page does not list is refused", () => {
  const { refresher } = setup([agent("w1:p1")]);
  for (const request of [
    { scope: "agent" as const, machine: "local", paneId: "w9:p9" },
    { scope: "agent" as const, machine: "nope", paneId: "w1:p1" },
    { scope: "workspace" as const, machine: "local", workspaceId: "w9" },
    { scope: "workspace" as const, machine: "local" },
  ]) {
    expect(() => refresher.refresh({ ...request, force: false })).toThrow(
      UnknownTarget,
    );
  }
  expect(lineKey("local", "w1")).toBe("local workspace w1");
});

test("an agent that keeps working in one turn gets a new summary", async () => {
  const { store, ai, refresher } = setup([
    agent("w1:p1", { status: "working" }),
  ]);
  refresher.refresh({ scope: "all", force: false });
  await settle(ai);
  // Twenty minutes later: still the same turn and status count, but newer messages.
  ai.transcripts.set("w1:p1", {
    lastActivity: "2026-11-02T10:20:00.000Z",
    excerpt: "User:\nGo on.",
    firstPrompt: null,
    context: null,
  });
  ai.calls = [];
  refresher.refresh({ scope: "all", force: false });
  await settle(ai);
  expect(ai.calls).toContain("summarize w1:p1");
  expect(store.agent("local", "w1:p1")?.summary?.lastActivity).toBe(
    Date.parse("2026-11-02T10:20:00.000Z"),
  );
});

test("a single-agent refresh of a queued agent still runs Codex", async () => {
  const { ai, refresher } = setup([agent("w1:p1"), agent("w1:p2")], 1);
  refresher.refresh({ scope: "all", force: false });
  await settle(ai);
  ai.calls = [];
  // w1:p1 holds the one slot, so w1:p2 waits, queued without force.
  refresher.refresh({ scope: "all", force: false });
  expect(
    refresher.refresh({
      scope: "agent",
      machine: "local",
      paneId: "w1:p2",
      force: false,
    }).queued,
  ).toBe(0);
  await settle(ai);
  expect(ai.calls.filter((c) => c.startsWith("summarize"))).toEqual([
    "summarize w1:p2",
  ]);
});

test("a new session in the pane during the read stores nothing for the old one", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1")]);
  ai.readTranscript = async () => {
    // Session B takes over the pane while A's transcript is read.
    store.applyAgents("local", [
      agent("w1:p1", {
        conversation: { source: "s", agent: "claude", kind: "id", value: "B" },
      }),
    ]);
    return {
      lastActivity: null,
      excerpt: null,
      firstPrompt: null,
      context: null,
    };
  };
  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  });
  await settle(ai);
  expect(ai.calls).not.toContain("summarize w1:p1");
  expect(store.agent("local", "w1:p1")?.summary).toBeNull();
});

test("a summary that lands while the line runs leads to a new line", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1"), agent("w1:p2")]);
  refresher.refresh({
    scope: "workspace",
    machine: "local",
    workspaceId: "w1",
    force: false,
  });
  // Let the agents finish, so the line call starts and waits.
  for (let i = 0; i < 5; i++) {
    await Bun.sleep(1);
    if (ai.calls.some((c) => c.startsWith("line"))) break;
    ai.finish();
  }
  expect(ai.running).toBe(1);
  // A new summary of w1:p1 lands while the line call runs.
  const old = store.agent("local", "w1:p1")?.summary;
  if (!old) throw new Error("no summary");
  const key = summaryKey("local", agent("w1:p1"));
  store.setSummary(key, { ...old, ranAt: Date.now() + 1 });
  ai.finish();
  await Bun.sleep(5);
  ai.calls = [];
  refresher.refresh({
    scope: "workspace",
    machine: "local",
    workspaceId: "w1",
    force: false,
  });
  await settle(ai);
  expect(ai.calls.filter((c) => c.startsWith("line"))).toEqual([
    "line first (2)",
  ]);
});

/** Whether the promise has resolved, after the refresher's promises ran. */
async function isDone(promise: Promise<void>): Promise<boolean> {
  let done = false;
  promise.then(() => {
    done = true;
  });
  await Bun.sleep(1);
  return done;
}

test("a refresh is done when its agents and its workspace line are", async () => {
  const { store, ai, refresher } = setup([agent("w1:p1"), agent("w1:p2")]);
  const { done } = refresher.refresh({
    scope: "workspace",
    machine: "local",
    workspaceId: "w1",
    force: false,
  });
  expect(await isDone(done)).toBe(false);
  // The agents finish; the line still runs.
  ai.finish();
  await Bun.sleep(1);
  expect(ai.calls).toContain("line first (2)");
  expect(await isDone(done)).toBe(false);
  await settle(ai);
  expect(await isDone(done)).toBe(true);
  expect(
    store.state().targets[0]?.workspaces.find((w) => w.id === "w1")?.line?.line,
  ).toBe("line of first");
});

test("a refresh that joins queued jobs waits for them too", async () => {
  const { ai, refresher } = setup([agent("w1:p1")]);
  const first = refresher.refresh({ scope: "all", force: false });
  const second = refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  });
  expect(second.queued).toBe(0);
  expect(await isDone(second.done)).toBe(false);
  await settle(ai);
  expect(await isDone(first.done)).toBe(true);
  expect(await isDone(second.done)).toBe(true);
  expect(ai.calls.filter((c) => c.startsWith("summarize"))).toHaveLength(1);
});

test("a refresh with nothing to do is done at once", async () => {
  const { refresher } = setup([]);
  expect(
    await isDone(refresher.refresh({ scope: "all", force: false }).done),
  ).toBe(true);
});

test("a stopped refresher ends the waits", async () => {
  const { refresher } = setup([agent("w1:p1")]);
  const { done } = refresher.refresh({ scope: "all", force: false });
  refresher.stop();
  await Bun.sleep(5);
  expect(await isDone(done)).toBe(true);
});

test("a summary picks from the labels in use, without the excluded ones and those taken off the agent", async () => {
  const { store, ai, refresher, machines } = setup([
    agent("w1:p1"),
    agent("w2:p1", { workspaceId: "w2" }),
  ]);
  const key = summaryKey("local", agent("w1:p1"));
  const labels = async (add: string[], remove: string[]) => {
    const machine = machines.get("local");
    if (!machine) throw new Error("missing machine");
    const meta = await machine.run(
      ["agent", "meta", "set", "w1:p1"],
      JSON.stringify({ action: "labels", add, remove }),
    );
    store.applyAgentMeta("local", "w1:p1", JSON.parse(meta));
  };
  const refresh = async () => {
    refresher.refresh({
      scope: "agent",
      machine: "local",
      paneId: "w1:p1",
      force: true,
    });
    await settle(ai);
    return ai.inputs.at(-1)?.labels;
  };
  // No agent has a label, so there is nothing to pick from.
  expect(await refresh()).toEqual([]);

  store.applyAgentMeta("local", "w2:p1", { labels: ["herdr"] });
  store.applyWorkspaceMeta("local", {
    id: "w2",
    name: "second",
    folder: "/work",
    order: 1,
    labels: ["urgent", "today"],
  });
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      labels: { ...DEFAULT_CONFIG.labels, aiExclude: ["today"] },
    },
    null,
  );
  expect(await refresh()).toEqual(["herdr", "urgent"]);

  // The summary gave "herdr". Taken off by hand, it is no choice for this agent any more.
  store.setSummary(key, {
    ...(store.agent("local", "w1:p1")?.summary as StoredSummary),
    summary: { ...summary("w"), labels: ["herdr"] },
  });
  expect(store.agent("local", "w1:p1")?.aiLabels).toEqual(["herdr"]);
  await labels([], ["herdr"]);
  expect(store.agent("local", "w1:p1")?.aiLabels).toEqual([]);
  expect(await refresh()).toEqual(["urgent"]);

  // A label that Robert set and took off again is no choice either.
  await labels(["urgent"], []);
  await labels([], ["urgent"]);
  expect(await refresh()).toEqual([]);
  await labels(["urgent"], []);
  expect(await refresh()).toEqual(["urgent"]);

  store.setConfig(
    { ...DEFAULT_CONFIG, labels: { ...DEFAULT_CONFIG.labels, ai: false } },
    null,
  );
  expect(await refresh()).toEqual([]);
});

test("a summary keeps only the labels that are still a choice when it ends", async () => {
  const { store, ai, refresher } = setup([
    agent("w1:p1"),
    agent("w2:p1", { workspaceId: "w2" }),
  ]);
  store.applyWorkspaceMeta("local", {
    id: "w2",
    name: "second",
    folder: "/work",
    order: 1,
    labels: ["herdr", "old"],
  });
  ai.labels = ["herdr", "old"];
  refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: true,
  });
  // Codex runs with both choices. Meanwhile Robert removes "old" everywhere.
  await Bun.sleep(5);
  expect(ai.inputs.at(-1)?.labels).toEqual(["herdr", "old"]);
  store.renameLabel("old", null);
  await settle(ai);
  expect(store.agent("local", "w1:p1")?.aiLabels).toEqual(["herdr"]);
});

test("records summary start, finish, and failure into its optional log buffer", async () => {
  const { LogBuffer } = await import("./log-buffer.ts");
  const log = new LogBuffer(20);
  const { store, ai } = setup([agent("w1:p1")]);
  const refresher = new Refresher(
    store,
    [{ id: "local", label: "storm", ssh: null }],
    {
      client: ai,
      concurrency: 1,
      machines: summaryMachines(),
      log,
    },
  );
  const done = refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: true,
  }).done;
  await settle(ai);
  await done;
  refresher.stop();
  const texts = log.slice().entries.map((e) => e.text);
  expect(texts.some((t) => t.includes("Summarizing agent local:w1:p1"))).toBe(
    true,
  );
  expect(texts.some((t) => t.includes("Summarized agent local:w1:p1"))).toBe(
    true,
  );
});

test("refresher coordinates via machine leases and skips Codex when busy or current", async () => {
  const { store, ai } = setup([agent("w1:p1")]);
  let claimAnswer: unknown = {
    ok: false,
    reason: "busy",
    owner: "other-dash",
    expiresAt: Date.now() + 60_000,
  };
  const calls: { args: string[]; stdin: string }[] = [];
  const machine = {
    async call() {
      return { ok: true };
    },
    async run(args: string[], stdin: string | Uint8Array = "") {
      const text = typeof stdin === "string" ? stdin : "";
      calls.push({ args, stdin: text });
      if (args[2] === "claim") return JSON.stringify(claimAnswer);
      if (args[2] === "set") {
        const body = JSON.parse(text);
        return JSON.stringify({ summary: body.summary });
      }
      if (args[2] === "line") {
        const body = JSON.parse(text);
        return JSON.stringify({
          id: "w1",
          name: "one",
          folder: "/tmp",
          order: 0,
          line: body.line,
        });
      }
      return JSON.stringify({ ok: true });
    },
    stream: () => ({ stop() {} }),
    stop() {},
  };
  const refresher = new Refresher(
    store,
    [{ id: "local", label: "storm", ssh: null }],
    {
      client: ai,
      concurrency: 1,
      machines: new Map([["local", machine]]),
      owner: "dash-a",
    },
  );

  // Non-forced refresh skips Codex when another dashboard holds the lease
  await refresher.refresh({
    scope: "all",
    force: false,
  }).done;
  expect(ai.inputs).toHaveLength(0);
  expect(calls.some((c) => c.args.join(" ") === "agent meta claim")).toBe(true);

  await refresher.refresh({
    scope: "auto",
    machine: "local",
    paneId: "w1:p1",
    force: false,
  }).done;
  expect(ai.inputs).toHaveLength(0);
  // Manual force refresh bypasses the lease and persists via `agent meta set`
  calls.length = 0;
  const forced = refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "w1:p1",
    force: true,
  }).done;
  await settle(ai);
  await forced;
  expect(ai.inputs).toHaveLength(1);
  expect(calls.some((c) => c.args.join(" ") === "agent meta claim")).toBe(
    false,
  );
  expect(calls.some((c) => c.args.join(" ") === "agent meta set w1:p1")).toBe(
    true,
  );
  expect(store.agent("local", "w1:p1")?.summary?.summary.work).toBe(
    "work of w1:p1",
  );

  // Non-forced refresh when claim returns ok writes summary with owner to release lease
  const progress = [{ key: "#1.0.a", title: "Earlier result" }];
  claimAnswer = { ok: true, progress };
  calls.length = 0;
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "one", number: 1, folder: "/tmp" }],
    agents: [{ ...agent("w1:p1"), seq: 2 }],
  });
  const next = refresher.refresh({ scope: "all", force: false }).done;
  await settle(ai);
  await next;
  expect(ai.inputs).toHaveLength(2);
  expect(ai.inputs[1]?.evidence?.progress).toEqual(progress);
  const setCall = calls.find(
    (c) => c.args.join(" ") === "agent meta set w1:p1",
  );
  expect(setCall && JSON.parse(setCall.stdin).owner).toBe("dash-a");
  refresher.stop();
});

test("one call groups a large team while only reading twelve changed transcripts", async () => {
  const members = Array.from({ length: 50 }, (_, i) =>
    agent(`worker-${i}`, {
      name: `Report ${i}`,
      runner: agentOf(record({ parent: "lead" })).runner,
    }),
  );
  const { store, ai, refresher } = setup([agent("lead"), ...members]);
  ai.summarizeAgent = async (input) => {
    ai.inputs.push(input);
    return {
      ...summary("Review"),
      teamTopics: Object.fromEntries(
        (input.team?.roster ?? []).map((m) => [m.id, "Review"]),
      ),
    };
  };
  const refresh = () =>
    refresher.refresh({
      scope: "agent",
      machine: "local",
      paneId: "lead",
      force: false,
    }).done;
  await refresh();
  expect(ai.inputs[0]?.team?.roster).toHaveLength(50);
  expect(ai.calls).toHaveLength(13);
  expect(
    store.agent("local", "lead")?.team?.filter((m) => m.topic === "Review"),
  ).toHaveLength(50);
  await refresh();
  expect(ai.inputs).toHaveLength(2);
  expect(ai.inputs[1]?.team).toBeUndefined();
  expect(store.agent("local", "lead")?.team?.[0]?.topic).toBe("Review");
  refresher.stop();
});

test("one lead call reads changed workers and rechecks outstanding steps, retaining other evidence", async () => {
  const lead = agent("lead");
  const { store, machines, ai } = setup([lead]);
  const remote = { id: "other", label: "cloud", ssh: ["fake"] };
  const id = "cloud:builder";
  const digest = {
    id,
    stamp: "old/1/1",
    work: "Build",
    next: "Verify",
    topic: "Build",
  };
  const pending = {
    ...digest,
    id: "storm:pending",
    followUp: { at: 1, block: "1.0.b", text: "Verify." },
  };
  const unchanged = { ...digest, id: "storm:unchanged" };
  const failed = { ...digest, id: "cloud:failed" };
  store.setSummary(summaryKey(local.id, lead), {
    summary: summary("old"),
    stateChangeSeq: 1,
    lastActivity: 1,
    ranAt: 1,
    effort: "low",
    runMs: 1,
    team: [digest, pending, unchanged, failed],
  });
  const lookup = store.agent.bind(store);
  store.agent = (target, pane) => {
    const view = lookup(target, pane);
    if (!view || pane !== "lead") return view;
    return {
      ...view,
      team: [
        { ...digest, stamp: "new/2/3", topic: "Release" },
        pending,
        unchanged,
        { ...failed, stamp: "old/2/2" },
      ].map((m) => ({
        ...m,
        name: m.id,
        state: m.id === id ? "Working" : "Idle",
        active: m.id === id,
        at: 3,
      })),
    };
  };
  store.findRecord = (target, pane) =>
    target === remote.id ? agent(pane) : undefined;
  const reads: string[] = [];
  const result = { at: 3, block: "3.0.a", text: "Built." };
  const teamMilestone = { ...result, worker: id };
  const usage = new SummaryUsage();
  const refresher = new Refresher(store, [local, remote], {
    usage,
    machines,
    concurrency: 1,
    client: {
      async readTranscript(record, ssh) {
        reads.push(record.id);
        if (record.id === "lead") return ai.readTranscript(record);
        if (record.id === "failed") throw new Error("offline");
        expect(ssh).toEqual(remote.ssh);
        return {
          lastActivity: null,
          firstPrompt: null,
          context: null,
          excerpt: "User:\nBuild\n\nAgent:\nBuilt.",
          sources: [
            { offset: 0, at: 2, block: "2.0.a", role: "user" },
            { offset: 13, at: 3, block: result.block, role: "assistant" },
          ],
        };
      },
      async summarizeAgent(input, codex) {
        codex.onUsage?.(
          {
            model: "gpt-6-luna",
            input: 500,
            cacheRead: 0,
            cacheWrite: 0,
            output: 10,
          },
          false,
        );
        ai.inputs.push(input);
        return {
          ...summary("Build"),
          teamMilestone,
          teamTopics: { "cloud:builder": "Wrong", "cloud:failed": "Wrong" },
          team: [
            { ...digest, stamp: "new/2/3", result },
            { ...digest, id: pending.id },
          ],
        };
      },
      summarizeWorkspace: ai.summarizeWorkspace,
    },
  });
  await refresher.refresh({
    scope: "agent",
    machine: "local",
    paneId: "lead",
    force: false,
  }).done;
  expect(usage.calls).toHaveLength(1);
  expect(usage.calls[0]).toMatchObject({
    machine: "storm",
    use: "workers",
    trigger: "manual",
  });
  expect(reads).toEqual(["lead", "builder", "failed"]);
  expect(ai.inputs).toHaveLength(1);
  expect(ai.inputs[0]?.workers).toEqual([id]);
  const workers = ai.inputs[0]?.team?.workers;
  expect(workers?.map((w) => w.previous)).toEqual([pending, undefined]);
  expect(workers?.[1]?.messages[1]).toEqual({ ...result, role: "assistant" });
  const stored = store.agent("local", "lead")?.summary;
  expect(stored?.teamMilestone).toEqual(teamMilestone);
  expect(stored?.summary).toEqual({ ...summary("Build"), labels: [] });
  expect(stored?.team).toEqual([
    { ...digest, id: pending.id },
    unchanged,
    failed,
    { ...digest, stamp: "new/2/3", result },
  ]);
  expect(stored?.teamTopics?.[id]).toBe("Release");
  expect(stored?.teamTopics?.[failed.id]).toBe("Build");
});
