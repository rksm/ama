import { describe, expect, test } from "bun:test";
import {
  type Caret,
  cycle,
  editLines,
  follow,
  markLikeThis,
  markLines,
} from "./cursors.ts";

const at = (point: number): Caret => ({ anchor: point, point, active: false });
const region = (anchor: number, point: number): Caret => ({
  anchor,
  point,
  active: true,
});
const points = (carets: { real: Caret; fakes: Caret[] } | string) =>
  typeof carets === "string"
    ? carets
    : { real: carets.real.point, fakes: carets.fakes.map((c) => c.point) };

describe("multiple cursors", () => {
  test("follow moves a place after the edit, also where the text repeats", () => {
    // An "a" goes in after the "a" at 1: the cursor at 2 goes on to 3.
    expect(follow("xa", "xaa", 1, 1)(2)).toBe(3);
    // Without the place of the edit, it reads as one at the end.
    expect(follow("xa", "xaa")(2)).toBe(2);
    // A place inside deleted text goes to its start.
    expect(follow("abc def", "abc ", 4, 7)(5)).toBe(4);
  });

  test("mark-next-lines and mark-previous-lines add a cursor at the column, or at a shorter line's end", () => {
    const text = "abcd\nab\nabcd";
    const one = markLines(text, { real: at(3), fakes: [] }, 1);
    expect(points(one)).toEqual({ real: 3, fakes: [7] });
    if (typeof one === "string") throw new Error(one);
    expect(points(markLines(text, one, 1))).toEqual({
      real: 3,
      fakes: [7, 10],
    });
    expect(markLines(text, { real: at(11), fakes: [] }, 1)).toBe(
      "End of buffer",
    );
    expect(points(markLines(text, { real: at(11), fakes: [] }, -1))).toEqual({
      real: 11,
      fakes: [7],
    });
  });

  test("mark-next-like-this adds a cursor at the next match with the region's direction, and cycle moves there", () => {
    const text = "foo bar foo baz foo";
    const marked = markLikeThis(text, { real: region(0, 3), fakes: [] }, 1);
    if (typeof marked === "string") throw new Error(marked);
    expect(marked.fakes).toEqual([region(8, 11)]);
    const moved = cycle(marked, 1);
    expect(moved.real).toEqual(region(8, 11));
    expect(moved.fakes).toEqual([region(0, 3)]);
    // A backward region gives backward ones.
    const back = markLikeThis(text, { real: region(19, 16), fakes: [] }, -1);
    expect(typeof back !== "string" && back.fakes).toEqual([region(11, 8)]);
    expect(markLikeThis(text, { real: region(16, 19), fakes: [] }, 1)).toBe(
      "No more matches found",
    );
    // Without a region, it adds a line.
    expect(
      points(markLikeThis("ab\ncd", { real: at(1), fakes: [] }, 1)),
    ).toEqual({ real: 1, fakes: [4] });
  });

  test("cycle stops at the last cursor, or with wrap goes round", () => {
    const carets = { real: at(5), fakes: [at(1), at(3)] };
    expect(cycle(carets, 1)).toEqual(carets);
    expect(points(cycle(carets, 1, true))).toEqual({ real: 1, fakes: [3, 5] });
    expect(
      points(cycle({ real: at(1), fakes: [at(3), at(5)] }, -1, true)),
    ).toEqual({ real: 5, fakes: [1, 3] });
  });

  test("edit-lines puts a cursor on each line from the mark to the point's line", () => {
    const text = "one\ntwo\nthree\nx";
    // The mark at 1 on the first line, the point at 10 on the third.
    expect(points(editLines(text, { real: region(1, 10), fakes: [] }))).toEqual(
      {
        real: 10,
        fakes: [1, 6],
      },
    );
    // Upward, from a mark at a line's start: that line is out.
    expect(points(editLines(text, { real: region(14, 2), fakes: [] }))).toEqual(
      {
        real: 2,
        fakes: [6, 10],
      },
    );
    // A short line gets its cursor at its end.
    expect(
      points(editLines("abcd\nx\nabcd", { real: region(3, 10), fakes: [] })),
    ).toEqual({
      real: 10,
      fakes: [3, 6],
    });
    expect(editLines(text, { real: at(2), fakes: [] })).toBe(
      "Mark a set of lines first",
    );
  });
});
