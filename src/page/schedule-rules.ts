// The schedule helper's rules (schedule-helper.ts, in "Start routine" and
// "Change routine"): a schedule as a person says it, days at times of day
// or a time between checks, and the text of the form's schedule field that
// says the same. The field's text is what the routine gets; these rules
// only read and write it. A cron line that is no "days at times" stays as
// typed. No DOM, so its test runs without a page.

/** The days of a week in the helper's order, each with cron's number. */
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

/** A schedule as the helper holds it. */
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
    // Cron's order of the days: Sunday first.
    const byNumber = [...DAYS]
      .map((day, i) => ({ on: rule.days[i] === true, as: day.cron }))
      .sort((a, b) => a.as - b.as);
    const dow = rule.days.every(Boolean)
      ? "*"
      : runs(byNumber, (a, b) => `${a}-${b}`).join(",");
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
const daysSay = (days: boolean[]) =>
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
// STUB of routine-when's API (IMPLEMENT.md, "Modules, owners, and the seams
// between them", item 2), so that routine-ask's "When" step builds before
// routine-when's branch lands. The orchestrator takes routine-when's
// versions of these exports in place of this block.

/** A schedule as RoutineForm holds it. */
export interface ScheduleValue {
  every: string | null;
  cron: string[];
  by: string | null;
}

const asValue = (text: string): ScheduleValue => {
  const lines = text
    .split(/[;\n]/)
    .map((l) => l.trim())
    .filter(Boolean);
  const [first = ""] = lines;
  return lines.length === 1 && /^\d+[smhd]$/.test(first)
    ? { every: first, cron: [], by: null }
    : { every: null, cron: lines, by: null };
};

/** Stub: reads 5m, 2h, "every 5 min", "weekdays 7", "7", "7:30", and cron lines. */
export function readSchedule(
  text: string,
  _now: Date,
): { value: ScheduleValue; words: string } | { error: string } {
  const t = text.trim().toLowerCase();
  const every = /^every (\d+) ?(m|min|h|hour|d|day)s?$/.exec(t);
  const time =
    /^(?:(weekdays|weekends|daily)(?: at)? )?(\d{1,2})(?::(\d{2}))?$/.exec(t);
  let value: ScheduleValue | null = null;
  if (/^\d+[smhd]$/.test(t)) value = asValue(t);
  else if (every) value = asValue(`${every[1]}${(every[2] ?? "m").charAt(0)}`);
  else if (time && Number(time[2]) < 24 && Number(time[3] ?? 0) < 60) {
    const dow =
      time[1] === "weekdays" ? "1-5" : time[1] === "weekends" ? "0,6" : "*";
    value = asValue(`${Number(time[3] ?? 0)} ${Number(time[2])} * * ${dow}`);
  } else if (t.split(/[;\n]/).every((l) => l.trim().split(/\s+/).length === 5))
    value = asValue(text);
  if (!value) return { error: `I can't read "${text.trim()}" yet` };
  return { value, words: scheduleWords(value) };
}

/** Stub: reads 2026-12-12 18:00. */
export function readDeadline(
  text: string,
  _now: Date,
): { by: string; words: string } | { error: string } {
  const t = text.trim();
  return /^\d{4}-\d{2}-\d{2} \d{1,2}:\d{2}$/.test(t)
    ? { by: t, words: t }
    : { error: `I can't read "${t}" as a date and time yet` };
}

export const SCHEDULE_PRESETS: { label: string; value: ScheduleValue }[] = [
  ["Every 5 min", "5m"],
  ["Every 15 min", "15m"],
  ["Every hour", "1h"],
  ["Every day at 09:00", "0 9 * * *"],
  ["Weekdays at 07:00", "0 7 * * 1-5"],
  ["Weekdays every 15 min 09–17", "*/15 9-16 * * 1-5"],
  ["Mon Wed Fri at 18:00", "0 18 * * 1,3,5"],
  ["Twice a day 09:00 and 18:00", "0 9,18 * * *"],
  ["Mondays at 08:00", "0 8 * * 1"],
].map(([label = "", text = ""]) => ({ label, value: asValue(text) }));

/** Stub: the schedule in words. */
export const scheduleWords = (value: ScheduleValue): string =>
  scheduleSays(value.every ?? value.cron.join("; ")).replace(/\.$/, "");

/** Stub: due times of an interval only. */
export function dueTimes(value: ScheduleValue, from: Date, n: number): Date[] {
  const [, k, unit] = /^(\d+)([smhd])$/.exec(value.every ?? "") ?? [];
  const ms =
    Number(k) * ({ s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[unit ?? ""] ?? 0);
  return ms > 0
    ? Array.from(
        { length: n },
        (_, i) => new Date(from.getTime() + ms * (i + 1)),
      )
    : [];
}

/** Stub: due times a day of an interval, or of cron lines at fixed hours. */
export function perDay(value: ScheduleValue): number | null {
  const [, k, unit] = /^(\d+)([smhd])$/.exec(value.every ?? "") ?? [];
  const ms =
    Number(k) * ({ s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[unit ?? ""] ?? 0);
  if (ms > 0) return Math.ceil(864e5 / ms);
  let most = 0;
  for (const line of value.cron) {
    const [minute = "", hour = ""] = line.split(/\s+/);
    const step = /^\*\/(\d+)$/.exec(minute)?.[1];
    const hours = /^(\d+)-(\d+)$/.exec(hour);
    const perHour = step
      ? Math.ceil(60 / Number(step))
      : minute.split(",").length;
    const hourCount = hours
      ? Number(hours[2]) - Number(hours[1]) + 1
      : hour === "*"
        ? 24
        : hour.split(",").length;
    most += perHour * hourCount;
  }
  return value.cron.length ? most : null;
}
