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

/**
 * Days at times of day: a flag per day in DAYS' order, and the times as he
 * typed them, such as "07:00", "7", or "6:30pm" (timeOf). A text that is no
 * time yet, such as "" or "7:", stays in the rule and says nothing.
 */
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

/** A time of day as he types it: "7", "7:30", "0730", "18:45", "7am", or "6:30 pm". Null for any other text. */
export function timeOf(text: string): { hour: number; minute: number } | null {
  const [, h, m, half] =
    /^(\d{1,2})(?::?(\d{2}))?\s*(am|pm)?$/i.exec(text.trim()) ?? [];
  if (h === undefined) return null;
  const minute = Number(m ?? 0);
  let hour = Number(h);
  if (half) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (half.toLowerCase() === "pm" ? 12 : 0);
  }
  return hour <= 23 && minute <= 59 ? { hour, minute } : null;
}

/** A time as the helper writes it: "07:00". */
export const timeText = (time: { hour: number; minute: number }) =>
  `${two(time.hour)}:${two(time.minute)}`;

/** A rule's times that are times, in the day's order, each once. */
const timesOf = (rule: DayRule) =>
  [...new Set(rule.times.flatMap((t) => timeOf(t) ?? []).map(timeText))]
    .sort()
    .map((t) => timeOf(t) as { hour: number; minute: number });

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
  rule.days.some(Boolean) && timesOf(rule).length > 0;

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
    for (const { hour, minute } of timesOf(rule))
      hours.set(minute, [...(hours.get(minute) ?? []), hour]);
    for (const [minute, list] of hours)
      lines.push(`${minute} ${list.join(",")} * * ${dow}`);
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
    const times = timesOf(rule).map((t) => timeSays(t.hour, t.minute));
    return [`${daysSay(rule.days)} at ${listed(times)}`];
  });
  return parts.length ? `${parts.join("; ")}.` : "";
}

/** The schedule field's text in words (planSays). */
export const scheduleSays = (text: string): string => planSays(planOf(text));
