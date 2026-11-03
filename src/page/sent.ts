// The prompts that the conversation page sent and the transcript has not
// recorded yet. The page shows them below the entries, marked "sent", until
// the live stream brings a prompt with the same text.

import { clipText, type Entry } from "../conversation/entries.ts";

/** `sent` without its first prompt that reads `text`. */
export function without(sent: string[], text: string): string[] {
  const i = sent.indexOf(text);
  return i === -1 ? sent : sent.toSpliced(i, 1);
}

/**
 * `sent` without the prompts that the `arrived` entries record. `sent` holds
 * whole trimmed texts, oldest first. The reader trims and clips each prompt
 * (clip in entries.ts), so each prompt entry takes away the first sent prompt
 * whose clipped text it holds. Whitespace does not count: Claude Code turns
 * the tabs of a pasted prompt into spaces.
 */
export function unrecorded(sent: string[], arrived: Entry[]): string[] {
  let left = sent;
  for (const entry of arrived) {
    if (entry.kind !== "prompt") continue;
    const recorded = spaced(entry.text);
    const i = left.findIndex((text) => spaced(clipText(text)) === recorded);
    if (i !== -1) left = left.toSpliced(i, 1);
  }
  return left;
}

/** The text with each run of whitespace as one space. */
function spaced(text: string): string {
  return text.replace(/\s+/g, " ");
}
