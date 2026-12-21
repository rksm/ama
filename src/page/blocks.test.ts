import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import {
  type Block,
  blocks,
  copyText,
  countLabel,
  dropped,
  entriesOf,
  localRewind,
  pendingRewindPrompt,
  type RunBlock,
  rewindLabel,
  runLabel,
} from "./blocks.ts";

// Each entry sits on its own transcript line, after the ones made before it.
let lastAt = 0;
function place() {
  lastAt += 100;
  return { at: lastAt, n: 0, time: null };
}
const prompt = (): Entry => ({
  ...place(),
  kind: "prompt",
  text: "Do it",
  absorbed: false,
  images: [],
});
const reply = (): Entry => ({
  ...place(),
  kind: "reply",
  text: "Done",
  final: true,
});
const thinking = (): Entry => ({ ...place(), kind: "thinking", text: "Hmm" });
const call = (id: string, tool = "Bash"): Entry => ({
  ...place(),
  kind: "call",
  id,
  tool,
  title: id,
  input: id,
});
const result = (id: string, error = false): Entry => ({
  ...place(),
  kind: "result",
  id,
  output: "ok",
  error,
  diff: null,
  images: [],
});

/** Each block as a short string, such as "prompt" or "run(a b)". */
function shape(list: Block[]): string[] {
  const one = (block: Block): string =>
    "items" in block
      ? `${block.kind}(${block.items.map(one).join(" ")})`
      : block.kind === "call"
        ? `${block.call ? "" : "?"}${block.id}${block.result ? "" : "…"}`
        : block.kind === "artifact"
          ? `artifact ${block.artifact.id}`
          : block.entry.kind;
  return list.map(one);
}

test("rewinds fold once, including older entries loaded later and same-line prompts", () => {
  const kept = prompt();
  const dropped = [prompt(), call("dropped"), result("dropped"), reply()];
  const rewind: Entry = { ...place(), kind: "rewind", after: kept.at };
  const next = { ...prompt(), at: rewind.at, n: 1 };
  const entries = [kept, ...dropped, rewind, next];
  expect(shape(blocks(entries))).toEqual([
    "prompt",
    "rewind(prompt dropped reply)",
    "prompt",
  ]);
  const fold = blocks(entries)[1];
  if (fold?.kind !== "rewind") throw new Error("missing rewind block");
  expect(rewindLabel(fold)).toBe(
    "Rewound · 1 prompt, 1 reply, 1 tool call · not in the agent's context",
  );
  expect(copyText(entriesOf(fold))).toBe(
    "Do it\n\nBash: dropped\n\nok\n\nDone",
  );
  expect(shape(blocks(entries.slice(3)))).toEqual([
    "rewind(?dropped reply)",
    "prompt",
  ]);
  const second: Entry = { ...place(), kind: "rewind", after: kept.at - 1 };
  expect(shape(blocks([...entries, second]))).toEqual([
    "rewind(prompt prompt dropped reply prompt)",
  ]);
});

test("a return to an abandoned branch skips the earlier rewind", () => {
  const a = prompt();
  const b = reply();
  const away: Entry = { ...place(), kind: "rewind", after: -1 };
  const c = prompt();
  const back: Entry = { ...place(), kind: "rewind", after: b.at };
  const d = { ...prompt(), at: back.at, n: 1 };
  expect(shape(blocks([a, b, away, c, back, d]))).toEqual([
    "prompt",
    "reply",
    "rewind(prompt)",
    "prompt",
  ]);
  // Loading the restored branch later changes the fold in the same way.
  expect(shape(blocks([away, c, back, d]))).toEqual([
    "rewind(prompt)",
    "prompt",
  ]);
});

test("two or more calls between replies fold into one run, with what sits between them", () => {
  const entries = [
    prompt(),
    call("a"),
    result("a"),
    thinking(),
    call("b"),
    result("b"),
    reply(),
  ];
  expect(shape(blocks(entries))).toEqual([
    "prompt",
    "run(a thinking b)",
    "reply",
  ]);
});

test("a single call stays its own block", () => {
  const entries = [prompt(), thinking(), call("a"), result("a"), reply()];
  expect(shape(blocks(entries))).toEqual(["prompt", "thinking", "a", "reply"]);
});

test("a divider ends a run", () => {
  const divider: Entry = {
    ...place(),
    kind: "divider",
    label: "Compacted",
    text: "",
  };
  const entries = [call("a"), call("b"), divider, call("c"), call("d")];
  expect(shape(blocks(entries))).toEqual([
    "run(a… b…)",
    "divider",
    "run(c… d…)",
  ]);
});

test("a result shows alone until its call loads, then with its call", () => {
  const first = call("a");
  const second = result("a");
  expect(shape(blocks([second]))).toEqual(["?a"]);
  expect(shape(blocks([first, second]))).toEqual(["a"]);
});

