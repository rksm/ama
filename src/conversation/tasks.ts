// An agent's task list and background tasks, folded from the items of its
// whole transcript (readTasks in read.ts).
//
// - Claude Code keeps its task list with TaskCreate and TaskUpdate (or
//   TodoWrite in older versions), where a TaskCreate result names the new
//   task's ID and TaskUpdate names the task by it. Its background tasks are
//   Bash calls with run_in_background and Monitor watches, whose ends come in
//   <task-notification> or TaskStop.
// - Antigravity keeps a step checklist with update_steps, which replaces the
//   whole list on each call (`steps: [{title, status}]`, where `status` is
//   pending, in_progress, done, skipped, or failed; done and skipped count as
//   completed for the task list, failed stays open so the list stays visible).
//   Its background tasks are `run_command` calls that outlive WaitMsBeforeAsync,
//   checked or killed with `manage_task`, and ended by a system message
//   (docs/antigravity/E5.org).
//
// The fold reads the parser's items, so a call's result applies the call:
// a failed call changes nothing. A monitor ends at its timeout, at most an
// hour after its start, so one that is past it counts as expired: Claude
// records no end when it quit while the monitor ran.
//
// lessismore: a background shell that Claude did not report ended, as when
// Claude quit while it ran, stays "running". Revisit when such shells show
// up in the overview: Claude may record its restart.
//
// The page imports this file, so it uses no Bun or DOM APIs.

import type { Item } from "./entries.ts";

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface Task {
  id: string;
  subject: string;
  /** The line that Claude shows while the task runs, such as "Running the tests". */
  active: string | null;
  status: TaskStatus;
}

export interface BackgroundTask {
  /** The task ID, such as Claude's "bx5rh3rd2" or Antigravity's "task-11". It names the task's output file. */
  id: string;
  kind: "shell" | "monitor";
  /** The call's description, or its command. */
  title: string;
  /**
   * "running" until the end, then the notification's status: "completed",
   * "failed", "killed", or "stopped". A monitor past its timeout is "expired".
   */
  status: string;
  /** When the call's result came. */
  started: string | null;
  /** The end as the harness words it, such as "completed (exit code 0)", or null while it runs. */
  outcome: string | null;
  /**
   * The output file as the harness names it: under Claude's temp folder, or
   * under Antigravity's brain folder. A monitor gets it only at its end.
   */
  output: string | null;
}

export interface Tasks {
  list: Task[];
  /** Oldest first. */
  background: BackgroundTask[];
}

// The starts of the results that the fold reads.
const CREATED = /^Task #(\S+) created successfully/;
const SHELL_STARTED =
  /^Command running in background with ID: (\w+)\. Output is being written to: (\S+\.output)/;
const MONITOR_STARTED = /^Monitor started \(task (\w+)/;
const AGY_TASK_STARTED =
  /^Tool is running as a background task with task id: (?:[^\s/]+\/)?([A-Za-z0-9][A-Za-z0-9-]{0,63})(?:\n|$)/;
const AGY_TASK_LOG =
  /^(?:Task logs are available at|Log): (file:\/\/\S+|\/\S+)/m;
const AGY_TASK_STATUS = /^Status: (\w+)/m;
const AGY_TASK_NOTICE =
  /\[Message\] [^\n]*content=Task id "([^"]+)" (finished|was canceled) with result:\n([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>|$)/;
const AGY_RESTART_NOTICE =
  /\[Notice\] [^\n]*background tasks have been stopped due to server restart/;
/** Monitor's default timeout, and the most it takes. */
const MONITOR_TIMEOUT_MS = 300_000;
const MONITOR_MAX_MS = 3_600_000;

/**
 * Text that each transcript line the fold needs holds, as Claude stores it:
 * the calls, the results that succeeded, and the notifications. read.ts greps
 * the transcript for them. A call whose result the grep misses, such as a
 * failed one, changes nothing.
 */
export const TASK_LINES = [
  '"name":"TaskCreate"',
  '"name":"TaskUpdate"',
  '"name":"TodoWrite"',
  '"name":"TaskStop"',
  '"name":"Monitor"',
  '"run_in_background":true',
  "created successfully",
  "Updated task #",
  "Todos have been modified successfully",
  "Command running in background with ID",
  "Monitor started (task",
  "Successfully stopped task",
  "<task-notification>",
];

/**
 * Text that each Antigravity transcript line the fold needs holds:
 * `update_steps`, `run_command`, and `manage_task` calls, their results,
 * and the system messages that end background tasks (docs/antigravity/E3.org,
 * docs/antigravity/E5.org).
 */
