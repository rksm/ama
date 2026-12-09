// What a routine's model calls used (ROUTINES.org, "Cost"). Each triage
// call, and each run once it closed, leaves lines in usage.jsonl in the
// routine's state folder: the tokens of one model. The dollars of a run and
// of a week, and the share of each pool's week that the machine's routines
// took (D20, D35), are sums over these lines, at the prices and rates of
// the newest quota snapshot that a dashboard sent to the machine.

import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CallTokens } from "../../ai/summary.ts";
import { costOf } from "../../server/stats.ts";
import {
  modelPool,
  poolName,
  type QuotaSnapshot,
  snapshotPrice,
  weightOf,
  windowBinds,
  windowLabel,
  windowSpan,
} from "../../view/quota.ts";
import type { CallKind, RoutineCost, RoutineRun } from "../../view/routines.ts";
import { agentDir, type Env, sessionPaths } from "../paths.ts";
import { readQuotaSnapshot } from "../quota.ts";
import { readRecord, writeWhole } from "../record.ts";
import { readTaskSpend } from "../spend.ts";
import type { RoutineContext } from "./seams.ts";
import {
  addLines,
  listRecords,
  readLines,
  routineStateDir,
  routinesStateDir,
  USAGE,
  writeRun,
} from "./store.ts";

export { USAGE };

const WEEK = 7 * 24 * 60 * 60_000;

/** A model's tokens in one call, or in a run's calls. */
export interface ModelUse extends CallTokens {
  model: string;
}

/** A line of usage.jsonl: a triage, approver, or tidy call, or a run's calls of one model. */
export interface UsageLine extends ModelUse {
  at: number;
  /** The run, or null for a triage, approver, or tidy call. */
  run: number | null;
  /**
   * True for the approver's call (change.ts). Lines from before this field
   * count as triage calls.
   */
  approver?: boolean;
  /** True for the call of a tidy of memory.md (tidy.ts). */
  tidy?: boolean;
}

/** The kind of call of a usage line. */
export const callOf = (line: UsageLine): CallKind =>
  line.run !== null
    ? "run"
    : line.approver
      ? "approver"
      : line.tidy
        ? "tidy"
        : "triage";

/** The share of a pool's week that the machine's routines took. */
export interface PoolShare {
  /** The pool, such as "claude". */
  provider: string;
  /** Such as "Claude, 7 days". */
  name: string;
  /** Of the pool's week, 0 to 1 and more. */
  share: number;
}

/**
 * The lines' dollars at the snapshot's prices, and the models that have no
 * price there, whose dollars are unknown.
 */
export function dollarsOf(
  lines: readonly ModelUse[],
  snapshot: QuotaSnapshot | null,
): { dollars: number; unpriced: string[] } {
  let dollars = 0;
  const unpriced = new Set<string>();
  for (const line of lines) {
    const price = snapshotPrice(line.model, snapshot);
    if (price) dollars += costOf(line, price) ?? 0;
    else unpriced.add(line.model);
  }
  return { dollars, unpriced: [...unpriced] };
}

/**
 * A routine's cost since its first call and in the last 7 days, from all
 * its usage lines. Nothing trims usage.jsonl (the routine's keep forgets
 * only a run's agent), so a sum over the lines is the total since the start.
 */
export function routineCost(
  lines: readonly UsageLine[],
  snapshot: QuotaSnapshot | null,
  now: number,
): RoutineCost {
  const dollars: Record<CallKind, number> = {
    run: 0,
    triage: 0,
    approver: 0,
    tidy: 0,
  };
  for (const line of lines)
    dollars[callOf(line)] += dollarsOf([line], snapshot).dollars;
  const week = dollarsOf(
    lines.filter((line) => line.at > now - WEEK),
    snapshot,
  );
  return {
    since: lines.reduce<number | null>(
      (first, line) => (first === null || line.at < first ? line.at : first),
      null,
    ),
    dollars,
    triageCalls: lines.filter((line) => callOf(line) === "triage").length,
    unpriced: dollarsOf(lines, snapshot).unpriced,
    week: week.dollars,
    weekUnpriced: week.unpriced,
  };
}

/**
 * The share of each pool's 7-day window that the lines of the last 7 days
 * took: their tokens, weighed as the quota's seed weighs them, times the
 * window's rate (accounts per unit weight), over the pool's accounts. A
 * window without a rate has no share. The last 7 days, and not the
 * accounts' own weeks as in spend.ts, since an old snapshot's resets have
 * passed.
 *
 * lessismore: a line knows its model and not its harness, so Antigravity's
 * Claude and GPT models count in Claude's and Codex's pools. Revisit when a
 * routine runs on Antigravity.
 */
