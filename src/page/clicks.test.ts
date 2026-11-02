import { expect, test } from "bun:test";
import { soloChip, toggleGroup } from "./clicks.ts";

const ALL = ["a", "b", "c"];

test("ctrl-click selects only the clicked chip", () => {
  expect(soloChip(new Set(ALL), "b", ALL)).toEqual(new Set(["b"]));
  expect(soloChip(new Set(["a", "b"]), "a", ALL)).toEqual(new Set(["a"]));
  expect(soloChip(new Set(["a"]), "b", ALL)).toEqual(new Set(["b"]));
  expect(soloChip(new Set<string>(), "c", ALL)).toEqual(new Set(["c"]));
});

test("ctrl-click on the only selected chip selects every chip", () => {
  expect(soloChip(new Set(["b"]), "b", ALL)).toEqual(new Set(ALL));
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
