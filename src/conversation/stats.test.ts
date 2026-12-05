import { expect, test } from "bun:test";
import type { Item } from "./entries.ts";
import { parseLines } from "./read.ts";
import { emptyFold, foldTurns } from "./stats.ts";

const at = (seconds: number) =>
  new Date(Date.UTC(2026, 10, 27, 10, 0, seconds)).toISOString();

test("a turn runs from its prompt to the last line before the next prompt", () => {
  const fold = emptyFold();
  const items: Item[] = [
    { kind: "reply", text: "before any prompt", final: true, time: at(0) },
    {
      kind: "prompt",
      text: "fix it",
      absorbed: false,
      images: [],
      time: at(10),
    },
    { kind: "call", id: "1", tool: "Bash", title: "", input: "", time: at(12) },
    {
      kind: "result",
      id: "1",
      output: "",
      error: true,
      diff: null,
      images: [],
      time: at(13),
    },
    { kind: "reply", text: "trying", final: false, time: at(15) },
    { kind: "call", id: "2", tool: "Bash", title: "", input: "", time: at(16) },
    {
      kind: "divider",
      label: "API error",
      text: "API Error: Request rejected (429) · cooling down",
      time: at(20),
    },
    { kind: "reply", text: "done", final: true, time: at(40) },
    {
      kind: "prompt",
      text: "thanks",
      absorbed: false,
      images: [],
      time: at(100),
    },
    { kind: "divider", label: "Interrupted", text: "", time: at(101) },
  ];
  foldTurns(fold, items);
  expect(fold.turns).toHaveLength(2);
  expect(fold.turns[0]).toMatchObject({
    at: Date.parse(at(10)),
    took: 30,
    first: 5,
    chars: 6,
    tools: { Bash: 2 },
    failed: 1,
    errors: [429],
    interrupted: false,
  });
  expect(fold.turns[1]).toMatchObject({
    took: 1,
    first: null,
    interrupted: true,
  });
});

test("lines that repeat a model call's ID count once, with the last line's counts", () => {
  const line = (id: string, output: number, seconds: number) =>
    JSON.stringify({
      type: "assistant",
      timestamp: at(seconds),
      effort: "high",
      message: {
        id,
        model: "claude-opus-5-5",
        stop_reason: "tool_use",
        content: [{ type: "text", text: "working" }],
        usage: {
          input_tokens: 2,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 50,
          output_tokens: output,
        },
      },
    });
  const prompt = JSON.stringify({
    type: "user",
    timestamp: at(0),
    message: { role: "user", content: "go" },
  });
  const fold = emptyFold();
  // A later read goes on with the same call.
  foldTurns(fold, parseLines([prompt, line("a", 10, 1)].join("\n"), "claude"));
  foldTurns(
    fold,
    parseLines([line("a", 30, 2), line("b", 5, 3)].join("\n"), "claude"),
  );
  expect(fold.turns[0]).toMatchObject({
    model: "claude-opus-5-5",
    effort: "high",
    input: 4,
    cacheRead: 2000,
    cacheWrite: 100,
    output: 35,
    cost: null,
  });
});

test("Codex names the model in a line of its own, before the calls", () => {
  const codex = [
    {
      timestamp: at(0),
      ordinal: 0,
      type: "turn_context",
      payload: { model: "gpt-6-astra", effort: "medium" },
    },
    {
      timestamp: at(0),
      ordinal: 1,
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "UserMessage",
          id: "u",
          content: [{ type: "text", text: "hello" }],
        },
      },
    },
    {
      timestamp: at(4),
      ordinal: 2,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 60,
            output_tokens: 7,
            total_tokens: 107,
          },
          model_context_window: 1000,
        },
      },
    },
  ];
  const fold = emptyFold();
  foldTurns(
    fold,
    parseLines(codex.map((l) => JSON.stringify(l)).join("\n"), "codex"),
  );
  expect(fold.turns[0]).toMatchObject({
    model: "gpt-6-astra",
    effort: "medium",
    input: 40,
    cacheRead: 60,
    output: 7,
    took: 4,
  });
});

test("a merge of turns counts nowhere, and a merge as a prompt is a turn", () => {
  const source = {
    agent: "b",
    name: "branch",
    harness: "claude",
    model: "opus",
  };
  const prompt = (text: string, s: number): Item => ({
    kind: "prompt",
    text,
    absorbed: false,
    images: [],
    time: at(s),
  });
  const fold = emptyFold();
  foldTurns(fold, [
    prompt("first", 0),
    { kind: "reply", text: "one", final: true, time: at(5) },
    {
      kind: "divider",
      label: "Merged from branch",
      text: "",
      time: at(30),
      merge: { id: "bm-1", way: "turns", source, upto: 9, as: "history" },
    },
  ]);
  // A later read goes on inside the merge.
  foldTurns(fold, [
    prompt("merged", 30),
    { kind: "call", id: "1", tool: "Bash", title: "", input: "", time: at(31) },
    { kind: "reply", text: "merged reply", final: true, time: at(32) },
    {
      kind: "divider",
      label: "End of the merge from branch",
      text: "",
      time: at(33),
      mergeEnd: "bm-1",
    },
    {
      kind: "divider",
      label: "Merged from branch",
      text: "the branch found it",
      time: at(40),
      merge: { id: "bm-2", way: "message", source, upto: 12, as: "prompt" },
    },
    { kind: "reply", text: "noted", final: true, time: at(42) },
  ]);
  expect(fold.turns).toHaveLength(2);
  expect(fold.turns[0]).toMatchObject({ took: 5, tools: {} });
  expect(fold.turns[1]).toMatchObject({
    at: Date.parse(at(40)),
    chars: "the branch found it".length,
    first: 2,
  });
});
