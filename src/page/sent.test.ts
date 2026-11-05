import { expect, test } from "bun:test";
import { claudeItems } from "../conversation/claude.ts";
import { codexItems } from "../conversation/codex.ts";
import { clip, type Entry } from "../conversation/entries.ts";
import { unrecorded, without } from "./sent.ts";

const prompt = (text: string, queued = false): Entry => ({
  at: 0,
  n: 0,
  time: null,
  kind: "prompt",
  text,
  queued,
  images: [],
});
const reply = (text: string): Entry => ({
  at: 0,
  n: 0,
  time: null,
  kind: "reply",
  text,
  final: true,
});

test("a prompt with the same text takes a sent prompt away", () => {
  expect(unrecorded(["fix it"], [prompt("fix it")])).toEqual([]);
});

test("a long prompt with outer whitespace stays whole and takes its sent prompt away, from each parser through clip", () => {
  // The page sends what Robert typed, and keeps it trimmed as the mark.
  const typed = ` \n${"a".repeat(3_000)}${"b".repeat(3_000)}\n `;
  const time = "2026-11-02T10:00:00.000Z";
  const lines = {
    claude: claudeItems(
      {
        type: "user",
        timestamp: time,
        message: { role: "user", content: typed },
      },
      undefined,
    ),
    "codex legacy": codexItems(
      {
        timestamp: time,
        type: "event_msg",
        payload: { type: "user_message", message: typed },
      },
      undefined,
    ),
    "codex paginated": codexItems(
      {
        timestamp: time,
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "UserMessage",
            content: [{ type: "text", text: typed }],
          },
        },
      },
      undefined,
    ),
  };
  for (const [parser, items] of Object.entries(lines)) {
    const entries = items
      .filter((item) => item.kind !== "usage")
      .map((item) => clip({ ...item, at: 0, n: 0 }));
    expect(entries.map((e) => [parser, e.kind, e.clipped])).toEqual([
      [parser, "prompt", undefined],
    ]);
    expect(unrecorded([typed.trim()], entries)).toEqual([]);
  }
});

test("a pasted prompt that Claude wraps and whose tabs it turns into spaces takes its sent prompt away", () => {
  // As measured with a real Claude agent: Herdr pastes a multi-line prompt,
  // and Claude records it wrapped, with each tab as four spaces.
  const sent = "Fix the build.\n\n- one\n\ttwo";
  const line = {
    type: "user",
    timestamp: "2026-11-03T13:15:00.000Z",
    origin: { kind: "human" },
    message: {
      role: "user",
      content:
        '\n\n<pasted_content id="f377">\nFix the build.\n\n- one\n    two\n</pasted_content id="f377">\n',
    },
  };
  const entries = claudeItems(line, undefined)
    .filter((item) => item.kind !== "usage")
    .map((item, n) => clip({ ...item, at: 0, n }));
  expect(unrecorded([sent], entries)).toEqual([]);
});

test("a queued prompt counts too", () => {
  expect(unrecorded(["fix it"], [prompt("fix it", true)])).toEqual([]);
});

test("other entries and other texts leave the sent prompts", () => {
  const sent = ["fix it", "then test"];
  expect(
    unrecorded(sent, [reply("fix it"), prompt("fix"), prompt("test")]),
  ).toEqual(sent);
});

test("each prompt entry takes away one sent prompt, the oldest first", () => {
  expect(unrecorded(["go", "stop", "go"], [prompt("go")])).toEqual([
    "stop",
    "go",
  ]);
  expect(unrecorded(["go", "go"], [prompt("go"), prompt("go")])).toEqual([]);
});

test("a failed send takes its prompt away", () => {
  expect(without(["a", "b", "a"], "a")).toEqual(["b", "a"]);
  // The transcript recorded it already: nothing changes.
  expect(without(["b"], "a")).toEqual(["b"]);
});
