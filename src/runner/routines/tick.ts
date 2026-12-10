// The tick (ROUTINES.org, "The tick"): the short process that a timer starts
// each minute. For each routine that Robert turned on, it takes the
// routine's lock and, in this order:
//
// 1. looks at the open run and its agent (runs.ts)
// 2. starts the routine's listener when it has one (seams.ts)
// 3. runs the trigger script when a check is due: one check after a missed
//    time, not one per missed time; without one, makes a schedule event
// 4. takes the events of the check and of the inbox, drops each whose ID the
//    seen-list has and each that the script dropped, and tells Robert the
//    title of each urgent one that is left
// 5. checks the limits, and while none holds the routine, asks the triage
//    about up to TRIAGE_PER_TICK of the events, one at a time; tells Robert once of each
//    soft limit that the routine passed
// 6. holds the passed events until the batch's time is over
// 7. starts a run with them, when no run is open and the limits allow one
// 8. writes one line about the check
//
// After every routine and the digest, it tidies the memory.md of the first
// routine whose tidy is due (tickTidy, tidy.ts): a call that may take
// minutes holds up no check, and holds up the next tick once at most.
//
// The tick's log (ROUTINES.org, "The tick's log") says what it did for each
// routine, one line each: the log book's entries that it wrote, such as a
// run's end or a message, its check, why events wait, a run that started,
// and each problem that started or ended. A tick that does nothing prints
// nothing. The lines go to stderr, which the timer's unit sends to the
// journal on Linux and to its log file on macOS (nix/module.nix); ama reads
// them from there (ama logs routines/MACHINE).
//
// The tick sees a routine only as of the repo's last commit (P27): it reads
// ROUTINE.md and SANDBOX.yaml from there, and runs trigger and listen from a
// copy of that commit's scripts (scriptCopy), so a file that a run planted
// in the working folder runs nowhere.
//
// While Robert's switch of the trigger is off (D83), the trigger rests: the
// tick runs no trigger script, so each due time is a schedule event; it
// stops the listener and starts none; it asks no triage, and leaves the
// inbox and the events that wait for the triage alone.
//
// The gate's results go into the files before the run starts, so a crash
// at any point leaves the seen-list to make a second look harmless, and the
// run's fixed ID to keep its start from running twice.

import { existsSync, fstatSync } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { readConfig } from "../../server/config.ts";
import { errorMessage } from "../../shared/errors.ts";
import {
  type CheckLine,
  type EventLine,
  failureWait,
  isPaused,
  isSilent,
  type LogEntry,
  logEntryText,
  type RoutineEvent,
  type RoutineRecord,
  type RoutineSettings,
  routineNameError,
  runMachine,
} from "../../view/routines.ts";
import { configFile, type Env } from "../paths.ts";
import { writeWhole } from "../record.ts";
import { failureText, runCheck } from "./check.ts";
import {
  atHead,
  dropOldCopies,
  filesAtHead,
  LISTEN,
  listRoutines,
  movedTriage,
  OLD_TRIGGER,
  ROUTINE_FILE,
  readRoutineAtHead,
  readSandbox,
  routineDir,
  scriptCopy,
  TRIGGER,
} from "./files.ts";
import {
  addNew,
  afterCheck,
  afterPause,
  batchOver,
  deadlineEvent,
  deadlineWaits,
  dueCheck,
  type GateItem,
  replanned,
  scheduleEvent,
  sortEvents,
  type Tell,
} from "./gate.ts";
import { commitStaged, git, uncommitted, withRepo } from "./git.ts";
import { checkLimits, testHarnessRefusal } from "./limits.ts";
import {
  finishMove,
  hiddenByMoves,
  markText,
  pendingMoves,
  readMove,
} from "./moves.ts";
import { forgetOldRuns, lookAtRun, startRun } from "./runs.ts";
import { cronNext } from "./schedule.ts";
import { type RoutineContext, SEAMS, type Seams } from "./seams.ts";
import {
  addCheck,
  addEvents,
  addLog,
  addSeen,
  crashPoint,
  dropTaken,
  LOG,
  listRecords,
  readRoutineRecord,
  readRun,
  readRuns,
  readSeen,
  routineStateDir,
  takeInbox,
  withLock,
  writeRoutineRecord,
} from "./store.ts";
import { dueTidy, type TidyResult, tidyMemory } from "./tidy.ts";

