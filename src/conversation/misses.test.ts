import { expect, test } from "bun:test";
import type { Item } from "./entries.ts";
import { missDividers, noCalls } from "./misses.ts";
import { parseLines } from "./read.ts";
import { emptyFold, foldTurns, type TurnLine } from "./stats.ts";

/** Each item on a line of its own. */
const byLine = (items: Item[]): TurnLine[] =>
  items.map((item, at) => ({ at, items: [item] }));

const at = (minute: number) =>
  new Date(Date.UTC(2026, 11, 5, 20, minute)).toISOString();

function usage(
  minute: number,
  prompt: number,
  read: number,
  more: { id?: string; life?: number; model?: string; write?: number } = {},
): Item {
  const write = more.write ?? 0;
  return {
    kind: "usage",
    tokens: prompt,
    window: null,
    model: null,
    spent: {
      ...(more.id && { id: more.id }),
      ...(more.model && { model: more.model }),
      ...(more.life && { life: more.life }),
      input: prompt - read - write,
      cacheRead: read,
      cacheWrite: write,
      output: 10,
    },
    time: at(minute),
  };
}
const reply = (minute: number): Item => ({
  kind: "reply",
  text: "ok",
  final: true,
  time: at(minute),
});

test("a pause past the life that the last call named is a miss at the call's line", () => {
  const calls = noCalls();
  missDividers(calls, 0, [
    reply(0),
    usage(0, 100_000, 0, { id: "m1", life: 300, model: "claude-opus-5-5" }),
  ]);
  // The second line of the same message repeats its counts: no second call.
  missDividers(calls, 10, [
    reply(0),
    usage(0, 100_000, 0, { id: "m1", life: 300 }),
  ]);
  expect(
    missDividers(calls, 20, [
      reply(48),
      usage(48, 120_000, 0, {
        id: "m2",
        write: 120_000,
        model: "claude-opus-5-5",
      }),
    ]),
  ).toEqual([
    {
      kind: "divider",
      label: "Cache miss",
      text: "",
      miss: {
        lost: 100_000,
        cause: "pause",
        gap: 48 * 60,
        life: 300,
        model: "claude-opus-5-5",
        wrote: true,
      },
      time: at(48),
      at: 20,
      n: -1,
    },
  ]);
  // The repeated line of the miss's call is no call of its own.
  expect(
    missDividers(calls, 30, [usage(48, 120_000, 0, { id: "m2" })]),
  ).toEqual([]);
});

test("Codex's divider goes to its call's first output, with the model of its turn", () => {
  const calls = noCalls();
  missDividers(calls, 0, [usage(0, 50_000, 0)]);
  missDividers(calls, 10, [
    { kind: "model", model: "gpt-6.2-sol", effort: null, time: at(1) },
  ]);
  missDividers(calls, 20, [
    { kind: "prompt", text: "go", absorbed: false, images: [], time: at(1) },
  ]);
  missDividers(calls, 30, [{ kind: "thinking", text: "hm", time: at(1) }]);
  missDividers(calls, 40, [reply(1)]);
  const [divider] = missDividers(calls, 50, [usage(1, 52_000, 2_000)]);
  expect(divider).toMatchObject({
    at: 30,
    miss: { cause: "unexplained", lost: 48_000, model: "gpt-6.2-sol" },
  });
});

test("a branch's first call misses at the branch's start; a shrunk prompt is none", () => {
  const calls = noCalls();
  missDividers(calls, 0, [usage(0, 80_000, 79_000, { life: 3600 })]);
  missDividers(calls, 10, [
    {
      kind: "prompt",
      text: "next",
      absorbed: false,
      images: [],
      branchStart: "<branch-start …>",
      time: at(12),
    },
  ]);
  const [divider] = missDividers(calls, 20, [usage(12, 81_000, 0)]);
  expect(divider?.kind === "divider" && divider.miss).toMatchObject({
    cause: "branch",
    gap: 720,
    life: 3600,
  });
  // A compaction: the prompt shrank, so nothing was lost.
  expect(missDividers(calls, 30, [usage(90, 20_000, 0)])).toEqual([]);
  // Within the life that the conversation named, a miss has no cause.
  expect(missDividers(calls, 40, [usage(91, 30_000, 0)])).toMatchObject([
    { miss: { cause: "unexplained", life: 3600 } },
  ]);
});

test("Codex counts and model-less responses inherit the turn's cache lifetime", () => {
  const context = (model: string) => ({
    type: "turn_context",
    payload: { model },
  });
  const tokens = { input_tokens: 10_000, total_tokens: 10_000 };
  const count = (minute: number) => ({
    timestamp: at(minute),
    type: "event_msg",
    payload: { type: "token_count", info: { last_token_usage: tokens } },
  });
  const lines = [
    context("gpt-6.3-astra"),
    count(0),
    {
      timestamp: at(10),
      type: "token_usage_record",
      payload: { usage: tokens },
    },
    context("gpt-7-astra"),
    count(20),
    count(30),
  ];
  const items = parseLines(
    lines.map((line) => JSON.stringify(line)).join("\n"),
    "codex",
  );
  const calls = noCalls();
  // The call before the switch still had Astra's two-hour lifetime.
  expect(missDividers(calls, 0, items)).toMatchObject([
    { miss: { cause: "unexplained", life: 7200 } },
    { miss: { cause: "unexplained", life: 7200 } },
    { miss: { cause: "pause", life: null } },
  ]);
  expect(calls.life).toBeNull();
  const fold = emptyFold();
  foldTurns(fold, byLine(items), true);
  expect(fold.turns[0]?.misses.map((miss) => miss.cause)).toEqual([
    "unexplained",
    "unexplained",
    "pause",
  ]);
});

