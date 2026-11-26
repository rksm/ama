import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLines } from "./read.ts";
import {
  ANTIGRAVITY_TASK_LINES,
  type BackgroundTask,
  foldTasks,
  TASK_LINES,
} from "./tasks.ts";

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

test("Antigravity's update_steps calls fold into the task list, and its grep keeps every needed line", () => {
  const agyLines = readFileSync(
    join(import.meta.dir, "fixtures", "antigravity", "tasks.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n");
  const fold = (some: string[]) =>
    foldTasks(parseLines(some.join("\n"), "antigravity"), NOW);
  // Before the first update_steps result (step 2), the list is empty.
  expect(fold(agyLines.slice(0, 2)).list).toEqual([]);
  // After step 2: step 1 in_progress, steps 2-3 pending.
  expect(fold(agyLines.slice(0, 3)).list).toEqual([
    { id: "1", subject: "Write a.txt", active: null, status: "in_progress" },
    { id: "2", subject: "Write b.txt", active: null, status: "pending" },
    {
      id: "3",
      subject: "Verify both files exist",
      active: null,
      status: "pending",
    },
  ]);
  // After step 5: step 1 done (completed), step 2 in_progress, step 3 pending.
  expect(fold(agyLines.slice(0, 6)).list.map((t) => t.status)).toEqual([
    "completed",
    "in_progress",
    "pending",
  ]);
  // At the end: all 3 completed, and no background tasks.
  expect(fold(agyLines)).toEqual({
    list: [
      { id: "1", subject: "Write a.txt", active: null, status: "completed" },
      { id: "2", subject: "Write b.txt", active: null, status: "completed" },
      {
        id: "3",
        subject: "Verify both files exist",
        active: null,
        status: "completed",
      },
    ],
    background: [],
  });
  // Skipped maps to completed; failed stays pending so the list stays open; a failed call changes nothing.
  const statuses = fold([
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "update_steps",
          args: {
            steps: [
              { title: "One", status: "done" },
              { title: "Two", status: "skipped" },
              { title: "Three", status: "failed" },
            ],
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: "Created At: x\nOK",
    }),
    JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "update_steps",
          args: { steps: [{ title: "Ignored", status: "done" }] },
        },
      ],
    }),
    JSON.stringify({
      step_index: 4,
      source: "MODEL",
      type: "GENERIC",
      status: "ERROR",
      content: "bad steps",
    }),
  ]);
  expect(statuses.list).toEqual([
    { id: "1", subject: "One", active: null, status: "completed" },
    { id: "2", subject: "Two", active: null, status: "completed" },
    { id: "3", subject: "Three", active: null, status: "pending" },
  ]);
  // Every prefix matches after filtering with ANTIGRAVITY_TASK_LINES.
  const kept = agyLines.filter((line) =>
    ANTIGRAVITY_TASK_LINES.some((p) => line.includes(p)),
  );
  for (let n = 1; n <= agyLines.length; n++) {
    const prefix = agyLines.slice(0, n);
    expect(fold(prefix.filter((l) => kept.includes(l)))).toEqual(fold(prefix));
  }
});

