// The recently closed agents, as the server, the page, and the CLI share
// them: the query parameters of GET /api/closed and their checks, its JSON,
// and the day groups. The server owns the rest; see src/server/closed.ts.
//
// The page bundle imports this file, so, like view.ts, it imports only types
// and page-safe code, and uses no server APIs.

import type { Link } from "../ai/summary.ts";
import type { ToolCall } from "../runner/record.ts";
import type { ManualStatus } from "../server/state.ts";
import { paramErrors, type SessionJson, unknownMachine } from "./view.ts";

export const CLOSED_PARAMS = ["machine", "search", "before"] as const;

export interface ClosedQuery {
  /** "all", or a machine's ID or label. */
  machine: string;
  /** Text to find, ignoring case, in the work, next step, title, name, workspace, tab, cwd, and labels. */
  search: string;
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
    before: null,
  };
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
  closedAt: string;
  /** "dashboard" when the dashboard's Close action closed it. */
  closedBy: "dashboard" | "herdr";
  /** Why a runner's agent closed, from its record, such as "the runner died". Null for an agent of Herdr. */
  reason: string | null;
  /** The machine's label. */
  machine: string;
  workspaceLabel: string | null;
  tabLabel: string;
  /** The agent program, such as claude or codex. */
  agent: string | null;
  /** The agent's name in Herdr. */
  name: string | null;
  /** The terminal title. Claude sets it to the session's topic. */
  title: string | null;
  cwd: string | null;
  /** The labels the agent had when it closed: its own and its workspace's. */
  labels: string[];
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
  /** The agent did something after its summary ran. */
  outdated: boolean;
  lastActivity: string | null;
  /** A shell command for the entry's machine that resumes the session in its directory. */
  resume: string | null;
  /**
   * POST /api/closed/<id>/resume can start the agent again: a runner's
   * agent, one of a harness that a runner continues, or config.yaml's
   * agent-commands names its program.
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
   * ran then, from its record. Null when no turn ran, and for an agent of
   * Herdr.
   */
  cutOff: { call: ToolCall | null } | null;
}

/**
 * What the conversation page says at its end about a turn that the agent's
 * close cut off: what may have happened, and what the harness tells its
 * model about the call at a resume (docs/runtime/E4.org). `shown` says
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

/** The entries, newest first, by the day they closed: "Today", "Yesterday", then dates such as "Fri 30 Oct". */
export function dayGroups<T extends { closedAt: string }>(
  entries: readonly T[],
  now: number,
): { label: string; entries: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const label = dayLabel(Date.parse(entry.closedAt), now);
    const group = groups.get(label) ?? [];
    group.push(entry);
    groups.set(label, group);
  }
  return [...groups].map(([label, entries]) => ({ label, entries }));
}

function dayLabel(ms: number, now: number): string {
  const today = new Date(now);
  const yesterday = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - 1,
  );
  const day = new Date(ms);
  if (day.toDateString() === today.toDateString()) return "Today";
  if (day.toDateString() === yesterday.toDateString()) return "Yesterday";
  // Within 365 days, the weekday tells two years' dates apart.
  return day.toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}