test("a Codex response on an unmeasured model clears the previous estimate", () => {
  const record = (minute: number, model: string) =>
    JSON.stringify({
      timestamp: at(minute),
      type: "token_usage_record",
      payload: { model, usage: { input_tokens: 10_000, total_tokens: 10_000 } },
    });
  const calls = noCalls();
  const lines = [record(0, "gpt-6.3-astra"), record(10, "gpt-7-astra")];
  expect(
    missDividers(calls, 0, parseLines(lines.join("\n"), "codex")),
  ).toMatchObject([{ miss: { cause: "unexplained", life: 7200 } }]);
  expect(calls.life).toBeNull();
  expect(missDividers(calls, 1, [usage(20, 10_000, 0)])).toMatchObject([
    { miss: { cause: "pause", life: null } },
  ]);
});

test("Codex keeps the response's cache life and prompt size when its count repeats", () => {
  const tokens = {
    input_tokens: 10_000,
    cached_input_tokens: 2_000,
    cache_write_input_tokens: 3_000,
    output_tokens: 10,
    total_tokens: 10_010,
  };
  const total = { total_tokens: 10_010 };
  const record = {
    timestamp: at(0),
    type: "token_usage_record",
    payload: { model: "gpt-6-astra", usage: tokens, thread_token_usage: total },
  };
  const count = {
    timestamp: at(1),
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { last_token_usage: tokens, total_token_usage: total },
    },
  };
  const calls = noCalls();
  const items = parseLines(
    [record, count, count].map((l) => JSON.stringify(l)).join("\n"),
    "codex",
  );
  expect(missDividers(calls, 0, items)).toEqual([]);
  expect(calls.last).toMatchObject({ prompt: 10_000, life: 7200 });
  // Past the default five minutes but within Astra's two hours.
  expect(missDividers(calls, 1, [usage(10, 14_000, 8_000)])).toMatchObject([
    { miss: { cause: "unexplained", gap: 600, life: 7200, lost: 2_000 } },
  ]);
});

test("a Codex call that its rollout repeats counts once, and a context update counts nowhere", () => {
  let total = 0;
  const tokenCount = (minute: number, input: number, cached: number) => {
    total += input + 10;
    return {
      timestamp: at(minute),
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { total_tokens: total },
          last_token_usage: {
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: 10,
            total_tokens: input + 10,
          },
        },
      },
    };
  };
  const repeat = (line: ReturnType<typeof tokenCount>) => ({
    ...line,
    timestamp: at(3),
  });
  const second = tokenCount(2, 12_000, 10_000);
  // After a compaction, the context's new size: nothing billed, and the
  // thread's total of the call before.
  const compacted = {
    ...second,
    timestamp: at(4),
    payload: {
      type: "token_count",
      info: {
        total_token_usage: { total_tokens: total },
        last_token_usage: {
          input_tokens: 0,
          cached_input_tokens: 0,
          output_tokens: 0,
          total_tokens: 3_000,
        },
      },
    },
  };
  const items = parseLines(
    [
      {
        timestamp: at(0),
        type: "event_msg",
        payload: { type: "user_message", message: "go" },
      },
      tokenCount(1, 10_000, 0),
      second,
      // Codex writes the second call's count again, with its total.
      repeat(second),
      compacted,
    ]
      .map((l) => JSON.stringify(l))
      .join("\n"),
    "codex",
  );
  const calls = noCalls();
  expect(missDividers(calls, 0, items)).toEqual([]);
  const fold = emptyFold();
  foldTurns(fold, byLine(items));
  expect(fold.turns[0]).toMatchObject({ input: 12_000, cacheRead: 10_000 });
  expect(fold.turns[0]?.misses).toEqual([]);
});

test("after a rewind, the next call compares with nothing, and the life holds", () => {
  const calls = noCalls();
  // The first call asks for a cache of an hour.
  missDividers(calls, 0, [usage(0, 40_000, 0, { life: 3600, write: 40_000 })]);
  missDividers(calls, 10, [usage(1, 130_000, 40_000)]);
  missDividers(calls, 20, [{ kind: "rewind", after: 0, time: at(2) }]);
  expect(missDividers(calls, 30, [usage(2, 55_000, 0)])).toEqual([]);
  // Ten minutes later, within the hour, a call reads nothing: no pause.
  expect(missDividers(calls, 40, [usage(12, 60_000, 0)])).toMatchObject([
    { miss: { cause: "unexplained", life: 3600, lost: 55_000 } },
  ]);
});
