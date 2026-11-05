import { expect, test } from "bun:test";
import { commandWord, matching } from "./command-menu.ts";

test("A slash starts a command word at the start of the prompt or after a space", () => {
  expect(commandWord("/comp", 5)).toEqual({ start: 0, end: 5, word: "/comp" });
  expect(commandWord("/", 1)).toEqual({ start: 0, end: 1, word: "/" });
  expect(commandWord("see /comp", 9)).toEqual({
    start: 4,
    end: 9,
    word: "/comp",
  });
  expect(commandWord("line\n/co", 8)).toEqual({
    start: 5,
    end: 8,
    word: "/co",
  });
  // Not inside a word, such as a path's second slash.
  expect(commandWord("and/or", 6)).toBeNull();
  expect(commandWord("/tmp/x", 6)).toEqual({
    start: 0,
    end: 6,
    word: "/tmp/x",
  });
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

test("Matches are fuzzy: the letters in order, those closest together first", () => {
  const commands = [
    { name: "/delegate-to-codex", description: "" },
    { name: "/pr-review-and-fix", description: "" },
    { name: "/delegate-to-claude", description: "" },
    { name: "/hyper:pr-fix-yolo", description: "" },
    { name: "/prf", description: "" },
    { name: "/use-prf", description: "" },
  ];
  const names = (word: string) => matching(commands, word).map((c) => c.name);
  expect(names("/delcl")).toEqual(["/delegate-to-claude"]);
  expect(names("/dtc")).toEqual(["/delegate-to-codex", "/delegate-to-claude"]);
  // Starts with it, holds it, then the letters closest together: "pr-f" in
  // "hyper:pr-fix-yolo", though "hyper" has a "p" and an "r" first.
  expect(names("/prf")).toEqual([
    "/prf",
    "/use-prf",
    "/hyper:pr-fix-yolo",
    "/pr-review-and-fix",
  ]);
  expect(names("/rfy")).toEqual(["/hyper:pr-fix-yolo"]);
  expect(names("/xyz")).toEqual([]);
});
