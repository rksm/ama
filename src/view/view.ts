// The dashboard's view: which agents show for a set of filters, with their
// merged status, in which order and in which groups. The page renders it as
// HTML, GET /api/agents returns it as JSON, and the CLI prints that JSON. One
// module for all three keeps them alike.
//
// The page bundle imports this file, so it imports only types and uses no
// server APIs.

import type { Link } from "../ai/summary.ts";
import type { ContextUse } from "../conversation/entries.ts";
import type { PendingQuestion } from "../conversation/question.ts";
import type { Tasks } from "../conversation/tasks.ts";
import type {
  BranchLink,
  CacheCall,
  ConversationRef,
  RequestView,
} from "../runner/record.ts";
import type {
  AgentView,
  Cleanup,
  Clippy,
  ManualStatus,
  Progress,
  State,
  TargetInfo,
  TargetStatus,
  WorkspaceView,
} from "../server/state.ts";
import type { McpIssue } from "../shared/mcp.ts";
import type { KeepWarm } from "./keep-warm.ts";
import type { CitedText } from "./meta.ts";
import {
  type ClosedWorkerSummary,
  groupClosedWorkers,
  resolveSwarmRoots,
  type SwarmSummary,
  swarmAddress,
} from "./swarms.ts";
import type { Wait } from "./waits.ts";

export type Status =
  | "blocked"
  | "working"
  | "needs_you"
  | "in_progress"
  | "done"
  | "unsummarized"
  | "silenced";

export const STATUS: Record<Status, { label: string; order: number }> = {
  blocked: { label: "Blocked", order: 0 },
  working: { label: "Working", order: 1 },
  needs_you: { label: "Needs you", order: 2 },
  in_progress: { label: "In progress", order: 3 },
  done: { label: "Done", order: 4 },
  unsummarized: { label: "Not summarized", order: 5 },
  silenced: { label: "Silenced", order: 6 },
};
export const ALL_STATUSES = Object.keys(STATUS) as Status[];
/**
 * The statuses Robert can set by hand: those the AI gives, which hold until
 * the agent's next summary, and Silenced, which holds until the agent does
 * something.
 */
export const MANUAL_STATUSES: readonly (ManualStatus | "silenced")[] = [
  "needs_you",
  "in_progress",
  "done",
  "silenced",
];

/**
 * The page's "Show" buttons. None shows silenced agents: only the Silenced
 * chip does. "Your turn" shows the agents that stopped for Robert: to answer
 * them, or to review and close them.
 */
export const PRESETS = {
  all: ALL_STATUSES.filter((s) => s !== "silenced"),
  open: ["blocked", "working", "in_progress"],
  done: ["done"],
  you: ["blocked", "needs_you"],
  turn: ["blocked", "needs_you", "done"],
} satisfies Record<string, Status[]>;
export type Preset = keyof typeof PRESETS;

/** The preset whose statuses are exactly these, if any. */
export function presetOf(statuses: readonly Status[]): Preset | undefined {
  return (Object.keys(PRESETS) as Preset[]).find(
    (p) =>
      PRESETS[p].length === statuses.length &&
      PRESETS[p].every((s) => statuses.includes(s)),
  );
}

/**
 * A silence wins until the agent does something. A status set by hand wins
 * until the agent's next summary. Then the agent's state wins while it is
 * blocked or working. Otherwise the AI status shows.
 */
export function statusOf(agent: AgentView): Status {
  if (agent.silenced) return "silenced";
  if (agent.manualStatus) return agent.manualStatus;
  const state = agent.record.status;
  if (state === "blocked" || state === "working") return state;
  return agent.summary?.summary.status ?? "unsummarized";
}

/** The badge still groups each agent once. Filters can match both facts. */
export function attentionOf(agent: AgentView) {
  if (agent.silenced) return null;
  if (agent.record.status === "blocked") return "request";
  if (agent.manualStatus)
    return agent.manualStatus === "needs_you" ? "manual" : null;
  if (agent.summary?.summary.status === "needs_you") return "inferred";
  if (agent.swarm?.blocked) return "worker";
  return null;
}

export function attentionLabel(
  source: ReturnType<typeof attentionOf>,
  count: number,
) {
  switch (source) {
    case "request":
      return count === 1 ? "1 request" : `${count} requests`;
    case "inferred":
      return "Needs you · inferred";
    case "manual":
      return "Needs you · set by hand";
    case "worker":
      return count === 1 ? "1 worker blocked" : `${count} workers blocked`;
    case null:
      return "";
  }
}

export function isWorking({ record }: AgentView) {
  return (
    record.status === "working" ||
    record.runner.activity === "working" ||
    record.runner.activity === "starting"
  );
}

/** Visible continuations, including workers that are hidden on the overview. */
export function hasOngoingWork(agent: AgentView) {
  const { runner } = agent.record;
  return (
    !!agent.workers ||
    runner.background.length > 0 ||
    !!agent.tasks?.background.some((task) => task.status === "running") ||
    runner.queue.some((prompt) => !prompt.held)
  );
}

/** Never label a newer reply or prompt with an older tool action. */
export function latestAction(agent: AgentView) {
  const action = agent.observed?.actions?.at(-1);
  return action && action.at === agent.lastActivity ? action.text : undefined;
}

/** Show a cited dependency instead of warning about an idle agent.
 * Only fresh evidence can extend its grace period, never a summary refresh. */
function checkOn(
  agent: AgentView,
  now: number,
): Pick<Row, "advisory" | "waitingOn"> {
  if (
    agent.silenced ||
    attentionOf(agent) ||
    hasWaits(agent) ||
    hasOngoingWork(agent) ||
    agent.record.runner.closed
  )
    return {};
  const since = Math.max(agent.lastActivity ?? 0, agent.phaseSince ?? 0);
  const quiet = since > 0 && now - since >= 15 * 60_000;
  if (isWorking(agent)) {
    return quiet
      ? {
          advisory: `Working · no activity observed for ${shortAge(since, now)}`,
        }
      : {};
  }
  if (
    agent.outdated ||
    agent.summary?.summary.status !== "in_progress" ||
    agent.manualStatus === "done"
  )
    return {};
  // Some stored summaries include the prefix that the overview and CLI add.
  const dependency = agent.summary.summary.waitingOn;
  const text = dependency?.text.replace(/^waiting (?:on|for)(?:\s+|$)/i, "");
  if (dependency && text) {
    const waitingOn = { ...dependency, text };
    return now - waitingOn.at >= 24 * 3_600_000
      ? {
          waitingOn,
          advisory: `No update on this wait for ${shortAge(waitingOn.at, now)}`,
        }
      : { waitingOn };
  }
  return quiet
    ? {
        advisory: `Idle ${shortAge(since, now)} · unfinished work · no worker, background task or wait visible`,
      }
    : {};
}

export function rowStatuses({ agent, status }: Row): Status[] {
  if (status === "silenced") return [status];
  const matches: Status[] = [status];
  if (status !== "working" && isWorking(agent)) matches.push("working");
  const attention = attentionOf(agent);
  if (attention) {
    const tag =
      attention === "request" || attention === "worker"
        ? "blocked"
        : "needs_you";
    if (status !== tag) matches.push(tag);
  }
  return matches;
}

/** An idle agent with a turn that nobody has read since. Its conversation page marks it read. */
export const isUnread = (agent: AgentView) => agent.record.unread;

/** An agent that set a wait with `ama wait` (BRIEF.org, "Agent waits"). */
export const hasWaits = (agent: AgentView) =>
  (agent.record.runner.waits?.length ?? 0) > 0;

/** Only an idle agent is marked unread. An unread agent is unread already. */
export const canMarkUnread = (agent: AgentView) =>
  agent.record.status === "idle" && !agent.record.unread;

