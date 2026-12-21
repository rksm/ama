import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { grokItems } from "./grok.ts";

// An invented session. Line n has the time 09:00:00 plus n seconds in
// _meta.agentTimestampMs, except the last line, which has only seconds.
const lines: unknown[] = readFileSync(
  join(import.meta.dir, "fixtures", "grok", "updates.jsonl"),
  "utf8",
)
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));

/** The items of line n, counted from 1. */
const itemsAt = (n: number) => grokItems(lines[n - 1], lines[n - 2]);
const time = (n: number) =>
  `2026-10-30T09:00:${String(n).padStart(2, "0")}.000Z`;

test("prompts, replies, and thinking", () => {
  expect([...itemsAt(2), ...itemsAt(3), ...itemsAt(4)]).toEqual([
    {
      kind: "prompt",
      text: "Add a --verbose flag to the CLI.",
      absorbed: false,
      images: [],
      time: time(2),
    },
    {
      kind: "thinking",
      text: "The flags are parsed in src/cli.rs.",
      time: time(3),
    },
    {
      kind: "reply",
      text: "I'll look at the flag parser first.",
      final: true,
      time: time(4),
    },
  ]);
});

test("a message that Grok hides is context, such as a reminder", () => {
  const text =
    "<system-reminder>\nA background task finished.\n</system-reminder>";
  const line = {
    params: {
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
        _meta: { promptIndex: 1, hideFromScrollback: true },
      },
    },
  };
  expect(grokItems(line, undefined)).toEqual([
    { kind: "context", label: "system-reminder", text, time: null },
  ]);
});

test("a call names its tool and what it works on", () => {
  expect([...itemsAt(5), ...itemsAt(12)]).toEqual([
    {
      kind: "call",
      id: "call_read_1",
      tool: "read_file",
      title: "/tmp/demo/src/cli.rs",
      input: JSON.stringify(
        { target_file: "/tmp/demo/src/cli.rs", limit: 200 },
        null,
        2,
      ),
      arguments: { target_file: "/tmp/demo/src/cli.rs", limit: 200 },
      time: time(5),
    },
    {
      kind: "call",
      id: "call_bash_1",
      tool: "run_terminal_command",
      title: "cargo test",
      input: "cargo test\ncargo clippy",
      arguments: {
        command: "cargo test\ncargo clippy",
        description: "Run the tests",
      },
      time: time(12),
    },
  ]);
});

test("a web search on Grok's server makes no items", () => {
  // It has no query and gets no result.
  expect(itemsAt(16)).toEqual([]);
});

test("only the update with the final status is a result", () => {
  expect(itemsAt(6)).toEqual([]);
  expect(itemsAt(7)).toEqual([
    {
      kind: "result",
      id: "call_read_1",
      output: "fn main() {\n    let verbose = false;\n}",
      error: false,
      diff: null,
      images: [],
      time: time(7),
    },
  ]);
});

test("an edit's diff holds the removed and the added lines", () => {
  expect(itemsAt(9)).toEqual([
    {
      kind: "result",
      id: "call_edit_1",
      output: "",
      error: false,
      diff: "--- /tmp/demo/src/cli.rs\n+++ /tmp/demo/src/cli.rs\n-let verbose = false;\n+let verbose = args.verbose;\n+log(verbose);",
      images: [],
      time: time(9),
    },
  ]);
  // A new file has no old text.
  const [created] = itemsAt(11);
  expect(created?.kind === "result" && created.diff).toBe(
    "--- /tmp/demo/NOTES.md\n+++ /tmp/demo/NOTES.md\n+# Notes\n+\n+The CLI takes --verbose.",
  );
});

test("a failed call is an error", () => {
  expect(itemsAt(13)).toEqual([
    {
      kind: "result",
      id: "call_bash_1",
      output: "error: 1 test failed",
      error: true,
      diff: null,
      images: [],
      time: time(13),
    },
  ]);
});

test("a result without content shows the raw output", () => {
  const rawOutput = {
    type: "MCP",
    tool_name: "issues_list",
    server_name: "tracker",
    output: { OkayOutput: "2 open issues" },
  };
  expect(itemsAt(15)).toEqual([
    {
      kind: "result",
      id: "call_mcp_1",
      output: JSON.stringify(rawOutput, null, 2),
      error: false,
      diff: null,
      images: [],
      time: time(15),
    },
  ]);
});

test("plans, subagents, and dropped images are context", () => {
  expect([17, 18, 19, 20].flatMap(itemsAt)).toEqual([
    {
      kind: "context",
      label: "Plan",
      text: "- Parse the flag (completed)\n- Log when verbose (in_progress)",
      time: time(17),
    },
    {
      kind: "context",
      label: "Subagent started",
      text: "explore: Find the flag parser",
      time: time(18),
    },
    {
      kind: "context",
      label: "Subagent completed",
      text: "The parser is in src/cli.rs.",
      time: time(19),
    },
    {
      kind: "context",
      label: "Image dropped",
      text: "Dropped screenshot.png: the model takes no images.",
      time: time(20),
    },
  ]);
});

test("a cancelled or failed turn is a divider", () => {
  expect([22, 23, 24].flatMap(itemsAt)).toEqual([
    { kind: "divider", label: "Interrupted", text: "", time: time(22) },
    {
      kind: "divider",
      label: "Error",
      text: "the model API returned 500",
      time: time(23),
    },
  ]);
});

test("hooks, retries, modes, and background tasks make no items", () => {
  for (const n of [1, 21, 25, 26]) expect(itemsAt(n)).toEqual([]);
});

test("without agentTimestampMs, the time comes from the line's seconds", () => {
  expect(itemsAt(27)).toEqual([
    {
      kind: "prompt",
      text: "Thanks.",
      absorbed: false,
      images: [],
      time: "2026-10-30T09:10:00.000Z",
    },
  ]);
});
