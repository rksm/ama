// The turns of a conversation, for its branches (BRIEF.org, "Branches"): a
// branch shares its parent's first turns, a fork at a block keeps the turns
// up to that block's, and the family's answer lists each branch's own turns.
//
// A turn is a prompt and what follows it, up to the next prompt. A prompt
// that the agent took in during its turn (Claude's absorbed prompt), or a
// steer that repeats the turn's prompt ID (Codex), goes on with the turn.
// A merge as a prompt is a divider, and a turn as the harness took it, so a
// fork's cut and the stats count it as one. A merge of turns as history is
// no turn: it sits after the turn before it, and the entries that it
// brought (markMerged) are no turns of the conversation's own.
//
// The reads take the conversation page's own pages, so every offset here is
// the one that the page shows, over the chain of a harness switch too.

import { canonical, digest } from "../view/table.ts";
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
    // line before it, which the newer page's first line lacked. The page of
    // an earlier stint of a harness switch ends before it instead.
    const again = (older: readonly { at: number }[]) => (x: { at: number }) =>
      x.at !== before || !older.some((o) => o.at === before);
    entries = [...older.entries, ...entries.filter(again(older.entries))];
    usage = [...(older.usage ?? []), ...usage.filter(again(older.usage ?? []))];
    newer = older;
  }
  return { entries: markMerged(entries), usage };
}

/** A history that a rewind left: the conversation as it stood right before the rewind. */
export interface Dropped {
  /**
   * The offset of the rewind's entry, or for a rewind that no turn followed
   * yet, one past the conversation's last entry: the dropped prompt's own
   * offset can be an earlier rewind's.
   */
  at: number;
  /** The rewind kept the entries up to this offset: the history's turns up to it are its shared ones. */
  after: number;
  history: Whole;
}

/**
 * The active history, as the page shows it, and each history that a rewind
 * left, oldest first. `pending` is the harness's ID of the prompt that a
 * rewind went back to before, which no turn followed yet (the record's
 * conversation.rewind): it drops that prompt and what follows.
 */
export function splitRewinds(
  whole: Whole,
  pending: string | null = null,
): { active: Whole; dropped: Dropped[] } {
  const dropped: Dropped[] = [];
  for (const rewind of whole.entries) {
    if (rewind.kind !== "rewind" || rewind.after === undefined) continue;
    const history = historyBefore(whole, rewind.at);
    if (history.entries.some((e) => e.at > (rewind.after as number))) {
      dropped.push({ at: rewind.at, after: rewind.after, history });
    }
  }
  const active = historyBefore(whole, Infinity);
  const cut = pending
    ? active.entries.findIndex(
        (e) =>
          (e.kind === "prompt" || mergeOf(e)?.as === "prompt") &&
          (e as PromptEntry | MergeEntry).id === pending,
      )
    : -1;
  if (cut === -1) return { active, dropped };
  const at = (active.entries[cut] as Entry).at;
  const end = (whole.entries.at(-1) as Entry).at + 1;
  dropped.push({ at: end, after: at - 1, history: active });
  return {
    active: {
      entries: active.entries.slice(0, cut),
      usage: active.usage.filter((u) => u.at < at),
    },
    dropped,
  };
}

/** The history as it stood before the offset: what the rewinds before it left, its usage too. */
function historyBefore(whole: Whole, upto: number): Whole {
  const before = whole.entries.filter((e) => e.at < upto);
  const ranges = rewindRanges(before);
  const kept = (x: { at: number }) =>
    x.at < upto && !ranges.some((r) => r.after < x.at && x.at < r.at);
  return {
    entries: before.filter((e) => e.kind !== "rewind" && kept(e)),
    usage: whole.usage.filter(kept),
  };
}

/** A turn of a conversation. */
export interface Turn {
  /** Its prompt, or the divider of a merge as a prompt. */
  prompt: PromptEntry | MergeEntry;
  replies: ReplyEntry[];
  /** How full the context was after the turn's last model call, or null. */
  context: ContextUse | null;
}

/** A merge, after the turn of its number in the entries' turns (0 before the first). */
export interface MergeAt {
  entry: MergeEntry;
  after: number;
}

