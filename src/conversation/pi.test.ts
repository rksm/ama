import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { forPage, type Item, isShown } from "./entries.ts";
import { piItems } from "./pi.ts";

// An invented session. Line n has the ID "a00000nn" and the time 09:nn.
const lines: unknown[] = readFileSync(
  join(import.meta.dir, "fixtures", "pi", "session.jsonl"),
  "utf8",
)
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));

/**
 * The items of line n, counted from 1, after the line before it. All but
 * the usage, which has a test of its own.
 */
const itemsAt = (n: number) =>
  piItems(lines[n - 1], lines[n - 2])
    .filter(isShown)
    .map(forPage);
const time = (n: number) =>
  `2026-10-30T09:${String(n).padStart(2, "0")}:00.000Z`;

test("bookkeeping lines make no items", () => {
  // The header, a model change, a thinking level, the system prompt, the
  // session name, and an extension's state. Line 2, the root, follows the
  // header without a branch divider.
  for (const n of [1, 2, 3, 4, 5, 6]) expect(itemsAt(n)).toEqual([]);
});

test("a prompt with an image", () => {
  expect(itemsAt(7)).toEqual([
    {
      kind: "prompt",
      text: "Why does the logo look blurry?",
      absorbed: false,
      images: [
        {
          mime: "image/png",
          bytes: 9,
          data: "data:image/png;base64,iVBORw0KGgo=",
        },
      ],
      time: time(7),
      id: "a0000007",
    },
  ]);
});

test("an assistant message: thinking with text, a reply, and a call", () => {
  // The redacted thinking block has no text, so it makes no item.
  expect(itemsAt(8)).toEqual([
    { kind: "thinking", text: "The logo may be scaled up.", time: time(8) },
    // The message's time, which the RPC events of the reply name too.
    {
      kind: "reply",
      text: "I'll check the image size.",
      final: true,
      time: time(8),
      id: "1793351280000",
    },
    {
      kind: "call",
      id: "toolu_01",
      tool: "bash",
      title: "identify logo.png",
      input: "identify logo.png\necho done",
      time: time(8),
    },
  ]);
});

test("tool results carry their output, error, and images", () => {
  expect(itemsAt(9)).toEqual([
    {
      kind: "result",
      id: "toolu_01",
      output: "identify: command not found\n\nCommand exited with code 127",
      error: true,
      diff: null,
      images: [],
      time: time(9),
    },
  ]);
  expect(itemsAt(13)).toEqual([
    {
      kind: "result",
      id: "toolu_03",
      output: "Read image file [image/png]",
      error: false,
      diff: null,
      images: [
        {
          mime: "image/png",
          bytes: 9,
          data: "data:image/png;base64,iVBORw0KGgo=",
        },
      ],
      time: time(13),
    },
  ]);
});

test("an edit names its file, and its result holds Pi's unified patch", () => {
  const args = {
    path: "/tmp/demo/header.css",
    edits: [{ oldText: "width: 128px;", newText: "width: 64px;" }],
  };
  expect(itemsAt(10)).toEqual([
    {
      kind: "call",
      id: "toolu_02",
      tool: "edit",
      title: "/tmp/demo/header.css",
      input: JSON.stringify(args, null, 2),
      time: time(10),
    },
  ]);
  expect(itemsAt(11)).toEqual([
    {
      kind: "result",
      id: "toolu_02",
      output: "Successfully replaced 1 block(s) in /tmp/demo/header.css.",
      error: false,
      diff: "--- /tmp/demo/header.css\n+++ /tmp/demo/header.css\n@@ -1,3 +1,3 @@\n .logo {\n-  width: 128px;\n+  width: 64px;\n }\n",
      images: [],
      time: time(11),
    },
  ]);
});

test("a skill call shows as /skill:, with the skill text as context", () => {
  expect(itemsAt(15)).toEqual([
    {
      kind: "prompt",
      text: "/skill:review the header change",
      absorbed: false,
      images: [],
      time: time(15),
      id: "a0000015",
    },
    {
      kind: "context",
      label: "Skill review",
      text: '<skill name="review" location="/tmp/skills/review/SKILL.md">\nReview the change for bugs.\n</skill>',
      time: time(15),
    },
  ]);
});

test("a shell command the user ran is a call and its result", () => {
  expect(itemsAt(16)).toEqual([
    {
      kind: "call",
      id: "a0000016",
      tool: "bash",
      title: "git status --short",
      input: "git status --short",
      time: time(16),
    },
    {
      kind: "result",
      id: "a0000016",
      output: " M header.css\n",
      error: false,
      diff: null,
      images: [],
      time: time(16),
    },
  ]);
});

test("custom messages are context, whether Pi shows them or not", () => {
  expect([...itemsAt(17), ...itemsAt(18)]).toEqual([
    {
      kind: "context",
      label: "subagent-notification",
      text: "Subagent finished: the build passes.",
      time: time(17),
    },
    {
      kind: "context",
      label: "nudge",
      text: "Remember to run the tests.",
      time: time(18),
    },
  ]);
});

