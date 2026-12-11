// GET /api/search: the full-text search of the sessions on every machine,
// open, closed, and outside ama. The route checks the query and hands it to
// the search, which asks each machine's `ama agent search` and merges their
// answers (src/view/search.ts holds the query and the JSON).
//
// A machine finds the sessions and their matches; the dashboard adds what
// only it knows: an open agent's status and summary, a closed agent's
// summary, the pages and agent links of each match, and the resume command.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Server } from "bun";
import { CONFIG_VARIABLES } from "../conversation/read.ts";
import { runtimeDir } from "../runner/paths.ts";
import { errorMessage } from "../shared/errors.ts";
import { blockLink } from "../view/agent-links.ts";
import {
  type MachineSearchAnswer,
  type MachineSearchRequest,
  type MachineSearchSession,
  parseSearchQuery,
  type SearchAnswerJson,
  type SearchMachineStatus,
  type SearchQuery,
  type SearchResultJson,
  searchExportText,
} from "../view/search.ts";
import {
  aiOnly,
  closedAddress,
  conversationAddress,
  findMachine,
  iso,
  labelsOf,
  shortFolder,
  splitName,
  statusOf,
  unknownMachine,
} from "../view/view.ts";
import { errorResponse } from "./checks.ts";
import { type ClosedList, resumeCommand } from "./closed.ts";
import type { Config } from "./config.ts";
import { openInEditor } from "./edit.ts";
import {
  CommandFailed,
  type MachineClient,
  sshTarget,
  type Target,
  Unreachable,
} from "./machine.ts";
import type { Store, TargetView } from "./state.ts";

/** Searches the sessions on the targets that the query names. Tests pass a stand-in. */
export type SearchSessions = (
  query: SearchQuery,
  targets: readonly Target[],
  signal: AbortSignal,
) => Promise<SearchAnswerJson>;

/** How long a machine's `ama agent search` scans before it answers what it found, as partial. */
export const MACHINE_SEARCH_TIMEOUT_MS = 25_000;
/** How long the dashboard waits for a machine's answer: longer than its scan, so a slow scan answers partial instead of dying. */
const ANSWER_MS = 30_000;

/** Answers GET /api/search. The route checks the Host first, as every data route does. */
export async function answerSearch(
  req: Request,
  server: Server<undefined>,
  store: Store,
  targets: readonly Target[],
  machines: Map<string, MachineClient>,
  closed: ClosedList,
  searchSessions: SearchSessions | undefined,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const parsed = parseSearchQuery(new URL(req.url).searchParams);
  if (!parsed.ok) return errorResponse(400, parsed.error);
  const { query } = parsed;
  const errors = unknownMachine(query.machine, targets);
  if (errors.length) return errorResponse(400, errors.join("; "));
  // A search over every machine can take longer than Bun's 10 s idle limit.
  server.timeout(req, 0);
  const search = searchSessions ?? searchMachines(store, machines, closed);
  const answer = await search(query, targets, req.signal);
  return Response.json(answer, { headers: { "cache-control": "no-store" } });
}

/**
 * POST /api/search/export `{query, results}`: writes the search page's
 * sessions as the text of a grep buffer (searchExportText) into a file of
 * this machine's runtime folder, opens it in $EDITOR, and answers `{file}`.
 * `query` is the search's query as the parameters of GET /api/search. A
 * file of another machine goes as /ssh:<SSH target>:<path>, which Emacs
 * reads through TRAMP.
 */
export async function exportSearch(
  req: Request,
  targets: readonly Target[],
  editor: string | undefined,
): Promise<Response> {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  if (!editor) return errorResponse(409, "the server has no $EDITOR");
  const body = await req.json().catch(() => undefined);
  const parsed =
    typeof body?.query === "string"
      ? parseSearchQuery(new URLSearchParams(body.query))
      : undefined;
  if (!parsed?.ok || !isResults(body.results))
    return errorResponse(
      400,
      "send {query, results}: the query's parameters and the sessions of GET /api/search",
    );
  const fileName = (machine: string, file: string) => {
    const target = findMachine(targets, machine);
    const host = target ? sshTarget(target) : null;
    return host ? `/ssh:${host}:${file}` : file;
  };
  const text = searchExportText(
    parsed.query,
    body.results,
    fileName,
    new Date(),
  );
  try {
    const dir = join(runtimeDir(process.env), "search");
    await mkdir(dir, { recursive: true });
    const file = join(
      dir,
      `search-${new Date().toISOString().replace(/[:.]/g, "-")}.grep`,
    );
    await writeFile(file, text);
    const failed = await openInEditor(editor, [file]);
    if (failed) return errorResponse(502, failed);
    return Response.json({ file });
  } catch (err) {
    return errorResponse(500, errorMessage(err));
  }
}