/** The agent's state as the page and the CLI name it: an unread agent is "unread". */
export const stateLabel = (state: string, unread: boolean) =>
  unread ? "unread" : state;

export const SORTS = [
  "date-desc",
  "date-asc",
  "age-desc",
  "age-asc",
  "status",
  "workspace",
  "workspace-order",
  "workspace-activity",
  "cache",
] as const;
export type Sort = (typeof SORTS)[number];

/**
 * A sort by its name. Links and saved views from before 2026-11-22 name
 * workspace-order "herdr".
 */
export function readSort(name: unknown): Sort | undefined {
  if (name === "herdr") return "workspace-order";
  return SORTS.find((s) => s === name);
}
export const GROUPS = [
  "workspace",
  "swarm",
  "status",
  "machine",
  "none",
] as const;
export type Group = (typeof GROUPS)[number];

// ---------------------------------------------------------------------------
// Labels
//
// Robert, or an agent through the CLI, gives agents and workspaces labels. An
// agent has its own labels and its workspace's. See BRIEF.org, "Labels".

/** In the label filter: the agents without a label. So no label has this name. */
export const NO_LABEL = "none";

/** In the label filter: before a label, the agents that lack it. No label name holds it. */
export const EXCLUDE = "!";

/** A term of the label filter: a label, or NO_LABEL, that the agent has or, after EXCLUDE, lacks. */
export function readLabelTerm(term: string): {
  label: string;
  excluded: boolean;
} {
  const excluded = term.startsWith(EXCLUDE);
  return { label: excluded ? term.slice(EXCLUDE.length) : term, excluded };
}

/**
 * The sorted terms of a label filter's query value, such as
 * "herdr,!urgent", or why it names none, for the overview's agents.
 */
export function readLabelFilter(value: string | null): string[] | string {
  const labels = [...new Set((value ?? "").split(",").filter(Boolean))].sort();
  const terms = labels.map(readLabelTerm);
  const bad = terms.flatMap(({ label }) =>
    label === NO_LABEL ? [] : (labelError(label) ?? []),
  );
  const included = terms.filter((t) => !t.excluded).map((t) => t.label);
  if (bad.length) return bad.join("; ");
  if (included.length > 1 && included.includes(NO_LABEL))
    return `give label=${NO_LABEL} without other labels, except those after "${EXCLUDE}": it shows those without a label`;
  if (new Set(terms.map((t) => t.label)).size < terms.length)
    return `give a label either with "${EXCLUDE}" or without, not both`;
  return labels;
}

/** What a label filter does with a label, or with NO_LABEL: show only those with it, hide them, or neither. */
export type LabelChoice = "off" | "include" | "exclude";

/** A click on a label in a label menu: off, then include, then exclude, then off again. */
export const NEXT_CHOICE: Record<LabelChoice, LabelChoice> = {
  off: "include",
  include: "exclude",
  exclude: "off",
};

export function labelChoice(
  terms: readonly string[],
  label: string,
): LabelChoice {
  if (terms.includes(label)) return "include";
  return terms.includes(EXCLUDE + label) ? "exclude" : "off";
}

/**
 * The label filter's terms with `choice` for `label`. Including "No label"
 * turns the other included labels off, and including any of them turns "No
 * label" off. Excluded labels stay.
 */
export function withLabelChoice(
  terms: readonly string[],
  label: string,
  choice: LabelChoice,
): string[] {
  const others = terms.filter((t) => {
    const term = readLabelTerm(t);
    const clashes =
      choice === "include" &&
      !term.excluded &&
      (label === NO_LABEL || term.label === NO_LABEL);
    return term.label !== label && !clashes;
  });
  if (choice === "include") others.push(label);
  if (choice === "exclude") others.push(EXCLUDE + label);
  return others.sort();
}

/** Whether `labels` pass the label filter's `terms`. */
export function matchesLabels(
  labels: readonly string[],
  terms: readonly string[],
): boolean {
  return terms
    .map(readLabelTerm)
    .every(
      ({ label, excluded }) =>
        (label === NO_LABEL ? labels.length === 0 : labels.includes(label)) !==
        excluded,
    );
}

/** Why `name` is no label name, or null when it is one. */
export function labelError(name: unknown): string | null {
  if (typeof name !== "string" || !/^[a-z0-9_-]{1,30}$/.test(name)) {
    return `a label holds 1 to 30 lowercase letters, digits, "-", or "_", not ${JSON.stringify(name)}`;
  }
  return name === NO_LABEL
    ? `"${NO_LABEL}" names the agents without a label, so no label has that name`
    : null;
}

/** The agent's labels in the order of their names: its own, its workspace's, and those that rules and the AI give it. */
export function labelsOf(
  agent: AgentView,
  workspace: WorkspaceView | undefined,
): string[] {
  return [
    ...new Set([
      ...agent.labels,
      ...agent.ruleLabels,
      ...agent.aiLabels,
      ...(workspace?.labels ?? []),
    ]),
  ].sort();
}

/** The labels that only the AI's summary gives the agent. The page marks them. */
export function aiOnly(
  agent: AgentView,
  workspace: WorkspaceView | undefined,
): string[] {
  const others = labelsOf({ ...agent, aiLabels: [] }, workspace);
  return agent.aiLabels.filter((l) => !others.includes(l));
}

/**
 * How many rows carry each label, in the order of the names, and how many
 * carry none. `also` adds labels that no row carries, with the count 0: the
 * filter's.
 */