test("a call that other items repeat shows only without a result, or with images", () => {
  const script = (id: string) =>
    Object.assign(call(id, "exec"), { repeated: true }) as Entry;
  const output = (id: string, images = false) =>
    Object.assign(result(id), {
      repeated: true,
      images: images ? [{ mime: "image/png", bytes: 1, data: null }] : [],
    }) as Entry;
  // A command that the script ran is an item of its own.
  const ran = [prompt(), script("s1"), call("c1"), result("c1"), output("s1")];
  expect(shape(blocks(ran))).toEqual(["prompt", "c1"]);
  // A script that runs, or that a death cut off, has no output.
  expect(shape(blocks([prompt(), script("s2")]))).toEqual(["prompt", "s2…"]);
  // An output on an older page than its script shows neither.
  expect(shape(blocks([output("s3"), reply()]))).toEqual(["reply"]);
  expect(shape(blocks([script("s4"), output("s4", true)]))).toEqual(["s4"]);
});

test("an artifact that a result names shows below its call, and ends a run", () => {
  const marker = (id: string) =>
    `ama-artifact: quiet-otter-k7m2x/${id.repeat(16)} A chart`;
  const shown = (id: string, output: string) =>
    Object.assign(result(id), { output }) as Entry;
  const entries = [
    prompt(),
    call("a"),
    result("a"),
    call("b"),
    shown("b", `warning: x\n${marker("1")}\n${marker("2")}`),
    call("c"),
    result("c"),
    reply(),
  ];
  const list = blocks(entries);
  expect(shape(list)).toEqual([
    "prompt",
    "run(a b)",
    `artifact ${"1".repeat(16)}`,
    `artifact ${"2".repeat(16)}`,
    "c",
    "reply",
  ]);
  const artifact = list[2];
  expect(artifact?.kind === "artifact" && artifact.artifact.title).toBe(
    "A chart",
  );
  // The output that other items repeat names it once.
  const repeated = Object.assign(shown("d", marker("3")), {
    repeated: true,
  }) as Entry;
  const twice = [
    Object.assign(call("d", "exec"), { repeated: true }) as Entry,
    call("e"),
    shown("e", marker("3")),
    repeated,
  ];
  expect(shape(blocks(twice))).toEqual(["e", `artifact ${"3".repeat(16)}`]);
});

test("a run's label counts the calls by tool, most used first, and the failures", () => {
  const entries = [
    call("1", "Read"),
    call("2", "Bash"),
    call("3", "Edit"),
    call("4", "Bash"),
    call("5", "Read"),
    call("6", "Bash"),
    result("6", true),
  ];
  const run = blocks(entries)[0] as RunBlock;
  expect(runLabel(run)).toBe("6 tool calls (Bash ×3, Read ×2, Edit), 1 failed");
});

test("the copied text holds each entry's text, a call's tool and input, and its result", () => {
  const edit: Entry = {
    ...place(),
    kind: "result",
    id: "b",
    output: "",
    error: false,
    diff: "-old\n+new",
    images: [],
  };
  const entries = [prompt(), call("a"), result("a"), call("b", "Edit"), edit];
  expect(copyText(entries)).toBe(
    "Do it\n\nBash: a\n\nok\n\nEdit: b\n\n-old\n+new",
  );
});

test("a stretch counts its prompts, final replies, and tool calls", () => {
  const progress: Entry = {
    ...place(),
    kind: "reply",
    text: "Working",
    final: false,
  };
  expect(
    countLabel([
      prompt(),
      thinking(),
      call("a"),
      result("a"),
      progress,
      reply(),
    ]),
  ).toBe("1 prompt, 1 reply, 1 tool call");
  expect(countLabel([prompt(), prompt(), call("a"), call("b")])).toBe(
    "2 prompts, 0 replies, 2 tool calls",
  );
});

test("a local rewind folds the loaded entries from the prompt on, until a recorded one supersedes it", () => {
  const first = prompt();
  const kept = reply();
  const picked = prompt();
  const dropped1 = call("a");
  const dropped2 = reply();
  const loaded = [first, kept, picked, dropped1, dropped2];
  const local = localRewind(loaded, picked.at);
  expect(shape(blocks([...loaded, local]))).toEqual([
    "prompt",
    "reply",
    "rewind(prompt a… reply)",
  ]);
  expect(dropped([...loaded, local], picked.at)).toBe(true);
  expect(dropped([...loaded, local], kept.at)).toBe(false);
  // The next prompt comes after the fold. Claude records the rewind on it.
  const next = prompt();
  const recorded: Entry = {
    at: next.at,
    n: 0,
    time: null,
    kind: "rewind",
    after: kept.at,
  };
  expect(shape(blocks([...loaded, local, next]))).toEqual([
    "prompt",
    "reply",
    "rewind(prompt a… reply)",
    "prompt",
  ]);
  const all = [...loaded, local, recorded, next].sort((a, b) => a.at - b.at);
  expect(shape(blocks(all))).toEqual([
    "prompt",
    "reply",
    "rewind(prompt a… reply)",
    "prompt",
  ]);
});

