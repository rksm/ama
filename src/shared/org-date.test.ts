import { expect, test } from "bun:test";
import { orgStamp, readDate } from "./org-date.ts";

/** Wednesday, 2026-12-09, 08:04. */
const TODAY = new Date(2026, 11, 9, 8, 4);

/** The day that readDate reads, as YYYY-MM-DD and with its time, or null. */
function read(input: string): string | null {
  const read = readDate(input, TODAY);
  return read && orgStamp(read, false).slice(1, -1);
}

test("a date as org-read-date reads it, from today", () => {
  // Each answer is what org 9.8.10's org-read-date gave on 2026-12-09.
  expect(read("")).toBe("2026-12-09 Wed");
  expect(read("2026-12-24")).toBe("2026-12-24 Thu");
  expect(read("+3d")).toBe("2026-12-12 Sat");
  expect(read("+3")).toBe("2026-12-12 Sat");
  expect(read("+2w")).toBe("2026-12-23 Wed");
  expect(read("+1m")).toBe("2027-01-09 Sat");
  expect(read("+1y")).toBe("2027-12-09 Thu");
  expect(read("-1d")).toBe("2026-12-08 Tue");
  // A weekday is the next one after today, also today's own.
  expect(read("thu")).toBe("2026-12-10 Thu");
  expect(read("wed")).toBe("2026-12-16 Wed");
  expect(read("Wednesday")).toBe("2026-12-16 Wed");
  expect(read("tue")).toBe("2026-12-15 Tue");
});

test("a time goes with the day, before or after it, or alone for today", () => {
  expect(read("10:30")).toBe("2026-12-09 Wed 10:30");
  expect(read("2026-12-24 9:05")).toBe("2026-12-24 Thu 09:05");
  expect(read("fri 14:00")).toBe("2026-12-11 Fri 14:00");
  expect(read("14:00 +1d")).toBe("2026-12-10 Thu 14:00");
});

test("what org would not read as one of these forms is no date", () => {
  for (const input of [
    "soon",
    "2026-02-30",
    "2026-13-01",
    "25:00",
    "+3q",
    "we",
    "12:3",
    "+1000000000d",
    "+9000y",
    "-2031y",
  ])
    expect(read(input)).toBeNull();
});

test("an active and an inactive timestamp, as org writes them", () => {
  const day = { date: new Date(2026, 11, 9, 17, 5), time: false };
  expect(orgStamp(day, true)).toBe("<2026-12-09 Wed>");
  expect(orgStamp({ ...day, time: true }, false)).toBe(
    "[2026-12-09 Wed 17:05]",
  );
});
