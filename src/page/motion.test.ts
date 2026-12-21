import { expect, test } from "bun:test";
import { moves } from "./motion.ts";

const tops = (entries: Record<string, number>) =>
  new Map(Object.entries(entries));

test("the first render moves nothing", () => {
  expect(moves(tops({}), tops({ a: 0, b: 40 }))).toEqual(new Map());
});

test("rows in place move nothing", () => {
  expect(moves(tops({ a: 0, b: 40 }), tops({ a: 0, b: 40.5 }))).toEqual(
    new Map(),
  );
});

test("a moved row starts from its old place", () => {
  // b moved up above a: b starts 40 px lower, a starts 40 px higher.
  expect(moves(tops({ a: 0, b: 40 }), tops({ b: 0, a: 40 }))).toEqual(
    tops({ b: 40, a: -40 }),
  );
});

test("a new row is new, and a gone row is left out", () => {
  expect(moves(tops({ a: 0, gone: 40 }), tops({ a: 0, c: 40 }))).toEqual(
    new Map([["c", "new"]]),
  );
});
