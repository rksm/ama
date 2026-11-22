// The closed list, its file, the resume command, the transcript check, and
// the routes under /api/closed through a real server on a free port.

import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry } from "../conversation/entries.ts";
import type { ClosedAgentJson, ClosedAgentsJson } from "../view/closed.ts";
import { Cleaner } from "./cleanup.ts";
import {
  type ClosedEntry,
  ClosedList,
  deletedTranscripts,
  loadClosed,
  resumeCommand,
} from "./closed.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import type { ConversationReader } from "./conversation.ts";
import { record } from "./fixtures/record.ts";
import { until } from "./fixtures/until.ts";
import type { MachineClient, Target } from "./machine.ts";
import { agentOf, type RecordView } from "./records.ts";
import { type RefreshClient, Refresher } from "./refresh.ts";
import { saver } from "./saved.ts";
import { serve } from "./server.ts";
import { Store } from "./state.ts";

const DAY = 86_400_000;
const NOW = Date.now();

let home: string;
// Stands in for ["ssh", …, "host"]: a machine whose home is `home`.
let machine: Target;
const PI_FILE = join(
  import.meta.dir,
  "..",
  "conversation",
  "fixtures",
  "pi",
  "session.jsonl",
);

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  machine = { id: "local", label: "storm", ssh: ["env", `HOME=${home}`] };
  await mkdir(join(home, ".claude", "projects", "-tmp"), { recursive: true });
  await writeFile(join(home, ".claude", "projects", "-tmp", "kept.jsonl"), "");
});
afterAll(() => rm(home, { recursive: true }));

function session(agent: string, value: string, kind: "id" | "path" = "id") {
  return { source: `herdr:${agent}`, agent, kind, value };
}

let count = 0;
function entry(
  patch: Partial<ClosedEntry> = {},
  record: Partial<RecordView> = {},
): ClosedEntry {
  count++;
  return {
    id: `id-${String(count).padStart(4, "0")}`,
    closedAt: NOW - count * 1_000,
    closedBy: "herdr",
    target: "local",
    machine: "storm",
    record: {
      id: `w1:p${count}`,
      workspaceId: "w1",
      harness: "claude",
      status: "idle",
      conversation: session("claude", "kept"),
      cwd: "/home/sample/projects/demo",
      title: "Fix the build",
      seq: 3,
      ...record,
    },
    workspaceLabel: "demo",
    tabLabel: "1",
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
    ...patch,
  };
}

// ---------------------------------------------------------------------------
// The list

test("an added entry gets a random ID and saves", () => {
  let saves = 0;
  const list = new ClosedList([], () => saves++);
  const { id: _, ...fresh } = entry();
  list.add(fresh);
  list.add(fresh);
  const [first, second, ...rest] = list.saved();
  expect(rest).toEqual([]);
  expect(first).toMatchObject({ ...fresh, id: expect.any(String) });
  expect(first?.id).not.toBe(second?.id);
  expect(saves).toBe(2);
});

test("entries older than 365 days leave before each add, query, and find", () => {
  const old = entry({ closedAt: NOW - 366 * DAY });
  const recent = entry({ closedAt: NOW - 364 * DAY });
  let saves = 0;
  const loaded = new ClosedList([old, recent], () => saves++);
  loaded.find(recent.id);
  expect([loaded.saved(), saves]).toEqual([[recent], 1]);
  // Nothing else is old, so nothing saves.
  loaded.query(null, "", null);
  expect(saves).toBe(1);

  const { id: _, ...fresh } = entry();
  const steps = [
    (list: ClosedList) => list.find(recent.id),
    (list: ClosedList) => list.query(null, "", null),
    (list: ClosedList) => list.add(fresh),
  ];
  for (const step of steps) {
    const list = new ClosedList([recent]);
    // Two days later, with no close in between.
    setSystemTime(new Date(NOW + 2 * DAY));
    try {
      step(list);
      expect(list.saved().map((e) => e.id)).not.toContain(recent.id);
    } finally {
      setSystemTime();
    }
  }
});

/** A runner's agent that closed at `at`, by `by`. */
const closedRunner = (
  at: number,
  by: "request" | "error" | "shutdown" = "request",
  id = "a1",
) =>
  agentOf(
    record({
      id,
      name: `agent ${id}`,
      activity: "closed",
      run: { pid: 7, version: "v", startedAt: at - 1_000, bootId: "b" },
      closed: { at, by, reason: `reason ${at}`, turn: false, call: null },
    }),
  );

test("a runner's agent has one entry: a later close replaces it, and it leaves when it is open again", () => {
  const list = new ClosedList([]);
  const add = (at: number) => {
    const { id: _, ...fresh } = entry({
      closedAt: at,
      record: closedRunner(at),
    });
    list.add(fresh);
  };
  add(NOW - 2_000);
  const [first] = list.saved();
  // The same close again, as from the watch and then ama agent closed.
  add(NOW - 2_000);
  expect(list.saved()).toEqual([first as ClosedEntry]);
  add(NOW - 1_000);
  expect(list.saved().map((e) => e.closedAt)).toEqual([NOW - 1_000]);
  expect(list.runners("local")).toHaveLength(1);
  expect(list.runners("m1")).toEqual([]);

  // An agent of Herdr in the same pane stays. Its session holds another agent.
  const old = entry({}, { id: "a1", conversation: session("x", "y") });
  list.add(old);
  list.reopened("local", [agentOf(record({ id: "a1" }))]);
  expect(list.saved()).toEqual([old]);
});

