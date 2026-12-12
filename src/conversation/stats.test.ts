import { expect, test } from "bun:test";
import type { Item } from "./entries.ts";
import { parseLines } from "./read.ts";
import { emptyFold, foldTurns, type TurnLine } from "./stats.ts";

/** Each item on a line of its own. */
const byLine = (items: Item[]): TurnLine[] =>
  items.map((item, at) => ({ at, items: [item] }));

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
  foldTurns(fold, byLine(items));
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
  foldTurns(
    fold,
    byLine(parseLines([prompt, line("a", 10, 1)].join("\n"), "claude")),
  );
  foldTurns(
    fold,
    byLine(
      parseLines([line("a", 30, 2), line("b", 5, 3)].join("\n"), "claude"),
    ),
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
    byLine(parseLines(codex.map((l) => JSON.stringify(l)).join("\n"), "codex")),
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

test("Codex bills one response under its own model when its count repeats after a new turn context", () => {
  const usage = {
    input_tokens: 100,
    cached_input_tokens: 60,
    cache_write_input_tokens: 30,
    output_tokens: 7,
    total_tokens: 107,
  };
  const total = { total_tokens: 107 };
  const record = {
    timestamp: at(1),
    type: "token_usage_record",
    payload: { model: "gpt-6-astra", usage, thread_token_usage: total },
  };
  const count = {
    timestamp: at(2),
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { last_token_usage: usage, total_token_usage: total },
    },
  };
  const fold = emptyFold();
  const expected = {
    model: "gpt-6-astra",
    effort: null,
    input: 10,
    cacheRead: 60,
    cacheWrite: 30,
    output: 7,
  };
  foldTurns(fold, byLine(parseLines(JSON.stringify(record), "codex")), true);
  expect(fold.turns).toMatchObject([expected]);
  const context = JSON.stringify({
    type: "turn_context",
    payload: { model: "gpt-6-luna", effort: "high" },
  });
  const repeated = JSON.stringify(count);
  foldTurns(
    fold,
    byLine(parseLines([context, repeated, repeated].join("\n"), "codex")),
  );
  expect(fold.turns).toMatchObject([expected]);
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
  foldTurns(
    fold,
    byLine([
      prompt("first", 0),
      { kind: "reply", text: "one", final: true, time: at(5) },
      {
        kind: "divider",
        label: "Merged from branch",
        text: "",
        time: at(30),
        merge: { id: "bm-1", way: "turns", source, upto: 9, as: "history" },
      },
    ]),
  );
  // A later read goes on inside the merge.
  foldTurns(
    fold,
    byLine([
      prompt("merged", 30),
      {
        kind: "call",
        id: "1",
        tool: "Bash",
        title: "",
        input: "",
        time: at(31),
      },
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
    ]),
  );
  expect(fold.turns).toHaveLength(2);
  expect(fold.turns[0]).toMatchObject({ took: 5, tools: {} });
  expect(fold.turns[1]).toMatchObject({
    at: Date.parse(at(40)),
    chars: "the branch found it".length,
    first: 2,
  });
});

test("late Pi spend adds cost without stretching took or overwriting model, and abandoned branches count", () => {
  const fold = emptyFold();
  const piLines = [
    // Spend before the first prompt is dropped cleanly.
    {
      type: "usage",
      id: "u0",
      parentId: null,
      timestamp: at(0),
      usage: {
        input: 50,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { total: 0.001 },
      },
    },
    {
      type: "message",
      id: "p1",
      parentId: "u0",
      timestamp: at(10),
      message: { role: "user", content: "first" },
    },
    {
      type: "message",
      id: "a1",
      parentId: "p1",
      timestamp: at(14),
      message: {
        role: "assistant",
        provider: "openrouter",
        model: "z-ai/glm-5.3-flash",
        content: [{ type: "text", text: "done" }],
        usage: {
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 120,
          cost: { total: 0.002 },
        },
      },
    },
    // Idle cache warming 20 minutes later adds spend without stretching `took`.
    {
      type: "usage",
      id: "u1",
      parentId: "a1",
      timestamp: at(1210),
      kind: "cache_warm",
      provider: "openrouter",
      model: "other/helper",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 400,
        cacheWrite: 0,
        cost: { total: 0.0005 },
      },
    },
    // Rewind to a new branch from u0: the abandoned branch above still counts.
    {
      type: "message",
      id: "p2",
      parentId: "u0",
      timestamp: at(1300),
      message: { role: "user", content: "second" },
    },
    {
      type: "message",
      id: "a2",
      parentId: "p2",
      timestamp: at(1303),
      message: {
        role: "assistant",
        provider: "openrouter",
        model: "z-ai/glm-5.3-flash",
        content: [{ type: "text", text: "again" }],
        usage: {
          input: 80,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 90,
          cost: { total: 0.001 },
        },
      },
    },
  ];
  foldTurns(
    fold,
    byLine(parseLines(piLines.map((l) => JSON.stringify(l)).join("\n"), "pi")),
  );
  expect(fold.turns).toHaveLength(2);
  expect(fold.turns[0]).toMatchObject({
    took: 4,
    model: "z-ai/glm-5.3-flash",
    input: 100,
    cacheRead: 400,
    output: 20,
  });
  expect(fold.turns[0]?.cost).toBeCloseTo(0.0025, 6);
  expect(fold.turns[1]).toMatchObject({
    took: 3,
    model: "z-ai/glm-5.3-flash",
    cost: 0.001,
  });
});

