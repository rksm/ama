import { expect, test } from "bun:test";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Item } from "../conversation/entries.ts";
import type { ConversationRef } from "../conversation/read.ts";
import {
  readTurnItems,
  type Turn,
  type TurnLine,
} from "../conversation/stats.ts";
import type { Subagent } from "../conversation/subagents.ts";
import { ClosedList } from "./closed.ts";
import { Prices } from "./prices.ts";
import type { RecordView } from "./records.ts";
import type { Store } from "./state.ts";
import { costOf, Stats } from "./stats.ts";

const PRICES = {
  claude: { input: 1, cacheRead: 0.1, cacheWrite: 2, output: 10 },
  "claude-opus": { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 },
};

const record = (id: string, conversation: ConversationRef, cwd: string) =>
  ({
    id,
    name: id,
    cwd,
    conversation,
    runner: { profile: id === "m" ? "meta" : "claude", parent: null },
  }) as unknown as RecordView;
const claude = (value: string): ConversationRef => ({
  agent: "claude",
  kind: "id",
  value,
});
const time = (s: number) =>
  new Date(Date.UTC(2026, 10, 27, 9, 0, s)).toISOString();
/** Each item on a line of its own. */
const byLine = (items: Item[]): TurnLine[] =>
  items.map((item, at) => ({ at, items: [item] }));

const turn = (s: number, text: string, output: number): Item[] => [
  { kind: "prompt", text, absorbed: false, images: [], time: time(s) },
  {
    kind: "usage",
    tokens: 0,
    window: null,
    model: null,
    spent: {
      model: "claude-opus-5-5",
      input: 1_000_000,
      cacheRead: 0,
      cacheWrite: 0,
      output,
    },
    time: time(s + 5),
  },
];

