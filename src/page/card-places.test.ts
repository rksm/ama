import { describe, expect, test } from "bun:test";
import { rangeIn, stackCards } from "./card-places.ts";

describe("stackCards", () => {
  test("a card stands at the height of its text where it has room", () => {
    expect(
      stackCards(
        [
          { wanted: 0, height: 40 },
          { wanted: 100, height: 40 },
        ],
        8,
      ),
    ).toEqual([0, 100]);
  });

  test("cards that would overlap move down", () => {
    expect(
      stackCards(
        [
          { wanted: 0, height: 60 },
          { wanted: 20, height: 30 },
          { wanted: 50, height: 10 },
          { wanted: 200, height: 10 },
        ],
        8,
      ),
    ).toEqual([0, 68, 106, 200]);
  });
});

describe("rangeIn", () => {
  test("finds both ends in the text nodes", () => {
    expect(rangeIn([5, 10, 3], [2, 4])).toEqual({ start: [0, 2], end: [0, 4] });
    expect(rangeIn([5, 10, 3], [3, 17])).toEqual({
      start: [0, 3],
      end: [2, 2],
    });
  });

  test("a range that starts at a node's end starts in the next node", () => {
    expect(rangeIn([5, 10], [5, 7])).toEqual({ start: [1, 0], end: [1, 2] });
  });

  test("a range past the text's end marks nothing", () => {
    expect(rangeIn([5, 10], [12, 16])).toBeNull();
    expect(rangeIn([], [0, 1])).toBeNull();
  });
});
