import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { antigravityItems } from "./antigravity.ts";
import type { Item } from "./entries.ts";
import { parseLines } from "./read.ts";

// The transcript of a scratch session of Antigravity CLI 1.5.16
// (docs/antigravity/E1.org): a reply, a file write, a cancelled command, a
// background command and a steer, a cancel, /compact, and a resumed turn.
const text = readFileSync(
  join(import.meta.dir, "fixtures", "antigravity", "transcript_full.jsonl"),
  "utf8",
);
const steps = text
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));

/** The items of the step with this index. */
const itemsOf = (index: number): Item[] =>
  antigravityItems(
    steps.find((s) => s.step_index === index),
    undefined,
  );

test("a prompt is the text of its user request", () => {
  expect(itemsOf(0)).toEqual([
    {
      kind: "prompt",
      text: "Reply with the single word pong.",
      absorbed: false,
      images: [],
      id: "0",
      time: "2026-11-26T00:02:11Z",
    },
  ]);
});

test("a prompt that quotes the tags ends at the last closing one", () => {
  const [prompt] = antigravityItems(
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content:
        "<USER_REQUEST>\nThe parser cuts <USER_REQUEST>x</USER_REQUEST> here.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe time.\n</ADDITIONAL_METADATA>",
    },
    undefined,
  );
  expect(prompt).toMatchObject({
    kind: "prompt",
    text: "The parser cuts <USER_REQUEST>x</USER_REQUEST> here.",
  });
});

test("a model step gives its reply and how full the context is", () => {
  expect(itemsOf(1)).toEqual([
    {
      kind: "reply",
      text: "pong\nKIWI",
      final: true,
      time: expect.any(String),
    },
    {
      kind: "usage",
      model: "gemini-3.8-flash-low",
      tokens: 9306 + 4,
      window: null,
      time: expect.any(String),
    },
  ]);
});

test("a call takes the index of the step that holds its result", () => {
  const [call] = itemsOf(3);
  expect(call).toMatchObject({
    kind: "call",
    id: "4",
    tool: "write_file",
    title: "/tmp/ama-agy-scratch/project/hello.txt",
  });
  expect(itemsOf(4)).toEqual([
    {
      kind: "result",
      id: "4",
      output: "Created file.",
      error: false,
      diff: null,
      images: [],
      time: expect.any(String),
    },
  ]);
  // A command's title is its command line, and so is its input.
  expect(itemsOf(10)[0]).toMatchObject({
    kind: "call",
    id: "11",
    title: "sleep 20 && echo done",
    input: "sleep 20 && echo done",
  });
});

test("the calls of one step take the indexes of the steps after it, in order", () => {
  const calls = antigravityItems(
    {
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "search_web", args: { query: "one" } },
        { name: "search_web", args: { query: "two" } },
      ],
    },
    undefined,
  );
  expect(calls).toMatchObject([
    { kind: "call", id: "4", title: "one" },
    { kind: "call", id: "5", title: "two" },
  ]);
});

test("a cancelled call has no result: its step never shows", () => {
  expect(itemsOf(7)[0]).toMatchObject({ kind: "call", id: "8" });
  expect(steps.some((s) => s.step_index === 8)).toBe(false);
});

test("system steps: a reminder is context, /compact a divider", () => {
  expect(itemsOf(12)).toMatchObject([{ kind: "context", label: "system" }]);
  expect(itemsOf(22)).toMatchObject([{ kind: "divider", label: "Compacted" }]);
  expect((itemsOf(22)[0] as { text: string }).text).toStartWith(
    "# Resuming from a compaction",
  );
});

test("thinking comes before the reply of its step", () => {
  const kinds = itemsOf(27).map((item) => item.kind);
  expect(kinds).toEqual(["thinking", "reply", "usage"]);
});

