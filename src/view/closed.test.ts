import { expect, test } from "bun:test";
import {
  cursorText,
  cutOffText,
  dayGroups,
  parseClosedQuery,
  weekGroups,
  workspaceGroups,
} from "./closed.ts";

const machines = [
  { id: "local", label: "storm" },
  { id: "d8f90e", label: "agent-1" },
];
const parse = (query: string) =>
  parseClosedQuery(new URLSearchParams(query), machines);

test("the query reads the machine, the search, and the cursor", () => {
  expect(parse("")).toEqual({
    query: { machine: "all", search: "", runs: false, before: null },
    errors: [],
  });
  const cursor = { closedAt: 1_700_000_000_000, id: "4f9c-a1" };
  expect(
    parse(`machine=agent-1&search=Review&runs=1&before=${cursorText(cursor)}`),
  ).toEqual({
    query: { machine: "agent-1", search: "Review", runs: true, before: cursor },
    errors: [],
  });
  expect(parse("machine=d8f90e").errors).toEqual([]);
});

test("a bad query names each problem", () => {
  expect(parse("machine=tuxedo&sort=new&search=a&search=b").errors).toEqual([
    'unknown parameter "sort"; use machine, search, runs, before',
    'give "search" only once',
    'no machine "tuxedo"; the machines are storm, agent-1',
  ]);
  for (const before of [
    "",
    "12",
    "_id",
    "x_id",
    "-1_id",
    "1e3_id",
    "99999999999999999_id",
  ]) {
    expect([before, parse(`before=${before}`).errors]).toEqual([
      before,
      ["before must be a cursor that an earlier answer gave"],
    ]);
  }
});

test("entries group by the day they closed", () => {
  const now = new Date(2026, 10, 2, 9, 30).getTime(); // Mon 2 Nov
  const at = (day: number, hour: number) => ({
    closedAt: new Date(2026, 9, day, hour).toISOString(),
  });
  const entries = [
    { closedAt: new Date(2026, 10, 2, 0, 5).toISOString() },
    { closedAt: new Date(2026, 10, 1, 23, 55).toISOString() },
    { closedAt: new Date(2026, 10, 1, 0, 0).toISOString() },
    at(30, 18),
    at(30, 8),
    { closedAt: new Date(2025, 10, 3, 12).toISOString() },
  ];
  expect(
    dayGroups(entries, now).map((g) => [g.key, g.label, g.entries.length]),
  ).toEqual([
    ["day:2026-11-02", "Today", 1],
    ["day:2026-11-01", "Yesterday", 2],
    ["day:2026-10-30", "Fri 30 Oct", 2],
    ["day:2025-11-03", "Mon, 3 Nov 2025", 1],
  ]);
});

test("entries group by the Monday-Sunday week they closed", () => {
  const now = new Date(2026, 11, 5, 12, 0).getTime(); // Sat 5 Dec 2026 (week of Mon 30 Nov)
  const at = (year: number, month: number, day: number, hour = 12) => ({
    closedAt: new Date(year, month, day, hour).toISOString(),
  });
  const entries = [
    at(2026, 11, 5, 10), // Sat 5 Dec -> This week (Mon 30 Nov)
    at(2026, 10, 30, 8), // Mon 30 Nov -> This week
    at(2026, 10, 29, 23), // Sun 29 Nov -> Last week (Mon 23 Nov)
    at(2026, 10, 23, 0), // Mon 23 Nov -> Last week
    at(2026, 10, 22, 18), // Sun 22 Nov -> Week of 16 Nov
    at(2026, 10, 16, 9), // Mon 16 Nov -> Week of 16 Nov
    at(2025, 10, 5, 12), // Wed 5 Nov 2025 -> Week of 3 Nov 2025
  ];
  expect(
    weekGroups(entries, now).map((g) => [g.key, g.label, g.entries.length]),
  ).toEqual([
    ["week:2026-11-30", "This week", 2],
    ["week:2026-11-23", "Last week", 2],
    ["week:2026-11-16", "Week of 16 Nov", 2],
    ["week:2025-11-03", "Week of 3 Nov 2025", 1],
  ]);
});

test("entries group by workspace and machine, newest closed workspace first", () => {
  const entries = [
    {
      id: "a1",
      machine: "storm",
      workspaceId: "w1",
      workspaceLabel: "alpha",
      closedAt: "2026-11-02T12:00:00.000Z",
    },
    {
      id: "b1",
      machine: "agent-1",
      workspaceId: "w1",
      workspaceLabel: null,
      closedAt: "2026-11-02T11:00:00.000Z",
    },
    {
      id: "a2",
      machine: "storm",
      workspaceId: "w1",
      workspaceLabel: "alpha",
      closedAt: "2026-11-01T10:00:00.000Z",
    },
    {
      id: "b2",
      machine: "agent-1",
      workspaceId: "w1",
      workspaceLabel: "remote-alpha",
      closedAt: "2026-11-01T09:00:00.000Z",
    },
    {
      id: "c1",
      machine: "storm",
      workspaceId: "w2",
      workspaceLabel: null,
      closedAt: "2026-10-30T08:00:00.000Z",
    },
  ];
  expect(
    workspaceGroups(entries).map((g) => ({
      key: g.key,
      machine: g.machine,
      workspaceId: g.workspaceId,
      label: g.label,
      closedAt: g.closedAt,
      ids: g.entries.map((e) => e.id),
    })),
  ).toEqual([
    {
      key: "storm/w1",
      machine: "storm",
      workspaceId: "w1",
      label: "alpha",
      closedAt: "2026-11-02T12:00:00.000Z",
      ids: ["a1", "a2"],
    },
    {
      key: "agent-1/w1",
      machine: "agent-1",
      workspaceId: "w1",
      label: "remote-alpha",
      closedAt: "2026-11-02T11:00:00.000Z",
      ids: ["b1", "b2"],
    },
    {
      key: "storm/w2",
      machine: "storm",
      workspaceId: "w2",
      label: "w2",
      closedAt: "2026-10-30T08:00:00.000Z",
      ids: ["c1"],
    },
  ]);
});

test("a turn that a close cut off says what the call may have done, and what each harness tells its model", () => {
  const call = { tool: "Bash", title: "make deploy", harnessId: "toolu_1" };
  expect(cutOffText("codex", null, false)).toBe(
    "The agent's process ended during this turn. A reply that it was writing then is lost.",
  );
  const ran =
    "The agent's process ended during this turn. Bash ran then: make deploy\nIt may have run in part or in full, so check before you go on.";
  expect(cutOffText("claude", call, true)).toBe(
    `${ran} At a resume, Claude tells its model that the outcome of the call is unknown, and that it should check.`,
  );
  expect(cutOffText("claude", call, false)).toContain(
    "Claude's transcript does not hold the call",
  );
  expect(cutOffText("codex", call, false)).toContain(
    "Codex tells its model only that the call was aborted",
  );
  expect(cutOffText("pi", call, true)).toContain(
    "Pi tells its model only that the call had no result",
  );
  expect(cutOffText("fake", call, false)).toBe(ran);
});
