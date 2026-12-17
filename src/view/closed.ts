// The recently closed agents, as the server, the page, and the CLI share
// them: the query parameters of GET /api/closed and their checks, its JSON,
// and the day groups. The server owns the rest; see src/server/closed.ts.
//
// The page bundle imports this file, so, like view.ts, it imports only types
// and page-safe code, and uses no server APIs.

import type { Link } from "../ai/summary.ts";
import type { ContextUse } from "../conversation/entries.ts";
import type { ModelSetting } from "../conversation/model.ts";
import type { AgentRecord, ToolCall } from "../runner/record.ts";
import type { ManualStatus } from "../server/state.ts";
import type { ProgressEntry } from "./meta.ts";
import type { Pin } from "./pins.ts";
import { paramErrors, type SessionJson, unknownMachine } from "./view.ts";
import type { Wait } from "./waits.ts";

/** The API path of a closed agent, or one of its actions (`resume`, `refresh`, `forget`, `log`, `conversation`, `entry`). */
export const closedApiPath = (
  machine: string,
  agentId: string,
  action?: string,
): string =>
  `/api/closed/${encodeURIComponent(machine)}/${encodeURIComponent(agentId)}${action ? `/${action}` : ""}`;

export const CLOSED_GROUPS = ["day", "week", "workspace"] as const;
export type ClosedGroup = (typeof CLOSED_GROUPS)[number];

export const CLOSED_PARAMS = ["machine", "search", "runs", "before"] as const;

export interface ClosedQuery {
  /** "all", or a machine's ID or label. */
  machine: string;
  /** Text to find, ignoring case, in the work, next step, name, workspace, cwd, and labels. */
  search: string;
  /** Whether the list holds the agents of routines' runs, which it leaves out by default (runs=1). */
  runs: boolean;
  /** The page starts after this place in the list, or with the newest entry when null. */
  before: Cursor | null;
}

/**
 * A place in the list, which runs newest first, and by ID among entries
 * closed at the same time. A page that starts after it stays right when
 * entries come or go between pages.
 */
export interface Cursor {
  closedAt: number;
  id: string;
}

/** The cursor as the `before` parameter. Clients pass it on as it is. */
export const cursorText = (c: Cursor) => `${c.closedAt}_${c.id}`;

/**
 * Reads the query of GET /api/closed. A bad parameter adds an error and
 * keeps its default; the server answers 400 with all errors.
 */
export function parseClosedQuery(
  params: URLSearchParams,
  machines: readonly { id: string; label: string }[],
): { query: ClosedQuery; errors: string[] } {
  const errors = paramErrors(params, CLOSED_PARAMS);
  const machine = params.get("machine") ?? "all";
  errors.push(...unknownMachine(machine, machines));
  const query: ClosedQuery = {
    machine,
    search: params.get("search") ?? "",
    runs: params.get("runs") === "1",
    before: null,
  };
  const runs = params.get("runs");
  if (runs !== null && runs !== "1" && runs !== "0")
    errors.push(`runs must be 1 or 0, not "${runs}"`);
  const before = params.get("before");
  if (before !== null) {
    const [, closedAt = "", id = ""] = /^(\d+)_(.+)$/.exec(before) ?? [];
    if (Number.isSafeInteger(Number(closedAt)) && id) {
      query.before = { closedAt: Number(closedAt), id };
    } else {
      errors.push("before must be a cursor that an earlier answer gave");
    }
  }
  return { query, errors };
}

/** The answer of GET /api/closed. */
export interface ClosedAgentsJson {
  /** The labels of the machines the server lists, for the page's select. */
  machines: string[];
  /** The newest 100 matches, newest first. */
  entries: ClosedAgentJson[];
  /** The `before` parameter of the next page, or null after the last. */
  before: string | null;
}

