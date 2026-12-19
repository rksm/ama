// The agent conversation routes behind /api/agents/<machine>/<pane>/<action>:
//
// - GET live: Server-Sent Events. The newest page of entries, then each new
//   entry, the agent's view, session changes, and the reply that the harness
//   writes now. See LiveMessage.
// - GET conversation?before=<offset>: the page of entries that ends before
//   the offset, or the newest page without it. With &from=<offset>, it
//   reads back no further than that. GET conversation?after=<offset>&until=
//   <offset>: the page that starts at `after` (0 for the conversation's
//   start) and ends at `until` at most. See Span in read.ts.
// - GET entry?at=<offset>&previous=<offset>: the entries of one transcript
//   line in full, parsed with the line before it when `previous` names that.
// - GET outline: every prompt of the conversation, for the page's radar. See
//   Outline.
// - GET subagents: the agent's subagents. See SubagentList.
// - GET prompts, and prompts?all: the prompts sent in the agent's folder,
//   or in all folders, on its machine. See PromptHistory.
// - GET background?id=<task ID>: the end of the output of one of the
//   agent's background tasks. See TaskOutput.
// - GET subagents/<id>/conversation?before=<offset>,
//   subagents/<id>/entry?at=<offset>, and subagents/<id>/outline: as above,
//   for one subagent.
//
// They only read, so they take no checkAction. The client never names a file:
// the reader finds it from the agent that the page lists, and a subagent's
// from the agent and the subagent's ID. For an agent that the server does
// not list, the reads answer 404. EventSource cannot read a 404, so the live
// stream says that the agent is gone instead. A closed agent's reads (see
// closed.ts) share serveTranscript.
//
// See BRIEF.org, "Agent conversation page".