/** Whether a value has the fields of the sessions that searchExportText reads. */
function isResults(value: unknown): value is SearchResultJson[] {
  const isText = (v: unknown) => typeof v === "string";
  return (
    Array.isArray(value) &&
    value.every(
      (r) =>
        isText(r?.name) &&
        isText(r.machine) &&
        typeof r.matches === "number" &&
        Array.isArray(r.snippets) &&
        r.snippets.every(
          (s: { text?: unknown; kind?: unknown } | null) =>
            isText(s?.text) && isText(s?.kind),
        ),
    )
  );
}

/**
 * The search over the machines: each target's `ama agent search`, at once on
 * all of them, with what the dashboard knows of each session added, newest
 * first. `answerMs` is how long a machine may take; tests shorten it.
 */
export function searchMachines(
  store: Store,
  machines: Map<string, MachineClient>,
  closed: ClosedList,
  answerMs = ANSWER_MS,
): SearchSessions {
  return async (query, targets, signal) => {
    const chosen =
      query.machine === "all"
        ? targets
        : [findMachine(targets, query.machine)].filter((t) => t !== undefined);
    const views = store.state().targets;
    const folders = profileFolders(store.getConfig());
    const answers = await Promise.all(
      chosen.map(async (target) => {
        const view = views.find((v) => v.id === target.id);
        const known: SearchMachineStatus = {
          id: target.id,
          label: target.label,
          status: "ok",
          count: 0,
          unchecked: 0,
          partial: false,
        };
        const machine = machines.get(target.id);
        if (!machine || view?.status === "offline")
          return {
            status: {
              ...known,
              status: "offline" as const,
              ...(view?.error && { error: view.error }),
            },
            results: [],
          };
        const request = searchRequest(
          query,
          excludedId(query.excludeAgent, target, targets),
          folders,
        );
        let started = 0;
        try {
          const output = await inTurn(machine, signal, () => {
            started = Date.now();
            return machine.run(
              ["agent", "search", "--json"],
              JSON.stringify(request),
              answerMs,
            );
          });
          const answer = JSON.parse(output) as MachineSearchAnswer;
          const results = answer.sessions
            .map((s) => resultOf(s, target, view, store, closed))
            .filter((r) => query.state === "all" || r.state === query.state);
          return {
            status: {
              ...known,
              count: results.length,
              unchecked: answer.unchecked,
              partial: answer.partial,
              durationMs: answer.durationMs,
              ...(answer.warning && { error: answer.warning }),
            },
            results,
          };
        } catch (err) {
          // The machine command ends at its time limit with an error of its own.
          const timedOut = started > 0 && Date.now() - started >= answerMs;
          return {
            status: {
              ...known,
              ...(timedOut
                ? {
                    status: "timeout" as const,
                    error: `no answer within ${answerMs / 1000} s`,
                  }
                : failure(err)),
            },
            results: [],
          };
        }
      }),
    );
    const { excludeAgent: _, ...shown } = query;
    return {
      query: shown,
      machines: answers.map((a) => a.status),
      results: answers
        .flatMap((a) => a.results)
        .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
        .slice(0, query.limit),
    };
  };
}

/**
 * What `ama agent search --json` reads on stdin. The query and the folders
 * are free text, so they never go on the command line: SSH joins its words
 * for the remote shell, and a word that starts with "-" reads as a flag.
 */
function searchRequest(
  query: SearchQuery,
  excludeAgent: string | null,
  folders: string[],
): MachineSearchRequest {
  return {
    q: query.q,
    regex: query.regex,
    word: query.word,
    case: query.case,
    state: query.state,
    harness: query.harness,
    limit: query.limit,
    ...(excludeAgent && { excludeAgent }),
    timeout: MACHINE_SEARCH_TIMEOUT_MS,
    ...(folders.length && { folders }),
  };
}

/**
 * The config folders that config.yaml's profiles name, so that the machines
 * also search a profile's folder before any agent of it ran there.
 */
function profileFolders(config: Config): string[] {
  const variables = new Set(Object.values(CONFIG_VARIABLES));
  const folders = Object.values(config.profiles).flatMap((profile) =>
    Object.entries(profile.env)
      .filter(([key, dir]) => variables.has(key) && dir.startsWith("/"))
      .map(([, dir]) => dir),
  );
  return [...new Set(folders)];
}

/**
 * The agent ID to leave out on `target`: "machine:ID" names it on its
 * machine only, and a bare ID, or one whose first part names no machine, on
 * every machine.
 */
