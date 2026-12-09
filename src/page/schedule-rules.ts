// A routine's schedule as the page reads, writes, and says it (ROUTINES.org,
// "The pages"): what Robert types, such as "weekdays 7" or "every 15 min
// from 9 to 17", read as ROUTINE.md's every:, cron:, and by:; the segment
// builder's shape of a schedule (schedule-builder.ts); the presets; and a
// schedule in words, with its next due times and how often a day it wakes.
// ROUTINE.md's text stays the one truth: these rules only read and write
// it. No DOM, so its test runs without a page.
//
// lessismore: the page reads and counts times in the browser's zone, while
// a routine's cron lines and by: hold in its tz:, else the machine's. On
// Robert's machines they are the same zone. Revisit when a routine of his
// has a tz: of another zone.

import { type RoutineForm, scheduleText } from "../view/routines.ts";

/** The days of a week in the builder's order, each with cron's number. */
export const DAYS = [
  { name: "Mon", cron: 1 },
  { name: "Tue", cron: 2 },
  { name: "Wed", cron: 3 },
  { name: "Thu", cron: 4 },
  { name: "Fri", cron: 5 },
  { name: "Sat", cron: 6 },
  { name: "Sun", cron: 0 },
] as const;

/** Days at times of day: a flag per day in DAYS' order, and times such as "07:00". A time that he has not given yet is "". */
export interface DayRule {
  days: boolean[];
  times: string[];
}

/** A cron line that is no "days at times", such as one with a step: it stays as typed. */
export interface RawRule {
  raw: string;
}

export type Rule = DayRule | RawRule;

/** The units of a time between checks, by ROUTINE.md's letters. */
export const UNITS = {
  s: "second",
  m: "minute",
  h: "hour",
  d: "day",
} as const;
export type Unit = keyof typeof UNITS;

/** A schedule as the schedule field's text says it. */
export type Plan =
  | { kind: "every"; n: number; unit: Unit }
  | { kind: "days"; rules: Rule[] };

const two = (n: number) => String(n).padStart(2, "0");

const NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** A day of cron's fifth field as its number, 0 for Sunday, or null. */
function dayNumber(text: string): number | null {
  const named = NAMES.indexOf(text.toLowerCase());
  if (named >= 0) return named;
  return /^[0-7]$/.test(text) ? Number(text) % 7 : null;
}

/** The days of cron's fifth field, such as "1-5" or "sat,sun", as flags in DAYS' order, or null for a field with a step or a bad day. */
function daysOf(field: string): boolean[] | null {
  if (field === "*") return DAYS.map(() => true);
  const chosen = new Set<number>();
  for (const part of field.split(",")) {
    const [from, to, more] = part.split("-");
    const first = dayNumber(from ?? "");
    // A range to 7 ends on Sunday, as "5-7".
    const last = to === undefined ? first : to === "7" ? 7 : dayNumber(to);
    if (first === null || last === null || more !== undefined || first > last)
      return null;
    for (let day = first; day <= last; day++) chosen.add(day % 7);
  }
  return DAYS.map((day) => chosen.has(day.cron));
}

/** A cron line as days at times, or null for any other line. */
function dayRule(line: string): DayRule | null {
  const [minute, hours, dom, month, dow, more] = line.split(/\s+/);
  if (dom !== "*" || month !== "*" || dow === undefined || more !== undefined)
    return null;
  if (!/^[0-5]?\d$/.test(minute ?? "")) return null;
  const list = (hours ?? "").split(",");
  if (!list.every((h) => /^([01]?\d|2[0-3])$/.test(h))) return null;
  const days = daysOf(dow);
  if (!days) return null;
  return {
    days,
    times: list.map((h) => `${two(Number(h))}:${two(Number(minute))}`),
  };
}

/**
 * The schedule field's text as a plan: a time such as 2h, or cron lines
 * with ; or a line break between them. Lines of the same days are one rule.
 */
export function planOf(text: string): Plan {
  const [, n, unit] = /^(\d+)([smhd])$/.exec(text.trim()) ?? [];
  if (n && Number(n) > 0)
    return { kind: "every", n: Number(n), unit: unit as Unit };
  const rules: Rule[] = [];
  for (const line of text.split(/[;\n]/).map((l) => l.trim())) {
    if (!line) continue;
    const rule = dayRule(line);
    if (!rule) {
      rules.push({ raw: line });
      continue;
    }
    const same = rules.find(
      (r): r is DayRule => "days" in r && r.days.join() === rule.days.join(),
    );
    if (same) same.times = [...new Set([...same.times, ...rule.times])].sort();
    else rules.push(rule);
  }
  return { kind: "days", rules };
}

/** Whether a rule says something: a day and a time. */
const complete = (rule: DayRule) =>
  rule.days.some(Boolean) && rule.times.some(Boolean);

/** Runs of 3 days or more as a range, between `to`, and the rest one by one. */
function runs<T>(
  days: { on: boolean; as: T }[],
  to: (a: T, b: T) => string,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < days.length; i++) {
    if (!days[i]?.on) continue;
    let end = i;
    while (days[end + 1]?.on) end++;
    const [first, last] = [days[i], days[end]];
    if (end - i >= 2 && first && last) {
      out.push(to(first.as, last.as));
      i = end;
    } else out.push(String(days[i]?.as));
  }
  return out;
}

/** Days, as flags in DAYS' order, as cron's fifth field: "*", "1-5", or "0,6". */
function dowField(days: boolean[]): string {
  if (days.every(Boolean)) return "*";
  // Cron's order of the days: Sunday first.
  const byNumber = DAYS.map((day, i) => ({
    on: days[i] === true,
    as: day.cron,
  })).sort((a, b) => a.as - b.as);
  return runs(byNumber, (a, b) => `${a}-${b}`).join(",");
}

