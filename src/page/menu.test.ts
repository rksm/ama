import { expect, test } from "bun:test";
import { menuStep, nextItem } from "./menu.ts";

test("the arrows, C-n and C-p, and TAB and S-TAB move in a menu", () => {
  expect(["↓", "C-n", "TAB"].map(menuStep)).toEqual([1, 1, 1]);
  expect(["↑", "C-p", "S-TAB"].map(menuStep)).toEqual([-1, -1, -1]);
  expect(["RET", "n", undefined].map(menuStep)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});

test("a move skips disabled items and goes around the ends", () => {
  const disabled = [false, true, false, false];
  expect(nextItem(disabled, -1, 1)).toBe(0);
  expect(nextItem(disabled, 0, 1)).toBe(2);
  expect(nextItem(disabled, 3, 1)).toBe(0);
  expect(nextItem(disabled, 0, -1)).toBe(3);
  expect(nextItem(disabled, 2, -1)).toBe(0);
  expect(nextItem(disabled, -1, -1)).toBe(3);
});

test("a move stays put when no other item can take the focus", () => {
  expect(nextItem([true, false, true], 1, 1)).toBe(1);
  expect(nextItem([true, true], -1, 1)).toBe(-1);
  expect(nextItem([], -1, 1)).toBe(-1);
});
