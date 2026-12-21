// The gate's rules without the files (ROUTINES.org, "The tick", steps 3 to
// 6): the seen-list and the script's drops (P3, P4), the counts of drops by
// reason, the batch, when the next check is due, and what a failed check
// does to the routine: the waits of P11 and the state broken of D25.

import {
  BROKEN_AFTER,
  type EventLine,
  type EventSource,
  failureWait,
  LATE_GRACE,
  type LogEntry,
  type RoutineEvent,
  type RoutineRecord,
  type RoutineRun,
  type RoutineSettings,
  type TellReason,
} from "../../view/routines.ts";
import { cronDue, cronNext, type Skipped, stamp } from "./schedule.ts";

/** What the seen-list and the script's rules make of a check's events. */
export interface Sorted {
  /** Events that go on to the triage, with the fate "triage". */
  fresh: RoutineEvent[];
  /** Events that the script dropped. */
  dropped: RoutineEvent[];
  /** How many events the seen-list stopped. */
  seen: number;
  /** The script's drops by reason. */
  drops: Record<string, number>;
  /** The IDs that the seen-list gets: every event that it did not have. */
  newIds: string[];
}

/** An event's line as the gate takes it, with where it came from and when its check was due. */
export interface GateItem {
  line: EventLine;
  source: EventSource;
  planned: number;
}

/**
 * Sorts the events of a check and of the inbox: each whose ID the seen-list
 * has, or that came earlier in the same list, goes no further, and each with
 * `drop` counts under its reason.
 */
export function sortEvents(
  items: GateItem[],
  seen: Set<string>,
  now: number,
): Sorted {
  const sorted: Sorted = {
    fresh: [],
    dropped: [],
    seen: 0,
    drops: {},
    newIds: [],
  };
  const taken = new Set<string>();
  for (const { line, source, planned } of items) {
    if (seen.has(line.id) || taken.has(line.id)) {
      sorted.seen++;
      continue;
    }
    taken.add(line.id);
    sorted.newIds.push(line.id);
    const event: RoutineEvent = {
      id: line.id,
      title:
        typeof line.title === "string" && line.title ? line.title : line.id,
      urgent: line.urgent === true,
      source,
      at: now,
      planned,
      line,
      fate: { kind: "triage" },
    };
    if (typeof line.drop === "string" && line.drop) {
      event.fate = { kind: "dropped", reason: line.drop };
      sorted.drops[line.drop] = (sorted.drops[line.drop] ?? 0) + 1;
      sorted.dropped.push(event);
    } else {
      sorted.fresh.push(event);
    }
  }
  return sorted;
}

/** Adds events to a list, without an ID that it has, so a second look after a crash adds nothing. */
export function addNew(
  list: RoutineEvent[],
  events: RoutineEvent[],
): RoutineEvent[] {
  const ids = new Set(list.map((e) => e.id));
  return [...list, ...events.filter((e) => !ids.has(e.id))];
}

/** Whether the passed events waited out the batch since the first of them. */
export function batchOver(
  record: RoutineRecord,
  settings: RoutineSettings,
  now: number,
): boolean {
  const first = record.waiting[0];
  return first !== undefined && now >= first.at + settings.gate.batch;
}

/** The event of a routine that has only a schedule: the due time itself. */
export function scheduleEvent(planned: number): EventLine {
  const at = new Date(planned).toISOString();
  return { id: `schedule-${at}`, title: `the schedule at ${at}` };
}

/** What the times of the checks need of a routine's settings. */
export type Schedule = Pick<RoutineSettings, "every" | "cron" | "tz">;

/**
 * The record's nextCheck when a pause ends at `now`. An `every` routine
 * checks at once, so that no missed checks show for the pause. A cron
 * time inside the pause stays, and counts as missed (S8): it runs only
 * within `late:`.
 */
export function afterPause(
  nextCheck: number | null,
  schedule: Schedule | null,
  now: number,
): number | null {
  if (schedule?.cron || nextCheck === null) return nextCheck;
  return Math.max(nextCheck, now);
}

/**
 * The next check after a change of the schedule, or after the turn-on,
 * before which no schedule was planned for (plannedFor): an `every`
 * routine's comes within its new interval, never in the past; a cron
 * routine looks for its new times from now on, or from a time that is due
 * already; a failing routine checks at once.
 */
export function replanned(
  record: Pick<RoutineRecord, "nextCheck" | "failures">,
  every: number | null,
  now: number,
): number {
  const next = record.nextCheck ?? now;
  if (every !== null && record.failures === 0)
    return Math.min(Math.max(next, now), now + every);
  return Math.min(next, now);
}

/** When the check after the one planned at `planned` is due: one after a missed time, not one per missed time. */
export function nextCheck(planned: number, every: number, now: number): number {
  const next = planned + every;
  return next > now ? next : now + every;
}

/**
 * The check that the tick runs at `now`, by the time when it was due, or
 * none; and the times that did not run, each a skipped check. `nextCheck`
 * is the record's, which `now` reached. A failed check's retry runs as it
 * is due: only the cron times have a grace (cronDue).
 */
