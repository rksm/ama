import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Entry,
  type Item,
  image,
  isShown,
  markMerged,
} from "./entries.ts";
import { markerText, mergeEndText, mergeMarkerText } from "./marker.ts";
import { modelSetting } from "./model.ts";
import { piMergeLines, piSessionLines } from "./pi-writer.ts";
import { parseLines } from "./read.ts";
import { type Received, receivedConversation } from "./received.ts";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const MARKER = markerText(
  "hs-00000000-0000-4000-8000-000000000000",
  { harness: "claude", model: "claude-opus-5-5" },
  { harness: "pi", model: "openrouter/z-ai/glm-5.3-flash" },
);
const SESSION = {
  id: "5e1f0a01-0000-4000-8000-000000000001",
  cwd: "/work",
  time: Date.parse("2026-11-25T12:00:00.000Z"),
  model: null,
};

const stint = { harness: "claude", model: "claude-opus-5-5" };
/** An item of the stint, made at 09:00 and `seconds`. */
const at = (seconds: number) => ({
  ...stint,
  time: `2026-11-25T09:00:${String(seconds).padStart(2, "0")}.000Z`,
});
const call = (
  seconds: number,
  more: Partial<Extract<Received, { kind: "call" }>>,
): Received => ({
  ...at(seconds),
  kind: "call",
  id: "toolu_01PiRead0001",
  tool: "Read",
  arguments: { file_path: "/work/notes.txt" },
  output: "1\tThe deploy word is quokka.",
  error: false,
  images: [],
  ...more,
});

const RECEIVED: Received[] = [
  { ...at(1), kind: "summary", text: "We set up the project marmalade." },
  {
    ...at(2),
    kind: "prompt",
    text: "Here is a picture of our logo. Read the notes.",
    images: [image("image/png", PNG)],
  },
  { ...at(3), kind: "reply", text: "I will read notes.txt.", final: false },
  call(4, {}),
  call(5, {
    id: "toolu_01PiRead0002",
    arguments: { file_path: "/work/missing.txt" },
    output: "No such file.",
    error: true,
  }),
  call(6, {
    id: "toolu_01PiShot0003",
    tool: "Screenshot",
    arguments: {},
    output: "The screen.",
    images: [image("image/png", PNG)],
  }),
  { ...at(7), kind: "reply", text: "The word is quokka.", final: true },
  { ...at(8), kind: "note", text: "The user stopped the turn here." },
  { ...at(9), kind: "prompt", text: "Thanks.", images: [] },
  { ...at(10), kind: "reply", text: "You are welcome.", final: true },
];

function parsed(lines: string[]): Item[] {
  return parseLines(lines.join("\n"), "pi");
}

/** What the reader makes of the lines, as a received conversation again. */
function readBack(lines: string[]): object[] {
  const entries = parsed(lines).flatMap((item, at): Entry[] =>
    isShown(item) ? [{ ...item, at, n: 0 }] : [],
  );
  // The times are checked apart, since the writer moves some of them.
  return receivedConversation([{ ...stint, entries }]).items.map((item) => {
    const { time: _, ...rest } = item;
    return rest;
  });
}

test("the reader reads back the items that went in, and the marker as a divider", () => {
  const lines = piSessionLines(RECEIVED, MARKER, SESSION);
  expect(readBack(lines)).toEqual(
    RECEIVED.map(({ time: _, ...item }) => {
      // A summary and a note come back as prompts, and a progress note as
      // a final reply: Pi's format has neither, and the parser makes every
      // text of an assistant message a final reply.
      switch (item.kind) {
        case "summary":
          return {
            ...stint,
            kind: "prompt",
            text: `Summary of the conversation so far:\n\n${item.text}`,
            images: [],
          };
        case "note":
          return { ...stint, kind: "prompt", text: item.text, images: [] };
        case "reply":
          return { ...item, final: true };
        default:
          return item;
      }
    }),
  );
  expect(parsed(lines).at(-1)).toEqual({
    kind: "divider",
    label:
      "Switched from Claude Code · claude-opus-5-5 to Pi · openrouter/z-ai/glm-5.3-flash",
    text: expect.stringContaining("You go on with it now."),
    time: "2026-11-25T12:00:00.000Z",
  });
});

test("each message has its item's time, or 1 ms before the entry after it", () => {
  const messages = piSessionLines(RECEIVED, MARKER, SESSION).flatMap((l) => {
    const { message } = JSON.parse(l);
    return message ? [message.timestamp] : [];
  });
  // A reply's call shares its message, and so the reply's time. A call
  // alone and its result both have the call's time, so its message moves
  // 1 ms back.
  const seconds = [1, 2, 3, 4, 4.999, 5, 5.999, 6, 7, 8, 9, 10];
  const start = Date.parse(at(0).time);
  expect(messages).toEqual(seconds.map((s) => start + Math.round(s * 1000)));
});

