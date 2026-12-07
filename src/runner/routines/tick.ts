// The tick (ROUTINES.org, "The tick"): the short process that a timer starts
// each minute. For each routine that Robert turned on, it takes the
// routine's lock and, in this order:
//
// 1. looks at the open run and its agent (runs.ts)
// 2. starts the routine's listener when it has one (seams.ts)
// 3. runs the watch script when a check is due: one check after a missed
//    time, not one per missed time
// 4. takes the events of the check and of the inbox, drops each whose ID the
//    seen-list has and each that the script dropped, and tells Robert the
//    title of each urgent one that is left
// 5. checks the limits, and while none holds the routine, asks the triage
//    about up to 20 of the events, one at a time
// 6. holds the passed events until the batch's time is over
// 7. starts a run with them, when no run is open and the limits allow one
// 8. writes one line about the check
//
// The tick sees a routine only as of the repo's last commit (P27): it reads
// ROUTINE.md and SANDBOX.yaml from there, and runs watch and listen from a
// copy of that commit's scripts (scriptCopy), so a file that a run planted
// in the working folder runs nowhere.
//
// The gate's results go into the files before the run starts, so a crash
// at any point leaves the seen-list to make a second look harmless, and the
// run's fixed ID to keep its start from running twice.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "../../shared/errors.ts";
import {
  type CheckLine,
  type EventLine,
  failureWait,
  type LogEntry,
  type RoutineEvent,
  type RoutineRecord,
  routineNameError,
} from "../../view/routines.ts";
import type { Env } from "../paths.ts";
import { writeWhole } from "../record.ts";
import { runCheck } from "./check.ts";
import {
  dropOldCopies,
  LISTEN,
  listRoutines,
  readRoutineAtHead,
  readSandbox,
  routineDir,
  scriptCopy,
  WATCH,
} from "./files.ts";
import {
  addNew,
  afterCheck,
  batchOver,
  type GateItem,
  missedChecks,
  scheduleEvent,
  sortEvents,
  type Tell,
} from "./gate.ts";
import { keeperHolds } from "./keeper.ts";
import { checkLimits, testHarnessRefusal } from "./limits.ts";
import { forgetOldRuns, lookAtRun, startRun } from "./runs.ts";
import { type RoutineContext, SEAMS, type Seams } from "./seams.ts";
import {
  addCheck,
  addEvents,
  addLog,
  addSeen,
  crashPoint,
  dropTaken,
  listRecords,
  readRoutineRecord,
  readRuns,
  readSeen,
  routineStateDir,
  takeInbox,
  withLock,
  writeRoutineRecord,
} from "./store.ts";

/** The most events that the triage gets per routine and tick (P24). */
export const TRIAGE_PER_TICK = 20;

/** A machine's session and its repo of routines. */
export interface Machine {
  session: string;
  repo: string;
  env: Env;
}

export function routineContext(m: Machine, name: string): RoutineContext {
  return {
    name,
    session: m.session,
    folder: routineDir(m.repo, name),
    state: routineStateDir(m.session, name, m.env),
    env: m.env,
    problems: [],
  };
}

/**
 * The machine's routines: those of the repo's last commit, and those with
 * a record, such as one that Robert removed or renamed, whose record stays.
 * A folder whose name is no routine's name is left out, with the reason
 * in `refused`.
 */
export async function routineNames(
  m: Machine,
): Promise<{ names: string[]; refused: string[] }> {
  const all = new Set([
    ...(await listRoutines(m.repo, m.env)),
    ...(await listRecords(m.session, m.env)),
  ]);
  const names: string[] = [];
  const refused: string[] = [];
  for (const name of [...all].sort()) {
    const error = routineNameError(name);
    if (error) refused.push(error);
    else names.push(name);
  }
  return { names, refused };
}

/**
 * Ticks every routine of the repo that is on. Returns the problems that
 * started at this tick, which it printed, one line each.
 */