/** The turns and merges of a history, as splitRewinds leaves it. */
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
    const merge = mergeOf(entry);
    if (merge) merges.push({ entry: entry as MergeEntry, after: turns.length });
    if (entry.kind === "prompt" || merge?.as === "prompt") {
      // A merge as a prompt that was steered into a running turn goes on
      // with it, as a steered prompt does.
      const start = entry as PromptEntry | MergeEntry;
      const goesOn =
        turn &&
        (start.absorbed ||
          (start.id !== undefined && start.id === turn.prompt.id));
      if (!goesOn) {
        turns.push({ prompt: start, replies: [], context: null });
        starts.push(entry.at);
      }
    } else if (entry.kind === "reply") {
      turn?.replies.push(entry);
    }
  }
  // A turn's context is the newest that a line of the turn names.
  for (const use of usage) {
    const i = starts.findLastIndex((at) => at <= use.at);
    const turn = turns[i];
    if (turn) {
      turn.context = {
        tokens: use.tokens,
        window: use.window ?? turn.context?.window ?? null,
      };
    }
  }
  return { turns, merges };
}

/** The turns and merges of a history, and whether it starts late. */
export interface HistoryTurns {
  turns: Turn[];
  merges: MergeAt[];
  /** Whether a compaction comes before its first turn, so the conversation starts in the middle of its line. */
  late: boolean;
}

/** A history that a rewind left, as LineTurns holds it. */
export type DroppedTurns = HistoryTurns & { at: number; after: number };

/**
 * A conversation's turns as its family needs them (src/server/branches.ts):
 * those of its active history, and those of each history that a rewind
 * left (splitRewinds). The machine that holds the transcript reads them
 * (`ama agent query turns` / `turns-since`), so only these cross the network.
 */
export interface LineTurns extends HistoryTurns {
  dropped: DroppedTurns[];
}

/**
 * Digests of what a dashboard already holds for one member, sent with
 * `ama agent query turns-since`. `before` covers turns before index
 * `count - 1`, since the last held turn can still grow with new replies
 * or context.
 */
export interface TurnsHave {
  count: number;
  before: string;
  merges: string;
  late: string;
  dropped: string;
}

/**
 * The answer of `ama agent query turns-since` for one member: replaces held
 * turns from `from` on (0 for a whole line), and carries `merges`, `late`,
 * and `dropped` only when they differ from what the dashboard holds (always
 * on a whole line).
 */
export interface TurnsDelta {
  from: number;
  turns: Turn[];
  merges?: MergeAt[];
  late?: boolean;
  dropped?: DroppedTurns[];
}

/**
 * Per-turn and part digests that the server keeps with a member's turns so
 * a growing line hashes only newly settled turns rather than the whole line.
 */
export interface TurnsDigests {
  /** `digest(canonical(turn))` for each turn before the last (`0 .. count - 2`). */
  turns: string[];
  have: TurnsHave;
}

const partDigest = (value: unknown): string => digest(canonical(value));

/** Digest of the first `upto` turns, from each turn's own digest so the server can extend it turn by turn. */
function turnsPrefixDigest(turns: readonly Turn[], upto: number): string {
  const tags: string[] = [];
  for (let i = 0; i < upto; i++) tags.push(partDigest(turns[i]));
  return partDigest(tags);
}

/**
 * The part of `line` that brings a dashboard holding `have` up to date:
 * only the turns from `have.count - 1` on, and each of `merges`, `late`,
 * and `dropped` only when its digest differs, provided `line` has at least
 * `have.count` turns and its turns before `have.count - 1` match
 * `have.before`. Otherwise the whole line (`from: 0` with every field).
 */
export function turnsSince(
  line: LineTurns,
  have: TurnsHave | null,
): TurnsDelta {
  if (
    have !== null &&
    Number.isInteger(have.count) &&
    have.count > 0 &&
    line.turns.length >= have.count &&
    turnsPrefixDigest(line.turns, have.count - 1) === have.before
  ) {
    const from = have.count - 1;
    const delta: TurnsDelta = { from, turns: line.turns.slice(from) };
    if (partDigest(line.merges) !== have.merges) delta.merges = line.merges;
    if (partDigest(line.late) !== have.late) delta.late = line.late;
    if (partDigest(line.dropped) !== have.dropped) delta.dropped = line.dropped;
    return delta;
  }
  return {
    from: 0,
    turns: line.turns,
    merges: line.merges,
    late: line.late,
    dropped: line.dropped,
  };
}

