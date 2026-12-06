// The limits on a routine's runs (ROUTINES.org, "Cost"): the routine's own
// from ROUTINE.md (D27, P12), and the share of each pool's week that the
// machine's config gives all its routines together (D20, D35). The tick
// asks before it starts a run; a routine that a limit stops shows as
// waiting, with the limit as its reason. An urgent event's message does not
// wait for the limits (D32): the tick sends it before.
//
// The limits per run go to the run's start: run.max-minutes, which the tick
// counts (runs.ts), and budget.dollars-per-run, the Agent SDK's
// maxBudgetUsd (runStart of the sandbox).

import { readConfig } from "../../server/config.ts";
import { errorMessage } from "../../shared/errors.ts";
import {
  dayOf,
  missingLimits,
  type RoutineRecord,
  type RoutineSettings,
  type RoutineUse,
  weekOf,
} from "../../view/routines.ts";
import { configFile } from "../paths.ts";
import type { RoutineContext } from "./seams.ts";
import { readLines, readRun } from "./store.ts";
import {
  countRun,
  dollarsOf,
  machineSnapshot,
  machineUsage,
  type PoolShare,
  poolShares,
  USAGE,
  type UsageLine,
} from "./usage.ts";

/** What the machine's quota snapshot tells of the routines' use. */
export interface Known {
  /** The week's models without a price, whose dollars are unknown. */
  unpriced: string[];
  /** The share of each pool's week that the machine's routines took. */
  shares: PoolShare[];
}

/**
 * The limit that keeps a run from starting now, or null. `use` holds
 * today's runs and this week's dollars. `known` is null while the machine
 * has no quota snapshot. A limit that cannot be checked stops the run, as
 * a missing one does. `share` is the machine's share in percent.
 */
export function runLimit(
  settings: RoutineSettings,
  use: RoutineUse,
  known: Known | null,
  share: number,
): string | null {
  const missing = missingLimits(settings);
  if (missing.length > 0) return `ROUTINE.md names no ${missing.join(", ")}`;
  const { runsPerDay, dollarsPerWeek } = settings.budget;
  if (runsPerDay !== null && use.runs >= runsPerDay)
    return `${use.runs} of ${runsPerDay} runs today`;
  if (known === null)
    return "no quota snapshot yet: no dashboard sent this machine its prices and rates";
  if (known.unpriced.length > 0)
    return `no price for ${known.unpriced.join(", ")}, so the week's dollars are unknown`;
  if (dollarsPerWeek !== null && use.dollars >= dollarsPerWeek)
    return `$${use.dollars.toFixed(2)} of $${dollarsPerWeek.toFixed(2)} this week`;
  if (share <= 0) return "the machine's share for routines is 0%";
  for (const pool of known.shares)
    if (pool.share * 100 >= share)
      return `the machine's routines took ${(pool.share * 100).toFixed(1)}% of ${pool.name}, their share is ${share}%`;
  return null;
}

/**
 * Counts the routine's newest run once it closed, brings its use up to
 * today and this week, and sets the limit that keeps a run from starting
 * now. The caller holds the routine's lock.
 */
export async function checkLimits(
  ctx: RoutineContext,
  record: RoutineRecord,
  settings: RoutineSettings,
  now: number,
): Promise<RoutineRecord> {
  const snapshot = await machineSnapshot(ctx.session, ctx.env);
  // The open run's agent may still work after its verdict, until its turn ends.
  const newest = record.runs > 0 ? await readRun(ctx.state, record.runs) : null;
  if (newest && newest.n !== record.openRun)
    await countRun(ctx, newest, snapshot);
  const week = weekOf(now);
  const lines = await readLines<UsageLine>(ctx.state, USAGE);
  const { dollars, unpriced } = dollarsOf(
    lines.filter((line) => weekOf(line.at) === week),
    snapshot,
  );
  const use: RoutineUse = {
    day: dayOf(now),
    runs: record.use.day === dayOf(now) ? record.use.runs : 0,
    week,
    dollars,
  };
  const known = snapshot && {
    unpriced,
    shares: poolShares(
      await machineUsage(ctx.session, ctx.env, now),
      snapshot,
      now,
    ),
  };
  let share: number;
  try {
    share = readConfig(configFile(ctx.env)).routines.share;
  } catch (err) {
    // Not the default share, which may be more than Robert meant.
    return { ...record, use, limit: `config.yaml: ${errorMessage(err)}` };
  }
  return { ...record, use, limit: runLimit(settings, use, known, share) };
}
