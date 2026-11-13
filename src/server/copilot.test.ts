import { expect, test } from "bun:test";
import { insertedTexts } from "./copilot.ts";

test("Copilot's items give the texts that only add at the cursor", () => {
  const text = "# Title\n\nPlease add now";
  const item = (insertText: string, from: number, to: number) => ({
    insertText,
    range: {
      start: { line: 2, character: from },
      end: { line: 2, character: to },
    },
  });
  // The cursor is after "Please add ".
  const cursor = text.length - 3;
  expect(
    insertedTexts(text, cursor, [
      // From the line's start to the cursor, and to the line's end.
      item("Please add a test\nand run it", 0, 11),
      item("Please add a test now", 0, 14),
      // The same text twice, a changed start, a changed end, and no text.
      item("add a test\nand run it", 7, 11),
      item("Please remove it", 0, 11),
      item("Please add a test later", 0, 14),
      item("Please add ", 0, 11),
    ]),
  ).toEqual(["a test\nand run it", "a test "]);
  expect(insertedTexts("ab", 2, [])).toEqual([]);
});
