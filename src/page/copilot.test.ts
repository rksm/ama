import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import { DEFAULT_COMPLETION } from "./completion.ts";
import {
  documentBefore,
  follow,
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

test("A pause asks only at the end of the text, white space aside, unless copilot-inside-text holds", () => {
  expect(pauseAsks("Say", 3, false)).toBe(true);
  expect(pauseAsks("Say \n  ", 3, false)).toBe(true);
  expect(pauseAsks("Say it", 3, false)).toBe(false);
  expect(pauseAsks("Say it", 3, true)).toBe(true);
  expect(pauseAsks("", 0, true)).toBe(false);
});
