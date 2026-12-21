import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextReply, shownReply } from "../page/streamed.ts";
import { antigravityItems, antigravityMedia } from "./antigravity.ts";
import type { Item } from "./entries.ts";
import { newestPage, parseLines } from "./read.ts";

// The transcript of a scratch session of Antigravity CLI 1.5.16
// (BRIEF.org, "Antigravity's ACP mode"): a reply, a file write, a cancelled command, a
// background command and a steer, a cancel, /compact, and a resumed turn.
const text = readFileSync(
  join(import.meta.dir, "fixtures", "antigravity", "transcript_full.jsonl"),
  "utf8",
);
const steps = text
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));

/** The items of the step with this index. */
const itemsOf = (index: number): Item[] =>
  antigravityItems(
    steps.find((s) => s.step_index === index),
    undefined,
  );

test("a prompt is the text of its user request", () => {
  expect(itemsOf(0)).toEqual([
    {
      kind: "prompt",
      text: "Reply with the single word pong.",
      absorbed: false,
      images: [],
      id: "0",
      time: "2026-11-26T00:02:11Z",
    },
  ]);
});

test("a prompt that quotes the tags ends at the last closing one", () => {
  const [prompt] = antigravityItems(
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content:
        "<USER_REQUEST>\nThe parser cuts <USER_REQUEST>x</USER_REQUEST> here.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe time.\n</ADDITIONAL_METADATA>",
    },
    undefined,
  );
  expect(prompt).toMatchObject({
    kind: "prompt",
    text: "The parser cuts <USER_REQUEST>x</USER_REQUEST> here.",
  });
});

test("a model step gives its reply and how full the context is", () => {
  expect(itemsOf(1)).toEqual([
    {
      kind: "reply",
      text: "pong\nKIWI",
      final: true,
      time: expect.any(String),
    },
    {
      kind: "usage",
      model: "gemini-3.8-flash-low",
      tokens: 9306 + 4,
      window: null,
      spent: {
        model: "gemini-3.8-flash-low",
        life: null,
        input: 9306,
        cacheRead: 0,
        cacheWrite: 0,
        output: 4,
      },
      time: expect.any(String),
    },
  ]);
});

test("a call takes the index of the step that holds its result", () => {
  const [call] = itemsOf(3);
  expect(call).toMatchObject({
    kind: "call",
    id: "4",
    tool: "write_file",
    title: "/tmp/ama-agy-scratch/project/hello.txt",
  });
  expect(itemsOf(4)).toEqual([
    {
      kind: "result",
      id: "4",
      output: "Created file.",
      error: false,
      diff: null,
      images: [],
      time: expect.any(String),
    },
  ]);
  // A command's title is its command line, and so is its input.
  expect(itemsOf(10)[0]).toMatchObject({
    kind: "call",
    id: "11",
    title: "sleep 20 && echo done",
    input: "sleep 20 && echo done",
  });
});

test("the calls of one step take the indexes of the steps after it, in order", () => {
  const calls = antigravityItems(
    {
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "search_web", args: { query: "one" } },
        { name: "search_web", args: { query: "two" } },
      ],
    },
    undefined,
  );
  expect(calls).toMatchObject([
    { kind: "call", id: "4", title: "one" },
    { kind: "call", id: "5", title: "two" },
  ]);
});

test("a cancelled call has no result: its step never shows", () => {
  expect(itemsOf(7)[0]).toMatchObject({ kind: "call", id: "8" });
  expect(steps.some((s) => s.step_index === 8)).toBe(false);
});

test("system steps: a reminder is context, /compact a divider", () => {
  expect(itemsOf(12)).toMatchObject([{ kind: "context", label: "system" }]);
  expect(itemsOf(22)).toMatchObject([{ kind: "divider", label: "Compacted" }]);
  expect((itemsOf(22)[0] as { text: string }).text).toStartWith(
    "# Resuming from a compaction",
  );
});

test("thinking comes before the reply of its step", () => {
  const kinds = itemsOf(27).map((item) => item.kind);
  expect(kinds).toEqual(["thinking", "reply", "usage"]);
});