import type { Server } from "bun";
import {
  type BackfillMessage,
  extractProgressMilestones,
} from "../ai/progress.ts";
import { type Entry, rewindRanges } from "../conversation/entries.ts";
import {
  mergePromptHistory,
  type PastPrompt,
  type PromptHistoryAnswer,
  type RunnerConversation,
  type readPromptHistory,
  splitRunnerCache,
} from "../conversation/history.ts";
import type { readModel } from "../conversation/model.ts";
import type { readOutline } from "../conversation/outline.ts";
import { askMachine, onMachine } from "../conversation/query.ts";
import {
  type Agent,
  type lineEntries,
  type newestPage,
  type olderPage,
  type Page,
  type promptsWith,
  type readsTranscript,
  type readTaskOutput,
  type Span,
  type Ssh,
  type StintStart,
  SUBAGENT_ID,
  type spanPage,
} from "../conversation/read.ts";
import type { listSubagents, Subagent } from "../conversation/subagents.ts";
import type { ReplyPart } from "../runner/runner.ts";
import { errorMessage } from "../shared/errors.ts";
import { blockPart } from "../view/agent-links.ts";
import type { ProgressEntry } from "../view/meta.ts";
import { findMachine } from "../view/view.ts";
import { type AgentPath, findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { FollowFn } from "./follows.ts";
import type { MachineClient, Target } from "./machine.ts";
import { type PageStreams, RETRY } from "./page-streams.ts";
import { SUMMARIES_OFF, summaryModel } from "./refresh.ts";
import type { AgentView, Store } from "./state.ts";
import type { SummaryUsage } from "./summary-usage.ts";

/** A message on an agent's live stream. The page imports this type. */
export type LiveMessage =
  /**
   * First, and after the agent's session changed: the newest page, or null
   * when the agent has no transcript that the dashboard reads. An agent
   * whose transcript has no file yet gets an empty page.
   * Its SSE ID is "<session> <end>", upgraded to "<session> <end> <check>"
   * once following starts, so a reconnect resumes after it.
   */
  | {
      type: "page";
      session: string | null;
      page: OlderPage | null;
    }
  /** New entries at the end of the transcript. SSE ID: "<session> <end> <check>". */
  | { type: "entries"; entries: Entry[] }
  /**
   * The agent as the overview shows it: once after each connect, then on
   * each change. Null when the agent is gone, or when its machine is online
   * or unknown and does not list it; the stream then ends.
   */
  | {
      type: "agent";
      agent: AgentView | null;
      /** The machine's label. */
      machine: string;
      workspace: string | null;
      name: string | null;
      /** All the agent's labels: its own and its workspace's. */
      labels: string[];
      /**
       * With a null agent, after the agent was there: the agent still runs,
       * but the store hides it, as a sub-agent while "Show sub-agents" is
       * off. Otherwise it closed.
       */
      hidden?: boolean;
    }
  /**
   * The reply that the agent's harness writes now, from its runner, while a
   * turn runs: a part, or null when none runs or the runner's stream ended.
   * It has no SSE ID: a reconnect starts a new stream, whose first part says
   * how the reply is. See BRIEF.org, "The streamed reply".
   */
  | { type: "reply"; reply: ReplyPart | null }
  /** Reading the transcript failed. The page shows it; the stream then ends. */
  | { type: "error"; error: string };

/** The answer of GET conversation. */
export interface OlderPage {
  entries: Entry[];
  /** Where the next older page ends, or null at the file's start. */
  before: number | null;
  /** The page of a span's: where it ends, and where a page after it starts. */
  end?: number;
  /**
   * After a harness switch, the conversation's stints, oldest first: a
   * reply names the program of the last stint that starts at or before it.
   */
  stints?: StintStart[];
}

/** The answer of GET outline: every prompt of the conversation, in the page's offsets, and where it ends. */
export type { Outline } from "../conversation/outline.ts";

/** The answer of GET entry. */
export interface LineEntries {
  entries: Entry[];
}

/** The answer of GET subagents: the agent's names, for the subagent page's header, and its subagents, oldest first. */
export interface SubagentList {
  /** The machine's label. */
  machine: string;
  workspace: string | null;
  name: string | null;
  subagents: Subagent[];
}

/** The answer of GET prompts: the folder that the prompts were sent in or below, or null for all folders, and the prompts, newest first. */
export interface PromptHistory {
  folder: string | null;
  prompts: PastPrompt[];
}

/** The answer of GET background: the end of the task's output, or null when its file is gone. */
export interface TaskOutput {
  output: string | null;
}

/** The transcript reads of src/conversation/read.ts, model.ts, subagents.ts, and history.ts. Tests pass a fake. */
export interface ConversationReader {
  readModel: typeof readModel;
  newestPage: typeof newestPage;
  olderPage: typeof olderPage;
  spanPage: typeof spanPage;
  lineEntries: typeof lineEntries;
  readOutline: typeof readOutline;
  promptsWith: typeof promptsWith;
  follow: FollowFn;
  readsTranscript: typeof readsTranscript;
  listSubagents: typeof listSubagents;
  readPromptHistory: typeof readPromptHistory;
  readTaskOutput: typeof readTaskOutput;
}

export const CONVERSATION_ACTIONS = new Set([
  "live",
  "conversation",
  "entry",
  "outline",
  "subagents",
  "prompts",
  "background",
  "progress",
]);

// Transcripts hold secrets from tool output, so the browser keeps no copy on disk.
const NO_STORE = { "Cache-Control": "no-store" };
const STREAM_HEADERS = { "Content-Type": "text/event-stream", ...NO_STORE };

/**
 * Ends each live stream that ends on purpose. The browser then waits 2 s
 * before it connects again, so a page that waits for a transcript reads at
 * most every 2 s. That is less than the 3 s after which a page says that
 * its stream is down (src/page/stream.ts), so a new agent's page, such as
 * Clippy's box, does not say "reconnecting…" until its first prompt. A
 * stream starts with the short retry of every page stream (page-streams.ts),
 * so a page comes back right after a restart.
 */
const RETRY_LATER = "retry: 2000\n";

/**
 * The event ID that names no place: the reconnect gets a fresh page. An
 * empty ID would clear the browser's last event ID, and a reconnect would
 * then resume after the ID that the stream's address names (resumeAfter).
 */
const NO_ID = "-";

/** Per-store cache of closed runners' prompts, keyed by RunnerConversation.cacheKey. */
const promptCaches = new WeakMap<Store, Map<string, PastPrompt[]>>();

function promptCache(
  store: Store,
  targetId: string,
  runners: RunnerConversation[],
): Map<string, PastPrompt[]> {
  let cache = promptCaches.get(store);
  if (!cache) {
    cache = new Map();
    promptCaches.set(store, cache);
  }
  const active = new Set<string>();
  for (const r of runners) {
    if (r.cacheKey) active.add(r.cacheKey);
  }
  const prefix = `${targetId}\0`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix) && !active.has(key)) cache.delete(key);
  }
  return cache;
}

