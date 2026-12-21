import { expect, test } from "bun:test";
import {
  agentAgeByDimension,
  agentAgeInSpan,
  agentAgeOver,
  agentAgeSeries,
  agentAgeStats,
  agentsOf,
  aliveByDimension,
  aliveIntervals,
  aliveNow,
  buckets,
  commandBreakdown,
  concurrencyOver,
  DEFAULT_FILTER,
  fmt,
  intervalStats,
  lostOf,
  MEASURES,
  mergeIntervals,
  missesOf,
  openAgentAgeStats,
  parseStatsQuery,
  projectOf,
  readTurns,
  type StatsJson,
  select,
  selectAgents,
  series,
  solo,
  spanOf,
  statsQuery,
  type TurnRow,
  toggled,
  toolBreakdown,
  topCommandsByDimension,
  topToolsByDimension,
  toRow,
  unitFor,
  week,
  workingByDimension,
  workingIntervals,
  workingSeries,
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
    [],
  ];
  return {
    summaries: [],
    agents: [
      {
        id: "storm:a",
        machine: "storm",
        name: "a",
        project: "ama",
        kind: "meta",
        parent: null,
        page: "/agents/storm/a",
        harness: "claude",
        model: "opus",
        effort: "high",
        createdAt: at(23, 9),
        closedAt: null,
        status: "working",
      },
      {
        id: "storm:b",
        machine: "storm",
        name: "b",
        project: "infra",
        kind: "agent",
        parent: null,
        page: "/closed/1",
        harness: "codex",
        model: "astra",
        effort: "high",
        createdAt: at(24, 14),
        closedAt: at(24, 16),
        status: null,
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
  expect(MEASURES.piCost.of(turns)).toBe(0);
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
    parent: "storm:a",
    page: "",
    harness: "claude",
    model: "opus",
    effort: "high",
    createdAt: at(24, 12),
    closedAt: at(24, 13),
    status: null,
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
  expect([fmt.short(59.6), fmt.short(3599), fmt.short(129_600)]).toEqual([
    "1m 00s",
    "59m 59s",
    "1.5d",
  ]);
  expect([
    fmt.usd(null),
    fmt.usd(0),
    fmt.usd(0.0002),
    fmt.usd(0.0042),
    fmt.usd(0.099),
    fmt.usd(0.1),
    fmt.usd(3.456),
    fmt.usd(1234.5),
    fmt.usd(54_321),
  ]).toEqual([
    "–",
    "$0.00",
    "<$0.001",
    "$0.004",
    "$0.099",
    "$0.10",
    "$3.46",
    "$1,235",
    "$54.3k",
  ]);
  expect([fmt.pct(0.021), fmt.pct(0.94)]).toEqual(["2.1%", "94%"]);
  expect([
    fmt.avg(null),
    fmt.avg(0),
    fmt.avg(0.02),
    fmt.avg(0.42),
    fmt.avg(6.44),
    fmt.avg(3.01),
    fmt.avg(83.4),
  ]).toEqual(["–", "0", "<0.1", "0.4", "6.4", "3", "83"]);
});

test("alive now, concurrency averages, peaks, and dimension splits", () => {
  const data = json();
  data.agents.push({
    id: "storm:w",
    machine: "storm",
    name: "w",
    project: "ama",
    kind: "worker",
    parent: "storm:a",
    page: "/agents/storm/w",
    harness: "claude",
    model: "opus",
    effort: "high",
    createdAt: at(24, 10),
    closedAt: null,
    status: "idle",
  });
  const now = at(24, 18);
  expect(aliveNow(selectAgents(data.agents, DEFAULT_FILTER))).toEqual({
    alive: 2,
    working: 1,
    blocked: 0,
    idle: 1,
  });
  expect(
    aliveNow(selectAgents(data.agents, { ...DEFAULT_FILTER, subs: false })),
  ).toEqual({
    alive: 1,
    working: 1,
    blocked: 0,
    idle: 0,
  });

  // Half-open intervals touching at 200 do not peak at 2.
  expect(
    intervalStats(
      [
        [100, 200],
        [200, 300],
      ],
      100,
      300,
    ),
  ).toEqual({ avg: 1, peak: 1, count: 2 });
  expect(
    mergeIntervals([
      [10, 30],
      [20, 40],
      [50, 60],
    ]),
  ).toEqual([
    [10, 40],
    [50, 60],
  ]);

  // Partial current day clamps to `now` so alive count does not dip.
  const span: [number, number] = [at(24, 10), now];
  const aliveIvs = aliveIntervals(
    selectAgents(data.agents, { ...DEFAULT_FILTER, subs: false }),
    now,
  );
  // Agent a is alive all 8h; agent b is alive 2h (14:30 to 16:30) -> avg = 1.25, peak = 2.
  const stats = intervalStats(aliveIvs, span[0], span[1]);
  expect(stats.avg).toBeCloseTo(1.25);
  expect(stats.peak).toBe(2);
  expect(stats.count).toBe(2);

  const over = concurrencyOver(aliveIvs, span, "day", now);
  expect(over.avg[0]).toBeCloseTo(1.25);
  expect(over.peak[0]).toBe(2);

  const byHarness = aliveByDimension(
    data.agents,
    { ...DEFAULT_FILTER, subs: false },
    span,
    now,
    "harness",
  );
  expect(byHarness[0]?.key).toBe("claude");
  expect(byHarness[0]?.value).toBeCloseTo(1);
  expect(byHarness[1]?.key).toBe("codex");
  expect(byHarness[1]?.value).toBeCloseTo(0.25);

  // Actively working merges turns per agent and excludes sub===2.
  const turns = readTurns(data);
  const workSpan: [number, number] = [at(24, 11), at(24, 16)];
  const workIvs = workingIntervals(turns, DEFAULT_FILTER, workSpan, now);
  // Agent a worked 100s at 11:30, agent b worked 20s at 15:30 -> 120s over 5h (18000s).
  const workStats = intervalStats(workIvs, workSpan[0], workSpan[1]);
  expect(workStats.avg).toBeCloseTo(120 / 18_000);
  expect(workStats.peak).toBe(1);

  const workByHarness = workingByDimension(
    turns,
    DEFAULT_FILTER,
    workSpan,
    now,
    "harness",
  );
  expect(workByHarness.map((g) => g.key)).toEqual(["claude", "codex"]);
  const ws = workingSeries(
    turns,
    DEFAULT_FILTER,
    workSpan,
    "hour",
    now,
    "harness",
  );
  expect(ws.groups.map((g) => g.key)).toEqual(["claude", "codex"]);
  expect(Math.max(...ws.peaks)).toBe(1);
});

test("agent age stats compute median, p90, oldest, buckets, and dimension splits", () => {
  const now = at(24, 18);
  const openOld = {
    id: "storm:old",
    machine: "storm",
    name: "old",
    project: "ama",
    kind: "agent" as const,
    parent: null,
    page: "/agents/storm/old",
    harness: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    createdAt: at(22, 18), // 48h old at now
    closedAt: null,
    status: "idle" as const,
  };
  const openYoung = {
    ...openOld,
    id: "storm:young",
    name: "young",
    harness: "codex",
    createdAt: at(24, 16), // 2h old at now
  };
  const closedMid = {
    ...openOld,
    id: "storm:mid",
    name: "mid",
    harness: "codex",
    createdAt: at(24, 10),
    closedAt: at(24, 16), // 6h lifespan
    status: null,
  };
  const unknown = {
    ...openOld,
    id: "storm:unknown",
    name: "unknown",
    createdAt: null,
  };
  const all = [openOld, openYoung, closedMid, unknown];

  // Single-agent age in span clamps open agents to the span's end.
  expect(agentAgeInSpan(openOld, at(23, 0), at(23, 18), now)).toBe(24 * 3600);
  expect(agentAgeInSpan(closedMid, at(24, 0), now, now)).toBe(6 * 3600);
  expect(agentAgeInSpan(unknown, at(24, 0), now, now)).toBeNull();

  // Open agent age stats ignore closed and unknown agents.
  const open = openAgentAgeStats(all, now);
  expect(open.count).toBe(2);
  expect(open.oldest?.agent.id).toBe("storm:old");
  expect(open.oldest?.age).toBe(48 * 3600);
  expect(open.median).toBe(48 * 3600);

  // Span stats include open + closed overlapping the span.
  const span: [number, number] = [at(24, 0), now];
  const summary = agentAgeStats(all, span[0], span[1], now);
  expect(summary.count).toBe(3);
  expect(summary.median).toBe(6 * 3600);
  expect(summary.p90).toBe(48 * 3600);
  expect(summary.oldest?.agent.id).toBe("storm:old");

  // Dimension breakdown ranks harnesses by median age.
  const byHarness = agentAgeByDimension(
    all,
    DEFAULT_FILTER,
    span,
    now,
    "harness",
  );
  expect(byHarness.map((g) => g.key)).toEqual(["claude", "codex"]);
  expect(byHarness[0]?.value).toBe(48 * 3600);
  expect(byHarness[1]?.value).toBe(6 * 3600);

  // Bucketed age and series split by harness.
  const over = agentAgeOver(all, [at(23, 0), now], "day", now);
  expect(over.median).toHaveLength(2);
  expect(over.median[0]).toBe(29.5 * 3600); // at end of day 23 (24:00), only openOld (started day 22 18:30) -> 29.5h
  expect(over.median[1]).toBe(6 * 3600);

  const ageSer = agentAgeSeries(
    all,
    DEFAULT_FILTER,
    [at(23, 0), now],
    "day",
    now,
    "harness",
  );
  expect(ageSer.groups.map((g) => g.key)).toEqual(["claude", "codex"]);
  expect(ageSer.groups[0]?.values).toEqual([29.5 * 3600, 48 * 3600]);
  expect(ageSer.groups[1]?.values).toEqual([null, 6 * 3600]);
});

test("piCost sums only Pi turns with micro-dollar precision and scopes series to Pi", () => {
  const data = json();
  const base = data.agents[0];
  if (!base) throw new Error("missing base agent");
  data.harnesses.push("pi");
  data.models.push("z-ai/glm-5.3-flash");
  data.agents.push({
    ...base,
    id: "storm:pi",
    name: "pi",
    harness: "pi",
    model: "z-ai/glm-5.3-flash",
  });
  const piTurn = (time: number, cost: number) =>
    toRow(
      {
        at: time,
        took: 2,
        first: 1,
        chars: 10,
        model: "z-ai/glm-5.3-flash",
        effort: null,
        input: 500,
        cacheRead: 0,
        cacheWrite: 0,
        output: 50,
        cost,
        tools: {},
        commands: {},
        failed: 0,
        errors: [],
        interrupted: false,
        misses: [],
      },
      cost,
      () => null,
      2,
      2,
      2,
      0,
      0,
    );
  data.turns.push(piTurn(at(24, 15), 0.000234), piTurn(at(24, 16), 0.000416));
  const turns = readTurns(data);
  expect(MEASURES.piCost.of(turns)).toBeCloseTo(0.00065, 6);
  expect(MEASURES.piCost.format(MEASURES.piCost.of(turns))).toBe("$0.001");
  // Series split by harness keeps only Pi, without zero groups for Claude/Codex.
  const s = series(turns, [at(23, 0), at(25, 0)], "day", "piCost", "harness");
  expect(s.groups.map((g) => g.key)).toEqual(["pi"]);
  expect(s.groups[0]?.values[1]).toBeCloseTo(0.00065, 6);
});

test("a turn's cache misses come priced from the row, and count to the hit rate possible", () => {
  const data = json();
  const turn = {
    at: at(24, 12),
    took: 2,
    first: 1,
    chars: 10,
    model: "opus",
    effort: null,
    input: 100,
    cacheRead: 600,
    cacheWrite: 300,
    output: 50,
    cost: null,
    tools: {},
    commands: {},
    failed: 0,
    errors: [],
    interrupted: false,
    misses: [
      { cause: "pause" as const, lost: 200, wrote: true },
      { cause: "unexplained" as const, lost: 100, wrote: false },
      // The turn changed its model between calls: this call's model prices it.
      { cause: "pause" as const, lost: 100, wrote: true, model: "haiku" },
    ],
  };
  const prices: Record<
    string,
    { input: number; cacheRead: number; cacheWrite: number }
  > = {
    opus: { input: 10_000, cacheRead: 1_000, cacheWrite: 12_500 },
    haiku: { input: 1_000, cacheRead: 100, cacheWrite: 1_250 },
  };
  data.turns = [toRow(turn, null, (m) => prices[m] ?? null, 0, 0, 0, 0, 0)];
  // Without a price, a miss counts, but adds no dollars.
  data.turns.push(
    toRow({ ...turn, at: at(24, 13) }, null, () => null, 0, 0, 0, 0, 0),
  );
  const turns = readTurns(data);
  expect(turns[0]?.misses).toEqual([
    { cause: "pause", lost: 200, cost: 2.3 },
    { cause: "unexplained", lost: 100, cost: 0.9 },
    { cause: "pause", lost: 100, cost: 0.115 },
  ]);
  expect(MEASURES.lost.of(turns)).toBeCloseTo(3.315);
  expect(lostOf(turns, "pause")).toBeCloseTo(2.415);
  expect(missesOf(turns)).toBe(6);
  expect(missesOf(turns, "branch")).toBe(0);
  // Read 1,200 of 2,000 sent, and 2,000 were possible.
  expect(MEASURES.cache.of(turns)).toBeCloseTo(0.6);
  expect(MEASURES.possible.of(turns)).toBeCloseTo(1);
});

test("toolBreakdown ranks top 30 tools and breaks them down by dimension with OTHER", () => {
  const data = json();
  // Create 35 distinct tools across 7 models to exercise both top-30 and top-5+other caps.
  const models = ["m1", "m2", "m3", "m4", "m5", "m6", "m7"];
  data.models = models;
  data.turns = [];
  for (let m = 0; m < models.length; m++) {
    const tools: Record<string, number> = {};
    for (let i = 1; i <= 35; i++) {
      // Tool t01 has highest counts; model m1 has the most calls overall.
      tools[`t${String(i).padStart(2, "0")}`] = (36 - i) * (7 - m);
    }
    const row: TurnRow = [
      m % 2,
      m % 2,
      m,
      0,
      at(24, 10 + m),
      10,
      1,
      10,
      100,
      0,
      0,
      50,
      null,
      tools,
      0,
      [],
      0,
      0,
      [],
    ];
    data.turns.push(row);
  }
  const turns = readTurns(data);

  const plain = toolBreakdown(turns);
  expect(plain.totalTools).toBe(35);
  expect(plain.tools).toHaveLength(30);
  expect(plain.groups).toEqual([]);
  expect(plain.tools[0]?.tool).toBe("t01");
  expect(plain.tools[0]?.total).toBe(35 * (7 + 6 + 5 + 4 + 3 + 2 + 1));
  expect(plain.tools[29]?.tool).toBe("t30");

  const byModel = toolBreakdown(turns, "model");
  expect(byModel.groups).toEqual(["m1", "m2", "m3", "m4", "m5", "other"]);
  expect(byModel.tools[0]?.by).toEqual([
    { key: "m1", count: 35 * 7 },
    { key: "m2", count: 35 * 6 },
    { key: "m3", count: 35 * 5 },
    { key: "m4", count: 35 * 4 },
    { key: "m5", count: 35 * 3 },
    { key: "other", count: 35 * (2 + 1) },
  ]);

  // topToolsByDimension ignores its own dimension filter so the filter can widen again.
  const span: [number, number] = [at(24, 0), at(25, 0)];
  const filtered = toggled(DEFAULT_FILTER, "harness", "codex");
  const byHarness = topToolsByDimension(turns, filtered, span, "harness", 3);
  expect(byHarness.map((g) => g.key)).toEqual(["claude", "codex"]);
  expect(byHarness[0]?.top).toHaveLength(3);
  expect(byHarness[0]?.top[0]?.tool).toBe("t01");
});

test("commandBreakdown groups by subcommand or program and breaks down by dimension", () => {
  const data = json();
  data.turns = [
    [
      0,
      0,
      0,
      0,
      at(24, 10),
      10,
      1,
      10,
      100,
      0,
      0,
      50,
      null,
      { Bash: 4 },
      0,
      [],
      0,
      0,
      [],
      { "git status": 3, "git diff": 2, rg: 4 },
    ],
    [
      1,
      1,
      1,
      0,
      at(24, 11),
      10,
      1,
      10,
      100,
      0,
      0,
      50,
      null,
      { shell: 3 },
      0,
      [],
      0,
      0,
      [],
      { "git status": 1, "git log": 2, rg: 2 },
    ],
  ];
  const turns = readTurns(data);

  const bySub = commandBreakdown(turns, "harness", "subcommand");
  expect(bySub.totalCalls).toBe(14);
  expect(bySub.groups).toEqual(["claude", "codex"]);
  expect(bySub.tools.map((t) => [t.tool, t.total])).toEqual([
    ["rg", 6],
    ["git status", 4],
    ["git diff", 2],
    ["git log", 2],
  ]);
  expect(bySub.tools[1]?.by).toEqual([
    { key: "claude", count: 3 },
    { key: "codex", count: 1 },
  ]);

  const byProg = commandBreakdown(turns, "harness", "program");
  expect(byProg.tools.map((t) => [t.tool, t.total])).toEqual([
    ["git", 8],
    ["rg", 6],
  ]);
  expect(byProg.tools[0]?.by).toEqual([
    { key: "claude", count: 5 },
    { key: "codex", count: 3 },
  ]);

  const span: [number, number] = [at(24, 0), at(25, 0)];
  const topByHarness = topCommandsByDimension(
    turns,
    DEFAULT_FILTER,
    span,
    "harness",
    "program",
    2,
  );
  expect(topByHarness).toEqual([
    {
      key: "claude",
      calls: 9,
      top: [
        { tool: "git", count: 5 },
        { tool: "rg", count: 4 },
      ],
    },
    {
      key: "codex",
      calls: 5,
      top: [
        { tool: "git", count: 3 },
        { tool: "rg", count: 2 },
      ],
    },
  ]);
});
