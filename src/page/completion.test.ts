import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import {
  type CompletionSettings,
  completionWord,
  DEFAULT_COMPLETION,
  fileEntry,
  ghostText,
  matching,
  pickText,
  recentMessages,
  wordAt,
  wordUses,
} from "./completion.ts";

/** The entries that a word with its sigil, such as "/comp", matches. */
const matches = (
  entries: { name: string; description: string }[],
  word: string,
) => matching(entries, word.slice(0, 1), word.slice(1)).map((e) => e.name);

test("A slash starts a command word at the start of the prompt or after a space", () => {
  expect(completionWord("/comp", 5)).toEqual({
    start: 0,
    end: 5,
    word: "/comp",
  });
  expect(completionWord("/", 1)).toEqual({ start: 0, end: 1, word: "/" });
  expect(completionWord("see /comp", 9)).toEqual({
    start: 4,
    end: 9,
    word: "/comp",
  });
  expect(completionWord("line\n/co", 8)).toEqual({
    start: 5,
    end: 8,
    word: "/co",
  });
  // Not inside a word, such as a path's second slash.
  expect(completionWord("and/or", 6)).toBeNull();
  expect(completionWord("/tmp/x", 6)).toEqual({
    start: 0,
    end: 6,
    word: "/tmp/x",
  });
  // A space ends the word.
  expect(completionWord("/compact ", 9)).toBeNull();
});