test("the store records a runner's close with its view, or else with its saved state, and no sub-agent", () => {
  const closed = new ClosedList([]);
  const store = new Store(7, [machine], undefined, closed);
  const open = agentOf(record({ id: "a1", name: "agent a1" }));
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "one", number: 1 }],
    agents: [open],
  });
  store.changeLabels("local a1", ["mine"], []);
  store.setManualStatus("local a1", "done");
  // The agent leaves the open agents. Only its final record makes an entry.
  store.applySnapshot("local", { workspaces: [], agents: [] });
  expect(closed.saved()).toEqual([]);

  store.recordClosedRunner("local", closedRunner(NOW - 1_000), "one");
  expect(closed.saved()).toEqual([
    {
      id: expect.any(String),
      closedAt: NOW - 1_000,
      closedBy: "dashboard",
      target: "local",
      machine: "storm",
      record: closedRunner(NOW - 1_000),
      workspaceLabel: "one",
      tabLabel: "agent a1",
      labels: ["mine"],
      summary: null,
      manualStatus: "done",
      lastActivity: null,
      outdated: false,
    },
  ]);

  const sub = agentOf(
    record({
      id: "s1",
      parent: "a1",
      closed: { at: NOW, by: "exit", reason: "", turn: false, call: null },
    }),
  );
  store.recordClosedRunner("local", sub, "one");
  expect(closed.saved()).toHaveLength(1);
});

test("forget removes one entry for good", () => {
  let saves = 0;
  const [a, b] = [entry(), entry()];
  const list = new ClosedList([a, b], () => saves++);
  expect(list.forget("nope")).toBe(false);
  expect(list.forget(a.id)).toBe(true);
  expect(list.find(a.id)).toBeUndefined();
  expect(list.find(b.id)).toBe(b);
  expect(saves).toBe(1);
});

test("the query filters by machine and by search text, newest first", () => {
  const work = entry({
    summary: {
      summary: {
        work: "Port the page",
        status: "done",
        next: "Merge PR 7",
        links: [],
      },
      ranAt: 1,
      lastActivity: null,
      stateChangeSeq: 1,
      effort: "low",
      runMs: 1,
    },
  });
  const remote = entry(
    { target: "m1", tabLabel: "[review]" },
    { name: "Blake" },
  );
  const plain = entry(
    { workspaceLabel: null, labels: ["in-review"] },
    {
      cwd: undefined,
      conversation: session("claude", "d46944e9-b154-49c0-bfb1-83d9cbc3f998"),
    },
  );
  const list = new ClosedList([plain, remote, work]);
  const ids = (target: string | null, search: string) =>
    list.query(target, search, null).entries.map((e) => e.id);
  expect(ids(null, "")).toEqual([work.id, remote.id, plain.id]);
  expect(ids("m1", "")).toEqual([remote.id]);
  for (const search of [
    "port THE",
    "merge pr",
    "fix the build",
    "blake",
    "DEMO",
    "[review]",
    "projects/demo",
    "in-rev",
    "d46944e9-b154-49c0-bfb1-83d9cbc3f998",
  ]) {
    expect([search, ids(null, search).length > 0]).toEqual([search, true]);
  }
  expect(ids(null, "  merge  ")).toEqual([work.id]);
  expect(ids("local", "blake")).toEqual([]);
  expect(ids(null, "D46944E9")).toEqual([plain.id]);
});

test("a rename and a remove change the labels of the entries that have the label", () => {
  let saves = 0;
  const both = entry({ labels: ["herdr", "tools"] });
  const one = entry({ labels: ["herdr", "urgent"] });
  const other = entry({ labels: ["urgent"] });
  const list = new ClosedList([both, one, other], () => saves++);
  // A rename onto a label that the entry has merges the two.
  expect(list.renameLabel("herdr", "tools")).toBe(2);
  expect([both.labels, one.labels, other.labels]).toEqual([
    ["tools"],
    ["tools", "urgent"],
    ["urgent"],
  ]);
  expect(list.renameLabel("urgent", null)).toBe(2);
  expect([one.labels, other.labels]).toEqual([["tools"], []]);
  expect(saves).toBe(2);
  expect(list.renameLabel("gone", "x")).toBe(0);
  expect(saves).toBe(2);
});

