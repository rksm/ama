import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codexItems } from "./codex.ts";
import { forPage, image, isShown } from "./entries.ts";

const fixtures = join(import.meta.dir, "fixtures", "codex");

// Invented lines in the shapes of real ones. A test finds a line by its
// "fixture" label, which real lines lack. Lines without a label must make
// no items.
function lines(file: string): Record<string, unknown>[] {
  const text = readFileSync(join(fixtures, file), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

const paginated = lines("paginated.jsonl");
const legacy = lines("legacy.jsonl");
/** The start of a subagent's rollout, after the copy of its parent's history. */
const child = lines("child.jsonl");

/** The items of the labeled line, with the line before it as `previous`. */
function items(rollout: Record<string, unknown>[], label: string) {
  const i = rollout.findIndex((l) => l.fixture === label);
  if (i === -1) throw new Error(`no fixture line ${label}`);
  return codexItems(rollout[i], rollout[i - 1]).map(forPage);
}

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("bookkeeping, injected context, and the response items that repeat items make nothing", () => {
  for (const rollout of [paginated, legacy, child]) {
    rollout.forEach((line, i) => {
      if (line.fixture || line.type === "turn_context") return;
      expect(codexItems(line, rollout[i - 1])).toEqual([]);
    });
  }
});

test("a turn context names the model and effort of the turn's calls, for the stats", () => {
  const context = paginated.find((line) => line.type === "turn_context");
  expect(codexItems(context, undefined)).toEqual([
    {
      kind: "model",
      model: "gpt-5.6",
      effort: "low",
      life: null,
      time: "2026-11-01T10:00:05.000Z",
    },
  ]);
});

test("paginated: a prompt, with the pasted image from the line before", () => {
  expect(items(paginated, "prompt")).toEqual([
    {
      kind: "prompt",
      text: "[Image #1] The cart badge covers the logo.",
      absorbed: false,
      images: [image("image/png", PNG)],
      time: "2026-11-01T10:00:08.000Z",
      id: "0aa00000-0000-7000-8000-00000000000b",
    },
  ]);
});

test("paginated: a prompt whose image line the reader cut names that line", () => {
  const prompt = paginated.find((l) => l.fixture === "prompt");
  const large = {
    kind: "large",
    label: "response_item message input_text",
    bytes: 3_600_000,
    time: null,
    at: 1234,
    n: 0,
  };
  expect(codexItems(prompt, large)).toEqual([
    {
      kind: "prompt",
      text: "[Image #1] The cart badge covers the logo.",
      absorbed: false,
      images: [],
      time: "2026-11-01T10:00:08.000Z",
      imageLine: { at: 1234, bytes: 3_600_000, count: 1 },
      id: "0aa00000-0000-7000-8000-00000000000b",
    },
  ]);
  // Without the line before it, the prompt cannot tell where its images are.
  expect(codexItems(prompt, undefined)).toMatchObject([{ images: [] }]);
  expect(codexItems(prompt, undefined)[0]).not.toHaveProperty("imageLine");
});

test("paginated: commentary is a progress note, a final answer is final", () => {
  // The item's ID, which the app-server's deltas of the reply name too.
  expect(items(paginated, "commentary")).toEqual([
    {
      kind: "reply",
      text: "I'll look for the badge styles first.",
      final: false,
      time: expect.any(String),
      id: "msg_a1",
    },
  ]);
  expect(items(paginated, "final")).toMatchObject([
    {
      kind: "reply",
      text: "The badge sits 4px lower now, and the cart tests pass.",
      final: true,
    },
  ]);
});

test("paginated: async questions are a call each, and their answers its result", () => {
  const rollout = lines("async-question.jsonl");
  const id = (i: number) =>
    JSON.stringify(["request_user_input_async", "call_demo_async", i]);
  expect(items(rollout, "async-question")).toEqual([
    {
      kind: "call",
      id: id(0),
      tool: "request_user_input_async",
      title: "Which auth method should the API use?",
      input: JSON.stringify(
        {
          questions: [
            {
              title: "Which auth method should the API use?",
              options: ["JWT tokens", "Session cookies"],
            },
          ],
        },
        null,
        2,
      ),
      time: "2026-11-06T10:00:02.000Z",
    },
    expect.objectContaining({
      kind: "call",
      id: id(1),
      title: "Which port should it listen on?",
    }),
  ]);
  // Codex sends a list of answers, and its desktop app one answer alone.
  expect(items(rollout, "async-answer")).toEqual([
    {
      kind: "result",
      id: id(0),
      output: "JWT tokens",
      error: false,
      diff: null,
      images: [],
      time: "2026-11-06T10:00:20.000Z",
    },
  ]);
  expect(items(rollout, "async-answer-object")).toMatchObject([
    { kind: "result", id: id(1), output: "8080" },
  ]);
  // Text around the tags makes a prompt.
  const answer = rollout.find((l) => l.fixture === "async-answer") as {
    payload: { item: { content: { text: string }[] } };
  };
  const quoted = structuredClone(answer);
  const block = quoted.payload.item.content[0] as { text: string };
  block.text = `Quoted: ${block.text}`;
  expect(codexItems(quoted, undefined)).toMatchObject([
    { kind: "prompt", text: block.text },
  ]);
});

test("paginated: only reasoning with a summary is thinking", () => {
  expect(items(paginated, "reasoning-summary")).toMatchObject([
    {
      kind: "thinking",
      text: "**Checking the layout**\n\nThe badge sits above the logo.",
    },
  ]);
});

test("paginated: a command, its folder, and its output", () => {
  expect(items(paginated, "command")).toEqual([
    {
      kind: "call",
      id: "call_c1",
      tool: "shell",
      title: "rg -n badge src",
      input: "# in /home/dev/shop\nrg -n badge src",
      time: "2026-11-01T10:00:13.000Z",
    },
    {
      kind: "result",
      id: "call_c1",
      output: "src/cart.css:12:.badge { top: 0; }\n",
      error: false,
      diff: null,
      images: [],
      time: "2026-11-01T10:00:13.000Z",
    },
  ]);
});

test("paginated: a command that exits with an error, titled by its first line", () => {
  expect(items(paginated, "command-failed")).toMatchObject([
    { kind: "call", title: "npm test -- cart" },
    { kind: "result", output: "1 failing: the badge overlaps\n", error: true },
  ]);
});

test("paginated: a file change is one unified diff, renames and new and deleted files too", () => {
  const paths = [
    "/home/dev/shop/src/cart.css",
    "/home/dev/shop/src/util.ts → /home/dev/shop/src/helpers.ts",
    "/home/dev/shop/src/badge.css",
    "/home/dev/shop/src/old.css",
  ];
  expect(items(paginated, "file-change")).toMatchObject([
    {
      kind: "call",
      id: "call_f1",
      tool: "patch",
      title: paths.join(", "),
      input: paths.join("\n"),
    },
    {
      kind: "result",
      id: "call_f1",
      output:
        "Success. Updated the following files:\nM src/cart.css\nM src/helpers.ts\nA src/badge.css\nD src/old.css\n",
      error: false,
      diff: [
        "--- /home/dev/shop/src/cart.css",
        "+++ /home/dev/shop/src/cart.css",
        "@@ -12 +12 @@",
        "-.badge { top: 0; }",
        "+.badge { top: 4px; }",
        "--- /home/dev/shop/src/util.ts",
        "+++ /home/dev/shop/src/helpers.ts",
        "@@ -1 +1 @@",
        "-export const a = 1;",
        "+export const a = 2;",
        "--- /dev/null",
        "+++ /home/dev/shop/src/badge.css",
        "@@ -0,0 +1,3 @@",
        "+.badge {",
        "+  right: 0;",
        "+}",
        "--- /home/dev/shop/src/old.css",
        "+++ /dev/null",
        "@@ -1,1 +0,0 @@",
        "-.old {}",
        "",
      ].join("\n"),
    },
  ]);
});

test("paginated: an MCP call with its arguments, its result, and its images", () => {
  expect(items(paginated, "mcp")).toMatchObject([
    {
      kind: "call",
      id: "call_m1",
      tool: "linear.get_issue",
      title: '{"id":"SHOP-12","includeComments":false}',
      input: '{\n  "id": "SHOP-12",\n  "includeComments": false\n}',
    },
    {
      kind: "result",
      id: "call_m1",
      output: "SHOP-12: The badge covers the logo",
      error: false,
      images: [image("image/png", PNG)],
    },
  ]);
});

test("paginated: a failed MCP call shows its error", () => {
  expect(items(paginated, "mcp-failed")).toMatchObject([
    { kind: "call", tool: "linear.save_comment" },
    { kind: "result", output: "tool call failed: timed out", error: true },
  ]);
});

test("paginated: a viewed image shows its path, and the script's output shows the image", () => {
  expect(items(paginated, "image-view")).toEqual([
    {
      kind: "call",
      id: "call_v1",
      tool: "view_image",
      title: "/home/dev/shop/shots/cart.png",
      input: "/home/dev/shop/shots/cart.png",
      time: "2026-11-01T10:00:24.000Z",
    },
  ]);
  expect(items(paginated, "script-images")).toEqual([
    {
      kind: "result",
      id: "call_s2",
      output: "Script completed\nWall time 0.2 seconds\nOutput:\n\ncart.png",
      error: false,
      diff: null,
      images: [image("image/png", PNG)],
      time: "2026-11-01T10:00:25.000Z",
      repeated: true,
    },
  ]);
});

test("paginated: a script and its output are calls that the items repeat, so that one without output shows", () => {
  expect(items(paginated, "script")).toEqual([
    {
      kind: "call",
      id: "call_s1",
      tool: "exec",
      title: 'const r = await tools.exec_command({cmd: "rg -n badge src"});',
      input:
        'const r = await tools.exec_command({cmd: "rg -n badge src"});\ntext(r.output);',
      time: "2026-11-01T10:00:11.000Z",
      repeated: true,
    },
  ]);
  expect(items(paginated, "script-output")).toMatchObject([
    { kind: "result", id: "call_s1", repeated: true, images: [] },
  ]);
  // The call that a SIGKILL cut off: the rollout has its script and no
  // output, and no item. Recorded lines at the kill, without instructions.
  const rollout = lines("cut-off.jsonl");
  const shown = rollout
    .flatMap((line, i) => codexItems(line, rollout[i - 1]))
    .filter(isShown);
  expect(shown.map((item) => item.kind)).toEqual(["prompt", "call"]);
  expect(shown[1]).toMatchObject({
    id: "call_5b568ed09b9c44cb9eef13932429df2b",
    title: expect.stringContaining("echo E4TOKEN-codex >> tokens.txt"),
    repeated: true,
  });
});

test("paginated: a web search with its results, and a sleep", () => {
  expect(items(paginated, "web-search")).toMatchObject([
    {
      kind: "call",
      id: "ws_1",
      tool: "web_search",
      title: "css badge covers logo",
    },
    {
      kind: "result",
      id: "ws_1",
      output:
        "z-index - CSS\nhttps://developer.mozilla.org/en-US/docs/Web/CSS/z-index\n\nStacking contexts\nhttps://example.org/stacking",
    },
  ]);
  expect(items(paginated, "sleep")).toMatchObject([
    { kind: "call", tool: "sleep", title: "30 s" },
  ]);
});

test("paginated: a subagent's start is its spawn_agent call, with the call's ID", () => {
  const time = "2026-11-01T10:00:31.000Z";
  expect(items(paginated, "subagent")).toEqual([
    {
      kind: "call",
      id: "call_g1",
      tool: "spawn_agent",
      title: "/root/reviewer",
      input: "/root/reviewer",
      time,
    },
    {
      kind: "result",
      id: "call_g1",
      output: "thread 0aa00000-0000-7000-8000-00000000000c",
      error: false,
      diff: null,
      images: [],
      time,
    },
  ]);
});

test("paginated: other subagent activity and a subagent's report are context", () => {
  expect(items(paginated, "subagent-completed")).toMatchObject([
    { kind: "context", label: "Subagent completed", text: "/root/reviewer" },
  ]);
  expect(items(paginated, "agent-message")).toMatchObject([
    {
      kind: "context",
      label: "Message from /root/reviewer",
      text: "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/reviewer\nPayload:\nThe badge fix looks right.",
    },
  ]);
  expect(items(paginated, "collab")).toMatchObject([
    { kind: "context", label: "Subagent wait" },
  ]);
});

test("a subagent's task from its parent is a prompt, its encrypted part marked", () => {
  expect(items(child, "task")).toEqual([
    {
      kind: "prompt",
      text: "Message Type: NEW_TASK\nTask name: /root/reviewer\nSender: /root\nPayload:\n\n(encrypted)",
      absorbed: false,
      images: [],
      time: "2026-11-01T10:00:31.500Z",
    },
  ]);
});

test("a compaction shows once, with its message when it has one", () => {
  expect(items(paginated, "compacted")).toMatchObject([
    {
      kind: "divider",
      label: "Compacted",
      text: "The badge moved 4px down. The cart tests pass.",
    },
  ]);
  expect(items(legacy, "compacted")).toMatchObject([
    { kind: "divider", label: "Compacted", text: "" },
  ]);
});

test("an interruption and a rollback are dividers", () => {
  expect(items(paginated, "aborted")).toMatchObject([
    { kind: "divider", label: "Interrupted", text: "" },
  ]);
  expect(items(paginated, "rolled-back")).toMatchObject([
    { kind: "divider", label: "Rolled back", text: "2 turns" },
  ]);
});

test("paginated: an unknown item shows as a note", () => {
  expect(items(paginated, "unknown")).toMatchObject([
    {
      kind: "context",
      label: "HookRun",
      text: '{\n  "type": "HookRun",\n  "id": "hook_1",\n  "hook": "stop",\n  "status": "completed"\n}',
    },
  ]);
});

test("legacy: prompts with images, replies, reasoning, and plans", () => {
  expect(items(legacy, "prompt")).toEqual([
    {
      kind: "prompt",
      text: "Add a coupon field to the checkout.",
      absorbed: false,
      images: [image("image/png", PNG)],
      time: "2026-08-01T09:00:06.000Z",
    },
  ]);
  expect(items(legacy, "commentary")).toMatchObject([
    { kind: "reply", text: "I'll find the checkout form.", final: false },
  ]);
  // A legacy event names no item.
  expect(items(legacy, "commentary")[0]).not.toHaveProperty("id");
  expect(items(legacy, "final")).toMatchObject([
    { kind: "reply", final: true },
  ]);
  expect(items(legacy, "reasoning")).toMatchObject([
    { kind: "thinking", text: "**Finding the checkout form**" },
  ]);
  expect(items(legacy, "plan")).toMatchObject([
    {
      kind: "reply",
      text: "1. Add the field.\n2. Check the code on submit.",
      final: true,
    },
  ]);
});

test("legacy: a shell call, and its output with an error in the header", () => {
  expect(items(legacy, "shell-call")).toEqual([
    {
      kind: "call",
      id: "call_l1",
      tool: "shell",
      title: "npm run lint",
      input: "# in /home/dev/shop\nnpm run lint",
      time: "2026-08-01T09:00:11.000Z",
    },
  ]);
  expect(items(legacy, "shell-output")).toMatchObject([
    {
      kind: "result",
      id: "call_l1",
      output: expect.stringContaining('npm error Missing script: "lint"'),
      error: true,
    },
  ]);
});

test("legacy: a script and its output with images", () => {
  expect(items(legacy, "script-call")).toMatchObject([
    {
      kind: "call",
      id: "call_s1",
      tool: "exec",
      title: 'const r = await tools.exec_command({cmd: "ls src"});',
    },
  ]);
  expect(items(legacy, "script-output")).toMatchObject([
    {
      kind: "result",
      id: "call_s1",
      output:
        "Script completed\nWall time 0.4 seconds\nOutput:\n\ncart.ts\ncheckout.ts\n",
      error: false,
      images: [image("image/png", PNG)],
    },
  ]);
});

test("legacy: a patch is titled by its files", () => {
  expect(items(legacy, "patch-call")).toMatchObject([
    {
      kind: "call",
      id: "call_p1",
      tool: "patch",
      title: "src/checkout.ts, src/coupon.ts",
      input: expect.stringMatching(/^\*\*\* Begin Patch\n/),
    },
  ]);
  expect(items(legacy, "patch-output")).toMatchObject([
    { kind: "result", id: "call_p1", error: false, diff: null },
  ]);
});

test("legacy: an MCP tool by its server, and arguments that do not parse as text", () => {
  expect(items(legacy, "mcp-call")).toMatchObject([
    { kind: "call", tool: "linear.get_issue", title: '{"id":"SHOP-31"}' },
  ]);
  expect(items(legacy, "mcp-output")).toMatchObject([
    { kind: "result", id: "call_m1", output: "SHOP-31: Coupon field" },
  ]);
  expect(items(legacy, "bad-arguments")).toMatchObject([
    {
      kind: "call",
      tool: "update_plan",
      title: "{not json",
      input: "{not json",
    },
  ]);
});

test("the response and its later count share one call ID and split the same input", () => {
  const spent = {
    id: "total 1240",
    input: 100,
    cacheRead: 800,
    cacheWrite: 300,
    output: 40,
  };
  expect(items(paginated, "usage")).toEqual([
    {
      kind: "usage",
      tokens: 1240,
      window: null,
      model: "gpt-5.6",
      spent: { ...spent, model: "gpt-5.6", life: null },
      time: "2026-11-01T10:00:12.000Z",
    },
  ]);
  expect(items(paginated, "count")).toEqual([
    {
      kind: "usage",
      tokens: 1240,
      window: 258_400,
      model: null,
      spent,
      time: "2026-11-01T10:00:15.000Z",
    },
  ]);
});

test("without a thread total, only billed responses count, by response ID", () => {
  const record = (usage: object) =>
    codexItems(
      {
        type: "token_usage_record",
        payload: { response_id: "r1", usage },
      },
      undefined,
    );
  expect(record({ output_tokens: 10, total_tokens: 10 })).toMatchObject([
    { model: null, spent: { id: "resp r1", output: 10 } },
  ]);
  expect(record({ total_tokens: 10 })).toEqual([]);
  expect(record({ input_tokens: 10, total_tokens: 0 })).toEqual([]);
});

test("a token count: the last call's tokens in the model's window, and none before the first call", () => {
  const count = (info: unknown) => ({
    timestamp: "2026-11-01T10:00:16.000Z",
    ordinal: 16,
    type: "event_msg",
    payload: { type: "token_count", info },
  });
  const info = {
    total_token_usage: { total_tokens: 90_000 },
    last_token_usage: {
      input_tokens: 42_687,
      cached_input_tokens: 40_000,
      output_tokens: 806,
      total_tokens: 43_493,
    },
    model_context_window: 258_400,
  };
  expect(codexItems(count(info), undefined)).toEqual([
    {
      kind: "usage",
      tokens: 43_493,
      window: 258_400,
      model: null,
      // What the stats count of the call: the input without the cached part,
      // named by the thread's total, which a repeat of its count repeats.
      spent: {
        id: "total 90000",
        input: 2_687,
        cacheRead: 40_000,
        cacheWrite: 0,
        output: 806,
      },
      time: "2026-11-01T10:00:16.000Z",
    },
  ]);
  expect(codexItems(count(null), undefined)).toEqual([]);
  // After a compaction, the context's new size with nothing billed, and the
  // thread's total of the call before: no call of its own.
  const context = {
    total_token_usage: { total_tokens: 90_000 },
    last_token_usage: {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      total_tokens: 30_726,
    },
    model_context_window: 258_400,
  };
  expect(codexItems(count(context), undefined)).toEqual([
    {
      kind: "usage",
      tokens: 30_726,
      window: 258_400,
      model: null,
      time: "2026-11-01T10:00:16.000Z",
    },
  ]);
});

test("a call keeps its tool's arguments as the rollout holds them", () => {
  const raw = (rollout: Record<string, unknown>[], label: string) =>
    codexItems(
      rollout.find((l) => l.fixture === label),
      undefined,
    )[0];
  expect(raw(paginated, "command")).toMatchObject({
    arguments: {
      command: ["/bin/bash", "-lc", "rg -n badge src"],
      cwd: "/home/dev/shop",
    },
  });
  expect(raw(legacy, "shell-call")).toMatchObject({
    arguments: {
      cmd: "npm run lint",
      workdir: "/home/dev/shop",
      yield_time_ms: 10000,
      max_output_tokens: 4000,
    },
  });
});

// A merge of turns (BRIEF.org, "Merges") in Codex 0.172: the response
// item of the target's own reply, which repeats an item_completed line and
// makes nothing, and then the items that thread/inject_items wrote between
// the markers.
test("a merge's injected items are its entries, between the markers", () => {
  const rollout = lines("merge.jsonl");
  const kinds = rollout.flatMap((line, i) =>
    codexItems(line, rollout[i - 1]).map((item) => item.kind),
  );
  expect(kinds).toEqual([
    "divider",
    "prompt",
    "call",
    "result",
    "reply",
    "divider",
  ]);
  const [, prompt, , result, reply] = rollout.flatMap((line, i) =>
    codexItems(line, rollout[i - 1]),
  );
  expect(prompt).toMatchObject({ kind: "prompt", absorbed: false });
  expect(result).toMatchObject({ kind: "result", output: "sorrelgate\n" });
  expect(reply).toMatchObject({
    kind: "reply",
    text: "sorrelgate",
    final: true,
  });
});