/** Open and closed pages read the agent's progress timeline (keyed by agent ID). */
export async function serveProgress(
  record: AgentView["record"],
  machine: MachineClient | undefined,
): Promise<Response> {
  if (!machine) return errorResponse(404, "no such machine");
  try {
    const history = await machine.run(["agent", "meta", "progress", record.id]);
    return Response.json(JSON.parse(history), { headers: NO_STORE });
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

const MAX_BACKFILL_PAGES = 10;

async function collectBackfillMessages(
  record: AgentView["record"],
  target: Target,
  reader: ConversationReader,
  signal: AbortSignal,
): Promise<BackfillMessage[]> {
  if (!record.conversation || !reader.readsTranscript(record)) return [];
  const pages: Entry[][] = [];
  let page = await reader.newestPage(record, target.ssh, signal);
  if (!page) return [];
  pages.push(page.entries);
  let before = page.before;
  for (let i = 1; i < MAX_BACKFILL_PAGES && before !== null; i++) {
    page = await reader.olderPage(record, target.ssh, before, signal);
    if (!page || page.entries.length === 0) break;
    pages.push(page.entries);
    before = page.before;
  }
  const allEntries = pages.reverse().flat();
  const rewound = rewindRanges(allEntries);
  const isRewound = (at: number) =>
    rewound.some((r) => at > r.after && at < r.at);
  const messages: BackfillMessage[] = [];
  for (const entry of allEntries) {
    if (entry.kind !== "prompt" && entry.kind !== "reply") continue;
    if (isRewound(entry.at)) continue;
    const text = entry.text.trim();
    if (!text) continue;
    const block = blockPart(entry);
    const at = entry.time ? Date.parse(entry.time) : Number.NaN;
    if (!block || !Number.isFinite(at)) continue;
    messages.push({
      block,
      at,
      role: entry.kind === "prompt" ? "user" : "assistant",
      text,
    });
  }
  return messages;
}

/** POST .../progress/backfill: extracts earlier historical milestones from transcript pages and persists them. */
export async function backfillProgress(
  req: Request,
  server: Server<undefined>,
  record: AgentView["record"],
  target: Target,
  machine: MachineClient | undefined,
  store: Store,
  reader: ConversationReader,
  extract: typeof extractProgressMilestones = extractProgressMilestones,
  usage?: SummaryUsage,
): Promise<Response> {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  if (!machine) return errorResponse(404, "no such machine");
  const model = summaryModel(store);
  if (!model) return errorResponse(409, SUMMARIES_OFF);
  server.timeout(req, 0);
  try {
    const existingRaw = await machine.run([
      "agent",
      "meta",
      "progress",
      record.id,
    ]);
    const existing = JSON.parse(existingRaw) as ProgressEntry[];
    const messages = await collectBackfillMessages(
      record,
      target,
      reader,
      req.signal,
    );
    if (messages.length === 0) {
      return Response.json(existing, { headers: NO_STORE });
    }
    const run = usage?.track(model, target.label, "agent", "manual") ?? model;
    const extracted = await extract(
      messages,
      existing.map((e) => e.text),
      run,
      req.signal,
    );
    const mergedRaw = await machine.run(
      ["agent", "meta", "backfill", record.id],
      JSON.stringify({ entries: extracted }),
    );
    return Response.json(JSON.parse(mergedRaw), { headers: NO_STORE });
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/** Handles one request for an action in CONVERSATION_ACTIONS. The caller has checked its Host header. */
export async function handleConversationRequest(
  req: Request,
  server: Server<undefined>,
  path: AgentPath,
  store: Store,
  targets: Target[],
  reader: ConversationReader,
  pages?: PageStreams,
  machines?: Map<string, MachineClient>,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const inspect =
    path.action === "live"
      ? new URL(req.url).searchParams.get("worker") === "1"
      : undefined;
  const found = findAgent(path, store, targets, inspect);
  if (!found && path.action === "live") {
    const target = findMachine(targets, path.machine);
    const status =
      target && store.state().targets.find((t) => t.id === target.id)?.status;
    // Before a machine's first snapshot, or while it is offline, a missing
    // agent may still be there. The browser tries again after RETRY.
    if (status && status !== "online") {
      return new Response(RETRY_LATER, { headers: STREAM_HEADERS });
    }
    // A sub-agent that the store hides, as a worker that an agent link
    // names, says so, as when it hides while its page is open.
    const hidden = !!target && store.hides(target.id, path.pane);
    const gone: LiveMessage = {
      type: "agent",
      agent: null,
      machine: target?.label ?? path.machine,
      workspace: null,
      name: null,
      labels: [],
      ...(hidden && { hidden }),
    };
    return new Response(RETRY_LATER + event(gone), {
      headers: STREAM_HEADERS,
    });
  }
  if (!found) return errorResponse(404, "no such agent");
  const { target, agent } = found;
  if (path.action === "progress")
    return serveProgress(agent.record, machines?.get(target.id));
  if (path.action === "live") {
    const machine = machines?.get(target.id) ?? null;
    return liveStream(
      req,
      server,
      store,
      target,
      agent,
      reader,
      machine,
      pages,
    );
  }
  if (path.action === "subagents") {
    try {
      const harness =
        agent.record.harness ?? agent.record.conversation?.agent ?? "";
      const { conversation } = agent.record;
      const foundSubagents =
        conversation && reader.readsTranscript(agent.record)
          ? await onMachine(
              target.ssh,
              "subagents",
              { conversation },
              () => reader.listSubagents(agent.record, null, req.signal),
              req.signal,
            )
          : [];
      const subagents = foundSubagents.map((s) =>
        fillSubagentWindow(s, harness, store),
      );
      const list: SubagentList = {
        machine: target.label,
        ...store.labels(target.id, agent.record),
        subagents,
      };
      return Response.json(list, { headers: NO_STORE });
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }
  if (path.action === "prompts") {
    // Without the agent's folder, the search lists all folders.
    const all = new URL(req.url).searchParams.has("all");
    const folder = all ? null : (agent.record.cwd ?? null);
    const runners = store.runnerAgents(target.id);
    const cache = promptCache(store, target.id, runners);
    try {
      let prompts: PastPrompt[];
      if (target.ssh === null) {
        prompts = await reader.readPromptHistory(
          folder,
          null,
          req.signal,
          runners,
          cache,
        );
      } else {
        const { cached, misses } = splitRunnerCache(runners, folder, cache);
        const answer = await askMachine<PromptHistoryAnswer>(
          target.ssh,
          "prompt-history",
          { folder, runners: misses },
          req.signal,
        );
        prompts = mergePromptHistory(folder, answer, cached, cache);
      }
      const history: PromptHistory = { folder, prompts };
      return Response.json(history, { headers: NO_STORE });
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }
  if (path.action === "background") {
    // Only a task that the agent's view lists: the client never names a file.
    const id = new URL(req.url).searchParams.get("id");
    const task = agent.tasks?.background.find((t) => t.id === id);
    if (!task) return errorResponse(404, "no such background task");
    try {
      const session = agent.record.conversation ?? undefined;
      const output = await onMachine(
        target.ssh,
        "task-output",
        { task: { id: task.id, output: task.output }, session },
        () => reader.readTaskOutput(task, null, req.signal, session),
        req.signal,
      );
      const answer: TaskOutput = { output };
      return Response.json(answer, { headers: NO_STORE });
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }
  return serveTranscript(req, path.action, agent.record, target.ssh, reader);
}

/**
 * GET subagents/<id>/conversation, subagents/<id>/entry, and
 * subagents/<id>/outline: the subagent's transcript, read as the agent's. A subagent's file that does not belong to
 * the agent counts as missing.
 */
export function handleSubagentRequest(
  req: Request,
  path: { machine: string; pane: string; id: string; action: string },
  store: Store,
  targets: Target[],
  reader: ConversationReader,
): Promise<Response> | Response {
  if (!["conversation", "entry", "outline"].includes(path.action)) {
    return errorResponse(404, "no such action");
  }
  if (req.method !== "GET") return errorResponse(405, "use GET");
  if (!SUBAGENT_ID.test(path.id)) {
    return errorResponse(
      400,
      "a subagent ID has only letters, digits, _, and -",
    );
  }
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const agent = { ...found.agent.record, subagent: path.id };
  return serveTranscript(req, path.action, agent, found.target.ssh, reader);
}

/**
 * GET conversation?before=<offset>, GET entry?at=<offset>, and GET outline
 * of an agent that the server lists or a closed one: the page of entries
 * that ends before the offset, or the newest page without `before`, or the
 * page of a span (&from, or after and until), the entries of one line in
 * full, and the conversation's prompts. `action` is "conversation",
 * "entry", or "outline".
 */
export async function serveTranscript(
  req: Request,
  action: string,
  agent: Agent,
  ssh: Ssh,
  reader: ConversationReader,
): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const badOffset = (name: string) =>
    errorResponse(400, `${name} must be a byte offset: a whole number`);
  try {
    if (action === "outline") {
      const outline = await reader.readOutline(agent, ssh, req.signal);
      if (!outline) return errorResponse(404, "no transcript");
      return Response.json(outline, { headers: NO_STORE });
    }
    if (action === "conversation") {
      /** The offset of the parameter, undefined without it, or null when it is no offset. */
      const offset = (name: string) =>
        params.has(name) ? byteOffset(params.get(name)) : undefined;
      const before = offset("before");
      const from = offset("from");
      const after = offset("after");
      const until = offset("until");
      for (const [name, value] of Object.entries({
        before,
        from,
        after,
        until,
      }))
        if (value === null) return badOffset(name);
      const span: Span | null =
        after !== undefined && after !== null
          ? { after, until: until ?? null }
          : before !== undefined && before !== null && from != null
            ? { before, from }
            : null;
      const page = span
        ? await reader.spanPage(agent, ssh, span, req.signal)
        : before === undefined || before === null
          ? await reader.newestPage(agent, ssh, req.signal)
          : await reader.olderPage(agent, ssh, before, req.signal);
      if (!page) return errorResponse(404, "no transcript");
      const older = span
        ? { ...pageAnswer(page), end: page.end }
        : pageAnswer(page);
      return Response.json(older, { headers: NO_STORE });
    }
    const at = byteOffset(params.get("at"));
    if (at === null) return badOffset("at");
    // A Codex prompt loads with the line before it, which holds its images.
    const previous = params.has("previous")
      ? byteOffset(params.get("previous"))
      : undefined;
    if (previous === null) return badOffset("previous");
    const entries = await reader.lineEntries(
      agent,
      ssh,
      at,
      req.signal,
      previous,
    );
    if (!entries) return errorResponse(404, "no transcript or no such line");
    const line: LineEntries = { entries };
    return Response.json(line, { headers: NO_STORE });
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/**
 * GET live: see LiveMessage. The stream reads the agent's current session.
 * When the session changes, it stops following, sends the new session's
 * newest page, and follows that. A reconnect whose Last-Event-ID names the
 * current session follows on from there without a page.
 *
 * The SSE ID is "<session> <end> <check>" (or "<session> <end>" before a check
 * is known, or on an older client), with the session URI-encoded so that it
 * holds no space or line break. Without a session or without a page, the ID
 * is NO_ID: the server cannot tell that a reconnect still reads the same
 * file, so the reconnect gets a fresh page. A page that opens a new stream,
 * as after a proxy's 502 (src/page/stream.ts), names its last event ID in
 * the address, since it cannot send the header.
 *
 * While the agent's harness runs a turn, the stream also follows the reply
 * that it writes, through the runner's stream, and passes each part on.
 *
 * The stream ends when a read fails, when following ends, and when an agent
 * whose transcript the dashboard reads has no file yet: Claude, for one,
 * writes it only at the first prompt. The browser then connects again after
 * RETRY_LATER, and the server reads again. Before the end, the stream sends
 * the error, or it sets the event ID to NO_ID when the cursor can never work
 * again, as after the file was replaced, so that the reconnect gets a fresh
 * page.
 */
function liveStream(
  req: Request,
  server: Server<undefined>,
  store: Store,
  target: Target,
  first: AgentView,
  reader: ConversationReader,
  machine: MachineClient | null,
  pages: PageStreams | undefined,
): Response {
  // An agent can stay quiet for hours, so the connection must not time out while idle.
  server.timeout(req, 0);
  const encoder = new TextEncoder();
  const pane = first.record.id;
  let close = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let agent = first;
      let session = sessionOf(first);
      let place = transcriptPlace(first);
      let labels = store.labels(target.id, first.record);
      let agentLabels = store.agentLabels(target.id, first);
      // Ends what reading the current session started: the page read and the follower.
      let reading: AbortController | undefined;
      let cursor = resumeOffset(resumeAfter(req), session);

      const write = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close(); // the client went away
        }
      };
      const send = (message: LiveMessage, id?: string) =>
        write(event(message, id));
      /**
       * Moves the page's cursor without a message: a named event, so that
       * src/page/stream.ts keeps the ID for a new stream after a proxy's 502
       * too, which only the browser's own reconnect would know of an ID-only
       * block. An older page ignores the event.
       */
      const moveCursor = (id: string) =>
        write(`event: cursor\nid: ${id}\ndata:\n\n`);

      /** Null when the agent is gone: the message keeps the last labels. */
      const sendAgent = (view: AgentView | null, hidden = false) => {
        if (view) {
          labels = store.labels(target.id, view.record);
          agentLabels = store.agentLabels(target.id, view);
        }
        send({
          type: "agent",
          agent: view,
          machine: target.label,
          ...labels,
          labels: agentLabels,
          ...(hidden && { hidden }),
        });
      };

      /** The runner's stream of the reply, while a turn runs. */
      let replies: { stop(): void } | null = null;
      const followReply = (view: AgentView) => {
        const turn = view.record.runner.activity === "working";
        if (turn && !replies && machine) {
          replies = machine.stream(pane, (reply) =>
            send({ type: "reply", reply }),
          );
        } else if (!turn && replies) {
          replies.stop();
          replies = null;
        }
      };

      /** Sends the current session's newest page, unless `from` resumes it, and follows on. */
      const read = async (
        from: ResumeCursor | null,
        chain?: readonly string[],
      ) => {
        reading?.abort();
        const current = new AbortController();
        reading = current;
        const record = agent.record;
        const name = session;
        try {
          if (from === null) {
            const page = await reader.newestPage(
              record,
              target.ssh,
              current.signal,
            );
            if (current.signal.aborted) return;
            // The file may come later: until then the conversation is
            // empty, and a reconnect reads again.
            const later = !page && reader.readsTranscript(record);
            send(
              {
                type: "page",
                session: name,
                page: page
                  ? pageAnswer(page)
                  : later
                    ? { entries: [], before: null }
                    : null,
              },
              page ? eventId(name, page.end) : NO_ID,
            );
            if (!page) {
              if (later) end();
              return;
            }
            from = { offset: page.end };
            cursor = from;
            chain = page.chain;
          }
          const onEntries = (entries: Entry[], end: number, check?: string) => {
            if (current.signal.aborted) return;
            cursor = { offset: end, check };
            const id = eventId(name, end, check);
            if (entries.length === 0) {
              // Even a cursor right after a page carries its check.
              if (id !== NO_ID) moveCursor(id);
              return;
            }
            send({ type: "entries", entries }, id);
          };
          const follower = reader.follow(
            record,
            target.ssh,
            from.offset,
            onEntries,
            chain,
            from.check,
          );
          // A shared follower can call onEntries before it returns.
          if (current.signal.aborted) {
            follower.stop();
            return;
          }
          current.signal.addEventListener("abort", () => follower.stop());
          follower.ended.then(({ reason, fresh, restart, chain }) => {
            if (current.signal.aborted) return;
            if (restart) {
              void read(fresh ? null : cursor, chain);
              return;
            }
            // After other ends, such as SSH dropped, the browser resumes
            // with its Last-Event-ID.
            if (fresh) moveCursor(NO_ID);
            else send({ type: "error", error: reason });
            end();
          });
        } catch (err) {
          if (current.signal.aborted) return;
          send({ type: "error", error: errorMessage(err) });
          end();
        }
      };

      // lessismore: a renamed workspace shows after the agent's next change.
      // Revisit when the page must show workspace renames at once.
      const updateAgent = (updated: AgentView) => {
        agent = updated;
        sendAgent(updated);
        followReply(updated);
        if (transcriptPlace(updated) !== place) {
          session = sessionOf(updated);
          place = transcriptPlace(updated);
          cursor = null;
          void read(null);
        }
      };
      const inspect =
        first.record.runner.parent &&
        new URL(req.url).searchParams.get("worker") === "1";
      const stopInspect = inspect
        ? store.listenWorker(target.id, pane, () => {
            if (!store.hides(target.id, pane) && store.record(target.id, pane))
              return;
            const worker = store.worker(target.id, pane);
            if (!worker) {
              sendAgent(null);
              close();
            } else if (!Bun.deepEquals(agent, worker)) updateAgent(worker);
          })
        : undefined;
      const unlisten = store.listen((change) => {
        // The workspace's labels changed, so the agent's did.
        if (change.type === "target" && change.target.id === target.id) {
          const now = store.agentLabels(target.id, agent);
          if (!Bun.deepEquals(now, agentLabels)) sendAgent(agent);
          return;
        }
        if (change.type !== "agents" || change.target !== target.id) return;
        if (change.remove.includes(pane)) {
          if (inspect && store.hides(target.id, pane)) return;
          sendAgent(null, store.hides(target.id, pane));
          close();
          return;
        }
        const updated = change.upsert.find((a) => a.record.id === pane);
        if (updated) updateAgent(updated);
      });

      // The stream names the frame's code, but lists no page: only the
      // frame's own stream does (src/page/frame.ts). The frame's hash
      // matches, so a conversation in the frame does not reload.
      // lessismore: tabs that ran live's code at phase 1's apply. Revisit
      // when phase 2 applies. Their conversation pages heard of new code
      // only on this stream.
      if (pages) pages.writeCode(write, () => !closed);
      else write(RETRY);
      close = () => {
        if (closed) return;
        closed = true;
        unlisten();
        stopInspect?.();
        reading?.abort();
        replies?.stop();
        try {
          controller.close();
        } catch {
          // The client cancelled the stream already.
        }
      };

      /** Ends the stream on purpose: the browser connects again after RETRY_LATER. */
      const end = () => {
        write(`${RETRY_LATER}\n`);
        close();
      };

      sendAgent(agent);
      followReply(agent);
      void read(cursor);
    },
    cancel() {
      close();
    },
  });
  // A client that leaves and server.stop(true) also abort the request.
  req.signal.addEventListener("abort", () => close());
  return new Response(body, { headers: STREAM_HEADERS });
}

/** What the page gets of a page that the reader read. */
function pageAnswer({ entries, before, stints }: Page): OlderPage {
  return { entries, before, ...(stints && { stints }) };
}

/** One SSE event. An ID of undefined leaves the browser's last event ID as it is. */
function event(message: LiveMessage, id?: string): string {
  const idLine = id === undefined ? "" : `id: ${id}\n`;
  return `${idLine}data: ${JSON.stringify(message)}\n\n`;
}

function sessionOf(agent: AgentView): string | null {
  return agent.record.conversation?.value ?? null;
}

/**
 * What finds the agent's transcript: its whole session, with the harness and
 * the config folder. A runner's agent that continues a conversation names
 * the folder of its profile only once its harness runs, under the same ID.
 */
function transcriptPlace(agent: AgentView): string {
  return JSON.stringify(agent.record.conversation ?? null);
}

/** A parsed SSE resume cursor: byte offset plus optional 16-hex digest check. */
type ResumeCursor = { offset: number; check?: string };

const CURSOR_CHECK = /^[0-9a-f]{16}$/;

/** The SSE ID after the entries that end at byte `end`, with `check` when known. See liveStream. */
function eventId(session: string | null, end: number, check?: string): string {
  if (session === null) return NO_ID;
  const base = `${encodeURIComponent(session)} ${end}`;
  return check === undefined ? base : `${base} ${check}`;
}

/**
 * The last event ID of a reconnect: the browser's header, or else the one
 * that the address names, from a page that opened a new stream.
 */
function resumeAfter(req: Request): string | null {
  return (
    req.headers.get("last-event-id") ??
    new URL(req.url).searchParams.get("last-event-id")
  );
}

/**
 * The byte offset and optional cursor check in a Last-Event-ID that names
 * `session`, or null. Accepts both the old two-part ID (`<session> <end>`)
 * and the three-part ID (`<session> <end> <check>`).
 */
function resumeOffset(
  lastId: string | null,
  session: string | null,
): ResumeCursor | null {
  if (lastId === null || session === null) return null;
  const prefix = `${encodeURIComponent(session)} `;
  if (!lastId.startsWith(prefix)) return null;
  const parts = lastId.slice(prefix.length).split(" ");
  if (parts.length !== 1 && parts.length !== 2) return null;
  const offset = byteOffset(parts[0] ?? null);
  if (offset === null) return null;
  if (parts.length === 1) return { offset };
  const check = parts[1] ?? "";
  return CURSOR_CHECK.test(check) ? { offset, check } : null;
}

/** A byte offset from the client: digits only, and a safe integer. Else null. */
function byteOffset(text: string | null): number | null {
  if (text === null || !/^\d+$/.test(text)) return null;
  const offset = Number(text);
  return Number.isSafeInteger(offset) ? offset : null;
}

/**
 * Fills in a subagent's context window from the store's learned model windows
 * when the transcript did not name one (as in Antigravity), or refines Claude's
 * 1M default when a record named another window for that model.
 */
function fillSubagentWindow(
  subagent: Subagent,
  harness: string,
  store: Store,
): Subagent {
  const { context, model } = subagent;
  if (!harness || !context || !model?.model) return subagent;
  if (context.window !== null && harness !== "claude") return subagent;
  const id = model.effort ? `${model.model}-${model.effort}` : model.model;
  const known = store.modelWindow(harness, { id, model: model.model });
  if (known === null || known === context.window) return subagent;
  return { ...subagent, context: { ...context, window: known } };
}