function excludedId(
  name: string | null,
  target: Target,
  targets: readonly Target[],
): string | null {
  if (!name) return null;
  const [machine, id] = splitName(name) ?? [];
  const named =
    machine === undefined ? undefined : findMachine(targets, machine);
  if (!named) return name;
  return named.id === target.id ? (id ?? null) : null;
}

/**
 * The machine searches that run, by machine client. Each machine runs one
 * search at a time, so two requests never scan its transcripts at once.
 */
const turns = new WeakMap<MachineClient, Promise<unknown>>();

/** Runs `work` once the machine's earlier searches ended. A request that went away while it waited starts nothing. */
function inTurn<T>(
  machine: MachineClient,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const earlier = turns.get(machine) ?? Promise.resolve();
  const mine = earlier.then(() => {
    signal.throwIfAborted();
    return work();
  });
  const settled = mine.catch(() => {});
  turns.set(machine, settled);
  void settled.then(() => {
    if (turns.get(machine) === settled) turns.delete(machine);
  });
  return mine;
}

/** Why a machine gave no answer, as its status says it. */
function failure(err: unknown): Pick<SearchMachineStatus, "status" | "error"> {
  if (err instanceof Unreachable)
    return { status: "offline", error: errorMessage(err) };
  if (
    err instanceof CommandFailed &&
    /no command agent search/.test(err.message)
  )
    return {
      status: "error",
      error: "machine runs an older ama without session search",
    };
  return { status: "error", error: errorMessage(err) };
}

/** A machine's session as the dashboard answers it, with what the store and the closed list know of it. */
function resultOf(
  s: MachineSearchSession,
  target: Target,
  view: TargetView | undefined,
  store: Store,
  closed: ClosedList,
): SearchResultJson {
  const base = {
    key: `${target.id}:${s.origin}:${s.id}`,
    machine: target.label,
    target: target.id,
    harness: s.harness,
    cwd: s.cwd,
    switched: s.switched ?? null,
    modifiedAt: new Date(s.modifiedAt).toISOString(),
    file: s.file ?? null,
    matches: s.matches,
    ...(s.matchesMore && { matchesMore: true }),
  };
  if (s.origin === "outside") {
    return {
      ...base,
      state: "outside",
      agentId: null,
      parentId: null,
      name: s.name?.trim() || `${s.harness} session ${s.id.slice(0, 8)}`,
      model: s.model ?? null,
      workspace: null,
      labels: [],
      configDir: s.session.configDir ? shortFolder(s.session.configDir) : null,
      work: null,
      closedAt: null,
      address: null,
      amaLink: null,
      resumeCommand: resumeCommand({ conversation: s.session, cwd: s.cwd }),
      snippets: s.snippets.map((sn) => ({
        ...sn,
        file: sn.file ?? null,
        line: sn.line ?? null,
        address: null,
        amaLink: null,
      })),
    };
  }
  // The store and the closed list are newer than the machine's answer while
  // an agent closes or resumes. A hidden sub-agent is open, without a view.
  const agent = store.agent(target.id, s.id);
  const entry = closed.find(target.id, s.id);
  const open = !!agent || store.hides(target.id, s.id) || (!entry && !!s.open);
  const address = open
    ? conversationAddress(target.label, s.id)
    : closedAddress(target.label, s.id);
  const name = `${target.label}:${s.id}`;
  const workspace = view?.workspaces.find(
    (w) => w.id === agent?.record.workspaceId,
  );
  // A hidden sub-agent has no view in the store, so no labels but a closed entry's.
  const fromAi = agent ? aiOnly(agent, workspace) : [];
  return {
    ...base,
    state: open ? "open" : "closed",
    ...(agent && { status: statusOf(agent) }),
    agentId: s.id,
    parentId: s.parentId ?? null,
    name: (agent ?? entry)?.record.name || s.name?.trim() || s.id,
    model: (agent?.model ?? entry?.model)?.model ?? s.model ?? null,
    workspace: workspace?.label ?? entry?.workspaceLabel ?? s.workspace ?? null,
    labels: agent ? labelsOf(agent, workspace) : (entry?.labels ?? []),
    ...(fromAi.length && { aiLabels: fromAi }),
    configDir: null,
    work: (agent?.summary ?? entry?.summary)?.summary.work ?? null,
    closedAt: open ? null : iso(s.closedAt ?? entry?.closedAt ?? null),
    address,
    amaLink: blockLink(name),
    resumeCommand: open
      ? null
      : resumeCommand(entry?.record ?? { conversation: s.session, cwd: s.cwd }),
    snippets: s.snippets.map((sn) => ({
      ...sn,
      file: sn.file ?? null,
      line: sn.line ?? null,
      address: sn.block ? `${address}#block=${sn.block}` : address,
      amaLink: blockLink(name, sn.block ?? undefined),
    })),
  };
}