/** The plan as the schedule field's text. A rule without a day or a time says nothing yet, and is left out. */
export function planText(plan: Plan): string {
  if (plan.kind === "every") return `${plan.n}${plan.unit}`;
  const lines: string[] = [];
  for (const rule of plan.rules) {
    if ("raw" in rule) {
      lines.push(rule.raw);
      continue;
    }
    if (!complete(rule)) continue;
    const dow = dowField(rule.days);
    // A cron line has one minute: a line per minute, with its hours.
    const hours = new Map<number, number[]>();
    for (const time of rule.times.filter(Boolean).sort()) {
      const [h, m] = time.split(":").map(Number);
      hours.set(m ?? 0, [...(hours.get(m ?? 0) ?? []), h ?? 0]);
    }
    for (const [minute, list] of hours)
      lines.push(`${minute} ${[...new Set(list)].join(",")} * * ${dow}`);
  }
  return lines.join("; ");
}

/** A list as a person says it: "a", "a and b", "a, b, and c". */
const listed = (items: string[]) =>
  items.length < 3
    ? items.join(" and ")
    : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;

/** A time of day in words: "7am", "6:30pm", "midnight", "noon". */
function timeSays(hour: number, minute: number): string {
  if (minute === 0 && hour === 0) return "midnight";
  if (minute === 0 && hour === 12) return "noon";
  return `${hour % 12 || 12}${minute ? `:${two(minute)}` : ""}${hour < 12 ? "am" : "pm"}`;
}

/** Days in words: "Every day", "Mon to Fri", "Sat and Sun". */
export const daysSay = (days: boolean[]) =>
  days.every(Boolean)
    ? "Every day"
    : listed(
        runs(
          DAYS.map((day, i) => ({ on: days[i] === true, as: day.name })),
          (a, b) => `${a} to ${b}`,
        ),
      );

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** What cron's names for a schedule say. */
const MACROS: Record<string, string> = {
  "@hourly": "Every hour",
  "@daily": "Every day at midnight",
  "@midnight": "Every day at midnight",
  "@weekly": "Sun at midnight",
  "@monthly": "On day 1 of each month at midnight",
  "@yearly": "Every 1 Jan at midnight",
  "@annually": "Every 1 Jan at midnight",
};

const number = (text: string | undefined, max: number): number | null =>
  text !== undefined && /^\d{1,2}$/.test(text) && Number(text) <= max
    ? Number(text)
    : null;

/**
 * When a cron line's minute and hour fields fire, in words: at times of
 * day ("at 7am and noon"), or again and again ("every 15 minutes from 9am
 * to 5:45pm"). Null for fields that these words do not cover.
 */
function timesSay(
  minute: string,
  hour: string,
): { at: string } | { every: string } | null {
  const m = number(minute, 59);
  const step = number(/^\*\/(\d+)$/.exec(minute)?.[1], 59);
  const hours = hour.split(",").map((h) => number(h, 23));
  const [from, to] = (/^(\d+)-(\d+)$/.exec(hour) ?? [])
    .slice(1)
    .map((h) => number(h, 23));
  const hourStep = number(/^\*\/(\d+)$/.exec(hour)?.[1], 23);
  if (m !== null && hours.every((h) => h !== null))
    return {
      at: `at ${listed((hours as number[]).map((h) => timeSays(h, m)))}`,
    };
  // How a minute field repeats within an hour, and its last minute there.
  const within =
    minute === "*"
      ? { says: "every minute", last: 59 }
      : step
        ? { says: `every ${step} minutes`, last: 59 - (59 % step) }
        : m !== null
          ? { says: m ? `every hour at ${m} past` : "every hour", last: m }
          : null;
  if (!within) return null;
  if (hour === "*") return { every: within.says };
  if (m !== null && hourStep)
    return { every: `every ${hourStep} hours${m ? ` at ${m} past` : ""}` };
  if (from != null && to != null && from < to)
    return {
      every: `${within.says} from ${timeSays(from, m ?? 0)} to ${timeSays(to, within.last)}`,
    };
  return null;
}

/**
 * A cron line in words, such as "Every day at 7am" for "0 7 * * *" and
 * "Every minute" for "* * * * *", or null for a line that these words do
 * not cover, which then shows as typed.
 */
export function cronSays(line: string): string | null {
  const macro = MACROS[line.trim().toLowerCase()];
  if (macro) return macro;
  const [minute, hour, dom, month, dow, more] = line.trim().split(/\s+/);
  if (!minute || !hour || !dom || !month || !dow || more !== undefined)
    return null;
  const times = timesSay(minute, hour);
  if (!times) return null;
  const monthDays = dom.split(",").map((d) => number(d, 31));
  const monthIndex =
    number(month, 12) ??
    (MONTHS.findIndex((name) => name.toLowerCase() === month.toLowerCase()) +
      1 ||
      null);
  // The days: of the week, of each month, of one month, or all.
  let days: string | null = null;
  if (dom === "*" && month === "*") {
    const week = daysOf(dow);
    days = week && daysSay(week);
  } else if (dow === "*" && monthDays.every((d) => d !== null && d > 0)) {
    const list = listed(monthDays.map(String));
    if (month === "*")
      days = `On day${monthDays.length > 1 ? "s" : ""} ${list} of each month`;
    else if (monthIndex) days = `Every ${list} ${MONTHS[monthIndex - 1]}`;
  }
  if (days === null) return null;
  if ("at" in times) return `${days} ${times.at}`;
  const again = `${times.every.charAt(0).toUpperCase()}${times.every.slice(1)}`;
  return days === "Every day"
    ? again
    : `${again}, ${days.replace(/^(On|Every) /, (w) => w.toLowerCase())}`;
}

/**
 * The plan in words, such as "Mon to Fri at 7am; Sat and Sun at 9:30am.",
 * or "" while it says nothing. A line without words shows as typed.
 */
