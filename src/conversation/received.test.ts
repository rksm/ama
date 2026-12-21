import { expect, test } from "bun:test";
import type { StintEntries } from "./chain.ts";
import { type Entry, image } from "./entries.ts";
import { mergeEndText, mergeMarkerText } from "./marker.ts";
import {
  estimateTokens,
  IMAGE_LEFT_OUT,
  NO_RESULT,
  ranByUser,
  receivedConversation,
  STOPPED,
  switchEstimate,
} from "./received.ts";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

type Without<T> = T extends unknown ? Omit<T, "at" | "n" | "time"> : never;
let at = 0;
/** Entries at made-up offsets, without a time unless one is given. */
const entries = (
  ...items: (Without<Entry> & { time?: string | null })[]
): Entry[] =>
  items.map((item) => ({ time: null, ...item, at: at++, n: 0 }) as Entry);
const result = (
  id: string,
  output: string,
  more: Partial<Extract<Entry, { kind: "result" }>> = {},
): Without<Entry> => ({
  kind: "result",
  id,
  output,
  error: false,
  diff: null,
  images: [],
  ...more,
});

test("the stints' entries become one list, each item with its stint's harness and model, and its time", () => {
  const stints: StintEntries[] = [
    {
      harness: "codex",
      model: "gpt-6.2-sol",
      entries: entries(
        { kind: "divider", label: "Compacted", text: "The summary." },
        {
          kind: "prompt",
          text: "Fix it.",
          absorbed: false,
          images: [],
          time: "2026-11-25T10:01:00.000Z",
        },
        { kind: "thinking", text: "Hidden." },
        { kind: "reply", text: "Looking.", final: false },
        {
          kind: "call",
          id: "c1",
          tool: "shell",
          title: "ls",
          input: "ls",
          arguments: { command: ["bash", "-lc", "ls"] },
        },
        { kind: "context", label: "system-reminder", text: "Hidden." },
        result("c1", "a.ts"),
        // A result without its call, such as before the compaction.
        result("c0", "old"),
        { kind: "call", id: "c2", tool: "sleep", title: "", input: "" },
        {
          kind: "divider",
          label: "Interrupted",
          text: "",
          time: "2026-11-25T10:02:00.000Z",
        },
      ),
    },
    {
      harness: "pi",
      model: null,
      entries: entries(
        { kind: "divider", label: "Switched from Codex to Pi", text: "Note." },
        { kind: "prompt", text: "Go on.", absorbed: true, images: [] },
        { kind: "large", label: "message", bytes: 2_000_000 },
        { kind: "reply", text: "Done.", final: true },
      ),
    },
  ];
  const { items, counts } = receivedConversation(stints);
  const codex = { harness: "codex", model: "gpt-6.2-sol", time: null };
  const pi = { harness: "pi", model: null, time: null };
  expect(items).toEqual([
    { ...codex, kind: "summary", text: "The summary." },
    {
      ...codex,
      kind: "prompt",
      text: "Fix it.",
      images: [],
      time: "2026-11-25T10:01:00.000Z",
    },
    { ...codex, kind: "reply", text: "Looking.", final: false },
    {
      ...codex,
      kind: "call",
      id: "c1",
      tool: "shell",
      arguments: { command: ["bash", "-lc", "ls"] },
      output: "a.ts",
      error: false,
      images: [],
    },
    {
      ...codex,
      kind: "call",
      id: "c2",
      tool: "sleep",
      arguments: {},
      output: NO_RESULT,
      error: true,
      images: [],
    },
    {
      ...codex,
      kind: "note",
      text: STOPPED,
      time: "2026-11-25T10:02:00.000Z",
    },
    { ...pi, kind: "prompt", text: "Go on.", images: [] },
    { ...pi, kind: "reply", text: "Done.", final: true },
  ]);
  const characters =
    "The summary.Fix it.Looking.".length +
    'shell{"command":["bash","-lc","ls"]}a.ts'.length +
    `sleep{}${NO_RESULT}`.length +
    `${STOPPED}Go on.Done.`.length;
  expect(counts).toEqual({
    prompts: 2,
    replies: 2,
    calls: 2,
    shortened: 0,
    imagesKept: 0,
    imagesLeftOut: 0,
    characters,
    tokens: estimateTokens(characters, 0),
  });
});

