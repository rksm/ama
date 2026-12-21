import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeItems } from "./claude.ts";
import { clip, forPage, type Item, image } from "./entries.ts";

const fixtures = join(import.meta.dir, "fixtures", "claude");

function lines(file: string): Record<string, unknown>[] {
  const text = readFileSync(join(fixtures, file), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

const conversation = lines("conversation.jsonl");

/** The fixture line with this uuid. */
function line(uuid: string): Record<string, unknown> {
  const found = conversation.find((l) => l.uuid === uuid);
  if (!found) throw new Error(`no fixture line ${uuid}`);
  return found;
}

/** The items that the page shows: all but the usage, which has a test of its own. */
const shown = (items: Item[]) =>
  items.filter((i) => i.kind !== "usage").map(forPage);

/** The items of the fixture line with this uuid that the page shows. */
const items = (uuid: string) => shown(claudeItems(line(uuid), undefined));

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("a typed prompt", () => {
  expect(items("typed-prompt")).toEqual([
    {
      kind: "prompt",
      text: "Add a retry to the upload client.",
      absorbed: false,
      images: [],
      time: "2026-11-01T09:00:00.000Z",
      id: "typed-prompt",
    },
  ]);
});

test("a prompt with a pasted image", () => {
  expect(items("prompt-image")).toEqual([
    {
      kind: "prompt",
      text: "[Image #1] The button overlaps the footer.",
      absorbed: false,
      images: [image("image/png", PNG)],
      time: "2026-11-01T09:01:00.000Z",
      id: "prompt-image",
    },
  ]);
});

test("a skill command shows as /name args", () => {
  expect(items("skill-command")).toMatchObject([
    { kind: "prompt", text: "/review src/upload.ts", absorbed: false },
  ]);
});

test("a prompt that Claude took during a turn is absorbed", () => {
  expect(items("queued-prompt")).toEqual([
    {
      kind: "prompt",
      text: "Also log each retry.",
      absorbed: true,
      images: [],
      time: "2026-11-01T09:00:18.000Z",
    },
  ]);
});

test("thinking with text", () => {
  // Thinking with only a signature, the most common kind, is in no-items.jsonl.
  expect(items("thinking")).toEqual([
    {
      kind: "thinking",
      text: "The client sends each upload once. A retry belongs in send().",
      time: "2026-11-01T09:00:05.000Z",
    },
  ]);
});

test("text before a tool call is a progress note, text that ends the turn is final", () => {
  // The message's ID, which the runner's stream of the reply names too.
  expect(items("progress")).toEqual([
    {
      kind: "reply",
      text: "I'll look at the recent commits first.",
      final: false,
      time: "2026-11-01T09:00:06.000Z",
      id: "msg_demo_1",
    },
  ]);
  expect(items("final-reply")).toMatchObject([
    {
      kind: "reply",
      text: "Uploads now retry three times, and each retry is logged.",
      final: true,
    },
  ]);
});

test("tool calls get a short title and a readable input", () => {
  expect(items("bash-call")).toEqual([
    {
      kind: "call",
      id: "toolu_demo_bash",
      tool: "Bash",
      title: "Show recent commits",
      input: "git log --oneline -3\ngit status --short",
      time: "2026-11-01T09:00:07.000Z",
    },
  ]);
  // Without a description, the command's first line.
  expect(items("bash-call-plain")).toMatchObject([
    { title: "cat > notes.txt <<'EOF'" },
  ]);
  const path = "/home/demo/app/src/upload.ts";
  expect(items("edit-call")).toMatchObject([
    { tool: "Edit", title: path, input: path },
  ]);
  expect(items("write-call")).toMatchObject([
    {
      tool: "Write",
      title: "/home/demo/app/src/retry.ts",
      input: expect.stringMatching(/^export async function retry<T>/),
    },
  ]);
  expect(items("read-call")).toMatchObject([
    {
      tool: "Read",
      title: "/home/demo/app/shot.png",
      input: '{\n  "file_path": "/home/demo/app/shot.png"\n}',
    },
  ]);
  // Another tool: its first short string field, and pretty JSON.
  const input = {
    body: "Uploads fail on flaky networks.\nAdd a retry.",
    title: "Retry failed uploads",
    team: "WEB",
  };
  expect(items("mcp-call")).toMatchObject([
    {
      tool: "mcp__tracker__create_issue",
      title: "Retry failed uploads",
      input: JSON.stringify(input, null, 2),
    },
  ]);
});

test("a tool result keeps its output as it is", () => {
  expect(items("bash-result")).toEqual([
    {
      kind: "result",
      id: "toolu_demo_bash",
      output: "a1b2c3d Add the upload client\n M src/upload.ts",
      error: false,
      diff: null,
      images: [],
      time: "2026-11-01T09:00:08.000Z",
    },
  ]);
});

test("an edit's result carries its patch as a unified diff, a new file none", () => {
  expect(items("edit-result")).toMatchObject([
    {
      id: "toolu_demo_edit",
      output:
        "The file /home/demo/app/src/upload.ts has been updated successfully.",
      diff: [
        "@@ -10,3 +10,3 @@",
        " export function upload(file: File) {",
        "-  return send(file);",
        "+  return retry(() => send(file), 3);",
        " }",
      ].join("\n"),
    },
  ]);
  expect(items("write-result")).toMatchObject([
    { id: "toolu_demo_write", diff: null },
  ]);
});

test("a tool result with an image", () => {
  expect(items("image-result")).toMatchObject([
    { id: "toolu_demo_read", output: "", images: [image("image/png", PNG)] },
  ]);
});

test("a failed tool result", () => {
  expect(items("failed-result")).toMatchObject([
    {
      id: "toolu_demo_mcp",
      output: "Error: the tracker is offline.\nTry again later.",
      error: true,
      diff: null,
    },
  ]);
});

test("injected text is context, labeled by its leading tag", () => {
  const context = (uuid: string) =>
    items(uuid).map((i) => (i.kind === "context" ? i.label : i.kind));
  expect(context("reminder")).toEqual(["system-reminder"]);
  expect(context("skill-text")).toEqual(["context"]);
  expect(context("task-notification")).toEqual(["task-notification"]);
  expect(context("queued-notification")).toEqual(["task-notification"]);
  // An older line without an origin, known by its text.
  expect(context("peer-message")).toEqual(["context"]);
  expect(items("local-command-name")).toEqual([
    {
      kind: "context",
      label: "command",
      text: "/model opus",
      time: "2026-11-01T09:05:00.000Z",
    },
  ]);
});

test("a local command's output is a mark named by the command", () => {
  expect(items("local-command")).toEqual([
    {
      kind: "divider",
      label: "/model opus",
      text: "Set model to Opus",
      time: "2026-11-01T09:05:00.000Z",
      markdown: true,
    },
  ]);
  // Run in a terminal, Claude Code 2.1.337 writes /context with colors.
  const colored = "\x1b[1mContext usage\x1b[22m";
  expect(
    shown(
      claudeItems(
        {
          type: "system",
          subtype: "local_command",
          content: `<local-command-stdout>${colored}</local-command-stdout>`,
          commandRun: { command: "context", args: "all" },
        },
        undefined,
      ),
    ),
  ).toEqual([
    { kind: "divider", label: "/context all", text: colored, time: null },
  ]);
});

test("a command that Claude Code cannot run here is typed, and its output a failure", () => {
  // Claude Code 2.1.332 writes such a command as typed, without its tags.
  expect(items("typed-command")).toEqual([
    {
      kind: "context",
      label: "command",
      text: "/cd ~/projects/other",
      time: "2026-11-01T09:05:10.000Z",
    },
  ]);
  expect(items("command-unavailable")).toEqual([
    {
      kind: "divider",
      label: "Command failed",
      text: "/cd isn't available in this environment.",
      time: "2026-11-01T09:05:10.000Z",
    },
  ]);
});

test("a shell command after ! is a call of !, and its output the result", () => {
  expect(items("shell-command")).toEqual([
    {
      kind: "call",
      id: "shell-command",
      tool: "!",
      title: "git status --short",
      input: "git status --short",
      time: "2026-11-01T09:09:00.000Z",
    },
  ]);
  expect(items("shell-output")).toEqual([
    {
      kind: "result",
      id: "shell-command",
      output:
        " M src/upload.ts\nwarning: in the working copy of 'src/upload.ts', LF will be replaced by CRLF\n",
      error: false,
      diff: null,
      images: [],
      time: "2026-11-01T09:09:01.000Z",
    },
  ]);
});

test("a prompt that only mentions a command tag stays as typed", () => {
  const text = "Why keep <command-name>/copy</command-name> lines?";
  const line = {
    type: "user",
    origin: { kind: "human" },
    message: { content: text },
  };
  expect(claudeItems(line, undefined)).toMatchObject([
    { kind: "prompt", text },
  ]);
});

test("an attachment's text is context, labeled by its type", () => {
  expect(items("hook-success")).toEqual([
    {
      kind: "context",
      label: "hook success",
      text: "SessionStart:startup hook success: Loaded the project notes.",
      time: "2026-11-01T08:59:58.000Z",
    },
  ]);
  expect(items("skill-listing")).toMatchObject([
    {
      label: "skill listing",
      text: "The following skills are available for use with the Skill tool:\n\n- review: Review a diff.",
    },
  ]);
  // A file that a prompt names comes as a Read call and its result.
  expect(items("attached-file")).toMatchObject([
    {
      label: "file",
      text: 'Called the Read tool with the following input: {"file_path":"/home/demo/app/NOTES.md"}\n\nResult of calling the Read tool:\n1\t# Notes',
    },
  ]);
});

test("dividers for a compaction, an interruption, and an API error", () => {
  expect(items("compact-summary")).toEqual([
    {
      kind: "divider",
      label: "Compacted",
      text: "This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n1. The user asked for a retry in the upload client.",
      time: "2026-11-01T09:07:00.000Z",
    },
  ]);
  expect(items("interrupted")).toEqual([
    {
      kind: "divider",
      label: "Interrupted",
      text: "",
      time: "2026-11-01T09:06:00.000Z",
    },
  ]);
  expect(items("api-error")).toEqual([
    {
      kind: "divider",
      label: "API error",
      text: "API Error: 429 Rate limited. Try again later.",
      time: "2026-11-01T09:08:00.000Z",
    },
  ]);
});

test("a subagent's lines, all marked isSidechain, parse like the session's", () => {
  expect(
    shown(lines("subagent.jsonl").flatMap((l) => claudeItems(l, undefined))),
  ).toEqual([
    {
      kind: "prompt",
      text: "Find every caller of send().",
      absorbed: false,
      images: [],
      time: "2026-11-01T09:00:41.000Z",
      id: "subagent-prompt",
    },
    {
      kind: "reply",
      text: "send() has two callers.",
      final: true,
      time: "2026-11-01T09:00:42.000Z",
      id: "msg_demo_11",
    },
  ]);
});

const FORK_RULES =
  "<fork-boilerplate>\nYou are a worker fork. Execute ONE directive, then stop.\n</fork-boilerplate>";

test("a fork's rules are context, and its directive is the prompt", () => {
  // Its first line refers to the parent's history, and makes no item. The
  // parent's call that started the fork shows, but not its result: that
  // sits on the line of the rules, which starts the fork's own part.
  expect(
    shown(lines("fork.jsonl").flatMap((l) => claudeItems(l, undefined))),
  ).toMatchObject([
    { kind: "call", id: "toolu_demo_fork", tool: "Agent" },
    { kind: "context", label: "fork-boilerplate", text: FORK_RULES },
    {
      kind: "prompt",
      text: "Your directive: Review the retry in src/upload.ts.",
    },
  ]);
});

test("a tool result stays when its output holds a fork's rules", () => {
  // Such as a command that prints a fork's transcript.
  const output = `${FORK_RULES}\n\nYour directive: Review the retry.`;
  const line = {
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "toolu_demo_cat", content: output },
      ],
    },
  };
  expect(claudeItems(line, undefined)).toEqual([
    {
      kind: "result",
      id: "toolu_demo_cat",
      output,
      error: false,
      diff: null,
      images: [],
      time: null,
    },
  ]);
});

