import { expect, test } from "bun:test";
import { claudeItems } from "../conversation/claude.ts";
import { codexItems } from "../conversation/codex.ts";
import { clip, type Entry, isShown } from "../conversation/entries.ts";
import type { SentFile } from "../view/attachments.ts";
import { policyUpdateTag } from "../view/policy.ts";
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

test("a later prompt in a batch clears even when checked alone (transcript arrived before queue update)", () => {
  // Trailing space on the first prompt as Robert typed it; the runner joins
  // untrimmed prompts with blank lines.
  const batch = prompt(
    "Why do you think we should let it rest? \n\nOr reading from the email. Are they sending the same data?",
  );
  const first = sent("Why do you think we should let it rest?");
  const second = sent(
    "Or reading from the email. Are they sending the same data?",
  );
  expect(unrecorded([first], [batch])).toEqual([]);
  expect(unrecorded([second], [batch])).toEqual([]);
  expect(unrecorded([first, second], [batch])).toEqual([]);
});

test("a multi-paragraph prompt in a batch clears, and partial paragraphs do not", () => {
  const first = sent("Line one.\n\nLine two.");
  const second = sent("Third part.");
  const batch = prompt("Line one.\n\nLine two.\n\nThird part.");
  expect(unrecorded([second], [batch])).toEqual([]);
  expect(unrecorded([first, second], [batch])).toEqual([]);
  expect(unrecorded([sent("one.")], [batch])).toEqual([sent("one.")]);
  expect(unrecorded([sent("Third")], [batch])).toEqual([sent("Third")]);
});

test("a duplicate sent prompt in a batch consumes one paragraph per mark", () => {
  const a = sent("go");
  const b = sent("go");
  expect(unrecorded([a, b], [prompt("other\n\ngo")])).toEqual([b]);
  expect(unrecorded([a, b], [prompt("go\n\ngo")])).toEqual([]);
});

test("a live policy update prefix does not keep a single or batched sent prompt stuck", () => {
  const tag = policyUpdateTag({ maxWaits: 2 });
  const single = prompt(`${tag}\n\nfix it`);
  expect(unrecorded([sent("fix it")], [single])).toEqual([]);
  const batched = prompt(
    `${tag}\n\nfix it\n\nand test\n\n1 message from another agent waited in your queue:\n\nFrom [cc-flow](ama:cc-flow), sent 08:14:\ndone`,
  );
  expect(unrecorded([sent("and test")], [batched])).toEqual([]);
  expect(unrecorded([sent("fix it"), sent("and test")], [batched])).toEqual([]);
});

test("a file-only prompt in a batch clears without matching plain text paragraphs", () => {
  const pdf = { name: "report.pdf", url: "data:application/pdf;base64,JVBE" };
  const fileOnly = sent("[File #1]", [], [pdf]);
  const follow = sent("summarize it");
  const batch = prompt(
    "/home/sample/.local/state/all-my-agents/sessions/storm/agents/abc/files/dcd39b67-a868-4c8f-aa2e-e37a9caa137f/report.pdf\n\nsummarize it",
  );
  expect(unrecorded([fileOnly, follow], [batch])).toEqual([]);
  expect(unrecorded([fileOnly], [prompt("just text\n\nmore text")])).toEqual([
    fileOnly,
  ]);
});

test("an agent-only message never clears Robert's sent prompts, image-only included", () => {
  const img = sent("[Image #1]", [PNG]);
  const text = sent("done");
  const fromAgent = prompt(
    "From [cc-flow](ama:cc-flow), sent 08:14:\nfirst\n\ndone",
  );
  const fromAgents = prompt(
    "2 messages from other agents waited in your queue:\n\nFrom [a](ama:a), sent 08:14:\ndone\n\nFrom [b](ama:b), sent 08:15:\nfirst\n\ndone",
  );
  expect(unrecorded([img, text], [fromAgent, fromAgents])).toEqual([img, text]);
});