export function dueCheck(
  settings: Pick<RoutineSettings, "every" | "cron" | "late" | "tz">,
  nextCheck: number,
  failures: number,
  now: number,
): { run: number | null; skipped: Skipped[] } {
  if (settings.cron && failures === 0)
    return cronDue(settings.cron, settings, nextCheck, now);
  const missed =
    settings.every === null
      ? null
      : missedChecks(nextCheck, settings.every, now);
  return {
    run: nextCheck,
    skipped: missed ? [{ planned: nextCheck, why: missed }] : [],
  };
}

/** Why the checks between `planned` and `now` did not run, or null when none was missed. */
export function missedChecks(
  planned: number,
  every: number,
  now: number,
): string | null {
  const missed = Math.floor((now - planned) / every);
  if (missed < 1) return null;
  const time = (t: number) =>
    new Date(t).toISOString().slice(0, 16).replace("T", " ");
  return `${missed} ${missed === 1 ? "check" : "checks"} did not run from ${time(planned)} to ${time(now)}: the machine was off or the timer did not run. One check ran for them.`;
}

/**
 * The event of a once routine's deadline (S15): its run's prompt says that
 * the deadline came, and how late the tick reached it.
 */
export function deadlineEvent(
  by: number,
  tz: string | null,
  now: number,
): EventLine {
  const at = new Date(by).toISOString();
  const late =
    now - by > LATE_GRACE
      ? ` The tick reached it ${lateText(now - by)} late: the machine was off, the timer did not run, a run was open, or something held the run.`
      : "";
  return {
    id: `deadline-${at}`,
    title: `The deadline ${stamp(by, tz)} came, and no run ended this once routine before it.${late}`,
    deadline: at,
  };
}

/** How late, in round minutes, hours, or days. */
function lateText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 120) return `${minutes} minutes`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} hours`;
  return `${Math.round(minutes / 1440)} days`;
}

/**
 * Why a once routine ends after its run `run` closed, or null when it
 * waits on: its deadline's run ends it, and any other run whose verdict is
 * not quiet (S12, S15). A run that a pause stopped ends nothing.
 */
export function onceEnd(run: RoutineRun): string | null {
  if (!run.endsOnce) return null;
  if (run.events.some((e) => e.source === "deadline"))
    return `its deadline's run ${run.n} ended ${run.verdict}`;
  if (run.verdict === "quiet") return null;
  return `run ${run.n} ended ${run.verdict}`;
}

/**
 * The first check of a routine that turns on, also again after its end:
 * now for `every`, a cron routine's next time from now on, and none for a
 * routine without either.
 */
export function firstCheck(
  settings: Schedule | null,
  now: number,
): number | null {
  if (!settings) return null;
  if (settings.cron) return cronNext(settings.cron, settings.tz, now - 1);
  return settings.every === null ? null : now;
}

/** Whether a deadline's event waits among the events: no batch holds it. */
export const deadlineWaits = (record: RoutineRecord) =>
  record.waiting.some((e) => e.source === "deadline");

/** A message to Robert, which the tick hands to its tell. */
export interface Tell {
  why: TellReason;
  text: string;
}

/**
 * The record after a check that worked or failed, with the log book's
 * entries and the messages to Robert. A failed check waits 2, 4, and 8
 * minutes (P11). The third failure in a row makes the routine broken and
 * tells Robert once, and from then on it checks once an hour, until a
 * check works and it says so (D25). A broken cron routine checks at its
 * next cron time when that comes later (S10). Without a schedule, as for a
 * listener, a check that works leaves no next check.
 */
export function afterCheck(
  record: RoutineRecord,
  schedule: Schedule | null,
  planned: number,
  failure: string | null,
  now: number,
): { record: RoutineRecord; log: LogEntry[]; tell: Tell[] } {
  const base = { at: now, routine: record.name };
  const cronTime = () =>
    schedule?.cron ? cronNext(schedule.cron, schedule.tz, now) : null;
  if (failure === null) {
    const next = {
      ...record,
      lastCheck: now,
      failures: 0,
      broken: null,
      nextCheck:
        schedule?.every != null
          ? nextCheck(planned, schedule.every, now)
          : cronTime(),
    };
    if (!record.broken) return { record: next, log: [], tell: [] };
    return {
      record: next,
      log: [{ ...base, kind: "works", failures: record.failures }],
      tell: [
        {
          why: "works",
          text: `${record.name} works again, after ${record.failures} failed checks.`,
        },
      ],
    };
  }
  const failures = record.failures + 1;
  const wait = now + failureWait(failures);
  const next: RoutineRecord = {
    ...record,
    lastCheck: now,
    failures,
    nextCheck:
      failures > BROKEN_AFTER ? Math.max(wait, cronTime() ?? wait) : wait,
  };
  if (failures < BROKEN_AFTER || record.broken)
    return { record: next, log: [], tell: [] };
  next.broken = { since: now, reason: failure };
  return {
    record: next,
    log: [{ ...base, kind: "broken", reason: failure }],
    tell: [
      {
        why: "broken",
        text: `${record.name} broke: its check failed ${failures} times in a row. ${failure}. ${schedule?.cron ? "It checks at its cron times now, an hour apart at least." : "It checks once an hour now."}`,
      },
    ],
  };
}
