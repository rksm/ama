import { expect, test } from "bun:test";
import {
  agentsOf,
  buckets,
  DEFAULT_FILTER,
  fmt,
  MEASURES,
  parseStatsQuery,
  projectOf,
  readTurns,
  type StatsJson,
  select,
  series,
  solo,
  spanOf,
  statsQuery,
  type TurnRow,
  toggled,
  unitFor,
  week,
} from "./stats.ts";

// Local times, so the buckets hold in any time zone.
const at = (day: number, hour: number) =>
  new Date(2026, 10, day, hour, 30).getTime();

function json(): StatsJson {
  const row = (
    agent: number,
    harness: number,
    time: number,
    took: number,
    output: number,
    cost: number | null,
    sub: 0 | 1 | 2 = 0,
  ): TurnRow => [
    agent,
    harness,
    harness,
    0,
    time,
    took,
    2,
    10,
    100,
    900,
    0,
    output,
    cost,
    { Bash: 2 },
    1,
    harness === 1 ? [429] : [],
    0,
    sub,
  ];
  return {
    agents: [
      {
        id: "storm:a",
        machine: "storm",
        name: "a",
        project: "ama",
        kind: "meta",
        page: "/agents/storm/a",
      },
      {
        id: "storm:b",
        machine: "storm",
        name: "b",
        project: "infra",
        kind: "agent",
        page: "/closed/1",
      },
    ],
    harnesses: ["claude", "codex"],
    models: ["opus", "astra"],
    efforts: ["high"],
    // Not in the order of time: the page sorts them.
    turns: [
      row(0, 0, at(24, 11), 100, 50, 1),
      row(0, 0, at(23, 10), 60, 30, 2),
      row(1, 1, at(24, 15), 20, 20, null),
    ],
    unpriced: ["astra"],
    prices: { source: null, fetchedAt: null, of: {}, counted: [] },
    scan: { done: 2, total: 2, running: false, errors: [] },
  };
}

test("the page's turns come oldest first, with how long the agent waited", () => {
  const turns = readTurns(json());
  expect(turns.map((t) => t.at)).toEqual([at(23, 10), at(24, 11), at(24, 15)]);
  expect(turns[0]).toMatchObject({
    harness: "claude",
    model: "opus",
    calls: 2,
    waited: null,
    hour: 10,
  });
  // Agent a answered for 60 s, and the next prompt came 25 hours after the first.
  expect(turns[1]?.waited).toBe(25 * 3600 - 60);
  expect(turns[2]?.waited).toBeNull();
});

test("the measures count, take medians, and leave out what has no price", () => {
  const turns = readTurns(json());
  expect(MEASURES.prompts.of(turns)).toBe(3);
  expect(MEASURES.agents.of(turns)).toBe(2);
  expect(MEASURES.took.of(turns)).toBe(60);
  expect(MEASURES.tokens.of(turns)).toBe(3100);
  expect(MEASURES.cache.of(turns)).toBe(0.9);
  expect(MEASURES.cost.of(turns)).toBe(3);
  expect(MEASURES.failed.of(turns)).toBe(0.5);
  expect(MEASURES.errors.of(turns)).toBe(1);
  expect(MEASURES.took.of([])).toBeNull();
});

test("the filter keeps a span and the values of each dimension, and reads back from its query", () => {
  const turns = readTurns(json());
  const now = at(24, 18);
  const day = { ...DEFAULT_FILTER, days: 1 };
  expect(select(turns, day, spanOf(day, now, 0))).toHaveLength(2);
  const codex = toggled(DEFAULT_FILTER, "harness", "codex");
  expect(
    select(turns, codex, spanOf(codex, now, 0)).map((t) => t.agent.name),
  ).toEqual(["b"]);
  // The filter of the dimension that a chart shows does not narrow that chart.
  expect(select(turns, codex, spanOf(codex, now, 0), "harness")).toHaveLength(
    3,
  );
  expect(toggled(codex, "harness", "codex").only.harness).toEqual([]);
  const filter = {
    days: 7,
    span: null,
    only: { harness: ["codex", "pi"], project: ["ama"] },
    subs: false,
  };
  expect(statsQuery(filter)).toBe(
    "days=7&harness=codex%2Cpi&project=ama&subs=0",
  );
  expect(parseStatsQuery(new URLSearchParams(statsQuery(filter)))).toEqual(
    filter,
  );
  expect(statsQuery(DEFAULT_FILTER)).toBe("");
  expect(parseStatsQuery(new URLSearchParams("days=12&from=5&to=9"))).toEqual({
    days: 30,
    span: [5, 9],
    only: {},
    subs: true,
  });
  expect(spanOf({ ...DEFAULT_FILTER, days: 0 }, now, 123)).toEqual([123, now]);
});

test("a pick of one value keeps only it, and a second pick of it shows all again", () => {
  const two = { ...DEFAULT_FILTER, only: { harness: ["codex", "pi"] } };
  const one = solo(two, "harness", "pi");
  expect(one.only.harness).toEqual(["pi"]);
  expect(solo(one, "harness", "pi").only.harness).toEqual([]);
  expect(solo(one, "harness", "codex").only.harness).toEqual(["codex"]);
  expect(solo(DEFAULT_FILTER, "model", "opus").only).toEqual({
    model: ["opus"],
  });
});

