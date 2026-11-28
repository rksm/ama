import { expect, test } from "bun:test";
import type { Shift } from "./indent.ts";
import { joinLines, joinLinesWith } from "./join.ts";

/**
 * The text after `change`, with | at the cursor, of a text with | at the
 * cursor, or [ and ] around the selection.
 */
function joined(
  marked: string,
  change: (value: string, start: number, end: number) => Shift | undefined,
): string | undefined {
  const value = marked.replace(/[|[\]]/g, "");
  const start = marked.search(/[|[]/);
  const end = marked.includes("]") ? marked.indexOf("]") - 1 : start;
  const shift = change(value, start, end);
  if (!shift) return undefined;
  const after = value.slice(0, shift.from) + shift.text + value.slice(shift.to);
  return `${after.slice(0, shift.start)}|${after.slice(shift.start)}`;
}

const join = (marked: string, next = false) =>
  joined(marked, (value, start, end) => joinLines(value, start, end, next));
const joinWith = (marked: string, separator: string) =>
  joined(marked, (value, start, end) =>
    joinLinesWith(value, start, end, separator),
  );

test("a join takes the line to the one before it, with one space in place of the white space around the break", () => {
  expect(join("one  \n   tw|o\nthree")).toBe("one| two\nthree");
  expect(join("|one\ntwo")).toBeUndefined();
});

test("with next, a join takes the line after it", () => {
  expect(join("o|ne\n  two\nthree", true)).toBe("one| two\nthree");
  expect(join("one\ntw|o", true)).toBeUndefined();
});

test("a join leaves no space next to an empty line, after an opening bracket, or before a closing one", () => {
  expect(join("one\n|\ntwo")).toBe("one|\ntwo");
  expect(join("f(\n  |x\n)")).toBe("f(|x\n)");
  expect(join("f(x\n)|")).toBe("f(x|)");
});

test("a selection joins all its lines, but not the line at whose start it ends", () => {
  expect(join("a\n[b\n  c\nd\n]e")).toBe("a\nb c| d\ne");
  expect(join("[a b]\nc")).toBeUndefined();
});

test("a join with a separator takes the selection's lines without their white space and the empty ones", () => {
  expect(joinWith("x\n  a[a \n\n b\n c]c\ny", ",")).toBe("x\n|aa,b,cc\ny");
  expect(joinWith("a\n[b\nc\n]d", " ")).toBe("a\n|b c\nd");
  expect(joinWith("a|\nb", ",")).toBeUndefined();
});
