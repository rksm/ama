// The prompts that the conversation page sent and the transcript has not
// recorded yet. The page shows them below the entries, marked "sent", until
// the live stream brings a prompt with the same text.

import type { Entry } from "../conversation/entries.ts";

/** `sent` without its first prompt that reads `text`. */
export function without(sent: string[], text: string): string[] {
  const i = sent.indexOf(text);
  return i === -1 ? sent : [...sent.slice(0, i), ...sent.slice(i + 1)];
}

/**
 * `sent` without the prompts that the `arrived` entries record. `sent` holds
 * trimmed texts, oldest first. Each prompt entry takes away the first sent
 * prompt with its trimmed text.
 */
export function unrecorded(sent: string[], arrived: Entry[]): string[] {
  let left = sent;
  for (const entry of arrived) {
    if (entry.kind === "prompt") left = without(left, entry.text.trim());
  }
  return left;
}
