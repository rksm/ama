// The limits on a routine's runs (ROUTINES.org, "Cost"): the routine's own
// from ROUTINE.md (D27, P12), and the share of each pool's week that the
// machine's config gives all its routines together (D20, D35). The tick
// asks before the triage: while a limit holds a routine, it asks no model
// and starts no run (P28), and the routine shows as waiting, with the
// limit as its reason. Only the pools that a routine
// uses count for it (P29). An urgent event's message does not
// wait for the limits (D32): the tick sends it before.
//
// Robert switches a routine's limits between hard and soft (`ama routine
// limits`). A soft routine passes its three counted limits, the runs per
// day, the dollars per week, and the share, and each that it passed warns:
// the record's `over`, and one message per limit and period (tick.ts). What
// cannot be checked still holds it. So `limit` means "holds" for every
// reader, soft or not.
//
// The limits per run go to the run's start: run.max-minutes, which the tick
// counts (runs.ts), and budget.dollars-per-run, the Agent SDK's
// maxBudgetUsd (runStart of the sandbox).

import { type Config, readConfig } from "../../server/config.ts";
import { errorMessage } from "../../shared/errors.ts";
import { modelPool } from "../../view/quota.ts";
import {
  approverProgram,
  dayOf,
  missingLimits,
  type OverLimit,
  type RoutineRecord,
  type RoutineSettings,
  type RoutineUse,
  weekOf,
} from "../../view/routines.ts";
import { configFile, type Env } from "../paths.ts";
import { withRoutineProfile } from "../profiles.ts";
import type { Harness } from "../record.ts";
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

/** The machine's own holds of every routine, which a move to it checks too (machine-move.ts). */
export const NO_SNAPSHOT =
  "no quota snapshot yet: no dashboard sent this machine its prices and rates";
export const NO_SHARE = "the machine's share for routines is 0%";

/**
 * The limit that keeps a run from starting now, or null, and the counted
 * limits that a soft routine passed. `use` holds today's runs and this
 * week's dollars. `known` is null while the machine has no quota snapshot.
 * `share` is the machine's share in percent.
 *
 * What cannot be checked holds the routine, as a missing limit does, soft
 * or not: so those come first. The three counted limits, the runs per day,
 * the dollars per week, and each pool's share, hold a hard routine once it
 * reached one; a soft routine passes them, and each that it passed warns.
 */
export function runLimit(
  settings: RoutineSettings,
  use: RoutineUse,
  known: Known | null,
  share: number,
  soft = false,
): { limit: string | null; over: OverLimit[] } {
  const holds = (limit: string) => ({ limit, over: [] });
  const missing = missingLimits(settings);
  if (missing.length > 0)
    return holds(`ROUTINE.md names no ${missing.join(", ")}`);
  if (known === null) return holds(NO_SNAPSHOT);
  if (known.unpriced.length > 0)
    return holds(
      `no price for ${known.unpriced.join(", ")}, so the week's dollars are unknown`,
    );
  if (share <= 0) return holds(NO_SHARE);
  const { runsPerDay, dollarsPerWeek } = settings.budget;
  // A hard limit holds the run that would pass it; a soft one warns once a run passed it.
  const counted = (used: number, most: number) =>
    soft ? used > most : used >= most;
  const over: OverLimit[] = [];
  if (runsPerDay !== null && counted(use.runs, runsPerDay))
    over.push({
      key: `runs ${use.day}`,
      text: `${use.runs} of ${runsPerDay} runs today`,
    });
  if (dollarsPerWeek !== null && counted(use.dollars, dollarsPerWeek))
    over.push({
      key: `dollars ${use.week}`,
      text: `$${use.dollars.toFixed(2)} of $${dollarsPerWeek.toFixed(2)} this week`,
    });
  for (const pool of known.shares)
    if (counted(pool.share * 100, share))
      over.push({
        // A pool has more than one week, such as Claude's and its Opus's.
        key: `share ${pool.name} ${use.week}`,
        text: `the machine's routines took ${(pool.share * 100).toFixed(1)}% of ${pool.name}, their share is ${share}%`,
      });
  if (!soft) return { limit: over[0]?.text ?? null, over: [] };
  return { limit: null, over };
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
  let config: Config;
  try {
    config = readConfig(configFile(ctx.env));
  } catch (err) {
    // Not the default share, which may be more than Robert meant.
    return {
      ...record,
      use,
      limit: `config.yaml: ${errorMessage(err)}`,
      over: [],
    };
  }
  const harness =
    withRoutineProfile(config.profiles)[settings.run.profile]?.harness ?? null;
  const pools = routinePools(settings, harness, config.routines.triage.model);
  const known = snapshot && {
    unpriced,
    shares: poolShares(
      await machineUsage(ctx.session, ctx.env, now),
      snapshot,
      now,
    ).filter((pool) => pools.includes(pool.provider)),
  };
  const { share } = config.routines;
  return {
    ...record,
    use,
    ...runLimit(settings, use, known, share, record.soft === true),
  };
}

/**
 * Why a test session's tick must not start the routine's run, or null. A
 * test session (ama-test-*) starts runs only on the fake harness, unless
 * the check wants a real one with AMA_TEST_REAL_HARNESS=1, as
 * test/routines-live.ts. A unit test once started the lean profile's
 * installed claude, whose units sent real prompts and lived on.
 */
export function testHarnessRefusal(
  session: string,
  env: Env,
  settings: RoutineSettings,
): string | null {
  if (!session.startsWith("ama-test-") || env.AMA_TEST_REAL_HARNESS === "1")
    return null;
  let harness: Harness | null = null;
  try {
    const profiles = withRoutineProfile(readConfig(configFile(env)).profiles);
    harness = profiles[settings.run.profile]?.harness ?? null;
  } catch {
    // Unknown, and so refused.
  }
  if (harness === "fake") return null;
  return `the test session ${session} starts runs only on the fake harness, and the profile ${settings.run.profile} runs ${harness ?? "an unknown harness"}: set AMA_TEST_REAL_HARNESS=1 for a real one`;
}

/** The pool of each harness's own models. */
const HARNESS_POOLS: Partial<Record<Harness, string>> = {
  claude: "claude",
  codex: "codex",
  antigravity: "antigravity",
};

/**
 * The pools that a routine's calls draw on, whose share counts for it
 * (P29): its run's model's, and its triage's, `triageModel` of the
 * machine's config.yaml. A run's model decides its pool, as Claude Code
 * on a GPT model draws on Codex's; a name such as
 * "sonnet", or none, leaves it to the harness. Antigravity serves every
 * model from its own pool.
 */
export function routinePools(
  settings: RoutineSettings,
  harness: Harness | null,
  triageModel: string,
): string[] {
  const pools = new Set<string>();
  const model = settings.run.model ? modelPool(settings.run.model) : null;
  const run =
    harness === "antigravity"
      ? "antigravity"
      : (model?.provider ?? (harness && HARNESS_POOLS[harness]));
  if (run) pools.add(run);
  // The triage runs on claude or codex, whose pools have their names, also
  // for an alias such as haiku.
  const triage = settings.gate.triage && approverProgram(triageModel);
  if (triage) pools.add(triage);
  return [...pools];
}