test("a teammate's message is its prompt, without the markup when it is one", () => {
  const teammate = lines("teammate.jsonl");
  expect(claudeItems(teammate[0], undefined)).toEqual([
    {
      kind: "prompt",
      text: "Find every caller of send().",
      absorbed: false,
      images: [],
      time: "2026-11-01T09:20:00.000Z",
      id: "teammate-task",
    },
  ]);
  // Two messages in one line keep their markup, which names each sender.
  expect(claudeItems(teammate[1], undefined)).toMatchObject([
    {
      kind: "prompt",
      text: expect.stringMatching(
        /^<teammate-message teammate_id="team-lead".*teammate_id="reviewer"/s,
      ),
    },
  ]);
});

test("a prompt of several pastes around its images shows as typed", () => {
  // As Claude Code recorded a prompt that the dashboard sent with images in
  // the middle of long text.
  const content =
    '<pasted_content id="a0f2">\nSome context.\nLine 1.\nHere is the first picture: \n</pasted_content id="a0f2">\n\n[Image #4] and the second one: [Image #5]\n\n<pasted_content id="a0f2">\n Closing line 1.\nWhich words?\n</pasted_content id="a0f2">';
  expect(
    claudeItems(
      {
        type: "user",
        timestamp: "2026-11-05T10:22:00.000Z",
        origin: { kind: "human" },
        message: { role: "user", content },
      },
      undefined,
    ),
  ).toMatchObject([
    {
      kind: "prompt",
      text: "Some context.\nLine 1.\nHere is the first picture: [Image #4] and the second one: [Image #5] Closing line 1.\nWhich words?",
    },
  ]);
});

