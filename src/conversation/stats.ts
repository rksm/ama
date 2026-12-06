// The turns of a conversation, for the stats page (BRIEF.org, "Stats"). A
// turn runs from a prompt to the last line before the next prompt. The fold
// reads the items that the conversation page's parsers make, so what counts
// as a prompt, a reply, or a tool call has one home per harness.

import { type Call, type Cause, miss } from "./cache.ts";
import type { Item, Spent } from "./entries.ts";
import {
  type Agent,
  LINE_BYTES,
  parseLines,
  runScript,
  type Ssh,
  shellQuote,
  source,
  sourceScript,
} from "./read.ts";

/** One turn of an agent. Times are in ms since the epoch, spans in seconds. */
export interface Turn {
  /** When the prompt came. */
  at: number;
  /** From the prompt to the turn's last transcript line. */
  took: number;
  /** From the prompt to the first reply text, or null without one. */
  first: number | null;
  /** The prompt's length in characters. */
  chars: number;
  /** The model and effort of the turn's last model call that names them. */
  model: string | null;
  effort: string | null;
  /** The tokens of all its model calls: read fresh, read from and written to the cache, and written. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** The harness's own price of the turn in dollars, which only Pi records. */
  cost: number | null;
  /** Its tool calls, by tool. */
  tools: Record<string, number>;
  /** The tool calls that failed. */
  failed: number;
  /** The HTTP status of each API error, or 0 when the transcript names none. */
  errors: number[];
  /** Robert stopped the turn. */
  interrupted: boolean;
  /**
   * Its model calls that missed the prompt cache (cache.ts): the cause, the
   * tokens lost, and what prices them (lostCost): whether the call wrote to
   * the cache, and the call's model, where it names one. A turn can change
   * its model between calls.
   */
  misses: { cause: Cause; lost: number; wrote: boolean; model?: string }[];
}

/**
 * The fold over a conversation's items, which a later read of the same
 * transcript goes on with: its turns, the last counted model call that has an
 * ID, and the model and effort that Codex named last.
 */
export interface TurnFold {
  turns: Turn[];
  last: Spent | null;
  named: { model: string; effort: string | null } | null;
  /**
   * Inside a merge of turns as history, whose turns are the source's: they
   * count nowhere here (BRIEF.org, "Merges").
   */
  merging?: boolean;
  /**
   * The last model call, for the cache's rule: its `life` is the last life
   * that a call of the conversation named.
   */
  call?: Call;
  /**
   * A branch's first prompt came, and its first model call did not: that
   * call compares with the last call of the history that the fork copied.
   */
  branching?: boolean;
}

export const emptyFold = (): TurnFold => ({
  turns: [],
  last: null,
  named: null,
});

/**
 * Adds the items, in the transcript's order, to the fold. Items before the
 * first prompt count nowhere, unless `whole` says that the transcript is a
 * subagent's: then they make a turn without a prompt, since the agent that
 * started it gave it its task in another way.
 */
export function foldTurns(fold: TurnFold, items: Item[], whole = false): void {
  for (const item of items) {
    const time = item.time ? Date.parse(item.time) : Number.NaN;
    if (item.kind === "model") {
      fold.named = { model: item.model, effort: item.effort };
      continue;
    }
    // lessismore: a merge whose end never came, as when its runner died
    // during it, hides the turns after it. Revisit when one shows up.
    if (item.kind === "divider" && item.merge?.as === "history") {
      fold.merging = true;
      continue;
    }
    if (item.kind === "divider" && item.mergeEnd !== undefined) {
      fold.merging = false;
      continue;
    }
    if (fold.merging) continue;
    // Non-context spend (such as Pi's idle cache warming, compaction, or
    // nested tool usage) adds to the active turn without stretching `took`
    // (cache warming can arrive up to 30 minutes after a turn ended).
    if (item.kind === "spend") {
      const turn = fold.turns.at(-1);
      if (turn) spend(fold, turn, item.spent);
      continue;
    }
    // A merge as a prompt is a divider, and the target's turn on it.
    const prompt =
      item.kind === "prompt" || (item.kind === "divider" && item.merge)
        ? item.text
        : null;
    const starts = prompt !== null || (whole && fold.turns.length === 0);
    if (starts) {
      if (Number.isNaN(time)) continue;
      fold.turns.push({
        at: time,
        took: 0,
        first: null,
        chars: prompt?.length ?? 0,
        model: null,
        effort: null,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        cost: null,
        tools: {},
        failed: 0,
        errors: [],
        interrupted: false,
        misses: [],
      });
      if (item.kind === "prompt" && item.branchStart !== undefined)
        fold.branching = true;
      if (prompt !== null) continue;
    }
    const turn = fold.turns.at(-1);
    if (!turn) continue;
    const after = Number.isNaN(time) ? null : (time - turn.at) / 1000;
    if (after !== null && after > turn.took) turn.took = after;
    if (item.kind === "reply") {
      turn.first ??= after;
    } else if (item.kind === "call") {
      turn.tools[item.tool] = (turn.tools[item.tool] ?? 0) + 1;
    } else if (item.kind === "result") {
      if (item.error) turn.failed++;
    } else if (item.kind === "divider") {
      if (item.label === "Interrupted") turn.interrupted = true;
      // Claude's "API error", and Pi's "Error" of a model call that failed.
      if (item.label === "API error" || item.label === "Error") {
        turn.errors.push(Number(/\b[45]\d\d\b/.exec(item.text)?.[0] ?? 0));
      }
    } else if (item.kind === "usage" && item.spent) {
      if (item.spent.id === undefined || item.spent.id !== fold.last?.id)
        cache(fold, turn, item.spent, time);
      spend(fold, turn, item.spent);
    }
  }
}