export function countLabels(
  rows: readonly Row[],
  also: readonly string[] = [],
): { labels: [string, number][]; none: number } {
  const counts = new Map<string, number>(
    also
      .map((term) => readLabelTerm(term).label)
      .filter((l) => l !== NO_LABEL)
      .map((l) => [l, 0]),
  );
  let none = 0;
  for (const row of rows) {
    if (row.labels.length === 0) none++;
    for (const l of row.labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  return {
    labels: [...counts].sort(([a], [b]) => a.localeCompare(b)),
    none,
  };
}

export interface Filters {
  statuses: Status[];
  /** "all", or a machine's ID or label. */
  machine: string;
  /** "all", or "<machine>:<workspace ID>", such as "storm:w1". */
  workspace: string;
  /** "all", or "<machine>:<lead agent ID>", such as "agent-3:neat-quail-debqf". */
  swarm: string;
  /** Text to find in the agent's workspace, ID, name, directory, work, or next step. */
  search: string;
  hideStale: boolean;
  /** Only the unread agents. */
  unreadOnly: boolean;
  /** Only the idle agents whose prompt cache still holds (cacheLeft). */
  cacheOnly: boolean;
  /** Only the agents with a wait (BRIEF.org, "Agent waits"). */
  waitsOnly: boolean;
  checkOnly: boolean;
  /**
   * The agent has every one of these labels, and none of those after
   * EXCLUDE, as in ["herdr", "!urgent"]. NO_LABEL: it has no label, and
   * "!none": it has one.
   */
  labels: string[];
  sort: Sort;
  group: Group;
}

export const DEFAULT_FILTERS: Filters = {
  statuses: PRESETS.all,
  machine: "all",
  workspace: "all",
  swarm: "all",
  search: "",
  hideStale: false,
  unreadOnly: false,
  cacheOnly: false,
  waitsOnly: false,
  checkOnly: false,
  labels: [],
  sort: "date-desc",
  group: "workspace",
};

// ---------------------------------------------------------------------------
// Names
//
// The API, the CLI, and the page's URL name a machine by its ID or its label,
// since saved machines have long hexadecimal IDs. A workspace is
// "<machine>:<workspace ID>" and an agent "<machine>:<agent ID>". A name
// splits at its first colon.

/** A machine by its ID or, failing that, its label. */
export function findMachine<T extends { id: string; label: string }>(
  machines: readonly T[],
  name: string,
): T | undefined {
  return (
    machines.find((m) => m.id === name) ??
    machines.find((m) => m.label === name)
  );
}

/**
 * The address of an agent's conversation page, by its machine's label. The
 * overview's links, the buffer menu, and the server's resume all name it
 * so, and a window's buffer is this address, so it has this one home.
 */
export const conversationAddress = (
  machineLabel: string,
  agentId: string,
): string =>
  `/agents/${encodeURIComponent(machineLabel)}/${encodeURIComponent(agentId)}`;

/**
 * The address of a closed agent's read-only conversation page, by its
 * machine's label and its agent ID.
 */
export const closedAddress = (machineLabel: string, agentId: string): string =>
  `/closed/${encodeURIComponent(machineLabel)}/${encodeURIComponent(agentId)}`;

/** Splits "<machine>:<rest>" at the first colon. */
export function splitName(name: string): [string, string] | undefined {
  const at = name.indexOf(":");
  return at > 0 && at < name.length - 1
    ? [name.slice(0, at), name.slice(at + 1)]
    : undefined;
}

/** The workspace that "<machine>:<workspace ID>" names. */
export function findWorkspace(
  targets: readonly TargetInfo[],
  name: string,
): { target: TargetInfo; workspace: WorkspaceView } | undefined {
  const [machine, id] = splitName(name) ?? [];
  if (!machine) return undefined;
  const target = findMachine(targets, machine);
  const workspace = target?.workspaces.find((w) => w.id === id);
  return target && workspace ? { target, workspace } : undefined;
}

/**
 * Whether a workspace filter can stand. A machine lists its workspaces only
 * after its first snapshot, so a workspace on a machine without a list
 * stands until the list arrives. Then a bookmark survives a restart of the
 * dashboard.
 * lessismore: a machine whose snapshot lists no workspaces, as one without
 * open agents does, also keeps a workspace filter, and the page shows it as not
 * listed. Revisit when that confuses someone, or when the store marks a
 * machine's first snapshot.
 */
export function workspaceFilterStands(
  targets: readonly TargetInfo[],
  name: string,
): boolean {
  if (name === "all") return true;
  const [machine] = splitName(name) ?? [];
  const target =
    machine === undefined ? undefined : findMachine(targets, machine);
  if (!target) return false;
  return (
    target.workspaces.length === 0 || findWorkspace(targets, name) !== undefined
  );
}

// ---------------------------------------------------------------------------
// Query parameters
//
// The page's URL and the API use the same parameters. "show" picks one of
// the page's presets; "status" lists statuses. A missing parameter keeps its
// default.

export const PARAMS = [
  "show",
  "status",
  "machine",
  "workspace",
  "swarm",
  "search",
  "stale",
  "unread",
  "cache",
  "waits",
  "check",
  "label",
  "sort",
  "group",
] as const;

/**
 * Reads filters from query parameters. A bad parameter adds an error and
 * keeps its default: the API answers 400, and the page ignores it.
 */
export function parseFilters(params: URLSearchParams): {
  filters: Filters;
  errors: string[];
} {
  const filters = { ...DEFAULT_FILTERS };
  const errors = paramErrors(params, PARAMS);
  const choose = <T extends string>(
    name: string,
    allowed: readonly T[],
  ): T | undefined => {
    const value = params.get(name);
    if (value === null) return undefined;
    if ((allowed as readonly string[]).includes(value)) return value as T;
    errors.push(`${name} must be one of ${allowed.join(", ")}, not "${value}"`);
    return undefined;
  };

  const show = choose("show", Object.keys(PRESETS) as Preset[]);
  const status = params.get("status");
  if (show && status !== null) errors.push("give show or status, not both");
  else if (show) filters.statuses = PRESETS[show];
  else if (status !== null) {
    const listed = status.split(",").filter(Boolean);
    const unknown = listed.filter(
      (s) => !(ALL_STATUSES as string[]).includes(s),
    );
    if (unknown.length) {
      errors.push(
        `unknown status ${unknown.map((s) => `"${s}"`).join(", ")}; use ${ALL_STATUSES.join(", ")}`,
      );
    } else filters.statuses = ALL_STATUSES.filter((s) => listed.includes(s));
  }
  filters.machine = params.get("machine") ?? filters.machine;
  filters.workspace = params.get("workspace") ?? filters.workspace;
  filters.swarm = params.get("swarm") ?? filters.swarm;
  filters.search = params.get("search") ?? filters.search;
  const stale = choose("stale", ["show", "hide"]);
  if (stale) filters.hideStale = stale === "hide";
  const unread = choose("unread", ["all", "only"]);
  if (unread) filters.unreadOnly = unread === "only";
  const cache = choose("cache", ["all", "warm"]);
  if (cache) filters.cacheOnly = cache === "warm";
  const waits = choose("waits", ["all", "only"]);
  if (waits) filters.waitsOnly = waits === "only";
  const check = choose("check", ["all", "only"]);
  if (check) filters.checkOnly = check === "only";
  const labels = readLabelFilter(params.get("label"));
  if (typeof labels === "string") errors.push(labels);
  else filters.labels = labels;
  const sort = params.get("sort");
  if (sort !== null) {
    const known = readSort(sort);
    if (known) filters.sort = known;
    else errors.push(`sort must be one of ${SORTS.join(", ")}, not "${sort}"`);
  }
  filters.group = choose("group", GROUPS) ?? filters.group;
  return { filters, errors };
}

/** Errors for each parameter that is not in `names`, or that repeats. */
export function paramErrors(
  params: URLSearchParams,
  names: readonly string[],
): string[] {
  const errors: string[] = [];
  for (const name of new Set(params.keys())) {
    if (!names.includes(name))
      errors.push(`unknown parameter "${name}"; use ${names.join(", ")}`);
    else if (params.getAll(name).length > 1)
      errors.push(`give "${name}" only once`);
  }
  return errors;
}

/** Errors for a machine or workspace filter that names nothing the server lists. */
export function unknownNames(
  filters: Filters,
  targets: readonly TargetInfo[],
): string[] {
  const errors = unknownMachine(filters.machine, targets);
  if (!workspaceFilterStands(targets, filters.workspace)) {
    errors.push(
      `no workspace "${filters.workspace}"; name one as <machine>:<workspace ID>, such as ${targets[0]?.label ?? "storm"}:w1`,
    );
  }
  if (filters.swarm !== "all") {
    const [machine] = splitName(filters.swarm) ?? [];
    if (!machine || !findMachine(targets, machine)) {
      errors.push(
        `no swarm "${filters.swarm}"; name one as <machine>:<agent ID>, such as ${targets[0]?.label ?? "storm"}:agent-1`,
      );
    }
  }
  return errors;
}

/** The error, if any, for a machine filter that names no machine the server lists. */
export function unknownMachine(
  name: string,
  machines: readonly { id: string; label: string }[],
): string[] {
  if (name === "all" || findMachine(machines, name)) return [];
  return [
    `no machine "${name}"; the machines are ${machines.map((m) => m.label).join(", ")}`,
  ];
}

/**
 * The filters as a query string. It always names the statuses, as "show" or
 * "status", and leaves out the other defaults. Since the page reads a URL
 * with a query as the whole view, "/?<query>" always shows this view.
 */
export function filtersQuery(filters: Filters): string {
  const params = new URLSearchParams();
  const statuses = ALL_STATUSES.filter((s) => filters.statuses.includes(s));
  const preset = presetOf(statuses);
  if (preset) params.set("show", preset);
  else params.set("status", statuses.join(","));
  for (const name of ["machine", "workspace", "swarm", "search"] as const) {
    if (filters[name] !== DEFAULT_FILTERS[name])
      params.set(name, filters[name]);
  }
  if (filters.hideStale) params.set("stale", "hide");
  if (filters.unreadOnly) params.set("unread", "only");
  if (filters.cacheOnly) params.set("cache", "warm");
  if (filters.waitsOnly) params.set("waits", "only");
  if (filters.checkOnly) params.set("check", "only");
  if (filters.labels.length) params.set("label", filters.labels.join(","));
  if (filters.sort !== DEFAULT_FILTERS.sort) params.set("sort", filters.sort);
  if (filters.group !== DEFAULT_FILTERS.group)
    params.set("group", filters.group);
  return params.toString();
}

// ---------------------------------------------------------------------------
// Rows and groups

export interface Row {
  target: TargetInfo;
  agent: AgentView;
  advisory?: string;
  waitingOn?: CitedText;
  status: Status;
  workspace: WorkspaceView | undefined;
  /** The workspace's label, or its ID when the snapshot has no such workspace. */
  workspaceLabel: string;
  /** The agent's labels, in the order of their names: its own and its workspace's. */
  labels: string[];
  /**
   * The labels that the agent's workspace shows: those that every listed
   * agent of the workspace has. The labels stored on the workspace are among
   * them, since each of its agents has those.
   */
  workspaceLabels: string[];
  /** Last activity in ms since the epoch, or null when unknown. */
  date: number | null;
  /** Idle for longer than the server's stale days. */
  stale: boolean;
  /** A routine's run that waits for Robert, which shows under the routines' heading (ROUTINES.org, D39). */
  waitingRun?: boolean;
  /** True when the row came from TargetView.workers while showSubAgents is off. */
  hiddenWorker?: boolean;
  /** Canonical "<leadMachineLabel>:<leadId>" when the row belongs to a swarm. */
  swarmKey?: string;
  /** Role within its swarm, when group === "swarm" or swarm filter is active. */
  swarmRole?: "lead" | "worker";
}

export interface SwarmGroupInfo {
  /** "<leadMachineLabel>:<leadId>", for ?swarm=... filter and Focus button. */
  swarm: string;
  leadTargetId: string;
  leadTargetLabel: string;
  leadId: string;
  leadName: string;
  workspaceLabel: string;
  /** Unique machine labels spanned by the lead and its open workers. */
  machines: string[];
  /** Closed workers in the last 7 days belonging to this swarm, newest first. */
  closedWorkers: ClosedWorkerSummary[];
}

export interface RowGroup {
  /** Names the grouping too, such as "status done", so it stays apart from other groupings. */
  key: string;
  /** Null for the one group of the grouping "none". */
  label: string | null;
  rows: Row[];
  /** The newest last activity of its rows, or null when none is known. */
  date: number | null;
  /** Present on swarm groups when grouping by "swarm". */
  swarm?: SwarmGroupInfo;
}

/** Whether a worker row stays visible (unfolded) in a swarm group. */
export function isSwarmActiveWorker(row: Row): boolean {
  return (
    row.status === "blocked" ||
    isWorking(row.agent) ||
    hasOngoingWork(row.agent) ||
    attentionOf(row.agent) !== null
  );
}

export interface View {
  /** Every agent the server lists, for the counts. */
  rows: Row[];
  /** The agents that pass the filters, sorted. */
  shown: Row[];
  /** The shown agents in groups, in the order of each group's first row. */
  groups: RowGroup[];
  /**
   * The closed agents of the open agents' families (TargetInfo.closedKin),
   * as rows for the outline. No filter and no count takes them.
   */
  kin: Row[];
}

/**
 * The last key of every sort. The page and the server get their agents in
 * different orders, so rows with equal keys need it to come out alike.
 */
const byPane = (a: Row, b: Row) =>
  a.target.id.localeCompare(b.target.id) ||
  a.agent.record.id.localeCompare(b.agent.record.id);

/** Newest first; unknown dates last. Two unknown dates give NaN, which counts as a tie. */
const byDateDesc = (a: Row, b: Row) =>
  (b.date ?? -Infinity) - (a.date ?? -Infinity) || byPane(a, b);

/** By workspace, then by start, one machine after another by label. */
const byWorkspaceOrder = (a: Row, b: Row) =>
  a.target.label.localeCompare(b.target.label) ||
  a.agent.order - b.agent.order ||
  byPane(a, b);

/**
 * The sorts that compare two rows by themselves. The sort
 * "workspace-activity" also looks at the other rows of a workspace (see
 * byWorkspaceActivity), and "cache" at the time (see byCacheLeft).
 */
const COMPARE: Record<
  Exclude<Sort, "workspace-activity" | "cache">,
  (a: Row, b: Row) => number
> = {
  "date-desc": byDateDesc,
  "date-asc": (a, b) =>
    (a.date ?? Infinity) - (b.date ?? Infinity) || byPane(a, b),
  "age-desc": (a, b) =>
    (a.agent.record.createdAt ?? Infinity) -
      (b.agent.record.createdAt ?? Infinity) || byPane(a, b),
  "age-asc": (a, b) =>
    (b.agent.record.createdAt ?? -Infinity) -
      (a.agent.record.createdAt ?? -Infinity) || byPane(a, b),
  status: (a, b) =>
    STATUS[a.status].order - STATUS[b.status].order || byDateDesc(a, b),
  workspace: (a, b) =>
    a.target.label.localeCompare(b.target.label) ||
    a.workspaceLabel.localeCompare(b.workspaceLabel) ||
    byDateDesc(a, b),
  "workspace-order": byWorkspaceOrder,
};

/**
 * The caches that expire first come first, then the agents without a warm
 * cache, newest activity first. Two of those give NaN, which counts as a tie.
 */
const byCacheLeft = (now: number) => (a: Row, b: Row) =>
  (cacheLeft(a.agent, now) ?? Infinity) -
    (cacheLeft(b.agent, now) ?? Infinity) || byDateDesc(a, b);

/**
 * Workspaces by their last activity, newest first, and each workspace's
 * agents in workspace order. A workspace's last activity is that of its newest
 * shown agent, as in its group header. Workspaces without a known last
 * activity come last, in workspace order.
 */
function byWorkspaceActivity(rows: Row[]): Row[] {
  const workspaces = Map.groupBy(
    rows.sort(byWorkspaceOrder),
    (row) => GROUP.workspace(row).id,
  );
  return [...workspaces.values()]
    .sort((a, b) => (newest(b) ?? -Infinity) - (newest(a) ?? -Infinity))
    .flat();
}

/** Groups by ID, so two workspaces with the same label stay apart; the label is the header. */
const GROUP: Record<
  Exclude<Group, "none">,
  (row: Row) => { id: string; label: string }
> = {
  workspace: (row) => ({
    id: `${row.target.id} ${row.agent.record.workspaceId}`,
    label: `${row.target.label} · ${row.workspaceLabel}`,
  }),
  swarm: (row) =>
    row.swarmKey
      ? { id: row.swarmKey, label: row.swarmKey }
      : { id: "standalone", label: "Standalone" },
  status: (row) => ({ id: row.status, label: STATUS[row.status].label }),
  machine: (row) => ({ id: row.target.id, label: row.target.label }),
};

/** The ID of the group that holds `row` in the grouping `group`. */
export const groupId = (group: Exclude<Group, "none">, row: Row): string =>
  GROUP[group](row).id;

/** Whether the agent `agent` of the machine `target` is Clippy. */
export const isClippy = (
  clippy: Clippy | null,
  target: string,
  agent: string,
): boolean => clippy?.target === target && clippy.agent === agent;

/** The heading of the routines' runs that wait for Robert, the first group of every grouping. */
export const WAITING_RUNS = "routines · runs that wait for you";

/**
 * The agents of `state` as `filters` show them. `kept` names an agent that
 * shows though the filters hide it, by its machine's ID or label and its
 * ID: the overview keeps the agent that Robert came back from (main.ts).
 * `runOf` names the agents that are routines' runs: one that waits for
 * Robert shows in a group of its own first, and the others not at all
 * (ROUTINES.org, D39).
 */
export function buildView(
  state: State,
  filters: Filters,
  now: number,
  kept?: { machine: string; id: string },
  runOf?: (target: TargetInfo, agent: AgentView) => "waits" | "hides" | null,
): View {
  const rowOf = (target: TargetInfo, agent: AgentView): Row => {
    const workspace = target.workspaces.find(
      (w) => w.id === agent.record.workspaceId,
    );
    const date = agent.lastActivity;
    return {
      target,
      agent,
      status: statusOf(agent),
      ...(target.status === "online" && checkOn(agent, now)),
      workspace,
      workspaceLabel: workspace?.label ?? agent.record.workspaceId,
      labels: labelsOf(agent, workspace),
      workspaceLabels: [],
      date,
      stale: date !== null && (now - date) / 86_400_000 > state.staleDays,
    };
  };
  const rows: Row[] = [];
  const hiddenWorkerRows: Row[] = [];
  const kin: Row[] = [];
  const includeSwarmWorkers =
    filters.group === "swarm" || filters.swarm !== "all";
  for (const { agents, workers, ...target } of state.targets) {
    for (const agent of agents) {
      // Clippy shows only in its box (CLIPPY.org).
      if (isClippy(state.clippy, target.id, agent.record.id)) continue;
      const run = runOf?.(target, agent) ?? null;
      if (run === "hides") continue;
      rows.push({ ...rowOf(target, agent), ...(run && { waitingRun: true }) });
    }
    if (includeSwarmWorkers) {
      for (const worker of workers ?? []) {
        if (isClippy(state.clippy, target.id, worker.record.id)) continue;
        const run = runOf?.(target, worker) ?? null;
        if (run === "hides") continue;
        hiddenWorkerRows.push({
          ...rowOf(target, worker),
          hiddenWorker: true,
          ...(run && { waitingRun: true }),
        });
      }
    }
    // A change of the agents can reach the page before the kin's.
    for (const agent of target.closedKin ?? [])
      if (!agents.some((open) => open.record.id === agent.record.id))
        kin.push(rowOf(target, agent));
  }

  const swarmRequested = (() => {
    if (filters.swarm === "all") return undefined;
    const [machineName, agentId] = splitName(filters.swarm) ?? [];
    const target = machineName
      ? findMachine(state.targets, machineName)
      : undefined;
    return target && agentId ? swarmAddress(target.label, agentId) : null;
  })();

  const swarmInfos = new Map<string, SwarmGroupInfo>();
  if (includeSwarmWorkers) {
    const allOpen = [...rows, ...hiddenWorkerRows];
    const nodes = allOpen.map((row) => ({
      targetId: row.target.id,
      targetLabel: row.target.label,
      id: row.agent.record.id,
      parent: row.agent.record.runner.parent,
      row,
    }));
    const roots = resolveSwarmRoots(nodes);
    const closedWorkers = state.targets.flatMap((t) => t.closedWorkers ?? []);
    const closedByLead = groupClosedWorkers(nodes, roots, closedWorkers);
    const openByLead = new Map<
      (typeof nodes)[number],
      (typeof nodes)[number][]
    >();
    for (const [workerNode, leadNode] of roots) {
      const list = openByLead.get(leadNode);
      if (list) list.push(workerNode);
      else openByLead.set(leadNode, [workerNode]);
    }
    for (const node of nodes) {
      if (node.parent !== null) continue;
      const key = swarmAddress(node.targetLabel, node.id);
      const openWorkers = openByLead.get(node) ?? [];
      const closed = closedByLead.get(node) ?? [];
      if (
        openWorkers.length === 0 &&
        closed.length === 0 &&
        swarmRequested !== key
      )
        continue;
      node.row.swarmKey = key;
      node.row.swarmRole = "lead";
      const machines = [
        ...new Set([
          node.targetLabel,
          ...openWorkers.map((w) => w.targetLabel),
        ]),
      ];
      for (const workerNode of openWorkers) {
        workerNode.row.swarmKey = key;
        workerNode.row.swarmRole = "worker";
        if (workerNode.row.hiddenWorker) rows.push(workerNode.row);
      }
      swarmInfos.set(key, {
        swarm: key,
        leadTargetId: node.targetId,
        leadTargetLabel: node.targetLabel,
        leadId: node.id,
        leadName: node.row.agent.record.name || node.id,
        workspaceLabel: node.row.workspaceLabel,
        machines,
        closedWorkers: closed,
      });
    }
  }

  for (const group of Map.groupBy(
    rows,
    (row) => GROUP.workspace(row).id,
  ).values()) {
    const [first, ...rest] = group.map((row) => row.labels);
    const shared = (first ?? []).filter((l) =>
      rest.every((r) => r.includes(l)),
    );
    for (const row of group) row.workspaceLabels = shared;
  }

  const machine =
    filters.machine === "all"
      ? undefined
      : (findMachine(state.targets, filters.machine) ?? null);
  const workspace =
    filters.workspace === "all"
      ? undefined
      : (findWorkspace(state.targets, filters.workspace) ?? null);
  const search = filters.search.trim().toLowerCase();
  const isKept = (row: Row) =>
    row.agent.record.id === kept?.id &&
    (kept.machine === row.target.id || kept.machine === row.target.label);
  const filtered = rows.filter(
    (row) =>
      isKept(row) ||
      (rowStatuses(row).some((s) => filters.statuses.includes(s)) &&
        // A name that matches nothing (null) shows no agents.
        (machine === undefined || row.target.id === machine?.id) &&
        (workspace === undefined ||
          (row.target.id === workspace?.target.id &&
            row.agent.record.workspaceId === workspace.workspace.id)) &&
        (swarmRequested === undefined || row.swarmKey === swarmRequested) &&
        !(filters.hideStale && row.stale) &&
        (!filters.unreadOnly || isUnread(row.agent)) &&
        (!filters.cacheOnly || cacheLeft(row.agent, now) !== null) &&
        (!filters.waitsOnly || hasWaits(row.agent)) &&
        (!filters.checkOnly || row.advisory) &&
        matchesLabels(row.labels, filters.labels) &&
        (!search || searchText(row).includes(search))),
  );
  const shown =
    filters.sort === "workspace-activity"
      ? byWorkspaceActivity(filtered)
      : filtered.sort(
          filters.sort === "cache" ? byCacheLeft(now) : COMPARE[filters.sort],
        );

  const runs = shown.filter((row) => row.waitingRun);
  const first: RowGroup[] = runs.length
    ? [{ key: "routines", label: WAITING_RUNS, rows: runs, date: newest(runs) }]
    : [];
  const others = shown.filter((row) => !row.waitingRun);
  if (filters.group === "none") {
    const group = {
      key: "none",
      label: null,
      rows: others,
      date: newest(others),
    };
    return {
      rows,
      shown,
      groups: [...first, ...(others.length ? [group] : [])],
      kin,
    };
  }
  const groups = new Map<string, RowGroup>(first.map((g) => [g.key, g]));
  for (const row of others) {
    const { id, label } = GROUP[filters.group](row);
    const key = `${filters.group} ${id}`;
    const swarmInfo =
      filters.group === "swarm" ? swarmInfos.get(id) : undefined;
    const groupLabel = swarmInfo
      ? `${swarmInfo.workspaceLabel} · ${swarmInfo.leadName}`
      : label;
    const group = groups.get(key) ?? {
      key,
      label: groupLabel,
      rows: [],
      date: null,
      ...(swarmInfo ? { swarm: swarmInfo } : {}),
    };
    group.rows.push(row);
    groups.set(key, group);
  }
  const resultGroups = [...groups.values()];
  if (filters.group === "swarm") {
    for (const group of resultGroups) {
      if (!group.swarm) continue;
      const leads = group.rows.filter((r) => r.swarmRole === "lead");
      const workers = group.rows.filter((r) => r.swarmRole !== "lead");
      const blocked = workers.filter((r) => r.status === "blocked");
      const active = workers.filter(
        (r) => r.status !== "blocked" && isSwarmActiveWorker(r),
      );
      const idle = workers.filter((r) => !isSwarmActiveWorker(r));
      group.rows = [...leads, ...blocked, ...active, ...idle];
    }
    const standalone = resultGroups.findIndex(
      (g) => g.key === "swarm standalone",
    );
    if (standalone !== -1) {
      const [moved] = resultGroups.splice(standalone, 1);
      if (moved) resultGroups.push(moved);
    }
  }
  for (const group of resultGroups) group.date = newest(group.rows);
  return { rows, shown, groups: resultGroups, kin };
}

/** The newest last activity of the rows, or null when none is known. */
function newest(rows: readonly Row[]): number | null {
  const dates = rows.flatMap((row) => (row.date === null ? [] : [row.date]));
  return dates.length ? Math.max(...dates) : null;
}

function searchText({ agent, workspaceLabel, labels }: Row): string {
  const { record } = agent;
  const summary = agent.summary?.summary;
  return [
    workspaceLabel,
    record.id,
    record.name,
    record.harness,
    record.cwd,
    summary?.work,
    summary?.next,
    ...labels,
  ]
    .join(" ")
    .toLowerCase();
}

export function countStatuses(rows: readonly Row[]): Record<Status, number> {
  const counts = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])) as Record<
    Status,
    number
  >;
  for (const row of rows)
    for (const status of rowStatuses(row)) counts[status]++;
  return counts;
}

