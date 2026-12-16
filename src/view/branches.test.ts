import { expect, test } from "bun:test";
import { branchesApiPath, parseBranchesQuery } from "./branches.ts";

const storm = { id: "local", label: "storm" };
const agent1 = { id: "a1", label: "agent-1" };
const machines = [storm, agent1];
const parse = (query: string) =>
  parseBranchesQuery(new URLSearchParams(query), machines);

test("the query names an agent by its machine's ID or label", () => {
  expect(parse("agent=storm:quiet-otter")).toEqual({
    machine: storm,
    agentId: "quiet-otter",
  });
  expect(parse("agent=a1:x")).toEqual({ machine: agent1, agentId: "x" });
  expect(branchesApiPath("storm:a b")).toBe(
    "/api/branches?agent=storm%3Aa%20b",
  );
});

test("a bad query names each error", () => {
  expect(parse("")).toEqual({
    errors: ['agent must be "<machine>:<agent ID>"'],
  });
  expect(parse("agent=x")).toEqual({
    errors: ['agent must be "<machine>:<agent ID>"'],
  });
  expect(parse("agent=nowhere:x")).toEqual({
    errors: ['no machine "nowhere"; the machines are storm, agent-1'],
  });
  expect(parse("agent=storm:x&agent=storm:y&level=2")).toEqual({
    errors: [
      'give "agent" only once',
      'unknown parameter "level"; use agent, fresh',
    ],
  });
});
