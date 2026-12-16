// The recently closed agents: the list that the store records them in, its
// file closed.json in --state-dir, the search and the pages of GET
// /api/closed, the resume command and the Resume action, the refresh of a
// summary, the transcript check, and the routes under /api/closed/<machine>/<id>. See BRIEF.org, "Recently closed agents".
//
// An agent keeps its record on its machine after it closes, and that record
// is the truth (BRIEF.org, "Closed agents, Resume, Restart, and a reboot").
// closed.json is the dashboard's index for the search: one entry per agent,
// with its final record and what the dashboard knew about it. records.ts
// feeds it from the watch and from `ama agent closed` at each connect.
// Forget deletes the agent's folder.

import { basename, dirname, join } from "node:path";
import type { Server } from "bun";
import type { ModelSetting } from "../conversation/model.ts";
import { onMachine } from "../conversation/query.ts";
import {
  CONFIG_VARIABLES,
  findTranscript,
  missingTranscripts,
  readsTranscript,
  shellQuote,
} from "../conversation/read.ts";
import { AGENT_FOLDERS } from "../runner/antigravity.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type ClosedAgentJson,
  type ClosedAgentsJson,
  type Cursor,
  closedApiPath,
  cursorText,
  parseClosedQuery,
} from "../view/closed.ts";
import { type AgentMeta, normalizeAgentMeta } from "../view/meta.ts";
import {
  closedAddress,
  findMachine,
  iso,
  labelError,
  sessionJson,
  webLinks,
} from "../view/view.ts";
import { cancelWait, findFolder, isFolder } from "./actions.ts";
import { checkAction, errorResponse } from "./checks.ts";
import { type ConversationReader, serveTranscript } from "./conversation.ts";
import { checkEnvrc } from "./direnv.ts";
import type { MachineClient, Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import { type Refresher, SummariesOff } from "./refresh.ts";
import { reopenRunner } from "./resume.ts";
import { isManualStatus, isStoredSummary, isTime, loadJson } from "./saved.ts";
import {
  type ManualStatus,
  type Store,
  type StoredSummary,
  summaryKey,
} from "./state.ts";

/** An agent that closed, with what the store knew about it then. */
export interface ClosedEntry {
  /** When the store saw the agent leave, in ms since the epoch. */
  closedAt: number;
  /** The machine's ID, as in Target.id. */
  target: string;
  /** The machine's label then. */
  machine: string;
  /** The agent's fields from its final record. */
  record: RecordView;
  workspaceLabel: string | null;
  /** The labels the agent had, its workspace's included, in the order of their names. */
  labels: string[];
  summary: StoredSummary | null;
  /** The status Robert set by hand. It wins over the summary's status. */
  manualStatus: ManualStatus | null;
  lastActivity: number | null;
  outdated: boolean;
  /**
   * The model and effort that the agent showed when it closed. An entry
   * from before 2026-11-29 lacks it, and shows its record's.
   */
  model?: ModelSetting | null;
  /**
   * The row tag (rowTag in src/view/table.ts) of the machine's closed record
   * that this entry came from. Absent in entries from before 2026-12-16,
   * which makes their group differ once on connect.
   */
  tag?: string;
  /** Machine-side metadata (`agents/<id>/meta.json`) when the machine supports it. */
  meta?: AgentMeta;
}

/** The stable key of a closed entry within ClosedList and cursors. */
export const closedEntryKey = (target: string, agentId: string): string =>
  `${target}:${agentId}`;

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
  private readonly listeners = new Set<() => void>();

  constructor(
    private entries: ClosedEntry[],
    private readonly save: () => void = () => {},
  ) {}

  /** Calls `listener` whenever entries are added, reopened, or forgotten. */
  listen(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Isolate listener failures.
      }
    }
  }

  /** What closed.json holds. */
  saved(): ClosedEntry[] {
    return this.entries;
  }

  /**
   * Adds the entry. An agent has one entry: a later close of it replaces the
   * entry, and the same close again changes nothing but the agent's waits
   * (which change while it is closed) and row tag.
   */
  add(entry: ClosedEntry): void {
    const same = (e: ClosedEntry) =>
      e.target === entry.target && e.record.id === entry.record.id;
    const existing = this.entries.find(
      (e) => same(e) && e.closedAt === entry.closedAt,
    );
    if (existing) {
      let saved = false;
      let notified = false;
      if (
        existing.record.createdAt === undefined &&
        entry.record.createdAt !== undefined
      ) {
        existing.record.createdAt = entry.record.createdAt;
        saved = true;
      }
      if (entry.tag !== undefined && existing.tag !== entry.tag) {
        existing.tag = entry.tag;
        saved = true;
      }
      const { waits } = entry.record.runner;
      if (
        JSON.stringify(existing.record.runner.waits) !== JSON.stringify(waits)
      ) {
        existing.record.runner = { ...existing.record.runner, waits };
        if (!waits) delete existing.record.runner.waits;
        saved = true;
        notified = true;
      }
      if (entry.meta !== undefined) {
        if (!Bun.deepEquals(existing.meta, entry.meta)) {
          existing.meta = entry.meta;
          saved = true;
          notified = true;
        }
        if (!Bun.deepEquals(existing.labels, entry.labels)) {
          existing.labels = entry.labels;
          saved = true;
          notified = true;
        }
        if (!Bun.deepEquals(existing.summary, entry.summary)) {
          existing.summary = entry.summary;
          saved = true;
          notified = true;
        }
        if (existing.manualStatus !== entry.manualStatus) {
          existing.manualStatus = entry.manualStatus;
          saved = true;
          notified = true;
        }
        if (existing.outdated !== entry.outdated) {
          existing.outdated = entry.outdated;
          saved = true;
          notified = true;
        }
        if (existing.workspaceLabel !== entry.workspaceLabel) {
          existing.workspaceLabel = entry.workspaceLabel;
          saved = true;
          notified = true;
        }
      }
      if (saved) this.save();
      if (notified) this.notify();
      return;
    }
    this.entries = this.entries.filter((e) => !same(e));
    this.entries.push(entry);
    this.save();
    this.notify();
  }

  /** Drops the entries of the agents that the machine lists open again, as after a resume. */
  reopened(target: string, agents: RecordView[]): void {
    const open = new Set(agents.map((a) => a.id));
    const kept = this.entries.filter(
      (e) => e.target !== target || !open.has(e.record.id),
    );
    if (kept.length === this.entries.length) return;
    this.entries = kept;
    this.save();
    this.notify();
  }

  /** The entries of the machine's agents. */
  ofMachine(target: string): ClosedEntry[] {
    return this.entries.filter((e) => e.target === target);
  }

  /** Finds the closed entry of `(target, agentId)`. */
  find(target: string, agentId: string): ClosedEntry | undefined {
    return this.entries.find(
      (e) => e.target === target && e.record.id === agentId,
    );
  }

  /**
   * Finds the closed entry named by a route's `<machine>/<agentId>`, matching
   * `machine` through `targets` (by ID or label), or else by the entry's saved
   * target ID or machine label for a machine no longer in `config.yaml`.
   */
  findByName(
    machine: string,
    agentId: string,
    targets: readonly Target[],
  ): ClosedEntry | undefined {
    const target = findMachine(targets, machine)?.id;
    if (target !== undefined) return this.find(target, agentId);
    return this.entries.find(
      (e) =>
        (e.target === machine || e.machine === machine) &&
        e.record.id === agentId,
    );
  }

  /** Puts a new summary into the entry. False when there is no such entry. */
  summarized(
    target: string,
    agentId: string,
    summary: StoredSummary,
    lastActivity: number | null,
  ): boolean {
    const entry = this.find(target, agentId);
    if (!entry) return false;
    entry.summary = summary;
    entry.lastActivity = lastActivity ?? entry.lastActivity;
    entry.outdated = false;
    this.save();
    return true;
  }

  /**
   * Recomputes dynamic labels on closed entries of `target` that carry
   * machine-side metadata (e.g. after a workspace label or config.yaml rule change).
   */
  refreshLabels(
    target: string,
    compute: (entry: ClosedEntry) => string[],
  ): void {
    let changed = false;
    for (const entry of this.entries) {
      if (entry.target !== target || entry.meta === undefined) continue;
      const next = compute(entry);
      if (Bun.deepEquals(entry.labels, next)) continue;
      entry.labels = next;
      changed = true;
    }
    if (changed) {
      this.save();
      this.notify();
    }
  }

  /** Updates machine-side metadata (and derived fields) on one closed entry. */
  updateMeta(
    target: string,
    agentId: string,
    meta: AgentMeta,
    derived: {
      labels: string[];
      summary: StoredSummary | null;
      manualStatus: ManualStatus | null;
      outdated: boolean;
    },
  ): boolean {
    const entry = this.find(target, agentId);
    if (!entry) return false;
    let changed = false;
    if (!Bun.deepEquals(entry.meta, meta)) {
      entry.meta = meta;
      changed = true;
    }
    if (!Bun.deepEquals(entry.labels, derived.labels)) {
      entry.labels = derived.labels;
      changed = true;
    }
    if (!Bun.deepEquals(entry.summary, derived.summary)) {
      entry.summary = derived.summary;
      changed = true;
    }
    if (entry.manualStatus !== derived.manualStatus) {
      entry.manualStatus = derived.manualStatus;
      changed = true;
    }
    if (entry.outdated !== derived.outdated) {
      entry.outdated = derived.outdated;
      changed = true;
    }
    if (changed) {
      this.save();
      this.notify();
    }
    return true;
  }

  /**
   * Gives the label `from` the name `to` in every entry, or with `to` null
   * takes it off. Returns how many entries had it.
   */
  renameLabel(
    from: string,
    to: string | null,
    skipTargets?: ReadonlySet<string>,
  ): number {
    const having = this.entries.filter(
      (e) => !skipTargets?.has(e.target) && e.labels.includes(from),
    );
    for (const entry of having) {
      const kept = entry.labels.filter((l) => l !== from);
      entry.labels = [...new Set(to ? [...kept, to] : kept)].sort();
    }
    if (having.length) this.save();
    return having.length;
  }

  /** Removes the entry for good. False when there is no such entry. */
  forget(target: string, agentId: string): boolean {
    const kept = this.entries.filter(
      (e) => !(e.target === target && e.record.id === agentId),
    );
    if (kept.length === this.entries.length) return false;
    this.entries = kept;
    this.save();
    this.notify();
    return true;
  }

  /**
   * The newest PAGE_SIZE entries on the machine (`target`, or all for null)
   * that match the search and come after the cursor, and the cursor of the
   * next page, or null after the last. The agents of routines' runs count
   * only with `runs`.
   */
  query(
    target: string | null,
    search: string,
    before: Cursor | null,
    runs = false,
  ): { entries: ClosedEntry[]; before: Cursor | null } {
    const text = search.trim().toLowerCase();
    const cursorOf = (e: ClosedEntry): Cursor => ({
      closedAt: e.closedAt,
      id: closedEntryKey(e.target, e.record.id),
    });
    const matches = this.entries
      .filter(
        (e) =>
          // Sub-agents stay in closed.json for persistent links and stats,
          // but do not clutter the Recently closed list.
          e.record.runner.parent === null &&
          // A routine keeps its runs on its own page (ROUTINES.org, D81).
          (runs || !e.record.runner.routine) &&
          (target === null || e.target === target) &&
          (!text || searchText(e).includes(text)) &&
          (before === null || newestFirst(cursorOf(e), before) > 0),
      )
      .sort((a, b) => newestFirst(cursorOf(a), cursorOf(b)));
    const entries = matches.slice(0, PAGE_SIZE);
    const last = entries.at(-1);
    return {
      entries,
      before: matches.length > PAGE_SIZE && last ? cursorOf(last) : null,
    };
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
    e.record.name,
    e.workspaceLabel,
    e.record.cwd,
    e.record.conversation?.value,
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
    return data.filter(isClosedEntry).map((e) => {
      const {
        id: _legacy,
        tag,
        meta,
        ...rest
      } = e as ClosedEntry & {
        id?: unknown;
      };
      return {
        ...rest,
        ...(typeof tag === "string" && { tag }),
        ...(meta !== undefined && { meta: normalizeAgentMeta(meta) }),
        manualStatus: isManualStatus(e.manualStatus) ? e.manualStatus : null,
        labels: Array.isArray(e.labels)
          ? e.labels.filter((l) => labelError(l) === null)
          : [],
      };
    });
  });
}

