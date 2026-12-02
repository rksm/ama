import { expect, test } from "bun:test";
import {
  backdropDismiss,
  outsideBox,
  soloChip,
  toggleGroup,
} from "./clicks.ts";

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

test("outsideBox treats the border and interior as inside and everything beyond as backdrop", () => {
  const box = { left: 20, right: 370, top: 100, bottom: 500 };
  expect(outsideBox(box, { x: 10, y: 200 })).toBe(true);
  expect(outsideBox(box, { x: 380, y: 200 })).toBe(true);
  expect(outsideBox(box, { x: 100, y: 50 })).toBe(true);
  expect(outsideBox(box, { x: 100, y: 600 })).toBe(true);
  expect(outsideBox(box, { x: 20, y: 100 })).toBe(false);
  expect(outsideBox(box, { x: 370, y: 500 })).toBe(false);
  expect(outsideBox(box, { x: 200, y: 300 })).toBe(false);
});

test("backdropDismiss accepts backdrop taps and small layout shifts, and rejects drags into the dialog", () => {
  const box = { left: 20, right: 370, top: 100, bottom: 500 };
  // Normal tap on the backdrop above the dialog.
  expect(backdropDismiss(box, { x: 180, y: 40 }, { x: 182, y: 41 })).toBe(true);
  // Tap whose release is now inside the dialog because the keyboard closed and moved it.
  expect(backdropDismiss(box, { x: 180, y: 105 }, { x: 183, y: 108 })).toBe(
    true,
  );
  // Drag from the backdrop far into the dialog does not dismiss it.
  expect(backdropDismiss(box, { x: 180, y: 40 }, { x: 180, y: 200 })).toBe(
    false,
  );
});