test("Antigravity's update_steps replaces the list on each OK result, and its grep keeps every line needed", () => {
  // Real transcript of a 3-step task in agy 1.5.17 (docs/antigravity/E3.org).
  const agyLines = readFileSync(
    join(import.meta.dir, "fixtures", "antigravity", "tasks.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n");
  const at = (n: number) =>
    foldTasks(parseLines(agyLines.slice(0, n).join("\n"), "antigravity"));

  // Step 1 calls update_steps without its result yet: no tasks yet.
  expect(at(2).list).toEqual([]);
  // Step 2 is the OK result of step 1's update_steps.
  expect(at(3).list).toEqual([
    { id: "1", subject: "Write a.txt", active: null, status: "in_progress" },
    { id: "2", subject: "Write b.txt", active: null, status: "pending" },
    {
      id: "3",
      subject: "Verify both files exist",
      active: null,
      status: "pending",
    },
  ]);
  // After the second update_steps result (step 5): step 1 done, step 2 in_progress.
  expect(at(6).list.map((t) => t.status)).toEqual([
    "completed",
    "in_progress",
    "pending",
  ]);
  // At the end (step 10 result): all 3 completed.
  expect(at(agyLines.length).list.map((t) => t.status)).toEqual([
    "completed",
    "completed",
    "completed",
  ]);
  expect(at(agyLines.length).background).toEqual([]);

  // The grep patterns match every line that changes the fold at every prefix.
  const kept = agyLines.filter((line) =>
    ANTIGRAVITY_TASK_LINES.some((p) => line.includes(p)),
  );
  for (let n = 1; n <= agyLines.length; n++) {
    const prefix = agyLines.slice(0, n);
    expect(
      foldTasks(
        parseLines(
          prefix.filter((l) => kept.includes(l)).join("\n"),
          "antigravity",
        ),
      ),
    ).toEqual(at(n));
  }

  // Status mapping (skipped -> completed, failed -> pending) and a failed result changes nothing.
  const extra = [
    JSON.stringify({
      step_index: 0,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "update_steps",
          args: {
            steps: [
              { title: "One", status: "done" },
              { title: "Two", status: "skipped" },
              { title: "Three", status: "failed" },
            ],
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: "Created At: x\nCompleted At: y\nOK",
    }),
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        {
          name: "update_steps",
          args: { steps: [{ title: "Ignored", status: "done" }] },
        },
      ],
    }),
    JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "GENERIC",
      status: "ERROR",
      content: "bad steps",
    }),
  ].join("\n");
  expect(foldTasks(parseLines(extra, "antigravity")).list).toEqual([
    { id: "1", subject: "One", active: null, status: "completed" },
    { id: "2", subject: "Two", active: null, status: "completed" },
    { id: "3", subject: "Three", active: null, status: "pending" },
  ]);
});