/** The most events that the triage gets per routine and tick (D84). */
export const TRIAGE_PER_TICK = 100;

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
 * a record, such as one whose folder Robert deleted by hand, whose record
 * stays. A removed routine's record lies aside (moves.ts), and a move that
 * is not done shows under one name, or none for a removal. A folder whose
 * name is no routine's name is left out, with the reason in `refused`.
 */
export async function routineNames(
  m: Machine,
): Promise<{ names: string[]; refused: string[] }> {
  const hidden = hiddenByMoves(await pendingMoves(m.session, m.env));
  const all = new Set(
    [
      ...(await listRoutines(m.repo, m.env)),
      ...(await listRecords(m.session, m.env)),
    ].filter((name) => !hidden.has(name)),
  );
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
  // A rename or a removal that a crash cut ends first, so that the list
  // below sees it done.
  for (const { dir, move } of await pendingMoves(m.session, m.env)) {
    const ctx: RoutineContext = {
      name: move.kind === "rename" ? move.from : move.name,
      session: m.session,
      folder: "",
      state: dir,
      env: m.env,
      problems: [],
    };
    try {
      await finishMove(m, dir);
    } catch (err) {
      ctx.problems.push(`${markText(move)}: ${errorMessage(err)}`);
      // The move may have taken the record's folder, with the mark, before
      // it failed: the problems go where the mark lies now.
      const same = JSON.stringify(move);
      ctx.state =
        (await pendingMoves(m.session, m.env)).find(
          (p) => JSON.stringify(p.move) === same,
        )?.dir ?? dir;
    }
    started.push(...(await reportProblems(ctx)));
  }
  // lessismore: the tick says nothing of a folder with a bad name, which
  // ama routine list names. Revisit when Robert misses one.
  const { names } = await routineNames(m);
  for (const name of names) {
    try {
      started.push(...(await tickRoutine(m, name, seams)));
    } catch (err) {
      // Such as a lock that flock cannot take.
      const line = `${name}: ${errorMessage(err)}`;
      say(m.env, line, true);
      started.push(line);
    }
  }
  await seams.digest(m).catch((err) => {
    const line = `digest: ${errorMessage(err)}`;
    say(m.env, line, true);
    started.push(line);
  });
  for (const name of names) {
    try {
      const result = await tickTidy(m, name, seams);
      if (!result) continue;
      const line = `${name}: ${result.text}`;
      say(m.env, line, result.outcome === "failed");
      if (result.outcome === "failed") started.push(line);
      // One call per tick, so the next tick comes within minutes; another
      // routine's due tidy waits for it.
      break;
    } catch (err) {
      const line = `${name}: the tidy of memory.md: ${errorMessage(err)}`;
      say(m.env, line, true);
      started.push(line);
    }
  }
  return started;
}

/**
 * Tidies the routine's memory.md when its tidy is due (dueTidy), and
 * returns how it ended, or null when none was due. The call runs without
 * the routine's lock.
 *
 * lessismore: `ama routine tidy` during the tick's call starts a second
 * call, and the later of the two finds memory.md changed or files a second
 * waiting tidy, which drops the first. Revisit when a tidy's call costs
 * more than a cent.
 */