test("a compaction is a divider with its summary", () => {
  expect(itemsAt(19)).toEqual([
    {
      kind: "divider",
      label: "Compacted",
      text: "The user asked why the logo looked blurry. The agent halved its width.",
      time: time(19),
    },
  ]);
});

test("an error and an interruption end with a divider", () => {
  expect(itemsAt(20)).toEqual([
    {
      kind: "divider",
      label: "Error",
      text: "overloaded_error: Overloaded",
      time: time(20),
    },
  ]);
  expect(itemsAt(21)).toEqual([
    {
      kind: "reply",
      text: "Let me also",
      final: true,
      time: time(21),
      id: "1793352060000",
    },
    { kind: "divider", label: "Interrupted", text: "", time: time(21) },
  ]);
});

test("a prompt on another branch keeps its text", () => {
  // Line 22 continues from line 14, not from line 21.
  const prompt: Item = {
    kind: "prompt",
    text: "Try a sharper image instead.",
    absorbed: false,
    images: [],
    time: time(22),
    id: "a0000022",
  };
  expect(piItems(lines[21], undefined)).toEqual([prompt]);
});

test("a branch summary keeps its text after the rewind", () => {
  expect(piItems(lines[22], undefined)).toEqual([
    {
      kind: "divider",
      label: "Branch summary",
      text: "The user asked for a sharper image. Nothing changed yet.",
      time: time(23),
    },
  ]);
  // Line 24 continues from the summary.
  expect(itemsAt(24)).toEqual([
    {
      kind: "prompt",
      text: "Keep the CSS fix.",
      absorbed: false,
      images: [],
      time: time(24),
      id: "a0000024",
    },
  ]);
});

test("an assistant message's usage names its model, whose window only Pi's catalog knows", () => {
  expect(piItems(lines[7], lines[6]).at(-1)).toEqual({
    kind: "usage",
    tokens: 160,
    window: null,
    model: "anthropic/claude-sonnet-4-5",
    // What the stats count of the call, with Pi's own cost.
    spent: {
      model: "claude-sonnet-4-5",
      input: 120,
      cacheRead: 0,
      cacheWrite: 0,
      output: 40,
      cost: 0.001,
    },
    time: time(8),
  });
});

test("a call keeps its tool's arguments as the session holds them", () => {
  expect(piItems(lines[9], lines[8])[0]).toMatchObject({
    kind: "call",
    arguments: {
      path: "/tmp/demo/header.css",
      edits: [{ oldText: "width: 128px;", newText: "width: 64px;" }],
    },
  });
});

test("a command that the user ran says whether Pi kept it from the model", () => {
  const command = (excludeFromContext?: boolean) =>
    piItems(
      {
        type: "message",
        id: "b1",
        parentId: null,
        message: {
          role: "bashExecution",
          command: "ls",
          output: "",
          exitCode: 0,
          excludeFromContext,
        },
      },
      undefined,
    )[0];
  expect(command()).toMatchObject({ byUser: "seen" });
  expect(command(true)).toMatchObject({ byUser: "hidden" });
});

test("non-assistant Pi usage entries emit hidden spend items without a model, while aborted/errored assistant messages keep theirs", () => {
  const usage = {
    input: 100,
    output: 20,
    cacheRead: 500,
    cacheWrite: 10,
    totalTokens: 630,
    cost: { total: 0.0025 },
  };
  const expected: Item = {
    kind: "spend",
    spent: {
      input: 100,
      cacheRead: 500,
      cacheWrite: 10,
      output: 20,
      cost: 0.0025,
    },
    time: time(30),
  };
  const nonAssistant = [
    {
      type: "usage",
      kind: "cache_warm",
      model: "other/model",
      usage,
      timestamp: time(30),
    },
    { type: "compaction", summary: "short", usage, timestamp: time(30) },
    { type: "branch_summary", summary: "branch", usage, timestamp: time(30) },
    {
      type: "message",
      timestamp: time(30),
      message: { role: "toolResult", toolCallId: "t1", content: "ok", usage },
    },
  ];
  for (const line of nonAssistant) {
    const items = piItems(line, undefined);
    expect(items.find((i) => i.kind === "spend")).toEqual(expected);
    expect(isShown(expected)).toBe(false);
    expect(items.some((i) => i.kind === "usage")).toBe(false);
  }
  const assistantWithModel: Item = {
    kind: "spend",
    spent: { ...expected.spent, model: "claude-sonnet-4-5" },
    time: time(30),
  };
  for (const stopReason of ["aborted", "error"]) {
    const items = piItems(
      {
        type: "message",
        timestamp: time(30),
        message: {
          role: "assistant",
          stopReason,
          errorMessage: "boom",
          content: [],
          model: "claude-sonnet-4-5",
          usage,
        },
      },
      undefined,
    );
    expect(items.find((i) => i.kind === "spend")).toEqual(assistantWithModel);
    expect(items.some((i) => i.kind === "usage")).toBe(false);
  }
});