test("Codex's repeated calls count as the page shows them", () => {
  const repeated = { repeated: true } as const;
  const call = (id: string) =>
    ({
      kind: "call",
      id,
      tool: "exec",
      title: "",
      input: "",
      arguments: "script",
      ...repeated,
    }) as const;
  const { items } = receivedConversation([
    {
      harness: "codex",
      model: null,
      entries: entries(
        // Other items repeat what this one did.
        call("s1"),
        result("s1", "done", repeated),
        // Only its output holds the image.
        call("s2"),
        result("s2", "", { ...repeated, images: [image("image/png", PNG)] }),
        // A death cut it off.
        call("s3"),
      ),
    },
  ]);
  expect(items.map((i) => i.kind === "call" && [i.id, i.output])).toEqual([
    ["s2", ""],
    ["s3", NO_RESULT],
  ]);
});

test("a long tool result keeps its first and its last 20,000 characters", () => {
  const output = `${"a".repeat(30_000)}${"b".repeat(25_000)}`;
  const { items, counts } = receivedConversation([
    {
      harness: "claude",
      model: null,
      entries: entries(
        { kind: "call", id: "c", tool: "Read", title: "", input: "" },
        result("c", output),
      ),
    },
  ]);
  const call = items[0];
  expect(call?.kind === "call" && call.output).toBe(
    `${"a".repeat(20_000)}\n[15,000 characters left out]\n${"b".repeat(20_000)}`,
  );
  expect(counts.shortened).toBe(1);
});

test("the newest 20 images stay, and each older one becomes a note", () => {
  const png = image("image/png", PNG);
  const svg = image("image/svg+xml", "PHN2Zz4=");
  expect(svg.data).toBeNull();
  const prompt = (text: string, images: (typeof png)[]) =>
    ({ kind: "prompt", text, absorbed: false, images }) as const;
  const { items, counts } = receivedConversation([
    {
      harness: "claude",
      model: null,
      entries: entries(
        prompt("Two old ones.", [png, png]),
        { kind: "call", id: "c", tool: "screenshot", title: "", input: "" },
        result("c", "", { images: Array(10).fill(png) }),
        // An image that no model takes is a note too.
        prompt("", [svg]),
        prompt("Ten new ones.", Array(10).fill(png)),
      ),
    },
  ]);
  const [old, call, svgPrompt, fresh] = items;
  expect(old).toMatchObject({
    text: `Two old ones.\n${IMAGE_LEFT_OUT}\n${IMAGE_LEFT_OUT}`,
    images: [],
  });
  expect(call).toMatchObject({ output: "", images: Array(10).fill(png) });
  expect(svgPrompt).toMatchObject({ text: IMAGE_LEFT_OUT, images: [] });
  expect(fresh).toMatchObject({
    text: "Ten new ones.",
    images: Array(10).fill(png),
  });
  expect(counts).toMatchObject({ imagesKept: 20, imagesLeftOut: 3 });
  expect(counts.tokens).toBe(estimateTokens(counts.characters, 20));
});

test("inside one item, the newest images stay too", () => {
  // Images that differ by their size, the oldest first.
  const images = Array.from({ length: 21 }, (_, i) =>
    image("image/png", "AAAA".repeat(i + 1)),
  );
  const { items } = receivedConversation([
    {
      harness: "claude",
      model: null,
      entries: entries({ kind: "prompt", text: "", absorbed: false, images }),
    },
  ]);
  expect(items[0]).toMatchObject({
    text: IMAGE_LEFT_OUT,
    images: images.slice(1),
  });
});

