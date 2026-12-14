import { describe, expect, test } from "bun:test";
import type { BranchJson, FamilyJson, TurnJson } from "../view/branches.ts";
import {
  buildGraph,
  type Graph,
  railsOf,
  rowAddress,
  rowOfEntry,
  tipOrder,
} from "./log-graph.ts";

const agent = (name: string): BranchJson["agent"] => ({
  name,
  harness: "claude",
  model: null,
  status: "done",
  address: `/agents/storm/${name}`,
});

/** A turn at the time `time`, whose prompt sits at the offset `at` of its conversation and its reply after it. */
const turn = (
  number: number,
  at: number,
  time: number,
  context: number | null = null,
): TurnJson => ({
  number,
  prompt: { at, n: 0, block: `${at}.0.${time.toString(36)}` },
  merge: null,
  time,
  text: `prompt ${number} at ${at}\nmore`,
  replies: [
    {
      at: at + 10,
      n: 0,
      block: null,
      time: time + 1,
      text: `reply ${number}`,
      final: true,
    },
    {
      at: at + 5,
      n: 0,
      block: null,
      time: time + 1,
      text: "note",
      final: false,
    },
  ],
  context,
});

/**
 * The root "root" with three turns; "b", which left after the root's turn 2
 * with two turns of its own; the part that a rewind of the root dropped
 * after its turn 1; "c", which left b after its turn 3 and took no turn
 * yet; and a merge of b, through its turn 4, into the root after its turn 3.
 */
const FAMILY: FamilyJson = {
  machine: "storm",
  asked: "b",
  branches: [
    {
      id: "root",
      agent: agent("root"),
      conversation: "root",
      parent: null,
      shared: 0,
      turns: [
        turn(1, 100, 1000, 0.1),
        turn(2, 300, 2000, 0.15),
        turn(3, 500, 3000, 0.2),
      ],
      merges: [
        {
          entry: { at: 700, n: 0, block: null },
          time: 4000,
          after: 3,
          source: "b",
          sourceName: "b",
          way: "turns",
          through: 4,
        },
      ],
    },
    {
      id: "root@250",
      agent: null,
      conversation: "root",
      parent: "root",
      shared: 1,
      turns: [turn(2, 200, 1500)],
      merges: [],
    },
    {
      id: "b",
      agent: agent("b"),
      conversation: "b",
      parent: "root",
      shared: 2,
      turns: [turn(3, 900, 2500, 0.3), turn(4, 1100, 3500, 0.35)],
      merges: [],
    },
    {
      id: "c",
      agent: agent("c"),
      conversation: "c",
      parent: "b",
      shared: 3,
      turns: [],
      merges: [],
    },
  ],
};

const NONE = new Map();
const keys = (graph: Graph) =>
  graph.rows.map((row) => `${row.lane.id} ${row.kind} ${row.number}`);
const lane = (graph: Graph, id: string) => {
  const found = graph.lanes.find((l) => l.id === id);
  if (!found) throw new Error(`no lane ${id}`);
  return found;
};