test("pages of 100 follow a cursor that holds when entries share a time, come, or go", () => {
  // 250 entries, in groups of 10 that close at the same time.
  const entries = Array.from({ length: 250 }, (_, i) =>
    entry({
      id: crypto.randomUUID(),
      closedAt: NOW - Math.floor(i / 10) * 1_000,
    }),
  );
  const list = new ClosedList([...entries].reverse());
  const first = list.query(null, "", null);
  expect(first.entries).toHaveLength(100);
  expect(first.before).not.toBeNull();

  // Between the pages, a new agent closes, and two entries are forgotten:
  // the last one of the first page and one of the second page.
  const { id: _, ...fresh } = entry({ closedAt: NOW + 1_000 });
  list.add(fresh);
  const lastShown = first.entries.at(-1)?.id ?? "";
  const nextUp = list.query(null, "", first.before).entries[0]?.id ?? "";
  list.forget(lastShown);
  list.forget(nextUp);

  const second = list.query(null, "", first.before);
  const third = list.query(null, "", second.before);
  expect(third.before).toBeNull();
  const seen = [...first.entries, ...second.entries, ...third.entries].map(
    (e) => e.id,
  );
  // Every entry once, in order, except the one forgotten before its page came.
  const expected = [...entries]
    .sort((a, b) => b.closedAt - a.closedAt || (a.id < b.id ? 1 : -1))
    .map((e) => e.id)
    .filter((id) => id !== nextUp);
  expect(seen).toEqual(expected);
  expect([second.entries.length, third.entries.length]).toEqual([100, 49]);
});

// ---------------------------------------------------------------------------
// The file

