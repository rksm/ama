import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type CodexItem, codexItems } from "./codex-writer.ts";
import { image } from "./entries.ts";
import { markerText } from "./marker.ts";
import type { Received } from "./received.ts";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const DATA_URL = `data:image/png;base64,${PNG}`;
const MARKER = markerText(
  "hs-00000000-0000-4000-8000-000000000000",
  { harness: "claude", model: "claude-opus-5-5" },
  { harness: "codex", model: "gpt-6.2-sol" },
);
const DEVELOPER: CodexItem = {
  type: "message",
  role: "developer",
  content: [{ type: "input_text", text: MARKER }],
};

const stint = { harness: "claude", model: "claude-opus-5-5", time: null };
const call = (
  more: Partial<Extract<Received, { kind: "call" }>>,
): Received => ({
  ...stint,
  kind: "call",
  id: "toolu_01H0codexRead0001",
  tool: "Read",
  arguments: { file_path: "/work/notes.txt" },
  output: "1\tThe deploy word is quokka.",
  error: false,
  images: [],
  ...more,
});

test("each kind of received item becomes the items of H0.3, and the marker comes last", () => {
  const received: Received[] = [
    { ...stint, kind: "summary", text: "We set up the project marmalade." },
    {
      ...stint,
      kind: "prompt",
      text: "Here is a picture of our logo.",
      images: [image("image/png", PNG)],
    },
    {
      ...stint,
      kind: "reply",
      text: "Sure, I will read notes.txt.",
      final: false,
    },
    call({}),
    { ...stint, kind: "note", text: "The user stopped the turn here." },
    { ...stint, kind: "reply", text: "Thanks, I have the logo.", final: true },
  ];
  expect(codexItems(received, MARKER)).toEqual([
    {
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text: "Summary of the conversation so far:\n\nWe set up the project marmalade.",
        },
      ],
    },
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "Here is a picture of our logo." },
        { type: "input_image", image_url: DATA_URL },
      ],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Sure, I will read notes.txt." }],
    },
    {
      type: "function_call",
      name: "Read",
      call_id: "toolu_01H0codexRead0001",
      arguments: '{"file_path":"/work/notes.txt"}',
    },
    {
      type: "function_call_output",
      call_id: "toolu_01H0codexRead0001",
      output: "1\tThe deploy word is quokka.",
    },
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "The user stopped the turn here." },
      ],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Thanks, I have the logo." }],
    },
    DEVELOPER,
  ]);
});

test("an empty conversation still gets the marker", () => {
  expect(codexItems([], MARKER)).toEqual([DEVELOPER]);
});

test("a prompt or a note without text and images gives no message", () => {
  const items = codexItems(
    [
      { ...stint, kind: "prompt", text: "", images: [] },
      { ...stint, kind: "note", text: "" },
    ],
    MARKER,
  );
  expect(items).toEqual([DEVELOPER]);
});

test("a prompt of images only holds no empty text", () => {
  const [item] = codexItems(
    [{ ...stint, kind: "prompt", text: "", images: [image("image/png", PNG)] }],
    MARKER,
  );
  expect(item).toEqual({
    type: "message",
    role: "user",
    content: [{ type: "input_image", image_url: DATA_URL }],
  });
});

test("a failed call's output says so, and a result's images follow its text", () => {
  const [, failed, , withImage] = codexItems(
    [
      call({ id: "call_1", error: true, output: "No such file." }),
      call({ id: "call_2", images: [image("image/png", PNG)] }),
    ],
    MARKER,
  );
  expect(failed).toEqual({
    type: "function_call_output",
    call_id: "call_1",
    output: "Error: No such file.",
  });
  expect(withImage).toEqual({
    type: "function_call_output",
    call_id: "call_2",
    output: [
      { type: "input_text", text: "1\tThe deploy word is quokka." },
      { type: "input_image", image_url: DATA_URL },
    ],
  });
});

