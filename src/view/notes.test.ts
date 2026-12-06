import { expect, test } from "bun:test";
import { noteTitle, withTitle } from "./notes.ts";

test("a note's title is its heading, or else its first words", () => {
  expect(noteTitle("# Relay plan\n\nText")).toBe("Relay plan");
  expect(noteTitle("## Not a title\n")).toBe("Not a title");
  expect(noteTitle("Check the **relay**. Then more")).toBe("Check the relay.");
  expect(noteTitle("\n- [ ] first task\n")).toBe("first task");
  expect(noteTitle("")).toBe("Empty note");
  expect(noteTitle("# \n")).toBe("Empty note");
});

test("withTitle replaces the heading or puts one before the text", () => {
  expect(withTitle("# Old\n\nText\n", "New")).toBe("# New\n\nText\n");
  expect(withTitle("Text\n", "New")).toBe("# New\n\nText\n");
  expect(withTitle("", "New")).toBe("# New\n");
  expect(withTitle("# Old\n", "New")).toBe("# New\n");
});