export function planSays(plan: Plan): string {
  if (plan.kind === "every")
    return `Every ${plan.n === 1 ? "" : `${plan.n} `}${UNITS[plan.unit]}${plan.n === 1 ? "" : "s"}, counted from the last check.`;
  const parts = plan.rules.flatMap((rule) => {
    if ("raw" in rule) return [cronSays(rule.raw) ?? rule.raw];
    if (!complete(rule)) return [];
    const times = rule.times
      .filter(Boolean)
      .sort()
      .map((time) => {
        const [h, m] = time.split(":").map(Number);
        return timeSays(h ?? 0, m ?? 0);
      });
    return [`${daysSay(rule.days)} at ${listed(times)}`];
  });
  return parts.length ? `${parts.join("; ")}.` : "";
}

/** The schedule field's text in words (planSays). */
export const scheduleSays = (text: string): string => planSays(planOf(text));

// ---------------------------------------------------------------------------
// A schedule's value, its words, its due times, and its count a day

/** A schedule as ROUTINE.md holds it: a time between checks, cron lines, or neither, and a once routine's deadline. */
export type ScheduleValue = Pick<RoutineForm, "every" | "cron" | "by">;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const UNIT_MS: Record<Unit, number> = {
  s: 1000,
  m: MINUTE,
  h: 60 * MINUTE,
  d: DAY,
};

/** A time between checks, such as 5m, in ms, or null for none. */
function everyMs(every: string): number | null {
  const [, n, unit] = /^(\d+)([smhd])$/.exec(every.trim()) ?? [];
  const ms = Number(n) * UNIT_MS[unit as Unit];
  return ms > 0 ? ms : null;
}

/** How often a time between runs, such as 1h, is due in a day, or null for cron lines (perDay counts those). */
export function dueEachDay(schedule: string): number | null {
  const ms = everyMs(schedule);
  return ms === null ? null : Math.ceil(DAY / ms);
}

/** A deadline, such as "2026-12-12 18:00", as a time in the browser's zone, or null. */
function byTime(by: string): Date | null {
  const [, y, mo, d, h, m] =
    /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)$/.exec(by.trim()) ?? [];
  if (!y) return null;
  return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(m));
}

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** A time as its day and clock, such as "Fri 11 Dec 18:00". */
function dayAndClock(t: Date): string {
  return `${WEEKDAY_NAMES[t.getDay()]} ${t.getDate()} ${MONTHS[t.getMonth()]} ${two(t.getHours())}:${two(t.getMinutes())}`;
}

/** A time as a deadline: "2026-12-12 18:00". */
const byText = (t: Date) =>
  `${t.getFullYear()}-${two(t.getMonth() + 1)}-${two(t.getDate())} ${two(t.getHours())}:${two(t.getMinutes())}`;

/**
 * A schedule in words, such as "Mon to Fri at 7am.", "Every 5 minutes,
 * counted from the last check, until a run that is not quiet, by Fri 11 Dec
 * 18:00.", or "Once, at Fri 11 Dec 18:00." for a reminder; "" for none.
 */
export function scheduleWords(value: ScheduleValue): string {
  const says =
    value.every !== null || value.cron.length
      ? scheduleSays(scheduleText(value)).replace(/\.$/, "")
      : "";
  const by = value.by === null ? null : byTime(value.by);
  const deadline = by ? dayAndClock(by) : value.by;
  if (deadline === null) return says && `${says}.`;
  return says
    ? `${says}, until a run that is not quiet, by ${deadline}.`
    : `Once, at ${deadline}.`;
}

/**
 * The next `n` times after `from` that a schedule is due, up to its
 * deadline: a time between checks counts from `from`, as from the last
 * check; a once routine is also due at its deadline, as the tick runs it
 * last. None for a line that does not read.
 */
export function dueTimes(value: ScheduleValue, from: Date, n: number): Date[] {
  const by = value.by === null ? null : byTime(value.by);
  const end = by?.getTime() ?? Infinity;
  const after = from.getTime();
  const times: number[] = [];
  const ms = value.every === null ? null : everyMs(value.every);
  const lines = value.cron.map(parseCron);
  if (ms !== null) for (let k = 1; k <= n; k++) times.push(after + k * ms);
  else if (value.cron.length) {
    const crons = lines.filter((c): c is Cron => typeof c !== "string");
    if (crons.length < lines.length) return [];
    let t = after;
    while (times.length < n) {
      const next = Math.min(...crons.map((c) => cronNext(c, t) ?? Infinity));
      if (next === Infinity || next > end) break;
      times.push(next);
      t = next;
    }
  }
  const due = times.filter((t) => t <= end);
  // The deadline wakes a last run, if no run ended the routine before (the tick).
  if (by && end > after && !due.includes(end)) due.push(end);
  return due.slice(0, n).map((t) => new Date(t));
}

/**
 * How many times a schedule wakes in a day, as the machine counts it
 * against runs-per-day (busiestDay in src/runner/routines/files.ts): the
 * most due times in one of the 7 spans of 24 hours after `from`. Null for
 * a reminder, no schedule, or a line that does not read.
 */
export function perDay(value: ScheduleValue, from = new Date()): number | null {
  if (value.every !== null) return dueEachDay(value.every);
  if (!value.cron.length) return null;
  const crons = value.cron.map(parseCron);
  if (crons.some((c) => typeof c === "string")) return null;
  // The due times of the days that the 7 spans touch: 9 at most, as a
  // day of a change to summer time has 23 hours.
  const times = new Set<number>();
  for (let i = 0; i <= 8; i++) {
    const day = new Date(
      from.getFullYear(),
      from.getMonth(),
      from.getDate() + i,
    );
    for (const c of crons as Cron[])
      if (onDay(c, day))
        for (const h of c.hours)
          for (const m of c.minutes)
            times.add(
              new Date(
                day.getFullYear(),
                day.getMonth(),
                day.getDate(),
                h,
                m,
              ).getTime(),
            );
  }
  let most = 0;
  for (let d = 0; d < 7; d++) {
    const start = from.getTime() + d * DAY;
    let n = 0;
    for (const t of times) if (t > start && t <= start + DAY) n++;
    most = Math.max(most, n);
  }
  return most;
}

