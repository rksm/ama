import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeLines, claudeProject } from "./claude-writer.ts";
import { type Entry, image, isShown } from "./entries.ts";
import { markerText, newMarkerId } from "./marker.ts";
import { parseLines } from "./read.ts";
import {
  NO_RESULT,
  type Received,
  receivedConversation,
  STOPPED,
  SUMMARY_LEAD,
} from "./received.ts";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const png = image("image/png", PNG);

const codex = { harness: "codex", model: "gpt-6.2-sol" };
const pi = { harness: "pi", model: null };
const at = (s: number) => `2026-11-25T10:00:0${s}.000Z`;
const SWITCH = "2026-11-25T11:00:00.000Z";

const summary = {
  ...codex,
  time: at(0),
  kind: "summary",
  text: "Robert asked for TIDEWALKER.",
} satisfies Received;
const prompt = {
  ...codex,
  time: at(1),
  kind: "prompt",
  text: "Read the notes.",
  images: [png],
} satisfies Received;
const note = {
  ...codex,
  time: at(2),
  kind: "reply",
  text: "Reading them first.",
  final: false,
} satisfies Received;
const read = {
  ...codex,
  time: at(3),
  kind: "call",
  id: "call_Xq81aa",
  tool: "exec_command",
  arguments: { cmd: "cat notes.txt", workdir: "/srv/demo" },
  output: "the build server is HOLLOWPINE",
  error: false,
  images: [],
} satisfies Received;
const patch = {
  ...codex,
  time: at(4),
  kind: "call",
  // Pi joins two IDs with "|".
  id: "call_Xq81ab|fc.1",
  tool: "apply_patch",
  arguments: "*** Begin Patch\n*** End Patch\n",
  output: "The patch failed.",
  error: true,
  images: [png],
} satisfies Received;
const unanswered = {
  ...codex,
  time: at(5),
  kind: "call",
  id: "call_Xq81ac",
  tool: "sleep",
  arguments: {},
  output: NO_RESULT,
  error: true,
  images: [],
} satisfies Received;
const stopped = {
  ...codex,
  time: at(6),
  kind: "note",
  text: STOPPED,
} satisfies Received;
const goOn = {
  ...pi,
  time: null,
  kind: "prompt",
  text: "Go on.",
  images: [],
} satisfies Received;
const done = {
  ...pi,
  time: at(7),
  kind: "reply",
  text: "Done.",
  final: true,
} satisfies Received;
const items = [
  summary,
  prompt,
  note,
  read,
  patch,
  unanswered,
  stopped,
  goOn,
  done,
];

/** An item without its stint. */
const bare = <T extends Received>({ harness: _, model: __, ...item }: T) =>
  item;

const id = newMarkerId();
const marker = markerText(id, pi, {
  harness: "claude",
  model: "claude-opus-5-5",
});

const lines = claudeLines({
  items,
  marker,
  sessionId: "22222222-0000-4000-8000-000000000002",
  cwd: "/srv/demo",
  time: SWITCH,
});
const records = lines.map((l) => JSON.parse(l));

test("the parser reads back the items that went in", () => {
  const parsed = parseLines(lines.join("\n"), "claude");
  const entries = parsed.flatMap((item, n): Entry[] =>
    isShown(item) ? [{ ...item, at: n, n: 0 }] : [],
  );
  const back = receivedConversation([
    { harness: "claude", model: null, entries },
  ]).items.map(({ harness: _, model: __, ...rest }) => rest);
  expect(back).toEqual([
    // A summary and a note come back as prompts.
    {
      kind: "prompt",
      text: `${SUMMARY_LEAD}\n\nRobert asked for TIDEWALKER.`,
      images: [],
      time: at(0),
    },
    bare(prompt),
    bare(note),
    bare(read),
    // The ID fits the API, the same in the call and its result, and a text
    // argument becomes an object.
    {
      ...bare(patch),
      id: "call_Xq81ab_fc_1",
      arguments: { input: "*** Begin Patch\n*** End Patch\n" },
    },
    bare(unanswered),
    { kind: "prompt", text: STOPPED, images: [], time: at(6) },
    // An item without a time takes the time of the line before it.
    { ...bare(goOn), time: at(6) },
    bare(done),
  ]);
  // The marker is a divider, and the last entry.
  expect(parsed.at(-1)).toMatchObject({
    kind: "divider",
    label: "Switched from Pi to Claude Code · claude-opus-5-5",
    time: SWITCH,
  });
});

