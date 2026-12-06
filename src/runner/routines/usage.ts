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
import type { RoutineRun } from "../../view/routines.ts";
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
  writeRun,
} from "./store.ts";

export const USAGE = "usage.jsonl";

const WEEK = 7 * 24 * 60 * 60_000;

/** A model's tokens in one call, or in a run's calls. */
export interface ModelUse extends CallTokens {
  model: string;
}

/** A line of usage.jsonl: a triage call, or a run's calls of one model. */
export interface UsageLine extends ModelUse {
  at: number;
  /** The run, or null for a triage call. */
  run: number | null;
}

/** The share of a pool's week that the machine's routines took. */
export interface PoolShare {
  /** Such as "Claude, 7 days". */
  name: string;
  /** Of the pool's week, 0 to 1 and more. */
  share: number;
}

/**
 * The lines' dollars at the snapshot's prices. A model without a price
 * counts 0, as on the stats page.
 */
export function dollarsOf(
  lines: readonly UsageLine[],
  snapshot: QuotaSnapshot | null,
): number {
  let dollars = 0;
  for (const line of lines)
    dollars += costOf(line, snapshotPrice(line.model, snapshot)) ?? 0;
  return dollars;
}

/**
 * The share of each pool's 7-day window that the lines of the last 7 days
 * took: their tokens, weighed as the quota's seed weighs them, times the
 * window's rate (accounts per unit weight), over the pool's accounts. A
 * window without a rate has no share.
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
  if (fresh.quota.fetchedAt !== saved?.quota?.fetchedAt) {
    await mkdir(dir, { recursive: true });
    await writeWhole(copy, fresh);
  }
  return fresh;
}

/** The usage lines of the last 7 days of every routine of the machine's session. */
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
 * Counts a closed run once: its agent's and its workers' tokens per model
 * (F6) go into usage.jsonl, and their dollars into the run's file. The
 * run's dollars mark it as counted. A run whose agent never started used
 * nothing.
 */
export async function countRun(
  ctx: RoutineContext,
  run: RoutineRun,
  snapshot: QuotaSnapshot,
): Promise<void> {
  if (run.endedAt === null || run.dollars !== null) return;
  const lines: UsageLine[] = [];
  const paths = sessionPaths(ctx.session, ctx.env);
  if (await readRecord(agentDir(paths, run.agent))) {
    const spend = await readTaskSpend(run.agent, ctx.session, ctx.env, null);
    for (const { model, input, cacheRead, cacheWrite, output } of spend.byModel)
      if (model !== "unknown")
        lines.push({
          at: run.endedAt,
          run: run.n,
          model,
          input,
          cacheRead,
          cacheWrite,
          output,
        });
  }
  // The lines go first, once: after a crash before the run's file, the
  // next tick finds them.
  const all = await readLines<UsageLine>(ctx.state, USAGE);
  if (!all.some((line) => line.run === run.n))
    await addLines(ctx.state, USAGE, lines);
  await writeRun(ctx.state, { ...run, dollars: dollarsOf(lines, snapshot) });
}