test("A dollar sign starts a word after a space, and the word runs past the cursor", () => {
  expect(completionWord("use $hand", 9)).toEqual({
    start: 4,
    end: 9,
    word: "$hand",
  });
  expect(completionWord("$ha now", 3)).toEqual({
    start: 0,
    end: 3,
    word: "$ha",
  });
  expect(completionWord("cost 5$", 7)).toBeNull();
  // The completion replaces the whole word, also behind the cursor.
  expect(completionWord("/comp now", 3)).toEqual({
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
  const names = (word: string) => matches(commands, word);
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
  const names = (word: string) => matches(commands, word);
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

test("An @ starts a file word at the start of the prompt or after a space, not in an address", () => {
  expect(completionWord("see @src/ma", 11)).toEqual({
    start: 4,
    end: 11,
    word: "@src/ma",
  });
  expect(completionWord("@", 1)).toEqual({ start: 0, end: 1, word: "@" });
  expect(completionWord("mail robert@example.com", 23)).toBeNull();
});

test("Files match by their own name first, then by their folders, then those in fewer folders", () => {
  const files = [
    "src/",
    "src/page/",
    "src/page/main.ts",
    "src/main.ts",
    "src/domain.ts",
    "test/",
    "test/smoke.ts",
    "my notes.md",
  ].map(fileEntry);
  const names = (word: string) => matches(files, word);
  expect(names("@main")).toEqual([
    "@src/main.ts",
    "@src/page/main.ts",
    "@src/domain.ts",
  ]);
  // "smoke.ts" does not hold "tesmo", but its path does.
  expect(names("@tesmo")).toEqual(["@test/smoke.ts"]);
  expect(names("@page/")).toEqual(["@src/page/", "@src/page/main.ts"]);
  // A folder that the word names gives way to what it holds.
  expect(names("@src/page/")).toEqual(["@src/page/main.ts"]);
  // A path with a space goes in quotes.
  expect(names("@notes")).toEqual(['@"my notes.md"']);
  // An empty word lists the top first.
  expect(names("@").slice(0, 3)).toEqual(["@src/", "@test/", '@"my notes.md"']);
});

test("A word at the cursor runs over letters, digits, and underscores, and inner dashes, dots, and slashes", () => {
  expect(wordAt("see space_mem", 13)).toEqual({
    start: 4,
    end: 13,
    typed: "space_mem",
    symbol: false,
  });
  // While typed, it may end in a slash, and it runs on after the cursor.
  expect(wordAt("open src/ser.ts now", 12)).toEqual({
    start: 5,
    end: 15,
    typed: "src/ser",
    symbol: false,
  });
  // A period or a dash at its end is no part of it.
  expect(wordAt("Run the tes.", 11).end).toBe(11);
  expect(wordAt("Wait for pro...", 12).end).toBe(12);
  // A dot or a slash that joins two parts is.
  expect(wordAt("see src/main.ts", 7).end).toBe(15);
  // After a space, the word is empty.
  expect(wordAt("done. ", 6)).toEqual({
    start: 6,
    end: 6,
    typed: "",
    symbol: false,
  });
});

test("After an odd number of backticks on the line, the cursor is in a symbol up to the next backtick", () => {
  expect(wordAt("use `spa", 8)).toEqual({
    start: 5,
    end: 8,
    typed: "spa",
    symbol: true,
  });
  expect(wordAt("`a` and `herdr pa` x", 16)).toEqual({
    start: 9,
    end: 17,
    typed: "herdr p",
    symbol: true,
  });
  // A closed one is not, nor a backtick on the line before.
  expect(wordAt("`a` b", 5).symbol).toBe(false);
  expect(wordAt("`\nb", 3).symbol).toBe(false);
});

test("The uses of words and symbols come newest first, each with the word before it", () => {
  const uses = wordUses(["The `space_membership` table.", "Done, unmeasured."]);
  expect(uses).toEqual([
    { text: "unmeasured", symbol: false, after: "done" },
    { text: "Done", symbol: false, after: "" },
    { text: "table", symbol: false, after: "space_membership" },
    { text: "space_membership", symbol: false, after: "the" },
    { text: "space_membership", symbol: true, after: "the" },
    { text: "The", symbol: false, after: "" },
  ]);
});

test("The recent messages are the texts of the newest prompts and replies, oldest first", () => {
  const entries: Entry[] = [
    { kind: "reply", text: "c", final: true, at: 30, n: 0, time: null },
    {
      kind: "prompt",
      text: "a",
      absorbed: false,
      images: [],
      at: 10,
      n: 0,
      time: null,
    },
    { kind: "thinking", text: "x", at: 20, n: 0, time: null },
    { kind: "reply", text: "b", final: false, at: 25, n: 0, time: null },
  ];
  expect(recentMessages(entries, 2)).toEqual(["b", "c"]);
  expect(recentMessages(entries, 5)).toEqual(["a", "b", "c"]);
  expect(recentMessages(entries, 0)).toEqual([]);
});

const SETTINGS: CompletionSettings = DEFAULT_COMPLETION;
const ghost = (
  text: string,
  messages: string[],
  settings: Partial<CompletionSettings> = {},
) =>
  ghostText(text, text.length, wordUses(messages), {
    ...SETTINGS,
    ...settings,
  });

test("Ghost text offers the rest of the newest word that starts with the typed letters", () => {
  const messages = ["It stays unmeasured.", "The untested unmerged branch."];
  // Two letters are too few, by default.
  expect(ghost("un", messages)).toBeNull();
  expect(ghost("unm", messages)).toBe("erged");
  expect(ghost("unme", messages)).toBe("rged");
  expect(ghost("unmea", messages)).toBe("sured");
  // The first letter in either case, and the typed letters stay.
  expect(ghost("So Unmea", messages)).toBe("sured");
  expect(ghost("the unme", ["Unmerged."])).toBe("rged");
  // The other letters only as the word has them, so no mixed case comes out.
  expect(ghost("brie", ["BRIEF.org"])).toBeNull();
  expect(ghost("BRIE", ["BRIEF.org"])).toBe("F.org");
  expect(ghost("createc", ["createCompletion"])).toBeNull();
  // A rest shorter than min-ghost-length shows none.
  expect(ghost("unmeasur", messages)).toBeNull();
  expect(ghost("unmeasur", messages, { minGhostLength: 1 })).toBe("ed");
  expect(ghost("xyz", messages)).toBeNull();
});

test("Ghost text prefers a word that followed the same word as the typed one", () => {
  const messages = ["the unmeasured cost", "an unmerged branch"];
  expect(ghost("an unm", messages)).toBe("erged");
  expect(ghost("the unm", messages)).toBe("easured");
  // Without such a word, the newest wins.
  expect(ghost("some unm", messages)).toBe("erged");
});

test("Ghost text shows only at the end of a line", () => {
  const uses = wordUses(["unmeasured"]);
  expect(ghostText("unm\nnext", 3, uses, SETTINGS)).toBe("easured");
  expect(ghostText("unm next", 3, uses, SETTINGS)).toBeNull();
});

test("After a backtick, ghost text offers the newest symbol, as typed, with the closing backtick", () => {
  const messages = ["Use `space_membership` and `Space`.", "Run `spawn_all`."];
  expect(ghost("the `spa", messages)).toBe("wn_all`");
  expect(ghost("the `space", messages)).toBe("_membership`");
  // Symbols keep their case.
  expect(ghost("the `Spa", messages)).toBeNull();
  // A backtick alone needs min-symbol-length 0.
  expect(ghost("the `", messages)).toBeNull();
  expect(ghost("the `", messages, { minSymbolLength: 0 })).toBe("spawn_all`");
  // Without a backtick, a symbol's words complete as words.
  expect(ghost("the space_m", messages)).toBe("embership");
});

test("A pick puts in a word as listed, with a typed capital at its start, and a symbol with its closing backtick", () => {
  expect(pickText("words", "Unm", "unmerged", undefined)).toBe("Unmerged");
  expect(pickText("words", "brie", "BRIEF.org", undefined)).toBe("BRIEF.org");
  expect(pickText("words", "readm", "README", ".")).toBe("README");
  expect(pickText("words", "unm", "Unmerged", undefined)).toBe("Unmerged");
  expect(pickText("symbols", "spa", "space_membership", " ")).toBe(
    "space_membership`",
  );
  expect(pickText("symbols", "spa", "space_membership", "`")).toBe(
    "space_membership",
  );
  expect(pickText("commands", "/comp", "/compact", undefined)).toBe(
    "/compact ",
  );
  expect(pickText("files", "@sr", "@src/", undefined)).toBe("@src/");
});