// ---------------------------------------------------------------------------
// Cron lines, as the page reads them
//
// The machine reads cron lines with Bun.cron.parse (src/runner/routines/
// schedule.ts), which the page lacks. These rules follow it closely enough
// to count and list due times, and to say why a line does not read; the
// machine still checks each line when the routine saves.

/** A cron line's times: the minutes and hours it names, and its days, null for "*". */
export interface Cron {
  minutes: number[];
  hours: number[];
  dom: Set<number> | null;
  month: Set<number> | null;
  dow: Set<number> | null;
}

/** The lines that cron's names stand for. */
const MACRO_LINES: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

// The machine's cron (Bun.cron) also takes the names in full, as Monday.
const FIELDS = [
  { name: "minute", lo: 0, hi: 59, names: null, full: null },
  { name: "hour", lo: 0, hi: 23, names: null, full: null },
  { name: "day of the month", lo: 1, hi: 31, names: null, full: null },
  {
    name: "month",
    lo: 1,
    hi: 12,
    names: MONTHS.map((m) => m.toLowerCase()),
    full: [
      "january",
      "february",
      "march",
      "april",
      "may",
      "june",
      "july",
      "august",
      "september",
      "october",
      "november",
      "december",
    ],
  },
  // 7 is Sunday too.
  {
    name: "weekday",
    lo: 0,
    hi: 7,
    names: NAMES,
    full: [
      "sunday",
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
    ],
  },
] as const;

/** One field of a cron line as the numbers it names, or why it does not read. */
function cronField(text: string, at: number): Set<number> | string {
  const f = FIELDS[at] as (typeof FIELDS)[number];
  const value = (word: string): number => {
    if (/^\d+$/.test(word)) return Number(word);
    const w = word.toLowerCase();
    const named =
      f.names?.findIndex((name, i) => w === name || w === f.full?.[i]) ?? -1;
    return named < 0 ? Number.NaN : named + (f.lo === 1 ? 1 : 0);
  };
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const [, range = "", from = "", to, step] =
      /^(\*|([a-z\d]+)(?:-([a-z\d]+))?)(?:\/(\d+))?$/i.exec(part) ?? [];
    const first = range === "*" ? f.lo : value(from);
    const last =
      range === "*" ? f.hi : to !== undefined ? value(to) : step ? f.hi : first;
    const by = step ? Number(step) : 1;
    if (!range || !(first >= f.lo && last <= f.hi && first <= last && by >= 1))
      return `its ${f.name} "${text}" does not read`;
    for (let v = first; v <= last; v += by) out.add(at === 4 ? v % 7 : v);
  }
  return out;
}

/** A cron line's times, or why it does not read. */
export function parseCron(line: string): Cron | string {
  const text = MACRO_LINES[line.trim().toLowerCase()] ?? line.trim();
  const fields = text.split(/\s+/);
  if (fields.length !== 5)
    return `"${line.trim()}" is no cron line: it takes 5 fields, minute hour day month weekday, as 0 7 * * 1-5`;
  const sets: Set<number>[] = [];
  for (const [i, field] of fields.entries()) {
    const set = cronField(field, i);
    if (typeof set === "string")
      return `The cron line "${line.trim()}": ${set}`;
    sets.push(set);
  }
  const sorted = (set: Set<number> | undefined) =>
    [...(set ?? [])].sort((a, b) => a - b);
  const star = (i: number) => (fields[i] === "*" ? null : (sets[i] ?? null));
  return {
    minutes: sorted(sets[0]),
    hours: sorted(sets[1]),
    dom: star(2),
    month: star(3),
    dow: star(4),
  };
}

/** Whether a cron line names a day: with days of the month and of the week both given, either one does, as cron has it. */
function onDay(c: Cron, day: Date): boolean {
  if (c.month && !c.month.has(day.getMonth() + 1)) return false;
  const dom = c.dom?.has(day.getDate());
  const dow = c.dow?.has(day.getDay());
  if (c.dom && c.dow) return dom === true || dow === true;
  return dom !== false && dow !== false;
}

/** A line's first time after `after`, looking up to 5 years ahead, or null. */
function cronNext(c: Cron, after: number): number | null {
  const start = new Date(after);
  for (let i = 0; i < 5 * 366; i++) {
    const day = new Date(
      start.getFullYear(),
      start.getMonth(),
      start.getDate() + i,
    );
    if (!onDay(c, day)) continue;
    for (const h of c.hours)
      for (const m of c.minutes) {
        const t = new Date(
          day.getFullYear(),
          day.getMonth(),
          day.getDate(),
          h,
          m,
        ).getTime();
        if (t > after) return t;
      }
  }
  return null;
}

// ---------------------------------------------------------------------------
// The builder's shape of a schedule

/** A time of day as its two segments hold it, as typed: a half-typed "7" stays "7". */
export interface Clock {
  h: string;
  m: string;
}

/** A day set and its times. */
export interface TimesSet {
  days: boolean[];
  times: Clock[];
}

/**
 * A schedule as the segment builder holds it (schedule-builder.ts): times
 * of day on sets of days, a time between checks (only between two times or
 * on some days, it is a cron line), or cron lines as typed. Its numbers
 * stay text, so that what he typed stays while it does not read yet.
 */
export type ScheduleDraft =
  | { kind: "times"; sets: TimesSet[] }
  | {
      kind: "every";
      n: string;
      unit: Unit;
      window: { from: Clock; to: Clock } | null;
      days: boolean[];
    }
  | { kind: "cron"; text: string };

/**
 * Why a draft does not read, and where: the segment, as the builder names
 * it, such as "t0.1" for set 0's second time, "days0", "n", "from", or
 * "cron".
 */
export interface DraftError {
  error: string;
  at: string;
}

