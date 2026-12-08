// A routine's clock schedule (SCHEDULES.org, "Clock schedules"): the times
// that its `cron:` lines name in its `tz:`, which of them the tick runs
// when it reaches them late, and the digest's time in a routine's zone.
// Bun.cron.parse reads the cron lines (S1), and Temporal the zones.

import {
  LATE_GRACE,
  NEXT_TIMES,
  type RoutineSettings,
} from "../../view/routines.ts";

/**
 * Runs `fn` with process.env.TZ set to `tz`, or as it is for null:
 * Bun.cron.parse takes its zone from there, at each call (F1).
 *
 * lessismore: the swap holds only while `fn` runs, which must not wait on
 * anything, since all of the process sees the zone. Revisit when
 * Bun.cron.parse takes a zone.
 */
function inZone<T>(tz: string | null, fn: () => T): T {
  if (tz === null) return fn();
  const before = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

/** The first time after `after` that one of the lines names, in the zone `tz` or the machine's, or null for none. */
export function cronNext(
  lines: string[],
  tz: string | null,
  after: number,
): number | null {
  return inZone(tz, () => {
    let next: number | null = null;
    for (const line of lines) {
      const t = Bun.cron.parse(line, new Date(after))?.getTime() ?? null;
      if (t !== null && (next === null || t < next)) next = t;
    }
    return next;
  });
}

/** The times after `after` and up to `upTo` that the lines name, oldest first, at most `most`. */
export function cronTimes(
  lines: string[],
  tz: string | null,
  after: number,
  upTo: number,
  most: number,
): number[] {
  const times: number[] = [];
  let t = cronNext(lines, tz, after);
  while (t !== null && t <= upTo && times.length < most) {
    times.push(t);
    t = cronNext(lines, tz, t);
  }
  return times;
}

/** The next NEXT_TIMES cron times after `now`, for the routine's page. */
export const nextCronTimes = (cron: string[], tz: string | null, now: number) =>
  cronTimes(cron, tz, now, Infinity, NEXT_TIMES);

/** Why a cron line is none that Bun reads, or names no time, or null. */
export function cronLineError(line: string): string | null {
  try {
    if (Bun.cron.parse(line, new Date()) === null)
      return `the cron line "${line}" names no time`;
    return null;
  } catch (err) {
    return `the cron line "${line}": ${(err as Error).message}`;
  }
}

/** Whether `tz` names a time zone, such as Europe/Berlin. */
export function isZone(tz: string): boolean {
  try {
    Temporal.Now.zonedDateTimeISO(tz);
    return true;
  } catch {
    return false;
  }
}

/** The machine's time zone, such as Europe/Berlin. */
export const machineZone = () => Temporal.Now.timeZoneId();

/** The most cron times too late to run that one tick lists one by one; the later ones share one line. */
export const MOST_SKIPPED = 20;

/** A cron time that did not run, and why: a skipped check's line. */
export interface Skipped {
  planned: number;
  why: string;
}

/**
 * Which cron time from `planned` on runs at `now`, and which were missed
 * (S5 to S8). The newest time that the tick reaches within LATE_GRACE, or
 * within `late:`, runs. Each other time since `planned` is a skipped check:
 * the oldest MOST_SKIPPED of those too late one by one, the rest of them as
 * one line. `planned` is the record's nextCheck: the first time that the
 * tick has not looked at, also one inside a pause.
 *
 * lessismore: lists each time in the grace that a newer one ran for, which
 * for `* * * * *` with `late: 1d` is 1,440 lines. Revisit when a routine
 * has such a schedule.
 */
export function cronDue(
  cron: string[],
  clock: Pick<RoutineSettings, "late" | "tz">,
  planned: number,
  now: number,
): { run: number | null; skipped: Skipped[] } {
  const grace = Math.max(LATE_GRACE, clock.late ?? 0);
  const since = Math.max(planned - 1, now - grace - 1);
  const inGrace = cronTimes(cron, clock.tz, since, now, Infinity);
  const run = inGrace.pop() ?? null;
  const tooLate = cronTimes(
    cron,
    clock.tz,
    planned - 1,
    since,
    MOST_SKIPPED + 1,
  );
  const rest = tooLate.length > MOST_SKIPPED ? tooLate.pop() : undefined;
  const at = (t: number) => stamp(t, clock.tz);
  const off =
    "the machine was off, the timer did not run, or the routine was paused";
  const ago = `more than ${clock.late === null ? "5 minutes" : `late: ${span(clock.late)}`} ago`;
  const skipped: Skipped[] = tooLate.map((t) => ({
    planned: t,
    why: `the cron time ${at(t)} did not run: ${off}, and it passed ${ago}`,
  }));
  if (rest !== undefined)
    skipped.push({
      planned: rest,
      why: `the cron times from ${at(rest)} up to ${at(since)} did not run: ${off}, and each passed ${ago}`,
    });
  for (const t of inGrace)
    skipped.push({
      planned: t,
      why: `the cron time ${at(t)} did not run: the check for ${run === null ? "" : at(run)}, a newer one, ran for it`,
    });
  return { run, skipped };
}

/**
 * The machine's clock time, as HH:MM, of the time `time` (HH:MM) of the
 * day of `now` in the zone `tz`, or `time` itself for null (S4): so a
 * routine's digest time compares with the machine's clock.
 */
export function machineClock(
  time: string,
  tz: string | null,
  now: number,
): string {
  if (tz === null) return time;
  const day = Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO(tz)
    .toPlainDate();
  const at = day.toZonedDateTime({
    timeZone: tz,
    plainTime: Temporal.PlainTime.from(time),
  });
  const local = at.toInstant().toZonedDateTimeISO(machineZone());
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(local.hour)}:${pad(local.minute)}`;
}

/** A time as YYYY-MM-DD HH:MM in the zone `tz` or the machine's. */
function stamp(t: number, tz: string | null): string {
  return Temporal.Instant.fromEpochMilliseconds(t)
    .toZonedDateTimeISO(tz ?? machineZone())
    .toString()
    .slice(0, 16)
    .replace("T", " ");
}

/** A duration as 2h, 90m, or 3d. */
function span(ms: number): string {
  const m = ms / 60_000;
  if (m % 1440 === 0) return `${m / 1440}d`;
  if (m % 60 === 0) return `${m / 60}h`;
  return `${m}m`;
}
