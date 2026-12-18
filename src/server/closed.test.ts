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
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry } from "../conversation/entries.ts";
import {
  type ClosedAgentJson,
  type ClosedAgentsJson,
  closedApiPath,
} from "../view/closed.ts";
import { closedAddress } from "../view/view.ts";
import { Cleaner } from "./cleanup.ts";
import {
  type ClosedEntry,
  ClosedList,
  closedEntryKey,
  deletedTranscripts,
  loadClosed,
  resumeCommand,
} from "./closed.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import type { ConversationReader } from "./conversation.ts";
import { record } from "./fixtures/record.ts";
import { until } from "./fixtures/until.ts";
import { Switcher } from "./harness.ts";
import type { MachineClient, Target } from "./machine.ts";
import { agentOf, type RecordView } from "./records.ts";
import { type RefreshClient, Refresher } from "./refresh.ts";
import { saver } from "./saved.ts";
import { serve } from "./server.ts";
import { Store, type StoredSummary } from "./state.ts";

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
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  const mainPath = new URL("../main.ts", import.meta.url).pathname;
  await writeFile(
    join(bin, "ama"),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mainPath)} "$@"\n`,
  );
  await chmod(join(bin, "ama"), 0o755);
  machine = {
    id: "local",
    label: "storm",
    ssh: ["env", `HOME=${home}`, `PATH=${bin}:${process.env.PATH}`],
  };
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
  fields: Partial<RecordView> = {},
): ClosedEntry {
  count++;
  return {
    closedAt: NOW - count * 1_000,
    target: "local",
    machine: "storm",
    record: {
      id: `w1:p${count}`,
      workspaceId: "w1",
      harness: "claude",
      status: "idle",
      conversation: session("claude", "kept"),
      cwd: "/home/sample/projects/demo",
      seq: 3,
      unread: false,
      runner: agentOf(
        record({
          activity: "closed",
          closed: {
            at: NOW - count * 1_000,
            by: "request",
            reason: "closed on request",
            turn: false,
            call: null,
          },
        }),
      ).runner,
      ...fields,
    },
    workspaceLabel: "demo",
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
    ...patch,
  };
}

/** The JSON id of `e` given the test targets ("local" -> "storm", "m1" -> "agent-1"). */
const jsonId = (e: ClosedEntry) =>
  `${e.target === "m1" ? "agent-1" : e.machine}:${e.record.id}`;
const apiOf = (e: ClosedEntry, action?: string) =>
  closedApiPath(e.target === "m1" ? "agent-1" : e.machine, e.record.id, action);

// ---------------------------------------------------------------------------
// The list

test("an added entry saves under its machine and agent ID", () => {
  let saves = 0;
  const list = new ClosedList([], () => saves++);
  const fresh = entry();
  const other = entry();
  list.add(fresh);
  list.add(other);
  const [first, second, ...rest] = list.saved();
  expect(rest).toEqual([]);
  expect(first).toEqual(fresh);
  expect(second).toEqual(other);
  expect(saves).toBe(2);
});

test("old entries stay in the list until forgotten", () => {
  const old = entry({ closedAt: NOW - 400 * DAY });
  const recent = entry({ closedAt: NOW - 2 * DAY });
  let saves = 0;
  const list = new ClosedList([old, recent], () => saves++);
  setSystemTime(new Date(NOW + 400 * DAY));
  try {
    expect(list.find(old.target, old.record.id)).toBe(old);
    expect(list.query(null, "", null).entries).toEqual([recent, old]);
    list.add(entry());
    expect(list.saved()).toHaveLength(3);
    expect(saves).toBe(1);
  } finally {
    setSystemTime();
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
    list.add(
      entry({
        closedAt: at,
        record: closedRunner(at),
      }),
    );
  };
  add(NOW - 2_000);
  const [first] = list.saved();
  // The same close again, as from the watch and then ama agent closed.
  add(NOW - 2_000);
  expect(list.saved()).toEqual([first as ClosedEntry]);
  add(NOW - 1_000);
  expect(list.saved().map((e) => e.closedAt)).toEqual([NOW - 1_000]);
  expect(list.ofMachine("local")).toHaveLength(1);
  expect(list.ofMachine("m1")).toEqual([]);

  // It leaves when its machine lists it open again, as after a resume.
  list.reopened("m1", [agentOf(record({ id: "a1" }))]);
  expect(list.saved()).toHaveLength(1);
  list.reopened("local", [agentOf(record({ id: "a1" }))]);
  expect(list.saved()).toEqual([]);
});

test("the store records a runner's close with machine metadata, and hides sub-agents and runs from query", () => {
  const closed = new ClosedList([]);
  const store = new Store([machine], undefined, closed);
  const open = agentOf(record({ id: "a1", name: "agent a1" }));
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "one", number: 1, folder: "/work" }],
    agents: [open],
  });
  const meta = { labels: ["mine"], manualStatus: "done" as const };
  // The transcript names the model, which the record leaves to the profile.
  store.setModel("local", open, { model: "claude-opus-5-5", effort: "high" });
  // The agent leaves the open agents. Only its final record makes an entry.
  store.applySnapshot("local", { workspaces: [], agents: [] });
  expect(closed.saved()).toEqual([]);

  store.recordClosedRunner(
    "local",
    closedRunner(NOW - 1_000),
    "one",
    undefined,
    meta,
  );
  expect(closed.saved()).toEqual([
    {
      closedAt: NOW - 1_000,
      target: "local",
      machine: "storm",
      record: closedRunner(NOW - 1_000),
      workspaceLabel: "one",
      meta,
      labels: ["mine"],
      summary: null,
      manualStatus: "done",
      lastActivity: null,
      outdated: false,
      model: { model: "claude-opus-5-5", effort: "high" },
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
  // Sub-agents are stored for direct links and stats, but hidden from query().
  expect(closed.saved()).toHaveLength(2);
  expect(closed.find("local", "s1")?.record.id).toBe("s1");
  expect(closed.query(null, "", null).entries.map((e) => e.record.id)).toEqual([
    "a1",
  ]);

  // A routine's run is stored too, and listed only on request (runs=1).
  const run = agentOf(
    record({
      id: "hn-r1",
      routine: { name: "hn", run: 1 },
      closed: { at: NOW, by: "exit", reason: "", turn: false, call: null },
    }),
  );
  store.recordClosedRunner("local", run, "routines");
  const ids = (runs: boolean) =>
    closed.query(null, "", null, runs).entries.map((e) => e.record.id);
  expect(ids(false)).toEqual(["a1"]);
  expect(ids(true)).toEqual(["hn-r1", "a1"]);
});

test("the store names a proxy session's open or closed agent, workers too", () => {
  const conversation = (value: string) => ({
    ...session("claude", value),
    configDir: "/c",
  });
  const worker = agentOf(
    record({
      id: "w",
      name: "worker",
      parent: "a1",
      conversation: conversation("open-1"),
    }),
  );
  const gone = entry(
    { workspaceLabel: "demo" },
    { id: "old", name: "old", conversation: session("claude", "closed-1") },
  );
  const store = new Store([machine], undefined, new ClosedList([gone]));
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "one", number: 1, folder: "/work" }],
    agents: [worker],
  });
  expect(store.agentOfSession("open-1")).toEqual({
    name: "one · worker",
    address: "/agents/storm/w",
    closed: false,
  });
  expect(store.agentOfSession("closed-1")).toEqual({
    name: "demo · old",
    address: "/closed/storm/old",
    closed: true,
  });
  expect(store.agentOfSession("elsewhere")).toBeNull();
});

test("forget removes one entry for good", () => {
  let saves = 0;
  const [a, b] = [entry(), entry()];
  const list = new ClosedList([a, b], () => saves++);
  expect(list.forget("local", "nope")).toBe(false);
  expect(list.forget(a.target, a.record.id)).toBe(true);
  expect(list.find(a.target, a.record.id)).toBeUndefined();
  expect(list.find(b.target, b.record.id)).toBe(b);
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
  const remote = entry({ target: "m1" }, { name: "Blake [review]" });
  const plain = entry(
    { workspaceLabel: null, labels: ["in-review"] },
    {
      cwd: undefined,
      conversation: session("claude", "d46944e9-b154-49c0-bfb1-83d9cbc3f998"),
    },
  );
  const list = new ClosedList([plain, remote, work]);
  const ids = (target: string | null, search: string) =>
    list
      .query(target, search, null)
      .entries.map((e) => closedEntryKey(e.target, e.record.id));
  const key = (e: ClosedEntry) => closedEntryKey(e.target, e.record.id);
  expect(ids(null, "")).toEqual([key(work), key(remote), key(plain)]);
  expect(ids("m1", "")).toEqual([key(remote)]);
  for (const search of [
    "port THE",
    "merge pr",
    "blake",
    "DEMO",
    "[review]",
    "projects/demo",
    "in-rev",
    "d46944e9-b154-49c0-bfb1-83d9cbc3f998",
  ]) {
    expect([search, ids(null, search).length > 0]).toEqual([search, true]);
  }
  expect(ids(null, "  merge  ")).toEqual([key(work)]);
  expect(ids("local", "blake")).toEqual([]);
  expect(ids(null, "D46944E9")).toEqual([key(plain)]);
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
      closedAt: NOW - Math.floor(i / 10) * 1_000,
    }),
  );
  const key = (e: ClosedEntry) => closedEntryKey(e.target, e.record.id);
  const list = new ClosedList([...entries].reverse());
  const first = list.query(null, "", null);
  expect(first.entries).toHaveLength(100);
  expect(first.before).not.toBeNull();

  // Between the pages, a new agent closes, and two entries are forgotten:
  // the last one of the first page and one of the second page.
  const fresh = entry({ closedAt: NOW + 1_000 });
  list.add(fresh);
  const lastShown = first.entries.at(-1);
  const nextUp = list.query(null, "", first.before).entries[0];
  if (!lastShown || !nextUp) throw new Error("missing paged entries");
  list.forget(lastShown.target, lastShown.record.id);
  list.forget(nextUp.target, nextUp.record.id);

  const second = list.query(null, "", first.before);
  const third = list.query(null, "", second.before);
  expect(third.before).toBeNull();
  const seen = [...first.entries, ...second.entries, ...third.entries].map(key);
  // Every entry once, in order, except the one forgotten before its page came.
  const expected = [...entries]
    .sort((a, b) => b.closedAt - a.closedAt || (key(a) < key(b) ? 1 : -1))
    .map(key)
    .filter((id) => id !== key(nextUp));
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

    // Legacy entries with a random id field load cleanly and drop it.
    await writeFile(
      file,
      JSON.stringify(kept.map((e) => ({ id: crypto.randomUUID(), ...e }))),
    );
    expect(await loadClosed(file)).toEqual(kept);

    // Entries of the wrong shape are dropped.
    const bad = [
      { ...entry(), target: 7 },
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
    // wrong counts as none.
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
    expect(
      (await loadClosed(file)).map((e) => [e.record.id, e.manualStatus]),
    ).toEqual(old.map((e) => [e.record.id, e.manualStatus]));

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

    // An entry without the record's fields is none.
    const { record: view, ...rest } = entry();
    await writeFile(
      file,
      JSON.stringify([{ ...rest, record: { ...view, runner: undefined } }]),
    );
    expect(await loadClosed(file)).toEqual([]);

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
  // The program is agy, not the harness's name.
  expect(resume("antigravity", "bc56")).toBe("agy --conversation 'bc56'");
  // A terminal's agy cannot open an agent's own data folder.
  expect(
    resumeCommand({
      ...entry().record,
      conversation: {
        ...session("antigravity", "bc56"),
        configDir: "/h/.gemini/ama/agy-1",
      },
    } as RecordView),
  ).toBeNull();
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
  const expected = [gone, piGone, workGone]
    .map((e) => closedEntryKey(e.target, e.record.id))
    .sort();
  const deleted = await deletedTranscripts(all, [machine], signal);
  expect([...deleted].sort()).toEqual(expected);

  // An older machine whose ama knows no closed-transcripts query (exit 2)
  // errors rather than falling back over SSH, so its entries count as kept.
  const olderBin = join(home, "older-bin");
  await mkdir(olderBin, { recursive: true });
  await writeFile(join(olderBin, "ama"), "#!/bin/sh\nexit 2\n");
  await chmod(join(olderBin, "ama"), 0o755);
  const older: Target = {
    id: "local",
    label: "storm",
    ssh: ["env", `HOME=${home}`, `PATH=${olderBin}:${process.env.PATH}`],
  };
  expect(await deletedTranscripts(all, [older], signal)).toEqual(new Set());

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
  async spanPage() {
    return null;
  },
  async lineEntries(agent, _ssh, at) {
    if (agent.conversation?.value !== "kept" || at !== 0) return null;
    return [reply(0, "whole line")];
  },
  async readOutline(agent) {
    if (agent.conversation?.value !== "kept") return null;
    const prompt = { at: 0, n: 0, who: "you" as const, text: "first" };
    return { prompts: [{ ...prompt, time: null }], end: 100 };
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
    targets.map((t) => [
      t.id,
      {
        run: async (_args: string[], input: string) =>
          input ? JSON.stringify({ summary: JSON.parse(input).summary }) : "",
      } as unknown as MachineClient,
    ]),
  ),
) {
  const closed = new ClosedList(entries);
  const store = new Store(targets, undefined, closed);
  // As a machine's watch does after the first snapshot. agent-1 stays connecting.
  store.setStatus(targets[0]?.id ?? "", "online");
  const refresher = new Refresher(store, targets, {
    client,
    concurrency: 1,
    machines,
  });
  const server = serve({
    port: 0,
    store,
    refresher,
    targets,
    cleaner: new Cleaner(store),
    switcher: new Switcher(store, new Map()),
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
      labels: ["herdr"],
      model: { model: "claude-opus-5-5", effort: "high" },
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
    {
      name: "porter",
      runner: agentOf(
        record({
          activity: "closed",
          closed: {
            at: NOW - 1_000,
            by: "request",
            reason: "closed on request",
            turn: false,
            call: null,
          },
          context: { tokens: 120_000, window: 1_000_000 },
        }),
      ).runner,
    },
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
    id: jsonId(kept),
    agentId: kept.record.id,
    closedAt: new Date(kept.closedAt).toISOString(),
    reason: "closed on request",
    machine: "storm",
    workspaceId: kept.record.workspaceId,
    workspaceLabel: "demo",
    agent: "claude",
    name: "porter",
    cwd: "/home/sample/projects/demo",
    labels: ["herdr"],
    pins: [],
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
    model: { model: "claude-opus-5-5", effort: "high" },
    context: { tokens: 120_000, window: 1_000_000 },
    resume: "cd '/home/sample/projects/demo' && claude --resume 'kept'",
    resumable: true,
    log: null,
    conversation: closedAddress("storm", kept.record.id),
    transcriptDeleted: false,
    cutOff: null,
    waits: [],
  } satisfies ClosedAgentJson);
  const actions = answer.entries.map((e) => [
    e.id,
    e.resume !== null,
    e.resumable,
    e.conversation !== null,
    e.transcriptDeleted,
  ]);
  expect(actions).toEqual([
    [jsonId(kept), true, true, true, false],
    [jsonId(gone), false, false, false, true],
    // agent-1 is not online, so its transcripts go unchecked.
    [jsonId(offline), true, true, true, false],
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
    [...entries, remote].map(jsonId),
  );
  expect((await answer("machine=agent-1")).entries.map((e) => e.id)).toEqual([
    jsonId(remote),
  ]);
  expect(
    (await answer("machine=m1&search=FAR")).entries.map((e) => e.id),
  ).toEqual([jsonId(remote)]);
  expect((await answer("machine=storm&search=far")).entries).toEqual([]);

  expect(
    await error(await get("/api/closed?machine=tuxedo&before=x&page=2")),
  ).toEqual([
    400,
    'unknown parameter "page"; use machine, search, runs, before; no machine "tuxedo"; the machines are storm, agent-1; before must be a cursor that an earlier answer gave',
  ]);
  expect(
    (await fetch((await get("/api/closed")).url, { method: "POST" })).status,
  ).toBe(405);
});

test("cached pins stay visible when the machine skips an unchanged closed group", async () => {
  const pins = [{ block: "10.0.abc1", name: "Note" }];
  const a = entry({ meta: { pins } });
  const { get } = setup([a]);
  expect((await (await get(apiOf(a))).json()).pins).toEqual(pins);
  expect((await (await get("/api/pins")).json()).pins).toMatchObject([
    { ...pins[0], closed: true },
  ]);
});

test("one entry, and forget with the checks of an action", async () => {
  const [a, b] = [entry(), entry()];
  const { get, post } = setup([a, b]);
  expect(((await (await get(apiOf(a))).json()) as ClosedAgentJson).id).toBe(
    jsonId(a),
  );
  expect(await error(await get("/api/closed/storm/nope"))).toEqual([
    404,
    "no such closed agent",
  ]);
  expect((await post(apiOf(a))).status).toBe(405);

  expect((await get(apiOf(a, "forget"))).status).toBe(405);
  expect(
    (
      await post(apiOf(a, "forget"), {
        Origin: "https://evil.example",
      })
    ).status,
  ).toBe(403);
  expect(
    (await post(apiOf(a, "forget"), { "Content-Type": "text/plain" })).status,
  ).toBe(415);
  expect((await get(apiOf(a))).status).toBe(200);

  const forgot = await post(apiOf(a, "forget"));
  expect([forgot.status, await forgot.json()]).toEqual([200, { ok: true }]);
  expect((await get(apiOf(a))).status).toBe(404);
  expect((await post(apiOf(a, "forget"))).status).toBe(404);
  const list = (await (await get("/api/closed")).json()) as ClosedAgentsJson;
  expect(list.entries.map((e) => e.id)).toEqual([jsonId(b)]);
});

test("a runner's closed agent resumes under its ID, shows its log, and forget deletes it on its machine", async () => {
  const summary: StoredSummary = {
    summary: { work: "w", status: "done", next: "n", links: [] },
    ranAt: 1,
    lastActivity: null,
    stateChangeSeq: 1,
    effort: "low",
    runMs: 1,
  };
  // The resume checks the agent's folder on its machine, here this one.
  const work = await mkdtemp(join(tmpdir(), "ama-closed-work-"));
  const runner = entry({
    closedAt: NOW - 1_000,
    record: { ...closedRunner(NOW - 1_000), cwd: work },
    summary,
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
      return args[1] === "resume" ? JSON.stringify(record({ seq: 1 })) : "";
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
  const json = (await (await get(apiOf(runner))).json()) as ClosedAgentJson;
  expect(json).toMatchObject({
    reason: `reason ${NOW - 1_000}`,
    resumable: true,
    log: apiOf(runner, "log"),
    cutOff: null,
  });
  // A close by the shutdown shows as the restart's, whatever its reason.
  expect(
    ((await (await get(apiOf(other))).json()) as ClosedAgentJson).reason,
  ).toBe("closed by the restart");
  expect(await (await get(apiOf(runner, "log"))).json()).toEqual({
    log: "the log\n",
  });

  // An agent whose folder is gone resumes only in another one, which the
  // page asks for.
  const refused = await post(apiOf(gone, "resume"));
  expect([refused.status, await refused.json()]).toEqual([
    409,
    { error: "storm has no folder /work", folderGone: true },
  ]);
  expect(runs).toEqual([["agent", "log", "a1"]]);

  // The answer waits until the watch lists the agent again. The default
  // config names no profile "fake", so the record's own stays.
  store.setSummary("local a1", summary);
  let answered = false;
  const resumed = post(apiOf(runner, "resume")).finally(() => {
    answered = true;
  });
  await until(() => runs.some((r) => r[1] === "resume"), "the resume");
  await Bun.sleep(20);
  expect(answered).toBe(false);
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "one", number: 1, folder: "/work" }],
    agents: [agentOf(record({ seq: 1 }))],
  });
  expect(await (await resumed).json()).toEqual({
    workspace: "w1",
    agentId: "a1",
    conversation: "/agents/storm/a1",
  });
  // An idle resume keeps the status count and the summary current.
  expect(store.agent("local", "a1")?.outdated).toBe(false);
  // A workspace that is gone comes back under its ID, with the old name.
  expect(runs).toEqual([
    ["agent", "log", "a1"],
    ["workspace", "create", "--json"],
    ["agent", "resume", "a1"],
  ]);
  expect(creates).toEqual([{ id: "w1", name: "demo", folder: work }]);
  // The open agent leaves the closed list.
  expect((await get(apiOf(runner))).status).toBe(404);

  // A machine that fails keeps the entry, so that a later try can delete the folder.
  runs.length = 0;
  fails = "ssh: no route";
  expect(await error(await post(apiOf(other, "forget")))).toEqual([
    502,
    "ssh: no route",
  ]);
  fails = null;
  expect((await post(apiOf(other, "forget"))).status).toBe(200);
  expect(runs).toEqual([
    ["agent", "forget", "a2"],
    ["agent", "forget", "a2"],
  ]);
  expect((await get(apiOf(other))).status).toBe(404);

  // An agent whose folder another dashboard deleted leaves the list too.
  fails = "ama agent forget: no agent a3";
  expect((await post(apiOf(gone, "forget"))).status).toBe(200);
  expect((await get(apiOf(gone))).status).toBe(404);
  await rm(work, { recursive: true });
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
        ((await (await get(apiOf(e))).json()) as ClosedAgentJson).cutOff,
    ),
  );
  expect(cutOffs).toEqual([{ call }, { call: null }, null]);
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
  const res = await post(apiOf(kept, "refresh"));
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
  expect(closed.find(kept.target, kept.record.id)?.summary?.summary.work).toBe(
    "Fixed the build",
  );

  expect(await error(await post(apiOf(pi, "refresh")))).toEqual([
    409,
    "the dashboard reads no transcript of this agent",
  ]);
  expect((await post("/api/closed/storm/nope/refresh")).status).toBe(404);
  expect(
    (
      await post(apiOf(kept, "refresh"), {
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
  expect((await post(apiOf(kept, "refresh"))).status).toBe(409);
  expect(asked).toHaveLength(1);
});

test("a closed agent's conversation reads as a listed agent's", async () => {
  const kept = entry();
  const gone = entry({}, { conversation: session("claude", "gone") });
  const unlisted = entry({ target: "tuxedo", machine: "tuxedo" });
  const { get } = setup([kept, gone, unlisted]);
  const path = (e: ClosedEntry, rest: string) => apiOf(e, rest);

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
  const outline = await get(path(kept, "outline"));
  expect(outline.headers.get("cache-control")).toBe("no-store");
  expect(await outline.json()).toEqual({
    prompts: [{ at: 0, n: 0, who: "you", text: "first", time: null }],
    end: 100,
  });
  expect((await get(path(gone, "outline"))).status).toBe(404);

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
  expect((await get("/api/closed/storm/nope/conversation")).status).toBe(404);
  expect((await get(path(kept, "live"))).status).toBe(404);
});

test("ClosedList.add updates an existing entry's tag when it differs and saves", async () => {
  let saves = 0;
  let notified = 0;
  const at = NOW - 5_000;
  const first = entry({ closedAt: at, record: closedRunner(at) });
  const list = new ClosedList([first], () => saves++);
  list.listen(() => notified++);

  // Missing tag gets filled in and saved without notifying listeners.
  list.add(entry({ closedAt: at, record: closedRunner(at), tag: "tag-1" }));
  expect(list.find("local", "a1")?.tag).toBe("tag-1");
  expect(saves).toBe(1);
  expect(notified).toBe(0);

  // Same tag again does not save.
  list.add(entry({ closedAt: at, record: closedRunner(at), tag: "tag-1" }));
  expect(saves).toBe(1);

  // Changed tag updates and saves.
  list.add(entry({ closedAt: at, record: closedRunner(at), tag: "tag-2" }));
  expect(list.find("local", "a1")?.tag).toBe("tag-2");
  expect(saves).toBe(2);

  // store.recordClosedRunner plumbs tag into the entry.
  const store = new Store([machine], undefined, list);
  store.recordClosedRunner(
    "local",
    closedRunner(NOW - 1_000, "request", "b1"),
    "one",
    "tag-b",
  );
  expect(list.find("local", "b1")?.tag).toBe("tag-b");

  // loadClosed keeps string tags and ignores non-string ones.
  const dir = await mkdtemp(join(tmpdir(), "ama-closed-tag-"));
  try {
    const file = join(dir, "closed.json");
    await writeFile(
      file,
      JSON.stringify([
        entry({ tag: "abcd1234abcd1234" }),
        { ...entry(), tag: 42 },
      ]),
    );
    const loaded = await loadClosed(file);
    expect(loaded[0]?.tag).toBe("abcd1234abcd1234");
    expect(loaded[1]).not.toHaveProperty("tag");
  } finally {
    await rm(dir, { recursive: true });
  }
});