export const ALL_DAYS = (): boolean[] => DAYS.map(() => true);
/** Mon to Fri, in DAYS' order. */
export const WEEKDAYS = (): boolean[] => DAYS.map((_, i) => i < 5);
export const WEEKENDS = (): boolean[] => DAYS.map((_, i) => i >= 5);

/** A clock's hour and minute, or null while it does not read. An hour up to `top`: 24 ends a window at midnight. */
function clockOf(c: Clock, top = 23): { h: number; m: number } | null {
  if (!/^\d{1,2}$/.test(c.h.trim()) || !/^\d{1,2}$/.test(c.m.trim()))
    return null;
  const [h, m] = [Number(c.h), Number(c.m)];
  return h > top || m > 59 || (h === 24 && m > 0) ? null : { h, m };
}

/** A clock as he would type it: "7:30". */
const clockText = (c: Clock) => `${c.h}:${c.m}`;

/** A draft as ROUTINE.md's every: or cron:, with the deadline `by`, or why it does not read. */
export function draftValue(
  draft: ScheduleDraft,
  by: string | null,
): { value: ScheduleValue } | DraftError {
  const bad = (error: string, at: string): DraftError => ({ error, at });
  const cron = (lines: string[]) => ({
    value: { every: null, cron: lines, by },
  });
  if (draft.kind === "cron") {
    const lines = draft.text
      .split(/[;\n]/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length)
      return bad(
        "Write a cron line: minute hour day month weekday, as 0 7 * * 1-5",
        "cron",
      );
    for (const line of lines) {
      const read = parseCron(line);
      if (typeof read === "string") return bad(read, "cron");
    }
    return cron(lines);
  }
  if (draft.kind === "times") {
    const rules: DayRule[] = [];
    for (const [si, set] of draft.sets.entries()) {
      if (!set.days.some(Boolean)) return bad("Pick a day", `days${si}`);
      if (!set.times.length) return bad("Add a time", `add${si}`);
      const times: string[] = [];
      for (const [ti, time] of set.times.entries()) {
        const c = clockOf(time);
        if (!c)
          return bad(
            `I can't read ${clockText(time)} as a time of day yet`,
            `t${si}.${ti}`,
          );
        times.push(`${two(c.h)}:${two(c.m)}`);
      }
      rules.push({ days: set.days, times });
    }
    if (!rules.length) return bad("Add a time", "addset");
    // Two sets with the same days and times write one line.
    return cron([...new Set(planText({ kind: "days", rules }).split("; "))]);
  }
  const n = Number(draft.n);
  if (!/^\d+$/.test(draft.n.trim()) || n < 1)
    return bad(`I can't read "${draft.n}" as a number yet`, "n");
  if (!draft.window && draft.days.every(Boolean))
    return { value: { every: `${n}${draft.unit}`, cron: [], by } };
  if (draft.unit === "s" || draft.unit === "d")
    return bad(
      `Every few ${UNITS[draft.unit]}s takes no window or days: pick minutes or hours`,
      "unit",
    );
  if (!draft.days.some(Boolean)) return bad("Pick a day", "days");
  let [from, last] = [0, 23];
  if (draft.window) {
    const start = clockOf(draft.window.from);
    const end = clockOf(draft.window.to, 24);
    if (!start)
      return bad(
        `I can't read ${clockText(draft.window.from)} as a time of day yet`,
        "from",
      );
    if (!end)
      return bad(
        `I can't read ${clockText(draft.window.to)} as a time of day yet`,
        "to",
      );
    if (start.m || end.m)
      return bad(
        "The window starts and ends on the hour, as 09:00 to 17:00; a cron line takes other times",
        start.m ? "from" : "to",
      );
    if (end.h <= start.h) return bad("The window ends before it starts", "to");
    [from, last] = [start.h, end.h - 1];
  }
  const hours =
    from === 0 && last === 23
      ? "*"
      : from === last
        ? `${from}`
        : `${from}-${last}`;
  const dow = dowField(draft.days);
  if (draft.unit === "m") {
    if (n > 60 || 60 % n)
      return bad(
        `Every ${n} minutes with a window or days needs a step that divides the hour, as 5, 10, 15, 20, or 30`,
        "n",
      );
    const minute = n === 1 ? "*" : n === 60 ? "0" : `*/${n}`;
    return cron([`${minute} ${hours} * * ${dow}`]);
  }
  if (24 % n)
    return bad(
      `Every ${n} hours with a window or days needs a step that divides the day, as 2, 3, 4, 6, 8, or 12`,
      "n",
    );
  // A step in a window lists its hours, which read in words.
  const stepped =
    n === 1
      ? hours
      : hours === "*"
        ? `*/${n}`
        : Array.from({ length: Math.floor((last - from) / n) + 1 }, (_, k) =>
            String(from + k * n),
          ).join(",");
  return cron([`0 ${stepped} * * ${dow}`]);
}

/** A time between checks as the builder's segments, or null for none. */
function everyDraft(every: string): ScheduleDraft | null {
  const [, n, unit] = /^(\d+)([smhd])$/.exec(every.trim()) ?? [];
  return n
    ? { kind: "every", n, unit: unit as Unit, window: null, days: ALL_DAYS() }
    : null;
}

/** A cron line that draftValue writes for a time between checks on some days or hours, as the builder's segments, or null. */
function everyLineDraft(line: string): ScheduleDraft | null {
  const draft = everyLineShape(line);
  // A line that the segments would write otherwise, as */7 9-16 * * 1-5
  // (no step that divides the hour) or one with a sixth field, stays a
  // cron line.
  const back = draft && draftValue(draft, null);
  return back && "value" in back && back.value.cron.join("; ") === line
    ? draft
    : null;
}