export const countUnread = (
  rows: readonly Row[],
  { includeSilenced = true }: { includeSilenced?: boolean } = {},
) =>
  rows.filter(
    (row) =>
      isUnread(row.agent) && (includeSilenced || row.status !== "silenced"),
  ).length;

// ---------------------------------------------------------------------------
// The JSON of GET /api/agents

export interface AgentsJson {
  /** The filters as a query string. The page at "/?<query>" shows the same view. */
  query: string;
  filters: Filters;
  /** Hidden sub-agents are not tracked, so no view lists them. The page's "Show sub-agents" switch changes this. */
  subAgentsHidden: boolean;
  /** The page's "auto" switch: an agent gets a summary after each turn. */
  autoSummaries: boolean;
  staleDays: number;
  /** All agents, before the filters. */
  total: number;
  shown: number;
  /** All agents by status, like the page's status chips. */
  counts: Record<Status, number>;
  machines: MachineJson[];
  /** The workspaces of the shown agents, with their AI lines. */
  workspaces: WorkspaceJson[];
  /** The shown agents in the page's groups. With group "none", one group without a label. */
  groups: GroupJson[];
}

export interface MachineJson {
  id: string;
  label: string;
  status: TargetStatus;
  /** Why the last connection failed or ended. */
  error: string | null;
  /** When the next connection attempt starts. */
  retryAt: string | null;
}