test("each model call that missed the cache counts to its turn, with its cause", () => {
  const prompt = (seconds: number, branchStart?: string): Item => ({
    kind: "prompt",
    text: "go on",
    absorbed: false,
    images: [],
    time: at(seconds),
    ...(branchStart !== undefined && { branchStart }),
  });
  const call = (
    seconds: number,
    cacheRead: number,
    cacheWrite: number,
    life?: number,
    id?: string,
  ): Item => ({
    kind: "usage",
    tokens: 0,
    window: null,
    model: null,
    spent: {
      ...(id !== undefined && { id }),
      input: 10,
      cacheRead,
      cacheWrite,
      output: 100,
      ...(life !== undefined && { life }),
    },
    time: at(seconds),
  });
  const fold = emptyFold();
  foldTurns(
    fold,
    byLine([
      // The history that a fork copied: the cache lives an hour.
      prompt(0),
      call(1, 0, 50_000, 3600),
      call(2, 50_000, 2_000),
      // The branch's first call wrote it all again.
      prompt(600, "<branch-start>"),
      call(601, 0, 52_000),
      // Within the hour, a miss has no cause that the rule knows.
      call(602, 40_000, 12_000, undefined, "total 52110"),
      // Codex at times writes a call's count twice, with the same ID: one call.
      call(602, 40_000, 12_000, undefined, "total 52110"),
      // After a pause longer than the cache's life.
      prompt(5000),
      call(5001, 0, 53_000),
    ]),
  );
  expect(fold.turns.map((t) => t.misses)).toEqual([
    [],
    [
      { cause: "branch", lost: 52_010, wrote: true },
      { cause: "unexplained", lost: 12_010, wrote: true },
    ],
    [{ cause: "pause", lost: 52_010, wrote: true }],
  ]);
  // A read goes on with the call before it.
  foldTurns(fold, byLine([call(5002, 0, 53_200)]));
  expect(fold.turns.at(-1)?.misses).toHaveLength(2);
});

test("two calls with equal counts and different IDs both count", () => {
  const call = (seconds: number, id: string): Item => ({
    kind: "usage",
    tokens: 0,
    window: null,
    model: null,
    spent: { id, input: 10, cacheRead: 0, cacheWrite: 50_000, output: 100 },
    time: at(seconds),
  });
  const fold = emptyFold();
  foldTurns(
    fold,
    byLine([
      {
        kind: "prompt",
        text: "go",
        absorbed: false,
        images: [],
        time: at(0),
      },
      call(1, "total 50110"),
      // The same counts after a pause longer than the cache's life: a call of
      // its own, which wrote it all again.
      call(1000, "total 100220"),
    ]),
  );
  expect(fold.turns[0]).toMatchObject({ input: 20, cacheWrite: 100_000 });
  expect(fold.turns[0]?.misses).toEqual([
    { cause: "pause", lost: 50_010, wrote: true },
  ]);
});

test("a miss keeps its call's model, also where the turn changes model later", () => {
  const call = (seconds: number, model: string, cacheRead: number): Item => ({
    kind: "usage",
    tokens: 0,
    window: null,
    model: null,
    spent: {
      model,
      input: seconds,
      cacheRead,
      cacheWrite: 50_000,
      output: 100,
    },
    time: at(seconds),
  });
  const fold = emptyFold();
  foldTurns(
    fold,
    byLine([
      { kind: "prompt", text: "go", absorbed: false, images: [], time: at(0) },
      call(1, "claude-opus-5-5", 0),
      // Ten minutes later, past the cache's 5 minutes.
      call(601, "claude-opus-5-5", 0),
      call(602, "claude-haiku-5-5", 50_000),
    ]),
  );
  expect(fold.turns[0]?.model).toBe("claude-haiku-5-5");
  expect(fold.turns[0]?.misses).toEqual([
    { cause: "pause", lost: 50_001, wrote: true, model: "claude-opus-5-5" },
  ]);
});

test("foldTurns extracts shell commands from Bash, shell, run_command, and legacy exec", () => {
  const fold = emptyFold();
  foldTurns(
    fold,
    byLine([
      {
        kind: "prompt",
        text: "check it",
        absorbed: false,
        images: [],
        time: at(0),
      },
      {
        kind: "call",
        id: "1",
        tool: "Bash",
        title: "git status",
        input: "cd /repo && git status --short && rg foo src/",
        time: at(1),
      },
      {
        kind: "call",
        id: "2",
        tool: "shell",
        title: "git status",
        input: "# in /repo\ngit status",
        time: at(2),
      },
      {
        kind: "call",
        id: "3",
        tool: "exec",
        title: "repeated",
        input: 'await tools.exec_command({cmd: "git status"})',
        repeated: true,
        time: at(3),
      },
      {
        kind: "call",
        id: "4",
        tool: "exec",
        title: "legacy",
        input: 'await tools.exec_command({cmd: "ls src"})',
        time: at(4),
      },
      {
        kind: "call",
        id: "5",
        tool: "Read",
        title: "src/a.ts",
        input: "src/a.ts",
        time: at(5),
      },
    ]),
  );
  expect(fold.turns[0]?.commands).toEqual({
    "git status": 2,
    rg: 1,
    ls: 1,
  });
});
