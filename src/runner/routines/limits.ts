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

/**
 * The limit that keeps a run from starting now, or null. `use` holds
 * today's runs and this week's dollars. `shares` is null while the machine
 * has no quota snapshot: then neither the dollars nor the shares are
 * known, and no run starts. `share` is the machine's share in percent.
 */
export function runLimit(
  settings: RoutineSettings,
  use: RoutineUse,
  shares: PoolShare[] | null,
  share: number,
): string | null {
  const missing = missingLimits(settings);
  if (missing.length > 0) return `ROUTINE.md names no ${missing.join(", ")}`;
  const { runsPerDay, dollarsPerWeek } = settings.budget;
  if (runsPerDay !== null && use.runs >= runsPerDay)
    return `${use.runs} of ${runsPerDay} runs today`;
  if (shares === null)
    return "no quota snapshot yet: no dashboard sent this machine its prices and rates";
  if (dollarsPerWeek !== null && use.dollars >= dollarsPerWeek)
    return `$${use.dollars.toFixed(2)} of $${dollarsPerWeek.toFixed(2)} this week`;
  for (const pool of shares)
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
  const newest = record.runs > 0 ? await readRun(ctx.state, record.runs) : null;
  if (snapshot && newest) await countRun(ctx, newest, snapshot);
  const week = weekOf(now);
  const lines = await readLines<UsageLine>(ctx.state, USAGE);
  const use: RoutineUse = {
    day: dayOf(now),
    runs: record.use.day === dayOf(now) ? record.use.runs : 0,
    week,
    dollars: dollarsOf(
      lines.filter((line) => weekOf(line.at) === week),
      snapshot,
    ),
  };
  const shares =
    snapshot &&
    poolShares(await machineUsage(ctx.session, ctx.env, now), snapshot, now);
  const { share } = readConfig(configFile(ctx.env)).routines;
  return { ...record, use, limit: runLimit(settings, use, shares, share) };
}