test("an error and a failed command", () => {
  expect(
    antigravityItems(
      {
        step_index: 5,
        source: "SYSTEM",
        type: "ERROR_MESSAGE",
        status: "DONE",
        error: "The model API is currently overloaded.",
        error_code: 429,
      },
      undefined,
    ),
  ).toMatchObject([
    {
      kind: "divider",
      label: "Error",
      text: "The model API is currently overloaded.",
    },
  ]);
  expect(
    antigravityItems(
      {
        step_index: 9,
        source: "MODEL",
        type: "RUN_COMMAND",
        status: "DONE",
        exit_code: 1,
        content:
          "Created At: x\nCompleted At: y\n\n\t\t\t\tThe command exited with code 1.\n\t\t\t\tOutput:\n\t\t\t\tama-artifact: a/0123456789abcdef A page\r\nmore\r\n",
      },
      undefined,
    ),
  ).toMatchObject([
    {
      kind: "result",
      id: "9",
      error: true,
      // The marker of ama show starts its line, as the page looks for it.
      output:
        "The command exited with code 1.\nOutput:\nama-artifact: a/0123456789abcdef A page\nmore",
    },
  ]);
});

test("the readers parse the whole file in order", () => {
  const items = parseLines(text, "antigravity");
  const prompts = items.filter((item) => item.kind === "prompt");
  expect(prompts.map((p) => (p as { text: string }).text)).toEqual([
    "Reply with the single word pong.",
    "Create a file named hello.txt in the workspace that contains the text hi.",
    "Run the shell command: rm hello.txt",
    "Run the shell command: sleep 20 && echo done. Wait for it to finish, then report its output.",
    "Also, after the command, say the word banana.",
    "Run the shell command: rm -f README.md",
    "/compact",
    "Which single word did you reply with to my very first message? Answer in one word.",
  ]);
});

test("a subagent transcript parses with its opening parent message as a prompt", () => {
  const child = readFileSync(
    join(
      import.meta.dir,
      "fixtures",
      "home",
      ".gemini",
      "antigravity-cli",
      "brain",
      "57d2eeb1-c7df-4910-8dc8-75ac75b590a8",
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    ),
    "utf8",
  );
  const items = parseLines(child, "antigravity");
  expect(items[0]).toEqual({
    kind: "prompt",
    text: "Please read note.txt in the workspace and return the secret word found inside it.",
    absorbed: false,
    images: [],
    id: "0",
    time: "2026-11-26T13:38:59Z",
  });
  expect(items.filter((i) => i.kind === "call").map((c) => c.tool)).toEqual([
    "read_file",
    "send_message",
  ]);
  expect(items.find((i) => i.kind === "reply")).toMatchObject({
    kind: "reply",
    final: true,
    text: 'I have read `note.txt` and reported the secret word ("sapphire") back to the caller.',
  });
  // Later messages or sender=system stay context, not prompts.
  const later = antigravityItems(
    {
      step_index: 36,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content:
        "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T13:39:05Z sender=57d2eeb1-c7df-4910-8dc8-75ac75b590a8 priority=MESSAGE_PRIORITY_HIGH content=hi\n</SYSTEM_MESSAGE>",
    },
    undefined,
  );
  expect(later[0]?.kind).toBe("context");
});

test("ask_question calls take their questions as title and match their GENERIC answer step", () => {
  const questionsText = readFileSync(
    join(import.meta.dir, "fixtures", "antigravity", "questions.jsonl"),
    "utf8",
  );
  const items = parseLines(questionsText, "antigravity");
  const calls = items.filter(
    (i): i is Extract<Item, { kind: "call" }> =>
      i.kind === "call" && i.tool === "ask_question",
  );
  const results = items.filter(
    (i): i is Extract<Item, { kind: "result" }> => i.kind === "result",
  );
  expect(calls.map((c) => ({ id: c.id, title: c.title }))).toEqual([
    { id: "2", title: "Which color? · Which toppings?" },
    { id: "6", title: "Which color? · Which toppings?" },
    { id: "10", title: "Pick A or B?" },
  ]);
  expect(results.map((r) => ({ id: r.id, output: r.output }))).toEqual([
    { id: "2", output: "A1: Blue\nA2: Cheese, Peppers" },
    { id: "6", output: "A1: Custom purple\nA2: Extra mushrooms" },
    { id: "10", output: "A1: User Skipped" },
  ]);
});