test("a pasted prompt shows without its wrapper, also when absorbed", () => {
  // Claude Code wraps a long or multi-line paste, such as a prompt that the
  // dashboard sends, in <pasted_content id="…">, and turns tabs into spaces.
  const pasted =
    '\n\n<pasted_content id="f377">\nFix the build.\n\n- one\n    two\n</pasted_content id="f377">\n';
  const time = "2026-11-03T13:15:00.000Z";
  expect(
    claudeItems(
      {
        type: "user",
        timestamp: time,
        origin: { kind: "human" },
        message: { role: "user", content: pasted },
      },
      undefined,
    ),
  ).toEqual([
    {
      kind: "prompt",
      text: "Fix the build.\n\n- one\n    two",
      absorbed: false,
      images: [],
      time,
    },
  ]);
  expect(
    claudeItems(
      {
        type: "attachment",
        timestamp: time,
        attachment: {
          type: "queued_command",
          commandMode: "prompt",
          origin: { kind: "human" },
          prompt: pasted,
        },
      },
      undefined,
    ),
  ).toMatchObject([
    {
      kind: "prompt",
      text: "Fix the build.\n\n- one\n    two",
      absorbed: true,
    },
  ]);
  // Typed text next to a paste joins it, as typed.
  const mixed = `Also this:\n${pasted}`;
  expect(
    claudeItems(
      {
        type: "user",
        timestamp: time,
        origin: { kind: "human" },
        message: { role: "user", content: mixed },
      },
      undefined,
    ),
  ).toMatchObject([
    { kind: "prompt", text: "Also this:\nFix the build.\n\n- one\n    two" },
  ]);
});

