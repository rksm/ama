// The recently closed agents: the list that the store records them in, its
// file closed.json in --state-dir, the search and the pages of GET
// /api/closed, the resume command and the Resume action, the refresh of a
// summary, the transcript check, and the routes under /api/closed/<id>. See BRIEF.org, "Recently closed agents".
//
// A runner's agent keeps its record on its machine after it closes, and
// that record is the truth (RUNTIME.org, "Closed agents, Resume, Restart,
// and a reboot"). For such agents, closed.json is the dashboard's index for
// the search: one entry per agent, with its final record as `herdr` and what
// the dashboard knew about it. records.ts feeds it from the watch and from
// `ama agent closed` at each connect. Forget deletes the agent's folder.

import { join } from "node:path";
import type { Server } from "bun";
import {
  CONFIG_VARIABLES,
  findTranscript,
  readsTranscript,
  runScript,
  shellQuote,
} from "../conversation/read.ts";
import { errorMessage, type HerdrAgent, type Target } from "../herdr/client.ts";
import { HARNESSES } from "../runner/record.ts";
import {
  type ClosedAgentJson,
  type ClosedAgentsJson,
  type Cursor,
  cursorText,
  parseClosedQuery,
} from "../view/closed.ts";
import {
  findMachine,
  iso,
  labelError,
  sessionJson,
  webLinks,
} from "../view/view.ts";
import {
  type ActionClient,
  callHerdr,
  findFolder,
  modelArgs,
  startAgent,
} from "./actions.ts";
import { checkAction, errorResponse } from "./checks.ts";
import type { Config } from "./config.ts";
import { type ConversationReader, serveTranscript } from "./conversation.ts";
import type { MachineClient } from "./machine.ts";
import { type Refresher, SummariesOff } from "./refresh.ts";
import { continueClosed, listed, reopenRunner } from "./resume.ts";
import { isManualStatus, isStoredSummary, isTime, loadJson } from "./saved.ts";
import type { ManualStatus, Store, StoredSummary } from "./state.ts";

/** An agent that left Herdr, with what the store knew about it then. */
export interface ClosedEntry {
  /** Random, from crypto.randomUUID(). */
  id: string;
  /** When the store saw the agent leave, in ms since the epoch. */
  closedAt: number;
  /** "dashboard" when the dashboard's Close action closed it. */
  closedBy: "dashboard" | "herdr";
  /** The machine's ID, as in Target.id. */
  target: string;
  /** The machine's label then. */
  machine: string;
  /** The agent's fields as Herdr last reported them. */
  herdr: HerdrAgent;
  workspaceLabel: string | null;
  tabLabel: string;
  /** The labels the agent had, its workspace's included, in the order of their names. */
  labels: string[];
  summary: StoredSummary | null;
  /** The status Robert set by hand. It wins over the summary's status. */
  manualStatus: ManualStatus | null;
  lastActivity: number | null;
  outdated: boolean;
}

export const KEEP_MS = 365 * 86_400_000;
const PAGE_SIZE = 100;
/**
 * How long an answer waits for the transcript check. Bun closes a request
 * after 10 s without traffic, so a machine whose SSH hangs must not hold it.
 */
const CHECK_MS = 5_000;

/**
 * The closed agents. The store adds them; the routes read and forget them.
 * Each change calls `save`.
 */
export class ClosedList {
  constructor(
    private entries: ClosedEntry[],
    private readonly save: () => void = () => {},
  ) {}

  /** What closed.json holds. */
  saved(): ClosedEntry[] {
    return this.entries;
  }

  /**
   * Adds the entry. A runner's agent has one entry: a later close of it
   * replaces the entry, and the same close again changes nothing.
   */
  add(entry: Omit<ClosedEntry, "id">): void {
    this.prune();
    if (entry.herdr.runner) {
      const same = (e: ClosedEntry) =>
        e.target === entry.target &&
        e.herdr.runner !== undefined &&
        e.herdr.pane_id === entry.herdr.pane_id;
      if (this.entries.some((e) => same(e) && e.closedAt === entry.closedAt))
        return;
      this.entries = this.entries.filter((e) => !same(e));
    }
    this.entries.push({ id: crypto.randomUUID(), ...entry });
    this.save();
  }

