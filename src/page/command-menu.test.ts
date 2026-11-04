import { expect, test } from "bun:test";
import { commandWord, matching } from "./command-menu.ts";

test("A slash starts a command word only at the start of the prompt", () => {
  expect(commandWord("/comp", 5)).toEqual({ start: 0, end: 5, word: "/comp" });
  expect(commandWord("/", 1)).toEqual({ start: 0, end: 1, word: "/" });
  expect(commandWord(" /comp", 6)).toBeNull();
  expect(commandWord("see /comp", 9)).toBeNull();
  // A space ends the word.
  expect(commandWord("/compact ", 9)).toBeNull();
});

test("A dollar sign starts a word after a space, and the word runs past the cursor", () => {
  expect(commandWord("use $hand", 9)).toEqual({
    start: 4,
    end: 9,
    word: "$hand",
  });
  expect(commandWord("$ha now", 3)).toEqual({ start: 0, end: 3, word: "$ha" });
  expect(commandWord("cost 5$", 7)).toBeNull();
  // The completion replaces the whole word, also behind the cursor.
  expect(commandWord("/comp now", 3)).toEqual({
    start: 0,
    end: 5,
    word: "/co",
  });
});

test("Matches have the word's sigil and hold the rest; those that start with it come first", () => {
  const commands = [
    { name: "/autocompact", description: "" },
    { name: "/compact", description: "" },
    { name: "$compact-notes", description: "" },
    { name: "/skill:handoff", description: "" },
  ];
  const names = (word: string) => matching(commands, word).map((c) => c.name);
  expect(names("/comp")).toEqual(["/compact", "/autocompact"]);
  expect(names("/HAND")).toEqual(["/skill:handoff"]);
  expect(names("$")).toEqual(["$compact-notes"]);
  expect(names("/")).toEqual(["/autocompact", "/compact", "/skill:handoff"]);
});