/** Applies the cache's rule to a model call (cache.ts). */
function cache(fold: TurnFold, turn: Turn, spent: Spent, time: number): void {
  if (Number.isNaN(time)) return;
  const call: Call = {
    time,
    prompt: spent.input + spent.cacheRead + spent.cacheWrite,
    read: spent.cacheRead,
    life: spent.life ?? fold.call?.life ?? null,
  };
  const previous = fold.call;
  const missed = previous && miss(previous, call, fold.branching);
  if (missed) {
    const { cause, lost } = missed;
    const model = spent.model ?? fold.named?.model;
    turn.misses.push({
      cause,
      lost,
      wrote: spent.cacheWrite > 0,
      ...(model && { model }),
    });
  }
  fold.call = call;
  fold.branching = false;
}

/** Counts a model call. Lines that repeat a call's ID repeat its counts: the last one counts. */
function spend(fold: TurnFold, turn: Turn, spent: Spent): void {
  const again = spent.id !== undefined && spent.id === fold.last?.id;
  for (const key of ["input", "cacheRead", "cacheWrite", "output"] as const) {
    turn[key] += spent[key] - (again ? (fold.last?.[key] ?? 0) : 0);
  }
  if (spent.cost !== undefined && !again) {
    turn.cost = (turn.cost ?? 0) + spent.cost;
  }
  turn.model = spent.model ?? fold.named?.model ?? turn.model;
  turn.effort = spent.effort ?? fold.named?.effort ?? turn.effort;
  fold.last = spent.id === undefined ? null : spent;
}

/**
 * The lines of a Claude transcript that the turns need: the model's lines and
 * the prompts. A tool's result stays only when it failed. The records of API
 * requests and of the queue repeat the conversation, and fill most of a long
 * transcript.
 */
const CLAUDE_LINES = `LC_ALL=C grep -a -F -e ${shellQuote('"type":"assistant"')} -e ${shellQuote('"type":"user"')} \
| LC_ALL=C grep -a -v -e '^{"type":"api-request-' -e '^{"type":"queue-operation"' \
| LC_ALL=C sed -e '/"is_error":true/b' -e '/"type":"tool_result"/d'`;

/** A harness whose later lines parse without the earlier ones, so a read can go on where the last one ended. */
export const readsOn = (format: string) =>
  format === "claude" || format === "codex";

/**
 * The items of the agent's transcript from byte `from` on, a line start, the
 * offset that the read reached, and the transcript's end as the read
 * measured it. The read starts no earlier than the transcript's own part:
 * after what a harness switch imported, or after the history that a
 * subagent got as a copy. A last line that the agent still writes waits for
 * the next read, so `reached` stays before `end` then. Null without a
 * transcript.
 */
// lessismore: a line of more than 1 MB leaves the machine cut and counts
// nowhere, such as a prompt with large images. Revisit when the prompt
// counts of such agents matter.
export async function readTurnItems(
  agent: Agent,
  from: number,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<{ items: Item[]; reached: number; end: number } | null> {
  const file = await source(agent, ssh, signal);
  if (!file) return null;
  const lines = file.format === "claude" ? ` | ${CLAUDE_LINES}` : "";
  const text = await runScript(
    `${sourceScript(file)}
from=${from}
[ "$from" -ge "$base" ] || from=$base
[ "$from" -le "$size" ] || from=$size
end=$size
# The read stops after the last whole line.
[ "$size" -eq "$from" ] || [ $(( $(bytes $((size - 1)) 1 | wc -l) )) -eq 1 ] || size=$((size - $(bytes "$from" "$((size - from))" | tail -n 1 | wc -c)))
echo "$size $end"
bytes "$from" "$((size - from))"${lines} | LC_ALL=C cut -b 1-${LINE_BYTES}`,
    ssh,
    signal,
    "reading the stats",
  );
  if (text === null) return null;
  const header = text.indexOf("\n");
  const [reached = 0, end = 0] = text.slice(0, header).split(" ").map(Number);
  return {
    items: parseLines(text.slice(header + 1), file.format),
    reached,
    end,
  };
}
