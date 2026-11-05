// The prompts that the conversation page sent and the transcript has not
// recorded yet. The page shows them below the entries, marked "sent", until
// the live stream brings an entry that records each one.

import type { Entry } from "../conversation/entries.ts";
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
 * runs itself, such as Claude Code's /fork. The agents put their marks of a
 * prompt's images in front of its text: Claude Code and Codex "[Image #1]",
 * and Pi the image's path. So a sent prompt with images only ends a prompt
 * entry's text, and one of images alone matches the next prompt entry.
 */
function records(entry: Entry, prompt: Prompt): boolean {
  const text = spaced(prompt.text);
  if (entry.kind === "context") {
    return entry.label === "command" && spaced(entry.text) === text;
  }
  if (entry.kind !== "prompt") return false;
  return prompt.images.length
    ? spaced(entry.text).endsWith(text)
    : spaced(entry.text) === text;
}

/** The text with each run of whitespace as one space. */
function spaced(text: string): string {
  return text.replace(/\s+/g, " ");
}
