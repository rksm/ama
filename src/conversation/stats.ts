// The turns of a conversation, for the stats page (BRIEF.org, "Stats"). A
// turn runs from a prompt to the last line before the next prompt. The fold
// reads the items that the conversation page's parsers make, so what counts
// as a prompt, a reply, or a tool call has one home per harness.

import { errorMessage } from "../shared/errors.ts";
import type { Cause } from "./cache.ts";
import { readChain } from "./chain.ts";
import { extractCallCommands } from "./commands.ts";
import type { Item, Spent } from "./entries.ts";
import { type Calls, missDividers, noCalls } from "./misses.ts";
import {
  type Agent,
  branchReader,
  type ConversationRef,
  LINE_BYTES,
  runScript,
  type Ssh,
  source,
  sourceScript,
} from "./read.ts";
import { listSubagents } from "./subagents.ts";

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
  /** Shell commands called via bash/shell/run_command/etc., by command. */
  commands: Record<string, number>;
  /** The tool calls that failed. */
  failed: number;
  /** The HTTP status of each API error, or 0 when the transcript names none. */
  errors: number[];
  /** Robert stopped the turn. */
  interrupted: boolean;
  /**
   * Its model calls that missed the prompt cache (misses.ts): the cause, the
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
  /** The last model call and what it carries, for the cache's misses (misses.ts). */
  calls?: Calls;
}

/** A transcript line's items, with the line's byte offset. */
export type TurnLine = { at: number; items: Item[] };

/**
 * The version of the turns' data. Bumped when the turns gain new data, so
 * the server reads every transcript again once: v2 adds Pi's non-assistant
 * spend and abandoned branches, v3 the cache misses, v4 shell commands, and
 * v5 inner commands of `rtk` and `direnv exec`. For Codex, v6 reads
 * `token_usage_record`, subtracts cache writes from fresh input and uses
 * empirical cache lifetimes.
 */
export const STATS_VERSION = 6;

/**
 * The tail of a TurnFold needed to continue folding from byte `from`: only
 * the unfinished last turn (if any) and the fold's running state, never the
 * earlier completed turns.
 */
export interface FoldSeed {
  lastTurn: Turn | null;
  last: Spent | null;
  named: { model: string; effort: string | null } | null;
  merging?: boolean;
  calls?: Calls;
}

/**
 * The answer of scanning one transcript from `from` on its machine: the
 * replaced unfinished last turn (when `replacesLast`) plus any newly started
 * turns, the new running fold state, the byte positions reached, and the
 * `STATS_VERSION` that produced it.
 */
export interface FoldDelta {
  version: number;
  /** True when the machine ignored `seed` (e.g. version mismatch) and rescanned from the start. */
  fresh: boolean;
  /** True when `turns[0]` replaces the previous unfinished last turn. */
  replacesLast: boolean;
  turns: Turn[];
  last: Spent | null;
  named: { model: string; effort: string | null } | null;
  merging?: boolean;
  calls?: Calls;
  reached: number;
  end: number;
}

export const emptyFold = (): TurnFold => ({
  turns: [],
  last: null,
  named: null,
});

/** Extracts the minimal tail state of `fold` needed to continue folding. */
export function foldSeed(fold: TurnFold): FoldSeed {
  return {
    lastTurn: fold.turns.at(-1) ?? null,
    last: fold.last,
    named: fold.named,
    ...(fold.merging !== undefined && { merging: fold.merging }),
    ...(fold.calls !== undefined && { calls: fold.calls }),
  };
}

