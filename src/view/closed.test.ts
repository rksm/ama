import { expect, test } from "bun:test";
import {
  cursorText,
  cutOffText,
  dayGroups,
  parseClosedQuery,
} from "./closed.ts";

const machines = [
  { id: "local", label: "storm" },
  { id: "d8f90e", label: "agent-1" },
];
const parse = (query: string) =>
  parseClosedQuery(new URLSearchParams(query), machines);

test("the query reads the machine, the search, and the cursor", () => {
  expect(parse("")).toEqual({
    query: { machine: "all", search: "", before: null },
    errors: [],
  });
  const cursor = { closedAt: 1_700_000_000_000, id: "4f9c-a1" };
  expect(
    parse(`machine=agent-1&search=Review&before=${cursorText(cursor)}`),
  ).toEqual({
    query: { machine: "agent-1", search: "Review", before: cursor },
    errors: [],
  });
  expect(parse("machine=d8f90e").errors).toEqual([]);
});

test("a bad query names each problem", () => {
  expect(parse("machine=tuxedo&sort=new&search=a&search=b").errors).toEqual([
    'unknown parameter "sort"; use machine, search, before',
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
    dayGroups(entries, now).map((g) => [g.label, g.entries.length]),
  ).toEqual([
    ["Today", 1],
    ["Yesterday", 2],
    ["Fri 30 Oct", 2],
    ["Mon 3 Nov", 1],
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