test("closed.json loads like the summaries file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  try {
    const file = join(dir, "closed.json");
    // Missing: an empty list.
    expect(await loadClosed(file)).toEqual([]);

    // Saved and loaded again.
    const kept = [
      entry(),
      entry({ workspaceLabel: null }, { conversation: undefined }),
    ];
    const { save, flushed } = saver(file, () => kept);
    save();
    await flushed();
    expect(await loadClosed(file)).toEqual(kept);

    // Entries of the wrong shape are dropped.
    const bad = [
      { ...entry(), closedBy: "someone" },
      { ...entry(), closedAt: "yesterday" },
      entry({}, { cwd: 7 as unknown as string }),
      entry(
        {},
        {
          conversation: { value: 1 } as unknown as RecordView["conversation"],
        },
      ),
      { ...entry(), summary: { work: "w" } },
      null,
      // Times that a Date cannot hold, or with a fraction, which would break
      // the JSON and the cursor.
      { ...entry(), closedAt: 1e100 },
      { ...entry(), closedAt: 8_640_000_000_000_001 },
      { ...entry(), closedAt: NOW + 0.5 },
      { ...entry(), lastActivity: 1.5 },
    ];
    await writeFile(file, JSON.stringify([...kept, ...bad]));
    expect(await loadClosed(file)).toEqual(kept);

    // A status set by hand that is missing, as in files from before it, or
    // wrong counts as none, as in summaries.json.
    const old = [entry(), entry(), entry({ manualStatus: "done" })];
    const { manualStatus: _, ...withoutField } = old[0] as ClosedEntry;
    await writeFile(
      file,
      JSON.stringify([
        withoutField,
        { ...old[1], manualStatus: "working" },
        old[2],
      ]),
    );
    expect((await loadClosed(file)).map((e) => [e.id, e.manualStatus])).toEqual(
      old.map((e) => [e.id, e.manualStatus]),
    );

    // So do the labels: an entry from before them has none, and a bad name goes.
    const labeled = [entry(), entry({ labels: ["herdr"] }), entry()];
    const { labels: __, ...withoutLabels } = labeled[0] as ClosedEntry;
    await writeFile(
      file,
      JSON.stringify([
        withoutLabels,
        { ...labeled[1], labels: ["herdr", "No Label", 7] },
        { ...labeled[2], labels: "herdr" },
      ]),
    );
    expect((await loadClosed(file)).map((e) => e.labels)).toEqual([
      [],
      ["herdr"],
      [],
    ]);

    // An entry from before the rename names the agent under Herdr's names.
    const runner = agentOf(
      record({ id: "w1:p9", parent: null, name: "porter" }),
    ).runner;
    const { record: view, ...rest } = entry({}, { name: "porter", runner });
    const herdr = {
      pane_id: view.id,
      workspace_id: view.workspaceId,
      agent: view.harness,
      name: view.name,
      agent_status: view.status,
      agent_session: view.conversation,
      cwd: view.cwd,
      terminal_title_stripped: view.title,
      state_change_seq: view.seq,
      runner: view.runner,
    };
    await writeFile(file, JSON.stringify([{ ...rest, herdr }]));
    const [loaded] = await loadClosed(file);
    expect(loaded).toEqual({ ...rest, record: view });
    expect(loaded?.record.runner?.profile).toBe("fake");

    // A file that does not parse, or is no list, is moved aside.
    for (const text of ['[{"id": "half', '{"entries": []}']) {
      await writeFile(file, text);
      expect(await loadClosed(file)).toEqual([]);
      await Bun.sleep(2); // The name of the moved file holds the time in ms.
    }
    const names = readdirSync(dir).sort();
    expect(names).toHaveLength(2);
    expect(names.every((n) => n.startsWith("closed.json.corrupt-"))).toBe(true);
  } finally {
    await rm(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Resuming, and the transcript check

test("the resume command changes to the directory and resumes the session", () => {
  const resume = (agent: string, value: string, cwd?: string) =>
    resumeCommand({
      ...entry().record,
      conversation: session(agent, value),
      cwd,
    });
  expect(resume("claude", "1a2b", "/tmp/it's here")).toBe(
    "cd '/tmp/it'\\''s here' && claude --resume '1a2b'",
  );
  expect(resume("codex", "019a")).toBe("codex resume '019a'");
  expect(resume("pi", "/home/r/.pi/s.jsonl", "/tmp")).toBe(
    "cd '/tmp' && pi --session '/home/r/.pi/s.jsonl'",
  );
  expect(resume("grok", "4444")).toBe("grok --resume '4444'");
  expect(resume("omp", "x")).toBeNull();
  expect(resume("constructor", "x")).toBeNull();
  expect(
    resumeCommand({ ...entry().record, conversation: undefined }),
  ).toBeNull();
});

test("a runner's resume command names its profile's config folder", () => {
  const runner = (harness: "claude" | "codex", configDir: string) =>
    resumeCommand(
      agentOf(
        record({
          harness,
          conversation: {
            source: `ama:${harness}`,
            agent: harness,
            kind: "id",
            value: "c1",
            configDir,
          },
        }),
      ),
    );
  expect(runner("claude", "/home/r/.claude-work")).toBe(
    "cd '/work' && CLAUDE_CONFIG_DIR='/home/r/.claude-work' claude --resume 'c1'",
  );
  expect(runner("codex", "/home/r/.codex")).toBe(
    "cd '/work' && CODEX_HOME='/home/r/.codex' codex resume 'c1'",
  );
});

test("the transcript check finds deleted transcripts with one script per machine", async () => {
  const kept = entry();
  const gone = entry({}, { conversation: session("claude", "gone") });
  const piKept = entry({}, { conversation: session("pi", PI_FILE, "path") });
  const piGone = entry(
    {},
    { conversation: session("pi", "/nowhere/s.jsonl", "path") },
  );
  const noSession = entry({}, { conversation: undefined });
  const elsewhere = entry(
    { target: "m1" },
    { conversation: session("claude", "gone") },
  );
  // A runner's agent looks in the config folder of its profile only.
  await mkdir(join(home, "claude-work", "projects", "-tmp"), {
    recursive: true,
  });
  await writeFile(join(home, "claude-work", "projects", "-tmp", "w.jsonl"), "");
  const inFolder = (value: string) =>
    entry(
      {},
      {
        conversation: {
          ...session("claude", value),
          configDir: join(home, "claude-work"),
        } as RecordView["conversation"],
      },
    );
  const workKept = inFolder("w");
  const workGone = inFolder("kept");
  const all = [
    kept,
    gone,
    piKept,
    piGone,
    noSession,
    elsewhere,
    workKept,
    workGone,
  ];

  const signal = AbortSignal.timeout(10_000);
  const deleted = await deletedTranscripts(all, [machine], signal);
  expect([...deleted].sort()).toEqual([gone.id, piGone.id, workGone.id].sort());

  // A machine that does not answer keeps its entries' actions. SSH exits
  // with 255 when it cannot connect.
  const down: Target = {
    id: "local",
    label: "storm",
    ssh: ["sh", "-c", "exit 255"],
  };
  expect(await deletedTranscripts(all, [down], signal)).toEqual(new Set());
});

test("the transcript check gives up on a slow machine at the deadline", async () => {
  // SSH that hangs, as on a network that dropped.
  const slow: Target = {
    id: "local",
    label: "storm",
    ssh: ["sh", "-c", "sleep 5"],
  };
  const gone = entry({}, { conversation: session("claude", "gone") });
  const started = performance.now();
  const deleted = await deletedTranscripts(
    [gone],
    [slow],
    AbortSignal.timeout(200),
  );
  expect(deleted).toEqual(new Set());
  expect(performance.now() - started).toBeLessThan(2_000);
});

// ---------------------------------------------------------------------------
// The routes

function reply(at: number, text: string): Entry {
  return { kind: "reply", text, final: true, time: null, at, n: 0 };
}

/** Transcripts by session: only "kept" has one. */
const reader: ConversationReader = {
  async newestPage(agent) {
    if (agent.conversation?.value !== "kept") return null;
    return { entries: [reply(50, "newest")], before: 50, end: 100 };
  },
  async olderPage(agent, _ssh, before) {
    if (agent.conversation?.value !== "kept") return null;
    return { entries: [reply(0, "older")], before: null, end: before };
  },
  async lineEntries(agent, _ssh, at) {
    if (agent.conversation?.value !== "kept" || at !== 0) return null;
    return [reply(0, "whole line")];
  },
  async promptsWith() {
    return [];
  },
  follow() {
    throw new Error("closed agents are not followed");
  },
  readsTranscript: () => true,
  // The transcript of "kept" names a model and an effort.
  readModel: async (agent) =>
    agent.conversation?.value === "kept"
      ? { model: "claude-opus-5-5", effort: "high" }
      : { model: null, effort: null },
  listSubagents: async () => [],
  readPromptHistory: async () => [],
  readTaskOutput: async () => null,
};

let stop = () => {};
afterEach(() => stop());

const remote: Target = { id: "m1", label: "agent-1", ssh: ["false"] };

function setup(
  entries: ClosedEntry[],
  targets = [machine, remote],
  client = {} as RefreshClient,
  // A machine that no test drives still has a client, as each does in a dashboard.
  machines = new Map<string, MachineClient>(
    targets.map((t) => [t.id, {} as MachineClient]),
  ),
) {
  const closed = new ClosedList(entries);
  const store = new Store(7, targets, undefined, closed);
  // As a machine's watch does after the first snapshot. agent-1 stays connecting.
  store.setStatus(targets[0]?.id ?? "", "online");
  const refresher = new Refresher(store, targets, {
    client,
    concurrency: 1,
    save: () => {},
  });
  const server = serve({
    port: 0,
    store,
    refresher,
    targets,
    cleaner: new Cleaner(store),
    conversations: reader,
    save: () => {},
    closed,
    machines,
  });
  stop = () => {
    refresher.stop();
    server.stop(true);
  };
  const base = `http://127.0.0.1:${server.port}`;
  const get = (path: string) => fetch(`${base}${path}`);
  const post = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json", ...headers },
      body: "{}",
    });
  return { closed, store, get, post };
}