describe("buildGraph", () => {
  test("puts the turns of all lanes oldest first, with the merge", () => {
    const graph = buildGraph(FAMILY, NONE, 2, new Set());
    expect(keys(graph)).toEqual([
      "root prompt 1",
      "root@250 prompt 2",
      "root prompt 2",
      "b prompt 3",
      "c start 3",
      "root prompt 3",
      "b prompt 4",
      "root merge 3",
    ]);
    expect(graph.rows.map((row) => row.index)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
  });

  test("gives the lanes their kinds, columns, branch points, and tips", () => {
    const graph = buildGraph(FAMILY, NONE, 2, new Set());
    const [root, rewound, b, c] = ["root", "root@250", "b", "c"].map((id) =>
      lane(graph, id),
    );
    expect([root, rewound, b, c].map((l) => l?.kind)).toEqual([
      "root",
      "rewound",
      "branch",
      "branch",
    ]);
    expect(root?.column).toBe(0);
    // The rewound part ends before b leaves, so b takes its column.
    expect(rewound?.column).toBe(1);
    expect(b?.column).toBe(1);
    expect(c?.column).toBe(2);
    expect(graph.columns).toBe(3);
    expect(b?.from?.key).toBe("root#300.0");
    // b's rails go on to the merge of b into the root.
    expect(b?.end).toBe(7);
    // c took no turn: it has a row of its own after its branch point, b's turn 3.
    expect(c?.tip?.key).toBe("c#start");
    expect(c?.tip?.index).toBe(4);
    expect(c?.from?.leaves.map((l) => l.id)).toEqual(["c"]);
    expect(b?.tip?.labels.map((l) => l.id)).toEqual(["b"]);
    expect(graph.rows.at(-1)?.labels.map((l) => l.id)).toEqual(["root"]);
    expect(graph.rows.at(-1)?.merge?.source?.id).toBe("b");
    // The colors of the branches with agents go by age.
    expect([root, rewound, b, c].map((l) => l?.color)).toEqual([0, 0, 1, 2]);
  });

  test("gives each prompt what its turn took of the context", () => {
    const graph = buildGraph(FAMILY, NONE, 2, new Set());
    const context = (key: string) =>
      graph.rows.find((row) => row.key === key)?.context;
    expect(context("root#100.0")).toBeCloseTo(0.1);
    expect(context("root#300.0")).toBeCloseTo(0.05);
    // b's first turn counts from the root's turn 2, where b left.
    expect(context("b#900.0")).toBeCloseTo(0.15);
    expect(context("b#1100.0")).toBeCloseTo(0.05);
    expect(context("root~rewound@200#200.0")).toBeNull();
  });

  test("level 3 adds the final replies, and level 1 keeps the starts, the parts, the merges, and the ends", () => {
    const three = buildGraph(FAMILY, NONE, 3, new Set());
    expect(keys(three).filter((key) => key.startsWith("b "))).toEqual([
      "b prompt 3",
      "b reply 3",
      "b prompt 4",
      "b reply 4",
    ]);
    // At level 3, c leaves after b's turn 3 ends: after its reply.
    expect(lane(three, "c").from?.key).toBe("b#910.0");
    const one = buildGraph(FAMILY, NONE, 1, new Set());
    expect(keys(one)).toEqual([
      "root prompt 1",
      "root@250 prompt 2",
      "root prompt 2",
      "b prompt 3",
      "c start 3",
      "b prompt 4",
      "root merge 3",
    ]);
  });

  test("a folded lane keeps its newest row and hides the lanes that left it", () => {
    const graph = buildGraph(FAMILY, NONE, 2, new Set(["b", "root"]));
    expect(keys(graph)).toEqual([
      "root prompt 1",
      "root@250 prompt 2",
      "root prompt 2",
      "root prompt 3",
      "b prompt 4",
      "root merge 3",
    ]);
    expect(graph.lanes.map((l) => l.id)).not.toContain("c");
    expect(lane(graph, "b").folded).toBe(true);
    // The root does not fold.
    expect(lane(graph, "root").folded).toBe(false);
  });

  test("a rewound part keeps its rows' keys and its fold while its ID moves", () => {
    // Until a turn follows the rewind, its ID names the conversation's end.
    const moved = {
      ...FAMILY,
      branches: FAMILY.branches.map((b) =>
        b.id === "root@250" ? { ...b, id: "root@4000" } : b,
      ),
    };
    const key = "root~rewound@200";
    for (const family of [FAMILY, moved]) {
      const graph = buildGraph(family, NONE, 2, new Set([key]));
      const rewound = graph.lanes.find((l) => l.kind === "rewound");
      expect(rewound?.key).toBe(key);
      expect(rewound?.folded).toBe(true);
      expect(rewound?.rows.map((row) => row.key)).toEqual([`${key}#200.0`]);
    }
  });

  test("a side chat is a lane after its agent's newest row, and comes last", () => {
    const sides = new Map([
      [
        "b",
        {
          exchanges: [{ question: "why?\nreally", response: "because" }],
          at: null,
        },
      ],
    ]);
    const graph = buildGraph(FAMILY, sides, 3, new Set());
    const side = lane(graph, "b~side");
    expect(side.kind).toBe("side");
    expect(side.from?.key).toBe("b#1110.0");
    expect(keys(graph).slice(-2)).toEqual(["b~side side 1", "b~side reply 1"]);
    expect(graph.rows.at(-2)?.text).toBe("why?");
    expect(side.column).toBe(2);
  });

  test("a side chat asked at a block leaves after that block's turn", () => {
    const sides = new Map([
      [
        "b",
        { exchanges: [{ question: "why?", response: "because" }], at: 905 },
      ],
    ]);
    const graph = buildGraph(FAMILY, sides, 2, new Set());
    expect(lane(graph, "b~side").from?.key).toBe("b#900.0");
  });

  test("a branch that shares no turn leaves nowhere", () => {
    const [root] = FAMILY.branches as [BranchJson];
    const fresh: FamilyJson = {
      ...FAMILY,
      branches: [
        root,
        {
          id: "e",
          agent: agent("e"),
          conversation: "e",
          parent: "root",
          shared: 0,
          turns: [turn(1, 50, 500)],
          merges: [],
        },
      ],
    };
    const graph = buildGraph(fresh, NONE, 2, new Set());
    expect(lane(graph, "e").from).toBeNull();
    // Its first turn is older than the root's first, and comes first.
    expect(keys(graph)[0]).toBe("e prompt 1");
  });
});

test("a merge as a prompt is its turn's row, from which a branch can leave", () => {
  const [root, , b] = FAMILY.branches as [BranchJson, BranchJson, BranchJson];
  const merged: FamilyJson = {
    ...FAMILY,
    branches: [
      {
        ...root,
        turns: [...root.turns, { ...turn(4, 700, 4000), merge: "m1" }],
      },
      b,
      {
        id: "d",
        agent: agent("d"),
        conversation: "d",
        parent: "root",
        shared: 4,
        turns: [turn(5, 1300, 5000)],
        merges: [],
      },
    ],
  };
  const graph = buildGraph(merged, NONE, 2, new Set());
  expect(keys(graph).filter((key) => key.startsWith("root "))).toEqual([
    "root prompt 1",
    "root prompt 2",
    "root prompt 3",
    "root merge 4",
  ]);
  const row = graph.rows.find((r) => r.kind === "merge");
  expect(row?.merge?.source?.id).toBe("b");
  expect(row?.text).toStartWith("prompt 4 at 700");
  expect(lane(graph, "d").from?.key).toBe(row?.key);
  expect(keys(buildGraph(merged, NONE, 1, new Set()))).toContain(
    "root merge 4",
  );
});

describe("railsOf", () => {
  const graph = buildGraph(FAMILY, NONE, 2, new Set());
  const rails = (index: number) =>
    railsOf(graph, graph.rows[index] as NonNullable<Graph["rows"][number]>).map(
      (rail) =>
        `${rail.kind} ${rail.lane.id} ${"from" in rail ? `${rail.from}>` : ""}${rail.column}`,
    );

  test("draws the root, the lanes that leave, and the merge", () => {
    expect(rails(0)).toEqual([
      "down root 0",
      "leave root@250 0>1",
      "dot root 0",
    ]);
    expect(rails(1)).toEqual([
      "through root 0",
      "up root@250 1",
      "dot root@250 1",
    ]);
    expect(rails(2)).toEqual(["through root 0", "leave b 0>1", "dot root 0"]);
    expect(rails(3)).toEqual([
      "through root 0",
      "through b 1",
      "leave c 1>2",
      "dot b 1",
    ]);
    expect(rails(7)).toEqual(["up root 0", "merge b 1>0", "dot root 0"]);
  });
});

describe("rowOfEntry", () => {
  const graph = buildGraph(FAMILY, NONE, 2, new Set());
  test("finds the row of a block, also inside a turn and in a rewound part", () => {
    expect(rowOfEntry(graph, "b", { at: 1110, n: 0 })?.key).toBe("b#1100.0");
    expect(rowOfEntry(graph, "root", { at: 210, n: 0 })?.key).toBe(
      "root~rewound@200#200.0",
    );
    expect(rowOfEntry(graph, "root", { at: 800, n: 0 })?.key).toBe(
      "root#700.0",
    );
  });
  test("puts a shared block at the branch point, and no block at the tip", () => {
    expect(rowOfEntry(graph, "b", { at: 50, n: 0 })?.key).toBe("root#300.0");
    expect(rowOfEntry(graph, "b", null)?.key).toBe("b#1100.0");
    expect(rowOfEntry(graph, "c", null)?.key).toBe("c#start");
  });
});

test("tipOrder goes by the tips' rows", () => {
  const graph = buildGraph(FAMILY, NONE, 2, new Set());
  expect(tipOrder(graph).map((l) => l.id)).toEqual([
    "root@250",
    "c",
    "b",
    "root",
  ]);
});

test("rowAddress names the page of the row's conversation at its block", () => {
  const graph = buildGraph(
    FAMILY,
    new Map([
      ["b", { exchanges: [{ question: "q", response: "a" }], at: null }],
    ]),
    2,
    new Set(),
  );
  const at = (key: string) => {
    const row = graph.rows.find((r) => r.key === key);
    if (!row) throw new Error(`no row ${key}`);
    return rowAddress(row);
  };
  expect(at("b#900.0")).toBe(
    `/agents/storm/b#block=900.0.${(2500).toString(36)}`,
  );
  // A rewound part shows on the page of the agent that rewound.
  expect(at("root~rewound@200#200.0")).toBe(
    `/agents/storm/root#block=200.0.${(1500).toString(36)}`,
  );
  expect(at("b~side#side0")).toBe("/agents/storm/b");
  // With `end`, the newest row of an agent's branch names the page's end,
  // and every other row its block as before.
  const atEnd = (key: string) => {
    const row = graph.rows.find((r) => r.key === key);
    if (!row) throw new Error(`no row ${key}`);
    return rowAddress(row, true);
  };
  const tip = graph.lanes.find((lane) => lane.id === "b")?.tip;
  expect(tip && atEnd(tip.key)).toBe("/agents/storm/b#end");
  expect(atEnd("root~rewound@200#200.0")).toBe(
    `/agents/storm/root#block=200.0.${(1500).toString(36)}`,
  );
  expect(atEnd("b~side#side0")).toBe("/agents/storm/b");
});

test("a fired wait's prompt shows only where the graph needs it, at every level", () => {
  const wake = (t: TurnJson): TurnJson => ({
    ...t,
    text: "Your wait k7m2x9, which you set at 10:05 with ama wait, fired: its check passed (exit 0).",
  });
  const [root, , b, c] = FAMILY.branches as [
    BranchJson,
    BranchJson,
    BranchJson,
    BranchJson,
  ];
  // The root's turn 2 is a wake that b leaves from, and its turn 3 one in
  // the middle; b's turn 4, its newest, is a wake too.
  const family: FamilyJson = {
    ...FAMILY,
    branches: [
      {
        ...root,
        turns: [
          turn(1, 100, 1000),
          wake(turn(2, 300, 2000)),
          wake(turn(3, 500, 3000)),
          turn(4, 600, 3200),
        ],
        merges: [],
      },
      { ...b, turns: [turn(3, 900, 2500), wake(turn(4, 1100, 3500))] },
      c,
    ],
  };
  const graph = buildGraph(family, NONE, 2, new Set());
  expect(keys(graph)).toEqual([
    "root prompt 1",
    "root prompt 2",
    "b prompt 3",
    "c start 3",
    "root prompt 4",
    "b prompt 4",
  ]);
  // Level 3 keeps the replies of the hidden wake's turn.
  expect(keys(buildGraph(family, NONE, 3, new Set()))).toContain(
    "root reply 3",
  );
});
