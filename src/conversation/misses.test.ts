import { expect, test } from "bun:test";
import type { Item } from "./entries.ts";
import { missDividers, noCalls } from "./misses.ts";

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
