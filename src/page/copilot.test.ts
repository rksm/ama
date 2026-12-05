import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import { DEFAULT_COMPLETION } from "./completion.ts";
import {
  documentBefore,
  draftWindow,
  follow,
  MAX_BEFORE,
  nextPart,
  pauseAsks,
  type Suggestion,
} from "./copilot.ts";

test("An accept command puts in all of a suggestion, its next word, or its next line", () => {
  const text = " add a test.\nThen run it.";
  expect(nextPart(text, "all")).toBe(text);
  expect(nextPart(text, "word")).toBe(" add");
  expect(nextPart("-file.ts now", "word")).toBe("-file");
  expect(nextPart(text, "line")).toBe(" add a test.");
  // The rest of a line that was put in starts with the line's end.
  expect(nextPart("\nThen run it.", "line")).toBe("\nThen run it.");
  expect(nextPart("\n\n", "word")).toBe("\n\n");
});

const PROMPT = DEFAULT_COMPLETION.copilotPrompt;
const TITLE = `${PROMPT}\n\n`;

test("The document holds the newest prompts as instructions and the replies as quotes, and ends where the draft starts", () => {
  const entry = (kind: "prompt" | "reply", text: string, at: number) =>
    (kind === "prompt"
      ? { kind, text, at, n: 0, time: null }
      : { kind, text, final: true, at, n: 0, time: null }) as Entry;
  const entries = [
    entry("reply", "Done.\nAll pass.", 2),
    entry("prompt", "Fix it.", 1),
    entry("prompt", "Old.", 0),
  ];
  expect(documentBefore(entries, 2, PROMPT)).toBe(
    `${TITLE}## My instruction\n\nFix it.\n\n## The agent's reply\n\n> Done.\n> All pass.\n\n## My instruction\n\n`,
  );
  expect(documentBefore([], 2, PROMPT)).toBe(`${TITLE}## My instruction\n\n`);
  // A long document keeps its lead, and of the messages their end.
  const long = documentBefore(
    [entry("prompt", "x".repeat(20_000), 0)],
    2,
    "Lead",
  );
  expect(long).toHaveLength(12_000);
  expect(long).toStartWith("Lead\n\nxxx");
  expect(long).toEndWith("xxx\n\n## My instruction\n\n");
});

test("A suggestion stays while it is typed on, and any other change drops it", () => {
  const shown: Suggestion = {
    value: "Please  now",
    at: 7,
    texts: ["add a test", "add tests", "run it"],
    index: 0,
    more: true,
  };
  expect(follow(shown, "Please  now", 7)).toBe(shown);
  // A move of the cursor.
  expect(follow(shown, "Please  now", 6)).toBeNull();
  // Typed on: the texts that still fit keep their rest.
  expect(follow(shown, "Please add now", 10)).toEqual({
    value: "Please add now",
    at: 10,
    texts: [" a test", " tests"],
    index: 0,
    more: true,
  });
  expect(follow({ ...shown, index: 1 }, "Please add t now", 12)?.texts).toEqual(
    ["ests"],
  );
  // Other text, the whole suggestion, and an edit elsewhere.
  expect(follow(shown, "Please x now", 8)).toBeNull();
  expect(follow(shown, "Please add a test now", 17)).toBeNull();
  expect(follow(shown, "Pleas  now", 6)).toBeNull();
  expect(follow(shown, "Please a no", 8)).toBeNull();
});

test("A pause in the prompt box asks only at the end of the text, white space aside, unless copilot-inside-text holds", () => {
  expect(pauseAsks("Say", 3, false, false)).toBe(true);
  expect(pauseAsks("Say \n  ", 3, false, false)).toBe(true);
  expect(pauseAsks("Say it", 3, false, false)).toBe(false);
  expect(pauseAsks("Say it\n\nmore", 6, false, false)).toBe(false);
  expect(pauseAsks("Say it", 3, true, false)).toBe(true);
  expect(pauseAsks("", 0, true, false)).toBe(false);
});

test("A pause in org source asks at the end of a paragraph, unless copilot-inside-text holds", () => {
  const text = [
    "* Kiln", // 0
    "The timer counts", // 7
    "down from the start. ", // 24
    "", // 46
    "- one", // 47
    "- two", // 53
    "* Glaze", // 59
    "Slow cooling", // 67
  ].join("\n");
  const at = (line: string, offset = line.length) =>
    text.indexOf(line) + offset;
  const asks = (cursor: number, insideText = false) =>
    pauseAsks(text, cursor, insideText, true);
  // Before a blank line, white space after the cursor aside.
  expect(asks(at("down from the start."))).toBe(true);
  // Before a heading, and at the end of the text.
  expect(asks(at("- two"))).toBe(true);
  expect(asks(at("Slow cooling"))).toBe(true);
  // In the middle of a paragraph and of a list, inside a line, and on a
  // heading's line before its text.
  expect(asks(at("The timer counts"))).toBe(false);
  expect(asks(at("- one"))).toBe(false);
  expect(asks(at("Slow cooling", 4))).toBe(false);
  expect(asks(at("* Kiln"))).toBe(false);
  // A line that only starts with stars is no heading.
  expect(pauseAsks("one\n*bold*", 3, false, true)).toBe(false);
  // copilot-inside-text asks anywhere, and an empty text never.
  expect(asks(at("The timer counts", 3), true)).toBe(true);
  expect(pauseAsks("", 0, false, true)).toBe(false);
  expect(pauseAsks("", 0, true, true)).toBe(false);
});

test("An org editor sends the text around the cursor, cut at line starts, with the cursor's line whole", () => {
  // A short text goes whole.
  expect(draftWindow("* A\nb", 3)).toEqual({ draft: "* A\nb", cursor: 3 });
  // A file of 200 kB: lines of 50 characters, the cursor inside a line.
  const line = `${"x".repeat(49)}\n`;
  const text = line.repeat(4_000);
  const cursor = 100_000 + 7;
  const { draft, cursor: at } = draftWindow(text, cursor);
  expect(draft.length).toBeLessThanOrEqual(2 * MAX_BEFORE);
  expect(draft.length).toBeGreaterThan(2 * MAX_BEFORE - 2 * line.length);
  expect(draft.startsWith(line) && draft.endsWith("\n")).toBe(true);
  expect(draft.slice(at)).toBe(text.slice(cursor, cursor + draft.length - at));
  // A cursor's line longer than the window stays whole, at the file's
  // start and at its end.
  const long = "y".repeat(3 * MAX_BEFORE);
  const longLine = `${long}\n${line}`;
  expect(draftWindow(longLine, 2 * MAX_BEFORE).draft).toBe(`${long}\n`);
  const lastLine = `${line.repeat(400)}${long}`;
  const end = draftWindow(lastLine, lastLine.length - 5);
  expect(end.draft).toBe(long);
  expect(end.cursor).toBe(long.length - 5);
});
