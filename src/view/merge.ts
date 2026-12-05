// What the server, the page, and the CLI share about a merge (BRANCHES.org,
// "Merges"): the bodies and the JSON of the merge routes of a target agent,
// and the checks of a merge's body.
//
// - GET  /api/agents/<machine>/<target>/merge?source=<ID>: the MergePlan,
//   what the merge box shows before the merge.
// - GET  /api/agents/<machine>/<target>/merge-draft?source=<ID>: the
//   MergeDraft, the message's draft, which can take a while.
// - POST /api/agents/<machine>/<target>/merge with a MergeBody: the merge,
//   answered with a MergeAnswer.
//
// The source is any agent of the target's family on the target's machine,
// open or closed. The page bundle imports this file, so it imports only
// types and page-safe code.

import type { ContextUse } from "../conversation/entries.ts";
import {
  MERGE_WAYS,
  type MergeSource,
  type MergeWay,
} from "../conversation/marker.ts";

export { MERGE_WAYS, type MergeSource, type MergeWay };

/** A prompt or a reply of the source that the merge by blocks can pick. */
export type MergeBlock = {
  /** The entry's byte offset in the source's page transcript: what a pick names. */
  at: number;
  kind: "prompt" | "reply";
  text: string;
  time: string | null;
};

/** What the merge box shows before a merge, for one source and target. */
export type MergePlan = {
  source: MergeSource & { closed: boolean };
  /**
   * The bytes of the source's page transcript that the merge brings: its
   * entries after `from`, where its line left the target's or where the last
   * merge from it ended, up to `upto`, its end now.
   */
  from: number;
  upto: number;
  /** The source's prompts and replies in that range, oldest first, without those that it got by a merge. */
  blocks: MergeBlock[];
  /**
   * The merge of turns: its counts, and the estimate of its tokens with and
   * without the tool calls and their results.
   */
  turns: {
    prompts: number;
    replies: number;
    calls: number;
    tokens: number;
    tokensWithoutCalls: number;
  };
  /**
   * How the turns would go into the target: as "history", or as one
   * "prompt" with the turns as text, when the target's harness cannot take
   * history or the turns do not fit its window.
   */
  as: "history" | "prompt";
  /** How full the target's context is now, when known. */
  context: ContextUse | null;
};

/** The draft of a merge by message: the source's answer to a side question, or a closed source's last reply. */
export type MergeDraft = { draft: string; by: "side" | "last-reply" };

/** The body of POST merge. */
export type MergeBody = {
  /** The source agent's ID on the target's machine. */
  source: string;
  way: MergeWay;
  /** For "message": the text, as Robert edited the draft. */
  text?: string;
  /** For "blocks": the picked blocks by their `at`, in any order. */
  blocks?: number[];
  /** For "turns": with the tool calls and their results. True when left out. */
  calls?: boolean;
  /** Close the source once the merge is done or queued. */
  closeSource?: boolean;
  /**
   * Where the source's line left the target's, in the source's page
   * transcript, until the branch records name it (chunk A). 0 when left out.
   */
  from?: number;
  /** The page's request ID and time, so a retry merges once. */
  id?: string;
  at?: number;
};

/**
 * The answer of POST merge: the merge's ID, how it went in, and whether it
 * waits: a merge of turns as history for the end of the running turn, and
 * a merge as a prompt in the queue, as a prompt does.
 */
export type MergeAnswer = {
  ok: true;
  merge: string;
  as: "history" | "prompt";
  queued: boolean;
  /** Set when closeSource was asked: whether the source closed. */
  sourceClosed?: boolean;
};

/** Why a body of POST merge is no merge, or null. */
export function mergeBodyError(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return "the body is no object";
  const b = body as Record<string, unknown>;
  if (typeof b.source !== "string" || !b.source) return "source names no agent";
  if (!MERGE_WAYS.includes(b.way as MergeWay))
    return `way is one of ${MERGE_WAYS.join(", ")}`;
  if (b.way === "message" && (typeof b.text !== "string" || !b.text.trim()))
    return "a merge by message needs its text";
  if (
    b.way === "blocks" &&
    (!Array.isArray(b.blocks) ||
      b.blocks.length === 0 ||
      !b.blocks.every((n) => Number.isInteger(n) && n >= 0))
  )
    return "a merge by blocks needs the picked blocks' offsets";
  if ("calls" in b && typeof b.calls !== "boolean")
    return "calls is true or false";
  if ("closeSource" in b && typeof b.closeSource !== "boolean")
    return "closeSource is true or false";
  if ("from" in b && !(Number.isInteger(b.from) && (b.from as number) >= 0))
    return "from is a byte offset";
  return null;
}