const error = async (res: Response) => [
  res.status,
  ((await res.json()) as { error: string }).error,
];

test("GET /api/closed lists the entries with their actions", async () => {
  const kept = entry(
    {
      closedBy: "dashboard",
      labels: ["herdr"],
      lastActivity: Date.UTC(2026, 10, 2, 9),
      outdated: true,
      summary: {
        summary: {
          work: "Port the page",
          status: "needs_you",
          next: "Merge it.",
          links: [
            { label: "PR 7", url: "https://github.com/rksm/x/pull/7" },
            { label: "bad", url: "javascript:alert(1)" },
          ],
          files: ["/home/sample/projects/demo/WIP.org"],
        },
        ranAt: Date.UTC(2026, 10, 2, 8),
        lastActivity: null,
        stateChangeSeq: 1,
        effort: "low",
        runMs: 1,
      },
    },
    { name: "porter" },
  );
  const gone = entry({}, { conversation: session("claude", "gone") });
  const offline = entry(
    { target: "m1", machine: "agent-1" },
    { conversation: session("codex", "gone") },
  );
  const { get } = setup([kept, gone, offline]);

  const res = await get("/api/closed");
  expect(res.status).toBe(200);
  const answer = (await res.json()) as ClosedAgentsJson;
  expect(answer.machines).toEqual(["storm", "agent-1"]);
  expect(answer.before).toBeNull();
  expect(answer.entries[0]).toEqual({
    id: kept.id,
    closedAt: new Date(kept.closedAt).toISOString(),
    closedBy: "dashboard",
    reason: null,
    machine: "storm",
    workspaceLabel: "demo",
    tabLabel: "1",
    agent: "claude",
    name: "porter",
    title: "Fix the build",
    cwd: "/home/sample/projects/demo",
    labels: ["herdr"],
    session: { agent: "claude", kind: "id", value: "kept" },
    work: "Port the page",
    status: "needs_you",
    manualStatus: null,
    next: "Merge it.",
    links: [{ label: "PR 7", url: "https://github.com/rksm/x/pull/7" }],
    files: ["/home/sample/projects/demo/WIP.org"],
    summarizedAt: "2026-11-02T08:00:00.000Z",
    outdated: true,
    lastActivity: "2026-11-02T09:00:00.000Z",
    resume: "cd '/home/sample/projects/demo' && claude --resume 'kept'",
    resumable: true,
    log: null,
    conversation: `/closed/${kept.id}`,
    transcriptDeleted: false,
    cutOff: null,
  } satisfies ClosedAgentJson);
  const actions = answer.entries.map((e) => [
    e.id,
    e.resume !== null,
    e.resumable,
    e.conversation !== null,
    e.transcriptDeleted,
  ]);
  expect(actions).toEqual([
    [kept.id, true, true, true, false],
    [gone.id, false, false, false, true],
    // agent-1 is not online, so its transcripts go unchecked.
    [offline.id, true, true, true, false],
  ]);
});

test("the transcript check reads this machine even while its Herdr is down", async () => {
  const here: Target = { id: "here", label: "here", ssh: null };
  const gone = entry(
    { target: "here" },
    { conversation: session("pi", "/nowhere/s.jsonl", "path") },
  );
  const { get, store } = setup([gone], [here, remote]);
  store.setStatus("here", "offline", "herdr is down");
  const answer = (await (await get("/api/closed")).json()) as ClosedAgentsJson;
  expect(answer.entries.map((e) => e.transcriptDeleted)).toEqual([true]);
});