test("a read takes only what a transcript got since the last one, and nothing of a closed agent", async () => {
  const target = { id: "local", label: "storm", ssh: null };
  const open = { record: record("m", claude("one"), "/p/ama.meta-ama-x-1") };
  const store = {
    state: () => ({
      targets: [{ id: "local", status: "online", agents: [open] }],
    }),
    agentLabels: () => ["ama"],
    subAgents: () => [],
  } as unknown as Store;
  const closed = new ClosedList([]);
  closed.add({
    closedAt: 5,
    target: "local",
    machine: "storm",
    record: record("c", claude("two"), "/p/ama"),
    workspaceLabel: null,
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  });
  // Each transcript holds one turn per 100 bytes.
  const sizes: Record<string, number> = { one: 100, two: 200 };
  const reads: string[] = [];
  const stats = new Stats(
    {},
    () => {},
    store,
    closed,
    [target],
    new Prices(null),
    async (agent, from) => {
      const id = agent.conversation?.value ?? "";
      reads.push(`${id}@${from}`);
      const size = sizes[id] ?? 0;
      const items: Item[] = [];
      for (let at = from; at < size; at += 100) {
        // The closed agent's first turn is a copy of the open agent's, as after a fork.
        items.push(
          ...turn(
            id === "two" && at === 0 ? 0 : at + (id === "two" ? 1000 : 0),
            "hello",
            1000,
          ),
        );
      }
      return { lines: byLine(items), reached: size, end: size };
    },
    async (conversation) => [
      { conversation, start: 0, end: sizes[conversation.value] ?? 0, at: 0 },
    ],
    async () => [],
  );
  await stats.refresh();
  sizes.one = 300;
  // A quick read ends before the page's request is answered.
  const answer = await stats.respond(
    new Request("http://x/api/stats?refresh"),
    PRICES,
  );
  expect((await answer.json()).scan.running).toBe(false);
  expect(reads.sort()).toEqual(["one@0", "one@100", "two@0"]);

  const json = stats.json(PRICES);
  expect(json.scan).toEqual({ done: 2, total: 2, running: false, errors: [] });
  expect(json.agents).toEqual([
    {
      id: "storm:m",
      machine: "storm",
      name: "m",
      project: "ama",
      kind: "meta",
      parent: null,
      page: "/agents/storm/m",
      harness: "claude",
      model: "claude-opus-5-5",
      effort: "default",
      createdAt: Date.UTC(2026, 10, 27, 9, 0, 0),
      closedAt: null,
      status: "idle",
    },
    {
      id: "storm:c",
      machine: "storm",
      name: "c",
      project: "ama",
      kind: "agent",
      parent: null,
      page: expect.stringMatching(/^\/closed\//),
      harness: "claude",
      model: "claude-opus-5-5",
      effort: "default",
      createdAt: Date.UTC(2026, 10, 27, 9, 18, 20),
      closedAt: 5,
      status: null,
    },
  ]);
  // Three turns of the open agent, and the closed one's own turn: the copy counts once.
  expect(json.turns.map((row) => row[0])).toEqual([0, 0, 0, 1]);
  expect(json.turns[0]?.[12]).toBe(4.02);
  expect(json.unpriced).toEqual([]);
  // The price is Robert's own, and no harness counted a cost itself.
  expect(json.prices).toEqual({
    source: null,
    fetchedAt: null,
    of: {
      "claude-opus-5-5": { ...PRICES["claude-opus"], from: "config.yaml" },
    },
    counted: [],
  });
  // What the file keeps reads back.
  const again = new Stats(
    stats.saved(),
    () => {},
    store,
    closed,
    [target],
    new Prices(null),
  );
  expect(again.json(PRICES).turns).toEqual(json.turns);
});

test("a turn costs its tokens at the model's price, or what the harness counted", () => {
  const base = {
    input: 1_000_000,
    cacheRead: 2_000_000,
    cacheWrite: 0,
    output: 100_000,
  };
  expect(costOf({ ...base, cost: null } as never, PRICES.claude)).toBeCloseTo(
    2.2,
  );
  expect(costOf({ ...base, cost: 0.5 } as never, PRICES.claude)).toBe(0.5);
  expect(costOf({ ...base, cost: null } as never, null)).toBeNull();
});

test("a sub-agent's turns and a harness's subagent's turns count, each marked", async () => {
  const target = { id: "local", label: "storm", ssh: null };
  const open = { record: record("m", claude("one"), "/p/ama") };
  // A sub-agent that the overview hides, and one that closed.
  const hidden = record("w", claude("two"), "/p/ama");
  const gone = record("x", claude("three"), "/p/ama");
  for (const r of [hidden, gone])
    (r.runner as { parent: string | null }).parent = "m";
  (gone.runner as { closed: unknown }).closed = { at: 9 };
  const store = {
    state: () => ({
      targets: [{ id: "local", status: "online", agents: [open] }],
    }),
    agentLabels: () => [],
    subAgents: () => [hidden],
  } as unknown as Store;
  const closed = new ClosedList([
    {
      closedAt: 9,
      target: "local",
      machine: "storm",
      record: gone,
      workspaceLabel: "demo",
      labels: [],
      summary: null,
      manualStatus: null,
      lastActivity: null,
      outdated: false,
    },
  ]);
  const reads: string[] = [];
  let written = 5;
  const stats = new Stats(
    {},
    () => {},
    store,
    closed,
    [target],
    new Prices(null),
    async (agent, from) => {
      const id = `${agent.conversation?.value}${agent.subagent ? `/${agent.subagent}` : ""}`;
      reads.push(`${id}@${from}`);
      const start = { one: 0, two: 100, three: 200, "one/task": 300 }[id] ?? 0;
      // A subagent's transcript starts without a prompt.
      const items = agent.subagent
        ? turn(start, "", 7).slice(1)
        : turn(start, "go", 7);
      return { lines: byLine(from ? [] : items), reached: 10, end: 10 };
    },
    async (conversation) => [{ conversation, start: 0, end: 10, at: 0 }],
    async (agent) =>
      agent.conversation?.value === "one"
        ? [{ id: "task", lastWrite: written } as never]
        : [],
  );
  await stats.refresh();
  expect(reads.sort()).toEqual(["one/task@0", "one@0", "three@0", "two@0"]);
  const json = stats.json(PRICES);
  expect(json.agents.map((a) => [a.name, a.kind, a.parent, a.page])).toEqual([
    ["m", "meta", null, "/agents/storm/m"],
    ["x", "worker", "storm:m", "/closed/storm/x"],
    ["w", "worker", "storm:m", "/agents/storm/w"],
  ]);
  // The agent's own turn, its subagent's turn under it, and the sub-agents' turns.
  expect(json.turns.map((row) => [row[0], row[17]])).toEqual([
    [0, 0],
    [0, 2],
    [1, 1],
    [2, 1],
  ]);
  // A subagent's transcript that did not change is not read again, and one that did is.
  reads.length = 0;
  await stats.refresh();
  expect(reads).not.toContain("one/task@10");
  written = 6;
  await stats.refresh();
  expect(reads).toContain("one/task@10");
  // The sub-agent that closed is read once.
  expect(reads.filter((r) => r.startsWith("three"))).toEqual([]);
});

test("open agents without turns or a conversation still appear with their lifecycle and live status", () => {
  const target = { id: "local", label: "storm", ssh: null };
  const fresh = {
    record: {
      id: "fresh",
      name: "fresh",
      cwd: "/p/ama",
      harness: "codex",
      status: "working",
      createdAt: 1_700_000_000_000,
      runner: {
        profile: "codex",
        parent: null,
        model: "gpt-5.4",
        effort: "high",
      },
    } as unknown as RecordView,
  };
  const store = {
    state: () => ({
      targets: [{ id: "local", status: "online", agents: [fresh] }],
    }),
    agentLabels: () => [],
    subAgents: () => [],
  } as unknown as Store;
  const stats = new Stats(
    {},
    () => {},
    store,
    new ClosedList([]),
    [target],
    new Prices(null),
  );
  const json = stats.json(PRICES);
  expect(json.agents).toEqual([
    {
      id: "storm:fresh",
      machine: "storm",
      name: "fresh",
      project: "ama",
      kind: "agent",
      parent: null,
      page: "/agents/storm/fresh",
      harness: "codex",
      model: "gpt-5.4",
      effort: "high",
      createdAt: 1_700_000_000_000,
      closedAt: null,
      status: "working",
    },
  ]);
  expect(json.turns).toEqual([]);
});

test("a closed scan from before SCAN_VERSION rescans once and then stays cached", async () => {
  const target = { id: "local", label: "storm", ssh: null };
  const store = {
    state: () => ({
      targets: [{ id: "local", status: "online", agents: [] }],
    }),
    agentLabels: () => [],
    subAgents: () => [],
  } as unknown as Store;
  const closed = new ClosedList([]);
  closed.add({
    closedAt: 10,
    target: "local",
    machine: "storm",
    record: {
      ...record(
        "p",
        { agent: "pi", kind: "path", value: "/p.jsonl" },
        "/p/ama",
      ),
      harness: "pi",
    } as unknown as RecordView,
    workspaceLabel: null,
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  });
  const reads: string[] = [];
  const stats = new Stats(
    {
      "local|pi|/p.jsonl": {
        version: 5,
        reached: 100,
        fold: { turns: [], last: null, named: null },
        closedAt: 10,
        subagents: [],
      },
    },
    () => {},
    store,
    closed,
    [target],
    new Prices(null),
    async (agent) => {
      reads.push(agent.conversation?.value ?? "");
      return { lines: byLine(turn(20, "pi", 100)), reached: 100, end: 100 };
    },
    async (conversation) => [{ conversation, start: 0, end: 100, at: 0 }],
    async () => [],
  );
  await stats.refresh();
  await stats.refresh();
  expect(reads).toEqual(["/p.jsonl"]);
});

test("a turn's cache misses reach the JSON, priced at its model's price", async () => {
  const target = { id: "local", label: "storm", ssh: null };
  const open = { record: record("a", claude("one"), "/p/ama") };
  const store = {
    state: () => ({
      targets: [{ id: "local", status: "online", agents: [open] }],
    }),
    agentLabels: () => [],
    subAgents: () => [],
  } as unknown as Store;
  const call = (s: number, cacheRead: number, cacheWrite: number): Item => ({
    kind: "usage",
    tokens: 0,
    window: null,
    model: null,
    spent: {
      model: "claude-opus-5-5",
      input: 0,
      cacheRead,
      cacheWrite,
      output: 10,
    },
    time: time(s),
  });
  const prompt = (s: number): Item => ({
    kind: "prompt",
    text: "go",
    absorbed: false,
    images: [],
    time: time(s),
  });
  const stats = new Stats(
    {},
    () => {},
    store,
    new ClosedList([]),
    [target],
    new Prices(null),
    async () => ({
      // A pause of 10 minutes, past the 5 minutes of an unknown life.
      lines: byLine([
        prompt(0),
        call(1, 0, 100_000),
        prompt(601),
        call(602, 0, 101_000),
      ]),
      reached: 100,
      end: 100,
    }),
    async (conversation) => [{ conversation, start: 0, end: 100, at: 0 }],
    async () => [],
  );
  await stats.refresh();
  const rows = stats.json(PRICES).turns;
  // 100,000 tokens written again, at $5 less $0.20 read per million.
  expect(rows.map((r) => r[18])).toEqual([[], [["pause", 100_000, 0.48]]]);
});

test("a scan of an older version keeps its turns until a read replaces it", async () => {
  const target = { id: "local", label: "storm", ssh: null };
  const open = { record: record("a", claude("one"), "/p/ama") };
  const store = {
    state: () => ({
      targets: [{ id: "local", status: "online", agents: [open] }],
    }),
    agentLabels: () => [],
    subAgents: () => [],
  } as unknown as Store;
  // As stats.json held it before the turns had their misses.
  const old = {
    at: Date.parse(time(0)),
    took: 5,
    first: null,
    chars: 5,
    model: "claude-opus-5-5",
    effort: null,
    input: 1_000,
    cacheRead: 0,
    cacheWrite: 0,
    output: 10,
    cost: null,
    tools: {},
    failed: 0,
    errors: [],
    interrupted: false,
  };
  let readable = false;
  const stats = new Stats(
    {
      "local|claude|one": {
        reached: 100,
        fold: { turns: [old as unknown as Turn], last: null, named: null },
        subagents: [],
      },
    },
    () => {},
    store,
    new ClosedList([]),
    [target],
    new Prices(null),
    async () =>
      readable
        ? { lines: byLine(turn(30, "new", 10)), reached: 100, end: 100 }
        : null,
    async (conversation) => [{ conversation, start: 0, end: 100, at: 0 }],
    async () => [],
  );
  // The transcript cannot be read: the old turn stays, without misses.
  await stats.refresh();
  expect(stats.json(PRICES).turns.map((r) => [r[4], r[18]])).toEqual([
    [old.at, []],
  ]);
  expect(stats.saved()["local|claude|one"]?.fold.turns).toHaveLength(1);
  // A read from the start replaces it.
  readable = true;
  await stats.refresh();
  expect(stats.json(PRICES).turns.map((r) => r[4])).toEqual([
    Date.parse(time(30)),
  ]);
});

test("a transcript that ends inside a line keeps a closed agent's old scan until a read reaches its end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-stats-"));
  try {
    const file = join(dir, "conversation.jsonl");
    const line = (seconds: number, type: "user" | "assistant") =>
      `${JSON.stringify({
        type,
        timestamp: time(seconds),
        uuid: `${type}-${seconds}`,
        message:
          type === "user"
            ? { role: "user", content: `prompt ${seconds}` }
            : {
                id: `msg-${seconds}`,
                content: [{ type: "text", text: "done" }],
                usage: { input_tokens: 5, output_tokens: 7 },
              },
      })}\n`;
    const whole = line(100, "user") + line(101, "assistant");
    const last = line(200, "user");
    // The harness died while it wrote the last line.
    await writeFile(file, whole + last.slice(0, 20));
    const conversation: ConversationRef = {
      agent: "claude",
      kind: "path",
      value: file,
    };

    // The read stops after the last whole line, and says where the file ends.
    const read = await readTurnItems({ conversation }, 0, null);
    expect(read?.reached).toBe(whole.length);
    expect(read?.end).toBe(whole.length + 20);
    expect(
      read?.lines.flatMap((l) => l.items).filter((i) => i.kind === "prompt"),
    ).toHaveLength(1);

    const target = { id: "local", label: "storm", ssh: null };
    const store = {
      state: () => ({
        targets: [{ id: "local", status: "online", agents: [] }],
      }),
      agentLabels: () => [],
      subAgents: () => [],
    } as unknown as Store;
    const closed = new ClosedList([]);
    closed.add({
      closedAt: 10,
      target: "local",
      machine: "storm",
      record: record("c", conversation, "/p/ama"),
      workspaceLabel: null,
      labels: [],
      summary: null,
      manualStatus: null,
      lastActivity: null,
      outdated: false,
    });
    // An older version's scan, with a turn of its own.
    const old = { at: Date.parse(time(0)), chars: 3, misses: [] };
    let reads = 0;
    const stats = new Stats(
      {
        [`local|claude|${file}`]: {
          reached: 50,
          fold: { turns: [old as unknown as Turn], last: null, named: null },
          closedAt: 10,
          subagents: [],
        },
      },
      () => {},
      store,
      closed,
      [target],
      new Prices(null),
      (agent, from, ssh) => {
        reads++;
        return readTurnItems(agent, from, ssh);
      },
      async (c) => [{ conversation: c, start: 0, end: 1_000_000, at: 0 }],
      async () => [],
    );
    const times = () => stats.json(PRICES).turns.map((r) => r[4]);
    // Twice: a read that stops before the end keeps the old scan, and does
    // not mark the agent as read for good.
    await stats.refresh();
    await stats.refresh();
    expect(times()).toEqual([old.at]);
    expect(reads).toBe(2);
    // Once the line is whole, the read replaces the old scan, and the
    // closed agent is read no more.
    await appendFile(file, last.slice(20));
    await stats.refresh();
    expect(times()).toEqual([Date.parse(time(100)), Date.parse(time(200))]);
    await stats.refresh();
    expect(reads).toBe(3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an earlier stint's subagent that grew after the stint's last read is read again before the agent counts as read", async () => {
  const target = { id: "local", label: "storm", ssh: null };
  const conversation: ConversationRef = {
    ...claude("two"),
    earlier: [
      {
        conversation: claude("one"),
        marker: null,
        start: 0,
        end: 100,
        profile: "claude",
        model: null,
        switchedAt: 5,
      },
    ],
  };
  const agent = record("c", conversation, "/p/ama");
  // The agent runs in "one" at first, then switches to "two" and closes.
  let open = true;
  const store = {
    state: () => ({
      targets: [
        {
          id: "local",
          status: "online",
          agents: open ? [{ record: agent }] : [],
        },
      ],
    }),
    agentLabels: () => [],
    subAgents: () => [],
  } as unknown as Store;
  const closed = new ClosedList([]);
  closed.add({
    closedAt: 10,
    target: "local",
    machine: "storm",
    record: agent,
    workspaceLabel: null,
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  });
  // The subagent of "one" writes a second turn after the stint's last read.
  let task = { size: 100, lastWrite: 5 };
  let failing = false;
  const reads: string[] = [];
  const stats = new Stats(
    {},
    () => {},
    store,
    closed,
    [target],
    new Prices(null),
    async (a, from) => {
      const id = `${a.conversation?.value}${a.subagent ? `/${a.subagent}` : ""}`;
      reads.push(`${id}@${from}`);
      if (id !== "one/task") {
        const at = id === "one" ? 0 : 100;
        return { lines: byLine(turn(at, id, 10)), reached: 100, end: 100 };
      }
      // A reread that fails, as when it timed out.
      if (failing) return null;
      const items = [turn(50, "task", 10), turn(150, "task", 10)]
        .slice(from / 100, task.size / 100)
        .flat();
      return { lines: byLine(items), reached: task.size, end: task.size };
    },
    async (c) => [
      { conversation: claude("one"), start: 0, end: 100, at: 0 },
      ...(open ? [] : [{ conversation: c, start: 0, end: 100, at: 0 }]),
    ],
    async ({ conversation: c }) =>
      c?.value === "one"
        ? [{ id: "task", lastWrite: task.lastWrite } as Subagent]
        : [],
  );
  await stats.refresh();
  expect(reads.splice(0)).toEqual(["one@0", "one/task@0"]);
  task = { size: 200, lastWrite: 6 };
  open = false;
  failing = true;
  // The parent's transcript of "one" stands still, but its subagent grew:
  // a reread that fails leaves the agent not read.
  await stats.refresh();
  expect(reads.splice(0)).toEqual(["one/task@100", "two@0"]);
  failing = false;
  await stats.refresh();
  expect(reads.splice(0)).toEqual(["one/task@100"]);
  // Now the agent counts as read, and its subagent's new turn counts.
  await stats.refresh();
  expect(reads).toEqual([]);
  expect(stats.json(PRICES).turns.map((r) => [r[4], r[17]])).toEqual([
    [Date.parse(time(0)), 0],
    [Date.parse(time(50)), 2],
    [Date.parse(time(150)), 2],
    [Date.parse(time(100)), 0],
  ]);
});

