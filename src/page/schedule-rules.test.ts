import { expect, test } from "bun:test";
import {
  cronSays,
  planOf,
  planSays,
  planText,
  scheduleSays,
  timeOf,
  timeText,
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

test("a time reads as he types it, and a text that is no time stays in its rule and says nothing", () => {
  const times = Object.entries({
    "7": "07:00",
    "7:30": "07:30",
    "0730": "07:30",
    "730": "07:30",
    "18:45": "18:45",
    "7am": "07:00",
    "12am": "00:00",
    "12pm": "12:00",
    "6:30 PM": "18:30",
  });
  for (const [text, time] of times) {
    const read = timeOf(text);
    expect(read && timeText(read)).toBe(time);
  }
  for (const text of ["", "7:", "24", "7:60", "13pm", "soon"])
    expect(timeOf(text)).toBeNull();
  const plan = {
    kind: "days" as const,
    rules: [{ days: WEEKDAYS, times: ["18", "7:", "7", "07:00", ""] }],
  };
  expect(planText(plan)).toBe("0 7,18 * * 1-5");
  expect(planSays(plan)).toBe("Mon to Fri at 7am and 6pm.");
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
