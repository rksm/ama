import { expect, test } from "bun:test";
import {
  cronSays,
  draftOf,
  draftValue,
  dueEachDay,
  dueTimes,
  perDay,
  planOf,
  planSays,
  planText,
  readDeadline,
  readSchedule,
  SCHEDULE_PRESETS,
  type ScheduleValue,
  scheduleSays,
  scheduleWords,
} from "./schedule-rules.ts";

const WEEKDAYS = [true, true, true, true, true, false, false];
const WEEKEND = [false, false, false, false, false, true, true];

test("a schedule's text reads as days at times, and writes back as the same cron lines", () => {
  const plan = planOf("0 7,12 * * 1-5; 30 9 * * 0,6");
  expect(plan).toEqual({
    kind: "days",
    rules: [
      { days: WEEKDAYS, times: ["07:00", "12:00"] },
      { days: WEEKEND, times: ["09:30"] },
    ],
  });
  expect(planText(plan)).toBe("0 7,12 * * 1-5; 30 9 * * 0,6");
  expect(planSays(plan)).toBe(
    "Mon to Fri at 7am and noon; Sat and Sun at 9:30am.",
  );
  // Names, a 7 for Sunday, and lines of the same days, which are one rule.
  expect(planOf("0 7 * * MON-FRI\n30 18 * * 1-5")).toEqual({
    kind: "days",
    rules: [{ days: WEEKDAYS, times: ["07:00", "18:30"] }],
  });
  expect(planOf("0 9 * * 6-7")).toEqual({
    kind: "days",
    rules: [{ days: WEEKEND, times: ["09:00"] }],
  });
  // Times of two minutes are two lines, and every day is a star.
  expect(
    planText({
      kind: "days",
      rules: [{ days: WEEKDAYS.map(() => true), times: ["18:30", "07:00"] }],
    }),
  ).toBe("0 7 * * *; 30 18 * * *");
  expect(planSays(planOf("0 7 * * 1,3,5-7"))).toBe(
    "Mon, Wed, and Fri to Sun at 7am.",
  );
});

test("a time between checks is its own kind, and a line that is no days at times stays as typed", () => {
  expect(planOf("2h")).toEqual({ kind: "every", n: 2, unit: "h" });
  expect(planText({ kind: "every", n: 30, unit: "m" })).toBe("30m");
  expect(planSays(planOf("1d"))).toBe(
    "Every day, counted from the last check.",
  );
  const mixed = planOf("*/15 9-17 * * 1-5; 0 7 1 * *; @daily; 0 8 * * *");
  expect(mixed).toEqual({
    kind: "days",
    rules: [
      { raw: "*/15 9-17 * * 1-5" },
      { raw: "0 7 1 * *" },
      { raw: "@daily" },
      { days: WEEKDAYS.map(() => true), times: ["08:00"] },
    ],
  });
  expect(planText(mixed)).toBe(
    "*/15 9-17 * * 1-5; 0 7 1 * *; @daily; 0 8 * * *",
  );
  expect(planSays(mixed)).toBe(
    "Every 15 minutes from 9am to 5:45pm, Mon to Fri; On day 1 of each month at 7am; Every day at midnight; Every day at 8am.",
  );
});

test("a rule without a day or a time says nothing yet", () => {
  const plan = {
    kind: "days" as const,
    rules: [
      { days: WEEKDAYS, times: [""] },
      { days: WEEKDAYS.map(() => false), times: ["07:00"] },
    ],
  };
  expect(planText(plan)).toBe("");
  expect(planSays(plan)).toBe("");
  expect(planOf("")).toEqual({ kind: "days", rules: [] });
});

