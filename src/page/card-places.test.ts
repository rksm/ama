import { describe, expect, test } from "bun:test";
import { boxPlace, offsetsIn, rangeIn, stackCards } from "./card-places.ts";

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

describe("offsetsIn", () => {
  test("counts the text of the nodes before each point", () => {
    expect(offsetsIn([10, 5, 20], [1, 2], [2, 4])).toEqual([12, 19]);
    expect(offsetsIn([10, 5, 20], [0, 0], [0, 10])).toEqual([0, 10]);
  });

  test("is the inverse of rangeIn", () => {
    const lengths = [4, 0, 9, 3];
    const found = rangeIn(lengths, [6, 14]);
    expect(found && offsetsIn(lengths, found.start, found.end)).toEqual([
      6, 14,
    ]);
  });

  test("an empty range is none", () => {
    expect(offsetsIn([10, 5], [1, 0], [0, 10])).toBeNull();
    expect(offsetsIn([10, 5], [1, 3], [0, 10])).toBeNull();
  });
});

describe("boxPlace", () => {
  const host = { left: 100, top: 1000, width: 390 };

  test("stands under the lowest line of the marked text, at the left of its first", () => {
    expect(
      boxPlace(
        [
          { left: 150, bottom: 1040 },
          { left: 100, bottom: 1060 },
        ],
        host,
        200,
      ),
    ).toEqual({ top: 64, left: 50 });
  });

  test("stays inside its host", () => {
    expect(boxPlace([{ left: 450, bottom: 1020 }], host, 300)).toEqual({
      top: 24,
      left: 78,
    });
    expect(boxPlace([{ left: 90, bottom: 1020 }], host, 300).left).toBe(12);
    expect(boxPlace([{ left: 300, bottom: 1020 }], host, 380).left).toBe(12);
  });
});