  /**
   * Drops the entries of the agents that the machine lists open again: a
   * runner's agent by its ID, as after a resume, and an agent of Herdr by
   * its session, as after a Herdr restart.
   */
  reopened(target: string, agents: HerdrAgent[]): void {
    const sessions = new Set(agents.map((a) => a.agent_session?.value));
    const runners = new Set(
      agents.filter((a) => a.runner).map((a) => a.pane_id),
    );
    const kept = this.entries.filter((e) => {
      const session = e.herdr.agent_session?.value;
      return (
        e.target !== target ||
        (e.herdr.runner
          ? !runners.has(e.herdr.pane_id)
          : session === undefined || !sessions.has(session))
      );
    });
    if (kept.length === this.entries.length) return;
    this.entries = kept;
    this.save();
  }

  /** The entries of the agents of the machine's runners. */
  runners(target: string): ClosedEntry[] {
    return this.entries.filter((e) => e.target === target && e.herdr.runner);
  }

  find(id: string): ClosedEntry | undefined {
    this.prune();
    return this.entries.find((e) => e.id === id);
  }

  /** Puts a new summary into the entry. False when there is no such entry. */
  summarized(
    id: string,
    summary: StoredSummary,
    lastActivity: number | null,
  ): boolean {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return false;
    entry.summary = summary;
    entry.lastActivity = lastActivity ?? entry.lastActivity;
    entry.outdated = false;
    this.save();
    return true;
  }

  /**
   * Gives the label `from` the name `to` in every entry, or with `to` null
   * takes it off. Returns how many entries had it.
   */
  renameLabel(from: string, to: string | null): number {
    const having = this.entries.filter((e) => e.labels.includes(from));
    for (const entry of having) {
      const kept = entry.labels.filter((l) => l !== from);
      entry.labels = [...new Set(to ? [...kept, to] : kept)].sort();
    }
    if (having.length) this.save();
    return having.length;
  }

  /** Removes the entry for good. False when there is no such entry. */
  forget(id: string): boolean {
    const kept = this.entries.filter((e) => e.id !== id);
    if (kept.length === this.entries.length) return false;
    this.entries = kept;
    this.save();
    return true;
  }

  /**
   * The newest PAGE_SIZE entries on the machine (`target`, or all for null)
   * that match the search and come after the cursor, and the cursor of the
   * next page, or null after the last.
   */
  query(
    target: string | null,
    search: string,
    before: Cursor | null,
  ): { entries: ClosedEntry[]; before: Cursor | null } {
    this.prune();
    const text = search.trim().toLowerCase();
    const matches = this.entries
      .filter(
        (e) =>
          (target === null || e.target === target) &&
          (!text || searchText(e).includes(text)) &&
          (before === null || newestFirst(e, before) > 0),
      )
      .sort(newestFirst);
    const entries = matches.slice(0, PAGE_SIZE);
    const last = entries.at(-1);
    return {
      entries,
      before:
        matches.length > PAGE_SIZE && last
          ? { closedAt: last.closedAt, id: last.id }
          : null,
    };
  }

  /** Drops the entries older than 365 days, so that no read sees them. */
  private prune(): void {
    const kept = this.entries.filter((e) => e.closedAt > Date.now() - KEEP_MS);
    if (kept.length === this.entries.length) return;
    this.entries = kept;
    this.save();
  }
}