/** The segments that a cron line of a time between checks looks like, or null. */
function everyLineShape(line: string): ScheduleDraft | null {
  const [minute = "", hour = "", dom, month, dow = ""] = line.split(/\s+/);
  const days = dom === "*" && month === "*" ? daysOf(dow) : null;
  if (!days) return null;
  const step = /^\*\/(\d+)$/.exec(minute)?.[1];
  const range = /^(\d+)(?:-(\d+))?$/.exec(hour);
  const window = range
    ? {
        from: { h: two(Number(range[1])), m: "00" },
        to: { h: two(Number(range[2] ?? range[1]) + 1), m: "00" },
      }
    : null;
  const hourStep = /^\*\/(\d+)$/.exec(hour)?.[1];
  // Without a window or days, the builder writes every:, which counts
  // from the last check: such a line stays a cron line.
  if (!window && days.every(Boolean)) return null;
  if ((step || minute === "*") && (hour === "*" || range))
    return { kind: "every", n: step ?? "1", unit: "m", window, days };
  if (minute === "0" && (hourStep || hour === "*" || range))
    return {
      kind: "every",
      n: hourStep ?? "1",
      unit: "h",
      window: hourStep ? null : window,
      days,
    };
  return null;
}

/**
 * A schedule as the builder's segments: a time between checks, the times
 * of day of cron lines that are days at times, a line of a time between
 * checks on some days, or else the lines as cron text. No schedule starts
 * as weekdays at 07:00.
 */
export function draftOf(value: ScheduleValue): ScheduleDraft {
  if (value.every !== null)
    return everyDraft(value.every) ?? { kind: "cron", text: value.every };
  if (!value.cron.length)
    return {
      kind: "times",
      sets: [{ days: WEEKDAYS(), times: [{ h: "07", m: "00" }] }],
    };
  const plan = planOf(value.cron.join("; "));
  const rules = plan.kind === "days" ? plan.rules : [];
  if (rules.every((r): r is DayRule => "days" in r))
    return {
      kind: "times",
      sets: rules.map((r) => ({
        days: r.days,
        times: r.times.map((t) => {
          const [h = "", m = ""] = t.split(":");
          return { h, m };
        }),
      })),
    };
  const [only] = value.cron;
  return (
    (value.cron.length === 1 && only && everyLineDraft(only)) || {
      kind: "cron",
      text: value.cron.join("; "),
    }
  );
}

// ---------------------------------------------------------------------------
// What he types, read as a schedule or a deadline

const FULL_DAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

/** A day's name, such as "mon", "tues", or "fridays", as cron's number, or null. */
function dayName(word: string): number | null {
  const w = word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word;
  if (w.length < 3) return null;
  const i = FULL_DAYS.findIndex((d) => d.startsWith(w));
  return i < 0 ? null : i;
}

/** Days from cron's number `a` to `b`, round the week's end, as flags in DAYS' order. */
function dayRange(a: number, b: number): boolean[] {
  const on = new Set<number>();
  for (let d = a; ; d = (d + 1) % 7) {
    on.add(d);
    if (d === b) break;
  }
  return DAYS.map((day) => on.has(day.cron));
}

/** A word of days, such as "weekdays", "daily", "mon", or "mon-fri", as flags in DAYS' order, or null. */
function dayWord(word: string): boolean[] | null {
  if (word === "daily") return ALL_DAYS();
  if (/^(week|work)days?$/.test(word)) return WEEKDAYS();
  if (/^weekends?$/.test(word)) return WEEKENDS();
  const [a = "", b, more] = word.split(/[-–]/);
  const first = dayName(a);
  const last = b === undefined ? first : dayName(b);
  if (first === null || last === null || more !== undefined) return null;
  return dayRange(first, last);
}

/** A time of day, such as "7", "07", "7:30", "0730", "7am", "6:30pm", or "noon", as a clock, or null. */
function timeWord(word: string): Clock | null {
  if (word === "noon") return { h: "12", m: "00" };
  if (word === "midnight") return { h: "00", m: "00" };
  const [, hour, minute = "0", half] =
    /^(\d{1,2})(?:[:.h]?(\d\d))?(am|pm)?$/.exec(word) ?? [];
  if (hour === undefined) return null;
  let h = Number(hour);
  if (half && (h < 1 || h > 12)) return null;
  if (half === "pm" && h < 12) h += 12;
  if (half === "am" && h === 12) h = 0;
  return h > 23 || Number(minute) > 59
    ? null
    : { h: two(h), m: two(Number(minute)) };
}

/** Words that join others and say nothing by themselves. */
const FILLERS = new Set([
  "at",
  "on",
  "and",
  "every",
  "each",
  "&",
  "from",
  "between",
]);

const sayDays = (days: boolean[]) =>
  days.every(Boolean) ? "every day" : daysSay(days);