export interface WorkspaceJson {
  /** "<machine>:<workspace ID>". */
  id: string;
  label: string;
  /** The labels that the workspace's header shows: those that all its agents have. */
  labels: string[];
  /** The workspace's AI line. */
  line: string | null;
  lineAt: string | null;
  progress: Progress | null;
  error: string | null;
}

export interface GroupJson {
  key: string;
  label: string | null;
  counts: Record<Status, number>;
  /** How many of the group's agents are unread. */
  unread: number;
  /** The newest last activity of the group's agents. */
  lastActivity: string | null;
  agents: AgentJson[];
}

export interface AgentJson {
  /** "<machine>:<agent ID>", for `ama refresh --agent`. */
  id: string;
  /** The machine's label. */
  machine: string;
  /** "<machine>:<workspace ID>". */
  workspace: string;
  workspaceLabel: string;
  /** The agent's ID on its machine. */
  agentId: string;
  /** The agent's name. */
  name: string | null;
  /** The agent program, such as claude or codex. */
  agent: string | null;
  /** The agent's labels: its own, its workspace's, and those that rules and the AI give it. */
  labels: string[];
  /** Those of the labels that only the AI's summary gives the agent. */
  aiLabels: string[];
  /** The merged status: the status set by hand, else the agent's state while blocked or working, else the AI status. */
  status: Status;
  attention?: NonNullable<ReturnType<typeof attentionOf>>;
  requestCount?: number;
  lastAction?: string;
  lastMessage?: string;
  lastProgress?: string;
  milestone?: string;
  workers?: number;
  swarm?: SwarmSummary;
  questionBlock?: string;
  waitingOn?: { text: string; at: string; block: string };
  advisory?: string;
  stateUnknown?: boolean;
  working?: boolean;
  /** The status Robert set by hand, until the agent's next summary. */
  manualStatus: ManualStatus | null;
  /** A close-and-cleanup that waits for the agent's cleanup. */
  cleanup: Cleanup | null;
  /** The agent's state: idle, working, or blocked. */
  state: string;
  /** The oldest request of the agent's record, which a blocked agent waits on, or null. */
  question: PendingQuestion | RequestView | null;
  /** How many prompts wait in the queue for the turn's end, without those that the runner holds. */
  queued: number;
  /** The record's count of turns' starts and ends and of changes of the requests, which only grows. */
  seq: number;
  /** What the harness runs in the background, from the agent's record, whose end starts a turn of its own. Only Claude reports it. */
  background: string[];
  /** How full the model's context was after its newest call, from the agent's record. */
  context: ContextUse | null;
  /** The agent's last model call, for the prompt cache's state, from its record. Absent before the first call. */
  cache?: CacheCall;
  /** Prompt cache keep-warm schedule while active, from the agent's record. */
  keepWarm?: KeepWarm;
  /** Claude's task list and background tasks, from its transcript. Null for other agents. */
  tasks: Tasks | null;
  /** The agent is idle, and finished a turn that nobody has read since. */
  unread: boolean;
  /** The agent's MCP servers that need a sign-in or failed, from its record. */
  mcpIssues?: McpIssue[];
  /** For a branch, where its conversation left its parent's, from its record; GET /api/branches answers its family. */
  branch: BranchLink | null;
  /** The agent's session reference, such as Claude's session UUID or the path of Pi's session file. */
  session: SessionJson | null;
  /** The working directory. */
  cwd: string | null;
  work: string | null;
  next: string | null;
  links: Link[];
  /** The full paths of the files that the summary names, on the agent's machine. */
  files: string[];
  lastActivity: string | null;
  stale: boolean;
  /** The agent did something after its summary ran. */
  outdated: boolean;
  summarizedAt: string | null;
  progress: Progress | null;
  /** Why the last refresh of the agent failed. */
  error: string | null;
  /** The agent's waits, oldest first (src/view/waits.ts). */
  waits: Wait[];
}