export const ANTIGRAVITY_TASK_LINES = [
  '"type":"USER_INPUT"',
  '"name":"update_steps"',
  '\\nOK"',
  '"name":"run_command"',
  '"name":"manage_task"',
  "Tool is running as a background task with task id:",
  "\\nStatus: ",
  'cancelled."',
  'canceled."',
  'content=Task id \\"',
  "background tasks have been stopped due to server restart",
];

/** The harnesses whose transcripts `readTasks` reads for a task list. */
export const TASK_AGENTS: readonly string[] = ["claude", "antigravity"];

const STATUSES: readonly string[] = ["pending", "in_progress", "completed"];
const isStatus = (s: unknown): s is TaskStatus =>
  typeof s === "string" && STATUSES.includes(s);
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);

/** Maps an Antigravity `update_steps` status onto the dashboard's task status. */
function stepStatus(status: unknown): TaskStatus {
  if (status === "in_progress") return "in_progress";
  if (status === "done" || status === "skipped") return "completed";
  return "pending";
}

export function foldTasks(items: readonly Item[], now = Date.now()): Tasks {
  let list: Task[] = [];
  const background = new Map<string, BackgroundTask>();
  /** When each monitor times out, in ms since the epoch. */
  const timeouts = new Map<string, number>();
  const calls = new Map<string, Extract<Item, { kind: "call" }>>();
  for (const item of items) {
    if (item.kind === "call") calls.set(item.id, item);
    if (item.kind === "context" && item.label === "task-notification") {
      notified(background, item.text);
    } else if (item.kind === "context" && item.label === "system") {
      agyNotified(background, item.text);
    }
    if (item.kind !== "result" || item.error) continue;
    const call = calls.get(item.id);
    if (!call) continue;
    // The input of these tools is pretty JSON. Bash's and run_command's is the command.
    const input =
      call.tool === "Bash" || call.tool === "run_command"
        ? {}
        : json(call.input);
    if (call.tool === "TaskCreate") {
      const id = item.output.match(CREATED)?.[1];
      const subject = text(input.subject);
      if (!id || !subject) continue;
      // The dashboard's choice: once every task is done, the next task
      // starts a new list, so that the count covers the work at hand.
      if (list.every((t) => t.status === "completed")) list = [];
      list.push({
        id,
        subject,
        active: text(input.activeForm),
        status: "pending",
      });
    } else if (call.tool === "TaskUpdate") {
      const task = list.find((t) => t.id === String(input.taskId));
      if (!task) continue;
      if (input.status === "deleted") {
        list = list.filter((t) => t !== task);
        continue;
      }
      if (isStatus(input.status)) task.status = input.status;
      task.subject = text(input.subject) ?? task.subject;
      task.active = text(input.activeForm) ?? task.active;
    } else if (call.tool === "TodoWrite" && Array.isArray(input.todos)) {
      list = input.todos.flatMap((todo: Record<string, unknown>, i) => {
        const subject = text(todo?.content);
        return subject
          ? [
              {
                id: String(i + 1),
                subject,
                active: text(todo.activeForm),
                status: isStatus(todo.status) ? todo.status : "pending",
              },
            ]
          : [];
      });
    } else if (call.tool === "update_steps" && Array.isArray(input.steps)) {
      list = input.steps.flatMap((step: Record<string, unknown>, i) => {
        const subject = text(step?.title);
        return subject
          ? [
              {
                id: String(i + 1),
                subject,
                active: null,
                status: stepStatus(step.status),
              },
            ]
          : [];
      });
    } else if (call.tool === "Bash" || call.tool === "Monitor") {
      const shell = call.tool === "Bash";
      const [, id, output] =
        item.output.match(shell ? SHELL_STARTED : MONITOR_STARTED) ?? [];
      if (!id) continue;
      background.set(id, {
        id,
        kind: shell ? "shell" : "monitor",
        title: text(input.description) ?? call.title,
        status: "running",
        started: item.time,
        outcome: null,
        output: output ?? null,
      });
      // A persistent monitor's result names no expiry.
      if (!shell && item.time && item.output.includes("expires in")) {
        const ms = Number(input.timeout_ms) || MONITOR_TIMEOUT_MS;
        timeouts.set(id, Date.parse(item.time) + Math.min(ms, MONITOR_MAX_MS));
      }
    } else if (call.tool === "TaskStop") {
      // A stop often comes without a notification.
      const task = background.get(String(input.task_id ?? input.shell_id));
      if (task?.status === "running") {
        task.status = "stopped";
        task.outcome = "stopped";
      }
    } else if (call.tool === "run_command") {
      const id = item.output.match(AGY_TASK_STARTED)?.[1];
      if (!id) continue;
      const args =
        call.arguments && typeof call.arguments === "object"
          ? (call.arguments as Record<string, unknown>)
          : {};
      background.set(id, {
        id,
        kind: "shell",
        title: text(args.toolSummary) ?? call.title,
        status: "running",
        started: item.time,
        outcome: null,
        output: agyLogPath(item.output),
      });
    } else if (call.tool === "manage_task") {
      const id = agyTaskId(input.TaskId);
      const task = id ? background.get(id) : undefined;
      if (!task) continue;
      task.output = agyLogPath(item.output) ?? task.output;
      if (input.Action === "kill") {
        if (task.status === "running") {
          task.status = "stopped";
          task.outcome = "stopped";
        }
      } else if (input.Action === "status" && task.status === "running") {
        const state = item.output.match(AGY_TASK_STATUS)?.[1]?.toUpperCase();
        if (state === "DONE") {
          task.status = "completed";
          task.outcome = "completed";
        } else if (state === "ERROR" || state === "FAILED") {
          task.status = "failed";
          task.outcome = "failed";
        } else if (
          state === "CANCELED" ||
          state === "CANCELLED" ||
          state === "KILLED"
        ) {
          task.status = "stopped";
          task.outcome = "stopped";
        }
      }
    }
  }
  for (const [id, end] of timeouts) {
    const task = background.get(id);
    if (task?.status === "running" && end < now) {
      task.status = "expired";
      task.outcome = "expired";
    }
  }
  return { list, background: [...background.values()] };
}

