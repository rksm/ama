// The prompts that the conversation page sent and the transcript has not
// recorded yet. The page shows them below the entries, marked "sent", until
// the live stream brings a prompt entry that records each one.

import type { Entry } from "../conversation/entries.ts";
import type { Prompt } from "./agent-panel.ts";

/**
 * `sent` without the prompts that the `arrived` entries record. `sent` holds
 * prompts with trimmed texts, oldest first. The reader trims each prompt
 * (clip in entries.ts), so each prompt entry takes away the first sent
 * prompt that it records. Whitespace does not count: Claude Code turns the
 * tabs of a pasted prompt into spaces.
 */
export function unrecorded(sent: Prompt[], arrived: Entry[]): Prompt[] {
  let left = sent;
  for (const entry of arrived) {
    if (entry.kind !== "prompt") continue;
    const i = left.findIndex((prompt) => records(entry.text, prompt));
    if (i !== -1) left = left.toSpliced(i, 1);
  }
  return left;
}

/**
 * Whether a prompt entry's text records a sent prompt. The agents put their
 * marks of a prompt's images in front of its text: Claude Code and Codex
 * "[Image #1]", and Pi the image's path. So a sent prompt with images only
 * ends the entry's text, and one of images alone matches the next prompt.
 */
function records(recorded: string, prompt: Prompt): boolean {
  const text = spaced(prompt.text);
  return prompt.images.length
    ? spaced(recorded).endsWith(text)
    : spaced(recorded) === text;
}

/** The text with each run of whitespace as one space. */
function spaced(text: string): string {
  return text.replace(/\s+/g, " ");
}
