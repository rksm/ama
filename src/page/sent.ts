// The prompts that the conversation page sent and the transcript has not
// recorded yet. The page shows them below the entries, marked "sent", until
// the live stream brings an entry that records each one.

import type { Entry } from "../conversation/entries.ts";
import { splitPlaceholders } from "../view/images.ts";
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
 * runs itself, such as Claude Code's /fork. The agents mark a prompt's
 * images in its text in their own way: Claude Code and Codex with their own
 * numbers, such as "[Image #4]", and Pi with the image's path. So a prompt
 * with images compares without its image marks.
 */
function records(entry: Entry, prompt: Prompt): boolean {
  if (entry.kind === "context") {
    return (
      entry.label === "command" && spaced(entry.text) === spaced(prompt.text)
    );
  }
  if (entry.kind !== "prompt") return false;
  return prompt.images.length
    ? withoutMarks(entry.text) === withoutMarks(prompt.text)
    : spaced(entry.text) === spaced(prompt.text);
}

/** The text with each run of whitespace as one space. */
function spaced(text: string): string {
  return text.replace(/\s+/g, " ");
}

/** The text without image marks: placeholders, and words that are absolute paths of images. */
function withoutMarks(text: string): string {
  const words = splitPlaceholders(text)
    .filter((part) => typeof part === "string")
    .join(" ")
    .split(/\s+/);
  return words
    .filter((word) => !/^\/\S*\.(png|jpe?g|gif|webp)$/i.test(word))
    .join(" ")
    .trim();
}
