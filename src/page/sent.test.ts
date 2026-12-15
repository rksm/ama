import { expect, test } from "bun:test";
import { claudeItems } from "../conversation/claude.ts";
import { codexItems } from "../conversation/codex.ts";
import { clip, type Entry, isShown } from "../conversation/entries.ts";
import type { SentFile } from "../view/attachments.ts";
import { addText, unrecorded, withoutSent } from "./sent.ts";

/** A prompt that the page sent, with images as data URLs. */
const sent = (text: string, images: string[] = [], files: SentFile[] = []) => ({
  text,
  images,
  files,
});
const PNG = "data:image/png;base64,iVBORw0KGgo=";
const prompt = (text: string, absorbed = false): Entry => ({
  at: 0,
  n: 0,
  time: null,
  kind: "prompt",
  text,
  absorbed,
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
  expect(unrecorded([sent("fix it")], [prompt("fix it")])).toEqual([]);
});

test("a batch of queued prompts takes the sent prompts at its start away", () => {
  // The runner sends the page's prompts first, then the agents' messages.
  const batch = prompt(
    "fix it\n\nand the docs\n\nFrom [cc-flow](ama:cc-flow), sent 08:14:\ndone",
  );
  expect(
    unrecorded([sent("older"), sent("fix it"), sent("and the docs")], [batch]),
  ).toEqual([sent("older")]);
  expect(unrecorded([sent("the docs")], [batch])).toEqual([sent("the docs")]);
});

test("a shell command after ! takes its sent prompt away", () => {
  const entries = claudeItems(
    {
      type: "user",
      uuid: "u1",
      message: { role: "user", content: "<bash-input> git pull</bash-input>" },
    },
    undefined,
  )
    .filter(isShown)
    .map((item, n) => clip({ ...item, at: 0, n }));
  expect(unrecorded([sent("! git pull")], entries)).toEqual([]);
  expect(unrecorded([sent("!git pull")], entries)).toEqual([]);
  expect(unrecorded([sent("git pull")], entries)).toEqual([sent("git pull")]);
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
      .filter(isShown)
      .map((item) => clip({ ...item, at: 0, n: 0 }));
    expect(entries.map((e) => [parser, e.kind, e.clipped])).toEqual([
      [parser, "prompt", undefined],
    ]);
    expect(unrecorded([sent(typed.trim())], entries)).toEqual([]);
  }
});

test("a pasted prompt that Claude wraps and whose tabs it turns into spaces takes its sent prompt away", () => {
  // As measured with a real Claude agent: Herdr pastes a multi-line prompt,
  // and Claude records it wrapped, with each tab as four spaces.
  const text = "Fix the build.\n\n- one\n\ttwo";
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
    .filter(isShown)
    .map((item, n) => clip({ ...item, at: 0, n }));
  expect(unrecorded([sent(text)], entries)).toEqual([]);
});

test("a built-in command that Claude Code runs itself takes its sent prompt away", () => {
  // As /fork with a directive of two lines, in the forms Claude Code writes
  // a command in: a system line, in older versions a user line, and as typed.
  const typed = "/fork Look into the build.\nIt fails on NixOS.";
  const content =
    "<command-name>/fork</command-name>\n            <command-message>fork</command-message>\n            <command-args>Look into the build.\nIt fails on NixOS.</command-args>";
  // Claude Code 2.1.332 writes a command that it cannot run as typed.
  const lines = [
    { type: "system", subtype: "local_command", content },
    { type: "user", message: { role: "user", content } },
    { type: "system", subtype: "local_command", content: typed },
  ];
  for (const line of lines) {
    const entries = claudeItems(line, undefined)
      .filter(isShown)
      .map((item, n) => clip({ ...item, at: 0, n }));
    expect(unrecorded([sent(typed)], entries)).toEqual([]);
  }
  // Other context with the same text leaves it.
  const reminder: Entry = {
    at: 0,
    n: 0,
    time: null,
    kind: "context",
    label: "system-reminder",
    text: typed,
  };
  expect(unrecorded([sent(typed)], [reminder])).toEqual([sent(typed)]);
});