export async function tickTidy(
  m: Machine,
  name: string,
  seams: Seams = SEAMS,
  now = Date.now(),
): Promise<TidyResult | null> {
  const ctx = routineContext(m, name);
  const read = await withLock(ctx.state, async () => {
    const record = await readRoutineRecord(ctx.state);
    if (!record || (await readMove(ctx.state))) return null;
    const { settings } = await readRoutineAtHead(m.repo, name, ctx.env);
    const due = await dueTidy(ctx, record, settings?.tz ?? null, now);
    return typeof due === "string" ? null : due;
  });
  return read && tidyMemory(ctx, read, seams.tidier(ctx), seams.tell, now);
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
    // A move whose finish failed waits: tick() says why.
    if (await readMove(ctx.state)) return [];
    // Also of a routine that is off, whose page names the fix meanwhile.
    await renameOldTrigger(m, ctx, record?.openRun ?? null).catch((err) => {
      if (record) ctx.problems.push(errorMessage(err));
    });
    if (!record) return [];
    const book = join(ctx.state, LOG);
    let read = await fileSize(book);
    const said: string[] = [];
    // The log book's entries since the last call, in their place among the
    // tick's lines: a run's end before the check, a broken routine after it.
    const fromBook = async () => {
      const text = await Bun.file(book)
        .slice(read)
        .text()
        .catch(() => "");
      read += Buffer.byteLength(text);
      said.push(...parseEntries(text).map(logEntryText));
    };
    try {
      await tickOn(m, ctx, record, seams, run, said, fromBook);
    } catch (err) {
      ctx.problems.push(errorMessage(err));
    }
    await fromBook();
    for (const line of said) say(ctx.env, `${name}: ${line}`);
    return reportProblems(ctx);
  });
}

/**
 * Prints one line of the tick's log on stderr, as one line, whatever text
 * a run or a script gave it. The journal stamps each line, and its level
 * is notice, which ama's log reader takes as info, or error for a
 * problem's "<3>" (sd-daemon(3)). Launchd's log file and a terminal get the
 * time and the level in the line, which the reader takes as they are
 * (parseLogLine and journalEntryLevel in src/runner/logs.ts).
 */
export function say(env: Env, text: string, problem = false): void {
  const line = text.replace(/\s+/g, " ").trim();
  if (journaled(env)) console.error(problem ? `<3>${line}` : line);
  else
    console.error(
      `${new Date().toISOString()} ${problem ? "ERROR" : "INFO"} ${line}`,
    );
}

/** Whether stderr is the journal's stream, as systemd.exec(5) says to check. */
function journaled(env: Env): boolean {
  const [dev, ino] = (env.JOURNAL_STREAM ?? "").split(":");
  if (!dev || !ino) return false;
  try {
    const s = fstatSync(2);
    return String(s.dev) === dev && String(s.ino) === ino;
  } catch {
    return false;
  }
}

const fileSize = (file: string) =>
  stat(file).then(
    (s) => s.size,
    () => 0,
  );

