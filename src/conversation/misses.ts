// A conversation's cache misses: a fold over a transcript's parsed lines,
// oldest first, that hands each model call with the active call before it to
// the core rule (cache.ts). The page's reader runs it over a page and over
// the lines that it follows (read.ts), and the stats run it over the turns
// (stats.ts), so both name the same misses. See BRIEF.org, "Agent
// conversation page".

import { type Call, miss } from "./cache.ts";
import type { Entry, Item } from "./entries.ts";

/** A model call as the fold keeps it: with its line's offset, and its ID (Spent.id). */
type KeptCall = Call & { at: number; id?: string };

/** What the fold carries from one line to the next. */
export type Calls = {
  /**
   * The model calls so far, active or abandoned, oldest first, each with the
   * life that the conversation last named at it. A rewind finds its call
   * here.
   */
  // lessismore: only the last KEPT calls stay, so a rewind past them leaves
  // the next call without one to compare with. The stats save them for each
  // transcript (stats.json). Revisit when such a rewind hides a miss in use.
  seen: KeptCall[];
  /**
   * The call that the next one compares with: the last call, or after a
   * rewind, the last call at or before its target, also one that an earlier
   * rewind abandoned.
   */
  // lessismore: a rewind to a line of a branch that holds no call yet goes
  // back to the last call before that line in the file, which may lie on an
  // abandoned branch. Revisit when one shows up.
  last: KeptCall | null;
  /** The model of the calls that follow, where a line of its own names it (Codex). */
  model: string | null;
  /**
   * The line of the first model output since the last call. A call's
   * divider goes there, before its reply: Codex counts a call's tokens only
   * after its output.
   */
  output: number | null;
  /** A branch's start marker came since the last call: the next call is the branch's first. */
  branch: boolean;
};

const KEPT = 256;

export const noCalls = (): Calls => ({
  seen: [],
  last: null,
  model: null,
  output: null,
  branch: false,
});

/**
 * The divider of a call in the items of the line at `at` that missed the
 * cache, as an entry before the blocks of the line where the call's output
 * starts (`n` -1, since a page sorts by place), or none. Advances `calls`.
 * A line that repeats the last call's ID repeats that call, and a line
 * without billed tokens has no `spent` (as Codex's context updates): neither
 * is a call.
 */
export function missDividers(calls: Calls, at: number, items: Item[]): Entry[] {
  const out: Entry[] = [];
  for (const item of items) {
    if (item.kind === "model") calls.model = item.model;
    else if (item.kind === "rewind") {
      calls.last = calls.seen.findLast((call) => call.at <= item.after) ?? null;
      calls.output = null;
    } else if (item.kind === "prompt" && item.branchStart) calls.branch = true;
    else if (
      item.kind === "reply" ||
      item.kind === "thinking" ||
      item.kind === "call"
    )
      calls.output ??= at;
    else if (item.kind === "usage" && item.spent) {
      const output = calls.output ?? at;
      calls.output = null;
      const { spent } = item;
      const time = item.time === null ? Number.NaN : Date.parse(item.time);
      if (Number.isNaN(time)) continue;
      const { last } = calls;
      if (spent.id !== undefined && spent.id === last?.id) continue;
      const call = {
        time,
        prompt: spent.input + spent.cacheRead + spent.cacheWrite,
        read: spent.cacheRead,
        life: spent.life ?? last?.life ?? null,
        at,
        ...(spent.id !== undefined && { id: spent.id }),
      };
      const found = last && miss(last, call, calls.branch);
      if (found)
        out.push({
          kind: "divider",
          label: "Cache miss",
          text: "",
          miss: {
            ...found,
            model: spent.model ?? item.model ?? calls.model,
            wrote: spent.cacheWrite > 0,
          },
          time: item.time,
          at: output,
          n: -1,
        });
      calls.seen.push(call);
      if (calls.seen.length > KEPT) calls.seen.shift();
      calls.last = call;
      calls.branch = false;
    }
  }
  return out;
}
