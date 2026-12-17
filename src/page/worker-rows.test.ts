import { expect, test } from "bun:test";
import type { TeamMember } from "../view/team.ts";
import { workerId, workerRows } from "./worker-rows.ts";

test("the add prompt accepts machine IDs and agent links, including block links", () => {
  expect(workerId(" storm:one ")).toBe("storm:one");
  expect(workerId("ama:storm:one#10.0.abc")).toBe("storm:one");
  expect(workerId("[Reader](ama:storm:one)")).toBe("storm:one");
  expect(workerId("ama:note:one")).toBeUndefined();
  expect(workerId("one")).toBeUndefined();
});

test("attention takes priority over quiet and closed, with one row and a link to the evidence", () => {
  const now = 100_000_000;
  const member: TeamMember = {
    id: "storm:quiet",
    name: "Reader",
    topic: "Tests",
    state: "Idle",
    active: false,
    at: now - 86_400_000,
  };
  const team = [
    member,
    { ...member, id: "storm:working", active: true },
    {
      ...member,
      id: "storm:recent",
      at: member.at + 1,
      result: { at: now, block: "12.0.abc", text: "Passed" },
    },
    {
      ...member,
      id: "storm:issue",
      closed: true,
      request: "<ask>",
      followUp: { at: now, block: "10.0.abc", text: "Overdue" },
    },
    { ...member, id: "storm:closed", closed: true, at: now },
  ];
  const view = { folded: ["quiet"], expanded: [], filter: "" };
  const rows = (filter: string, folded = view.folded) =>
    workerRows(team, { ...view, filter, folded }, "storm:lead", now);
  const ids = (filter: string) =>
    [...rows(filter).html.matchAll(/data-key="storm:([^"]+)"/g)].map(
      (m) => m[1],
    );
  expect(ids("")).toEqual(["issue", "recent", "working"]);
  expect(rows("").html).toContain("&lt;ask&gt;");
  expect(rows("").html).toContain('data-report="10.0.abc"');
  expect(ids("pASSeD")).toEqual(["recent"]);
  expect(ids("quiet")).toEqual(["quiet"]);
  expect(ids("reader")).toEqual([
    "issue",
    "recent",
    "working",
    "closed",
    "quiet",
  ]);
});