/** Folds a `readTurnItems` result against `seed` into a compact `FoldDelta`. */
export function deltaFromRead(
  read: { lines: TurnLine[]; reached: number; end: number },
  seed: FoldSeed | null,
  whole = false,
  fresh = false,
): FoldDelta {
  const work: TurnFold = seed
    ? {
        turns: seed.lastTurn ? [structuredClone(seed.lastTurn)] : [],
        last: seed.last ? structuredClone(seed.last) : null,
        named: seed.named ? { ...seed.named } : null,
        ...(seed.merging !== undefined && { merging: seed.merging }),
        ...(seed.calls !== undefined && { calls: structuredClone(seed.calls) }),
      }
    : emptyFold();
  foldTurns(work, read.lines, whole);
  return {
    version: STATS_VERSION,
    fresh,
    replacesLast: Boolean(seed?.lastTurn),
    turns: work.turns,
    last: work.last,
    named: work.named,
    ...(work.merging !== undefined && { merging: work.merging }),
    ...(work.calls !== undefined && { calls: work.calls }),
    reached: read.reached,
    end: read.end,
  };
}

/** Applies a `FoldDelta` from the machine onto the dashboard's saved `TurnFold`. */
export function applyFoldDelta(fold: TurnFold, delta: FoldDelta): void {
  if (delta.fresh) fold.turns = [];
  else if (delta.replacesLast && fold.turns.length > 0) fold.turns.pop();
  fold.turns.push(...delta.turns);
  fold.last = delta.last;
  fold.named = delta.named;
  if (delta.merging !== undefined) fold.merging = delta.merging;
  else delete fold.merging;
  if (delta.calls !== undefined) fold.calls = delta.calls;
  else delete fold.calls;
}

/**
 * Scans a transcript on its machine from `from` using `seed`, falling back to
 * a fresh scan from the start when `version` does not match `STATS_VERSION`.
 */
export async function scanTurns(
  agent: Agent,
  from: number,
  version: number | null,
  seed: FoldSeed | null,
  whole = false,
  ssh: Ssh = null,
  signal?: AbortSignal,
): Promise<FoldDelta | null> {
  const fresh = seed !== null && version !== STATS_VERSION;
  const start = fresh ? (agent.own?.start ?? 0) : from;
  const read = await readTurnItems(agent, start, ssh, signal);
  if (!read) return null;
  return deltaFromRead(read, fresh ? null : seed, whole, fresh);
}

/** Saved current-version scan position and tail state sent to the machine. */
export interface StatsSavedScan {
  reached: number;
  version: number;
  seed: FoldSeed;
}

/** Saved current-version subagent scan state sent to the machine. */
export interface StatsSavedSubagent extends StatsSavedScan {
  written?: number | null;
  bytes?: number;
}

/** One agent's job in a per-machine `stats` query batch. */
export interface StatsJobInput {
  conversation: ConversationRef;
  /** Saved current-version scans per stint, keyed by `${agent}|${value}`. */
  stints: Record<
    string,
    {
      scan?: StatsSavedScan;
      subagents?: Record<string, StatsSavedSubagent>;
    }
  >;
}

/** Incremental scan answer for one subagent transcript. */
export interface StatsSubagentDelta {
  id: string;
  delta: FoldDelta;
  written: number | null;
  bytes: number;
  done: boolean;
}

/** Incremental scan answer for one stint and its subagents. */
export interface StatsStintResult {
  stintId: string;
  agent: string;
  from: number;
  readAttempted: boolean;
  delta: FoldDelta | null;
  /** Subagent IDs discovered on the machine, or null when subagents were not listed. */
  subIds: string[] | null;
  subDeltas: StatsSubagentDelta[];
}

/** Per-job result of a batched `stats` query. */
export type StatsJobResult =
  | { ok: true; complete: boolean; stints: StatsStintResult[] }
  | { ok: false; error: string };

/**
 * Scans a machine's pending stats jobs sequentially in one process: for each
 * job, measures the chain, incrementally scans changed stints, lists each
 * stint's subagents, and incrementally scans changed subagents. Errors are
 * caught per job so one broken transcript does not fail the batch.
 */