test("a local rewind keeps what a rewind on the picked prompt's own line dropped", () => {
  const kept = prompt();
  const cut = prompt();
  const picked = prompt();
  // A stop before any output cut the prompt before the picked one: Claude
  // records that on the picked prompt's line.
  const recorded: Entry = {
    at: picked.at,
    n: 0,
    time: null,
    kind: "rewind",
    after: kept.at,
  };
  const answer = reply();
  const loaded = [kept, cut, recorded, picked, answer].sort(
    (a, b) => a.at - b.at || a.n - b.n,
  );
  expect(shape(blocks(loaded))).toEqual([
    "prompt",
    "rewind(prompt)",
    "prompt",
    "reply",
  ]);
  const local = localRewind(loaded, picked.at);
  expect(shape(blocks([...loaded, local]))).toEqual([
    "prompt",
    "rewind(prompt prompt reply)",
  ]);
  expect(dropped([...loaded, local], cut.at)).toBe(true);
  // The page keeps its fold until the transcript alone drops the picked
  // prompt (settleLocal in conversation.ts). The rewind on its line drops
  // only the cut prompt, as does the start of the local range.
  expect(dropped(loaded, picked.at)).toBe(false);
  expect(dropped(loaded, local.after + 1)).toBe(true);
  // Claude records the page's rewind with the next prompt, whose line names
  // the line before the picked prompt.
  const next = prompt();
  const rewound: Entry = {
    at: next.at,
    n: 0,
    time: null,
    kind: "rewind",
    after: kept.at,
  };
  expect(dropped([...loaded, rewound, next], picked.at)).toBe(true);
});

test("pendingRewindPrompt ignores a reused step_index at or after rewindBytes when the new prompt arrives first", () => {
  const p0: Entry = {
    at: 0,
    n: 0,
    time: null,
    kind: "prompt",
    text: "first",
    absorbed: false,
    images: [],
    id: "0",
  };
  const oldP2: Entry = {
    at: 827,
    n: 0,
    time: null,
    kind: "prompt",
    text: "old second",
    absorbed: false,
    images: [],
    id: "2",
  };
  // Before the new prompt arrives, pendingRewindPrompt finds oldP2 (at < 21834).
  expect(pendingRewindPrompt([p0, oldP2], "2", 21834)?.at).toBe(827);

  // When the new branch's prompt (same id "2") arrives at byte 21834 before
  // runner.rewind clears, oldP2 is dropped and newP2 has at >= 21834 -> undefined.
  const rewindMark: Entry = {
    at: 21834,
    n: 0,
    time: null,
    kind: "rewind",
    after: 826,
  };
  const newP2: Entry = {
    at: 21834,
    n: 1,
    time: null,
    kind: "prompt",
    text: "new second",
    absorbed: false,
    images: [],
    id: "2",
  };
  expect(
    pendingRewindPrompt([p0, oldP2, rewindMark, newP2], "2", 21834),
  ).toBeUndefined();

  // With null maxBytes (Claude on a harness-switch chain, where page offsets
  // exceed the newest stint's file size), a chained prompt still matches.
  const chainedClaude: Entry = {
    at: 10500,
    n: 0,
    time: null,
    kind: "prompt",
    text: "chained",
    absorbed: false,
    images: [],
    id: "uuid-after-switch",
  };
  expect(
    pendingRewindPrompt([chainedClaude], "uuid-after-switch", null)?.at,
  ).toBe(10500);
});

test("a merge of turns as history folds its turns and its end under its divider, and keeps the entries' objects", () => {
  const before = prompt();
  const source = { agent: "b", name: "b", harness: "claude", model: null };
  const opening: Entry = {
    ...place(),
    kind: "divider",
    label: "Merged from b",
    text: "",
    merge: { id: "bm-1", way: "turns", source, upto: 9, as: "history" },
  };
  const merged = [prompt(), call("m"), result("m"), reply()];
  const end: Entry = {
    ...place(),
    kind: "divider",
    label: "End of the merge from b",
    text: "",
    mergeEnd: "bm-1",
  };
  const after = prompt();
  const list = blocks([before, opening, ...merged, end, after]);
  expect(shape(list)).toEqual([
    "prompt",
    "divider",
    "merged(prompt m reply divider)",
    "prompt",
  ]);
  const fold = list[2];
  if (fold?.kind !== "merged") throw new Error("missing merged fold");
  expect(entriesOf(fold)).toContain(merged[0] as Entry);
});

test("the entries before `shared` fold as the blocks that a branch shares, apart from a rewind fold after them", () => {
  const shared = [prompt(), reply(), prompt(), reply()];
  const own = [prompt(), reply()];
  const list = blocks([...shared, ...own], (own[0] as Entry).at);
  expect(shape(list)).toEqual([
    "shared(prompt reply prompt reply)",
    "prompt",
    "reply",
  ]);
  expect(shape(blocks([...shared, ...own]))).toHaveLength(6);
});
