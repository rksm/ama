import { expect, test } from "bun:test";
import { firstWords } from "./pins.ts";

test("a pin without a name takes its block's first heading or first sentence", () => {
  expect(
    firstWords(
      "The most urgent item is November's payroll: MGP's mail is unread. More.\n\n**Overdue**",
    ),
  ).toEqual({
    name: "The most urgent item is November's payroll",
    rest: "MGP's mail is unread. More.",
  });
  expect(firstWords("\n## The **plan**\n\n1. Do it")).toEqual({
    name: "The plan",
    rest: "",
  });
  expect(firstWords("- [x](https://e.test) one two")).toEqual({
    name: "x one two",
    rest: "",
  });
  const long = firstWords("a".repeat(80));
  expect(long.name).toHaveLength(60);
  expect(long.name.endsWith("…")).toBe(true);
  expect(firstWords("")).toEqual({ name: "", rest: "" });
});