/** One closed agent, with what the dashboard knew about it when it left. */
export interface ClosedAgentJson {
  id: string;
  /** The agent's own ID, which its agent links name (src/page/agent-links.ts). */
  agentId: string;
  closedAt: string;
  /** Why the agent closed, from its record, such as "the runner died". */
  reason: string;
  /** The machine's label. */
  machine: string;
  /** The workspace's ID on its machine. */
  workspaceId: string;
  workspaceLabel: string | null;
  /** The agent program, such as claude or codex. */
  agent: string | null;
  /** The agent's name. */
  name: string | null;
  cwd: string | null;
  /** The labels the agent had when it closed: its own and its workspace's. */
  labels: string[];
  /** The agent's pins, which outlive its close (src/view/pins.ts). */
  pins: Pin[];
  session: SessionJson | null;
  work: string | null;
  /** The status set by hand, else the summary's status. Null without either. */
  status: ManualStatus | null;
  /** The status Robert set by hand before the agent closed. */
  manualStatus: ManualStatus | null;
  next: string | null;
  links: Link[];
  /** The full paths of the files that the summary names, on the agent's machine. */
  files: string[];
  summarizedAt: string | null;
  milestone?: ProgressEntry;
  /** The agent did something after its summary ran. */
  outdated: boolean;
  lastActivity: string | null;
  /** The model and effort that the agent used when it closed, or null when none is known. */
  model: ModelSetting | null;
  /** How full the model's context was when the agent closed, or null when unknown. */
  context: ContextUse | null;
  /** The session's accumulated cost when the agent closed, or null when absent. */
  cost?: AgentRecord["cost"] | null;
  /** A shell command for the entry's machine that resumes the session in its directory. */
  resume: string | null;
  /**
   * POST /api/closed/<machine>/<id>/resume can start the agent again: a
   * runner's agent, or one of a harness that a runner continues.
   */
  resumable: boolean;
  /** The path of the end of the runner's log, for a runner's agent. */
  log: string | null;
  /** The path of the read-only conversation page, when the dashboard reads the transcript. */
  conversation: string | null;
  /** The transcript is gone, so there is nothing to resume or read. */
  transcriptDeleted: boolean;
  /**
   * The turn that ran when a runner's agent closed, with the tool call that
   * ran then, from its record. Null when no turn ran.
   */
  cutOff: { call: ToolCall | null } | null;
  /** The agent's waits, which prompt it after a resume when they fire (src/view/waits.ts). */
  waits: Wait[];
}

/**
 * What the conversation page says at its end about a turn that the agent's
 * close cut off: what may have happened, and what the harness tells its
 * model about the call at a resume (BRIEF.org, "A harness that dies in a turn"). `shown` says
 * whether the transcript holds the call: Claude writes it about 0.1 s late.
 */
export function cutOffText(
  harness: string | null,
  call: ToolCall | null,
  shown: boolean,
): string {
  const ended = "The agent's process ended during this turn.";
  if (!call) return `${ended} A reply that it was writing then is lost.`;
  const ran = `${ended} ${call.tool} ran then: ${call.title}\nIt may have run in part or in full, so check before you go on.`;
  const resume: Record<string, string> = {
    claude: shown
      ? "At a resume, Claude tells its model that the outcome of the call is unknown, and that it should check."
      : "Claude's transcript does not hold the call, so at a resume its model does not know that it ran, and may run it again.",
    codex:
      "At a resume, Codex tells its model only that the call was aborted, so it may run it again.",
    pi: "At a resume, Pi tells its model only that the call had no result, so it may run it again.",
  };
  const note = resume[harness ?? ""];
  return note ? `${ran} ${note}` : ran;
}

/** A group of closed entries for one calendar day or week. */
export interface TimeClosedGroup<T> {
  /** Stable local-date key (`"day:YYYY-MM-DD"` or `"week:YYYY-MM-DD"` for the Monday). */
  key: string;
  label: string;
  entries: T[];
}

function localDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Local midnight of the Monday that starts the week of `ms`. */
function startOfWeek(ms: number): Date {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

/** The entries, newest first, by the day they closed: "Today", "Yesterday", then dates such as "Fri 30 Oct". */
export function dayGroups<T extends { closedAt: string }>(
  entries: readonly T[],
  now: number,
): TimeClosedGroup<T>[] {
  const groups = new Map<string, TimeClosedGroup<T>>();
  for (const entry of entries) {
    const ms = Date.parse(entry.closedAt);
    const key = `day:${localDateKey(new Date(ms))}`;
    const existing = groups.get(key);
    if (existing) {
      existing.entries.push(entry);
    } else {
      groups.set(key, {
        key,
        label: dayLabel(ms, now),
        entries: [entry],
      });
    }
  }
  return [...groups.values()];
}

/** The entries, newest first, by the Monday–Sunday week they closed: "This week", "Last week", or "Week of 16 Nov". */
export function weekGroups<T extends { closedAt: string }>(
  entries: readonly T[],
  now: number,
): TimeClosedGroup<T>[] {
  const groups = new Map<string, TimeClosedGroup<T>>();
  for (const entry of entries) {
    const ms = Date.parse(entry.closedAt);
    const key = `week:${localDateKey(startOfWeek(ms))}`;
    const existing = groups.get(key);
    if (existing) {
      existing.entries.push(entry);
    } else {
      groups.set(key, {
        key,
        label: weekLabel(ms, now),
        entries: [entry],
      });
    }
  }
  return [...groups.values()];
}

/** A group of closed entries that belonged to one workspace on one machine. */
export interface WorkspaceClosedGroup<T> {
  /** Unique key across machines: "<machine>/<workspaceId>". */
  key: string;
  machine: string;
  workspaceId: string;
  /** The workspace's display name, falling back to its ID or "—". */
  label: string;
  /** The newest close time among the group's entries (ISO string). */
  closedAt: string;
  entries: T[];
}

/** The workspace group key of a closed entry. */
export function workspaceGroupKey(
  entry: Pick<ClosedAgentJson, "machine" | "workspaceId">,
): string {
  return `${entry.machine}/${entry.workspaceId}`;
}

/**
 * The entries, newest first, grouped by workspace on its machine, ordered by
 * each workspace's most recently closed entry.
 */
export function workspaceGroups<
  T extends Pick<
    ClosedAgentJson,
    "machine" | "workspaceId" | "workspaceLabel" | "closedAt"
  >,
>(entries: readonly T[]): WorkspaceClosedGroup<T>[] {
  const groups = new Map<string, WorkspaceClosedGroup<T>>();
  for (const entry of entries) {
    const key = workspaceGroupKey(entry);
    const existing = groups.get(key);
    if (existing) {
      if (
        !existing.entries.some((e) => e.workspaceLabel) &&
        entry.workspaceLabel
      )
        existing.label = entry.workspaceLabel;
      existing.entries.push(entry);
    } else {
      groups.set(key, {
        key,
        machine: entry.machine,
        workspaceId: entry.workspaceId,
        label: entry.workspaceLabel ?? (entry.workspaceId || "—"),
        closedAt: entry.closedAt,
        entries: [entry],
      });
    }
  }
  return [...groups.values()];
}

/** The day of `ms` as a group's label: "Today", "Yesterday", or a date such as "Fri 30 Oct". */
export function dayLabel(ms: number, now: number): string {
  const today = new Date(now);
  const yesterday = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - 1,
  );
  const day = new Date(ms);
  if (day.toDateString() === today.toDateString()) return "Today";
  if (day.toDateString() === yesterday.toDateString()) return "Yesterday";
  // Include the year for dates in earlier years, since closed entries stay until forgotten.
  return day.toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    ...(day.getFullYear() !== today.getFullYear() && { year: "numeric" }),
  });
}

/** The Monday–Sunday week of `ms` as a group's label: "This week", "Last week", or "Week of 16 Nov". */
export function weekLabel(ms: number, now: number): string {
  const today = new Date(now);
  const thisMonday = startOfWeek(now);
  const lastMonday = new Date(
    thisMonday.getFullYear(),
    thisMonday.getMonth(),
    thisMonday.getDate() - 7,
  );
  const monday = startOfWeek(ms);
  const key = localDateKey(monday);
  if (key === localDateKey(thisMonday)) return "This week";
  if (key === localDateKey(lastMonday)) return "Last week";
  const date = monday.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    ...(monday.getFullYear() !== today.getFullYear() && { year: "numeric" }),
  });
  return `Week of ${date}`;
}