test("a status set by hand shows in place of the summary's, also without a summary", async () => {
  const summarized = entry({
    manualStatus: "done",
    summary: {
      summary: {
        work: "Port it",
        status: "needs_you",
        next: "Merge.",
        links: [],
      },
      ranAt: Date.UTC(2026, 10, 2, 8),
      lastActivity: null,
      stateChangeSeq: 1,
      effort: "low",
      runMs: 1,
    },
  });
  const unsummarized = entry({ manualStatus: "in_progress" });
  const { get } = setup([summarized, unsummarized]);
  const answer = (await (await get("/api/closed")).json()) as ClosedAgentsJson;
  expect(
    answer.entries.map((e) => [
      e.status,
      e.manualStatus,
      e.next,
      e.summarizedAt,
    ]),
  ).toEqual([
    ["done", "done", "Merge.", "2026-11-02T08:00:00.000Z"],
    ["in_progress", "in_progress", null, null],
  ]);
});

test("GET /api/closed filters, pages, and names each bad parameter", async () => {
  const entries = Array.from({ length: 120 }, () => entry());
  const remote = entry({ target: "m1" }, { name: "far away" });
  const { get } = setup([...entries, remote]);
  const answer = async (query: string) =>
    (await (await get(`/api/closed?${query}`)).json()) as ClosedAgentsJson;

  const first = await answer("");
  expect(first.entries).toHaveLength(100);
  const second = await answer(`before=${first.before}`);
  expect(second.before).toBeNull();
  expect([...first.entries, ...second.entries].map((e) => e.id)).toEqual(
    [...entries, remote].map((e) => e.id),
  );
  expect((await answer("machine=agent-1")).entries.map((e) => e.id)).toEqual([
    remote.id,
  ]);
  expect(
    (await answer("machine=m1&search=FAR")).entries.map((e) => e.id),
  ).toEqual([remote.id]);
  expect((await answer("machine=storm&search=far")).entries).toEqual([]);

  expect(
    await error(await get("/api/closed?machine=tuxedo&before=x&page=2")),
  ).toEqual([
    400,
    'unknown parameter "page"; use machine, search, before; no machine "tuxedo"; the machines are storm, agent-1; before must be a cursor that an earlier answer gave',
  ]);
  expect(
    (await fetch((await get("/api/closed")).url, { method: "POST" })).status,
  ).toBe(405);
});

test("one entry, and forget with the checks of an action", async () => {
  const [a, b] = [entry(), entry()];
  const { get, post } = setup([a, b]);
  expect(
    ((await (await get(`/api/closed/${a.id}`)).json()) as ClosedAgentJson).id,
  ).toBe(a.id);
  expect(await error(await get("/api/closed/nope"))).toEqual([
    404,
    "no such closed agent",
  ]);
  expect((await post(`/api/closed/${a.id}`)).status).toBe(405);

  expect((await get(`/api/closed/${a.id}/forget`)).status).toBe(405);
  expect(
    (
      await post(`/api/closed/${a.id}/forget`, {
        Origin: "https://evil.example",
      })
    ).status,
  ).toBe(403);
  expect(
    (await post(`/api/closed/${a.id}/forget`, { "Content-Type": "text/plain" }))
      .status,
  ).toBe(415);
  expect((await get(`/api/closed/${a.id}`)).status).toBe(200);

  const forgot = await post(`/api/closed/${a.id}/forget`);
  expect([forgot.status, await forgot.json()]).toEqual([200, { ok: true }]);
  expect((await get(`/api/closed/${a.id}`)).status).toBe(404);
  expect((await post(`/api/closed/${a.id}/forget`)).status).toBe(404);
  const list = (await (await get("/api/closed")).json()) as ClosedAgentsJson;
  expect(list.entries.map((e) => e.id)).toEqual([b.id]);
});

