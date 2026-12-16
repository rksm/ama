import { expect, test } from "bun:test";
import type { Entry, Merge } from "./entries.ts";
import type { Page } from "./read.ts";
import {
  applyTurnsDelta,
  foldTurns,
  type LineTurns,
  readTurns,
  readWhole,
  sameTurns,
  splitRewinds,
  turnAt,
  turnsSince,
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

const lineFrom = async (
  entries: Entry[],
  usage: { at: number; tokens: number; window: number | null }[] = [],
  pending: string | null = null,
): Promise<LineTurns> => {
  const line = await readTurns(
    async () => ({ entries, usage, before: null, end: 1000 }),
    pending,
  );
  if (!line) throw new Error("expected line");
  return line;
};

/** Round-trip a value through JSON as `ama agent query` sends it over stdout. */
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

test("turnsSince sends only the tail when a member grows, and merges to the whole read", async () => {
  const base: Entry[] = [
    prompt(10, "one"),
    reply(20, "r1"),
    prompt(30, "two"),
    reply(40, "r2a"),
  ];
  const initial = await lineFrom(base, [{ at: 20, tokens: 100, window: 1000 }]);
  // Server holds nothing -> whole line.
  const firstDelta = wire(turnsSince(initial, null));
  expect(firstDelta.from).toBe(0);
  expect(firstDelta.turns).toHaveLength(2);
  expect(firstDelta.merges).toEqual([]);
  expect(firstDelta.late).toBe(false);
  expect(firstDelta.dropped).toEqual([]);
  let kept = applyTurnsDelta(null, firstDelta);
  expect(kept.turns).toEqual(wire(initial));

  // New reply and context in the last turn -> only index 1 crosses, no merges/late/dropped.
  const grownReply = await lineFrom(
    [...base, reply(50, "r2b")],
    [
      { at: 20, tokens: 100, window: 1000 },
      { at: 50, tokens: 250, window: 1000 },
    ],
  );
  const replyDelta = wire(turnsSince(grownReply, kept.digests.have));
  expect(replyDelta.from).toBe(1);
  expect(replyDelta.turns).toHaveLength(1);
  expect(replyDelta.merges).toBeUndefined();
  expect(replyDelta.late).toBeUndefined();
  expect(replyDelta.dropped).toBeUndefined();
  kept = applyTurnsDelta(kept, replyDelta);
  expect(kept.turns).toEqual(wire(grownReply));

  // Two more turns arrive -> turns from index 1 on cross; prefix digests match a fresh read.
  const grownTurns = await lineFrom(
    [
      ...base,
      reply(50, "r2b"),
      prompt(60, "three"),
      reply(70, "r3"),
      prompt(80, "four"),
    ],
    [
      { at: 20, tokens: 100, window: 1000 },
      { at: 50, tokens: 250, window: 1000 },
      { at: 70, tokens: 400, window: 1000 },
    ],
  );
  const turnsDelta = wire(turnsSince(grownTurns, kept.digests.have));
  expect(turnsDelta.from).toBe(1);
  expect(turnsDelta.turns.map((t) => t.prompt.text)).toEqual([
    "two",
    "three",
    "four",
  ]);
  expect(turnsDelta.merges).toBeUndefined();
  expect(turnsDelta.late).toBeUndefined();
  expect(turnsDelta.dropped).toBeUndefined();
  kept = applyTurnsDelta(kept, turnsDelta);
  expect(kept.turns).toEqual(wire(grownTurns));
  // Incremental digests equal digests computed from scratch.
  const freshKept = applyTurnsDelta(null, wire(turnsSince(grownTurns, null)));
  expect(kept.digests).toEqual(freshKept.digests);
});

test("turnsSince sends changed merges, late, or dropped, and a whole line when earlier turns or count shrink", async () => {
  const mergeDivider = (id: string, at: number): Entry => ({
    kind: "divider",
    label: "Merged from b",
    text: "",
    merge: {
      id,
      way: "turns",
      source: { agent: "b", name: "b", harness: "claude", model: null },
      upto: 99,
      as: "history",
    },
    time: null,
    at,
    n: 0,
  });

  const entries: Entry[] = [
    prompt(10, "one"),
    reply(20, "r1"),
    prompt(30, "two"),
    reply(40, "r2"),
    prompt(50, "three"),
  ];
  const initial = await lineFrom(entries);
  const kept = applyTurnsDelta(null, wire(turnsSince(initial, null)));

  // A merge adds a merge entry after the last turn -> tail + merges only.
  const withMerge = await lineFrom([...entries, mergeDivider("bm-1", 60)]);
  const mergeDelta = wire(turnsSince(withMerge, kept.digests.have));
  expect(mergeDelta.from).toBe(2);
  expect(mergeDelta.merges).toHaveLength(1);
  expect(mergeDelta.late).toBeUndefined();
  expect(mergeDelta.dropped).toBeUndefined();
  expect(applyTurnsDelta(kept, mergeDelta).turns).toEqual(wire(withMerge));

  // A `late` compaction entry changes only `late` when earlier turns match -> tail + late.
  const withLate: LineTurns = { ...initial, late: true };
  const lateDelta = wire(turnsSince(withLate, kept.digests.have));
  expect(lateDelta.from).toBe(2);
  expect(lateDelta.late).toBe(true);
  expect(lateDelta.merges).toBeUndefined();
  expect(lateDelta.dropped).toBeUndefined();
  expect(applyTurnsDelta(kept, lateDelta).turns).toEqual(wire(withLate));

  // A rewind that drops only the last turn and replaces it changes `dropped` while earlier turns match.
  const rewoundLast = await lineFrom([
    ...entries,
    { kind: "rewind", after: 40, time: null, at: 60, n: 0 },
    prompt(70, "three-b"),
  ]);
  const droppedDelta = wire(turnsSince(rewoundLast, kept.digests.have));
  expect(droppedDelta.from).toBe(2);
  expect(droppedDelta.turns.map((t) => t.prompt.text)).toEqual(["three-b"]);
  expect(droppedDelta.dropped).toHaveLength(1);
  expect(droppedDelta.merges).toBeUndefined();
  expect(droppedDelta.late).toBeUndefined();
  expect(applyTurnsDelta(kept, droppedDelta).turns).toEqual(wire(rewoundLast));

  // A rewind that drops earlier turns (more held turns than machine now has) -> whole line.
  const rewoundFewer = await lineFrom(entries, [], "p30");
  expect(rewoundFewer.turns).toHaveLength(1);
  const fewerDelta = wire(turnsSince(rewoundFewer, kept.digests.have));
  expect(fewerDelta.from).toBe(0);
  expect(fewerDelta.turns).toHaveLength(1);
  expect(fewerDelta.dropped).toHaveLength(1);
  expect(fewerDelta.merges).toEqual([]);
  expect(fewerDelta.late).toBe(false);
  expect(applyTurnsDelta(kept, fewerDelta).turns).toEqual(wire(rewoundFewer));

  // A rewind that drops an earlier turn and then regrows to the same count -> digest differs -> whole line.
  const rewoundRegrown = await lineFrom([
    ...entries,
    { kind: "rewind", after: 20, time: null, at: 60, n: 0 },
    prompt(70, "two-b"),
    prompt(80, "three-b"),
  ]);
  expect(rewoundRegrown.turns).toHaveLength(3);
  const regrownDelta = wire(turnsSince(rewoundRegrown, kept.digests.have));
  expect(regrownDelta.from).toBe(0);
  expect(regrownDelta.turns.map((t) => t.prompt.text)).toEqual([
    "one",
    "two-b",
    "three-b",
  ]);
  expect(regrownDelta.dropped).toHaveLength(1);
  expect(applyTurnsDelta(kept, regrownDelta).turns).toEqual(
    wire(rewoundRegrown),
  );
});

test("turnsSince handles copies (fork or edit), single-turn lines, and zero held turns", async () => {
  const original = await lineFrom([
    prompt(10, "one"),
    reply(20, "r1"),
    prompt(30, "two"),
    reply(40, "r2"),
    prompt(50, "three"),
  ]);
  const kept = applyTurnsDelta(null, wire(turnsSince(original, null)));

  // Copy edited at an earlier turn -> digest differs -> whole line.
  const editedEarlier = await lineFrom([
    prompt(10, "one"),
    reply(20, "r1"),
    prompt(30, "TWO"),
    reply(40, "r2"),
    prompt(50, "three"),
  ]);
  const editDelta = wire(turnsSince(editedEarlier, kept.digests.have));
  expect(editDelta.from).toBe(0);
  expect(applyTurnsDelta(kept, editDelta).turns).toEqual(wire(editedEarlier));

  // Copy sharing identical earlier turns (same offsets/content) with changed tail -> tail only.
  const forkedTail = await lineFrom([
    prompt(10, "one"),
    reply(20, "r1"),
    prompt(30, "two"),
    reply(40, "r2"),
    prompt(50, "three-fork"),
    prompt(60, "four-fork"),
  ]);
  const forkDelta = wire(turnsSince(forkedTail, kept.digests.have));
  expect(forkDelta.from).toBe(2);
  expect(forkDelta.turns.map((t) => t.prompt.text)).toEqual([
    "three-fork",
    "four-fork",
  ]);
  expect(applyTurnsDelta(kept, forkDelta).turns).toEqual(wire(forkedTail));

  // Single-turn line with `late: true` growing a second turn keeps `late` without resending it.
  const single = await lineFrom([
    { kind: "divider", label: "Compacted", text: "", time: null, at: 0, n: 0 },
    prompt(10, "one"),
  ]);
  const keptSingle = applyTurnsDelta(null, wire(turnsSince(single, null)));
  const singleGrown = await lineFrom([
    { kind: "divider", label: "Compacted", text: "", time: null, at: 0, n: 0 },
    prompt(10, "one"),
    reply(20, "r1"),
    prompt(30, "two"),
  ]);
  const singleDelta = wire(turnsSince(singleGrown, keptSingle.digests.have));
  expect(singleDelta.from).toBe(0);
  expect(singleDelta.late).toBeUndefined();
  expect(applyTurnsDelta(keptSingle, singleDelta).turns).toEqual(
    wire(singleGrown),
  );

  // Zero held turns -> whole line.
  const empty = await lineFrom([]);
  const keptEmpty = applyTurnsDelta(null, wire(turnsSince(empty, null)));
  const fromEmpty = wire(turnsSince(single, keptEmpty.digests.have));
  expect(fromEmpty.from).toBe(0);
  expect(fromEmpty.late).toBe(true);
  expect(applyTurnsDelta(keptEmpty, fromEmpty).turns).toEqual(wire(single));
});