test("Antigravity's background tasks track run_command, manage_task, notifications, and restarts", () => {
  // Real transcript of 3 background commands in agy 1.5.17 (docs/antigravity/E5.org).
  const bgLines = readFileSync(
    join(import.meta.dir, "fixtures", "antigravity", "background.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n");
  const at = (n: number) =>
    foldTasks(parseLines(bgLines.slice(0, n).join("\n"), "antigravity"));
  const log = (id: string) =>
    `/tmp/ama-agy-e5/gemini/ama/e5/brain/62b864ba-0e74-4077-899d-e460e46a54ed/.system_generated/tasks/${id}.log`;

  // Line 4 (step 3): first background command started.
  expect(at(4).background).toEqual([
    {
      id: "task-3",
      kind: "shell",
      title: "First background task",
      status: "running",
      started: "2026-11-26T13:38:20Z",
      outcome: null,
      output: log("task-3"),
    },
  ]);
  // Line 6 (step 5): manage_task status reports DONE before the notification arrives.
  expect(at(6).background[0]).toMatchObject({
    id: "task-3",
    status: "completed",
    outcome: "completed",
  });
  // Line 7 (step 6): finished notification records the exit code.
  expect(at(7).background[0]).toMatchObject({
    id: "task-3",
    status: "completed",
    outcome: "completed (exit code 0)",
  });
  // Line 12 (step 11): second task status DONE, then line 13 (step 12): failed exit code 2.
  expect(at(12).background[1]).toMatchObject({
    id: "task-9",
    title: "Second background task",
    status: "completed",
    outcome: "completed",
  });
  expect(at(13).background[1]).toMatchObject({
    id: "task-9",
    status: "failed",
    outcome: "failed with exit code 2",
  });
  // Line 18 (step 17): third task checked while RUNNING.
  expect(at(18).background[2]).toMatchObject({
    id: "task-15",
    title: "Third background task",
    status: "running",
    outcome: null,
    output: log("task-15"),
  });
  // Line 21 (step 20): manage_task kill marks it stopped.
  expect(at(21).background[2]).toMatchObject({
    id: "task-15",
    status: "stopped",
    outcome: "stopped",
  });
  // Line 22 (step 21): canceled notification keeps it stopped.
  expect(at(bgLines.length).background).toEqual([
    {
      id: "task-3",
      kind: "shell",
      title: "First background task",
      status: "completed",
      started: "2026-11-26T13:38:20Z",
      outcome: "completed (exit code 0)",
      output: log("task-3"),
    },
    {
      id: "task-9",
      kind: "shell",
      title: "Second background task",
      status: "failed",
      started: "2026-11-26T13:38:27Z",
      outcome: "failed with exit code 2",
      output: log("task-9"),
    },
    {
      id: "task-15",
      kind: "shell",
      title: "Third background task",
      status: "stopped",
      started: "2026-11-26T13:38:36Z",
      outcome: "stopped",
      output: log("task-15"),
    },
  ]);

  // Every prefix matches after filtering with ANTIGRAVITY_TASK_LINES.
  const kept = bgLines.filter((line) =>
    ANTIGRAVITY_TASK_LINES.some((p) => line.includes(p)),
  );
  for (let n = 1; n <= bgLines.length; n++) {
    const prefix = bgLines.slice(0, n);
    expect(
      foldTasks(
        parseLines(
          prefix.filter((l) => kept.includes(l)).join("\n"),
          "antigravity",
        ),
      ),
    ).toEqual(at(n));
  }

  // E1's transcript_full.jsonl: background task-11 completes with exit code 0,
  // and grep filtering matches at every prefix.
  const e1Lines = readFileSync(
    join(import.meta.dir, "fixtures", "antigravity", "transcript_full.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n");
  const e1Fold = (some: string[]) =>
    foldTasks(parseLines(some.join("\n"), "antigravity"));
  expect(e1Fold(e1Lines).background).toEqual([
    {
      id: "task-11",
      kind: "shell",
      title: "Sleep and echo done",
      status: "completed",
      started: "2026-11-26T00:03:40Z",
      outcome: "completed (exit code 0)",
      output:
        "/tmp/ama-agy-scratch/gemini/antigravity-cli/brain/114600cd-f536-4576-9d7e-f41f20897926/.system_generated/tasks/task-11.log",
    },
  ]);
  const e1Kept = e1Lines.filter((line) =>
    ANTIGRAVITY_TASK_LINES.some((p) => line.includes(p)),
  );
  for (let n = 1; n <= e1Lines.length; n++) {
    const prefix = e1Lines.slice(0, n);
    expect(e1Fold(prefix.filter((l) => e1Kept.includes(l)))).toEqual(
      e1Fold(prefix),
    );
  }

  // Truncated output notification and server restart notice.
  const synthetic = [
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "run_command", args: { CommandLine: "long-cmd" } }],
    }),
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-11-26T14:00:00Z",
      content:
        "Created At: x\nTool is running as a background task with task id: s/task-2\nTask logs are available at: file:///tmp/s/.system_generated/tasks/task-2.log",
    }),
    JSON.stringify({
      step_index: 3,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content:
        '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T14:01:00Z sender=s/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "s/task-2" finished with result:\nThe tool\'s output was truncated due to being too long.\n\nHere is a preview with the middle of the output truncated:\nCommand exited with code 0.\n\nCommand output:\nCommand exited with code 9.\n</SYSTEM_MESSAGE>',
    }),
    JSON.stringify({
      step_index: 4,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 99" } }],
    }),
    JSON.stringify({
      step_index: 5,
      source: "MODEL",
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-11-26T14:02:00Z",
      content:
        "Created At: x\nTool is running as a background task with task id: s/task-5\nTask logs are available at: file:///tmp/s/.system_generated/tasks/task-5.log",
    }),
    JSON.stringify({
      step_index: 6,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content:
        "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T14:03:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>",
    }),
  ];
  expect(e1Fold(synthetic).background).toEqual([
    {
      id: "task-2",
      kind: "shell",
      title: "long-cmd",
      status: "completed",
      started: "2026-11-26T14:00:00Z",
      outcome: "completed (exit code 0)",
      output: "/tmp/s/.system_generated/tasks/task-2.log",
    },
    {
      id: "task-5",
      kind: "shell",
      title: "sleep 99",
      status: "stopped",
      started: "2026-11-26T14:02:00Z",
      outcome: "stopped",
      output: "/tmp/s/.system_generated/tasks/task-5.log",
    },
  ]);
});
