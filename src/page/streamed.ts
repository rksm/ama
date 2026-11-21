// The reply that the agent's harness writes now, as its runner streams it
// (`ama agent stream`), for the conversation page. The page shows it below
// the entries while a turn runs, until the transcript holds the reply: the
// transcript decides what stays. The runner's tests fold its stream with
// this file too, so it uses no DOM APIs.

import type { Entry } from "../conversation/entries.ts";
import type { ReplyPart } from "../runner/runner.ts";

/** The running reply: the harness's ID of its message, and its text so far. */
export interface Streamed {
  id: string;
  text: string;
}

/**
 * The reply after a part of the stream: null ends it, a part at 0 starts
 * it, and a later part adds to the same message. A part that does not fit
 * drops the reply, since no text is better than a wrong one.
 */
export function nextReply(
  reply: Streamed | null,
  part: ReplyPart | null,
): Streamed | null {
  if (part === null) return null;
  if (part.at === 0) return { id: part.id, text: part.text };
  if (reply?.id === part.id && reply.text.length === part.at) {
    return { id: part.id, text: reply.text + part.text };
  }
  return null;
}

/**
 * The reply that the page shows: none while no turn runs, as after a stop,
 * and none once a loaded reply entry names its message, since the entry
 * shows its text then.
 */
export function shownReply(
  reply: Streamed | null,
  working: boolean,
  entries: Iterable<Entry>,
): Streamed | null {
  if (!reply || !working || !reply.text.trim()) return null;
  for (const entry of entries) {
    if (entry.kind === "reply" && entry.id === reply.id) return null;
  }
  return reply;
}
