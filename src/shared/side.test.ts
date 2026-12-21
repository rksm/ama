import { expect, test } from "bun:test";
import { sideError } from "./side.ts";

test("a side question needs a question and a history of questions and responses", () => {
  expect(sideError("Why?", [])).toBeNull();
  expect(sideError("Why?", [{ question: "a", response: "b" }])).toBeNull();
  expect(sideError("  ", [])).toBe("a side question needs a question");
  expect(sideError(3, [])).toBe("a side question needs a question");
  expect(sideError("Why?", null)).toBe(
    "the history must be a list of questions and responses",
  );
  expect(sideError("Why?", [{ question: "a" }])).toBe(
    "the history must be a list of questions and responses",
  );
  expect(sideError("x".repeat(100_001), [])).toMatch(/up to 100000/);
  expect(
    sideError("Why?", [{ question: "a", response: "b".repeat(1_000_000) }]),
  ).toMatch(/up to 1000000/);
});