test("a runner's closed agent resumes under its ID, shows its log, and forget deletes it on its machine", async () => {
  const runner = entry({
    closedAt: NOW - 1_000,
    record: closedRunner(NOW - 1_000),
  });
  const other = entry({
    closedAt: NOW - 2_000,
    record: closedRunner(NOW - 2_000, "shutdown", "a2"),
  });
  const gone = entry({
    closedAt: NOW - 3_000,
    record: closedRunner(NOW - 3_000, "request", "a3"),
  });
  const runs: string[][] = [];
  const creates: unknown[] = [];
  let fails: string | null = null;
  const client: MachineClient = {
    call: async () => ({ ok: true }),
    async run(args, stdin) {
      runs.push(args);
      if (fails) throw new Error(fails);
      if (args[0] === "workspace") creates.push(JSON.parse(String(stdin)));
      if (args[1] === "log") return "the log\n";
      return args[1] === "resume" ? JSON.stringify(record({ seq: 5 })) : "";
    },
    stream: () => ({ stop() {} }),
    stop() {},
  };
  const { get, post, store } = setup(
    [runner, other, gone],
    [machine, remote],
    {} as RefreshClient,
    new Map([["local", client]]),
  );
  const json = (await (
    await get(`/api/closed/${runner.id}`)
  ).json()) as ClosedAgentJson;
  expect(json).toMatchObject({
    reason: `reason ${NOW - 1_000}`,
    tabLabel: "1",
    resumable: true,
    log: `/api/closed/${runner.id}/log`,
    cutOff: null,
  });
  // A close by the shutdown shows as the restart's, whatever its reason.
  expect(
    ((await (await get(`/api/closed/${other.id}`)).json()) as ClosedAgentJson)
      .reason,
  ).toBe("closed by the restart");
  expect(await (await get(`/api/closed/${runner.id}/log`)).json()).toEqual({
    log: "the log\n",
  });

  // The answer waits until the watch lists the agent again. The default
  // config names no profile "fake", so the record's own stays.
  let answered = false;
  const resumed = post(`/api/closed/${runner.id}/resume`).finally(() => {
    answered = true;
  });
  await until(() => runs.some((r) => r[1] === "resume"), "the resume");
  await Bun.sleep(20);
  expect(answered).toBe(false);
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "one", number: 1 }],
    agents: [agentOf(record({ seq: 5 }))],
  });
  expect(await (await resumed).json()).toEqual({
    workspace: "w1",
    pane: "a1",
    conversation: "/agents/storm/a1",
  });
  // A workspace that is gone comes back under its ID, with the old name.
  expect(runs).toEqual([
    ["agent", "log", "a1"],
    ["workspace", "create", "--json"],
    ["agent", "resume", "a1"],
  ]);
  expect(creates).toEqual([{ id: "w1", name: "demo", folder: "/work" }]);
  // The open agent leaves the closed list.
  expect((await get(`/api/closed/${runner.id}`)).status).toBe(404);

  // A machine that fails keeps the entry, so that a later try can delete the folder.
  runs.length = 0;
  fails = "ssh: no route";
  expect(await error(await post(`/api/closed/${other.id}/forget`))).toEqual([
    502,
    "ssh: no route",
  ]);
  fails = null;
  expect((await post(`/api/closed/${other.id}/forget`)).status).toBe(200);
  expect(runs).toEqual([
    ["agent", "forget", "a2"],
    ["agent", "forget", "a2"],
  ]);
  expect((await get(`/api/closed/${other.id}`)).status).toBe(404);

  // An agent whose folder another dashboard deleted leaves the list too.
  fails = "ama agent forget: no agent a3";
  expect((await post(`/api/closed/${gone.id}/forget`)).status).toBe(200);
  expect((await get(`/api/closed/${gone.id}`)).status).toBe(404);
});

test("a runner's agent that closed in a turn names the turn and the call that ran", async () => {
  const call = { tool: "Bash", title: "make deploy", harnessId: "toolu_1" };
  const closed = (id: string, turn: boolean, c: typeof call | null) =>
    entry({
      record: agentOf(
        record({
          id,
          activity: "closed",
          closed: { at: NOW, by: "exit", reason: "", turn, call: c },
        }),
      ),
    });
  const entries = [
    closed("a1", true, call),
    closed("a2", true, null),
    closed("a3", false, null),
  ];
  const { get } = setup(entries, [machine]);
  const cutOffs = await Promise.all(
    entries.map(
      async (e) =>
        ((await (await get(`/api/closed/${e.id}`)).json()) as ClosedAgentJson)
          .cutOff,
    ),
  );
  expect(cutOffs).toEqual([{ call }, { call: null }, null]);
});

test("an agent from before the cutover resumes as a new runner agent on its conversation, in the workspace of its name", async () => {
  const folder = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  const old = entry({ labels: ["mine"] }, { cwd: folder });
  const runs: { args: string[]; stdin: unknown }[] = [];
  const client: MachineClient = {
    call: async () => ({ ok: true }),
    async run(args, stdin) {
      runs.push({ args, stdin });
      if (args[1] === "list") {
        return JSON.stringify({
          workspaces: [
            { id: "w9", name: "other", folder, order: 0 },
            { id: "w7", name: "demo", folder, order: 1 },
          ],
        });
      }
      throw new Error(
        "Cannot change this thread's model provider from `openai` to `cli_proxy_api` on resume.",
      );
    },
    stream: () => ({ stop() {} }),
    stop() {},
  };
  const { post } = setup(
    [old],
    [machine, remote],
    {} as RefreshClient,
    new Map([["local", client]]),
  );
  // The start fails here, as Codex refuses an old thread, which says why.
  const [status, text] = await error(
    await post(`/api/closed/${old.id}/resume`),
  );
  expect(status).toBe(502);
  expect(text).toStartWith("This profile cannot continue the Codex thread");
  const start = runs.find((r) => r.args[1] === "start");
  expect(start?.args).toEqual(["agent", "start", "--json"]);
  const options = JSON.parse(String(start?.stdin));
  expect(options).toMatchObject({
    profile: { harness: "claude", name: "claude", command: "claude" },
    folder,
    workspace: "w7",
    name: "1",
    continue: "kept",
    model: "claude-opus-5-5",
    effort: "high",
    "permission-mode": DEFAULT_CONFIG.profiles.claude?.permissionMode,
  });
  // The ID comes from the agent's name, with random characters after it.
  expect(options.id).toMatch(/^1-[2-9a-hjkmnp-z]{5}$/);
  await rm(folder, { recursive: true });
});