export function poolShares(
  lines: readonly UsageLine[],
  snapshot: QuotaSnapshot,
  now: number,
): PoolShare[] {
  const shares: PoolShare[] = [];
  for (const pool of snapshot.quota?.pools ?? []) {
    for (const window of pool.windows) {
      const rate = snapshot.rates?.[`${pool.provider} ${window.name}`];
      if (windowSpan(window.name) !== WEEK || !rate || pool.accounts === 0)
        continue;
      let weight = 0;
      for (const line of lines) {
        const which = modelPool(line.model);
        if (
          line.at > now - WEEK &&
          which?.provider === pool.provider &&
          windowBinds(window.name, line.model, which.group)
        )
          weight += weightOf(line);
      }
      shares.push({
        provider: pool.provider,
        name: `${poolName(pool.provider)}, ${windowLabel(window.name)}`,
        share: (weight * rate) / pool.accounts,
      });
    }
  }
  return shares;
}

/**
 * The machine's newest quota snapshot. quota.json in the runtime folder
 * is gone after a reboot until a dashboard sends it again, so the routines
 * keep a copy of it in the state folder. Null before a dashboard ever sent one.
 */
export async function machineSnapshot(
  session: string,
  env: Env,
): Promise<QuotaSnapshot | null> {
  const dir = routinesStateDir(session, env);
  const copy = join(dir, "quota.json");
  let saved: QuotaSnapshot | null = null;
  try {
    saved = JSON.parse(await readFile(copy, "utf8"));
  } catch {
    // None yet, or a write that a crash cut: the fresh one replaces it.
  }
  const fresh = await readQuotaSnapshot(env).catch(() => null);
  if (!fresh?.quota) return saved;
  // A snapshot leaves out empty prices and rates: the saved ones stay.
  const newest = { ...saved, ...fresh };
  // The server may send the rates later with the same fetchedAt.
  if (JSON.stringify(newest) !== JSON.stringify(saved)) {
    await mkdir(dir, { recursive: true });
    await writeWhole(copy, newest);
  }
  return newest;
}

/**
 * The usage lines of the last 7 days of every routine of the session,
 * which on Robert's machines is the machine's one session.
 *
 * lessismore: reads each routine's usage.jsonl whole at each tick, and no
 * line ever goes. Revisit when a file holds more than some 10,000 lines.
 */
export async function machineUsage(
  session: string,
  env: Env,
  now: number,
): Promise<UsageLine[]> {
  const lines: UsageLine[] = [];
  for (const name of await listRecords(session, env)) {
    const own = await readLines<UsageLine>(
      routineStateDir(session, name, env),
      USAGE,
    );
    lines.push(...own.filter((line) => line.at > now - WEEK));
  }
  return lines;
}

/**
 * A run's agent's and its workers' tokens per model (F6), or none for an
 * agent that never started.
 */
export async function readRunUse(
  ctx: RoutineContext,
  agent: string,
): Promise<ModelUse[]> {
  const paths = sessionPaths(ctx.session, ctx.env);
  if (!(await readRecord(agentDir(paths, agent)))) return [];
  const spend = await readTaskSpend(agent, ctx.session, ctx.env, null);
  return spend.byModel
    .filter((m) => m.model !== "unknown")
    .map(({ model, input, cacheRead, cacheWrite, output }) => ({
      model,
      input,
      cacheRead,
      cacheWrite,
      output,
    }));
}

/** The token counts of a usage line. */
const TOKENS = ["input", "cacheRead", "cacheWrite", "output"] as const;

/**
 * Counts a run once it closed: each model's tokens go into usage.jsonl
 * once, and their dollars into the run's file as soon as the snapshot
 * prices every model. Until then the run's dollars stay null, and each
 * tick looks again: a crash between the two writes, or a model whose
 * line a crash cut, gets its line then. A correction opens the run again
 * and clears its dollars (corrections.ts): at its next close, each model
 * gets a line with only the tokens that its stored lines lack.
 */
export async function countRun(
  ctx: RoutineContext,
  run: RoutineRun,
  snapshot: QuotaSnapshot | null,
  read = readRunUse,
): Promise<void> {
  const { endedAt } = run;
  if (endedAt === null || run.dollars !== null) return;
  const lines = (await read(ctx, run.agent)).map(
    (use): UsageLine => ({ ...use, at: endedAt, run: run.n }),
  );
  const stored = (await readLines<UsageLine>(ctx.state, USAGE)).filter(
    (line) => line.run === run.n,
  );
  const added = lines.flatMap((line) => {
    const before = stored.filter((s) => s.model === line.model);
    const more = { ...line };
    for (const key of TOKENS)
      more[key] = Math.max(
        0,
        line[key] - before.reduce((sum, s) => sum + s[key], 0),
      );
    return TOKENS.some((key) => more[key] > 0) ? [more] : [];
  });
  await addLines(ctx.state, USAGE, added);
  // The stored lines price the run: a forgotten agent's transcripts are gone.
  const { dollars, unpriced } = dollarsOf([...stored, ...added], snapshot);
  if (snapshot && unpriced.length === 0)
    await writeRun(ctx.state, { ...run, dollars });
}
