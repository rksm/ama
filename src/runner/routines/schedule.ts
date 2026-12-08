// A routine's clock schedule (SCHEDULES.org, "Clock schedules"): the times
// that its `cron:` lines name in its `tz:`, which of them the tick runs
// when it reaches them late, and when a routine's digest time comes.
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
  return inZone(tz, () => nextOf(lines, after));
}

/** The times after `after` and up to `upTo` that the lines name, oldest first, at most `most`. */
export function cronTimes(
  lines: string[],
  tz: string | null,
  after: number,
  upTo: number,
  most: number,
): number[] {
  return inZone(tz, () => {
    const times: number[] = [];
    let t = nextOf(lines, after);
    while (t !== null && t <= upTo && times.length < most) {
      times.push(t);
      t = nextOf(lines, t);
    }
    return times;
  });
}

/**
 * cronNext in the process's zone, which inZone set.
 *
 * lessismore: two times of a line in the same skipped hour, such as
 * `0,30 2 * * *`, run once on the night that clocks go forward. Revisit
 * when a routine has such a line.
 */
function nextOf(lines: string[], after: number): number | null {
  let next: number | null = null;
  for (const line of lines) {
    // Bun moves a time that a clock change skips, such as 02:30, to the
    // next valid minute (F1), but finds it only when it looks from before
    // the skipped hour: from the hour after it, it finds the next day's.
    // So it walks from an hour earlier.
    let t = parse(line, after - 60 * 60_000);
    while (t !== null && t <= after) t = parse(line, t);
    if (t !== null && (next === null || t < next)) next = t;
  }
  return next;
}

const parse = (line: string, after: number) =>
  Bun.cron.parse(line, new Date(after))?.getTime() ?? null;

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

/**
 * The zone that `tz` names, as the tz database writes it, such as
 * America/New_York for america/new_york, or null for none. An offset such
 * as +02:00 is none: Bun.cron.parse reads only names from TZ.
 */
export function zoneOf(tz: string): string | null {
  try {
    const zone = new Intl.DateTimeFormat("en", {
      timeZone: tz,
    }).resolvedOptions().timeZone;
    return /^[+-]/.test(zone) ? null : zone;
  } catch {
    return null;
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
  const skipped: Skipped[] = tooLate.map((t) => ({
    planned: t,
    why: `the cron time ${at(t)} did not run: ${off}, and it passed more than ${span(grace)} ago`,
  }));
  if (rest !== undefined)
    skipped.push({
      planned: rest,
      why: `the cron time ${at(rest)} and any later ones up to ${at(since)} did not run: ${off}, and each passed more than ${span(grace)} ago`,
    });
  for (const t of inGrace)
    skipped.push({
      planned: t,
      why: `the cron time ${at(t)} did not run: the check for ${run === null ? "" : at(run)}, a newer one, ran for it`,
    });
  return { run, skipped };
}

/**
 * When the digest's time `time` (HH:MM) of a routine in the zone `tz` or
 * the machine's falls on the machine's day of `now` (S4), or null when it
 * falls on none, as on a day that a clock change shortens. The earliest
 * when it falls twice.
 */
export function digestAt(
  time: string,
  tz: string | null,
  now: number,
): number | null {
  const zone = tz ?? machineZone();
  const zoned = (t: number) =>
    Temporal.Instant.fromEpochMilliseconds(t).toZonedDateTimeISO(zone);
  const day = Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO(machineZone())
    .startOfDay();
  const start = day.epochMilliseconds;
  const end = day.add({ days: 1 }).startOfDay().epochMilliseconds;
  const plainTime = Temporal.PlainTime.from(time);
  const last = zoned(end - 1).toPlainDate();
  // The routine's dates that the machine's day touches: one, two, or three.
  for (
    let date = zoned(start).toPlainDate();
    Temporal.PlainDate.compare(date, last) <= 0;
    date = date.add({ days: 1 })
  ) {
    const at = date.toZonedDateTime({
      timeZone: zone,
      plainTime,
    }).epochMilliseconds;
    if (at >= start && at < end) return at;
  }
  return null;
}

/**
 * A once routine's deadline in ms: `by`, a date and a time such as
 * "2026-12-12 18:00", in the zone `tz` or the machine's.
 */
export function deadlineOf(by: string, tz: string | null): number {
  return Temporal.PlainDateTime.from(by.replace(" ", "T")).toZonedDateTime(
    tz ?? machineZone(),
  ).epochMilliseconds;
}

/** A time as YYYY-MM-DD HH:MM in the zone `tz` or the machine's. */
export function stamp(t: number, tz: string | null): string {
  return Temporal.Instant.fromEpochMilliseconds(t)
    .toZonedDateTimeISO(tz ?? machineZone())
    .toString()
    .slice(0, 16)
    .replace("T", " ");
}

/** A duration as 2h, 90m, 3d, or 330s. */
function span(ms: number): string {
  for (const [unit, size] of [
    ["d", 86_400_000],
    ["h", 3_600_000],
    ["m", 60_000],
  ] as const)
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  return `${Math.round(ms / 1000)}s`;
}