/** One part of what he typed, in words, as the builder's draft, or why it does not read. */
function readWords(text: string): ScheduleDraft | { error: string } {
  const s = ` ${text} `
    .replace(/,/g, " ")
    .replace(/(\d)\s+(am|pm)\b/g, "$1$2")
    // A window such as 9-17 reads as 9 to 17; a day range stays one word.
    .replace(/(\d(?:am|pm)?)\s*[-–]\s*(\d)/g, "$1 to $2")
    .replace(/ (?:every|each) day /g, " daily ")
    .replace(/ hourly /g, " every 1 h ")
    .replace(/ every (second|minute|hour) /g, " every 1 $1 ")
    .replace(/\s+/g, " ");
  const unknown = (word: string) => ({
    error: `I can't read "${word}" yet: try weekdays 7, 9 12 19, every 15 min, 2h, or a cron line`,
  });
  const words = (rest: string) => rest.trim().split(" ").filter(Boolean);
  // A day range with "to", as "mon to fri", is one word.
  const joined = (list: string[]) => {
    const out: string[] = [];
    for (let i = 0; i < list.length; i++) {
      const [a = "", to, b = ""] = list.slice(i, i + 3);
      if (to === "to" && dayName(a) !== null && dayName(b) !== null) {
        out.push(`${a}-${b}`);
        i += 2;
      } else out.push(a);
    }
    return out;
  };

  const interval =
    / (?:every )?(\d+) ?(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?) /.exec(
      s,
    );
  if (interval) {
    const [found = "", n = "", unit = ""] = interval;
    const list = joined(words(s.replace(found, " ")));
    let days: boolean[] | null = null;
    let window: { from: Clock; to: Clock } | null = null;
    for (let i = 0; i < list.length; i++) {
      const word = list[i] ?? "";
      if (FILLERS.has(word)) continue;
      const d = dayWord(word);
      if (d) {
        days = days ? days.map((on, k) => on || d[k] === true) : d;
        continue;
      }
      const [to = "", end = ""] = list.slice(i + 1, i + 3);
      const from = timeWord(word);
      // A window may end at 24, as midnight does.
      const until = /^24(?::00)?$/.test(end)
        ? { h: "00", m: "00" }
        : timeWord(end);
      if (from && until && /^(to|and|until|till)$/.test(to)) {
        if (window)
          return {
            error:
              "A time between runs takes one window: put ; between two, as every 15 min 9-12; every 15 min 14-17",
          };
        // A window that ends at midnight ends at 24.
        window = {
          from,
          to:
            until.h === "00" && until.m === "00" ? { h: "24", m: "00" } : until,
        };
        i += 2;
        continue;
      }
      return unknown(word);
    }
    return {
      kind: "every",
      n,
      unit: unit[0] as Unit,
      window,
      days: days ?? ALL_DAYS(),
    };
  }

  const sets: TimesSet[] = [];
  let set: { days: boolean[] | null; times: Clock[] } = {
    days: null,
    times: [],
  };
  const close = () => {
    if (set.times.length)
      sets.push({ days: set.days ?? ALL_DAYS(), times: set.times });
  };
  // Days after times start a set of their own, as "weekdays 7 weekends 9",
  // unless they go on a list of days, as "7 on mon wed fri". A set whose
  // days came after its times ends with them, so a time after them starts
  // the next set, as "7 on weekdays and 9 on weekends".
  let lastWasDay = false;
  let daysAfterTimes = false;
  for (const word of joined(words(s))) {
    if (FILLERS.has(word)) continue;
    const d = dayWord(word);
    if (d) {
      if (set.times.length && set.days && !lastWasDay) {
        close();
        set = { days: d, times: [] };
      } else {
        if (set.times.length && !set.days) daysAfterTimes = true;
        set.days = set.days ? set.days.map((on, k) => on || d[k] === true) : d;
      }
      lastWasDay = true;
      continue;
    }
    lastWasDay = false;
    const time = timeWord(word);
    if (!time) return unknown(word);
    if (daysAfterTimes) {
      close();
      set = { days: null, times: [] };
      daysAfterTimes = false;
    }
    set.times.push(time);
  }
  if (!set.times.length && set.days)
    return {
      error: `At what time, ${sayDays(set.days)}? Add one, as in weekdays 7`,
    };
  close();
  return sets.length ? { kind: "times", sets } : unknown(text);
}

/** One part of what he typed, between ;, as cron lines or a time between checks, or why it does not read. */
function readPart(part: string): ScheduleValue | { error: string } {
  const fields = part.split(/\s+/);
  // Five fields with a * or a /, or that read as cron, are a cron line, as
  // 0 9 1 1 1; five times of day, as 7 9 12 15 18, are none.
  const asCron =
    part.startsWith("@") ||
    (fields.length === 5 &&
      (fields.some((f) => /[*/]/.test(f)) ||
        typeof parseCron(part) !== "string"));
  const read = asCron
    ? draftValue({ kind: "cron", text: part }, null)
    : (() => {
        const draft = readWords(part.toLowerCase());
        return "error" in draft ? draft : draftValue(draft, null);
      })();
  return "error" in read ? { error: read.error } : read.value;
}

/**
 * What he typed as a schedule, with its words, or why it does not read:
 * times of day ("7", "7:30", "6:30pm", "9 12 19"), on days ("weekdays 7",
 * "weekdays at 7:30 and 18", "mon wed fri 18", "daily at 9"), a time
 * between checks ("hourly", "every 5 min", "5m", "2h"), between two times
 * or on days ("every 15 min from 9 to 17 on weekdays"), cron lines ("@daily",
 * "0 7 * * 1-5"), parts with ; between them, a deadline ("every 10 min
 * until fri 18:00"), and a reminder ("once fri 18:00").
 */
export function readSchedule(
  text: string,
  now: Date,
): { value: ScheduleValue; words: string } | { error: string } {
  // Words read in lower case; a cron line keeps its case, as MON-FRI.
  const t = text.trim();
  const done = (value: ScheduleValue) => ({
    value,
    words: scheduleWords(value),
  });
  const once = /^once\b(?:\s+(?:at|on))?\s*(.*)$/i.exec(t);
  if (once) {
    const by = readDeadline(once[1] ?? "", now);
    return "error" in by ? by : done({ every: null, cron: [], by: by.by });
  }
  // A deadline after the last "until" or "by"; "from 9 until 17" is a window.
  const until = /^(.*)\s+(?:until|till|by)\s+(.+)$/i.exec(t);
  const deadline = until && readDeadline(until[2] ?? "", now);
  const read = readParts(deadline && "by" in deadline ? (until?.[1] ?? "") : t);
  // When neither reads, an "until" right after "from 9" ends a window, as
  // from 9 until 17:30, and the window's error says more.
  if ("error" in read)
    return deadline &&
      "error" in deadline &&
      !/\bfrom\s+\S+$/i.test(until?.[1] ?? "")
      ? deadline
      : read;
  return done({
    ...read,
    by: deadline && "by" in deadline ? deadline.by : null,
  });
}

