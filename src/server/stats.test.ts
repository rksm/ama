import { expect, test } from "bun:test";
import type { Item } from "../conversation/entries.ts";
import type { ConversationRef } from "../conversation/read.ts";
import { ClosedList } from "./closed.ts";
import type { RecordView } from "./records.ts";
import type { Store } from "./state.ts";
import { costOf, priceOf, Stats } from "./stats.ts";

const PRICES = {
  claude: { input: 1, cacheRead: 0.1, cacheWrite: 2, output: 10 },
  "claude-opus": { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 },
};

test("a model takes the price of the longest name that its name starts with", () => {
  expect(priceOf("claude-opus-5-5", PRICES)).toBe(PRICES["claude-opus"]);
  expect(priceOf("claude-sonnet-5-5", PRICES)).toBe(PRICES.claude);
  expect(priceOf("gpt-6", PRICES)).toBeNull();
});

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
      return { items, reached: size };
    },
    async (conversation) => [
      { conversation, start: 0, end: sizes[conversation.value] ?? 0, at: 0 },
    ],
  );
  await stats.refresh();
  sizes.one = 300;
  await stats.refresh();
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
      page: "/agents/storm/m",
    },
    {
      id: "storm:c",
      machine: "storm",
      name: "c",
      project: "ama",
      kind: "agent",
      page: expect.stringMatching(/^\/closed\//),
    },
  ]);
  // Three turns of the open agent, and the closed one's own turn: the copy counts once.
  expect(json.turns.map((row) => row[0])).toEqual([0, 0, 0, 1]);
  expect(json.turns[0]?.[12]).toBe(4.02);
  expect(json.unpriced).toEqual([]);
  // What the file keeps reads back.
  const again = new Stats(stats.saved(), () => {}, store, closed, [target]);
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