test("an error and a failed command", () => {
  expect(
    antigravityItems(
      {
        step_index: 5,
        source: "SYSTEM",
        type: "ERROR_MESSAGE",
        status: "DONE",
        error: "The model API is currently overloaded.",
        error_code: 429,
      },
      undefined,
    ),
  ).toMatchObject([
    {
      kind: "divider",
      label: "Error",
      text: "The model API is currently overloaded.",
    },
  ]);
  expect(
    antigravityItems(
      {
        step_index: 9,
        source: "MODEL",
        type: "RUN_COMMAND",
        status: "DONE",
        exit_code: 1,
        content:
          "Created At: x\nCompleted At: y\n\n\t\t\t\tThe command exited with code 1.\n\t\t\t\tOutput:\n\t\t\t\tama-artifact: a/0123456789abcdef A page\r\nmore\r\n",
      },
      undefined,
    ),
  ).toMatchObject([
    {
      kind: "result",
      id: "9",
      error: true,
      // The marker of ama show starts its line, as the page looks for it.
      output:
        "The command exited with code 1.\nOutput:\nama-artifact: a/0123456789abcdef A page\nmore",
    },
  ]);
});

test("the readers parse the whole file in order", () => {
  const items = parseLines(text, "antigravity");
  const prompts = items.filter((item) => item.kind === "prompt");
  expect(prompts.map((p) => (p as { text: string }).text)).toEqual([
    "Reply with the single word pong.",
    "Create a file named hello.txt in the workspace that contains the text hi.",
    "Run the shell command: rm hello.txt",
    "Run the shell command: sleep 20 && echo done. Wait for it to finish, then report its output.",
    "Also, after the command, say the word banana.",
    "Run the shell command: rm -f README.md",
    "/compact",
    "Which single word did you reply with to my very first message? Answer in one word.",
  ]);
});

test("a subagent transcript parses with its opening parent message as a prompt", () => {
  const child = readFileSync(
    join(
      import.meta.dir,
      "fixtures",
      "home",
      ".gemini",
      "antigravity-cli",
      "brain",
      "57d2eeb1-c7df-4910-8dc8-75ac75b590a8",
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    ),
    "utf8",
  );
  const items = parseLines(child, "antigravity");
  expect(items[0]).toEqual({
    kind: "prompt",
    text: "Please read note.txt in the workspace and return the secret word found inside it.",
    absorbed: false,
    images: [],
    id: "0",
    time: "2026-11-26T13:38:59Z",
  });
  expect(items.filter((i) => i.kind === "call").map((c) => c.tool)).toEqual([
    "read_file",
    "send_message",
  ]);
  expect(items.find((i) => i.kind === "reply")).toMatchObject({
    kind: "reply",
    final: true,
    text: 'I have read `note.txt` and reported the secret word ("sapphire") back to the caller.',
  });
  // Later messages or sender=system stay context, not prompts.
  const later = antigravityItems(
    {
      step_index: 36,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content:
        "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T13:39:05Z sender=57d2eeb1-c7df-4910-8dc8-75ac75b590a8 priority=MESSAGE_PRIORITY_HIGH content=hi\n</SYSTEM_MESSAGE>",
    },
    undefined,
  );
  expect(later[0]?.kind).toBe("context");
});

test("ask_question calls take their questions as title and match their GENERIC answer step", () => {
  const questionsText = readFileSync(
    join(import.meta.dir, "fixtures", "antigravity", "questions.jsonl"),
    "utf8",
  );
  const items = parseLines(questionsText, "antigravity");
  const calls = items.filter(
    (i): i is Extract<Item, { kind: "call" }> =>
      i.kind === "call" && i.tool === "ask_question",
  );
  const results = items.filter(
    (i): i is Extract<Item, { kind: "result" }> => i.kind === "result",
  );
  expect(calls.map((c) => ({ id: c.id, title: c.title }))).toEqual([
    { id: "2", title: "Which color? · Which toppings?" },
    { id: "6", title: "Which color? · Which toppings?" },
    { id: "10", title: "Pick A or B?" },
  ]);
  expect(results.map((r) => ({ id: r.id, output: r.output }))).toEqual([
    { id: "2", output: "A1: Blue\nA2: Cheese, Peppers" },
    { id: "6", output: "A1: Custom purple\nA2: Extra mushrooms" },
    { id: "10", output: "A1: User Skipped" },
  ]);
});
