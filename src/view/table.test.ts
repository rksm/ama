import { expect, test } from "bun:test";
import {
  canonical,
  differingGroups,
  groupDigests,
  groupOf,
  isGroup,
  rowTag,
} from "./table.ts";

test("a row's tag ignores the order of its keys and its undefined fields, and changes with any value", () => {
  const row = { id: "a", nested: { y: 2, x: [1, { q: 1, p: null }] } };
  const same = {
    nested: { x: [1, { p: null, q: 1 }], y: 2 },
    id: "a",
    z: undefined,
  };
  expect(canonical(row)).toBe(canonical(same));
  expect(rowTag(row)).toBe(rowTag(same));
  expect(rowTag({ ...row, id: "b" })).not.toBe(rowTag(row));
  expect(
    rowTag({ id: "a", nested: { y: 2, x: [1, { q: 1, p: 0 }] } }),
  ).not.toBe(rowTag(row));
  expect(rowTag(row)).toMatch(/^[0-9a-f]{16}$/);
});

test("a connect finds just the groups whose rows differ, one that a side lacks included", () => {
  const rows = Array.from({ length: 2700 }, (_, i) => [
    `agent-${i}`,
    rowTag({ i }),
  ]) as [string, string][];
  const machine = groupDigests(rows);
  expect(Object.keys(machine).length).toBe(256);
  expect(Object.keys(machine).every(isGroup)).toBe(true);
  // The dashboard missed one close, kept one that was forgotten, and has
  // an old value of a third row.
  const [, ...kept] = rows;
  const dashboard = groupDigests([
    ...kept.map(([k, t]): [string, string] =>
      k === "agent-7" ? [k, rowTag({ old: true })] : [k, t],
    ),
    ["forgotten", rowTag({})],
  ]);
  expect(differingGroups(dashboard, machine)).toEqual(
    [groupOf("agent-0"), groupOf("agent-7"), groupOf("forgotten")]
      .filter((g, i, all) => all.indexOf(g) === i)
      .sort(),
  );
  expect(differingGroups(machine, groupDigests(rows))).toEqual([]);
  expect(differingGroups({}, { "0a": "x" })).toEqual(["0a"]);
});
