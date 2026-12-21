import { expect, test } from "bun:test";
import { shiftLines } from "./indent.ts";

/**
 * Shifts the text's lines at its selection, written as "[" and "]", or at
 * its cursor, written as "|", and returns the new text with them.
 */
function shift(marked: string, direction: "in" | "out"): string {
  const cursor = marked.indexOf("|");
  const start = cursor >= 0 ? cursor : marked.indexOf("[");
  const end = cursor >= 0 ? cursor : marked.indexOf("]") - 1;
  const value = marked.replace(/[|[\]]/g, "");
  const s = shiftLines(value, start, end, direction);
  const text = value.slice(0, s.from) + s.text + value.slice(s.to);
  if (s.start === s.end)
    return `${text.slice(0, s.start)}|${text.slice(s.start)}`;
  return `${text.slice(0, s.start)}[${text.slice(s.start, s.end)}]${text.slice(s.end)}`;
}

test("a plain line moves by two spaces", () => {
  expect(shift("fo|o", "in")).toBe("  fo|o");
  expect(shift("    fo|o", "out")).toBe("  fo|o");
  expect(shift(" fo|o", "out")).toBe("fo|o");
  expect(shift("fo|o", "out")).toBe("fo|o");
});

test("a bullet nests under the bullet above and moves back out", () => {
  expect(shift("- a\n- b|", "in")).toBe("- a\n  - b|");
  expect(shift("- a\n  - b|", "out")).toBe("- a\n- b|");
});

test("a numbered item nests under the item above, as its first", () => {
  expect(shift("1. a\n2. |b\n3. c", "in")).toBe("1. a\n   1. |b\n2. c");
});

test("a nested numbered item moves out after its parent", () => {
  expect(shift("1. a\n   1. x\n   2. |b\n2. c", "out")).toBe(
    "1. a\n   1. x\n2. |b\n3. c",
  );
});

test("an item counts on after its new siblings and their children", () => {
  const text = "1. a\n   1. x\n      - deep\n2. |b";
  expect(shift(text, "in")).toBe("1. a\n   1. x\n      - deep\n   2. |b");
});

test("an empty item, as typed after a line break, nests", () => {
  expect(shift("1. a\n2. |", "in")).toBe("1. a\n   1. |");
});

test("a selection moves its lines together and keeps their order", () => {
  expect(shift("1. a\n[2. b\n3. c]\n4. d", "in")).toBe(
    "1. a\n   [1. b\n   2. c]\n2. d",
  );
});

test("a list's own first number and a later list stay", () => {
  expect(shift("5. a\n6. b\n\ntext\n\n7. c|", "in")).toBe(
    "5. a\n6. b\n\ntext\n\n  7. c|",
  );
  expect(shift("5. a\n6. |b\n\ntext\n\n9. c", "in")).toBe(
    "5. a\n   1. |b\n\ntext\n\n9. c",
  );
});
