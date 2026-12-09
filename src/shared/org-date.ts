// Org's dates, for the edits that write one (org-edit.ts): the reading of a
// date as Robert types it at org's date prompt, and the timestamp that org
// writes for it. Both run in local time, as Emacs's do.

/** A day, and with `time` also its hour and minute. */
export interface OrgDate {
  date: Date;
  time: boolean;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

/**
 * An org timestamp of the date, as org writes it: active as <2026-12-09
 * Wed> or inactive as [2026-12-09 Wed 10:30]. The day's name is English.
 * Emacs writes it in its locale, and org reads any.
 */
export function orgStamp({ date, time }: OrgDate, active: boolean): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const day = `${String(date.getFullYear()).padStart(4, "0")}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  const clock = time
    ? ` ${two(date.getHours())}:${two(date.getMinutes())}`
    : "";
  const inner = `${day} ${DAYS[date.getDay()]}${clock}`;
  return active ? `<${inner}>` : `[${inner}]`;
}

/** The forms of a day that readDate reads, for a prompt's hint. */
export const DATE_FORMS =
  "empty for today, 2026-12-24, +3d, +2w, +1m, -1d, or fri, each with an optional time such as 14:30";

/**
 * The date that `input` names, as org-read-date reads it, from `today`:
 * empty for today, YYYY-MM-DD, a shift such as +3d, +2w, +1m, +1y, or -1d
 * (a bare +3 counts days), or a weekday's name, which is the next such day
 * after today. A time HH:MM may stand before or after the day, or alone
 * for today. Null when org's reading is not one of these.
 */
export function readDate(input: string, today: Date): OrgDate | null {
  let rest = input.trim().toLowerCase();
  let hours = -1;
  let minutes = 0;
  const clock = /(?:^|\s)(\d{1,2}):(\d{2})(?=\s|$)/.exec(rest);
  if (clock) {
    hours = Number(clock[1]);
    minutes = Number(clock[2]);
    if (hours > 23 || minutes > 59) return null;
    rest = (
      rest.slice(0, clock.index) + rest.slice(clock.index + clock[0].length)
    ).trim();
  }
  const date = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rest);
  const shift = /^([+-])(\d+)([dwmy]?)$/.exec(rest);
  const weekday =
    rest.length >= 3 ? WEEKDAYS.findIndex((day) => day.startsWith(rest)) : -1;
  if (iso) {
    date.setFullYear(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    // A day that the month lacks, such as 2026-02-30, is no date, nor is
    // a month 13.
    if (
      date.getDate() !== Number(iso[3]) ||
      date.getMonth() !== Number(iso[2]) - 1
    )
      return null;
  } else if (shift) {
    const n = Number(shift[2]) * (shift[1] === "-" ? -1 : 1);
    const unit = shift[3] || "d";
    if (unit === "d") date.setDate(date.getDate() + n);
    else if (unit === "w") date.setDate(date.getDate() + 7 * n);
    else if (unit === "m") date.setMonth(date.getMonth() + n);
    else date.setFullYear(date.getFullYear() + n);
  } else if (weekday >= 0) {
    date.setDate(date.getDate() + (((weekday - date.getDay() + 6) % 7) + 1));
  } else if (rest !== "") return null;
  if (hours >= 0) date.setHours(hours, minutes);
  // A shift past the years that org writes, such as +9000y.
  const year = date.getFullYear();
  if (Number.isNaN(year) || year < 0 || year > 9999) return null;
  return { date, time: hours >= 0 };
}