test("a cron line reads in words, and one that the words do not cover shows as typed", () => {
  const says = Object.entries({
    "* * * * *": "Every minute",
    "0 0 * * *": "Every day at midnight",
    "0 7 * * *": "Every day at 7am",
    "30 18 * * *": "Every day at 6:30pm",
    "0 12 * * 1-5": "Mon to Fri at noon",
    "0 7,19 * * sat": "Sat at 7am and 7pm",
    "*/5 * * * *": "Every 5 minutes",
    "0 * * * *": "Every hour",
    "15 * * * 1-5": "Every hour at 15 past, Mon to Fri",
    "0 */2 * * *": "Every 2 hours",
    "0 9-17 * * *": "Every hour from 9am to 5pm",
    "0 7 1 * *": "On day 1 of each month at 7am",
    "0 7 1,15 * *": "On days 1 and 15 of each month at 7am",
    "0 0 24 12 *": "Every 24 Dec at midnight",
    "@hourly": "Every hour",
  });
  for (const [line, words] of says) expect(cronSays(line)).toBe(words);
  // A step of days, a day of the month with a day of the week, and no cron line.
  for (const line of ["0 7 */2 * *", "0 7 1 * 1", "0 7 * *", "soon"])
    expect(cronSays(line)).toBeNull();
  expect(scheduleSays("0 7 */2 * *; 0 7 * * *")).toBe(
    "0 7 */2 * *; Every day at 7am.",
  );
  expect(scheduleSays("")).toBe("");
});

// Wed 9 Dec 2026, 06:32, in the zone the test runs in, as the page's.
const NOW = new Date(2026, 11, 9, 6, 32);
const cron = (...lines: string[]) => ({ every: null, cron: lines, by: null });
const every = (time: string) => ({ every: time, cron: [], by: null });

