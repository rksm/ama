import { expect, test } from "bun:test";
import {
  firedPrompt,
  parseBy,
  parseDuration,
  readFiredPrompt,
  shortByText,
  type Wait,
  waitLine,
} from "./waits.ts";

// 2026-12-08 14:30 in the zone of the process.
const NOW = new Date(2026, 11, 8, 14, 30).getTime();

test("--by takes a duration, a time today, or a date and time", () => {
  expect(parseBy("2h", NOW)).toBe(NOW + 7_200_000);
  expect(parseBy("1h30m", NOW)).toBe(NOW + 5_400_000);
  expect(parseBy("18:00", NOW)).toBe(new Date(2026, 11, 8, 18, 0).getTime());
  expect(parseBy("2026-12-12 09:05", NOW)).toBe(
    new Date(2026, 11, 12, 9, 5).getTime(),
  );
  expect(parseBy("2026-12-12T09:05", NOW)).toBe(
    new Date(2026, 11, 12, 9, 5).getTime(),
  );
});

test("--by refuses a passed time with a hint, and a time that is none", () => {
  expect(() => parseBy("09:00", NOW)).toThrow(
    "09:00 has passed today: give a date and time, such as 2026-12-09 09:00, or a duration",
  );
  expect(() => parseBy("2026-12-01 10:00", NOW)).toThrow("has passed");
  expect(() => parseBy("25:00", NOW)).toThrow("names no time");
  expect(() => parseBy("2026-02-30 10:00", NOW)).toThrow("names no time");
  expect(() => parseBy("tomorrow", NOW)).toThrow("--by takes");
});

test("durations", () => {
  expect(parseDuration("90s")).toBe(90_000);
  expect(parseDuration("2m")).toBe(120_000);
  expect(parseDuration("1d")).toBe(86_400_000);
  expect(parseDuration("0m")).toBeNull();
  expect(parseDuration("5")).toBeNull();
});

test("a wait's line names its deadline and the start of its text", () => {
  const wait: Wait = {
    id: "w1",
    agent: "a1",
    setAt: NOW,
    by: new Date(2026, 11, 8, 18, 0).getTime(),
    check: null,
    every: 120_000,
    prompt: "CI of PR 12\nRead it and go on.",
    fired: null,
    error: null,
  };
  expect(waitLine(wait, NOW)).toBe("waits until 18:00: CI of PR 12");
  expect(waitLine(wait, NOW - 86_400_000)).toBe(
    "waits until Tue 8 Dec, 18:00: CI of PR 12",
  );
  expect(
    waitLine({ ...wait, prompt: "word ".repeat(30) }, NOW).length,
  ).toBeLessThan(110);
});

test("a short deadline: the time today, the weekday in the next six days, else the date", () => {
  const at = (day: number, hour: number) =>
    new Date(2026, 11, day, hour, 0).getTime();
  expect(shortByText(at(8, 18), NOW)).toBe("18:00");
  expect(shortByText(at(10, 8), NOW)).toBe("Thu 08:00");
  expect(shortByText(at(21, 8), NOW)).toBe("21 Dec");
});

test("the page reads a fired wait's prompt back, also one whose check quotes another", () => {
  const wait: Wait = {
    id: "k7m2x9",
    agent: "a1",
    setAt: NOW,
    by: NOW + 3_600_000,
    check: "gh pr checks 12",
    every: 120_000,
    prompt: "CI of PR 12 finished.\nRead it and go on.",
    fired: { at: NOW + 60_000, why: "" },
    error: null,
  };
  const quoted = firedPrompt({ ...wait, id: "other2" }, "its deadline came.");
  const why = `its check passed (exit 0).\nThe end of its output:\n\n${quoted}`;
  expect(readFiredPrompt(firedPrompt(wait, why))).toEqual({
    id: "k7m2x9",
    why: "its check passed (exit 0).",
    text: wait.prompt,
  });
  expect(readFiredPrompt("Your wait is over, says Robert.")).toBeNull();
});