test("an absorbed prompt counts too", () => {
  expect(unrecorded([sent("fix it")], [prompt("fix it", true)])).toEqual([]);
});

test("other entries and other texts leave the sent prompts", () => {
  const left = [sent("fix it"), sent("then test")];
  expect(
    unrecorded(left, [reply("fix it"), prompt("fix"), prompt("test")]),
  ).toEqual(left);
});

test("each prompt entry takes away one sent prompt, the oldest first", () => {
  const go = sent("go");
  const stop = sent("stop");
  const again = sent("go");
  expect(unrecorded([go, stop, again], [prompt("go")])).toEqual([stop, again]);
  expect(unrecorded([go, again], [prompt("go"), prompt("go")])).toEqual([]);
});

test("a prompt with images takes away its sent prompt, whatever marks the agent gave its images", () => {
  const mine = sent("See [Image #1] and [Image #2]\tnow", [PNG, PNG]);
  // Claude Code numbers images across its session, Codex adds spaces, and
  // a page from before placeholders sent the images first.
  for (const recorded of [
    "See [Image #4] and [Image #5] now",
    "See [Image #1]  and [Image #2]  now",
  ]) {
    expect(unrecorded([mine], [prompt(recorded)])).toEqual([]);
  }
  const old = sent("fix it", [PNG]);
  expect(unrecorded([old], [prompt("[Image #1] fix it")])).toEqual([]);
  // Other words still tell prompts apart.
  expect(
    unrecorded([mine], [prompt("See [Image #1] and [Image #2] later")]),
  ).toEqual([mine]);
});

test("a sent prompt of images alone is recorded by the next prompt of images alone", () => {
  const first = sent("[Image #1]", [PNG]);
  const second = sent("then this");
  expect(unrecorded([first, second], [prompt("hello")])).toEqual([
    first,
    second,
  ]);
  expect(
    unrecorded([first, second], [reply("ok"), prompt("[Image #3]")]),
  ).toEqual([second]);
});

test("moved text goes after the draft, with a blank line between", () => {
  expect(addText("", "fix it")).toBe("fix it");
  expect(addText(" \n", "fix it")).toBe("fix it");
  expect(addText("draft\n", "fix it")).toBe("draft\n\nfix it");
});

test("a prompt with files takes away its sent prompt, with the files' paths in their places", () => {
  const pdf = { name: "report.pdf", url: "data:application/pdf;base64,JVBE" };
  const mine = sent("Read [File #1] and [Image #1]", [PNG], [pdf]);
  // The agent keeps the files in its own folder.
  const recorded =
    "Read /home/sample/.local/state/all-my-agents/sessions/main/agents/3ec298e5d25a/files/dcd39b67-a868-4c8f-aa2e-e37a9caa137f/report.pdf and [Image #6]";
  expect(unrecorded([mine], [prompt(recorded)])).toEqual([]);
  // A path elsewhere is a word of the prompt.
  const other = "Read /home/sample/report.pdf and [Image #6]";
  expect(unrecorded([mine], [prompt(other)])).toEqual([mine]);
});

test("a prompt without images matches only its whole text, image paths too", () => {
  const a = sent("Inspect /tmp/a.png");
  expect(unrecorded([a], [prompt("Inspect /tmp/b.png")])).toEqual([a]);
  expect(unrecorded([a], [prompt("Inspect  /tmp/a.png")])).toEqual([]);
});

test("withoutSent drops only the newest matching sent prompt", () => {
  const first = sent("fix it");
  const other = sent("check [Image #1]", [PNG]);
  const second = sent("fix it");
  expect(withoutSent([first, other, second], prompt("fix it"))).toEqual([
    first,
    other,
  ]);
  expect(withoutSent([first, other], prompt("check [Image #4]"))).toEqual([
    first,
  ]);
  expect(withoutSent([first], prompt("else"))).toEqual([first]);
});
