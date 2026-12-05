import { expect, test } from "bun:test";
import type { Entry, Merge } from "./entries.ts";
import type { Page } from "./read.ts";
import {
  foldTurns,
  readWhole,
  sameTurns,
  splitRewinds,
  turnAt,
} from "./turns.ts";

const prompt = (at: number, text: string, more: object = {}): Entry => ({
  kind: "prompt",
  text,
  absorbed: false,
  images: [],
  id: `p${at}`,
  time: null,
  at,
  n: 0,
  ...more,
});
const reply = (at: number, text: string): Entry => ({
  kind: "reply",
  text,
  final: true,
  time: null,
  at,
  n: 0,
});

test("a turn runs from a prompt to the next, and absorbed prompts and steers go on with it", () => {
  const entries = [
    { kind: "context", label: "hook", text: "x", time: null, at: 0, n: 0 },
    prompt(10, "one"),
    reply(20, "a"),
    prompt(30, "while you work", { absorbed: true }),
    prompt(40, "steer", { id: "p10" }),
    reply(50, "b"),
    prompt(60, "two"),
  ] as Entry[];
  const { turns } = foldTurns(entries, [
    { at: 20, tokens: 100, window: 1000 },
    { at: 50, tokens: 300, window: 1000 },
  ]);
  expect(
    turns.map((t) => [t.prompt.text, t.replies.length, t.context]),
  ).toEqual([
    ["one", 2, { tokens: 300, window: 1000 }],
    ["two", 0, null],
  ]);
  expect(turnAt(entries, turns, 50)).toBe(1);
  expect(turnAt(entries, turns, 60)).toBe(2);
  expect(turnAt(entries, turns, 0)).toBeNull();
  expect(turnAt(entries, turns, 55)).toBeNull();
});

test("a merge sits after its turn, and what a merge of turns brought is no turn", () => {
  const merge: Merge = {
    id: "bm-1",
    way: "turns",
    source: { agent: "b", name: "b", harness: "claude", model: null },
    upto: 99,
    as: "history",
  };
  const entries = [
    prompt(10, "one"),
    {
      kind: "divider",
      label: "Merged from b",
      text: "",
      merge,
      time: null,
      at: 20,
      n: 0,
    },
    { ...prompt(30, "theirs"), merged: "bm-1" },
    prompt(40, "two"),
  ] as Entry[];
  const { turns, merges } = foldTurns(entries);
  expect(turns.map((t) => t.prompt.text)).toEqual(["one", "two"]);
  expect(merges.map((m) => [m.entry.at, m.after])).toEqual([[20, 1]]);
});

test("a rewind's dropped entries make a part, and a pending rewind drops from its prompt", () => {
  const entries = [
    prompt(10, "one"),
    prompt(20, "dropped"),
    reply(30, "x"),
    { kind: "rewind", after: 15, time: null, at: 40, n: 0 },
    prompt(40, "again"),
    prompt(50, "pending"),
  ] as Entry[];
  const { active, dropped } = splitRewinds(entries, "p50");
  expect(active.map((e) => e.at)).toEqual([10, 40]);
  expect(
    dropped.map((d) => [d.at, d.after, d.entries.map((e) => e.at)]),
  ).toEqual([
    [40, 15, [20, 30]],
    [50, 49, [50]],
  ]);
});

test("sameTurns counts the leading turns whose prompts read the same, up to the most", () => {
  const turns = (...texts: string[]) =>
    foldTurns(texts.map((t, i) => prompt(i * 10, t))).turns;
  expect(sameTurns(turns("a", "b", "c"), turns("a", "b ", "c"), 2)).toBe(2);
  expect(sameTurns(turns("a", "b", "c"), turns("a", "x", "c"), 3)).toBe(1);
  expect(sameTurns(turns("a"), turns("a", "b"), 5)).toBe(1);
});

test("readWhole reads every page back to the start, the older page's line at the cursor winning", async () => {
  const pages: Record<string, Page> = {
    newest: {
      entries: [reply(100, "newer parse"), reply(110, "z")],
      usage: [{ at: 110, tokens: 2, window: 9 }],
      before: 100,
      end: 120,
    },
    100: {
      entries: [prompt(10, "one"), reply(100, "older parse")],
      usage: [{ at: 10, tokens: 1, window: 9 }],
      before: null,
      end: 100,
    },
  };
  const whole = await readWhole(
    async (before) =>
      pages[before === null ? "newest" : String(before)] ?? null,
  );
  expect(
    whole?.entries.map((e) => (e.kind === "reply" ? e.text : e.kind)),
  ).toEqual(["prompt", "older parse", "z"]);
  expect(whole?.usage.map((u) => u.at)).toEqual([10, 110]);
  expect(await readWhole(async () => null)).toBeNull();
});
