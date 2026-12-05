import { expect, test } from "bun:test";
import type { Subagent } from "../conversation/subagents.ts";
import { subagentRows } from "./subagents.ts";

const subagent = (id: string, parent: string | null = null): Subagent => ({
  id,
  label: id,
  description: null,
  startedAt: null,
  lastWrite: null,
  bytes: 0,
  done: null,
  depth: parent === null ? 1 : 2,
  parent,
  call: null,
  model: null,
  context: null,
});

const order = (list: Subagent[]) =>
  subagentRows(list).map((r) => `${r.subagent.id} ${r.level}`);

test("a nested subagent follows the one that started it", () => {
  const list = [
    subagent("a"),
    subagent("b"),
    subagent("a1", "a"),
    subagent("c"),
    subagent("a2", "a"),
    subagent("b1", "b"),
  ];
  expect(order(list)).toEqual(["a 0", "a1 1", "a2 1", "b 0", "b1 1", "c 0"]);
});

test("a subagent whose parent is not listed shows at the top level", () => {
  expect(order([subagent("x", "gone"), subagent("y")])).toEqual(["x 0", "y 0"]);
});

test("parents that name each other still show", () => {
  const list = [subagent("a", "b"), subagent("b", "a"), subagent("s", "s")];
  expect(order(list)).toEqual(["a 0", "b 1", "s 0"]);
});
