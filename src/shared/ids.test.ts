import { expect, test } from "bun:test";
import { isName } from "../runner/paths.ts";
import { agentId, randomId } from "./ids.ts";

const SUFFIX = "[2-9a-hjkmnp-z]{5}";

test("an agent's ID is its name's words with random characters after them", () => {
  expect(agentId("UI redesign")).toMatch(new RegExp(`^ui-redesign-${SUFFIX}$`));
  expect(agentId("Über: the café's plan!")).toMatch(
    new RegExp(`^uber-the-cafe-s-plan-${SUFFIX}$`),
  );
  expect(agentId("UI redesign")).not.toBe(agentId("UI redesign"));
});

test("a long name keeps the words that fit, and a long word its start", () => {
  const id = agentId("a very long name that goes on and on beyond the limit");
  expect(id).toMatch(new RegExp(`^a-very-long-name-that-goes-${SUFFIX}$`));
  expect(agentId("x".repeat(40))).toMatch(new RegExp(`^x{26}-${SUFFIX}$`));
});

test("an agent without a name gets two words, and a meta agent ama- in front", () => {
  expect(agentId("")).toMatch(new RegExp(`^[a-z]+-[a-z]+-${SUFFIX}$`));
  expect(agentId("!?")).toMatch(new RegExp(`^[a-z]+-[a-z]+-${SUFFIX}$`));
  expect(agentId("", { meta: true })).toMatch(
    new RegExp(`^ama-[a-z]+-[a-z]+-${SUFFIX}$`),
  );
  expect(agentId("Fix the gate", { meta: true })).toMatch(
    new RegExp(`^ama-fix-the-gate-${SUFFIX}$`),
  );
});

test("the same seed makes the same ID", () => {
  const seed = "4f2a9c1e-77b0-4d3a-9e21-0c5b8a6f3d12";
  expect(agentId("", { seed })).toBe(agentId("", { seed }));
  expect(agentId("Review", { seed })).toBe(agentId("Review", { seed }));
  expect(agentId("", { seed })).not.toBe(
    agentId("", { seed: "0c5b8a6f3d12-4d3a-9e21-77b0-4f2a9c1e" }),
  );
});

test("every ID is a valid name: a folder's, a socket's, and a unit's", () => {
  const ids = [
    randomId(),
    agentId(""),
    agentId("x".repeat(40), { meta: true }),
    agentId("a very long name that goes on and on beyond the limit", {
      meta: true,
    }),
  ];
  for (const id of ids) expect(isName(id)).toBe(true);
  expect(randomId()).toHaveLength(12);
});
