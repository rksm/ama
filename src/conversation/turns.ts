// The turns of a conversation, for its branches (BRANCHES.org): a branch
// shares its parent's first turns, a fork at a block keeps the turns up to
// that block's, and the family's answer lists each branch's own turns.
//
// A turn is a prompt and what follows it, up to the next prompt. A prompt
// that the agent took in during its turn (Claude's absorbed prompt), or a
// steer that repeats the turn's prompt ID (Codex), goes on with the turn.
// The entries that a merge of turns brought (markMerged) are no turns of
// the conversation's own, and a merge as a prompt is a divider, no prompt.
//
// The reads take the conversation page's own pages, so every offset here is
// the one that the page shows, over the chain of a harness switch too.

import {
  type ContextUse,
  type Entry,
  type Merge,
  markMerged,
  rewindRanges,
} from "./entries.ts";
import type { Page, UsageAt } from "./read.ts";

export type PromptEntry = Extract<Entry, { kind: "prompt" }>;
export type ReplyEntry = Extract<Entry, { kind: "reply" }>;
export type MergeEntry = Extract<Entry, { kind: "divider" }> & {
  merge: Merge;
};

/** A whole conversation: its entries, oldest first, and how full the context was after each model call. */
export interface Whole {
  entries: Entry[];
  usage: UsageAt[];
}

/**
 * Reads the whole conversation through `page`, which answers the newest page
 * for null and else the page that ends before the offset, as chainPage
 * does. Null without a transcript.
 * lessismore: it reads every page of the conversation on each call. Revisit
 * when a family of long conversations answers slowly.
 */
export async function readWhole(
  page: (before: number | null) => Promise<Page | null>,
): Promise<Whole | null> {
  let newer = await page(null);
  if (!newer) return null;
  let entries = newer.entries;
  let usage = newer.usage ?? [];
  while (newer.before !== null) {
    const before = newer.before;
    const older = await page(before);
    if (!older) break;
    // An older page ends with the line at `before` again, parsed with the
    // line before it, which the newer page's first line lacked.
    entries = [...older.entries, ...entries.filter((e) => e.at !== before)];
    usage = [...(older.usage ?? []), ...usage.filter((u) => u.at !== before)];
    newer = older;
  }
  return { entries: markMerged(entries), usage };
}

/** A part of a conversation that a rewind dropped. */
export interface Dropped {
  /** The offset of the rewind's entry, or of the dropped prompt for a rewind that no turn followed yet. */
  at: number;
  /** The entries before this offset stayed: the active turns up to it are the part's shared ones. */
  after: number;
  entries: Entry[];
}

/**
 * The active entries, as the page shows them, and the parts that rewinds
 * dropped, oldest first. `pending` is the harness's ID of the prompt that a
 * rewind went back to before, which no turn followed yet (the record's
 * conversation.rewind): it drops that prompt and what follows.
 */
export function splitRewinds(
  entries: readonly Entry[],
  pending: string | null = null,
): { active: Entry[]; dropped: Dropped[] } {
  const ranges = rewindRanges(entries);
  const dropped: Dropped[] = ranges.map((r) => ({
    at: r.at,
    after: r.after,
    entries: entries.filter(
      (e) => e.kind !== "rewind" && r.after < e.at && e.at < r.at,
    ),
  }));
  let active = entries.filter(
    (e) =>
      e.kind !== "rewind" && !ranges.some((r) => r.after < e.at && e.at < r.at),
  );
  const cut = pending
    ? active.findIndex((e) => e.kind === "prompt" && e.id === pending)
    : -1;
  if (cut !== -1) {
    const at = (active[cut] as Entry).at;
    dropped.push({ at, after: at - 1, entries: active.slice(cut) });
    active = active.slice(0, cut);
  }
  return { active, dropped: dropped.filter((d) => d.entries.length > 0) };
}

/** A turn of a conversation. */
export interface Turn {
  prompt: PromptEntry;
  replies: ReplyEntry[];
  /** How full the context was after the turn's last model call, or null. */
  context: ContextUse | null;
}

/** A merge, after the turn of its number in the entries' turns (0 before the first). */
export interface MergeAt {
  entry: MergeEntry;
  after: number;
}

/** The turns and merges of entries in their order, as splitRewinds leaves them. */
export function foldTurns(
  entries: readonly Entry[],
  usage: readonly UsageAt[] = [],
): { turns: Turn[]; merges: MergeAt[] } {
  const turns: Turn[] = [];
  const merges: MergeAt[] = [];
  const starts: number[] = [];
  for (const entry of entries) {
    if (entry.merged) continue;
    const turn = turns.at(-1);
    if (entry.kind === "prompt") {
      const goesOn =
        turn &&
        (entry.absorbed ||
          (entry.id !== undefined && entry.id === turn.prompt.id));
      if (!goesOn) {
        turns.push({ prompt: entry, replies: [], context: null });
        starts.push(entry.at);
      }
    } else if (entry.kind === "reply") {
      turn?.replies.push(entry);
    } else if (mergeOf(entry)) {
      merges.push({ entry: entry as MergeEntry, after: turns.length });
    }
  }
  // A turn's context is the newest that a line of the turn names.
  for (const use of usage) {
    const i = starts.findLastIndex((at) => at <= use.at);
    const turn = turns[i];
    if (turn) turn.context = { tokens: use.tokens, window: use.window };
  }
  return { turns, merges };
}

/** The merge that an entry opens, or null (B's opening divider). */
export function mergeOf(entry: Entry): Merge | null {
  return entry.kind === "divider" ? (entry.merge ?? null) : null;
}

/**
 * The number of the turn that holds the entry at `at`, counted from 1: the
 * turn of the newest prompt at or before it. Null when no turn holds it,
 * as for an entry before the first prompt, or one that the active entries
 * lack.
 */
export function turnAt(
  entries: readonly Entry[],
  turns: readonly Turn[],
  at: number,
): number | null {
  if (!entries.some((e) => e.at === at)) return null;
  const n = turns.findLastIndex((t) => t.prompt.at <= at) + 1;
  return n > 0 ? n : null;
}

/** How many leading turns hold the same prompts in both, up to `most`. */
export function sameTurns(
  a: readonly Turn[],
  b: readonly Turn[],
  most: number,
): number {
  let n = 0;
  while (
    n < most &&
    n < a.length &&
    n < b.length &&
    (a[n] as Turn).prompt.text.trim() === (b[n] as Turn).prompt.text.trim()
  )
    n++;
  return n;
}