test("file edits from the scratch run produce honest unified diffs paired with their results", () => {
  const editsText = readFileSync(
    join(import.meta.dir, "fixtures", "antigravity", "edits.jsonl"),
    "utf8",
  );
  const items = parseLines(editsText, "antigravity");
  const resultOf = (id: string) =>
    items.find((i) => i.kind === "result" && i.id === id);

  // Step 2: write_file without Overwrite or Append creates a new file -> all lines added.
  expect(resultOf("2")).toMatchObject({
    kind: "result",
    id: "2",
    output: "Created file.",
    error: false,
    diff: [
      "--- /dev/null",
      "+++ /tmp/ama-agy-e7/project/notes.txt",
      "@@ -0,0 +1,6 @@",
      "+alpha",
      "+beta",
      "+gamma",
      "+delta",
      "+alpha",
      "+omega",
    ].join("\n"),
  });

  // Step 6: first of two parallel edit_file calls (1 replacement starting at line 2).
  expect(resultOf("6")).toMatchObject({
    kind: "result",
    id: "6",
    error: false,
    diff: [
      "--- /tmp/ama-agy-e7/project/notes.txt",
      "+++ /tmp/ama-agy-e7/project/notes.txt",
      "@@ -2,2 +2,3 @@",
      "-beta",
      "+BETA",
      "+BETA-EXTRA",
      " gamma",
    ].join("\n"),
  });

  // Step 7: second parallel edit_file call (2 replacements -> omit hunk header).
  expect(resultOf("7")).toMatchObject({
    kind: "result",
    id: "7",
    error: false,
    diff: [
      "--- /tmp/ama-agy-e7/project/notes.txt",
      "+++ /tmp/ama-agy-e7/project/notes.txt",
      "-alpha",
      "+ALPHA",
    ].join("\n"),
  });

  // Step 11: failed edit_file has no diff.
  expect(resultOf("11")).toMatchObject({
    kind: "result",
    id: "11",
    error: true,
    diff: null,
  });

  // Step 12: write_file with Append: true shows only the appended lines.
  expect(resultOf("12")).toMatchObject({
    kind: "result",
    id: "12",
    error: false,
    diff: [
      "--- /tmp/ama-agy-e7/project/notes.txt",
      "+++ /tmp/ama-agy-e7/project/notes.txt",
      "+tail",
    ].join("\n"),
  });

  // Step 17: write_file with Overwrite: true cannot know the old text -> null diff.
  expect(resultOf("17")).toMatchObject({
    kind: "result",
    id: "17",
    output: "Created file.",
    error: false,
    diff: null,
  });

  // Step 18: read_file in the same turn is not an edit -> null diff.
  expect(resultOf("18")).toMatchObject({
    kind: "result",
    id: "18",
    error: false,
    diff: null,
  });
});

test("edit_file trims long unchanged context to 3 lines with exact line numbers, and handles deletions", () => {
  const planner = {
    step_index: 10,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    tool_calls: [
      {
        name: "edit_file",
        args: {
          Path: "/tmp/app.ts",
          Target: "a\nb\nc\nd\nold\ne\nf\ng\nh",
          Replacement: "a\nb\nc\nd\nnew\ne\nf\ng\nh",
        },
      },
      {
        name: "edit_file",
        args: {
          Path: "/tmp/app.ts",
          Target: "remove me\n",
          Replacement: "",
        },
      },
    ],
  };
  const [edited] = antigravityItems(
    {
      step_index: 11,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content:
        "Made 1 replacement in /tmp/app.ts starting at line 100 (+1/-1 lines).",
    },
    planner,
  );
  expect(edited).toMatchObject({
    kind: "result",
    diff: [
      "--- /tmp/app.ts",
      "+++ /tmp/app.ts",
      "@@ -101,7 +101,7 @@",
      " b",
      " c",
      " d",
      "-old",
      "+new",
      " e",
      " f",
      " g",
    ].join("\n"),
  });

  const [deleted] = antigravityItems(
    {
      step_index: 12,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content:
        "Made 1 replacement in /tmp/app.ts starting at line 5 (+0/-1 lines).",
    },
    planner,
  );
  expect(deleted).toMatchObject({
    kind: "result",
    diff: "--- /tmp/app.ts\n+++ /tmp/app.ts\n@@ -5,1 +4,0 @@\n-remove me",
  });

  // Two changes separated by more than 6 unchanged lines split into two hunks.
  const multi = {
    step_index: 20,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    tool_calls: [
      {
        name: "edit_file",
        args: {
          Path: "/tmp/app.ts",
          Target: "a\n1\n2\n3\n4\n5\n6\n7\nb",
          Replacement: "A\n1\n2\n3\n4\n5\n6\n7\nB",
        },
      },
      {
        name: "write_file",
        args: { Path: "/tmp/empty.txt", Content: "" },
      },
    ],
  };
  expect(
    antigravityItems(
      {
        step_index: 21,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content:
          "Made 1 replacement in /tmp/app.ts starting at line 10 (+2/-2 lines).",
      },
      multi,
    )[0],
  ).toMatchObject({
    diff: [
      "--- /tmp/app.ts",
      "+++ /tmp/app.ts",
      "@@ -10,4 +10,4 @@",
      "-a",
      "+A",
      " 1",
      " 2",
      " 3",
      "@@ -15,4 +15,4 @@",
      " 5",
      " 6",
      " 7",
      "-b",
      "+B",
    ].join("\n"),
  });
  expect(
    antigravityItems(
      {
        step_index: 22,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Created file.",
      },
      multi,
    )[0],
  ).toMatchObject({
    diff: "--- /dev/null\n+++ /tmp/empty.txt",
  });
});

