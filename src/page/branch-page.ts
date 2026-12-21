// What a conversation's page shows of its family (BRIEF.org, "On the
// conversation page"): on a branch's page, the blocks that it shares with
// its parent fold into one line at the top, and after a block that branches
// leave from, a line names them, each as a chip that opens the branch.

import type { Entry } from "../conversation/entries.ts";
import type { BranchJson, FamilyJson } from "../view/branches.ts";
import { agentHref } from "./agent-links.ts";

/**
 * The byte offset before which the page's entries are the ones that the
 * agent's branch shares with its parent: where its first own turn's prompt
 * starts, or 0 for an agent that is no branch. Before the family names an
 * own turn, the prompt after the shared ones starts it, among the page's
 * `entries`, sorted.
 */
export function sharedBefore(
  branch: BranchJson | undefined,
  entries: readonly Entry[],
): number {
  if (!branch?.parent) return 0;
  const own = branch.turns[0];
  if (own) return own.prompt.at;
  const prompts = entries.filter((e) => e.kind === "prompt" && !e.absorbed);
  return prompts[branch.shared]?.at ?? Number.POSITIVE_INFINITY;
}

/**
 * The branches with an agent that leave after one of the branch's own
 * turns, by the key of the turn's last block on the page ("<at> <n>"): its
 * last final reply, or else its last reply, or else its prompt.
 */
export function branchesLeaving(
  family: FamilyJson,
  branch: BranchJson,
): Map<string, BranchJson[]> {
  const out = new Map<string, BranchJson[]>();
  for (const child of family.branches) {
    if (child.parent !== branch.id || !child.agent) continue;
    const turn = branch.turns.find((t) => t.number === child.shared);
    if (!turn) continue;
    const last =
      turn.replies.findLast((r) => r.final) ??
      turn.replies.at(-1) ??
      turn.prompt;
    const key = `${last.at} ${last.n}`;
    out.set(key, [...(out.get(key) ?? []), child]);
  }
  return out;
}

/**
 * The turn of the branch that holds the entry at byte `at` of its page, in
 * words, such as `turn 2, "Start with A."`, or "its newest turn" for null,
 * as the branch dialog and the menus name a block. Null for a block before
 * the branch's own turns, such as one that it shares with its parent.
 */
export function turnWords(
  branch: BranchJson,
  at: number | null,
): string | null {
  if (at === null) return "its newest turn";
  const turn = branch.turns.findLast((t) => t.prompt.at <= at);
  return turn ? `turn ${turn.number}, "${turn.text}"` : null;
}

/** The parent's name, as the fold of shared blocks names it. */
export function parentName(family: FamilyJson, branch: BranchJson): string {
  const parent = family.branches.find((b) => b.id === branch.parent);
  return parent?.agent?.name ?? branch.parent ?? "its parent";
}

/** The line under a block that branches leave from, with a chip for each. */
export function branchLine(
  machine: string,
  key: string,
  leaving: BranchJson[],
): HTMLElement {
  const node = document.createElement("div");
  node.className = "branch-line";
  node.dataset.key = `branches ${key}`;
  node.dataset.what = "branch point";
  const words = document.createElement("span");
  words.className = "muted";
  words.textContent =
    leaving.length === 1
      ? "a branch leaves here"
      : `${leaving.length} branches leave here`;
  node.append(words);
  for (const branch of leaving) {
    const link = chip(
      branch.agent?.name ?? branch.id,
      `${machine}:${branch.id}`,
    );
    if (branch.agent?.status === "closed") link.classList.add("closed");
    node.append(" ", link);
  }
  return node;
}

/** A branch's chip, which opens its page through the frame's agent links. */
export function chip(name: string, agent: string): HTMLAnchorElement {
  const link = document.createElement("a");
  link.className = "branch-chip";
  link.textContent = name;
  link.href = agentHref(agent);
  link.dataset.agent = agent;
  link.title = `Open ${name}`;
  return link;
}