test("a quoted From line in a queued prompt does not keep later batched prompts stuck", () => {
  const quoted = sent(
    "Look at what the worker said:\n\nFrom [cc-flow](ama:cc-flow), sent 08:14:\ndone",
  );
  const follow = sent("Please check it.");
  const batch = prompt(`${quoted.text}\n\n${follow.text}`);
  expect(unrecorded([quoted], [batch])).toEqual([]);
  expect(unrecorded([follow], [batch])).toEqual([]);
  expect(unrecorded([quoted, follow], [batch])).toEqual([]);
  // With a real trailing agent message under waitedLine, Robert's quoted prompt
  // and follow-up still clear while the agent message's paragraphs do not.
  const withAgent = prompt(
    `${quoted.text}\n\n${follow.text}\n\n1 message from another agent waited in your queue:\n\nFrom [worker-2](ama:worker-2), sent 08:15:\nintro\n\nunrelated`,
  );
  const unrelated = sent("unrelated");
  expect(unrecorded([quoted, follow, unrelated], [withAgent])).toEqual([
    unrelated,
  ]);
  // Even when the first queued prompt begins directly with a quoted From line.
  const direct = sent("From [cc-flow](ama:cc-flow), sent 08:14:\ndone");
  expect(
    unrecorded([direct, follow], [prompt(`${direct.text}\n\n${follow.text}`)]),
  ).toEqual([]);
  // Even when a queued prompt quotes a full wait-intro + From block.
  const fullBlock = sent(
    "1 message from another agent waited in your queue:\n\nFrom [cc-flow](ama:cc-flow), sent 08:14:\ndone",
  );
  expect(
    unrecorded(
      [fullBlock, follow],
      [prompt(`${fullBlock.text}\n\n${follow.text}`)],
    ),
  ).toEqual([]);
  const fullBlockWithRealAgent = prompt(
    `${fullBlock.text}\n\n${follow.text}\n\n1 message from another agent waited in your queue:\n\nFrom [worker-2](ama:worker-2), sent 08:15:\nintro\n\nunrelated`,
  );
  expect(
    unrecorded([fullBlock, follow, unrelated], [fullBlockWithRealAgent]),
  ).toEqual([unrelated]);
  // And a single prompt quoting a full block under a live policy update.
  const tag = policyUpdateTag({ maxWaits: 1 });
  expect(
    unrecorded([fullBlock], [prompt(`${tag}\n\n${fullBlock.text}`)]),
  ).toEqual([]);
});

test("unrecorded enforces each prompt's own sentFrom offset", () => {
  const a = sent("alpha");
  const b = sent("beta");
  const sentFrom = new WeakMap([
    [a, 100],
    [b, 200],
  ]);
  const at = (offset: number, text: string): Entry => ({
    ...prompt(text),
    at: offset,
  });
  // Entry at 150 predates b (sent at 200), so it cannot clear b, even on a
  // reconnect page that carries older entries after a (sent at 100).
  expect(unrecorded([a, b], [at(150, "beta")], sentFrom)).toEqual([a, b]);
  // Entry at 150 does clear a, while b waits for an entry after 200.
  expect(
    unrecorded([a, b], [at(150, "alpha"), at(150, "beta")], sentFrom),
  ).toEqual([b]);
  expect(unrecorded([a, b], [at(250, "beta")], sentFrom)).toEqual([a]);
});

test("an exact whole-prompt match wins before batch paragraph matching", () => {
  const pending = sent("status");
  const whole = sent("Inspect logs\n\nstatus");
  expect(
    unrecorded([pending, whole], [prompt("Inspect logs\n\nstatus")]),
  ).toEqual([pending]);
});

test("withoutSent drops the newest batched prompts when stopping an unanswered batched turn", () => {
  const old = sent("go");
  const first = sent("fix it\n\nnow");
  const second = sent("go");
  expect(
    withoutSent([old, first, second], prompt("fix it\n\nnow\n\ngo")),
  ).toEqual([old]);
});