test("the lines form one chain, and the marker ends it", () => {
  expect(records[0].parentUuid).toBeNull();
  for (const [i, record] of records.entries()) {
    if (i > 0) expect(record.parentUuid).toBe(records[i - 1].uuid);
  }
  expect(new Set(records.map((r) => r.uuid)).size).toBe(records.length);
  expect(records.at(-1)).toMatchObject({
    type: "user",
    isMeta: true,
    message: { role: "user", content: marker },
  });
  expect(lines.join("\n")).not.toContain('"last-prompt"');
});

test("each call's result is first in the next user message", () => {
  for (const [i, record] of records.entries()) {
    const uses = record.message.content.filter?.(
      (b: { type: string }) => b.type === "tool_use",
    );
    if (!uses?.length) continue;
    expect(record.message.stop_reason).toBe("tool_use");
    const next = records[i + 1];
    expect(next.type).toBe("user");
    // The result has its call's time.
    expect(next.timestamp).toBe(record.timestamp);
    expect(next.message.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: uses[0].id,
    });
    expect(uses[0].id).toMatch(/^[a-zA-Z0-9_-]+$/);
  }
});

test("each assistant message names its stint's model and an ID of its own", () => {
  const messages = records
    .filter((r) => r.type === "assistant")
    .map((r) => r.message);
  expect(messages.map((m) => m.model)).toEqual([
    "gpt-6.2-sol",
    "gpt-6.2-sol",
    "gpt-6.2-sol",
    "gpt-6.2-sol",
    // A stint without a model names its harness.
    "pi",
  ]);
  expect(new Set(messages.map((m) => m.id)).size).toBe(messages.length);
});

test("the lines have the fields of the experiment's full form", () => {
  const file = join(
    import.meta.dir,
    "../../docs/harness-switch/E-claude/written-tools-full.jsonl",
  );
  const full = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const keys = (r: Record<string, unknown>) => Object.keys(r).sort();
  const shape = (rs: Record<string, { message: object }>[]) =>
    new Set(rs.map((r) => JSON.stringify([keys(r), keys(r.message as never)])));
  expect(shape(records)).toEqual(shape(full));
});

/** The records of the lines of these items, with the test's marker. */
const written = (...items: Received[]) =>
  claudeLines({
    items,
    marker,
    sessionId: "s",
    cwd: "/srv/demo",
    time: SWITCH,
  }).map((l) => JSON.parse(l));

test("a prompt or a reply without text writes no line", () => {
  const records = written(
    { ...codex, time: null, kind: "prompt", text: "", images: [] },
    { ...codex, time: null, kind: "reply", text: "\n", final: true },
  );
  expect(records).toHaveLength(1);
  expect(records[0].isMeta).toBe(true);
});

test("two call IDs that fit to one get IDs of their own, in the results too", () => {
  const records = written({ ...read, id: "a|b" }, { ...read, id: "a.b" });
  const blocks = records.map((r) => r.message.content[0]);
  expect(blocks.filter((b) => b.type === "tool_use").map((b) => b.id)).toEqual([
    "a_b",
    "a_b_2",
  ]);
  expect(
    blocks.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id),
  ).toEqual(["a_b", "a_b_2"]);
});

test("an empty result says that the tool gave no output", () => {
  const [, result] = written({ ...read, output: "", error: true });
  expect(result.message.content[0]).toMatchObject({
    content: "(exec_command completed with no output)",
    is_error: true,
  });
});

test("a result of an image alone holds only the image, also an error", () => {
  for (const error of [false, true]) {
    const [, result] = written({ ...read, output: "", images: [png], error });
    expect(result.message.content[0]).toMatchObject({
      content: [
        { type: "image", source: expect.objectContaining({ type: "base64" }) },
      ],
      is_error: error,
    });
  }
});

test("Claude names a folder's sessions folder by its letters and digits", () => {
  expect(claudeProject("/home/sample/projects/ai/herdr-dashboard")).toBe(
    "-home-sample-projects-ai-herdr-dashboard",
  );
  expect(claudeProject("/tmp/a.b_c d")).toBe("-tmp-a-b-c-d");
  expect(claudeProject(`/${"x".repeat(250)}`)).toBeNull();
});