/** Parts with ; between them as one schedule: cron lines, or one time between checks. */
function readParts(
  text: string,
): Pick<ScheduleValue, "every" | "cron"> | { error: string } {
  const parts = text.split(/\s*;\s*/).filter(Boolean);
  if (!parts.length)
    return {
      error:
        "Say when it runs, as weekdays 7, every 15 min, 2h, or a cron line",
    };
  const read: ScheduleValue[] = [];
  for (const part of parts) {
    const one = readPart(part);
    if ("error" in one) return one;
    read.push(one);
  }
  const [first] = read;
  if (read.length === 1 && first)
    return { every: first.every, cron: first.cron };
  if (read.some((r) => r.every !== null))
    return {
      error:
        "A time between checks takes no other parts: write it as a cron line, as */15 * * * *",
    };
  return { every: null, cron: read.flatMap((r) => r.cron) };
}

/**
 * What he typed as a once routine's deadline, in the browser's zone, with
 * its words, or why it does not read: "fri 18:00", "tomorrow 9", "today
 * 18", "2026-12-12 18:00", "12 dec 18:00", "dec 12 6pm", or "in 2h". A day
 * without a time is at 09:00.
 */
export function readDeadline(
  text: string,
  now: Date,
): { by: string; words: string } | { error: string } {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/(\d)\s+(am|pm)\b/g, "$1$2")
    .replace(/,/g, " ")
    .replace(/^(?:on|at|by)\s+/, "")
    .replace(/\s+at\s+/, " ")
    .replace(/\s+/g, " ");
  const hint = "as fri 18:00, tomorrow 9, or 12 dec 18:00";
  if (!t) return { error: `Give a day and a time, ${hint}` };
  const found = (at: Date) => {
    if (at.getTime() <= now.getTime())
      return { error: `${dayAndClock(at)} has passed` };
    return { by: byText(at), words: dayAndClock(at) };
  };
  const later = /^in (\d+) ?(m|mins?|minutes?|h|hrs?|hours?|d|days?)$/.exec(t);
  if (later) {
    const at = new Date(
      now.getTime() + Number(later[1]) * UNIT_MS[later[2]?.[0] as Unit],
    );
    at.setSeconds(0, 0);
    return found(at);
  }
  // The day, and the rest for the time.
  let day: Date | null = null;
  let rest = "";
  let weekday = false;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const month = (word: string) =>
    MONTHS.findIndex(
      (m) =>
        word.length >= 3 &&
        m.toLowerCase().startsWith(word.slice(0, 3)) &&
        /^[a-z]+\.?$/.test(word),
    );
  const date = (y: number, m: number, d: number) => {
    const at = new Date(y, m, d);
    return at.getDate() === d && at.getMonth() === m ? at : null;
  };
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ t](.+))?$/.exec(t);
  const dayMonth = /^(\d{1,2})\.? ([a-z]+\.?)(?: (\d{4}))?(?: (.+))?$/.exec(t);
  const monthDay = /^([a-z]+\.?) (\d{1,2})(?: (\d{4}))?(?: (.+))?$/.exec(t);
  const [first = "", ...others] = t.split(" ");
  if (iso) {
    day = date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    rest = iso[4] ?? "";
  } else if (dayMonth && month(dayMonth[2] ?? "") >= 0) {
    const m = month(dayMonth[2] ?? "");
    const d = Number(dayMonth[1]);
    const y = dayMonth[3] ? Number(dayMonth[3]) : now.getFullYear();
    day = date(y, m, d);
    // A day of this year that passed is next year's.
    if (day && !dayMonth[3] && day < today) day = date(y + 1, m, d);
    rest = dayMonth[4] ?? "";
  } else if (monthDay && month(monthDay[1] ?? "") >= 0) {
    const m = month(monthDay[1] ?? "");
    const d = Number(monthDay[2]);
    const y = monthDay[3] ? Number(monthDay[3]) : now.getFullYear();
    day = date(y, m, d);
    if (day && !monthDay[3] && day < today) day = date(y + 1, m, d);
    rest = monthDay[4] ?? "";
  } else if (first === "today" || first === "tonight" || first === "tomorrow") {
    day = new Date(today);
    if (first === "tomorrow") day.setDate(day.getDate() + 1);
    rest = others.join(" ") || (first === "tonight" ? "20:00" : "");
  } else if (dayName(first) !== null) {
    weekday = true;
    day = new Date(today);
    day.setDate(
      day.getDate() + (((dayName(first) ?? 0) - today.getDay() + 7) % 7),
    );
    rest = others.join(" ");
  }
  if (!day)
    return {
      error: `I can't read "${text.trim()}" as a day yet: write it ${hint}`,
    };
  const clock = rest ? timeWord(rest) : { h: "09", m: "00" };
  if (!clock) return { error: `I can't read "${rest}" as a time of day yet` };
  const at = new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    Number(clock.h),
    Number(clock.m),
  );
  // A day of the week whose time passed today is next week's.
  if (weekday && at <= now) at.setDate(at.getDate() + 7);
  return found(at);
}

// ---------------------------------------------------------------------------
// The presets

const at = (...lines: string[]): ScheduleValue => ({
  every: null,
  cron: lines,
  by: null,
});
const every = (time: string): ScheduleValue => ({
  every: time,
  cron: [],
  by: null,
});

/** Common schedules, which the When step offers before he types. */
export const SCHEDULE_PRESETS: { label: string; value: ScheduleValue }[] = [
  { label: "Every 5 min", value: every("5m") },
  { label: "Every 15 min", value: every("15m") },
  { label: "Every hour", value: every("1h") },
  { label: "Every day at 09:00", value: at("0 9 * * *") },
  { label: "Weekdays at 07:00", value: at("0 7 * * 1-5") },
  { label: "Weekdays every 15 min 09–17", value: at("*/15 9-16 * * 1-5") },
  { label: "Mon Wed Fri at 18:00", value: at("0 18 * * 1,3,5") },
  { label: "Twice a day 09:00 and 18:00", value: at("0 9,18 * * *") },
  { label: "Mondays at 08:00", value: at("0 8 * * 1") },
];