/**
 * An open agent of a harness, Claude by default, with a subagent "task",
 * whose listing the test sets: its size and write time, or none when its
 * transcript is gone. The task's transcript holds a turn per 100 bytes.
 */
function withTask(harness = "claude") {
  const target = { id: "local", label: "storm", ssh: null };
  const agent = record(
    "a",
    { agent: harness, kind: "id", value: "one" },
    "/p/ama",
  );
  const store = {
    state: () => ({
      targets: [{ id: "local", status: "online", agents: [{ record: agent }] }],
    }),
    agentLabels: () => [],
    subAgents: () => [],
  } as unknown as Store;
  const test = {
    task: { bytes: 100, lastWrite: 5 } as {
      bytes: number;
      lastWrite: number;
    } | null,
    reads: [] as string[],
    stats: undefined as unknown as Stats,
    /** The times of the task's turns that the JSON counts. */
    counted: () =>
      test.stats
        .json(PRICES)
        .turns.filter((r) => r[17] === 2)
        .map((r) => r[4]),
  };
  test.stats = new Stats(
    {},
    () => {},
    store,
    new ClosedList([]),
    [target],
    new Prices(null),
    async (a, from) => {
      if (!a.subagent)
        return { lines: byLine(turn(0, "go", 10)), reached: 100, end: 100 };
      test.reads.push(`task@${from}`);
      const size = test.task?.bytes ?? 0;
      const items = [turn(50, "task", 10), turn(150, "task", 10)]
        .slice(from / 100, size / 100)
        .flat();
      return { lines: byLine(items), reached: size, end: size };
    },
    async (c) => [{ conversation: c, start: 0, end: 100, at: 0 }],
    async () => (test.task ? [{ id: "task", ...test.task } as Subagent] : []),
  );
  return test;
}

