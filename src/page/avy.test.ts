import { expect, test } from "bun:test";
import { labels, matchesIn, symbolAt } from "./avy.ts";

test("an action takes the text from the match to the end of its symbol, or one character", () => {
  const value = "see kill-region_2 (now)";
  expect(symbolAt(value, 4)).toEqual([4, 17]);
  expect(symbolAt(value, 9)).toEqual([9, 17]);
  expect(symbolAt(value, 18)).toEqual([18, 19]);
  expect(symbolAt(value, value.length)).toEqual([value.length, value.length]);
});

test("fewer candidates than keys get one key each", () => {
  expect(labels(3, "asdf")).toEqual(["a", "s", "d"]);
  expect(labels(0, "asdf")).toEqual([]);
});

test("more candidates than keys get longer labels, spread evenly as avy-tree spreads them", () => {
  expect(labels(4, "asd")).toEqual(["a", "s", "da", "ds"]);
  expect(labels(9, "asd")).toEqual([
    "aa",
    "as",
    "ad",
    "sa",
    "ss",
    "sd",
    "da",
    "ds",
    "dd",
  ]);
  expect(labels(5, "as")).toEqual(["aa", "as", "sa", "ssa", "sss"]);
});

test("no label starts another, for every count", () => {
  for (let count = 1; count <= 200; count++) {
    const all = labels(count, "astgneio");
    expect(all.length).toBe(count);
    expect(new Set(all).size).toBe(count);
    for (const a of all)
      for (const b of all) if (a !== b) expect(b.startsWith(a)).toBe(false);
  }
});

test("matches lie inside the given parts, and lower case matches any case", () => {
  const value = "Foo bar foo BAR food";
  expect(matchesIn(value, "foo", [[0, value.length]])).toEqual([0, 8, 16]);
  expect(matchesIn(value, "Foo", [[0, value.length]])).toEqual([0]);
  // A match that passes a part's end does not count.
  expect(
    matchesIn(value, "bar", [
      [0, 6],
      [8, 15],
    ]),
  ).toEqual([12]);
  expect(matchesIn(value, "", [[0, value.length]])).toEqual([]);
  expect(matchesIn("a.b a*b", ".", [[0, 7]])).toEqual([1]);
});