/** The log book's entries in `text`, without a line that a failed write cut, as readLines skips it. */
function parseEntries(text: string): LogEntry[] {
  return text.split("\n").flatMap((line) => {
    try {
      return line.trim() ? [JSON.parse(line) as LogEntry] : [];
    } catch {
      return [];
    }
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
// Revisit when Robert finds such pairs in the tick's log confusing.
async function reportProblems(ctx: RoutineContext): Promise<string[]> {
  const file = join(ctx.state, "problems");
  const before: string[] = await Bun.file(file)
    .json()
    .catch(() => []);
  const now = [...new Set(ctx.problems)];
  const started = now.filter((p) => !before.includes(p));
  const ended = before.filter((p) => !now.includes(p));
  for (const p of started) say(ctx.env, `${ctx.name}: ${p}`, true);
  for (const p of ended) say(ctx.env, `${ctx.name}: ended: ${p}`);
  if (started.length > 0 || ended.length > 0) await writeWhole(file, now);
  return started.map((p) => `${ctx.name}: ${p}`);
}

async function tickOn(
  m: Machine,
  ctx: RoutineContext,
  first: RoutineRecord,
  seams: Seams,
  run: EventLine | null,
  /** The tick's log lines of the routine, without its name. */
  said: string[],
  /** Adds the log book's new entries to `said`. */
  fromBook: () => Promise<void>,
): Promise<void> {
  const name = ctx.name;
  let record = first;
  // The record as the tick found it, before the steps change it in place.
  const onDisk = JSON.stringify(first);
  const now = Date.now();
  // The routine as of the repo's last commit (P27): its settings, and the
  // copy of its scripts, which run there with the working folder's path.
  const atStart = await readRoutineAtHead(m.repo, name, ctx.env);
  // Resolve expired pause and silent timers first so every step sees the
  // routine's current mode.
  const paused = isPaused(record, now);
  if (record.paused && !paused) {
    record.paused = null;
    record.nextCheck = afterPause(record.nextCheck, atStart.settings, now);
  }
  const silent = isSilent(record, now);
  if (record.silent && !silent) record.silent = null;
  const { sandbox } = await readSandbox(m.repo, name, ctx.env);
  const copy = await scriptCopy(m.repo, name, ctx.state, ctx.env);
  const { AMA_ROUTINE_SILENT: _silent, ...baseEnv } = ctx.env;
  const scripts: RoutineContext = {
    ...ctx,
    folder: copy ?? ctx.folder,
    env: {
      ...baseEnv,
      AMA_ROUTINE_FOLDER: ctx.folder,
      ...(silent ? { AMA_ROUTINE_SILENT: "1" } : {}),
    },
  };
  const triggerOn = !record.triggerOff;
  const hasScript =
    triggerOn && copy !== null && existsSync(join(copy, TRIGGER));
  const hasListen =
    triggerOn && copy !== null && existsSync(join(copy, LISTEN));
  // Also for a routine that Robert paused, removed, or renamed, or whose
  // trigger he turned off.
  if (!hasListen || paused) await seams.stopListener(ctx);

  // The seen-list file takes the IDs that the last tick kept in the record.
  await addSeen(ctx.state, record.unseen);
  const seen = await readSeen(ctx.state);
  record.unseen = [];

  // 1. The open run. A problem with it stops no check.
  const openAtStart = record.openRun;
  try {
    record = await lookAtRun(
      ctx,
      record,
      atStart.settings,
      sandbox,
      seams,
      now,
    );
  } catch (err) {
    ctx.problems.push(`run ${record.openRun}: ${errorMessage(err)}`);
  }
  // A run that closed may have committed new settings, such as a later
  // by:, which hold from here on.
  const { settings, error } =
    openAtStart !== null && record.openRun === null
      ? await readRoutineAtHead(m.repo, name, ctx.env)
      : atStart;
  await fromBook();
  // An ended once routine waits for Robert to turn it on again (S13): no
  // listener, check, or run, and no write when nothing changed. Only its
  // newest run's cost counts, until countRun has priced it.
  // lessismore: keep forgets no agents of an ended routine's runs. Revisit
  // when ended routines pile up.
  if (record.ended) {
    const newest =
      record.runs > 0 ? await readRun(ctx.state, record.runs) : null;
    if (settings && newest?.dollars === null)
      record = await checkLimits(ctx, record, settings, now);
    // Before the listener stops, which may fail: a run that closed must
    // not close again, and log the end again, at the next tick.
    if (JSON.stringify(record) !== onDisk)
      await writeRoutineRecord(ctx.state, record);
    await seams.stopListener(ctx);
    return;
  }
  if (!settings) {
    // A file that does not parse stops the checks: the routine shows as broken with the file's error.
    ctx.problems.push(`the last commit's ${error}`);
    await writeRoutineRecord(ctx.state, record);
    return;
  }

  // A deadline's event whose by: changed since it came goes, also before
  // a run that Robert starts during a pause.
  const moved = record.waiting.filter(
    (e) => e.source === "deadline" && e.planned !== settings.by,
  );
  if (moved.length > 0) {
    record = {
      ...record,
      waiting: record.waiting.filter((e) => !moved.includes(e)),
    };
    await writeRoutineRecord(ctx.state, record);
    await addEvents(
      ctx.state,
      moved.map((e) => ({
        ...e,
        fate: { kind: "dropped", reason: "its by: changed" },
      })),
    );
  }

  // A paused routine runs nothing: no listener, no trigger script, no inbox
  // drain, no triage, no notifications. Only an explicit "run now" starts a
  // run past the pause.
  if (paused) {
    if (run) {
      const [manual] = sortEvents(
        [{ line: run, source: "inbox", planned: now }],
        new Set(),
        now,
      ).fresh;
      if (manual) {
        const passed = {
          ...manual,
          fate: { kind: "waits" as const, label: null },
        };
        record = { ...record, waiting: addNew(record.waiting, [passed]) };
        await writeRoutineRecord(ctx.state, record);
        await addEvents(ctx.state, [passed]);
        const holds = await whyWait(
          ctx,
          record,
          settings,
          silent,
          paused,
          run,
          seams,
          now,
        );
        if (holds === null) {
          const refused = testHarnessRefusal(ctx.session, ctx.env, settings);
          if (refused) throw new Error(refused);
          const events = record.waiting.length;
          record = await startRun(ctx, record, settings, sandbox, seams, now);
          said.push(
            `run ${record.openRun} started with ${plural(events, "event")}`,
          );
        } else {
          const held = record.waiting.length + record.pending.length;
          said.push(
            `${held === 1 ? "1 event waits" : `${held} events wait`}: ${holds}`,
          );
        }
      }
    }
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
      const line: CheckLine = {
        ...checkLine(now, now, 0),
        outcome: "failed",
        failure: { kind: "listener", detail: failure },
      };
      await addCheck(ctx.state, line);
      said.push(checkText(line));
    }
    // A listener that runs on is the check that works of a routine without a trigger script.
    if (
      failure !== null ||
      (listener === "runs" && !hasScript && record.failures > 0)
    ) {
      // A routine that has a trigger script keeps the times of its checks.
      const after = afterCheck(
        record,
        hasScript ? settings : null,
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

  // 3. The check, at the routine's `every` or its cron times.
  const { every, cron } = settings;
  const checks = (every !== null || cron !== null) && (hasScript || !hasListen);
  if (!checks) record.nextCheck = null;
  else if (record.nextCheck === null) record.nextCheck = now;
  const plan = plannedFor(settings);
  if (record.plannedFor !== plan && record.nextCheck !== null)
    record.nextCheck = replanned(record, every, now);
  record.plannedFor = plan;
  const items: GateItem[] = [];
  let check: CheckLine | null = null;
  const due =
    checks && record.nextCheck !== null && now >= record.nextCheck
      ? dueCheck(settings, record.nextCheck, record.failures, now)
      : null;
  for (const { planned, why } of due?.skipped ?? []) {
    const line = skippedLine(planned, now, why);
    await addCheck(ctx.state, line);
    said.push(checkText(line));
  }
  // No cron time runs: the next one is due.
  if (due?.run === null && cron)
    record.nextCheck = cronNext(cron, settings.tz, now);
  const planned = due?.run ?? null;
  if (planned !== null) {
    let failure: string | null = null;
    let ms = 0;
    if (hasScript) {
      const result = await runCheck(
        join(scripts.folder, TRIGGER),
        scripts.folder,
        scripts.env,
      );
      ms = result.ms;
      if (result.ok)
        items.push(
          ...result.lines.map((line) => ({
            line,
            // The trigger script's events keep their source from before
            // D83, which events.jsonl and the record hold.
            source: "watch" as const,
            planned,
          })),
        );
      else failure = failureText(result);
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
    const after = afterCheck(record, settings, planned, failure, now);
    record = after.record;
    log.push(...after.log);
    tells.push(...after.tell);
  }

  // 4. The events of the check and of the inbox, which waits while the
  // trigger is off: what it holds goes through the gate once it is on.
  const inbox = triggerOn ? await takeInbox(ctx.state) : [];
  items.push(
    ...inbox.map((line) => ({
      line,
      source: "inbox" as const,
      planned: now,
    })),
  );
  const sorted = sortEvents(items, seen, now);
  // At once, before the triage and any limit (D32), except in silent mode,
  // which sends no external notifications at all. The key tells it once also
  // when a crash makes the next tick see the event again.
  if (!silent) {
    for (const event of sorted.fresh.filter((e) => e.urgent)) {
      await seams.tell(ctx, {
        why: "urgent",
        text: `${name}: ${event.title}`,
        run: null,
        key: `urgent ${event.id}`,
      });
    }
  }

  // 5. The triage, which a silent routine does not ask, nor one that a
  // limit holds (P28, limits.ts).
  record = await checkLimits(ctx, record, settings, now);
  // A soft routine that passed a limit goes on, and Robert hears of each
  // limit once per period: the journal's key tells it once (messages.ts).
  if (!silent)
    for (const over of record.over ?? [])
      await seams.tell(ctx, {
        why: "over",
        text: `${name} passed a limit: ${over.text}. Its limits are soft, so its runs go on.`,
        run: null,
        key: `over ${over.key}`,
      });
  const triage = triggerOn ? settings.gate.triage : null;
  // The events that wait for the triage wait on while the trigger is off.
  const resting = triggerOn ? [] : record.pending;
  let pending = addNew(triggerOn ? record.pending : [], sorted.fresh);
  const decided: RoutineEvent[] = [...sorted.dropped];
  const triaged: Record<string, number> = {};
  const failed: RoutineEvent[] = [];
  const passed: RoutineEvent[] = [];
  if (!silent && !(triage && record.limit !== null)) {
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
  // A once routine's deadline wakes one run past the triage, however late
  // (S15, S17). A run that is open goes first; it may end the routine.
  if (
    settings.by !== null &&
    now >= settings.by &&
    record.openRun === null &&
    !deadlineWaits(record)
  ) {
    const [deadline] = sortEvents(
      [
        {
          line: deadlineEvent(settings.by, settings.tz, now),
          source: "deadline",
          planned: settings.by,
        },
      ],
      new Set(),
      now,
    ).fresh;
    if (deadline)
      passed.push({ ...deadline, fate: { kind: "waits", label: null } });
  }
  record = {
    ...record,
    pending: [...pending, ...failed, ...resting],
    waiting: addNew(record.waiting, passed),
    unseen: sorted.newIds,
  };
  decided.push(...passed);
  crashPoint(ctx.env, "triage");

  // The messages and the log book go first: a crash after them tells
  // Robert twice at most, and none is lost (D25, D32). Silent mode suppresses
  // external notifications while still writing the log book.
  if (!silent)
    for (const tell of tells) await seams.tell(ctx, { ...tell, run: null });
  await addLog(ctx.state, log);

  // The gate's results in one write, before a run starts: the events, and
  // the IDs that the seen-list file takes at the next tick.
  await writeRoutineRecord(ctx.state, record);
  crashPoint(ctx.env, "record");
  await addEvents(ctx.state, decided);
  if (inbox.length > 0) await dropTaken(ctx.state);

  // 6 and 7. The batch, and the run within the limits of step 5 (whyWait).
  // The line of the check goes before the run's line (step 8).
  const checkAt = said.length;
  const held = record.waiting.length + record.pending.length;
  const holds =
    held > 0
      ? await whyWait(ctx, record, settings, silent, paused, run, seams, now)
      : null;
  if (record.waiting.length > 0 && holds === null) {
    // The events stay waiting: the record above holds them.
    const refused = testHarnessRefusal(ctx.session, ctx.env, settings);
    if (refused) throw new Error(refused);
    const events = record.waiting.length;
    record = await startRun(ctx, record, settings, sandbox, seams, now);
    if (check) check.woke = record.openRun;
    said.push(`run ${record.openRun} started with ${plural(events, "event")}`);
  } else if (holds !== null && (sorted.fresh.length > 0 || run !== null)) {
    // Once when events come, not at each tick that they wait.
    said.push(
      `${held === 1 ? "1 event waits" : `${held} events wait`}: ${holds}`,
    );
  }
  await writeRoutineRecord(ctx.state, record);

  // 8. The line of the check, and the inbox's events that came without one.
  const counts = {
    events: items.length,
    seen: sorted.seen,
    dropped: sorted.drops,
    triaged,
    triageFailed: failed.length,
    passed: passed.length,
    urgent: sorted.fresh.filter((e) => e.urgent).length,
  };
  if (check) {
    Object.assign(check, counts);
    await addCheck(ctx.state, check);
    said.splice(checkAt, 0, checkText(check));
  } else if (inbox.length > 0) {
    said.splice(
      checkAt,
      0,
      checkText({ ...checkLine(now, now, 0), ...counts }, "inbox"),
    );
  }

  // The routine's keep wins over the machine's for each verdict it names
  // (D81). lessismore: reads every run's file at each tick of a routine
  // with keep. Revisit when a routine has thousands of runs.
  const keep = { ...machineKeep(ctx.env), ...settings.keep };
  if (Object.keys(keep).length > 0) {
    // The agents of the runs from before a move stay on their machine.
    const own = (await readRuns(ctx.state, Infinity)).filter(
      (r) => runMachine(record, r.n) === null,
    );
    await forgetOldRuns(ctx, keep, own, now);
  }
}

/** The mark in a routine's record folder of the rename of D83 (renameOldTrigger). */
const TRIGGER_RENAMED = "trigger-renamed";

/**
 * The one-time rename of D83, once per routine, also one that is off: the
 * trigger script `watch` becomes `trigger`, and gate.triage becomes
 * trigger.triage, in one commit that the log book shows as Robert's change.
 * It waits while a run is open or the folder has changes that are not
 * committed, and says why. The mark TRIGGER_RENAMED says that it is done,
 * also for a routine without the old names: from then on, an old name is
 * the routine's error, which names the fix (readRoutineAtHead,
 * parseRoutine).
 *
 * lessismore: runs at each tick until the mark is there, and a routine
 * whose last commit has both `watch` and `trigger` shows git's refusal of
 * the move as its problem until Robert removes one. Revisit when storm's
 * and agent-1's routines have moved: then this, its mark, and movedTriage
 * go.
 */
async function renameOldTrigger(
  m: Machine,
  ctx: RoutineContext,
  openRun: number | null,
): Promise<void> {
  const mark = join(ctx.state, TRIGGER_RENAMED);
  if (existsSync(mark)) return;
  const file = join(ctx.name, ROUTINE_FILE);
  const text = await atHead(m.repo, file, ctx.env);
  const moved = text === null ? null : movedTriage(text);
  const old = await filesAtHead(m.repo, ctx.name, [OLD_TRIGGER], ctx.env);
  if (old.length === 0 && moved === text) {
    await writeFile(mark, "");
    return;
  }
  const what = [
    old.length > 0 && `${OLD_TRIGGER} to ${TRIGGER}`,
    moved !== text && "gate.triage to trigger.triage",
  ]
    .filter(Boolean)
    .join(" and ");
  if (openRun !== null)
    throw new Error(
      `ama renames ${what} (D83) after the end of run ${openRun}`,
    );
  const made = await withRepo(m.repo, async () => {
    if ((await uncommitted(m.repo, ctx.name, ctx.env)).length > 0) return null;
    if (old.length > 0)
      await git(
        m.repo,
        ["mv", "--", join(ctx.name, OLD_TRIGGER), join(ctx.name, TRIGGER)],
        ctx.env,
      );
    if (moved !== null && moved !== text) {
      await writeFile(join(m.repo, file), moved);
      await git(m.repo, ["add", "--", file], ctx.env);
    }
    return commitStaged(
      m.repo,
      [ctx.name],
      `Rename the trigger of ${ctx.name} as D83 names it`,
      ctx.env,
    );
  });
  if (made === null)
    throw new Error(
      `ama renames ${what} (D83) once the folder's changes are committed with ama routine commit ${ctx.name}, or undone`,
    );
  if (made.commit)
    await addLog(ctx.state, [
      {
        at: Date.now(),
        routine: ctx.name,
        kind: "change",
        by: "you",
        run: null,
        files: made.files.map((f) => relative(ctx.name, f)),
        commit: made.commit,
        text: `renamed ${what}, as D83 names them`,
      },
    ]);
  await writeFile(mark, "");
}

/**
 * The machine's routines.keep, or none while config.yaml does not read:
 * then no run is forgotten, rather than by a rule that Robert did not set.
 */
function machineKeep(env: Env): RoutineSettings["keep"] {
  try {
    return readConfig(configFile(env)).routines.keep;
  } catch {
    return {};
  }
}

/** The schedule of a routine as the record keeps it, to see a change. */
function plannedFor({ every, cron, tz }: RoutineSettings): string {
  return JSON.stringify(every !== null ? { every } : { cron, tz });
}

/**
 * Why the routine's events start no run at this tick, or null when a run
 * may start: the same rules as the start's, and the words that the tick's
 * log says. Robert's "run now" waits only for an open run.
 */
async function whyWait(
  ctx: RoutineContext,
  record: RoutineRecord,
  settings: RoutineSettings,
  silent: boolean,
  paused: boolean,
  run: EventLine | null,
  seams: Seams,
  now: number,
): Promise<string | null> {
  if (record.openRun !== null) return `run ${record.openRun} is open`;
  if (run !== null) return null;
  if (paused) return "the routine is paused";
  if (silent) return "the routine is silent";
  if (record.limit !== null) return record.limit;
  // Events that only wait for the triage's next tick need no reason.
  const first = record.waiting[0];
  if (!first) return null;
  if (!batchOver(record, settings, now) && !deadlineWaits(record))
    return `the batch until ${clockOf(first.at + settings.gate.batch)}`;
  if (await changesHold(ctx, record, seams))
    return "its folder has changes that are not committed";
  return null;
}

/**
 * Whether the routine's folder has changes that are not committed, such as
 * the keeper's work, during which no run starts by itself: ama counts each
 * change in the folder at a run's end as the run's (commitRun). An open
 * keeper that committed its work holds nothing. It tells Robert once per
 * wait why the events wait; a wait ends when a run takes the events, so the
 * first waiting event names it, and the caller writes the record.
 *
 * lessismore: the keeper or Robert can still edit the folder while a run
 * is open, and that run's end takes the edit. Revisit when that happens
 * in use: a run would then work on a copy of the folder.
 */
async function changesHold(
  ctx: RoutineContext,
  record: RoutineRecord,
  seams: Seams,
): Promise<boolean> {
  const repo = join(ctx.folder, "..");
  const files = await uncommitted(repo, ctx.name, ctx.env);
  if (files.length === 0) return false;
  const wait = record.waiting[0]?.id ?? null;
  // The record's name is older than the rule: it held while the keeper was open.
  if (record.keeperTold !== wait) {
    const most = 5;
    const named = files.slice(0, most).join(", ");
    const more = files.length > most ? `, and ${files.length - most} more` : "";
    const text = `${ctx.name}'s events wait while its folder has changes that are not committed (${named}${more}): no run starts until they are committed with ama routine commit ${ctx.name}, or undone.`;
    await seams.tell(ctx, { why: "tell", text, run: null });
    record.keeperTold = wait;
  }
  return true;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The local time of day as HH:MM. */
function clockOf(time: number): string {
  const d = new Date(time);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * A check as one line of the tick's log, in the words of the routine's
 * page (checkText in src/page/routines-open.ts), with each count.
 */
function checkText(c: CheckLine, what = "check"): string {
  if (c.outcome === "skipped") return `${what} skipped: ${c.skipped ?? ""}`;
  if (c.outcome === "failed") {
    // With the end of the script's stderr, which says why more often.
    const detail = [c.failure?.detail, c.stderr]
      .filter(Boolean)
      .join(": ")
      .replace(/\s+/g, " ")
      .trim();
    return `${what} failed: ${c.failure?.kind ?? ""}: ${detail.length > 300 ? `${detail.slice(0, 299)}…` : detail}`;
  }
  const reasons = (by: Record<string, number>) =>
    Object.entries(by)
      .map(([reason, n]) => `${reason} (${n})`)
      .join(", ");
  const parts = [
    `${what}: ${plural(c.events, "event")}`,
    `${c.events - c.seen} new`,
  ];
  if (Object.keys(c.dropped).length)
    parts.push(`dropped: ${reasons(c.dropped)}`);
  if (Object.keys(c.triaged).length)
    parts.push(`triaged: ${reasons(c.triaged)}`);
  if (c.triageFailed) parts.push(`${c.triageFailed} wait for the triage`);
  parts.push(`${c.passed} passed`);
  if (c.woke !== null) parts.push(`woke run ${c.woke}`);
  return parts.join(" · ");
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