test("a call's arguments go as a JSON object, a text as its input", () => {
  const [item] = codexItems([call({ tool: "!", arguments: "ls -la" })], MARKER);
  expect(item).toMatchObject({ name: "_", arguments: '{"input":"ls -la"}' });
});

test("a call ID outside 1 to 64 characters fits, the same in the call and its output", () => {
  const long = `toolu_${"x".repeat(70)}`;
  const items = codexItems(
    [call({ id: long }), call({ id: `${long}y` }), call({ id: "" })],
    MARKER,
  );
  const ids = items.flatMap((item) =>
    "call_id" in item ? [item.call_id] : [],
  );
  expect(ids).toHaveLength(6);
  for (let i = 0; i < 6; i += 2) {
    expect(ids[i]).toMatch(/^call_[0-9a-f]{40}$/);
    expect(ids[i + 1]).toBe(ids[i] as string);
  }
  // Two long IDs with the same start stay apart.
  expect(new Set(ids).size).toBe(3);
});

test("a tool name keeps to letters, digits, underscores, and dashes, up to 64", () => {
  const names = codexItems(
    [
      call({ tool: "linear.create_issue" }),
      call({ tool: "mcp__server__tool-1" }),
      call({ tool: "a".repeat(80) }),
      call({ tool: "" }),
    ],
    MARKER,
  ).flatMap((item) => (item.type === "function_call" ? [item.name] : []));
  expect(names).toEqual([
    "linear_create_issue",
    "mcp__server__tool-1",
    "a".repeat(64),
    "tool",
  ]);
});

/**
 * An item's shape: its type, role, keys, the types of its content, and the
 * kind of JSON in its arguments.
 */
function shape(item: object): string {
  const {
    type,
    role,
    content,
    output,
    arguments: args,
  } = item as Record<string, unknown>;
  const parts = Array.isArray(content)
    ? content
    : Array.isArray(output)
      ? output
      : [];
  return JSON.stringify([
    type,
    role ?? null,
    Object.keys(item).sort(),
    typeof output,
    parts.map((part: { type: string; image_url?: string }) => part.type),
    typeof args === "string" ? jsonKind(JSON.parse(args)) : null,
  ]);
}

function jsonKind(value: unknown): string {
  if (Array.isArray(value)) return "array";
  return value === null ? "null" : typeof value;
}

test("every item has a shape that Codex took in H0.3", () => {
  // Codex drops an item of an unknown type without a word. So each shape
  // that the writer gives must be one that the experiment's logs sent, and
  // that its turns showed to work.
  const sent = new Set<string>();
  for (const name of ["inject-and-turn.jsonl", "tools-as-calls.jsonl"]) {
    const path = join(
      import.meta.dir,
      "../../docs/harness-switch/E-codex",
      name,
    );
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      const { msg } = JSON.parse(line);
      if (msg.method !== "thread/inject_items") continue;
      for (const item of msg.params.items) sent.add(shape(item));
    }
  }
  const items = codexItems(
    [
      { ...stint, kind: "summary", text: "The summary." },
      { ...stint, kind: "prompt", text: "A prompt.", images: [] },
      {
        ...stint,
        kind: "prompt",
        text: "A picture.",
        images: [image("image/png", PNG)],
      },
      { ...stint, kind: "reply", text: "A reply.", final: true },
      { ...stint, kind: "note", text: "A note." },
      call({ id: "call_1" }),
      call({ id: "call_2", arguments: "ls -la" }),
      call({ id: "call_3", images: [image("image/png", PNG)] }),
    ],
    MARKER,
  );
  const unchecked = items.filter((item) => !sent.has(shape(item)));
  // The one shape that no run sent: a call's output with an image. A live
  // check must cover it.
  expect(unchecked).toEqual([
    {
      type: "function_call_output",
      call_id: "call_3",
      output: [
        { type: "input_text", text: "1\tThe deploy word is quokka." },
        { type: "input_image", image_url: DATA_URL },
      ],
    },
  ]);
});