export async function tick(
  m: Machine,
  seams: Seams = SEAMS,
): Promise<string[]> {
  const started: string[] = [];
  // lessismore: the tick says nothing of a folder with a bad name, which
  // ama routine list names. Revisit when Robert misses one.
  for (const name of (await routineNames(m)).names) {
    try {
      started.push(...(await tickRoutine(m, name, seams)));
    } catch (err) {
      // Such as a lock that flock cannot take.
      const line = `${name}: ${errorMessage(err)}`;
      console.error(line);
      started.push(line);
    }
  }
  await seams.digest(m).catch((err) => {
    const line = `digest: ${errorMessage(err)}`;
    console.error(line);
    started.push(line);
  });
  return started;
}

/**
 * Ticks one routine. With `run`, the event of Robert's "run now": it starts
 * a run at once, past a pause, the batch, and the limits, unless a run is
 * open, after which it waits as any passed event. Returns the problems that
 * started at this tick, which it printed.
 */
export async function tickRoutine(
  m: Machine,
  name: string,
  seams: Seams = SEAMS,
  run: EventLine | null = null,
): Promise<string[]> {
  const ctx = routineContext(m, name);
  return withLock(ctx.state, async () => {
    const record = await readRoutineRecord(ctx.state);
    if (!record) return [];
    try {
      await tickOn(m, ctx, record, seams, run);
    } catch (err) {
      ctx.problems.push(errorMessage(err));
    }
    return reportProblems(ctx);
  });
}

/**
 * Prints the problems of the routine's tick that started or ended since
 * the last tick, which the record folder's `problems` keeps, and returns
 * those that started. A problem that lasts prints no line, so a tick with
 * nothing new prints nothing.
 */
// lessismore: a problem of a step that a tick skipped, such as the triage
// of a paused routine, prints as ended, and again as started later.
// Revisit when these lines go anywhere but stderr.
async function reportProblems(ctx: RoutineContext): Promise<string[]> {
  const file = join(ctx.state, "problems");
  const before: string[] = await Bun.file(file)
    .json()
    .catch(() => []);
  const now = [...new Set(ctx.problems)];
  const started = now.filter((p) => !before.includes(p));
  const ended = before.filter((p) => !now.includes(p));
  for (const p of started) console.error(`${ctx.name}: ${p}`);
  for (const p of ended) console.error(`${ctx.name}: ended: ${p}`);
  if (started.length > 0 || ended.length > 0) await writeWhole(file, now);
  return started.map((p) => `${ctx.name}: ${p}`);
}