test("an agent from before the cutover keeps its labels when the watch lists it before the start answers", async () => {
  const folder = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  const old = entry({ labels: ["mine"] }, { cwd: folder });
  let store: Store | undefined;
  let id = "";
  const client: MachineClient = {
    call: async () => ({ ok: true }),
    async run(args, stdin) {
      if (args[1] === "list") {
        return JSON.stringify({
          workspaces: [{ id: "w7", name: "demo", folder, order: 1 }],
        });
      }
      id = JSON.parse(String(stdin)).id;
      const started = record({
        id,
        workspace: { id: "w7", name: "demo", folder },
      });
      // A quiet machine brings no later snapshot.
      store?.applySnapshot("local", {
        workspaces: [{ id: "w7", label: "demo", number: 1 }],
        agents: [agentOf(started)],
      });
      return JSON.stringify(started);
    },
    stream: () => ({ stop() {} }),
    stop() {},
  };
  const set = setup(
    [old],
    [machine],
    {} as RefreshClient,
    new Map([["local", client]]),
  );
  store = set.store;
  expect((await set.post(`/api/closed/${old.id}/resume`)).status).toBe(200);
  expect(store.agent("local", id)?.labels).toEqual(["mine"]);
  await rm(folder, { recursive: true });
});

test("refresh summarizes a closed agent from its transcript and saves the summary in its entry", async () => {
  const kept = entry({ outdated: true, workspaceLabel: "demo" });
  const pi = entry({}, { harness: "pi", conversation: undefined });
  const asked: { pane: string; workspace: string; text: string }[] = [];
  const client: RefreshClient = {
    readTranscript: async () => ({
      lastActivity: "2026-11-09T10:00:00.000Z",
      excerpt: "User:\nFix the build.",
      firstPrompt: null,
      context: null,
    }),
    summarizeAgent: async (input) => {
      asked.push({
        pane: input.agent.id,
        workspace: input.workspace,
        text: input.text,
      });
      return { work: "Fixed the build", status: "done", next: "", links: [] };
    },
    summarizeWorkspace: async () => "",
  };
  const { closed, store, post } = setup([kept, pi], [machine, remote], client);
  const res = await post(`/api/closed/${kept.id}/refresh`);
  const json = (await res.json()) as ClosedAgentJson;
  expect([res.status, json.work, json.status, json.outdated]).toEqual([
    200,
    "Fixed the build",
    "done",
    false,
  ]);
  expect(json.lastActivity).toBe("2026-11-09T10:00:00.000Z");
  expect(asked).toEqual([
    {
      pane: kept.record.id,
      workspace: "demo",
      text: "User:\nFix the build.",
    },
  ]);
  expect(closed.find(kept.id)?.summary?.summary.work).toBe("Fixed the build");

  expect(await error(await post(`/api/closed/${pi.id}/refresh`))).toEqual([
    409,
    "the dashboard reads no transcript of this agent",
  ]);
  expect((await post("/api/closed/nope/refresh")).status).toBe(404);
  expect(
    (
      await post(`/api/closed/${kept.id}/refresh`, {
        Origin: "https://evil.example",
      })
    ).status,
  ).toBe(403);
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      summaries: { ...DEFAULT_CONFIG.summaries, provider: "none" },
    },
    null,
  );
  expect((await post(`/api/closed/${kept.id}/refresh`)).status).toBe(409);
  expect(asked).toHaveLength(1);
});

test("a closed agent's conversation reads as a listed agent's", async () => {
  const kept = entry();
  const gone = entry({}, { conversation: session("claude", "gone") });
  const unlisted = entry({ target: "tuxedo", machine: "tuxedo" });
  const { get } = setup([kept, gone, unlisted]);
  const path = (e: ClosedEntry, rest: string) => `/api/closed/${e.id}/${rest}`;

  const newest = await get(path(kept, "conversation"));
  expect(newest.headers.get("cache-control")).toBe("no-store");
  expect(await newest.json()).toEqual({
    entries: [reply(50, "newest")],
    before: 50,
  });
  expect(
    await (await get(path(kept, "conversation?before=50"))).json(),
  ).toEqual({
    entries: [reply(0, "older")],
    before: null,
  });
  const line = await get(path(kept, "entry?at=0"));
  expect(line.headers.get("cache-control")).toBe("no-store");
  expect(await line.json()).toEqual({ entries: [reply(0, "whole line")] });

  expect((await get(path(kept, "conversation?before=x"))).status).toBe(400);
  expect((await get(path(kept, "entry"))).status).toBe(400);
  expect(await error(await get(path(gone, "conversation")))).toEqual([
    404,
    "no transcript",
  ]);
  expect(await error(await get(path(unlisted, "conversation")))).toEqual([
    404,
    "the dashboard no longer lists tuxedo",
  ]);
  expect((await get("/api/closed/nope/conversation")).status).toBe(404);
  expect((await get(path(kept, "live"))).status).toBe(404);
});
