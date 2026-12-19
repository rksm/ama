// The record: the file agent.json in an agent's folder, which holds all that
// the machine knows about the agent. Only the agent's runner writes it, so it
// needs no lock. Readers of another version may read it: they ignore the
// fields that they do not know, and report a record that they cannot use.
// BRIEF.org, "The record", is the spec.
//
// This file imports types only, and the marker's ID pattern, so that the
// runner holds no Herdr client code.

import { open, readdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { SandboxSettings, Settings } from "@anthropic-ai/claude-agent-sdk";
import { MARKER_ID, type MergeSource } from "../conversation/marker.ts";
import type { PendingQuestion } from "../conversation/question.ts";
import type { Stint as ReaderStint } from "../conversation/read.ts";
import type { McpIssue } from "../shared/mcp.ts";
import type { KeepWarm } from "../view/keep-warm.ts";
import { isLabels, isStoredLine, type StoredLine } from "../view/meta.ts";
import {
  type AgentPolicy,
  isPolicy,
  isPolicyState,
  type PolicyState,
} from "../view/policy.ts";
import type { Wait } from "../view/waits.ts";
import type { HarnessRequest } from "./adapter.ts";
import type { HolderInfo } from "./holder.ts";

/** The version of the record's format and of the runner's requests. */
export const PROTO = 1;

export interface AgentRecord {
  proto: number;
  /** Grows with every write. */
  rev: number;
  id: string;
  session: string;
  harness: Harness;
  profile: Profile;
  /** The folder that the agent works in. */
  cwd: string;
  name: string;
  workspace: WorkspaceRef;
  /** The ID of the agent that started this one, or null. */
  parent: string | null;
  createdAt: number;
  model: string | null;
  effort: string | null;
  fast?: boolean;
  /** Null for Pi, which has no permission modes. */
  permissionMode: string | null;
  /** Null until the harness names it. */
  conversation: Conversation | null;
  activity: Activity;
  /** The pending requests, oldest first. */
  requests: AgentRequest[];
  /** How many turns ended. */
  turns: number;
  /** Up to which turn somebody saw the agent's turns. */
  readTurns: number;
  /**
   * Grows with each start and end of a turn and each change of the
   * requests. A close counts once when it cuts a turn or drops requests, and
   * so does the resume of a runner that died in a turn or with requests. A
   * close of an idle agent, a resume after it, and a reload count nothing.
   */
  seq: number;
  /**
   * The prompts that wait for the turn's end, oldest first. A prompt enters
   * the queue before the harness gets it, and leaves it once the harness took
   * it, so a runner that dies in between loses no prompt.
   */
  queue: QueuedPrompt[];
  /**
   * The requests of the last ten minutes that changed something, with their
   * answers, so that a repeat gets the first answer, also from a new runner.
   */
  handled: HandledRequest[];
  context: { tokens: number; window: number } | null;
  /**
   * The auto-compact window that ama set for a Codex or Pi agent, in tokens
   * (BRIEF.org, "The compact window"), which its adapter applies at each
   * start. Absent or null for the harness's own window. A Claude agent's
   * context names its window itself, and Claude takes no window at its start.
   */
  compactWindow?: number | null;
  /**
   * The agent's last model call, for the prompt cache's state (BRIEF.org,
   * "The record"). A branch starts with its parent's last call, when the
   * fork kept all of the parent's turns. Absent before the first call, after
   * a harness switch or /clear, and in a record of an older runner.
   */
  cache?: CacheCall;
  /**
   * Prompt cache keep-warm schedule (BRIEF.org, "Keep cache warm"): while set,
   * the runner refreshes the idle agent's cache until it covers the deadline.
   * Absent when off and in older records.
   */
  keepWarm?: KeepWarm;
  /**
   * The session's accumulated cost in dollars and cumulative tokens, as Pi's
   * `get_session_stats` reports it while cost > 0. Absent for other harnesses,
   * while zero, and in records of older runners.
   */
  cost?: {
    usd: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
  };
  /** What Robert should know, such as a request that the runner declined. */
  notes: { at: number; text: string }[];
  /** The newest runner. Stays after it ends; null before the first one. */
  run: RunnerInfo | null;
  /**
   * Why the agent needs a Restart to take the code that its logic runs, or
   * null. Absent in a record of a runner from before the holder, which
   * needs one too (restartReason).
   */
  needsRestart?: string | null;
  /**
   * The descriptions of what the harness runs in the background, whose end
   * starts a turn of its own, such as Claude's background shells and
   * subagents. So an idle agent with tasks here is not done, and `ama agent
   * wait` waits for them too. Only Claude reports them. Absent in a record
   * of an older runner.
   */
  background?: string[];
  /**
   * The harness's MCP servers that need a sign-in or that failed, as the
   * harness last said. Absent when none does, for a harness that cannot
   * say, and in a record of an older runner.
   */
  mcpIssues?: McpIssue[];
  /**
   * Where the agent's conversation left another agent's, for a branch: an
   * agent that a fork started (BRIEF.org, "Branches"). Absent for any other
   * agent, and in a record of an older runner.
   */
  branch?: BranchLink;
  /**
   * The routine and the run of an agent that a routine's tick started
   * (ROUTINES.org, "A run"). Absent for any other agent, and in a record of
   * an older runner.
   */
  routine?: RoutineLink;
  /**
   * The newest merge from each source that went into the agent's
   * conversation, for the overview's marks (BRIEF.org, "On the overview").
   * Absent before the first merge, and in a record of an older runner.
   */
  merges?: MergeNote[];
  /**
   * The walls and limits of a routine's run, which the Claude adapter sets at
   * each start of the harness. Absent for any other agent.
   */
  guard?: Guard;
  /**
   * Inter-agent communication and wait policy (BRIEF.org, "Communication policies").
   * Absent when unrestricted and in older records.
   */
  policy?: AgentPolicy;
  /**
   * Persisted cooldown timestamps and live-update notice flag for `policy`.
   * Absent before any restricted send or live policy update, and in older records.
   */
  policyState?: PolicyState;
  /**
   * The agent's waits (src/runner/waits.ts), oldest first, which the watch,
   * `ama agent list`, and `ama agent closed` add from the session's folder
   * of waits. The runner never writes them into the record. Absent without
   * a wait, and from an older ama.
   */
  waits?: Wait[];
  /** Null while the agent is open. */
  closed: Closed | null;
}

/**
 * What a routine's run gets on Claude Code at each start (ROUTINES.org, "The
 * sandbox" and "A run"). With `sandbox`, the run reads no settings file and
 * no MCP server, so that neither its folder nor its profile's config folder
 * can add a hook, an MCP server, or a rule.
 */
export interface Guard {
  /** The Agent SDK's `sandbox` option, or null outside the sandbox. */
  sandbox: SandboxSettings | null;
  /** Claude Code's settings in the flag layer, such as its rules, or null. */
  settings: Settings | null;
  /** The Agent SDK's limits of a query (F5), or null for none. */
  maxTurns: number | null;
  maxBudgetUsd: number | null;
}

/** A model call, as the record keeps the last one. */
export interface CacheCall {
  /** When the call came, in ms. */
  at: number;
  /** The tokens that it sent: fresh input + cache read + cache write. */
  prompt: number;
  /** The tokens that it read from the cache. */
  read: number;
  /** How long the cache lives, in seconds, or null when unknown. */
  life: number | null;
  /** True when `life` is an empirical model estimate rather than reported by the provider. */
  estimated?: boolean;
}

/** A merge that went into an agent's conversation. */
export interface MergeNote {
  /** The ID of the agent whose turns the merge brought, on this machine. */
  source: string;
  /** The source's name then. */
  name: string;
  at: number;
  /** How many turns the source had ended then, or null when its record was gone. */
  turns: number | null;
}

/** A run's link to its routine: the routine's name and the run's number. */
export interface RoutineLink {
  name: string;
  run: number;
}

/**
 * A branch's link to its parent. The fork's copy names no block in the
 * parent's offsets, since each harness writes its copy in a form of its
 * own: the branch shares the parent's first `turns` turns, as long as
 * their prompts read the same in both conversations (src/conversation/
 * turns.ts).
 */
export interface BranchLink {
  /** The ID of the agent whose conversation the fork copied, on this machine. */
  parent: string;
  /** How many of the parent's turns the fork kept: the branch point is after the parent's turn of this number, counted from 1. */
  turns: number;
  /**
   * Whether a prompt to the branch carried the marker of its start
   * (marker.ts). Absent in a record from before the marker, whose branch
   * gets none.
   */
  told?: boolean;
}

export const HARNESSES = [
  "claude",
  "codex",
  "pi",
  "antigravity",
  "fake",
] as const;
export type Harness = (typeof HARNESSES)[number];

const ACTIVITIES = ["starting", "working", "idle", "closed"] as const;
export type Activity = (typeof ACTIVITIES)[number];

/** A setup of a harness under a name. */
export interface Profile {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The agent's workspace, as it was when the runner last wrote. */
export interface WorkspaceRef {
  id: string;
  name: string;
  folder: string;
}

/** A file workspaces/<id>.json of the session. */
export interface Workspace extends WorkspaceRef {
  /** The place in the order. A move picks a number between the neighbors'. */
  order: number;
  /** Hand-set labels on this workspace, inherited by its agents. */
  labels?: string[];
  /** Latest AI summary line for this workspace. */
  line?: StoredLine;
}

/** The harness's conversation: the harness's own ID of it, or the path of its file. */
export interface ConversationRef {
  source: string;
  agent: string;
  kind: "id" | "path";
  value: string;
}

/**
 * The harness's conversation, in the shape that the transcript readers
 * take as it is, with the harness's config folder,
 * in which they look for the transcript.
 */
export interface Conversation extends ConversationRef {
  configDir: string;
  /**
   * A Claude or Antigravity rewind that no turn followed yet: the prompt that
   * it went back to before, and the transcript's size then. Neither writes
   * anything to the transcript until the next turn, so the record keeps it
   * while no prompt or reply follows that size, and the page folds from that
   * prompt on.
   */
  rewind?: { prompt: string; bytes: number };
  /** After a harness switch: see the readers' ConversationRef. */
  marker?: string;
  earlier?: Stint[];
}

/** An earlier stint, whose conversation has the record's fields. */
export interface Stint extends ReaderStint {
  conversation: ConversationRef & { configDir: string };
}

/** A conversation's chain: its marker and its earlier stints. */
export type Chain = Pick<Conversation, "marker" | "earlier">;

/** The chain of a conversation, without the fields that it lacks. */
export function chainOf(conversation: Chain | null | undefined): Chain {
  const { marker, earlier } = conversation ?? {};
  return { ...(marker && { marker }), ...(earlier && { earlier }) };
}

/**
 * A request's question, which the page's form shows. Antigravity asks only
 * through its runner, and the fake harness of the tests asks too, so its
 * agent can be either besides the harnesses whose transcripts ask.
 */
export type RequestQuestion = Omit<PendingQuestion, "agent"> & {
  agent: PendingQuestion["agent"] | "antigravity" | "fake";
};

const REQUEST_KINDS = ["choice", "permission", "plan", "form"] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

/** A request of the harness, under the ID that the answer names. */
export type AgentRequest = HarnessRequest & { id: string };

/**
 * A runner's request as the view hands it to the page's form: its question
 * under the request's ID as the call ID, since the answer names that ID,
 * with the request's kind and the time it ends.
 */
export type RequestView = RequestQuestion &
  Pick<AgentRequest, "kind" | "endsAt">;

export interface QueuedPrompt {
  /** The ID of the prompt request. */
  id: string;
  text: string;
  /** The absolute paths of the images' files. */
  images: string[];
  /**
   * The prompt was queued before this runner started. The runner never sends
   * it, and the page offers it for the prompt box.
   */
  held: boolean;
  /**
   * The agent that sent the prompt with `ama agent prompt`, its machine's
   * host name when it sent from another machine, and when the prompt came.
   * The harness gets the prompt under a line that names them (queue.ts). A
   * prompt from the page or from Robert's shell has none.
   */
  from?: { agent: string; machine?: string; at: number };
  /**
   * A merge of turns as history that waits for the turn's end, ahead of the
   * prompts (BRIEF.org, "Merges"). Its text says what it brings. A new
   * runner drops it.
   */
  merge?: QueuedMerge;
}

/** A merge of turns as history in the queue: what the runner reads of its source when it runs. */
export interface QueuedMerge {
  id: string;
  source: MergeSource & { conversation: Conversation };
  /** Where the merge starts in the source's page transcript, at least. */
  from: number;
  /** With the tool calls and their results. */
  calls: boolean;
}

export interface HandledRequest {
  id: string;
  /** When the request was made, by its maker's clock. */
  at: number;
  /** What the runner answered, so that a repeat gets the same answer. */
  answer: unknown;
}

/** The newest logic of the runner, and its holder. */
export interface RunnerInfo {
  pid: number;
  version: string;
  startedAt: number;
  /** The machine's boot ID, so that a reader can tell a reboot. */
  bootId: string;
  /** Absent for a runner from before the holder. */
  holder?: HolderInfo;
}

/**
 * Why an open agent needs a Restart to take a code change, or null. A
 * runner from before the holder can take none.
 */
export function restartReason(
  record: Pick<AgentRecord, "closed" | "run" | "needsRestart">,
): string | null {
  if (record.closed || !record.run) return null;
  if (!record.run.holder) {
    return "its runner has no holder, so no code change reaches it";
  }
  return record.needsRestart ?? null;
}

const CLOSED_BY = [
  "request",
  "exit",
  "error",
  "signal",
  "shutdown",
  "import",
] as const;

export interface Closed {
  at: number;
  by: (typeof CLOSED_BY)[number];
  reason: string;
  /** Whether a turn ran when the harness ended. */
  turn: boolean;
  /**
   * The tool call that ran then, or null, also when the turn waited on
   * Robert. Only the record can name it: Claude's transcript can miss it,
   * and Codex's page does not show it (BRIEF.org, "A harness that dies in a turn").
   */
  call: ToolCall | null;
}

/** A tool call of the harness, from the adapter's events. */
export interface ToolCall {
  tool: string;
  /** A short title, such as the command that runs. */
  title: string;
  /** The harness's own ID of the call. */
  harnessId: string;
}

export const RECORD = "agent.json";

/**
 * Writes the record into the agent's folder with the next rev, so that a
 * reader never sees half a record. The runner runs one write at a time.
 */
export async function writeRecord(
  dir: string,
  record: AgentRecord,
): Promise<void> {
  record.rev += 1;
  await writeWhole(join(dir, RECORD), record);
}

/**
 * The record without the values of the profile's environment, which can hold
 * a key, for everything that leaves the machine or lands in a transcript.
 * The names stay, so a reader sees which variables the profile sets.
 */
export function shareable(record: AgentRecord): AgentRecord {
  const env = Object.fromEntries(
    Object.keys(record.profile.env).map((key) => [key, ""]),
  );
  return { ...record, profile: { ...record.profile, env } };
}

/** Writes a session's workspace file, in the same way as a record. */
export async function writeWorkspace(
  dir: string,
  workspace: Workspace,
): Promise<void> {
  await writeWhole(join(dir, `${workspace.id}.json`), workspace);
}

/** The session's workspaces, in no order. A file that cannot be read is left out. */
export async function readWorkspaces(dir: string): Promise<Workspace[]> {
  const workspaces: Workspace[] = [];
  for (const name of await readdir(dir).catch(() => [])) {
    if (!name.endsWith(".json")) continue;
    const data = await readFile(join(dir, name), "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (isWorkspace(data)) workspaces.push(data);
  }
  return workspaces;
}

/**
 * Writes data as JSON. A reader never sees half a file: the data goes to a
 * temporary file, onto the disk, and then replaces the file. Each write has
 * a temporary file of its own, since a workspace file has several writers.
 */
export async function writeWhole(file: string, data: unknown): Promise<void> {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  const handle = await open(temporary, "w");
  try {
    await handle.writeFile(JSON.stringify(data, null, 1));
    // On disk before the rename, so that a power loss cannot keep the rename
    // and lose the data.
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
}

/**
 * Reads the record in the agent's folder. Returns null when the folder has
 * none yet, which means that the agent is still starting. Throws, with the
 * reason, for a record that it cannot use. Fields that it does not know stay
 * in the object, unread.
 */
export async function readRecord(dir: string): Promise<AgentRecord | null> {
  const file = join(dir, RECORD);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return null;
    throw err;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is no JSON: ${err}`);
  }
  if (!isObject(data)) throw new Error(`${file} holds no object`);
  const bad = Object.entries(CHECKS)
    .filter(([field, valid]) => !valid(data[field]))
    .map(([field]) => field);
  if (bad.length > 0) {
    throw new Error(`${file} has bad fields: ${bad.join(", ")}`);
  }
  return data as unknown as AgentRecord;
}

type Check = (v: unknown) => boolean;

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isText: Check = (v) => typeof v === "string";
const isCount: Check = (v) => Number.isInteger(v) && (v as number) >= 0;
// A time in ms since the epoch.
const isTime: Check = (v) => Number.isInteger(v);
const isFlag: Check = (v) => typeof v === "boolean";
const isNumber: Check = (v) => typeof v === "number" && Number.isFinite(v);
const orNull =
  (check: Check): Check =>
  (v) =>
    v === null || check(v);
const isList =
  (check: Check): Check =>
  (v) =>
    Array.isArray(v) && v.every(check);
export const isTextList = isList(isText) as (v: unknown) => v is string[];
const isOneOf =
  (values: readonly string[]): Check =>
  (v) =>
    values.includes(v as string);
const hasFields =
  (checks: Record<string, Check>): Check =>
  (v) =>
    isObject(v) && Object.entries(checks).every(([k, check]) => check(v[k]));

const CONVERSATION_FIELDS = {
  source: isText,
  agent: isText,
  kind: isOneOf(["id", "path"]),
  value: isText,
  configDir: isText,
};
const isAbsent: Check = (v) => v === undefined;
const isMarker: Check = (v) => typeof v === "string" && MARKER_ID.test(v);
// A stint's conversation has no chain of its own.
const isStint = (v: unknown) =>
  hasStintFields(v) && (v as Stint).start <= (v as Stint).end;
const hasStintFields = hasFields({
  conversation: hasFields({
    ...CONVERSATION_FIELDS,
    marker: isAbsent,
    earlier: isAbsent,
  }),
  marker: orNull(isMarker),
  start: isCount,
  end: isCount,
  profile: isText,
  model: orNull(isText),
  switchedAt: isTime,
});
const isRewind = hasFields({ prompt: isText, bytes: isCount });
// marker, earlier, and rewind are added fields: a plain conversation has none.
export const isConversation: (v: unknown) => v is Conversation = hasFields({
  ...CONVERSATION_FIELDS,
  rewind: (v) => isAbsent(v) || isRewind(v),
  marker: (v) => isAbsent(v) || isMarker(v),
  earlier: (v) => isAbsent(v) || isList(isStint)(v),
}) as (v: unknown) => v is Conversation;

/** A merge's source as a request and the queue name it. */
export const isMergeSource = hasFields({
  agent: isText,
  name: isText,
  harness: isText,
  model: orNull(isText),
  conversation: isConversation,
}) as (v: unknown) => v is QueuedMerge["source"];

const isQueuedMerge = hasFields({
  id: isText,
  source: isMergeSource,
  from: isCount,
  calls: isFlag,
});

export const isProfile = hasFields({
  name: isText,
  command: isText,
  args: isTextList,
  env: (v) => isObject(v) && Object.values(v).every(isText),
}) as (v: unknown) => v is Profile;

export const isWorkspaceRef = hasFields({
  id: isText,
  name: isText,
  folder: isText,
}) as (v: unknown) => v is WorkspaceRef;

export const isBranchLink = hasFields({
  parent: isText,
  turns: isCount,
  told: (v) => v === undefined || typeof v === "boolean",
}) as (v: unknown) => v is BranchLink;

// The settings inside are Claude Code's, which Claude Code checks itself.
export const isGuard = hasFields({
  sandbox: orNull(isObject),
  settings: orNull(isObject),
  maxTurns: orNull(isCount),
  maxBudgetUsd: orNull((v) => isNumber(v) && (v as number) > 0),
}) as (v: unknown) => v is Guard;

const isWorkspace = (v: unknown): v is Workspace =>
  isWorkspaceRef(v) &&
  isNumber((v as Workspace).order) &&
  ((v as Workspace).labels === undefined ||
    isLabels((v as Workspace).labels)) &&
  ((v as Workspace).line === undefined || isStoredLine((v as Workspace).line));

// One check per field, so that a new field cannot go without one.
const CHECKS: Record<keyof AgentRecord, Check> = {
  proto: isCount,
  rev: isCount,
  id: isText,
  session: isText,
  harness: isOneOf(HARNESSES),
  profile: isProfile,
  cwd: isText,
  name: isText,
  workspace: isWorkspaceRef,
  parent: orNull(isText),
  createdAt: isTime,
  model: orNull(isText),
  effort: orNull(isText),
  fast: (v) => v === undefined || typeof v === "boolean",
  permissionMode: orNull(isText),
  conversation: orNull(isConversation),
  activity: isOneOf(ACTIVITIES),
  requests: isList(
    hasFields({
      id: isText,
      kind: isOneOf(REQUEST_KINDS),
      harnessId: isText,
      // The runner made the question from the harness's request, so only
      // its outline needs a check.
      question: hasFields({ questions: isList(isObject) }),
      endsAt: orNull(isTime),
    }),
  ),
  turns: isCount,
  readTurns: isCount,
  seq: isCount,
  queue: isList(
    hasFields({
      id: isText,
      text: isText,
      images: isTextList,
      held: isFlag,
      merge: (v) => isAbsent(v) || isQueuedMerge(v),
    }),
  ),
  handled: isList(hasFields({ id: isText, at: isTime })),
  context: orNull(hasFields({ tokens: isNumber, window: isNumber })),
  compactWindow: (v) => isAbsent(v) || v === null || isCount(v),
  cache: (v) =>
    isAbsent(v) ||
    hasFields({
      at: isTime,
      prompt: isCount,
      read: isCount,
      life: orNull(isCount),
      estimated: (v) => isAbsent(v) || isFlag(v),
    })(v),
  keepWarm: (v) =>
    isAbsent(v) ||
    hasFields({
      until: isTime,
      pings: isCount,
      lastAt: (v) => isAbsent(v) || isTime(v),
    })(v),
  cost: (v) =>
    isAbsent(v) ||
    hasFields({
      usd: (n) => isNumber(n) && (n as number) >= 0,
      input: isCount,
      cacheRead: isCount,
      cacheWrite: isCount,
      output: isCount,
    })(v),
  notes: isList(hasFields({ at: isTime, text: isText })),
  run: orNull(
    hasFields({
      pid: isCount,
      version: isText,
      startedAt: isTime,
      bootId: isText,
    }),
  ),
  // An added field: a record of an older runner has none.
  needsRestart: (v) => v === undefined || v === null || isText(v),
  background: (v) => v === undefined || isTextList(v),
  mcpIssues: (v) =>
    v === undefined ||
    isList(
      hasFields({
        name: isText,
        status: isOneOf(["needs-auth", "failed"]),
        error: (e) => e === undefined || isText(e),
      }),
    )(v),
  branch: (v) => v === undefined || isBranchLink(v),
  routine: (v) =>
    v === undefined || hasFields({ name: isText, run: isCount })(v),
  merges: (v) =>
    v === undefined ||
    isList(
      hasFields({
        source: isText,
        name: isText,
        at: isTime,
        turns: orNull(isCount),
      }),
    )(v),
  guard: (v) => v === undefined || isGuard(v),
  policy: (v) => v === undefined || isPolicy(v),
  policyState: (v) => v === undefined || isPolicyState(v),
  // The watch adds them; a record's file holds none.
  waits: (v) => isAbsent(v) || isList(isObject)(v),
  closed: orNull(
    hasFields({
      at: isTime,
      by: isOneOf(CLOSED_BY),
      reason: isText,
      turn: isFlag,
      call: orNull(
        hasFields({ tool: isText, title: isText, harnessId: isText }),
      ),
    }),
  ),
};