/** The list's order. IDs order the entries of the same close time, so a cursor names one place. */
function newestFirst(a: Cursor, b: Cursor): number {
  return b.closedAt - a.closedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

function searchText(e: ClosedEntry): string {
  const summary = e.summary?.summary;
  return [
    summary?.work,
    summary?.next,
    e.herdr.terminal_title_stripped,
    e.herdr.name,
    e.workspaceLabel,
    e.tabLabel,
    e.herdr.cwd,
    e.herdr.agent_session?.value,
    ...e.labels,
  ]
    .join(" ")
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// The file

export function closedFile(stateDir: string): string {
  return join(stateDir, "closed.json");
}

/** Reads closed.json as saved.ts reads the summaries file. */
export function loadClosed(file: string): Promise<ClosedEntry[]> {
  return loadJson<ClosedEntry[]>(file, [], (data) => {
    if (!Array.isArray(data)) throw new Error("not a list");
    // As in summaries.json, a status set by hand that is missing, as in
    // files from before it, or wrong counts as none. So do the labels.
    return data.filter(isClosedEntry).map((e) => ({
      ...e,
      manualStatus: isManualStatus(e.manualStatus) ? e.manualStatus : null,
      labels: Array.isArray(e.labels)
        ? e.labels.filter((l) => labelError(l) === null)
        : [],
    }));
  });
}

/** Checks the fields that the list, the JSON, and the shell commands read. */
function isClosedEntry(value: unknown): value is ClosedEntry {
  const v = value as ClosedEntry | null;
  const session = v?.herdr?.agent_session;
  return (
    typeof v?.id === "string" &&
    isTime(v.closedAt) &&
    (v.closedBy === "dashboard" || v.closedBy === "herdr") &&
    typeof v.target === "string" &&
    typeof v.machine === "string" &&
    (v.workspaceLabel === null || typeof v.workspaceLabel === "string") &&
    typeof v.tabLabel === "string" &&
    typeof v.herdr?.pane_id === "string" &&
    (v.herdr.cwd === undefined || typeof v.herdr.cwd === "string") &&
    (session === undefined ||
      (typeof session?.agent === "string" &&
        typeof session.kind === "string" &&
        typeof session.value === "string")) &&
    (v.summary === null || isStoredSummary(v.summary)) &&
    (v.lastActivity === null || isTime(v.lastActivity)) &&
    typeof v.outdated === "boolean"
  );
}

// ---------------------------------------------------------------------------
// Resuming, and the transcript check

/**
 * What each program takes after its name to resume a session, and to fork
 * it: to copy it into a new session that the program then runs.
 */
const SESSION_ARGS = new Map<
  string,
  Record<"resume" | "fork", (id: string) => string>
>([
  [
    "claude",
    {
      resume: (id) => `--resume ${id}`,
      fork: (id) => `--resume ${id} --fork-session`,
    },
  ],
  ["codex", { resume: (id) => `resume ${id}`, fork: (id) => `fork ${id}` }],
  ["pi", { resume: (id) => `--session ${id}`, fork: (id) => `--fork ${id}` }],
  [
    "grok",
    {
      resume: (id) => `--resume ${id}`,
      fork: (id) => `--resume ${id} --fork-session`,
    },
  ],
]);

/** The program and its arguments for the agent's session, or null for an agent without a session or of another program. */
function sessionArgs(
  herdr: HerdrAgent,
  how: "resume" | "fork",
): { agent: string; args: string } | null {
  const session = herdr.agent_session;
  const args = session && SESSION_ARGS.get(session.agent);
  if (!session || !args) return null;
  return { agent: session.agent, args: args[how](shellQuote(session.value)) };
}

/**
 * A shell command that changes to the agent's directory and resumes its
 * session, or null. A runner's agent names the config folder of its
 * profile, where its conversation lives, as the terminal hand-off needs.
 */
export function resumeCommand(herdr: HerdrAgent): string | null {
  const resume = sessionArgs(herdr, "resume");
  if (!resume) return null;
  const configDir = herdr.runner && runnerConfigDir(herdr);
  const variable = CONFIG_VARIABLES[resume.agent];
  const command = `${configDir && variable ? `${variable}=${shellQuote(configDir)} ` : ""}${resume.agent} ${resume.args}`;
  return herdr.cwd ? `cd ${shellQuote(herdr.cwd)} && ${command}` : command;
}

/** The config folder that a runner's record names with its conversation, or "". */
function runnerConfigDir(herdr: HerdrAgent): string {
  const session = herdr.agent_session as { configDir?: unknown } | undefined;
  return typeof session?.configDir === "string" ? session.configDir : "";
}

/**
 * The line that resumes or forks the agent's session, typed into a new
 * shell in the agent's directory: config.yaml's agent-commands line for its
 * program, so Robert's own flags apply, with the session arguments. Null
 * without a directory, or for a program that agent-commands lacks, such as
 * grok. The start adds sessionModelArgs.
 */
export function sessionLine(
  herdr: HerdrAgent,
  commands: Config["agentCommands"],
  how: "resume" | "fork",
): string | null {
  const session = sessionArgs(herdr, how);
  if (!session || !herdr.cwd || !Object.hasOwn(commands, session.agent))
    return null;
  return `${commands[session.agent as keyof typeof commands]} ${session.args}`;
}

/**
 * The arguments that make a resume or a fork go on with the model and the
 * effort that the session's transcript names last, to go at the end of
 * sessionLine. Without them, Claude Code takes its default effort and not
 * always the session's last model, and Codex takes its default model and
 * effort. Pi restores both by itself, for the branch that it opens, so its
 * line gets none. config.yaml's agent-models are for new agents only.
 *
 * lessismore: the model goes in as the transcript names it. Claude Code's
 * transcript leaves out the "[1m]" of a model such as claude-fable-5-1[1m],
 * so such a session goes on without it. Revisit when Robert runs one.
 */
export async function sessionModelArgs(
  herdr: HerdrAgent,
  ssh: Target["ssh"],
  reader: Pick<ConversationReader, "readModel">,
): Promise<string> {
  const agent = herdr.agent_session?.agent;
  if (agent !== "claude" && agent !== "codex") return "";
  return modelArgs(agent, await reader.readModel(herdr, ssh));
}

/** How long a start waits for Herdr to list the agent that it started. */
const LISTED_WAIT_MS = 30_000;

/**
 * Starts an agent with startAgent, and waits until Herdr lists it, so that
 * its conversation page finds it. Answers where it runs, with the page's
 * path as `conversation`.
 */
export async function startListed(
  client: ActionClient,
  store: Store,
  target: Target,
  where: Parameters<typeof startAgent>[2],
  cwd: string,
  tabLabel: string | null,
  line: string,
): Promise<{ workspace: string; pane: string; conversation: string }> {
  const started = await startAgent(client, target, where, cwd, tabLabel, line);
  if (!(await listed(store, target.id, started.pane, LISTED_WAIT_MS))) {
    throw new Error(
      `the line runs in pane ${started.pane} on ${target.label}, but Herdr listed no agent there within ${LISTED_WAIT_MS / 1000} s`,
    );
  }
  return {
    ...started,
    conversation: `/agents/${encodeURIComponent(target.label)}/${encodeURIComponent(started.pane)}`,
  };
}

/**
 * POST /api/closed/<id>/resume: starts the closed agent again, in its
 * directory, with sessionLine and sessionModelArgs. It goes into a new tab
 * of the tab's old name, in the first workspace of the old name on its
 * machine, or in a new workspace of that name at the end of Herdr's sidebar.
 * The answer waits until Herdr lists the new agent, so that its conversation
 * page finds it: {workspace, pane, conversation}, with the page's path. The
 * entry stays; it leaves the list once Herdr reports the session again
 * (reopened). On a machine of runners, resume.ts resumes the agent, and
 * the watch drops the entry. The caller has checked the request.
 */
export async function resumeClosed(
  req: Request,
  server: Server<undefined>,
  id: string,
  closed: ClosedList,
  store: Store,
  targets: Target[],
  client: ActionClient,
  reader: Pick<ConversationReader, "readModel">,
  machines: Map<string, MachineClient>,
  save: () => void,
): Promise<Response> {
  const entry = closed.find(id);
  if (!entry) return errorResponse(404, "no such closed agent");
  const target = targets.find((t) => t.id === entry.target);
  if (!target)
    return errorResponse(404, `the dashboard no longer lists ${entry.machine}`);
  const machine = machines.get(target.id);
  if (machine) {
    // ama agent start waits for direnv and the harness.
    server.timeout(req, 0);
    return entry.herdr.runner
      ? reopenRunner("resume", entry.herdr, target, machine, store, save)
      : continueClosed(entry, target, machine, store, reader);
  }
  const { herdr, workspaceLabel, tabLabel } = entry;
  const line = sessionLine(herdr, store.getConfig().agentCommands, "resume");
  if (!line || !herdr.cwd)
    return errorResponse(409, "the dashboard cannot resume this agent");
  let cwd: string | null;
  try {
    cwd = await findFolder(target, herdr.cwd);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  if (cwd === null)
    return errorResponse(409, `${target.label} has no folder ${herdr.cwd}`);
  server.timeout(req, 0);
  return callHerdr(async () => {
    const { workspaces } = await client.snapshot(target);
    const workspace =
      workspaceLabel === null
        ? undefined
        : workspaces.find((w) => w.label === workspaceLabel);
    return startListed(
      client,
      store,
      target,
      workspace
        ? { workspace: workspace.workspace_id }
        : { after: null, label: workspaceLabel },
      cwd,
      tabLabel,
      line + (await sessionModelArgs(herdr, target.ssh, reader)),
    );
  });
}

/**
 * POST /api/closed/<id>/refresh: summarizes the closed agent again from its
 * transcript, as r on the overview does for a listed agent, and answers the
 * entry with the new summary. The caller has checked the request.
 */
export async function refreshClosed(
  req: Request,
  server: Server<undefined>,
  id: string,
  closed: ClosedList,
  store: Store,
  targets: Target[],
  refresher: Refresher,
  machines: Map<string, MachineClient>,
): Promise<Response> {
  const entry = closed.find(id);
  if (!entry) return errorResponse(404, "no such closed agent");
  const target = targets.find((t) => t.id === entry.target);
  if (!target)
    return errorResponse(404, `the dashboard no longer lists ${entry.machine}`);
  if (!readsTranscript(entry.herdr))
    return errorResponse(
      409,
      "the dashboard reads no transcript of this agent",
    );
  // Codex takes longer than Bun's 10 s without traffic.
  server.timeout(req, 0);
  try {
    const { summary, lastActivity } = await refresher.summarizeClosed(
      entry.herdr,
      entry.workspaceLabel ?? entry.herdr.workspace_id,
      target,
      req.signal,
    );
    if (!closed.summarized(id, summary, lastActivity))
      return errorResponse(404, "no such closed agent");
  } catch (err) {
    return errorResponse(
      err instanceof SummariesOff ? 409 : 502,
      errorMessage(err),
    );
  }
  const [json] = await entriesJson(
    [entry],
    store,
    targets,
    req.signal,
    machines,
  );
  return Response.json(json);
}

/**
 * The IDs of the entries whose transcript is gone. One script per machine
 * looks for the transcript of each of its entries, as the conversation page
 * finds it. The entries of a machine that is not in `targets`, whose script
 * fails, or that does not answer before `signal` aborts, count as kept, so
 * they keep their actions.
 */
export async function deletedTranscripts(
  entries: ClosedEntry[],
  targets: Target[],
  signal: AbortSignal,
): Promise<Set<string>> {
  const deleted = new Set<string>();
  await Promise.all(
    targets.map(async (target) => {
      const checks = entries.flatMap((e) => {
        const session = e.herdr.agent_session;
        const find =
          e.target === target.id && session && findTranscript(session);
        return find ? [{ id: e.id, find }] : [];
      });
      if (!checks.length) return;
      // Each lookup runs in a subshell, which exits with 1 when it finds no
      // file, and the script prints that exit code.
      const script = checks.map((c) => `(\n${c.find}\n)\necho $?`).join("\n");
      try {
        const output = await runScript(script, target.ssh, signal);
        const codes = output?.split("\n") ?? [];
        checks.forEach((c, i) => {
          if (codes[i] === "1") deleted.add(c.id);
        });
      } catch {
        // The machine did not answer.
      }
    }),
  );
  return deleted;
}

// ---------------------------------------------------------------------------
// The routes

/** GET /api/closed: the newest matches of the query. */
export async function listClosed(
  req: Request,
  closed: ClosedList,
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const params = new URL(req.url).searchParams;
  const { query, errors } = parseClosedQuery(params, targets);
  if (errors.length) return errorResponse(400, errors.join("; "));
  const target =
    query.machine === "all"
      ? null
      : (findMachine(targets, query.machine)?.id ?? null);
  const page = closed.query(target, query.search, query.before);
  const answer: ClosedAgentsJson = {
    machines: targets.map((t) => t.label),
    entries: await entriesJson(
      page.entries,
      store,
      targets,
      req.signal,
      machines,
    ),
    before: page.before && cursorText(page.before),
  };
  return Response.json(answer);
}

/**
 * The routes under /api/closed/<id>:
 *
 * - GET: the entry
 * - POST forget: removes it, and a runner's agent's folder on its machine,
 *   so that no dashboard lists it again
 * - GET conversation?before=<offset> and GET entry?at=<offset>: its
 *   transcript, as for a listed agent. Without `before`, the newest page.
 * - GET log: the end of a runner's log, as {log}
 */
export async function handleClosedRequest(
  req: Request,
  path: { id: string; action?: string },
  closed: ClosedList,
  store: Store,
  targets: Target[],
  reader: ConversationReader,
  machines: Map<string, MachineClient>,
): Promise<Response> {
  const { id, action } = path;
  if (action === "forget") {
    const rejected = checkAction(req);
    if (rejected) return rejected;
    const entry = closed.find(id);
    if (!entry) return errorResponse(404, "no such closed agent");
    if (entry.herdr.runner) {
      const machine = machines.get(entry.target);
      if (!machine)
        return errorResponse(
          404,
          `the dashboard no longer lists ${entry.machine}`,
        );
      try {
        await machine.run(["agent", "forget", entry.herdr.pane_id]);
      } catch (err) {
        // Another dashboard forgot it already, and the watch missed that.
        const text = errorMessage(err);
        if (!text.endsWith(`no agent ${entry.herdr.pane_id}`)) {
          return errorResponse(502, text);
        }
      }
    }
    closed.forget(id);
    return Response.json({ ok: true });
  }
  if (action === "log") return runnerLog(req, id, closed, machines);
  if (action !== undefined && action !== "conversation" && action !== "entry")
    return errorResponse(404, "no such action");
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const entry = closed.find(id);
  if (!entry) return errorResponse(404, "no such closed agent");
  if (action === undefined) {
    const [json] = await entriesJson(
      [entry],
      store,
      targets,
      req.signal,
      machines,
    );
    return Response.json(json);
  }
  const target = targets.find((t) => t.id === entry.target);
  if (!target)
    return errorResponse(404, `the dashboard no longer lists ${entry.machine}`);
  return serveTranscript(req, action, entry.herdr, target.ssh, reader);
}

/** GET /api/closed/<id>/log: the end of the log of the agent's runner. */
async function runnerLog(
  req: Request,
  id: string,
  closed: ClosedList,
  machines: Map<string, MachineClient>,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const entry = closed.find(id);
  if (!entry) return errorResponse(404, "no such closed agent");
  const machine = machines.get(entry.target);
  if (!entry.herdr.runner || !machine)
    return errorResponse(409, "only an agent of a runner has a log");
  try {
    return Response.json({
      log: await machine.run(["agent", "log", entry.herdr.pane_id]),
    });
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/**
 * The entries as JSON, with the transcript check. The check skips a remote
 * machine that is not online, since it would most likely use up the whole
 * deadline. This machine always answers, even while its Herdr is down.
 */
async function entriesJson(
  entries: ClosedEntry[],
  store: Store,
  targets: Target[],
  request: AbortSignal,
  machines: Map<string, MachineClient>,
): Promise<ClosedAgentJson[]> {
  const online = store
    .state()
    .targets.filter((t) => t.status === "online")
    .map((t) => t.id);
  const deleted = await deletedTranscripts(
    entries,
    targets.filter((t) => t.ssh === null || online.includes(t.id)),
    AbortSignal.any([AbortSignal.timeout(CHECK_MS), request]),
  );
  return entries.map((e) => {
    const { herdr, summary } = e;
    const target = targets.find((t) => t.id === e.target);
    const gone = deleted.has(e.id);
    return {
      id: e.id,
      closedAt: new Date(e.closedAt).toISOString(),
      closedBy: e.closedBy,
      // A runner that wrote shutdown, or that died before the machine's
      // last boot (units.ts), closed for the restart.
      reason:
        herdr.runner?.closed?.by === "shutdown"
          ? "closed by the restart"
          : (herdr.runner?.closed?.reason ?? null),
      machine: target?.label ?? e.machine,
      workspaceLabel: e.workspaceLabel,
      tabLabel: e.tabLabel,
      agent: herdr.agent ?? null,
      name: herdr.name ?? null,
      title: herdr.terminal_title_stripped || null,
      cwd: herdr.cwd ?? null,
      labels: e.labels,
      session: sessionJson(herdr.agent_session),
      work: summary?.summary.work ?? null,
      status: e.manualStatus ?? summary?.summary.status ?? null,
      manualStatus: e.manualStatus,
      next: summary?.summary.next ?? null,
      links: webLinks(summary?.summary.links ?? []),
      files: summary?.summary.files ?? [],
      summarizedAt: iso(summary?.ranAt ?? null),
      outdated: e.outdated,
      lastActivity: iso(e.lastActivity),
      resume: gone ? null : resumeCommand(herdr),
      resumable:
        !gone &&
        target !== undefined &&
        (machines.has(target.id)
          ? herdr.runner !== undefined ||
            (HARNESSES as readonly string[]).includes(
              herdr.agent_session?.agent ?? "",
            )
          : sessionLine(herdr, store.getConfig().agentCommands, "resume") !==
            null),
      log:
        herdr.runner && target && machines.has(target.id)
          ? `/api/closed/${encodeURIComponent(e.id)}/log`
          : null,
      // The conversation routes read only on a machine the dashboard lists.
      conversation:
        !gone && target && readsTranscript(herdr)
          ? `/closed/${encodeURIComponent(e.id)}`
          : null,
      transcriptDeleted: gone,
      cutOff: herdr.runner?.closed?.turn
        ? { call: herdr.runner.closed.call }
        : null,
    };
  });
}