test("replace_file_content uses CODE_ACTION diff block directly and falls back to call arguments", () => {
  const [fromCodeAction] = antigravityItems(
    {
      step_index: 21,
      source: "MODEL",
      type: "CODE_ACTION",
      status: "DONE",
      content: [
        "Created At: 2026-11-26T10:00:00Z",
        "The following changes were made by the replace_file_content tool to: /tmp/demo.rs. If relevant, run tests.",
        "[diff_block_start]",
        "@@ -10,3 +10,3 @@",
        " fn main() {",
        "-    let x = 1;",
        "+    let x = 2;",
        " }",
        "[diff_block_end]",
      ].join("\n"),
    },
    undefined,
  );
  expect(fromCodeAction).toMatchObject({
    kind: "result",
    id: "21",
    diff: [
      "--- /tmp/demo.rs",
      "+++ /tmp/demo.rs",
      "@@ -10,3 +10,3 @@",
      " fn main() {",
      "-    let x = 1;",
      "+    let x = 2;",
      " }",
    ].join("\n"),
  });

  const planner = {
    step_index: 30,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    tool_calls: [
      {
        name: "replace_file_content",
        args: {
          TargetFile: "/tmp/demo.rs",
          TargetContent: "let x = 1;",
          ReplacementContent: "let x = 2;",
          StartLine: 10,
          EndLine: 12,
          AllowMultiple: false,
        },
      },
    ],
  };
  const [fallback] = antigravityItems(
    {
      step_index: 31,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content:
        "The following changes were made by the replace_file_content tool to: /tmp/demo.rs.",
    },
    planner,
  );
  expect(fallback).toMatchObject({
    kind: "result",
    id: "31",
    diff: "--- /tmp/demo.rs\n+++ /tmp/demo.rs\n-let x = 1;\n+let x = 2;",
  });
});

test("antigravityMedia extracts validated brain-relative image paths from prompts and tool results", () => {
  const imagesFixture = readFileSync(
    join(
      import.meta.dir,
      "fixtures",
      "home",
      ".gemini",
      "antigravity-cli",
      "brain",
      "20f424f3-aca5-472f-85ac-7fdaa75405fe",
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    ),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

  const mediaAt = (index: number) =>
    antigravityMedia(imagesFixture.find((s) => s.step_index === index));

  // Prompt with one uploaded PNG (plain path without file://).
  expect(mediaAt(0)).toEqual([
    {
      mime: "image/png",
      path: ".user_uploaded/uploaded_media_1795703287452.png",
    },
  ]);
  // Prompt with two uploaded PNGs.
  expect(mediaAt(2)).toEqual([
    {
      mime: "image/png",
      path: ".user_uploaded/uploaded_media_0_1795703291660.png",
    },
    {
      mime: "image/png",
      path: ".user_uploaded/uploaded_media_1_1795703291660.png",
    },
  ]);
  // read_file on an image (file:// URI under .system_generated/logs/media/).
  expect(mediaAt(6)).toEqual([
    {
      mime: "image/png",
      path: ".system_generated/logs/media/step_6_media_0.png",
    },
  ]);
  // MCP tool result returning an image (file:// URI under .system_generated/steps/<N>/),
  // deduplicated against the [Resource offloaded to ...] line in content.
  expect(mediaAt(13)).toEqual([
    {
      mime: "image/png",
      path: ".system_generated/steps/13/media_0.png",
    },
  ]);

  // Oversized MCP image omitted from `media` is recovered from [Resource offloaded to ...],
  // while non-image media (PDF) and unsafe paths are ignored.
  expect(
    antigravityMedia({
      step_index: 4,
      source: "MODEL",
      type: "GENERIC",
      content: [
        "Created At: x",
        "Big PNG and SVG attached.",
        "[Resource offloaded to file:///tmp/b/brain/s/.system_generated/steps/4/media_0.png]",
        "[Resource offloaded to file:///tmp/b/brain/s/.system_generated/steps/4/media_1.svg]",
        "[Resource offloaded to file:///tmp/b/brain/s/.system_generated/steps/4/notes.txt]",
        "[Resource offloaded to file:///etc/passwd.png]",
      ].join("\n"),
      media: [
        {
          mime_type: "image/svg+xml",
          uri: "file:///tmp/b/brain/s/.system_generated/steps/4/media_1.svg",
        },
        {
          mime_type: "application/pdf",
          uri: "file:///tmp/b/brain/s/.system_generated/logs/media/step_4_media_0.pdf",
        },
        {
          mime_type: "image/png",
          uri: "/tmp/b/brain/s/.user_uploaded/../../etc/secret.png",
        },
        {
          mime_type: "image/png",
          uri: "/etc/secret.png",
        },
      ],
    }),
  ).toEqual([
    {
      mime: "image/svg+xml",
      path: ".system_generated/steps/4/media_1.svg",
    },
    {
      mime: "image/png",
      path: ".system_generated/steps/4/media_0.png",
    },
  ]);

  // Prompt text mentioning [Resource offloaded to ...] is never treated as tool media.
  expect(
    antigravityMedia({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content:
        "<USER_REQUEST>\n[Resource offloaded to file:///tmp/x/.system_generated/steps/4/media_0.png]\n</USER_REQUEST>",
    }),
  ).toEqual([]);

  // Image-only prompt parses with empty text.
  expect(
    antigravityItems(
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA/>",
        media: [
          {
            mime_type: "image/png",
            uri: "/tmp/x/.user_uploaded/uploaded_media_1.png",
          },
        ],
      },
      undefined,
    ),
  ).toMatchObject([{ kind: "prompt", text: "", images: [] }]);
});