async function tickOn(
  m: Machine,
  ctx: RoutineContext,
  first: RoutineRecord,
  seams: Seams,
  run: EventLine | null,
): Promise<void> {
  const name = ctx.name;
  let record = first;
  const now = Date.now();
  // The routine as of the repo's last commit (P27): its settings, and the
  // copy of its scripts, which run there with the working folder's path.
  const { settings, error } = await readRoutineAtHead(m.repo, name, ctx.env);
  const { sandbox } = await readSandbox(m.repo, name, ctx.env);
  const copy = await scriptCopy(m.repo, name, ctx.state, ctx.env);
  const scripts: RoutineContext = {
    ...ctx,
    folder: copy ?? ctx.folder,
    env: { ...ctx.env, AMA_ROUTINE_FOLDER: ctx.folder },
  };
  const hasWatch = copy !== null && existsSync(join(copy, WATCH));
  const hasListen = copy !== null && existsSync(join(copy, LISTEN));
  // Also for a routine that Robert removed or renamed.
  if (!hasListen) await seams.stopListener(ctx);

  // The seen-list file takes the IDs that the last tick kept in the record.
  await addSeen(ctx.state, record.unseen);
  const seen = await readSeen(ctx.state);
  record.unseen = [];

  // 1. The open run. A problem with it stops no check.
  try {
    record = await lookAtRun(ctx, record, settings, sandbox, seams, now);
  } catch (err) {
    ctx.problems.push(`run ${record.openRun}: ${errorMessage(err)}`);
  }
  if (!settings) {
    // A file that does not parse stops the checks: the routine shows as broken with the file's error.
    ctx.problems.push(`the last commit's ${error}`);
    await writeRoutineRecord(ctx.state, record);
    return;
  }

  // 2. The listener. One that ended is a failed check of the kind
  // listener, and starts again only after the failed check's wait (P11).
  const log: LogEntry[] = [];
  const tells: Tell[] = [];
  const waited =
    record.failures === 0 ||
    now >= (record.lastCheck ?? 0) + failureWait(record.failures);
  if (hasListen && waited) {
    const listener = await seams.ensureListener(scripts);
    let failure: string | null = null;
    if (typeof listener === "object") {
      failure = listener.ended.trim().slice(-500) || "it ended";
      await addCheck(ctx.state, {
        ...checkLine(now, now, 0),
        outcome: "failed",
        failure: { kind: "listener", detail: failure },
      });
    }
    // A listener that runs on is the check that works of a routine without a watch script.
    if (
      failure !== null ||
      (listener === "runs" && !hasWatch && record.failures > 0)
    ) {
      const after = afterCheck(
        record,
        null,
        now,
        failure === null ? null : `listener: ${failure}`,
        now,
      );
      record = after.record;
      log.push(...after.log);
      tells.push(...after.tell);
    }
  }
  // Only now does no listener run from an older copy: the listener moved
  // to this copy, or ended, or the routine has none.
  if (copy && (!hasListen || waited)) await dropOldCopies(ctx.state, copy);

  // 3. The check.
  const checks = settings.every !== null && (hasWatch || !hasListen);
  if (!checks) record.nextCheck = null;
  else if (record.nextCheck === null) record.nextCheck = now;
  const items: GateItem[] = [];
  let check: CheckLine | null = null;
  if (
    checks &&
    settings.every !== null &&
    record.nextCheck !== null &&
    now >= record.nextCheck
  ) {
    const planned = record.nextCheck;
    const missed = missedChecks(planned, settings.every, now);
    if (missed) await addCheck(ctx.state, skippedLine(planned, now, missed));
    let failure: string | null = null;
    let ms = 0;
    if (hasWatch) {
      const result = await runCheck(
        join(scripts.folder, WATCH),
        scripts.folder,
        scripts.env,
      );
      ms = result.ms;
      if (result.ok)
        items.push(
          ...result.lines.map((line) => ({
            line,
            source: "watch" as const,
            planned,
          })),
        );
      else failure = `${result.failure.kind}: ${result.failure.detail}`;
      check = checkLine(planned, now, ms);
      if (result.stderr) check.stderr = result.stderr;
      if (!result.ok) {
        check.outcome = "failed";
        check.failure = result.failure;
      }
    } else {
      items.push({
        line: scheduleEvent(planned),
        source: "schedule",
        planned,
      });
      check = checkLine(planned, now, 0);
    }
    const after = afterCheck(record, settings.every, planned, failure, now);
    record = after.record;
    log.push(...after.log);
    tells.push(...after.tell);
  }

  // 4. The events of the check and of the inbox.
  const inbox = await takeInbox(ctx.state);
  items.push(
    ...inbox.map((line) => ({
      line,
      source: "inbox" as const,
      planned: now,
    })),
  );
  const sorted = sortEvents(items, seen, now);
  // At once, before the triage and any limit (D32). The key tells it once
  // also when a crash makes the next tick see the event again.
  for (const event of sorted.fresh.filter((e) => e.urgent)) {
    await seams.tell(ctx, {
      why: "urgent",
      text: `${name}: ${event.title}`,
      run: null,
      key: `urgent ${event.id}`,
    });
  }

  // 5. The triage, which a paused routine does not ask (P9), nor one that a
  // limit holds (P28, limits.ts).
  const paused =
    record.paused !== null && (record.paused.until ?? Infinity) > now;
  if (record.paused && !paused) record.paused = null;
  record = await checkLimits(ctx, record, settings, now);
  const triage = settings.gate.triage;
  let pending = addNew(record.pending, sorted.fresh);
  const decided: RoutineEvent[] = [...sorted.dropped];
  const triaged: Record<string, number> = {};
  const failed: RoutineEvent[] = [];
  const passed: RoutineEvent[] = [];
  if (!paused && !(triage && record.limit !== null)) {
    // Only the triage's calls have a pace; without one, all pass at once.
    const most = triage ? TRIAGE_PER_TICK : pending.length;
    const asked = pending.slice(0, most);
    pending = pending.slice(most);
    for (const [i, event] of asked.entries()) {
      let label: string | null = null;
      if (triage) {
        try {
          label = await seams.triage(ctx, triage, event);
        } catch (err) {
          // The first failed call ends this tick's triage, so a model that
          // is down costs one call a tick. The event goes last, so that one
          // which always fails holds up no other.
          ctx.problems.push(`triage: ${errorMessage(err)}`);
          failed.push(event);
          pending = [...asked.slice(i + 1), ...pending];
          break;
        }
      }
      if (label === null || triage?.wakeOn.includes(label)) {
        passed.push({ ...event, fate: { kind: "waits", label } });
      } else {
        triaged[label] = (triaged[label] ?? 0) + 1;
        decided.push({ ...event, fate: { kind: "triaged", label } });
      }
    }
  }
  if (run) {
    const [manual] = sortEvents(
      [{ line: run, source: "inbox", planned: now }],
      new Set(),
      now,
    ).fresh;
    if (manual)
      passed.push({ ...manual, fate: { kind: "waits", label: null } });
  }
  record = {
    ...record,
    pending: [...pending, ...failed],
    waiting: addNew(record.waiting, passed),
    unseen: sorted.newIds,
  };
  decided.push(...passed);
  crashPoint(ctx.env, "triage");

  // The messages and the log book go first: a crash after them tells
  // Robert twice at most, and none is lost (D25, D32).
  for (const tell of tells) await seams.tell(ctx, { ...tell, run: null });
  await addLog(ctx.state, log);

  // The gate's results in one write, before a run starts: the events, and
  // the IDs that the seen-list file takes at the next tick.
  await writeRoutineRecord(ctx.state, record);
  crashPoint(ctx.env, "record");
  await addEvents(ctx.state, decided);
  if (inbox.length > 0) await dropTaken(ctx.state);

  // 6 and 7. The batch, and the run within the limits of step 5. No run
  // starts by itself while the keeper is open: it edits the folder, and ama
  // counts each change in the folder at a run's end as the run's (commitRun).
  if (
    record.openRun === null &&
    record.waiting.length > 0 &&
    (run !== null ||
      (!paused &&
        batchOver(record, settings, now) &&
        record.limit === null &&
        !(await keeperHolds(ctx, record, seams))))
  ) {
    // The events stay waiting: the record above holds them.
    const refused = testHarnessRefusal(ctx.session, ctx.env, settings);
    if (refused) throw new Error(refused);
    record = await startRun(ctx, record, settings, sandbox, seams, now);
    if (check) check.woke = record.openRun;
  }
  await writeRoutineRecord(ctx.state, record);

  // 8. The line of the check.
  if (check) {
    check.events = items.length;
    check.seen = sorted.seen;
    check.dropped = sorted.drops;
    check.triaged = triaged;
    check.triageFailed = failed.length;
    check.passed = passed.length;
    check.urgent = sorted.fresh.filter((e) => e.urgent).length;
    await addCheck(ctx.state, check);
  }

  // lessismore: reads every run's file at each tick of a routine with
  // keep. Revisit when a routine has thousands of runs.
  if (Object.keys(settings.keep).length > 0) {
    await forgetOldRuns(
      ctx,
      settings,
      await readRuns(ctx.state, Infinity),
      now,
    );
  }
}

function checkLine(planned: number, now: number, ms: number): CheckLine {
  return {
    at: now,
    planned,
    ms,
    outcome: "ok",
    events: 0,
    seen: 0,
    dropped: {},
    triaged: {},
    triageFailed: 0,
    passed: 0,
    urgent: 0,
    woke: null,
  };
}

function skippedLine(planned: number, now: number, why: string): CheckLine {
  return { ...checkLine(planned, now, 0), outcome: "skipped", skipped: why };
}
