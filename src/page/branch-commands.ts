// The branch, merge, and side chat commands (BRANCHES.org, "The log" and
// "The conversation page"), which the log and the conversation page share.
// Each menu is a transient, as magit's: one key opens the app's menu
// (menu.ts) under an anchor, and a single key there runs an item or flips a
// switch. The caller names where the commands act: the family, the branch
// and the block at point, and the current branch.

import type { EntryRef, FamilyJson } from "../view/branches.ts";

/** Where the commands act: the log's row, or the conversation's selected block. */
export interface BranchAt {
  /** The family, as GET /api/branches answers it. */
  family: FamilyJson;
  /** The key of the branch at point, in family.branches. */
  branch: string;
  /**
   * The block at point, in the offsets of the page of that branch's
   * `conversation`, or null for the branch's newest block.
   */
  block: EntryRef | null;
  /** The key of the current branch: the one whose conversation last had the cursor. */
  current: string;
  /** The element that the menu hangs from, such as the row or the selected block. */
  anchor: HTMLElement;
  /**
   * Shows a page where the caller wants it: a new branch, the merge's
   * target with its merge box open, or a side chat's agent.
   */
  show: (address: string) => void;
  /** The calling buffer's notice, for a failure that should stay. */
  notice: (text: string) => void;
  /** The calling buffer's signal: a late answer shows nothing after it aborted. */
  signal: AbortSignal;
}

/** The branch menu: a new branch after the block at point, rename, close. */
export function openBranchMenu(at: BranchAt): void {
  void at;
}

/**
 * The merge menu: the branch at point into the current one as a message,
 * as picked blocks, or as all its turns; the current one into another
 * branch; and the switch that closes the source afterwards.
 */
export function openMergeMenu(at: BranchAt): void {
  void at;
}

/** The side chat menu: ask at the block at point, keep the side chat as a branch, drop it. */
export function openSideMenu(at: BranchAt): void {
  void at;
}