test("a reply entry takes its line's byte offset as id, staying unique across a rewind", async () => {
  // Without `at`, antigravityItems omits `id`. With `at`, reply gets String(at).
  const step = {
    step_index: 3,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    content: "Second answer.",
    created_at: "2026-11-26T18:50:00Z",
  };
  expect(antigravityItems(step, undefined)[0]).not.toHaveProperty("id");
  expect(antigravityItems(step, undefined, 4044)[0]).toMatchObject({
    kind: "reply",
    id: "4044",
    text: "Second answer.",
  });

  // Across a rewind, step_index 3 appears twice in the append-only file.
  // Byte-offset IDs keep the two replies distinct so shownReply never hides
  // the post-rewind streamed reply behind the rewound entry.
  const dir = await mkdtemp(join(tmpdir(), "ama-agy-reply-id-"));
  try {
    const id = "11111111-2222-3333-4444-555555555555";
    const logsDir = join(dir, "brain", id, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    const file = join(logsDir, "transcript_full.jsonl");
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nFirst\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Reply one",
      }),
      JSON.stringify({
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nOld branch\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Old reply at step 3",
      }),
      JSON.stringify({
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nNew branch\n</USER_REQUEST>",
      }),
    ];
    const beforeNewReply = `${lines.join("\n")}\n`;
    await writeFile(file, beforeNewReply);
    const nextOffset = Buffer.byteLength(beforeNewReply);
    const agent = {
      conversation: {
        agent: "antigravity",
        kind: "id",
        value: id,
        configDir: dir,
      },
    };
    const pageBefore = await newestPage(agent, null);
    expect(pageBefore).not.toBeNull();
    const streamed = nextReply(null, {
      id: String(nextOffset),
      at: 0,
      text: "New reply at step 3",
    });
    // Still shown even though an earlier rewound reply at step_index 3 is loaded.
    expect(shownReply(streamed, true, pageBefore?.entries ?? [])).toEqual(
      streamed,
    );
    // Once the new PLANNER_RESPONSE lands at nextOffset, shownReply drops it.
    const newReplyLine = `${JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      content: "New reply at step 3",
    })}\n`;
    await writeFile(file, beforeNewReply + newReplyLine);
    const pageAfter = await newestPage(agent, null);
    const replies = (pageAfter?.entries ?? []).filter(
      (e) => e.kind === "reply",
    );
    expect(replies.map((r) => r.id)).toEqual([
      String(Buffer.byteLength(`${lines[0]}\n`)),
      String(Buffer.byteLength(`${lines.slice(0, 3).join("\n")}\n`)),
      String(nextOffset),
    ]);
    expect(shownReply(streamed, true, pageAfter?.entries ?? [])).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
