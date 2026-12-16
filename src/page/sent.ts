// The prompts that the conversation page sent and the transcript has not
// recorded yet. The page shows each below the entries, marked "sent", from
// when it reached the agent until the live stream brings an entry that
// records it. The agent panel joins the queued prompts that a stop or a
// rewind takes back, and puts them after its draft (joinPrompts, addText).

import type { Entry } from "../conversation/entries.ts";
import { splitPlaceholders } from "../view/attachments.ts";
import type { Prompt } from "./agent-panel.ts";

/**
 * `sent` without the prompts that the `arrived` entries record. `sent` holds
 * prompts with trimmed texts, oldest first. The reader trims each prompt
 * (clip in entries.ts), so each entry takes away the first sent prompt that
 * it records. Whitespace does not count: Claude Code turns the tabs of a
 * pasted prompt into spaces.
 */
export function unrecorded(sent: Prompt[], arrived: Entry[]): Prompt[] {
  let left = sent;
  for (const entry of arrived) {
    const i = left.findIndex((prompt) => records(entry, prompt));
    left = i !== -1 ? left.toSpliced(i, 1) : withoutBatched(left, entry);
  }
  return left;
}

/**
 * `sent` without the prompts that a prompt entry holds at its start: the
 * runner sends the queued prompts as one, the page's first, in order, with
 * blank lines between them (src/runner/queue.ts). The comparison drops
 * whitespace, so a mark whose words start the batch's first prompt goes
 * too, early, as with the marks in conversation.ts's settle.
 */
function withoutBatched(sent: Prompt[], entry: Entry): Prompt[] {
  if (entry.kind !== "prompt") return sent;
  let rest = withoutMarks(entry.text);
  let left = sent;
  for (const prompt of sent) {
    const text = withoutMarks(prompt.text);
    if (!text || !(rest === text || rest.startsWith(`${text} `))) continue;
    rest = rest.slice(text.length + 1);
    left = left.filter((p) => p !== prompt);
  }
  return left;
}

/**
 * `sent` without the newest mark recorded by `entry`: used when stopping an
 * unanswered turn rewinds its prompt before its transcript entry arrived.
 */
export function withoutSent(sent: Prompt[], entry: Entry): Prompt[] {
  const i = sent.findLastIndex((prompt) => records(entry, prompt));
  return i === -1 ? sent : sent.toSpliced(i, 1);
}

/**
 * Whether an entry records a sent prompt. A prompt entry records it, and so
 * does the "command" context of a built-in command that the agent's program
 * runs itself, such as Claude Code's /fork, and the call of the tool "!"
 * for a shell command that the prompt typed after "!". The agents mark a prompt's
 * images in its text in their own way: Claude Code and Codex with their own
 * numbers, such as "[Image #4]", and Pi with the image's path, and every
 * agent records a file's path. So a prompt with attachments compares
 * without their marks.
 */
function records(entry: Entry, prompt: Prompt): boolean {
  if (entry.kind === "context") {
    return (
      entry.label === "command" && spaced(entry.text) === spaced(prompt.text)
    );
  }
  if (entry.kind === "call") {
    return (
      entry.tool === "!" &&
      prompt.text.startsWith("!") &&
      spaced(prompt.text.slice(1).trim()) === spaced(entry.input)
    );
  }
  if (entry.kind !== "prompt") return false;
  return prompt.images.length || prompt.files.length
    ? withoutMarks(entry.text) === withoutMarks(prompt.text)
    : spaced(entry.text) === spaced(prompt.text);
}

/** The text with each run of whitespace as one space. */
function spaced(text: string): string {
  return text.replace(/\s+/g, " ");
}

/** The prompts as one, for the prompt box: their texts with blank lines between. */
export function joinPrompts(prompts: Prompt[]): Prompt {
  return {
    text: prompts
      .map((p) => p.text)
      .filter((t) => t.trim())
      .join("\n\n"),
    images: prompts.flatMap((p) => p.images),
    files: prompts.flatMap((p) => p.files),
  };
}

/** The draft with the text after it, with a blank line between. */
export function addText(draft: string, text: string): string {
  return draft.trim() ? `${draft.trimEnd()}\n\n${text}` : text;
}

/**
 * The text without the marks of its attachments: placeholders, and the
 * paths of the files that `ama agent save` put into the agent's folder,
 * under files/<UUID>/.
 */
function withoutMarks(text: string): string {
  const words = splitPlaceholders(text)
    .filter((part) => typeof part === "string")
    .join(" ")
    .split(/\s+/);
  return words
    .filter(
      (word) => !/^\/\S*\/agents\/[^/]+\/files\/[0-9a-f-]{36}\//.test(word),
    )
    .join(" ")
    .trim();
}