test("a call with two results gets the last, as the page shows it", () => {
  const { items } = receivedConversation([
    {
      harness: "claude",
      model: null,
      entries: entries(
        { kind: "call", id: "c", tool: "Bash", title: "", input: "" },
        result("c", "first"),
        result("c", "last"),
      ),
    },
  ]);
  expect(items[0]).toMatchObject({ output: "last" });
});

test("the estimate meets the tokens measured in three real conversations", () => {
  // H1.4, 2026-11-25: the growth of the context between the first and the
  // last model call of three finished agents on storm, from their
  // transcripts' own counts, and the characters and images in between.
  const measured = [
    { harness: "codex", characters: 135_008, images: 0, tokens: 45_876 },
    // With the thinking that Pi keeps in the context.
    { harness: "pi", characters: 40_920, images: 0, tokens: 12_286 },
    // The sample that set the tokens per image, so no check of its own.
    { harness: "claude", characters: 52_096, images: 14, tokens: 47_829 },
  ];
  for (const { characters, images, tokens } of measured) {
    const estimate = estimateTokens(characters, images);
    expect(Math.abs(estimate - tokens) / tokens).toBeLessThan(0.15);
  }
});

test("a command that the user ran is a note, with its output cut as a result's", () => {
  const output = "x".repeat(50_000);
  const { items, counts } = receivedConversation([
    {
      harness: "pi",
      model: null,
      entries: entries(
        {
          kind: "call",
          id: "e7",
          tool: "bash",
          title: "",
          input: "git status --short",
          byUser: "seen",
        },
        result("e7", output),
        // Pi's !! keeps a command from the model, so it stays out.
        {
          kind: "call",
          id: "e8",
          tool: "bash",
          title: "",
          input: "cat .env",
          byUser: "hidden",
        },
        result("e8", "TOKEN=secret"),
      ),
    },
  ]);
  expect(items).toEqual([
    {
      harness: "pi",
      model: null,
      time: null,
      kind: "note",
      text: ranByUser(
        "git status --short",
        `${"x".repeat(20_000)}\n[10,000 characters left out]\n${"x".repeat(20_000)}`,
      ),
    },
  ]);
  expect(counts).toMatchObject({ calls: 0, shortened: 1 });
});

test("the preview's estimate adds the next harness's own system prompt and tools", () => {
  const { counts } = receivedConversation([
    {
      harness: "claude",
      model: null,
      entries: entries({ kind: "reply", text: "x".repeat(3_000), final: true }),
    },
  ]);
  expect(counts.tokens).toBe(1_000);
  expect(switchEstimate(counts, "codex")).toBe(22_000);
  expect(switchEstimate(counts, "claude")).toBe(31_000);
  expect(switchEstimate(counts, "fake")).toBe(1_000);
});

test("a merge goes on as the next model's prompt, or as notes around its turns", () => {
  const merge = {
    id: "bm-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10",
    way: "message" as const,
    source: { agent: "a", name: "b", harness: "pi", model: null },
    upto: 9,
  };
  const label = "Merged from b";
  const { items } = receivedConversation([
    {
      harness: "claude",
      model: "opus",
      entries: entries(
        {
          kind: "divider",
          label,
          text: "We found it.",
          merge: { ...merge, as: "prompt" },
        },
        {
          kind: "divider",
          label,
          text: "",
          merge: { ...merge, way: "turns", as: "history" },
        },
        {
          kind: "divider",
          label: "End of the merge from b",
          text: "",
          mergeEnd: merge.id,
        },
      ),
    },
  ]);
  expect(items.map((i) => [i.kind, "text" in i ? i.text : ""])).toEqual([
    ["prompt", `${mergeMarkerText(merge)}\n\nWe found it.`],
    ["note", mergeMarkerText({ ...merge, way: "turns" })],
    ["note", mergeEndText(merge.id, "b")],
  ]);
});
