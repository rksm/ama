// What is left of the Markdown notes, for the old `ama notes` in src/cli.ts
// alone, whose routes are gone (ORG-NOTES.org, step 5). The worker
// org-agents-1 replaces those commands with ones on the org files, and then
// this module goes too. It uses no Bun or DOM APIs.

import { firstWords } from "./pins.ts";

/** Where a note comes from: an agent's conversation, or a block of it. */
export interface NoteSource {
  /** The agent link, as ama:storm:quiet-otter-k7m2x or ama:storm:quiet-otter-k7m2x#81234.0.mif3k2l9. */
  link: string;
  /** The agent's name when the note took the source, which outlives the agent. */
  agent: string | null;
  /** Its workspace's label then. */
  workspace: string | null;
  /** What the source was, such as "reply at 13:19". */
  what: string | null;
  /** The text of the block that the note marks: its start and end in the text of the block's rendered Markdown. */
  range?: [number, number];
}

export interface Note {
  /** The file's name without ".md". */
  id: string;
  /** The note's Markdown. A first line "# <title>" names it. */
  body: string;
  labels: string[];
  done: boolean;
  /** ISO times. */
  created: string;
  updated: string;
  sources: NoteSource[];
  /** The section that Robert named for it on the notes page, or null: then its conversation is its section. */
  section: string | null;
  /** A hash of the file, which an edit names to tell a change in between. */
  rev: string;
}

/**
 * The note's title: the text of its first line when that is a heading
 * "# ", or else the first words of its text.
 */
export function noteTitle(body: string): string {
  const heading = /^# +(.*\S)/.exec(body)?.[1];
  return heading ?? (firstWords(body).name || "Empty note");
}

/** The body with the title `title`: in place of its heading, or before its text. */
export function withTitle(body: string, title: string): string {
  const rest = /^# .*/.test(body)
    ? body.replace(/^# .*\n*/, "")
    : body.replace(/^\n+/, "");
  return rest ? `# ${title}\n\n${rest}` : `# ${title}\n`;
}