/** What a blocked agent asks: each question with its options, as "Merge it? (Yes / No)". */
export function askText(question: PendingQuestion | RequestView): string {
  return question.questions
    .map(({ question, options }) =>
      options.length
        ? `${question} (${options.map((o) => o.label).join(" / ")})`
        : question,
    )
    .join(" ");
}

/** How full an agent's context is, such as "context 42%", or "context 197k tokens" without a known window. */
export function contextLabel({ tokens, window }: ContextUse): string {
  return window
    ? `context ${Math.round((100 * tokens) / window)}%`
    : `context ${Math.round(tokens / 1000)}k tokens`;
}

/**
 * A model's name as a narrow mode line shows it: without a provider before a
 * slash, a date at its end, or a first word that names the vendor, such as
 * "opus-5-5" for "claude-opus-5-5" and "5.1-codex-max" for
 * "gpt-5.1-codex-max". The first word stays when one word follows it, as in
 * "gpt-5".
 */
export function shortModel(name: string): string {
  return name
    .replace(/^.*\//, "")
    .replace(/-\d{8}$/, "")
    .replace(/^[a-z]+-(?=[^-]+-)/, "");
}

/** The tooltip of contextLabel, with the exact counts. */
export function contextTitle({ tokens, window }: ContextUse): string {
  const n = (count: number) => count.toLocaleString("en-US");
  return window
    ? `${n(tokens)} of ${n(window)} tokens in the model's context window, after its newest call`
    : `${n(tokens)} tokens in the model's context, after its newest call. The window's size is unknown.`;
}

/**
 * What the agent's next prompt finds in the prompt cache, from its last
 * model call (the record's `cache`). While the agent works, or when the
 * cache's life is unknown: the share of that call that came from the
 * cache. Otherwise whether the cache still holds: warm until when, and
 * `soon` under 10 minutes left, or cold, when the next call may pay for the
 * last call's whole prompt again.
 */
export type CacheState =
  | { kind: "share"; share: number }
  | { kind: "warm"; until: number; soon: boolean; estimated?: true }
  | { kind: "cold"; tokens: number; estimated?: true };

/** The clock time when a cache expires, such as "00:30": it lives a few hours at most, so the time names no day, also past midnight. */
export function cacheClock(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Time left on a warm cache, rounded up to the next minute. */
export function cacheLeftText(ms: number): string {
  const mins = Math.ceil(ms / 60_000);
  if (mins <= 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

export function cacheState(
  cache: CacheCall,
  working: boolean,
  now: number,
): CacheState {
  if (working || cache.life === null) {
    return {
      kind: "share",
      share: cache.prompt ? cache.read / cache.prompt : 0,
    };
  }
  const until = cache.at + cache.life * 1000;
  const est = cache.estimated ? ({ estimated: true } as const) : {};
  return until > now
    ? { kind: "warm", until, soon: until - now < 10 * 60_000, ...est }
    : { kind: "cold", tokens: cache.prompt, ...est };
}

/**
 * How long an idle agent's prompt cache still holds, in ms: the time of the
 * overview's pill "cache 41m". Null for a working or closed agent, an
 * unknown cache life, and a cold cache.
 */
export function cacheLeft(agent: AgentView, now: number): number | null {
  const { cache, closed } = agent.record.runner;
  if (!cache || closed) return null;
  const state = cacheState(cache, agent.record.status === "working", now);
  return state.kind === "warm" ? state.until - now : null;
}

/**
 * A Claude agent's open work in one line, such as "tasks 1/3: Profiling the
 * relay · 2 in background": how many tasks of its list are done, the one it
 * works on or the next, and its running background tasks. Null when
 * nothing is open.
 */
export function tasksLine(tasks: Tasks | null): string | null {
  if (!tasks) return null;
  const parts: string[] = [];
  const { list } = tasks;
  const done = list.filter((t) => t.status === "completed").length;
  if (done < list.length) {
    const current =
      list.find((t) => t.status === "in_progress") ??
      list.find((t) => t.status === "pending");
    const what =
      current?.status === "in_progress"
        ? (current.active ?? current.subject)
        : current?.subject;
    parts.push(`tasks ${done}/${list.length}${what ? `: ${what}` : ""}`);
  }
  const running = tasks.background.filter((b) => b.status === "running").length;
  if (running) parts.push(`${running} in background`);
  return parts.length ? parts.join(" · ") : null;
}

export interface SessionJson {
  /** The agent program that reported the session, such as claude, codex, or pi. */
  agent: string;
  kind: "id" | "path";
  /** The ID, or the path to the session file: what resuming the session needs. */
  value: string;
}

/**
 * The first 8 characters of the session ID. For a session file, such as Pi's
 * "2026-09-03T08-06-08-442Z_01a0664d-….jsonl", the ID is the part of the file
 * name after the last "_".
 */
export function shortSession({
  kind,
  value,
}: Pick<ConversationRef, "kind" | "value">): string {
  const id =
    kind === "path"
      ? (value
          .split("/")
          .pop()
          ?.replace(/\.[^.]*$/, "")
          .split("_")
          .pop() ?? value)
      : value;
  return id.slice(0, 8);
}

/**
 * A working directory with its home folder as "~", such as
 * "~/projects/hyper" for "/home/sample/projects/hyper". The page does not
 * know a machine's home, so a folder of /home or /Users, or /root, counts
 * as one.
 */
export function shortFolder(cwd: string): string {
  return cwd.replace(/^(\/(home|Users)\/[^/]+|\/root)(?=\/|$)/, "~");
}

/** The links that open a web page. Any other scheme, such as javascript:, never shows. */
export const webLinks = (links: Link[]) =>
  links.filter((l) => /^https?:\/\//.test(l.url));

export const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

export function sessionJson(
  session: ConversationRef | undefined,
): SessionJson | null {
  return session
    ? { agent: session.agent, kind: session.kind, value: session.value }
    : null;
}

export function viewJson(
  state: State,
  filters: Filters,
  now: number,
): AgentsJson {
  const view = buildView(state, filters, now);
  const workspaces = new Map<string, WorkspaceJson>();
  for (const row of view.shown) {
    const id = `${row.target.label}:${row.agent.record.workspaceId}`;
    if (workspaces.has(id)) continue;
    const w = row.workspace;
    workspaces.set(id, {
      id,
      label: row.workspaceLabel,
      labels: row.workspaceLabels,
      line: w?.line?.line ?? null,
      lineAt: iso(w?.line?.ranAt ?? null),
      progress: w?.progress ?? null,
      error: w?.error ?? null,
    });
  }
  return {
    query: filtersQuery(filters),
    filters,
    subAgentsHidden: !state.showSubAgents,
    autoSummaries: state.autoSummaries,
    staleDays: state.staleDays,
    total: view.rows.length,
    shown: view.shown.length,
    counts: countStatuses(view.rows),
    machines: state.targets.map((t) => ({
      id: t.id,
      label: t.label,
      status: t.status,
      error: t.error,
      retryAt: iso(t.retryAt),
    })),
    workspaces: [...workspaces.values()],
    groups: view.groups.map((g) => ({
      key: g.key,
      label: g.label,
      counts: countStatuses(g.rows),
      unread: countUnread(g.rows),
      lastActivity: iso(g.date),
      agents: g.rows.map(agentJson),
    })),
  };
}

function agentJson(row: Row): AgentJson {
  const { record, summary } = row.agent;
  const attention = attentionOf(row.agent);
  return {
    id: `${row.target.label}:${record.id}`,
    machine: row.target.label,
    workspace: `${row.target.label}:${record.workspaceId}`,
    workspaceLabel: row.workspaceLabel,
    agentId: record.id,
    name: record.name ?? null,
    agent: record.harness ?? null,
    labels: row.labels,
    aiLabels: aiOnly(row.agent, row.workspace),
    status: row.status,
    ...(row.advisory && { advisory: row.advisory }),
    ...(row.waitingOn && {
      waitingOn: {
        ...row.waitingOn,
        at: new Date(row.waitingOn.at).toISOString(),
      },
    }),
    ...(row.target.status !== "online" && { stateUnknown: true }),
    ...(attention && { attention }),
    ...(attention === "request" && {
      requestCount: record.runner.requests.length,
    }),
    ...(isWorking(row.agent) && { working: true }),
    ...(latestAction(row.agent) && { lastAction: latestAction(row.agent) }),
    ...(row.agent.observed?.lastMessage && {
      lastMessage: new Date(row.agent.observed.lastMessage).toISOString(),
    }),
    ...(summary?.milestone && {
      lastProgress: new Date(summary.milestone.at).toISOString(),
      milestone: summary.milestone.text,
    }),
    ...(row.agent.workers && { workers: row.agent.workers }),
    ...(row.agent.swarm && { swarm: row.agent.swarm }),
    ...(attention === "inferred" &&
      summary?.summary.questionBlock && {
        questionBlock: summary.summary.questionBlock,
      }),
    manualStatus: row.agent.manualStatus,
    cleanup: row.agent.cleanup,
    state: record.status,
    question: row.agent.question,
    queued: record.runner.queue.filter((prompt) => !prompt.held).length,
    seq: record.seq,
    background: record.runner.background,
    context: row.agent.context,
    ...(record.runner.cache && { cache: record.runner.cache }),
    ...(record.runner.keepWarm && { keepWarm: record.runner.keepWarm }),
    tasks: row.agent.tasks,
    unread: isUnread(row.agent),
    branch: record.runner.branch ?? null,
    session: sessionJson(record.conversation),
    cwd: record.cwd ?? null,
    work: summary?.summary.work ?? null,
    next: summary?.summary.next ?? null,
    links: webLinks(summary?.summary.links ?? []),
    files: summary?.summary.files ?? [],
    lastActivity: iso(row.date),
    stale: row.stale,
    outdated: row.agent.outdated,
    summarizedAt: iso(summary?.ranAt ?? null),
    progress: row.agent.progress,
    error: row.agent.error,
    ...(record.runner.mcpIssues?.length && {
      mcpIssues: record.runner.mcpIssues,
    }),
    waits: record.runner.waits ?? [],
  };
}

// ---------------------------------------------------------------------------
// Times, as the page and the CLI show them

export const when = (ms: number) =>
  new Date(ms).toLocaleString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

export function age(ms: number, now: number): string {
  const minutes = (now - ms) / 60_000;
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${Math.round(minutes)} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / (24 * 60))} d ago`;
}

/** An age without "ago", such as "3 h" or "now", for the compact view and the buffer menu. */
export const shortAge = (ms: number, now: number): string =>
  age(ms, now).replace(" ago", "").replace("just now", "now");

/** How long an agent has existed, such as "<1 min", "12 min", "3 h", or "2 d". */
export function agentAge(ms: number, now: number): string {
  const minutes = (now - ms) / 60_000;
  if (minutes < 1) return "<1 min";
  if (minutes < 60) return `${Math.round(minutes)} min`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / (24 * 60))} d`;
}

const STALE_UNIT_MINUTES: Record<string, number> = {
  w: 7 * 1440,
  wk: 7 * 1440,
  wks: 7 * 1440,
  week: 7 * 1440,
  weeks: 7 * 1440,
  d: 1440,
  day: 1440,
  days: 1440,
  h: 60,
  hr: 60,
  hrs: 60,
  hour: 60,
  hours: 60,
  m: 1,
  min: 1,
  mins: 1,
  minute: 1,
  minutes: 1,
};

const STALE_EPS = 1e-6;
const nearInt = (n: number): number | null => {
  const r = Math.round(n);
  return Math.abs(n - r) < STALE_EPS ? r : null;
};
const cleanNum = (n: number, digits: number): number | null => {
  const r = Number(n.toFixed(digits));
  return Math.abs(n - r) < STALE_EPS ? r : null;
};

/**
 * Parses a stale age entered by the user into days above 0. Accepts bare
 * numbers as days (such as "7" or "0.5") or durations with units m, h, d, w
 * (such as "30m", "12h", "3d", "2w", or "1d 12h").
 */
export function parseStaleAge(
  raw: string,
): { days: number } | { error: string } {
  const text = raw.trim().toLowerCase();
  if (!text) {
    return {
      error: "Enter a duration above 0, such as 7, 0.5, 12h, or 3d.",
    };
  }
  if (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) {
    const days = Number(text);
    if (!Number.isFinite(days) || days <= 0) {
      return { error: "Stale age must be above 0." };
    }
    return { days };
  }
  let totalMinutes = 0;
  let rest = text;
  const token = /^(\d+(?:\.\d*)?|\.\d+)\s*([a-z]+)\s*/;
  while (rest.length > 0) {
    const match = token.exec(rest);
    if (!match) {
      return {
        error:
          "Use a number of days or durations with m, h, d, w (such as 7, 0.5, 12h, or 1d 12h).",
      };
    }
    const amount = Number(match[1]);
    const unitName = match[2] ?? "";
    const unit = STALE_UNIT_MINUTES[unitName];
    if (!unit) {
      return {
        error: `Unknown unit "${unitName}". Use m, h, d, or w (such as 30m, 12h, 3d, 2w).`,
      };
    }
    totalMinutes += amount * unit;
    rest = rest.slice(match[0].length);
  }
  const days = totalMinutes / 1440;
  if (!Number.isFinite(days) || days <= 0) {
    return { error: "Stale age must be above 0." };
  }
  return { days };
}

/** Human-readable stale age, such as "7 days", "12 hours", "30 minutes", or "1d 2h". */
export function formatStaleAge(days: number): string {
  const wholeDays = nearInt(days);
  if (wholeDays !== null && wholeDays >= 1) {
    return `${wholeDays} ${wholeDays === 1 ? "day" : "days"}`;
  }
  if (days >= 1) {
    const clean = cleanNum(days, 2);
    if (clean !== null) return `${clean} days`;
    const wholeHours = nearInt(days * 24);
    if (wholeHours !== null) {
      return `${Math.floor(wholeHours / 24)}d ${wholeHours % 24}h`;
    }
    return `${Number(days.toFixed(2))} days`;
  }
  const hours = days * 24;
  const wholeHours = nearInt(hours);
  if (wholeHours !== null && wholeHours >= 1) {
    return `${wholeHours} ${wholeHours === 1 ? "hour" : "hours"}`;
  }
  if (hours >= 1) {
    const cleanH = cleanNum(hours, 1);
    if (cleanH !== null) return `${cleanH} hours`;
    const wholeMins = nearInt(days * 1440);
    if (wholeMins !== null) {
      return `${Math.floor(wholeMins / 60)}h ${wholeMins % 60}m`;
    }
    return `${Number(hours.toFixed(1))} hours`;
  }
  const mins = days * 1440;
  const wholeMins = nearInt(mins);
  if (wholeMins !== null && wholeMins >= 1) {
    return `${wholeMins} ${wholeMins === 1 ? "minute" : "minutes"}`;
  }
  if (mins >= 1) return `${Number(mins.toFixed(1))} minutes`;
  return `${Number(days.toFixed(4))} days`;
}

/** Compact stale age for chips and dialog input, such as "7d", "12h", "30m", or "1d 2h". */
export function formatStaleInput(days: number): string {
  const wholeDays = nearInt(days);
  if (wholeDays !== null && wholeDays >= 1) return `${wholeDays}d`;
  if (days >= 1) {
    const clean = cleanNum(days, 2);
    if (clean !== null) return `${clean}d`;
    const wholeHours = nearInt(days * 24);
    if (wholeHours !== null) {
      return `${Math.floor(wholeHours / 24)}d ${wholeHours % 24}h`;
    }
    return `${Number(days.toFixed(4))}d`;
  }
  const hours = days * 24;
  const wholeHours = nearInt(hours);
  if (wholeHours !== null && wholeHours >= 1) return `${wholeHours}h`;
  if (hours >= 1) {
    const cleanH = cleanNum(hours, 1);
    if (cleanH !== null) return `${cleanH}h`;
    const wholeMins = nearInt(days * 1440);
    if (wholeMins !== null) {
      return `${Math.floor(wholeMins / 60)}h ${wholeMins % 60}m`;
    }
    return `${Number(hours.toFixed(2))}h`;
  }
  const mins = days * 1440;
  const wholeMins = nearInt(mins);
  if (wholeMins !== null && wholeMins >= 1) return `${wholeMins}m`;
  if (mins >= 1) return `${Number(mins.toFixed(2))}m`;
  return `${Number(days.toFixed(6))}d`;
}
