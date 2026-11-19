// The prompts that the conversation page sent and the transcript has not
// recorded yet. The page shows them below the entries, marked "sent", until
// the live stream brings an entry that records each one. The agent panel
// keeps the prompts that it sent during a turn (createTurn), and after a
// stop or a rewind takes their text back from the program's prompt box
// (stopText).

import type { Entry } from "../conversation/entries.ts";
import type { AgentStatus } from "../server/records.ts";
import { FOLDER, splitPlaceholders } from "../view/attachments.ts";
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
    if (i !== -1) left = left.toSpliced(i, 1);
  }
  return left;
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

/**
 * The prompts that the agent panel sent while its agent worked, oldest
 * first: what a stop may find in the program's prompt box. A prompt counts
 * once its send sets off, and leaves again when the send fails. The list
 * clears when the turn ends: when Herdr's state becomes idle or done, or the
 * agent goes. A dialog in the middle of a turn (blocked) does not end it.
 */
export function createTurn() {
  let prompts: Prompt[] = [];
  let working = false;
  return {
    prompts: () => prompts,
    status(status: AgentStatus | null): void {
      working = status === "working";
      if (status === "idle" || status === "done" || status === null)
        prompts = [];
    },
    sent(prompt: Prompt): void {
      if (working) prompts = [...prompts, prompt];
    },
    failed(prompt: Prompt): void {
      prompts = prompts.filter((p) => p !== prompt);
    },
  };
}

/**
 * A paste that a program's prompt box shows in place of its text: Claude's
 * "[Pasted text #1 +3 lines]", Pi's "[paste #1 +15 lines]", or Codex's
 * "[Pasted Content 1234 chars]". See docs/prompt-sync.org.
 */
const PLACEHOLDER =
  /\[(Pasted text #\d+|paste #\d+|Pasted Content \d+)[^\]\n]*\]/;

/**
 * The prompt that a stop moves from the program's prompt box into the
 * page's, with its text and images, by docs/rewind.org, "The page after a
 * stop or a rewind". `box` is the program's box as its screen showed it, or
 * null when it was empty: then the program kept nothing, as Claude sends the
 * prompts of a turn on a stop. Else the box's full content comes from the
 * prompts that the page sent during the turn and the transcript has not
 * recorded. Without them, the box may hold the newest prompt, which a Claude
 * stop before any output puts back: when it shows a placeholder of a paste
 * or the prompt's start, without the image marks, the content is that
 * prompt. Otherwise it is the box's text as shown.
 */
export function stopText(
  box: string | null,
  unrecorded: Prompt[],
  newest: Prompt | null,
): Prompt | null {
  if (box === null) return null;
  if (unrecorded.length) return joinPrompts(unrecorded);
  // The agents show a prompt's images with their own marks.
  const shown = withoutMarks(box);
  const start = !!newest?.text && withoutMarks(newest.text).startsWith(shown);
  if (newest?.text && (PLACEHOLDER.test(box) || start)) return newest;
  return { text: box, images: [], files: [] };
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
 * The text without the marks of its attachments: placeholders, and words
 * that are absolute paths of images or of files in the attachments' folder,
 * as Pi records images and every agent records files. A runner agent's
 * files lie in its own folder instead, under files/<UUID>/ (`ama agent
 * save`).
 */
function withoutMarks(text: string): string {
  const words = splitPlaceholders(text)
    .filter((part) => typeof part === "string")
    .join(" ")
    .split(/\s+/);
  return words
    .filter(
      (word) =>
        !/^\/\S*\.(png|jpe?g|gif|webp)$/i.test(word) &&
        !(word.startsWith("/") && word.includes(`/${FOLDER}-`)) &&
        !/^\/\S*\/agents\/[^/]+\/files\/[0-9a-f-]{36}\//.test(word),
    )
    .join(" ")
    .trim();
}