/** Checks the fields that the list, the JSON, and the shell commands read. */
function isClosedEntry(value: unknown): value is ClosedEntry {
  const v = value as ClosedEntry | null;
  const session = v?.record?.conversation;
  return (
    typeof v === "object" &&
    v !== null &&
    isTime(v.closedAt) &&
    typeof v.target === "string" &&
    typeof v.machine === "string" &&
    (v.workspaceLabel === null || typeof v.workspaceLabel === "string") &&
    typeof v.record?.id === "string" &&
    typeof v.record.runner === "object" &&
    v.record.runner !== null &&
    (v.record.cwd === undefined || typeof v.record.cwd === "string") &&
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
 * The command that resumes a session in each program.
 * lessismore: agy takes no Gemini folder outside of acp, so an Antigravity
 * agent from before its own data folder, of a profile with --gemini-dir,
 * resumes in the default folder, which lacks its conversation. Revisit when
 * a profile sets one.
 */
const RESUME_COMMANDS = new Map<string, (id: string) => string>([
  ["claude", (id) => `claude --resume ${id}`],
  ["codex", (id) => `codex resume ${id}`],
  ["pi", (id) => `pi --session ${id}`],
  ["grok", (id) => `grok --resume ${id}`],
  ["antigravity", (id) => `agy --conversation ${id}`],
]);

/**
 * A shell command that changes to the agent's directory and resumes its
 * session, or null. A runner's agent, and a session that the search found
 * outside ama, name the config folder where the conversation lives, as the
 * terminal hand-off needs.
 */
export function resumeCommand(record: {
  conversation?: { agent: string; value: string; configDir?: unknown };
  cwd?: string | null;
}): string | null {
  const session = record.conversation;
  const resume = session && RESUME_COMMANDS.get(session.agent);
  if (!session || !resume) return null;
  const configDir =
    typeof session.configDir === "string" ? session.configDir : "";
  // A terminal's agy opens only agy's default data folder, not an agent's own.
  if (
    session.agent === "antigravity" &&
    basename(dirname(configDir)) === AGENT_FOLDERS
  ) {
    return null;
  }
  const variable = CONFIG_VARIABLES[session.agent];
  const command = `${configDir && variable ? `${variable}=${shellQuote(configDir)} ` : ""}${resume(shellQuote(session.value))}`;
  return record.cwd ? `cd ${shellQuote(record.cwd)} && ${command}` : command;
}

/**
 * POST /api/closed/<machine>/<id>/resume: starts the closed agent again under
 * its ID, and the watch drops the entry. The caller has checked the request.
 */
export async function resumeClosed(
  req: Request,
  server: Server<undefined>,
  path: { machine: string; pane: string },
  closed: ClosedList,
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
  save: () => void,
): Promise<Response> {
  const entry = closed.findByName(path.machine, path.pane, targets);
  if (!entry) return errorResponse(404, "no such closed agent");
  const target = targets.find((t) => t.id === entry.target);
  if (!target)
    return errorResponse(404, `the dashboard no longer lists ${entry.machine}`);
  const machine = machines.get(target.id);
  if (!machine) return errorResponse(502, "the machine has no client");
  // Without its own folder, the agent resumes in the record's.
  const body = await req.json().catch(() => ({}));
  const asked: unknown = body?.folder;
  if (asked !== undefined && !isFolder(asked)) {
    return errorResponse(
      400,
      "folder must be an absolute path, or ~ or a path that starts with ~/",
    );
  }
  // ama agent resume waits for direnv and the harness.
  server.timeout(req, 0);
  const { workspaceId, cwd: old } = entry.record;
  const wanted = asked ?? old;
  let cwd: string | null | undefined = old;
  if (wanted) {
    try {
      cwd = await findFolder(target, wanted);
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
    // The page then asks for another folder (src/page/resume.ts).
    if (cwd === null) {
      return Response.json(
        { error: `${target.label} has no folder ${wanted}`, folderGone: true },
        { status: 409 },
      );
    }
  }
  const allowEnvrc = body?.allowEnvrc === true;
  if (cwd) {
    const blocked = await checkEnvrc(target, cwd, allowEnvrc);
    if (blocked) return blocked;
  }
  // A record can name a workspace whose file is gone, as those of Herdr's
  // closed agents do. Then the agent resumes in a new workspace of the old
  // name. A create with the ID of a workspace that exists changes nothing.
  if (cwd) {
    try {
      await machine.run(
        ["workspace", "create", "--json"],
        JSON.stringify({
          id: workspaceId,
          name: entry.workspaceLabel ?? basename(cwd),
          folder: cwd,
        }),
      );
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }
  return reopenRunner(
    "resume",
    entry.record,
    entry.summary !== null && !entry.outdated,
    target,
    machine,
    store,
    save,
    cwd !== old ? cwd : undefined,
    allowEnvrc,
  );
}

/**
 * POST /api/closed/<machine>/<id>/refresh: summarizes the closed agent again
 * from its transcript, as r on the overview does for a listed agent, and
 * answers the entry with the new summary. The caller has checked the request.
 */
export async function refreshClosed(
  req: Request,
  server: Server<undefined>,
  path: { machine: string; pane: string },
  closed: ClosedList,
  store: Store,
  targets: Target[],
  refresher: Refresher,
  machines: Map<string, MachineClient>,
): Promise<Response> {
  const entry = closed.findByName(path.machine, path.pane, targets);
  if (!entry) return errorResponse(404, "no such closed agent");
  const target = targets.find((t) => t.id === entry.target);
  if (!target)
    return errorResponse(404, `the dashboard no longer lists ${entry.machine}`);
  if (!readsTranscript(entry.record))
    return errorResponse(
      409,
      "the dashboard reads no transcript of this agent",
    );
  // Codex takes longer than Bun's 10 s without traffic.
  server.timeout(req, 0);
  try {
    const { summary, lastActivity } = await refresher.summarizeClosed(
      entry.record,
      entry.workspaceLabel ?? entry.record.workspaceId,
      target,
      req.signal,
    );
    const machine = store.isMetaCapable(entry.target)
      ? machines.get(entry.target)
      : undefined;
    if (machine) {
      const meta = JSON.parse(
        await machine.run(
          ["agent", "meta", "set", entry.record.id],
          JSON.stringify({ action: "summary", summary }),
        ),
      ) as AgentMeta;
      if (
        !closed.summarized(entry.target, entry.record.id, summary, lastActivity)
      ) {
        return errorResponse(404, "no such closed agent");
      }
      store.applyAgentMeta(entry.target, entry.record.id, meta);
    } else if (
      !closed.summarized(entry.target, entry.record.id, summary, lastActivity)
    ) {
      return errorResponse(404, "no such closed agent");
    }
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
 * The IDs of the entries whose transcript is gone. One query per remote
 * machine (or one local check for this machine) looks for the transcript of
 * each of its entries, as the conversation page finds it. The entries of a
 * machine that is not in `targets`, whose query fails, or that does not answer
 * before `signal` aborts, count as kept, so they keep their actions.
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
        const session = e.record.conversation;
        return e.target === target.id && session && findTranscript(session)
          ? [
              {
                key: closedEntryKey(e.target, e.record.id),
                conversation: session,
              },
            ]
          : [];
      });
      if (!checks.length) return;
      try {
        const missing = await onMachine(
          target.ssh,
          "closed-transcripts",
          { checks },
          () => missingTranscripts(checks, null, signal),
          signal,
        );
        for (const key of missing) deleted.add(key);
      } catch {
        // The machine did not answer, or its ama lacks the query.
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
  const page = closed.query(target, query.search, query.before, query.runs);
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
 * The routes under /api/closed/<machine>/<id>:
 *
 * - GET: the entry
 * - POST forget: removes it, and a runner's agent's folder on its machine,
 *   so that no dashboard lists it again
 * - GET conversation?before=<offset> and GET entry?at=<offset>: its
 *   transcript, as for a listed agent. Without `before`, the newest page.
 * - GET log: the end of a runner's log, as {log}
 * - POST cancel-wait: cancels one of the agent's waits (cancelWait)
 */
export async function handleClosedRequest(
  req: Request,
  path: { machine: string; pane: string; action?: string },
  closed: ClosedList,
  store: Store,
  targets: Target[],
  reader: ConversationReader,
  machines: Map<string, MachineClient>,
): Promise<Response> {
  const { machine: machineName, pane, action } = path;
  if (action === "forget") {
    const rejected = checkAction(req);
    if (rejected) return rejected;
    const entry = closed.findByName(machineName, pane, targets);
    if (!entry) return errorResponse(404, "no such closed agent");
    const machine = machines.get(entry.target);
    if (!machine)
      return errorResponse(
        404,
        `the dashboard no longer lists ${entry.machine}`,
      );
    try {
      await machine.run(["agent", "forget", entry.record.id]);
    } catch (err) {
      // Another dashboard forgot it already, and the watch missed that.
      const text = errorMessage(err);
      if (!text.endsWith(`no agent ${entry.record.id}`)) {
        return errorResponse(502, text);
      }
    }
    closed.forget(entry.target, entry.record.id);
    return Response.json({ ok: true });
  }
  if (action === "log") return runnerLog(req, path, closed, targets, machines);
  if (action === "cancel-wait") {
    const rejected = checkAction(req);
    if (rejected) return rejected;
    const entry = closed.findByName(machineName, pane, targets);
    const machine = entry && machines.get(entry.target);
    if (!entry || !machine) return errorResponse(404, "no such closed agent");
    return cancelWait(
      entry.record,
      machine,
      await req.json().catch(() => null),
    );
  }
  if (action !== undefined && action !== "conversation" && action !== "entry")
    return errorResponse(404, "no such action");
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const entry = closed.findByName(machineName, pane, targets);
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
  return serveTranscript(req, action, entry.record, target.ssh, reader);
}

/** GET /api/closed/<machine>/<id>/log: the end of the log of the agent's runner. */
async function runnerLog(
  req: Request,
  path: { machine: string; pane: string },
  closed: ClosedList,
  targets: Target[],
  machines: Map<string, MachineClient>,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const entry = closed.findByName(path.machine, path.pane, targets);
  if (!entry) return errorResponse(404, "no such closed agent");
  const machine = machines.get(entry.target);
  if (!entry.record.runner.run || !machine)
    return errorResponse(409, "only an agent whose runner ran has a log");
  try {
    return Response.json({
      log: await machine.run(["agent", "log", entry.record.id]),
    });
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/**
 * The entries as JSON, with the transcript check. The check skips a remote
 * machine that is not online, since it would most likely use up the whole
 * deadline. This machine always answers.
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
    const { record, summary } = e;
    const { model, effort } = record.runner;
    const target = targets.find((t) => t.id === e.target);
    const machine = target?.label ?? e.machine;
    const gone = deleted.has(closedEntryKey(e.target, record.id));
    return {
      id: `${machine}:${record.id}`,
      agentId: record.id,
      closedAt: new Date(e.closedAt).toISOString(),
      // A runner that wrote shutdown, or that died before the machine's
      // last boot (units.ts), closed for the restart.
      reason:
        record.runner.closed?.by === "shutdown"
          ? "closed by the restart"
          : (record.runner.closed?.reason ?? "closed"),
      machine,
      workspaceId: record.workspaceId,
      workspaceLabel: e.workspaceLabel,
      agent: record.harness ?? null,
      name: record.name ?? null,
      cwd: record.cwd ?? null,
      labels: e.labels,
      pins: store.pinsOf(summaryKey(e.target, record)),
      session: sessionJson(record.conversation),
      work: summary?.summary.work ?? null,
      status: e.manualStatus ?? summary?.summary.status ?? null,
      manualStatus: e.manualStatus,
      next: summary?.summary.next ?? null,
      links: webLinks(summary?.summary.links ?? []),
      files: summary?.summary.files ?? [],
      summarizedAt: iso(summary?.ranAt ?? null),
      outdated: e.outdated,
      lastActivity: iso(e.lastActivity),
      model: e.model ?? (model || effort ? { model, effort } : null),
      context: record.runner.context ?? null,
      ...(record.runner.cost && { cost: record.runner.cost }),
      resume: gone ? null : resumeCommand(record),
      resumable: !gone && target !== undefined && machines.has(target.id),
      // A record that the move from Herdr wrote never had a runner.
      log:
        record.runner.run && target && machines.has(target.id)
          ? closedApiPath(machine, record.id, "log")
          : null,
      // The conversation routes read only on a machine the dashboard lists.
      conversation:
        !gone && target && readsTranscript(record)
          ? closedAddress(machine, record.id)
          : null,
      transcriptDeleted: gone,
      cutOff: record.runner.closed?.turn
        ? { call: record.runner.closed.call }
        : null,
      waits: record.runner.waits ?? [],
    };
  });
}