/** Applies a notification's end to its task. A monitor's event has no status. */
function notified(background: Map<string, BackgroundTask>, xml: string): void {
  const field = (name: string) =>
    xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1];
  const task = background.get(field("task-id") ?? "");
  const status = field("status");
  if (!task || !status) return;
  task.status = status;
  // Such as 'Background command "Run the tests" completed (exit code 0)'.
  const summary = unescapeXml(field("summary") ?? "");
  task.outcome = summary.match(/" ([^"]*)$/)?.[1] ?? status;
  task.output = field("output-file") ?? task.output;
}

/**
 * Applies an Antigravity system message to its background task: a finished
 * or canceled task notification, or a server restart that stopped every
 * running background task.
 */
function agyNotified(
  background: Map<string, BackgroundTask>,
  message: string,
): void {
  if (AGY_RESTART_NOTICE.test(message)) {
    for (const task of background.values()) {
      if (task.status === "running") {
        task.status = "stopped";
        task.outcome = "stopped";
      }
    }
    return;
  }
  const match = message.match(AGY_TASK_NOTICE);
  if (!match) return;
  const [, rawId, verb, body = ""] = match;
  const id = agyTaskId(rawId);
  const task = id ? background.get(id) : undefined;
  if (!task) return;
  task.output = agyLogPath(body) ?? task.output;
  if (verb === "was canceled") {
    task.status = "stopped";
    task.outcome = "stopped";
    return;
  }
  // Exit status sits before Command output: / Output:, also after a truncation header.
  const head = body.split(/^\s*(?:Command output|Output):/m, 1)[0] ?? body;
  const exit = head.match(
    /^\s*(?:The c|C)ommand exited with code (\d+)\./m,
  )?.[1];
  if (exit === "0") {
    task.status = "completed";
    task.outcome = "completed (exit code 0)";
  } else if (exit !== undefined) {
    task.status = "failed";
    task.outcome = `failed with exit code ${exit}`;
  } else {
    task.status = "completed";
    task.outcome = "completed";
  }
}

/** Short task ID from Antigravity's "<session ID>/task-N" or "task-N". */
function agyTaskId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.includes("/")
    ? value.slice(value.lastIndexOf("/") + 1)
    : value;
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(id) ? id : null;
}

/** Absolute path of an Antigravity task log from a `file://` URI or path. */
function agyLogPath(output: string): string | null {
  const raw = output.match(AGY_TASK_LOG)?.[1];
  if (!raw) return null;
  if (!raw.startsWith("file://")) return raw;
  const path = raw.slice("file://".length);
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

const unescapeXml = (s: string) =>
  s
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");

function json(input: string): Record<string, unknown> {
  try {
    const value = JSON.parse(input);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

/** Whether there is anything to show: a task that is not done, or a running background task. */
export function hasOpenTasks({ list, background }: Tasks): boolean {
  return (
    list.some((t) => t.status !== "completed") ||
    background.some((b) => b.status === "running")
  );
}
