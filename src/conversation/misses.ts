// A conversation's cache misses: a fold over a transcript's parsed lines,
// oldest first, that hands each model call with the active call before it to
// the core rule (cache.ts). The page's reader runs it over a page and over
// the lines that it follows (read.ts), and the stats run it over the turns
// (stats.ts), so both name the same misses. See BRIEF.org, "Agent
// conversation page".

import { type Call, miss } from "./cache.ts";
import type { Entry, Item } from "./entries.ts";

/** What the fold carries from one line to the next. */
export type Calls = {
  /**
   * The model calls so far, oldest first, each with the life that the
   * conversation last named, the offset of its line, and its ID where
   * several lines repeat one call's counts (Spent.id). A rewind drops the
   * calls after its target, so the next call compares with the one that
   * the conversation went back to.
   */
  // lessismore: only the last KEPT calls stay, so a rewind past them leaves
  // the next call without one to compare with. Revisit when such a rewind
  // hides a miss in use.
  kept: (Call & { at: number; id?: string })[];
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

const KEPT = 64;

export const noCalls = (): Calls => ({
  kept: [],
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
      calls.kept = calls.kept.filter((call) => call.at <= item.after);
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
      const last = calls.kept.at(-1);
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
      calls.kept.push(call);
      if (calls.kept.length > KEPT) calls.kept.shift();
      calls.branch = false;
    }
  }
  return out;
}
