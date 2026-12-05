// What the merge box (merge-box.ts) computes without the DOM: the blocks
// that a merge by blocks brings, the estimate of a merge's share of the
// target's context, and what the echo area says after a merge.

import type { MergeAnswer, MergePlan, MergeWay } from "../view/merge.ts";

/** What of a waiting merge the estimates read. */
type Merge = {
  way: MergeWay;
  text: string | null;
  picked: number[] | null;
  calls: boolean;
  sourceName: string;
  targetName: string;
};

/** The blocks that a merge by blocks brings: the picked ones, or else the source's last reply. */
export function pickedBlocks(
  merge: Pick<Merge, "picked">,
  plan: Pick<MergePlan, "blocks">,
): number[] {
  if (merge.picked) return merge.picked;
  const last = plan.blocks.findLast((b) => b.kind === "reply");
  return last ? [last.at] : [];
}

/**
 * About how many tokens the merge adds to the target's context: a text's
 * length over 4, as the server's estimate of a merge of turns counts.
 */
export function mergeTokens(
  merge: Pick<Merge, "way" | "text" | "picked" | "calls">,
  plan: Pick<MergePlan, "blocks" | "turns">,
): number {
  if (merge.way === "turns")
    return merge.calls ? plan.turns.tokens : plan.turns.tokensWithoutCalls;
  if (merge.way === "message") return Math.ceil((merge.text ?? "").length / 4);
  const picked = new Set(pickedBlocks(merge, plan));
  return Math.ceil(
    plan.blocks
      .filter((b) => picked.has(b.at))
      .reduce((n, b) => n + b.text.length, 0) / 4,
  );
}

/** What the box says the merge takes of the target's context. */
export function shareText(
  tokens: number,
  context: MergePlan["context"],
  target: string,
): string {
  if (!context?.window) return `about ${tokens.toLocaleString("en-US")} tokens`;
  const share = Math.max(1, Math.round((tokens / context.window) * 100));
  const now = Math.round((context.tokens / context.window) * 100);
  return `about ${share}% of ${target}'s context, which is ${now}% full`;
}

/** What the echo area says after a merge. */
export function mergedText(
  merge: Pick<Merge, "sourceName" | "targetName" | "way">,
  answer: Pick<MergeAnswer, "as" | "queued" | "sourceClosed">,
): string {
  const how =
    merge.way === "turns"
      ? answer.as === "history"
        ? "as history"
        : "as one prompt with its turns"
      : merge.way === "blocks"
        ? "as picked blocks"
        : "as a message";
  const when = answer.queued
    ? answer.as === "history"
      ? ", after the running turn"
      : ", queued"
    : "";
  const closed =
    answer.sourceClosed === true
      ? `, and closed ${merge.sourceName}`
      : answer.sourceClosed === false
        ? `. ${merge.sourceName} did not close`
        : "";
  return `Merged ${merge.sourceName} into ${merge.targetName} ${how}${when}${closed}`;
}