export async function scanStatsBatch(
  jobs: readonly StatsJobInput[],
): Promise<StatsJobResult[]> {
  const results: StatsJobResult[] = [];
  for (const job of jobs) {
    try {
      const parts = await readChain(job.conversation, null);
      let complete = true;
      const stints: StatsStintResult[] = [];
      for (const part of parts) {
        const stintId = `${part.conversation.agent}|${part.conversation.value}`;
        const saved = job.stints[stintId];
        const had = readsOn(part.conversation.agent) ? saved?.scan : undefined;
        const from = Math.max(had?.reached ?? 0, part.start);
        let readAttempted = false;
        let delta: FoldDelta | null = null;
        if (!had || had.version !== STATS_VERSION || from < part.end) {
          readAttempted = true;
          delta = await scanTurns(
            { conversation: part.conversation, own: part },
            from,
            had?.version ?? null,
            had?.seed ?? null,
            false,
            null,
          );
          if (!delta || delta.reached < delta.end) complete = false;
        }
        let subIds: string[] | null = null;
        const subDeltas: StatsSubagentDelta[] = [];
        if (had || delta) {
          const found = await listSubagents(
            { conversation: part.conversation },
            null,
          );
          subIds = found.map((s) => s.id);
          for (const { id, lastWrite, bytes } of found) {
            const hadSub = saved?.subagents?.[id];
            if (
              hadSub &&
              hadSub.version === STATS_VERSION &&
              hadSub.written === lastWrite &&
              hadSub.bytes === bytes
            )
              continue;
            const onSub = readsOn(part.conversation.agent) ? hadSub : undefined;
            const subDelta = await scanTurns(
              { conversation: part.conversation, subagent: id },
              onSub?.reached ?? 0,
              onSub?.version ?? null,
              onSub?.seed ?? null,
              true,
              null,
            );
            const done = subDelta !== null && subDelta.reached >= subDelta.end;
            if (!done) complete = false;
            if (subDelta) {
              subDeltas.push({
                id,
                delta: subDelta,
                written: lastWrite,
                bytes,
                done,
              });
            }
          }
        } else {
          complete = false;
        }
        stints.push({
          stintId,
          agent: part.conversation.agent,
          from,
          readAttempted,
          delta,
          subIds,
          subDeltas,
        });
      }
      results.push({ ok: true, complete, stints });
    } catch (err) {
      results.push({ ok: false, error: errorMessage(err) });
    }
  }
  return results;
}

/**
 * Adds the lines' items, in the transcript's order, to the fold. Items
 * before the first prompt count nowhere, unless `whole` says that the
 * transcript is a subagent's: then they make a turn without a prompt, since
 * the agent that started it gave it its task in another way.
 */
export function foldTurns(
  fold: TurnFold,
  lines: TurnLine[],
  whole = false,
): void {
  fold.calls ??= noCalls();
  const { calls } = fold;
  for (const { at, items } of lines)
    for (const item of items) {
      const time = item.time ? Date.parse(item.time) : Number.NaN;
      // The calls of a merge's history are the source's.
      const missed = fold.merging ? [] : missDividers(calls, at, [item]);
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
          commands: {},
          failed: 0,
          errors: [],
          interrupted: false,
          misses: [],
        });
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
        for (const cmd of extractCallCommands(item)) {
          turn.commands[cmd] = (turn.commands[cmd] ?? 0) + 1;
        }
      } else if (item.kind === "result") {
        if (item.error) turn.failed++;
      } else if (item.kind === "divider") {
        if (item.label === "Interrupted") turn.interrupted = true;
        // Claude's "API error", and Pi's "Error" of a model call that failed.
        if (item.label === "API error" || item.label === "Error") {
          turn.errors.push(Number(/\b[45]\d\d\b/.exec(item.text)?.[0] ?? 0));
        }
      } else if (item.kind === "usage" && item.spent) {
        for (const divider of missed)
          if (divider.kind === "divider" && divider.miss) {
            const { cause, lost, wrote, model } = divider.miss;
            turn.misses.push({ cause, lost, wrote, ...(model && { model }) });
          }
        spend(fold, turn, item.spent);
      }
    }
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
  turn.model =
    spent.model ?? (again ? turn.model : (fold.named?.model ?? turn.model));
  turn.effort =
    spent.effort ?? (again ? turn.effort : (fold.named?.effort ?? turn.effort));
  fold.last = spent.id === undefined ? null : spent;
}

