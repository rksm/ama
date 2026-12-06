// The gate's rules without the files (ROUTINES.org, "The tick", steps 3 to
// 6): the seen-list and the script's drops (P3, P4), the counts of drops by
// reason, the batch, when the next check is due, and what a failed check
// does to the routine: the waits of P11 and the state broken of D25.

import {
  BROKEN_AFTER,
  type EventLine,
  type EventSource,
  failureWait,
  type LogEntry,
  type RoutineEvent,
  type RoutineRecord,
  type RoutineSettings,
  type TellReason,
} from "../../view/routines.ts";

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

/** When the check after the one planned at `planned` is due: one after a missed time, not one per missed time. */
export function nextCheck(planned: number, every: number, now: number): number {
  const next = planned + every;
  return next > now ? next : now + every;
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
 * check works and it says so (D25).
 */
export function afterCheck(
  record: RoutineRecord,
  every: number | null,
  planned: number,
  failure: string | null,
  now: number,
): { record: RoutineRecord; log: LogEntry[]; tell: Tell[] } {
  const base = { at: now, routine: record.name };
  if (failure === null) {
    const next = {
      ...record,
      lastCheck: now,
      failures: 0,
      broken: null,
      nextCheck: every === null ? null : nextCheck(planned, every, now),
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
  const next: RoutineRecord = {
    ...record,
    lastCheck: now,
    failures,
    nextCheck: now + failureWait(failures),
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
        text: `${record.name} broke: its check failed ${failures} times in a row. ${failure}. It checks once an hour now.`,
      },
    ],
  };
}
