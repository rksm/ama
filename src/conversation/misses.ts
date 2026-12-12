// A conversation's cache misses: a fold over a transcript's parsed lines,
// oldest first, that hands each model call with the call before it to the
// core rule (cache.ts). The page's reader runs it over a page and over
// the lines that it follows (read.ts), and the stats run it over the turns
// (stats.ts), so both name the same misses. See BRIEF.org, "Agent
// conversation page".

import { type Call, miss } from "./cache.ts";
import type { Entry, Item } from "./entries.ts";

/** What the fold carries from one line to the next. */
export type Calls = {
  /** The call that the next one compares with, with its ID (Spent.id), or none. */
  last: (Call & { id?: string }) | null;
  /** Current reported or estimated cache lifetime in seconds, or null if unknown. */
  life: number | null;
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

export const noCalls = (): Calls => ({
  last: null,
  life: null,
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
    if (item.kind === "model") {
      calls.model = item.model;
      if (item.life !== undefined) calls.life = item.life;
    } else if (item.kind === "rewind") {
      // After a rewind, as after a compaction, the next call compares with
      // nothing.
      // lessismore: a real miss on the first call after a rewind, or after a
      // return to an abandoned Pi branch, counts nowhere. Revisit when such
      // misses matter in use.
      calls.last = null;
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
      if (spent.life !== undefined) calls.life = spent.life;
      const call = {
        time,
        prompt: spent.input + spent.cacheRead + spent.cacheWrite,
        read: spent.cacheRead,
        life: calls.life,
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
      calls.last = call;
      calls.branch = false;
    }
  }
  return out;
}