test("what he types reads as a schedule, with its words", () => {
  const reads: Record<string, ScheduleValue> = {
    "7": cron("0 7 * * *"),
    "7:30": cron("30 7 * * *"),
    "7am": cron("0 7 * * *"),
    "6:30pm": cron("30 18 * * *"),
    "6:30 PM": cron("30 18 * * *"),
    noon: cron("0 12 * * *"),
    "9 12 19": cron("0 9,12,19 * * *"),
    "weekdays 7": cron("0 7 * * 1-5"),
    "weekdays at 7:30 and 18": cron("30 7 * * 1-5", "0 18 * * 1-5"),
    "weekends 9": cron("0 9 * * 0,6"),
    "mon wed fri 18": cron("0 18 * * 1,3,5"),
    "mon-fri 7:30": cron("30 7 * * 1-5"),
    "mon to thu 7": cron("0 7 * * 1-4"),
    "fri-mon 8": cron("0 8 * * 0,1,5,6"),
    "7 on weekdays": cron("0 7 * * 1-5"),
    "daily at 9": cron("0 9 * * *"),
    "every day at 9, 12, 19 and 15:30": cron("0 9,12,19 * * *", "30 15 * * *"),
    "weekdays 7 weekends 9": cron("0 7 * * 1-5", "0 9 * * 0,6"),
    "weekdays 7; weekends 9:30": cron("0 7 * * 1-5", "30 9 * * 0,6"),
    "mondays at 08:00": cron("0 8 * * 1"),
    hourly: every("1h"),
    "every hour": every("1h"),
    "every 5 min": every("5m"),
    "5m": every("5m"),
    "2h": every("2h"),
    "every 90 minutes": every("90m"),
    "every 2 days": every("2d"),
    "every 15 min from 9 to 17 on weekdays": cron("*/15 9-16 * * 1-5"),
    "every 15 min 9-17 weekdays": cron("*/15 9-16 * * 1-5"),
    "every 30 min between 8am and 6pm": cron("*/30 8-17 * * *"),
    "every hour from 9 to 17": cron("0 9-16 * * *"),
    "every 2 hours from 8 to 20 on weekdays": cron(
      "0 8,10,12,14,16,18 * * 1-5",
    ),
    "every 2h on weekends": cron("0 */2 * * 0,6"),
    "every 10 min from 22 to midnight": cron("*/10 22-23 * * *"),
    "@daily": cron("@daily"),
    "0 7 * * 1-5; 0 9 * * 0,6": cron("0 7 * * 1-5", "0 9 * * 0,6"),
    "*/5 * * * *": cron("*/5 * * * *"),
    "0 7 * * MON-FRI": cron("0 7 * * MON-FRI"),
    "Weekdays 7": cron("0 7 * * 1-5"),
    // Days after a time, as a list.
    "at 7 on mon wed fri": cron("0 7 * * 1,3,5"),
    "9am on sat and sun": cron("0 9 * * 0,6"),
    "7 on weekdays and 9 on weekends": cron("0 7 * * 1-5", "0 9 * * 0,6"),
    "7 and 18 on weekdays": cron("0 7,18 * * 1-5"),
    // A window may end at 24.
    "every 15 min from 18 to 24": cron("*/15 18-23 * * *"),
    // A window in am and pm.
    "every 15 min 9am-5pm on weekdays": cron("*/15 9-16 * * 1-5"),
    // Five fields that read as cron are a cron line, and five times are none.
    "0 9 1 1 1": cron("0 9 1 1 1"),
    "0 9 1 JAN MON": cron("0 9 1 JAN MON"),
    // Names in full, as the machine's cron takes them.
    "0 9 1 1 Monday": cron("0 9 1 1 Monday"),
    "0 9 * * MONDAY": cron("0 9 * * MONDAY"),
    "0 9 1 January *": cron("0 9 1 January *"),
    "7 9 12 15 18": cron("0 7,9,12,15,18 * * *"),
  };
  for (const [text, value] of Object.entries(reads)) {
    const read = readSchedule(text, NOW);
    expect({ text, read: "value" in read ? read.value : read }).toEqual({
      text,
      read: value,
    });
  }
  const words = (text: string) => {
    const read = readSchedule(text, NOW);
    return "words" in read ? read.words : read.error;
  };
  expect(words("weekdays at 7:30 and 18")).toBe(
    "Mon to Fri at 7:30am and 6pm.",
  );
  expect(words("every 15 min from 9 to 17 on weekdays")).toBe(
    "Every 15 minutes from 9am to 4:45pm, Mon to Fri.",
  );
  expect(words("5m")).toBe("Every 5 minutes, counted from the last check.");
  expect(words("every 2 hours from 8 to 20 on weekdays")).toBe(
    "Mon to Fri at 8am, 10am, noon, 2pm, 4pm, and 6pm.",
  );
});

test("what does not read says why, and what to type", () => {
  const error = (text: string) => {
    const read = readSchedule(text, NOW);
    return "error" in read ? read.error : `read as ${JSON.stringify(read)}`;
  };
  expect(error("")).toContain("Say when it runs");
  expect(error(";")).toContain("Say when it runs");
  expect(error(" ; ")).toContain("Say when it runs");
  expect(error("soon")).toContain(`I can't read "soon" yet`);
  expect(error("weekdays")).toBe(
    "At what time, Mon to Fri? Add one, as in weekdays 7",
  );
  expect(error("daily")).toBe(
    "At what time, every day? Add one, as in weekdays 7",
  );
  expect(error("25")).toContain(`"25"`);
  expect(error("13pm")).toContain(`"13pm"`);
  expect(error("every 7 min on weekdays")).toContain("divides the hour");
  expect(error("every 5 h from 8 to 18")).toContain("divides the day");
  expect(error("every 10 min from 9:30 to 17")).toContain("on the hour");
  // A window's end after until: the window's error, not a deadline's.
  expect(error("every 15 min from 9 until 17:30")).toContain("on the hour");
  expect(error("every 7 min from 9 until 17")).toContain("divides the hour");
  expect(error("every 15 min from 9 until 17:30 on weekdays")).toContain(
    "on the hour",
  );
  expect(error("every 15 min until fri 25:00")).toContain(`"25:00"`);
  expect(error("every 2h until 9:00")).toContain(`"9:00" as a day`);
  expect(error("every 15 min from 9 to 12 and from 14 to 17")).toContain(
    "takes one window",
  );
  expect(error("every 10 min from 17 to 9")).toBe(
    "The window ends before it starts",
  );
  expect(error("every 30 s on weekdays")).toContain("pick minutes or hours");
  expect(error("0 7 * * 8")).toContain(`its weekday "8" does not read`);
  expect(error("0 7 * *")).toContain(`I can't read "*" yet`);
  expect(error("@sometimes")).toContain("5 fields");
  expect(error("5m; 0 7 * * *")).toContain("takes no other parts");
});