test("a sub-agent's turns count for the tokens and the tools, not as Robert's prompts, and only while the filter counts them", () => {
  const data = json();
  // A sub-agent of its own, and a harness's subagent of agent a.
  data.agents.push({
    id: "storm:w",
    machine: "storm",
    name: "w",
    project: "ama",
    kind: "worker",
    page: "",
  });
  const row = data.turns[0];
  if (!row) throw new Error("no row");
  const subTurn = (agent: number, minute: number, sub: 1 | 2): TurnRow => {
    const copy = [...row] as TurnRow;
    copy[0] = agent;
    copy[4] = at(24, 12) + minute * 60_000;
    copy[5] = 5000;
    copy[17] = sub;
    return copy;
  };
  data.turns.push(subTurn(2, 0, 1), subTurn(0, 1, 2));
  const turns = readTurns(data);
  expect(turns.map((t) => t.sub)).toEqual([0, 0, 1, 2, 0]);
  expect(MEASURES.prompts.of(turns)).toBe(3);
  expect(MEASURES.agents.of(turns)).toBe(2);
  // The medians and the wait are those of Robert's turns.
  expect(MEASURES.took.of(turns)).toBe(60);
  expect(turns.map((t) => t.waited)).toEqual([
    null,
    25 * 3600 - 60,
    null,
    null,
    null,
  ]);
  expect(MEASURES.tokens.of(turns)).toBe(3100 + 2 * 1050);
  expect(MEASURES.subTokens.of(turns)).toBe(2 * 1050);
  expect(MEASURES.calls.of(turns)).toBe(10);
  expect(
    week(turns)
      .flat()
      .reduce((a, b) => a + b, 0),
  ).toBe(3);
  // The sub-agent has a row of its own, and the subagent's turn none.
  expect(agentsOf(turns).map((a) => [a.agent.name, a.turns.length])).toEqual([
    ["w", 1],
    ["a", 2],
    ["b", 1],
  ]);
  const off = { ...DEFAULT_FILTER, subs: false };
  const span = spanOf(off, at(24, 18), 0);
  expect(select(turns, off, span)).toHaveLength(3);
  expect(select(turns, DEFAULT_FILTER, span)).toHaveLength(5);
});

test("a series holds a value per bucket of the span, split by a dimension", () => {
  const turns = readTurns(json());
  const span: [number, number] = [at(23, 0), at(24, 23)];
  expect(unitFor(span)).toBe("hour");
  const days = buckets(span, "day");
  expect(days.map((b) => b.tick)).toEqual(["23", "24"]);
  expect(series(turns, span, "day", "prompts").groups).toEqual([
    { key: "prompts", values: [1, 2] },
  ]);
  expect(series(turns, span, "day", "prompts", "harness").groups).toEqual([
    { key: "claude", values: [1, 1] },
    { key: "codex", values: [0, 1] },
  ]);
  // A measure that does not add up has no value in an empty bucket.
  expect(
    series(turns, span, "day", "took", "harness").groups[1]?.values,
  ).toEqual([null, 20]);
  expect(
    series(turns, span, "day", "prompts", "harness", 1).groups.map(
      (g) => g.key,
    ),
  ).toEqual(["claude", "other"]);
});

test("the week counts prompts by weekday and hour, and the agents sort by the time they worked", () => {
  const turns = readTurns(json());
  const cells = week(turns);
  // 23 Nov 2026 is a Monday.
  expect(cells[0]?.[10]).toBe(1);
  expect(cells[1]?.[11]).toBe(1);
  expect(cells[1]?.[15]).toBe(1);
  expect(agentsOf(turns).map((a) => [a.agent.name, a.worked])).toEqual([
    ["a", 160],
    ["b", 20],
  ]);
});

test("a worktree counts to its repo's project", () => {
  const folders = new Set([
    "/p/ai/ama",
    "/p/hyper",
    "/p/hyper/example.org",
    "/p/shuttle/example.org-3",
  ]);
  expect(projectOf("/p/ai/ama.meta-ama-merry-iguana-qvspv", folders)).toBe(
    "ama",
  );
  expect(projectOf("/p/ai/ama.inline-replies/", folders)).toBe("ama");
  expect(projectOf("/p/hyper/example.org.pr-6749", folders)).toBe(
    "example.org",
  );
  // No folder "hyper" lies next to it.
  expect(projectOf("/p/shuttle/example.org-3", folders)).toBe("example.org-3");
  expect(projectOf("/home/sample/.claude", folders)).toBe(".claude");
});

test("the formats", () => {
  expect([
    fmt.num(1234),
    fmt.num(12_345),
    fmt.num(1_234_567),
    fmt.num(null),
  ]).toEqual(["1,234", "12.3k", "1.23M", "–"]);
  expect([
    fmt.span(45),
    fmt.span(185),
    fmt.span(7800),
    fmt.span(129_600),
  ]).toEqual(["45 s", "3 min 05 s", "2 h 10 min", "1.5 d"]);
  expect([fmt.short(59.6), fmt.short(3599)]).toEqual(["1m 00s", "59m 59s"]);
  expect([fmt.usd(3.456), fmt.usd(1234.5), fmt.usd(54_321)]).toEqual([
    "$3.46",
    "$1,235",
    "$54.3k",
  ]);
  expect([fmt.pct(0.021), fmt.pct(0.94)]).toEqual(["2.1%", "94%"]);
});