test("bookkeeping, empty hook results, signature-only thinking, and synthetic replies make no items", () => {
  for (const line of lines("no-items.jsonl")) {
    expect({ line, items: shown(claudeItems(line, undefined)) }).toEqual({
      line,
      items: [],
    });
  }
});

test("an assistant line's usage: the tokens it read and wrote, in a window of 1M", () => {
  // Input 3, cache reads 2,000, output 120.
  expect(claudeItems(line("thinking"), undefined).at(-1)).toEqual({
    kind: "usage",
    tokens: 2_123,
    window: 1_000_000,
    model: null,
    // What the stats count of the call.
    spent: {
      id: "msg_demo_1",
      model: "claude-opus-5-5",
      effort: "high",
      input: 3,
      cacheRead: 2000,
      cacheWrite: 0,
      output: 120,
    },
    time: "2026-11-01T09:00:05.000Z",
  });
});

test("an assistant line's usage names the cache's life that its writes asked for", () => {
  const base = line("thinking") as {
    message: { usage: Record<string, unknown> };
  };
  const withLife = (cache_creation: object) => {
    const usage = { ...base.message.usage, cache_creation };
    const message = { ...base.message, usage };
    const items = claudeItems({ ...base, message }, undefined);
    const last = items.at(-1);
    return last?.kind === "usage" ? last.spent?.life : "no usage";
  };
  expect(withLife({ ephemeral_1h_input_tokens: 40 })).toBe(3600);
  expect(withLife({ ephemeral_5m_input_tokens: 40 })).toBe(300);
  expect(withLife({})).toBe(undefined);
});

test("a call keeps its tool's arguments as the transcript holds them, and clip drops them", () => {
  const [call] = claudeItems(line("bash-call"), undefined);
  expect(call).toMatchObject({
    kind: "call",
    arguments: {
      command: "git log --oneline -3\ngit status --short",
      description: "Show recent commits",
    },
  });
  if (call?.kind !== "call") throw new Error("no call");
  expect(clip({ ...call, at: 0, n: 0 })).not.toHaveProperty("arguments");
  const [command] = claudeItems(line("shell-command"), undefined);
  expect(command).toMatchObject({
    arguments: "git status --short",
    byUser: "seen",
  });
  if (command?.kind !== "call") throw new Error("no call");
  expect(clip({ ...command, at: 0, n: 0 })).not.toHaveProperty("byUser");
});