test("a deadline reads in the browser's zone, and one that passed says so", () => {
  const by = (text: string) => {
    const read = readDeadline(text, NOW);
    return "by" in read ? `${read.by} = ${read.words}` : read.error;
  };
  expect(by("fri 18:00")).toBe("2026-12-11 18:00 = Fri 11 Dec 18:00");
  expect(by("friday at 6pm")).toBe("2026-12-11 18:00 = Fri 11 Dec 18:00");
  // Today's weekday: today while its time is ahead, else next week.
  expect(by("wed 18")).toBe("2026-12-09 18:00 = Wed 9 Dec 18:00");
  expect(by("wed 6")).toBe("2026-12-16 06:00 = Wed 16 Dec 06:00");
  expect(by("tomorrow 9")).toBe("2026-12-10 09:00 = Thu 10 Dec 09:00");
  expect(by("today 18")).toBe("2026-12-09 18:00 = Wed 9 Dec 18:00");
  expect(by("2026-12-12 18:00")).toBe("2026-12-12 18:00 = Sat 12 Dec 18:00");
  expect(by("12 dec 18:00")).toBe("2026-12-12 18:00 = Sat 12 Dec 18:00");
  expect(by("dec 12 6pm")).toBe("2026-12-12 18:00 = Sat 12 Dec 18:00");
  expect(by("12 dec")).toBe("2026-12-12 09:00 = Sat 12 Dec 09:00");
  // A day of this year that passed is next year's.
  expect(by("3 jan 8")).toBe("2027-01-03 08:00 = Sun 3 Jan 08:00");
  expect(by("in 2h")).toBe("2026-12-09 08:32 = Wed 9 Dec 08:32");
  expect(by("today 6")).toBe("Wed 9 Dec 06:00 has passed");
  expect(by("2026-02-30 9")).toContain(`I can't read "2026-02-30 9" as a day`);
  expect(by("fri 25:00")).toBe(`I can't read "25:00" as a time of day yet`);
  expect(by("")).toContain("Give a day and a time");
});

test("a schedule with a deadline is a once routine, and a deadline alone a reminder", () => {
  const read = readSchedule("every 10 min until fri 18:00", NOW);
  expect(read).toEqual({
    value: { every: "10m", cron: [], by: "2026-12-11 18:00" },
    words:
      "Every 10 minutes, counted from the last check, until a run that is not quiet, by Fri 11 Dec 18:00.",
  });
  expect(readSchedule("once fri 18:00", NOW)).toEqual({
    value: { every: null, cron: [], by: "2026-12-11 18:00" },
    words: "Once, at Fri 11 Dec 18:00.",
  });
  // "until 17" names no day: a window, not a deadline.
  expect(readSchedule("every 15 min from 9 until 17", NOW)).toMatchObject({
    value: { cron: ["*/15 9-16 * * *"], by: null },
  });
  // The last "until" or "by" is the deadline.
  expect(
    readSchedule("every 10 min from 9 until 17 by fri 18:00", NOW),
  ).toMatchObject({
    value: { cron: ["*/10 9-16 * * *"], by: "2026-12-11 18:00" },
  });
  // A deadline that does not read says so, rather than the schedule.
  expect(readSchedule("every 10 min until fri 25:00", NOW)).toEqual({
    error: `I can't read "25:00" as a time of day yet`,
  });
});