test("a result of an image alone holds no empty text, and reads back the same", () => {
  const screenshot = call(1, { output: "", images: [image("image/png", PNG)] });
  const lines = piSessionLines([screenshot], MARKER, SESSION);
  expect(JSON.parse(lines[2] ?? "").message.content).toEqual([
    { type: "image", data: PNG, mimeType: "image/png" },
  ]);
  const { time: _, ...item } = screenshot;
  expect(readBack(lines)).toEqual([item]);
});

test("a call names its file in its title, also as Claude Code's file_path", () => {
  const items = parsed(piSessionLines(RECEIVED, MARKER, SESSION));
  expect(items.find((i) => i.kind === "call")).toMatchObject({
    tool: "Read",
    title: "/work/notes.txt",
  });
});

/** The messages of the lines, each as its role, its blocks, and its stop reason. */
function shapes(lines: string[]): unknown[] {
  return lines.flatMap((l) => {
    const { message: m } = JSON.parse(l);
    if (!m) return [];
    const blocks = m.content.map((b: { type: string }) => b.type);
    return [[m.role, blocks, m.stopReason ?? null]];
  });
}

test("a reply and the call after it share a message, and each call's result follows it", () => {
  const lines = piSessionLines(RECEIVED, MARKER, SESSION);
  expect(shapes(lines)).toEqual([
    ["user", ["text"], null],
    ["user", ["text", "image"], null],
    ["assistant", ["text", "toolCall"], "toolUse"],
    ["toolResult", ["text"], null],
    ["assistant", ["toolCall"], "toolUse"],
    ["toolResult", ["text"], null],
    ["assistant", ["toolCall"], "toolUse"],
    ["toolResult", ["text", "image"], null],
    ["assistant", ["text"], "stop"],
    ["user", ["text"], null],
    ["user", ["text"], null],
    ["assistant", ["text"], "stop"],
  ]);
  const messages = lines.flatMap((l) => {
    const { message } = JSON.parse(l);
    return message ? [message] : [];
  });
  for (const m of messages.filter((m) => m.role === "assistant")) {
    expect(m).toMatchObject({
      api: "harness-switch",
      provider: "claude",
      model: "claude-opus-5-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
  }
  expect(messages.filter((m) => m.role === "toolResult")).toMatchObject([
    { toolCallId: "toolu_01PiRead0001", toolName: "Read", isError: false },
    { toolCallId: "toolu_01PiRead0002", toolName: "Read", isError: true },
    {
      toolCallId: "toolu_01PiShot0003",
      content: [
        { type: "text", text: "The screen." },
        { type: "image", data: PNG, mimeType: "image/png" },
      ],
    },
  ]);
});

test("two replies in a row are two messages, and a call of another stint goes alone", () => {
  const codex = { harness: "codex", model: "gpt-6.2-sol" };
  const lines = piSessionLines(
    [
      { ...at(1), kind: "reply", text: "Claude's note.", final: false },
      { ...at(2), kind: "reply", text: "Claude's reply.", final: true },
      { ...call(3, {}), ...codex },
      {
        ...at(4),
        ...codex,
        kind: "reply",
        text: "Codex's reply.",
        final: true,
      },
      { ...call(5, {}), model: "claude-fable-5-2" },
    ],
    MARKER,
    SESSION,
  );
  expect(shapes(lines)).toEqual([
    ["assistant", ["text"], "stop"],
    ["assistant", ["text"], "stop"],
    ["assistant", ["toolCall"], "toolUse"],
    ["toolResult", ["text"], null],
    ["assistant", ["text"], "stop"],
    ["assistant", ["toolCall"], "toolUse"],
    ["toolResult", ["text"], null],
  ]);
  const sides = lines.flatMap((l) => {
    const { message: m } = JSON.parse(l);
    return m?.role === "assistant" ? [`${m.provider} ${m.model}`] : [];
  });
  expect(sides).toEqual([
    "claude claude-opus-5-5",
    "claude claude-opus-5-5",
    "codex gpt-6.2-sol",
    "codex gpt-6.2-sol",
    "claude claude-fable-5-2",
  ]);
});

test("the entries form one chain, with times in order and apart, and the marker last", () => {
  const lines = piSessionLines(
    [
      // No time, the same time twice, and a time out of order, as a
      // compaction's summary before the entries that it kept: the earlier
      // ones move back.
      { ...at(5), time: null, kind: "prompt", text: "One.", images: [] },
      { ...at(5), kind: "reply", text: "Two.", final: true },
      { ...at(5), kind: "prompt", text: "Three.", images: [] },
      { ...at(3), kind: "reply", text: "Four.", final: true },
    ],
    MARKER,
    SESSION,
  ).map((l) => JSON.parse(l));
  const [header, ...entries] = lines;
  expect(header).toEqual({
    type: "session",
    version: 3,
    id: SESSION.id,
    timestamp: "2026-11-25T12:00:00.000Z",
    cwd: "/work",
  });
  expect(entries.map((e) => e.parentId)).toEqual([
    null,
    ...entries.slice(0, -1).map((e) => e.id),
  ]);
  expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  const base = Date.parse(at(3).time);
  expect(entries.map((e) => Date.parse(e.timestamp))).toEqual([
    base - 3,
    base - 2,
    base - 1,
    base,
    SESSION.time,
  ]);
  for (const e of entries.slice(0, -1)) {
    expect(e.message.timestamp).toBe(Date.parse(e.timestamp));
  }
  expect(entries.at(-1)).toEqual({
    type: "custom_message",
    id: entries.at(-1).id,
    parentId: entries.at(-2).id,
    timestamp: "2026-11-25T12:00:00.000Z",
    customType: "harness-switch",
    content: MARKER,
    display: false,
  });
});

test("an empty conversation is the header and the marker", () => {
  const lines = piSessionLines([], MARKER, SESSION).map((l) => JSON.parse(l));
  expect(lines.map((l) => l.type)).toEqual(["session", "custom_message"]);
  expect(lines[1].parentId).toBe(null);
});

test("a call's arguments go as an object, and its tool name keeps to what the APIs take", () => {
  const lines = piSessionLines(
    [call(1, { tool: "linear.create_issue", arguments: "ls -la" })],
    MARKER,
    SESSION,
  ).map((l) => JSON.parse(l));
  expect(lines[1].message.content).toEqual([
    {
      type: "toolCall",
      id: "toolu_01PiRead0001",
      name: "linear_create_issue",
      arguments: { input: "ls -la" },
    },
  ]);
  expect(lines[2].message.toolName).toBe("linear_create_issue");
});

test("every line has the keys of a line of its kind that Pi loaded in H0.4", () => {
  const keys = (line: { type: string; message?: object }) =>
    JSON.stringify([
      line.type,
      Object.keys(line).sort(),
      line.message ? Object.keys(line.message).sort() : null,
    ]);
  const loaded = new Set(
    readFileSync(
      join(import.meta.dir, "fixtures/pi/e1-full-written.jsonl"),
      "utf8",
    )
      .split("\n")
      .filter(Boolean)
      .map((l) => keys(JSON.parse(l))),
  );
  const written = piSessionLines(RECEIVED, MARKER, SESSION).map((l) =>
    keys(JSON.parse(l)),
  );
  expect(written.filter((k) => !loaded.has(k))).toEqual([]);
});

test("a model_change before the marker names the model that Pi runs now", () => {
  const model = "openrouter/z-ai/glm-5.3-flash";
  const text = piSessionLines([], MARKER, { ...SESSION, model }).join("\n");
  const [, change, marker] = text.split("\n").map((l) => JSON.parse(l));
  expect(change).toEqual({
    type: "model_change",
    id: "00000001",
    parentId: null,
    timestamp: "2026-11-25T12:00:00.000Z",
    provider: "openrouter",
    modelId: "z-ai/glm-5.3-flash",
  });
  expect(marker).toMatchObject({
    type: "custom_message",
    parentId: "00000001",
  });
  // The page and a resume read the model from it.
  expect(modelSetting("pi", text).model).toBe(model);
  // A model that is not provider/ID names nothing.
  const lines = piSessionLines([], MARKER, { ...SESSION, model: "glm" });
  expect(lines.map((l) => JSON.parse(l).type)).toEqual([
    "session",
    "custom_message",
  ]);
});

test("a merge's lines hang off Pi's leaf, parse as the merge's entries, and keep Pi's model", () => {
  const id = "bm-00000000-0000-4000-8000-000000000000";
  const marker = {
    id,
    way: "turns" as const,
    source: { agent: "b", name: "branch", harness: "claude", model: "opus" },
    upto: 100,
  };
  const items: Received[] = [
    { ...at(1), kind: "prompt", text: "Read the notes.", images: [] },
    call(2, {}),
    { ...at(3), kind: "reply", text: "The word is quokka.", final: true },
  ];
  const lines = piMergeLines(
    {
      items,
      marker: mergeMarkerText(marker),
      end: mergeEndText(id, "branch"),
    },
    {
      parent: "0000000a",
      time: Date.parse("2026-12-05T12:00:00.000Z"),
      model: "openrouter/z-ai/glm-5.3-flash",
    },
  );
  const entries = lines.map((l) => JSON.parse(l));
  expect(entries[0].parentId).toBe("0000000a");
  for (let i = 1; i < entries.length; i++) {
    expect(entries[i].parentId).toBe(entries[i - 1].id);
  }
  expect(entries.at(-1)).toMatchObject({
    type: "model_change",
    provider: "openrouter",
    modelId: "z-ai/glm-5.3-flash",
  });
  const parsed = markMerged(
    parseLines(lines.join("\n"), "pi").filter(isShown) as Entry[],
  );
  expect(parsed.map((e) => e.kind)).toEqual([
    "divider",
    "prompt",
    "call",
    "result",
    "reply",
    "divider",
  ]);
  expect(parsed[0]).toMatchObject({ merge: { id, as: "history" } });
  expect(parsed.slice(1, 5).every((e) => e.merged === id)).toBe(true);
});
