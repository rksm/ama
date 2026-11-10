import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLines } from "./read.ts";
import { type BackgroundTask, foldTasks, TASK_LINES } from "./tasks.ts";

// An invented session in Claude Code 2.1.321's line shapes: two tasks, a
// background shell and a monitor, a failing shell, a new list, and TodoWrite.
const lines = readFileSync(
  join(import.meta.dir, "fixtures", "claude", "tasks.jsonl"),
  "utf8",
)
  .trim()
  .split("\n");

/** Before the monitor of line 10 times out, 10 minutes after its start. */
const NOW = Date.parse("2026-11-10T13:15:00.000Z");

/** The tasks after the transcript's first n lines. */
const tasksAt = (n: number, now = NOW) =>
  foldTasks(parseLines(lines.slice(0, n).join("\n"), "claude"), now);

const shell: BackgroundTask = {
  id: "bjchmya29",
  kind: "shell",
  title: "Build the relay in the background",
  status: "running",
  started: "2026-11-10T13:08:00.000Z",
  outcome: null,
  output:
    "/tmp/claude-1000/-home-demo-project/demo-session/tasks/bjchmya29.output",
};
const monitor: BackgroundTask = {
  id: "bx5rh3rd2",
  kind: "monitor",
  title: "errors in build.log",
  status: "running",
  started: "2026-11-10T13:10:00.000Z",
  outcome: null,
  // A monitor's start names no file.
  output: null,
};

test("a created task is pending and an update starts it", () => {
  expect(tasksAt(4).list).toEqual([
    {
      id: "1",
      subject: "Build the relay",
      active: "Building the relay",
      status: "pending",
    },
    {
      id: "2",
      subject: "Profile the relay",
      active: "Profiling the relay",
      status: "pending",
    },
  ]);
  expect(tasksAt(6).list.map((t) => t.status)).toEqual([
    "in_progress",
    "pending",
  ]);
});

test("a call without its result changes nothing", () => {
  expect(tasksAt(1).list).toEqual([]);
  expect(tasksAt(7).background).toEqual([]);
});

test("background shells and monitors run until a notification ends them", () => {
  expect(tasksAt(10).background).toEqual([shell, monitor]);
  // A monitor's event has no status.
  expect(tasksAt(11).background).toEqual([shell, monitor]);
  expect(tasksAt(12).background).toEqual([
    { ...shell, status: "completed", outcome: "completed (exit code 0)" },
    monitor,
  ]);
});

test("a monitor past its timeout has expired, as when Claude quit while it ran", () => {
  expect(
    tasksAt(12, Date.parse("2026-11-10T13:21:00.000Z")).background[1],
  ).toEqual({
    ...monitor,
    status: "expired",
    outcome: "expired",
  });
});

test("TaskStop stops a background task", () => {
  expect(tasksAt(16).background[1]).toEqual({
    ...monitor,
    status: "stopped",
    outcome: "stopped",
  });
});

test("a notification that the agent gets while idle ends a task too", () => {
  expect(tasksAt(19).background[2]).toEqual({
    id: "b4rn89jx9",
    kind: "shell",
    title: "./bench.sh --load 50",
    status: "failed",
    started: "2026-11-10T13:18:00.000Z",
    outcome: "failed with exit code 1",
    output:
      "/tmp/claude-1000/-home-demo-project/demo-session/tasks/b4rn89jx9.output",
  });
});

test("an update sets the active line, and a failed update changes nothing", () => {
  expect(tasksAt(23).list[1]).toEqual({
    id: "2",
    subject: "Profile the relay",
    active: "Profiling at 50 % load",
    status: "in_progress",
  });
});

test("once every task is done, the next one starts a new list", () => {
  expect(tasksAt(25).list.map((t) => t.status)).toEqual([
    "completed",
    "completed",
  ]);
  expect(tasksAt(27).list).toEqual([
    {
      id: "3",
      subject: "Write up the profile",
      active: null,
      status: "pending",
    },
  ]);
});

test("TodoWrite replaces the list", () => {
  expect(tasksAt(29).list).toEqual([
    {
      id: "1",
      subject: "Read the logs",
      active: "Reading the logs",
      status: "completed",
    },
    {
      id: "2",
      subject: "Fix the parser",
      active: "Fixing the parser",
      status: "in_progress",
    },
    {
      id: "3",
      subject: "Run the tests",
      active: "Running the tests",
      status: "pending",
    },
  ]);
});

test("the grep's patterns keep every line that the fold needs", () => {
  const kept = lines.filter((line) => TASK_LINES.some((p) => line.includes(p)));
  const fold = (some: string[]) =>
    foldTasks(parseLines(some.join("\n"), "claude"), NOW);
  for (let n = 1; n <= lines.length; n++) {
    const prefix = lines.slice(0, n);
    expect(fold(prefix.filter((l) => kept.includes(l)))).toEqual(fold(prefix));
  }
});
