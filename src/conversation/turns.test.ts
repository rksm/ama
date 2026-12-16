import { expect, test } from "bun:test";
import type { Entry, Merge } from "./entries.ts";
import type { Page } from "./read.ts";
import {
  foldTurns,
  readTurns,
  readWhole,
  sameTurns,
  splitRewinds,
  turnAt,
  type Whole,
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
    { at: 19, tokens: 100, window: null },
    { at: 20, tokens: 100, window: 1000 },
    // The next response has arrived before its token_count.
    { at: 50, tokens: 300, window: null },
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

test("a merge as a prompt is a turn, and a merge of turns sits after its turn, and what it brought is no turn", () => {
  const merge = (id: string, as: Merge["as"], at: number, text = "") => ({
    kind: "divider",
    label: "Merged from b",
    text,
    merge: {
      id,
      way: as === "history" ? "turns" : "message",
      source: { agent: "b", name: "b", harness: "claude", model: null },
      upto: 99,
      as,
    },
    time: null,
    at,
    n: 0,
    ...(as === "prompt" && { id: `p${at}` }),
  });
  const entries = [
    prompt(10, "one"),
    merge("bm-1", "history", 20),
    { ...prompt(30, "theirs"), merged: "bm-1" },
    prompt(40, "two"),
    merge("bm-2", "prompt", 50, "found teal"),
    reply(60, "noted"),
  ] as Entry[];
  const { turns, merges } = foldTurns(entries);
  expect(
    turns.map((t) => [t.prompt.text, t.prompt.id, t.replies.length]),
  ).toEqual([
    ["one", "p10", 0],
    ["two", "p40", 0],
    ["found teal", "p50", 1],
  ]);
  expect(merges.map((m) => [m.entry.at, m.after])).toEqual([
    [20, 1],
    [50, 2],
  ]);

  // A merge steered into a running turn goes on with it: Claude's absorbed
  // one, and Codex's with the turn's ID.
  const steered = [
    prompt(10, "one"),
    { ...merge("bm-3", "prompt", 20, "found"), absorbed: true, id: undefined },
    { ...merge("bm-4", "prompt", 30, "more"), id: "p10" },
    reply(40, "both"),
  ] as Entry[];
  const folded = foldTurns(steered);
  expect(folded.turns.map((t) => [t.prompt.text, t.replies.length])).toEqual([
    ["one", 1],
  ]);
  expect(folded.merges.map((m) => m.after)).toEqual([1, 1]);
  // A pending rewind can go back to before a merge as a prompt.
  const { active } = splitRewinds({ entries, usage: [] }, "p50");
  expect(active.entries.map((e) => e.at)).toEqual([10, 20, 30, 40]);
});

test("each rewind leaves the history before it, with its usage, and a pending rewind drops from its prompt", () => {
  // a, b, c, a rewind to before c, d, a rewind to before b, e, f, and a
  // rewind to before f that no turn followed yet.
  const entries = [
    prompt(10, "a"),
    prompt(20, "b"),
    prompt(30, "c"),
    { kind: "rewind", after: 25, time: null, at: 40, n: 0 },
    prompt(40, "d"),
    { kind: "rewind", after: 15, time: null, at: 50, n: 0 },
    prompt(50, "e"),
    prompt(60, "f"),
  ] as Entry[];
  const usage = [12, 22, 32, 42, 52, 62].map((at) => ({
    at,
    tokens: at,
    window: 100,
  }));
  const { active, dropped } = splitRewinds({ entries, usage }, "p60");
  const texts = (w: Whole) =>
    foldTurns(w.entries, w.usage).turns.map(
      (t) => `${t.prompt.text}${t.context?.tokens}`,
    );
  expect(texts(active)).toEqual(["a12", "e52"]);
  expect(dropped.map((d) => [d.at, d.after, texts(d.history)])).toEqual([
    [40, 25, ["a12", "b22", "c32"]],
    [50, 15, ["a12", "b22", "d42"]],
    [61, 59, ["a12", "e52", "f62"]],
  ]);
  // A pending rewind to the prompt that followed a rewind keys its line
  // apart from that rewind's.
  const again = splitRewinds({ entries: entries.slice(0, 7), usage }, "p50");
  expect(again.dropped.map((d) => d.at)).toEqual([40, 50, 51]);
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

test("readWhole keeps the first line of a stint, which the page of the stint before does not repeat", async () => {
  const pages: Record<string, Page> = {
    newest: {
      entries: [prompt(100, "after the switch")],
      before: 100,
      end: 120,
    },
    100: { entries: [prompt(10, "before")], before: null, end: 100 },
  };
  const whole = await readWhole(
    async (before) =>
      pages[before === null ? "newest" : String(before)] ?? null,
  );
  expect(whole?.entries.map((e) => e.at)).toEqual([10, 100]);
});

test("readTurns gives the turns without the prompts' images and with each reply's start only", async () => {
  const long = `  ${"x".repeat(300)}`;
  const first = `one\n${"y".repeat(300)}`;
  const page: Page = {
    entries: [
      { kind: "divider", label: "Compacted", time: null, at: 0, n: 0 },
      prompt(10, first, {
        images: [
          { mime: "image/png", bytes: 3, data: "data:image/png;base64,AAAA" },
        ],
      }),
      reply(20, long),
      prompt(30, "two"),
      { kind: "rewind", after: 20, time: null, at: 40, n: 0 },
      prompt(50, "three"),
    ] as Entry[],
    before: null,
    usage: [],
  } as unknown as Page;
  const line = await readTurns(async () => page, null);
  expect(line?.late).toBe(true);
  const [one, three] = line?.turns ?? [];
  expect(one?.prompt.text).toBe(first);
  expect(one?.prompt.kind === "prompt" && one.prompt.images).toEqual([]);
  expect(one?.replies.map((r) => r.text)).toEqual([long.slice(0, 202)]);
  expect(three?.prompt.text).toBe("three");
  expect(
    line?.dropped.map((d) => [
      d.at,
      d.after,
      d.turns.map((t) => t.prompt.text),
    ]),
  ).toEqual([[40, 20, [first, "two"]]]);
  expect(await readTurns(async () => null, null)).toBeNull();
});
