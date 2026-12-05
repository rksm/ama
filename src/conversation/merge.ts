// What a merge sends (BRANCHES.org, "Merges"), from the entries that
// branchEntries (chain.ts) reads of its source: the blocks that the merge
// box offers, the text of picked blocks or of all turns as a prompt, and the
// received conversation of a merge of turns as history.

import type { StintEntries } from "./chain.ts";
import { harnessName } from "./marker.ts";
import {
  type Counts,
  type Received,
  receivedConversation,
} from "./received.ts";

/** A prompt or a reply of the source, with the harness and the model of its stint. */
export type SourceBlock = {
  at: number;
  kind: "prompt" | "reply";
  text: string;
  time: string | null;
  harness: string;
  model: string | null;
};

/** The source's prompts and replies, progress notes too, oldest first. */
export function sourceBlocks(stints: readonly StintEntries[]): SourceBlock[] {
  return stints.flatMap(({ harness, model, entries }) =>
    entries.flatMap((e): SourceBlock[] =>
      (e.kind === "prompt" || e.kind === "reply") && e.text.trim()
        ? [
            {
              at: e.at,
              kind: e.kind,
              text: e.text,
              time: e.time,
              harness,
              model,
            },
          ]
        : [],
    ),
  );
}

/**
 * The blocks as a prompt's body, word for word, each under a line that
 * says who wrote it and when: "User" for a prompt, the harness and its
 * model for a reply.
 */
export function quotedBlocks(blocks: readonly SourceBlock[]): string {
  return blocks
    .map((b) => {
      const who =
        b.kind === "prompt"
          ? "User"
          : [harnessName(b.harness), b.model].filter(Boolean).join(" · ");
      const when = b.time ? ` (${b.time})` : "";
      return `--- ${who}${when}:\n${b.text}`;
    })
    .join("\n\n");
}

/**
 * The received conversation of a merge of turns, and its counts: with the
 * tool calls and their results, or without them.
 */
export function mergedTurns(
  stints: readonly StintEntries[],
  calls: boolean,
): { items: Received[]; counts: Counts } {
  return receivedConversation(
    calls
      ? stints
      : stints.map((s) => ({
          ...s,
          entries: s.entries.filter(
            (e) => e.kind !== "call" && e.kind !== "result",
          ),
        })),
  );
}

/**
 * The side question that asks a source for the draft of a merge by
 * message into the target `target`.
 */
export function draftQuestion(target: string): string {
  return `Another branch of this conversation, "${target}", will get a message from you. Write that message: what you found, decided, and changed since that branch and you went apart, for a reader who knows the conversation up to then. Answer with the message only.`;
}