test("a subagent that a listing no longer finds keeps its counted turns", async () => {
  // Pi's parent transcript is read again from its start on each refresh.
  for (const harness of ["claude", "pi"]) {
    const t = withTask(harness);
    await t.stats.refresh();
    expect(t.counted()).toEqual([Date.parse(time(50))]);
    // Its transcript is gone.
    t.task = null;
    await t.stats.refresh();
    expect({ harness, counted: t.counted() }).toEqual({
      harness,
      counted: [Date.parse(time(50))],
    });
  }
});

test("a subagent that grew within the same second of its write time is read again", async () => {
  const t = withTask();
  await t.stats.refresh();
  t.task = { bytes: 200, lastWrite: 5 };
  await t.stats.refresh();
  expect(t.reads).toEqual(["task@0", "task@100"]);
  expect(t.counted()).toEqual([Date.parse(time(50)), Date.parse(time(150))]);
  // Unchanged in size and time, it is not read again.
  await t.stats.refresh();
  expect(t.reads).toHaveLength(2);
});

test("remote agents on one machine are scanned in one batched stats query", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-stats-batch-"));
  try {
    const bin = join(dir, "bin");
    const log = join(dir, "calls.log");
    await mkdir(bin);
    const mainPath = new URL("../main.ts", import.meta.url).pathname;
    await writeFile(
      join(bin, "ama"),
      `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(mainPath)} "$@"
`,
    );
    await chmod(join(bin, "ama"), 0o755);
    const fixture = join(
      import.meta.dir,
      "../conversation/fixtures/claude/conversation.jsonl",
    );
    const f1 = join(dir, "a1.jsonl");
    const f2 = join(dir, "a2.jsonl");
    const raw = await readFile(fixture, "utf8");
    await writeFile(f1, raw);
    await writeFile(f2, raw);
    const remoteTarget = {
      id: "m1",
      label: "remote-1",
      ssh: ["env", `PATH=${bin}:${process.env.PATH}`],
    };
    const store = {
      state: () => ({
        targets: [
          {
            id: "m1",
            status: "online",
            agents: [
              {
                record: record(
                  "a1",
                  { agent: "claude", kind: "path", value: f1 },
                  "/p/ama",
                ),
              },
              {
                record: record(
                  "a2",
                  { agent: "claude", kind: "path", value: f2 },
                  "/p/ama",
                ),
              },
              // Fake harness has no transcript reader and must not be sent.
              {
                record: record(
                  "a3",
                  { agent: "fake", kind: "id", value: "fake-1" },
                  "/p/ama",
                ),
              },
            ],
          },
        ],
      }),
      agentLabels: () => [],
      subAgents: () => [],
    } as unknown as Store;
    const stats = new Stats(
      {},
      () => {},
      store,
      new ClosedList([]),
      [remoteTarget],
      new Prices(null),
      async () => {
        throw new Error("fallback read should not run");
      },
      async () => {
        throw new Error("fallback chain should not run");
      },
      async () => {
        throw new Error("fallback subagents should not run");
      },
    );
    await stats.refresh();
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls).toEqual(["agent query stats"]);
    const json = stats.json(PRICES);
    expect(json.scan).toEqual({
      done: 3,
      total: 3,
      running: false,
      errors: [],
    });
    expect(json.turns.length).toBeGreaterThan(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
