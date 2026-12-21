import { expect, test } from "bun:test";
import { firstWords, notifyPins, onPins } from "./pins.ts";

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

test("onPins delivers pin updates for an agent until its signal aborts", () => {
  const controller = new AbortController();
  const seen: string[][] = [];
  onPins(
    "local/closed-1",
    (pins) => seen.push(pins.map((p) => p.block)),
    controller.signal,
  );
  notifyPins("local/other", [{ block: "1.0.a", name: null }]);
  notifyPins("local/closed-1", [{ block: "2.0.b", name: null }]);
  notifyPins("local/closed-1", []);
  controller.abort();
  notifyPins("local/closed-1", [{ block: "3.0.c", name: null }]);
  expect(seen).toEqual([["2.0.b"], []]);
});
