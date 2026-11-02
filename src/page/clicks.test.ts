import { expect, test } from "bun:test";
import { soloChip, toggleGroup } from "./clicks.ts";

const ALL = ["a", "b", "c"];

test("ctrl-click selects only the clicked chip", () => {
  expect(soloChip(ALL, "b", ALL)).toEqual(["b"]);
  expect(soloChip(["a", "b"], "a", ALL)).toEqual(["a"]);
  expect(soloChip(["a"], "b", ALL)).toEqual(["b"]);
  expect(soloChip([], "c", ALL)).toEqual(["c"]);
});

test("ctrl-click on the only selected chip selects every chip", () => {
  expect(soloChip(["b"], "b", ALL)).toEqual(ALL);
});

test("a click collapses or expands one group", () => {
  expect(toggleGroup([], "x", ["x", "y"], false)).toEqual(["x"]);
  expect(toggleGroup(["x", "y"], "x", ["x", "y"], false)).toEqual(["y"]);
});

test("an alt-click gives every shown group the clicked group's new state", () => {
  // "gone" is a collapsed group that the page does not show now.
  expect(toggleGroup(["gone", "y"], "x", ["x", "y", "z"], true)).toEqual([
    "gone",
    "x",
    "y",
    "z",
  ]);
  expect(toggleGroup(["gone", "x", "y"], "x", ["x", "y", "z"], true)).toEqual([
    "gone",
  ]);
});
