// The joins of lines in a text field, as Robert's rk/join-line and
// rk/join-lines-with in Emacs. This rule lives apart from the DOM code, so
// tests can run it.

import type { Shift } from "./indent.ts";

const lineStart = (value: string, index: number) =>
  value.slice(0, index).lastIndexOf("\n") + 1;

function lineEnd(value: string, index: number): number {
  const end = value.indexOf("\n", index);
  return end === -1 ? value.length : end;
}

/**
 * The lines that the selection from `start` to `end` touches, from the
 * start of the first to the end of the last. A selection that ends at a
 * line's start leaves that line alone.
 */
function linesOf(value: string, start: number, end: number): [number, number] {
  const last = end > start && value[end - 1] === "\n" ? end - 1 : end;
  return [lineStart(value, start), lineEnd(value, last)];
}

/**
 * Joins the line of the cursor to the line before it, or with `next` to the
 * line after it, and the lines of a selection into one, as Emacs's
 * delete-indentation joins two lines: the white space around each line
 * break becomes one space, or none next to an empty line, after an opening
 * bracket, or before a closing one. The cursor goes to the last join,
 * before its space. Undefined when there is no line to join.
 */
export function joinLines(
  value: string,
  start: number,
  end: number,
  next: boolean,
): Shift | undefined {
  let [from, to] = linesOf(value, start, end);
  if (start === end && next) to = lineEnd(value, to + 1);
  if (start === end && !next && from > 0) from = lineStart(value, from - 1);
  const [first = "", ...rest] = value.slice(from, to).split("\n");
  if (!rest.length) return undefined;
  let text = first;
  let point = 0;
  for (const line of rest) {
    const left = text.trimEnd();
    const right = line.trimStart();
    const space =
      left !== "" &&
      right !== "" &&
      !/[([{]$/.test(left) &&
      !/^[)\]}]/.test(right);
    point = left.length;
    text = left + (space ? " " : "") + right;
  }
  return { from, to, text, start: from + point, end: from + point };
}

/**
 * Joins the lines of the selection into one with `separator`, as Robert's
 * rk/join-lines-with: each line without its white space, and without the
 * empty ones. The cursor goes to the line's start. Undefined without a
 * selection.
 */
export function joinLinesWith(
  value: string,
  start: number,
  end: number,
  separator: string,
): Shift | undefined {
  if (start === end) return undefined;
  const [from, to] = linesOf(value, start, end);
  const text = value
    .slice(from, to)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(separator);
  return { from, to, text, start: from, end: from };
}