/**
 * Merges a `turns-since` answer into what the server held and updates its
 * stored digests incrementally, so unchanged turns and parts are not hashed
 * again.
 */
export function applyTurnsDelta(
  kept: { turns: LineTurns; digests: TurnsDigests } | null,
  delta: TurnsDelta,
): { turns: LineTurns; digests: TurnsDigests } {
  const turns =
    kept && delta.from > 0
      ? [...kept.turns.turns.slice(0, delta.from), ...delta.turns]
      : delta.turns;
  const merges =
    delta.merges !== undefined ? delta.merges : (kept?.turns.merges ?? []);
  const late =
    delta.late !== undefined ? delta.late : (kept?.turns.late ?? false);
  const dropped =
    delta.dropped !== undefined ? delta.dropped : (kept?.turns.dropped ?? []);

  const beforeCount = Math.max(0, turns.length - 1);
  const keepCount = kept
    ? Math.min(delta.from, beforeCount, kept.digests.turns.length)
    : 0;
  const turnTags = kept ? kept.digests.turns.slice(0, keepCount) : [];
  for (let i = keepCount; i < beforeCount; i++) {
    turnTags.push(partDigest(turns[i]));
  }
  // Reuse the previous prefix digest when the settled turns did not change.
  const before =
    kept &&
    keepCount === beforeCount &&
    kept.digests.turns.length === beforeCount
      ? kept.digests.have.before
      : partDigest(turnTags);

  const have: TurnsHave = {
    count: turns.length,
    before,
    merges:
      delta.merges !== undefined
        ? partDigest(delta.merges)
        : (kept?.digests.have.merges ?? partDigest(merges)),
    late:
      delta.late !== undefined
        ? partDigest(delta.late)
        : (kept?.digests.have.late ?? partDigest(late)),
    dropped:
      delta.dropped !== undefined
        ? partDigest(delta.dropped)
        : (kept?.digests.have.dropped ?? partDigest(dropped)),
  };
  return {
    turns: { turns, merges, late, dropped },
    digests: { turns: turnTags, have },
  };
}

/**
 * Reads the conversation's turns through `page`, as readWhole does, with
 * `pending` as splitRewinds takes it. Null without a transcript.
 */
export async function readTurns(
  page: (before: number | null) => Promise<Page | null>,
  pending: string | null,
): Promise<LineTurns | null> {
  const whole = await readWhole(page);
  if (!whole) return null;
  const { active, dropped } = splitRewinds(whole, pending);
  return {
    ...historyTurns(active),
    dropped: dropped.map(({ at, after, history }) => ({
      at,
      after,
      ...historyTurns(history),
    })),
  };
}

function historyTurns(history: Whole): HistoryTurns {
  const { turns, merges } = foldTurns(history.entries, history.usage);
  const first = turns[0]?.prompt.at ?? Number.POSITIVE_INFINITY;
  return {
    turns: turns.map(slim),
    merges,
    // Each parser labels a compaction's divider "Compacted".
    late: history.entries.some(
      (e) => e.at < first && e.kind === "divider" && e.label === "Compacted",
    ),
  };
}

/**
 * The turn without what its family never shows: the prompt's images, and
 * each reply's text after the 200 characters that follow its leading
 * space, of which the reply's stamp (agent-links.ts) and first line read
 * no more. The prompt's text stays whole, since sameTurn compares it.
 */
function slim(turn: Turn): Turn {
  const { prompt } = turn;
  return {
    ...turn,
    prompt:
      prompt.kind === "prompt"
        ? { ...prompt, images: [], imageLine: undefined }
        : prompt,
    replies: turn.replies.map((r) => ({
      ...r,
      text: r.text.slice(0, r.text.search(/\S|$/) + 200),
    })),
  };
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

/** Whether both are turns that hold the same prompt. */
export const sameTurn = (a: Turn | undefined, b: Turn | undefined): boolean =>
  !!a && !!b && a.prompt.text.trim() === b.prompt.text.trim();

/** How many leading turns hold the same prompts in both, up to `most`. */
export function sameTurns(
  a: readonly Turn[],
  b: readonly Turn[],
  most: number,
): number {
  let n = 0;
  while (n < most && sameTurn(a[n], b[n])) n++;
  return n;
}