test("each preset reads back from its label, and says its words", () => {
  for (const preset of SCHEDULE_PRESETS) {
    if (preset.label.startsWith("Twice")) continue;
    const read = readSchedule(preset.label, NOW);
    expect({
      label: preset.label,
      read: "value" in read && read.value,
    }).toEqual({
      label: preset.label,
      read: preset.value,
    });
  }
  expect(SCHEDULE_PRESETS.map((p) => scheduleWords(p.value))).toEqual([
    "Every 5 minutes, counted from the last check.",
    "Every 15 minutes, counted from the last check.",
    "Every hour, counted from the last check.",
    "Every day at 9am.",
    "Mon to Fri at 7am.",
    "Every 15 minutes from 9am to 4:45pm, Mon to Fri.",
    "Mon, Wed, and Fri at 6pm.",
    "Every day at 9am and 6pm.",
    "Mon at 8am.",
  ]);
  expect(scheduleWords({ every: null, cron: [], by: null })).toBe("");
});

test("a schedule's next due times and its count a day", () => {
  const due = (value: ScheduleValue, n = 5) =>
    dueTimes(value, NOW, n).map(
      (t) =>
        `${t.getDate()} ${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`,
    );
  expect(due(cron("0 7 * * 1-5", "0 9 * * 0,6"))).toEqual([
    "9 07:00",
    "10 07:00",
    "11 07:00",
    "12 09:00",
    "13 09:00",
  ]);
  expect(due(cron("*/15 9-16 * * 1-5"), 3)).toEqual([
    "9 09:00",
    "9 09:15",
    "9 09:30",
  ]);
  expect(due(every("2h"), 3)).toEqual(["9 08:32", "9 10:32", "9 12:32"]);
  expect(due(cron("0 0 24 12 *"), 2)).toEqual(["24 00:00", "24 00:00"]);
  expect(
    dueTimes(cron("0 0 24 12 *"), NOW, 2).map((t) => t.getFullYear()),
  ).toEqual([2026, 2027]);
  // Day 1 of a month or a Monday, as cron has it.
  expect(due(cron("0 8 1 * 1"), 3)).toEqual([
    "14 08:00",
    "21 08:00",
    "28 08:00",
  ]);
  // Up to the deadline, and a last run at it, as a reminder's only one.
  expect(due({ every: "1d", cron: [], by: "2026-12-11 18:00" })).toEqual([
    "10 06:32",
    "11 06:32",
    "11 18:00",
  ]);
  expect(due({ every: "2h", cron: [], by: "2026-12-09 09:00" }).join(" ")).toBe(
    "9 08:32 9 09:00",
  );
  expect(
    due({ every: null, cron: ["0 9 * * *"], by: "2026-12-10 09:00" }),
  ).toEqual(["9 09:00", "10 09:00"]);
  expect(due({ every: null, cron: [], by: "2026-12-11 18:00" })).toEqual([
    "11 18:00",
  ]);
  expect(due(cron("0 7 * * 9"))).toEqual([]);

  expect(dueEachDay("1d")).toBe(1);
  expect(dueEachDay("0 7 * * 1-5")).toBeNull();
  expect(dueEachDay("")).toBeNull();
  // As the machine counts: spans of 24 hours after now, so dates far
  // apart never add up, and a date outside the next week counts none.
  expect(perDay(cron("0 9 1 1 *", "0 10 2 2 *"), NOW)).toBe(0);
  expect(
    perDay(cron("0 9 1 1 *", "0 10 2 2 *"), new Date(2026, 11, 30, 12)),
  ).toBe(1);
  expect(perDay(cron("0 23 * * 1", "0 1 * * 2"), NOW)).toBe(2);
  expect(perDay(every("5m"))).toBe(288);
  expect(perDay(every("7h"))).toBe(4);
  expect(perDay(cron("0 9,12,19 * * *"), NOW)).toBe(3);
  expect(perDay(cron("0 7 * * 1-5", "0 9 * * 0,6"), NOW)).toBe(1);
  expect(perDay(cron("0 7 * * 1-5", "30 18 * * 1-5", "0 7 * * *"), NOW)).toBe(
    2,
  );
  expect(perDay(cron("*/15 9-16 * * 1-5"), NOW)).toBe(32);
  expect(perDay(cron("* * * * *"), NOW)).toBe(1440);
  expect(perDay(cron("@hourly"), NOW)).toBe(24);
  expect(perDay({ every: null, cron: [], by: "2026-12-11 18:00" })).toBeNull();
  expect(perDay(cron("soon"))).toBeNull();
});