/**
 * The lines of a transcript from $from to $size that the turns need, each
 * after its byte offset (`grep -b`). For Claude, the model's lines and the
 * prompts: a tool's result stays only when it failed, and the records of API
 * requests and of the queue, which repeat the conversation and fill most of
 * a long transcript, go. After a line "-", a second `grep` gives each line's
 * parent ID, whether it holds a tool's result, and the first "uuid" key
 * after it, the line's own, so that the branch reader knows the
 * conversation's other lines too, which it needs to find a rewind (read.ts). A regex over the lines to cut them down to their
 * IDs was five times slower than both `grep`s.
 */
const STATS_LINES: Record<string, string> = {
  claude: `bytes "$from" "$((size - from))" \
| LC_ALL=C grep -a -b -F -e '"type":"assistant"' -e '"type":"user"' \
| LC_ALL=C grep -a -v -e '^[0-9]*:{"type":"api-request-' -e '^[0-9]*:{"type":"queue-operation"' \
| LC_ALL=C sed -e '/"is_error":true/b' -e '/"type":"tool_result"/d' \
| LC_ALL=C cut -b 1-${LINE_BYTES + 32}
echo -
bytes "$from" "$((size - from))" \
| LC_ALL=C grep -a -b -o -e '^{"parentUuid":[^,]*' -e '"type":"tool_result"' -e ',"uuid":"[^"]*"' || true`,
};

/** A harness whose later lines parse without the earlier ones, so a read can go on where the last one ended. */
export const readsOn = (format: string) =>
  format === "claude" || format === "codex";

/**
 * The lines of the agent's transcript from byte `from` on, a line start,
 * with their items as the conversation page reads them (rewinds included),
 * the offset that the read reached, and the transcript's end as the read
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
): Promise<{ lines: TurnLine[]; reached: number; end: number } | null> {
  const file = await source(agent, ssh, signal);
  if (!file) return null;
  const text = await runScript(
    `${sourceScript(file)}
from=${from}
[ "$from" -ge "$base" ] || from=$base
[ "$from" -le "$size" ] || from=$size
end=$size
# The read stops after the last whole line.
[ "$size" -eq "$from" ] || [ $(( $(bytes $((size - 1)) 1 | wc -l) )) -eq 1 ] || size=$((size - $(bytes "$from" "$((size - from))" | tail -n 1 | wc -c)))
echo "$size $end $from"
${
  STATS_LINES[file.format] ??
  `bytes "$from" "$((size - from))" | LC_ALL=C grep -a -b '' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`
}`,
    ssh,
    signal,
    "reading the stats",
  );
  if (text === null) return null;
  const [head = "", ...rows] = text.split("\n");
  const [reached = 0, end = 0, start = 0] = head.split(" ").map(Number);
  const split = rows.indexOf("-");
  const texts = new Map<number, string>();
  let parent: { at: number; text: string; result: boolean } | undefined;
  for (const [i, row] of rows.entries()) {
    const colon = row.indexOf(":");
    if (colon < 0) continue;
    const at = start + Number(row.slice(0, colon));
    const text = row.slice(colon + 1);
    if (split < 0 || i < split) texts.set(at, text);
    // A Claude line's parent ID, then its own: a line that the first part
    // left out becomes the two. A tool's result stays a result, which the
    // branch reader counts as an entry of the conversation.
    else if (text.startsWith('{"parentUuid":'))
      parent = { at, text, result: false };
    else if (parent && text === '"type":"tool_result"') parent.result = true;
    else if (parent) {
      const result = parent.result
        ? ',"type":"user","message":{"content":[{"type":"tool_result"}]}'
        : "";
      if (!texts.has(parent.at))
        texts.set(parent.at, `${parent.text}${text}${result}}`);
      parent = undefined;
    }
  }
  const reader = await branchReader(file, start, ssh, signal);
  const lines: TurnLine[] = [];
  for (const [at, text] of [...texts].sort(([a], [b]) => a - b)) {
    const { items } = await reader(at, text, Buffer.byteLength(text));
    lines.push({ at, items });
  }
  return { lines, reached, end };
}
