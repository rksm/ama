import { expect, test } from "bun:test";
import type { TeamMember } from "../view/team.ts";
import { workerId, workerList } from "./team.ts";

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
  const { html } = workerList(team, now);
  expect(workerList(team.reverse(), now).html).toBe(html);
  expect(
    [...html.matchAll(/data-worker="storm:([^"]+)"/g)].map((m) => m[1]),
  ).toEqual(["issue", "recent", "working", "closed", "quiet"]);
  expect(html).toContain("&lt;ask&gt;");
  expect(html).toContain("/closed/storm/issue#block=10.0.abc");
  expect(html).toContain("/agents/storm/recent?worker=1#block=12.0.abc");
  expect(html).toContain("Quiet or closed · 2");
});