test("the builder's draft writes the same value back, and marks the segment that does not read", () => {
  const values = [
    ...SCHEDULE_PRESETS.map((p) => p.value),
    cron("0 7 * * 1-5", "0 9 * * 0,6"),
    cron("0 7 * * 1-5", "30 18 * * 1-5"),
    cron("*/10 8-17 * * *"),
    cron("0 * * * 1-5"),
    cron("0 */2 * * 0,6"),
    cron("0 7 1 * *"),
    cron("*/7 9-16 * * 1-5"),
    cron("0 */5 * * 1-5"),
    { every: "30m", cron: [], by: "2026-12-12 18:00" },
  ];
  for (const value of values)
    expect(draftValue(draftOf(value), value.by)).toEqual({ value });
  expect(draftOf(cron("*/15 9-16 * * 1-5"))).toEqual({
    kind: "every",
    n: "15",
    unit: "m",
    window: { from: { h: "09", m: "00" }, to: { h: "17", m: "00" } },
    days: WEEKDAYS,
  });
  // A step that the segments do not take, and a sixth field, stay a cron line.
  for (const line of [
    "*/7 9-16 * * 1-5",
    "0 */5 * * 1-5",
    "*/15 9-16 * * 1-5 99",
  ])
    expect(draftOf(cron(line))).toEqual({ kind: "cron", text: line });
  // A clock-bound line over all days stays a cron line: every: counts from the last check.
  expect(draftOf(cron("*/5 * * * *"))).toEqual({
    kind: "cron",
    text: "*/5 * * * *",
  });
  expect(draftOf({ every: null, cron: [], by: null })).toEqual({
    kind: "times",
    sets: [{ days: WEEKDAYS, times: [{ h: "07", m: "00" }] }],
  });

  const times = (h: string, m = "00") => ({
    kind: "times" as const,
    sets: [
      { days: WEEKDAYS, times: [{ h: "07", m: "00" }] },
      {
        days: WEEKEND,
        times: [
          { h: "09", m: "00" },
          { h, m },
        ],
      },
    ],
  });
  expect(draftValue(times("7x"), null)).toEqual({
    error: "I can't read 7x:00 as a time of day yet",
    at: "t1.1",
  });
  expect(draftValue(times("18", "3"), null)).toEqual({
    value: cron("0 7 * * 1-5", "0 9 * * 0,6", "3 18 * * 0,6"),
  });
  expect(
    draftValue(
      { kind: "times", sets: [{ days: WEEKDAYS.map(() => false), times: [] }] },
      null,
    ),
  ).toEqual({ error: "Pick a day", at: "days0" });
  expect(draftValue({ kind: "cron", text: " ; " }, null)).toMatchObject({
    at: "cron",
  });
  const every15 = {
    kind: "every" as const,
    n: "15",
    unit: "m" as const,
    window: { from: { h: "9", m: "00" }, to: { h: "1", m: "" } },
    days: WEEKDAYS,
  };
  expect(draftValue(every15, null)).toMatchObject({ at: "to" });
  expect(draftValue({ ...every15, n: "" }, null)).toMatchObject({ at: "n" });
  expect(draftValue({ ...every15, unit: "d" }, null)).toMatchObject({
    at: "unit",
  });
});
