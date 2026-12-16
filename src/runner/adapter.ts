// The interface between the runner and a harness. An adapter starts one
// harness process, speaks its protocol, and reports what happens as events.
// Claude (the Agent SDK), Codex (app-server), Pi (RPC), and the fake harness
// of the tests share it. BRIEF.org, "The harness adapters", is the spec.
//
// A switch to another conversation stops the adapter and starts a new one,
// so no adapter has a call of its own for it.

import type { Answer } from "../conversation/question.ts";
import type { Received } from "../conversation/received.ts";
import type { LiveMcpServer, McpIssue } from "../shared/mcp.ts";
import type { SideExchange } from "../shared/side.ts";
import type { HarnessProcess } from "./held.ts";
import type { HarnessSpec } from "./holder.ts";
import type {
  Activity,
  CacheCall,
  Conversation,
  Guard,
  Harness,
  RequestKind,
  RequestQuestion,
  ToolCall,
} from "./record.ts";

export interface AdapterOptions {
  /**
   * Starts the harness's process in the holder. With `attach`, the first
   * call returns the harness that runs already.
   */
  spawn: (spec: HarnessSpec) => HarnessProcess;
  /**
   * The harness runs already, as an earlier logic left it, and this adapter
   * goes on with it (BRIEF.org, "The runner: holder and logic"). Null for a
   * start. The adapter reports what changed while no logic was attached:
   * the activity, and each request of the record that is gone.
   */
  attach: Attach | null;
  /** The harness's program, found in the unit's PATH. */
  command: string;
  /** The profile's arguments. The adapter adds its own after them. */
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** The agent's folder on the machine, for the adapter's files, such as Pi's extension. */
  dir: string;
  /**
   * What the harness gets on top of its own system prompt (skills.ts):
   * INSTRUCTIONS with the list of the project's notes at the start, or
   * INSTRUCTIONS alone when left out.
   */
  instructions?: string;
  /**
   * The conversation to continue, or to fork into a new one, or a history
   * to start a new one from at a harness switch, or null for a new
   * conversation. The adapter names a new one, when its harness lets it,
   * so that the record names it before the first prompt.
   *
   * A start from a history names its conversation before it returns, and
   * only once the harness holds the history: the runner then writes the
   * switch into the record and answers it. Each start of a switch, also
   * the one back on the old conversation, rejects when its process ends
   * before the start is done, since the runner drops the exit meanwhile.
   */
  from:
    | { conversation: Conversation; fork: boolean; cut?: ForkCut }
    | { history: History }
    | null;
  model: string | null;
  effort: string | null;
  fast?: boolean;
  permissionMode: string | null;
  /** The agent's auto-compact window, which Codex and Pi take at a start. */
  compactWindow?: number | null;
  /** A routine's walls and limits, which only the Claude adapter knows. */
  guard?: Guard;
  /** Gets every event, in order. */
  onEvent: (event: AdapterEvent) => void;
  /** A line for the runner's log, such as the harness's stderr. */
  log: (line: string) => void;
}

/**
 * Where a fork at a block ends (BRIEF.org, "Branches"): the harness's IDs of
 * the prompt of the last turn that the fork keeps, and of the next turn's
 * prompt, the first that it drops. Each adapter takes the one that its
 * harness forks or rewinds at.
 */
export interface ForkCut {
  last: string;
  next: string;
}

/**
 * What a harness switch hands to the next harness (BRIEF.org, "The harness
 * switch"): the received conversation, and the marker that
 * ends the imported part.
 */
export interface History {
  items: readonly Received[];
  marker: { id: string; text: string };
  /** The source stint's harness and conversation ID, for route-specific converters such as OmniSession. */
  source?: { harness: Harness; id: string };
}

/**
 * A merge of turns as history (BRIEF.org, "Merges"): the source's
 * received conversation, which goes after the opening marker and before
 * the end marker (marker.ts).
 */
export interface MergeHistory {
  id: string;
  items: readonly Received[];
  /** The opening marker's text (mergeMarkerText). */
  marker: string;
  /** The end marker's text (mergeEndText). */
  end: string;
}

/**
 * How long each step of an adapter's merge may take. The runner sets no
 * limit on a whole merge, so that its queue does not move on while the
 * adapter still writes the merge, and the adapter stops at the first step
 * that runs out.
 */
export const MERGE_STEP_MS = 30_000;

/** Rejects with `what` when the promise takes longer than `ms`. */
export function inTime<T>(
  promise: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(what)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface Attach {
  /** The record's requests, which the earlier logic made. */
  requests: HarnessRequest[];
  /** Whether a turn ran when the earlier logic last wrote the record. */
  working: boolean;
}

export type AdapterEvent =
  /** "idle" without a turn's end, such as when the harness is ready. */
  | { type: "activity"; activity: Exclude<Activity, "starting" | "closed"> }
  /** A turn ended, which also makes the agent idle. */
  | { type: "turn-end" }
  /** The harness names its conversation, also when it changes, as after /clear. */
  | { type: "conversation"; conversation: Conversation }
  /**
   * The harness asks Robert. A kind that no form shows never comes here: the
   * adapter declines it and sends a note. A request whose harness ID the
   * record holds already stays as it is, since an attach can bring it again.
   */
  | { type: "request"; request: HarnessRequest }
  /** A request went away: answered, taken back, or ended by the harness. */
  | { type: "request-gone"; harnessId: string }
  /**
   * The reply that the harness writes now grew by `text`. `id` is the
   * harness's ID of the message, which its transcript line names too
   * (Entry's reply). An adapter reports only a message of the agent's own
   * whose start it saw, so that no reply shows from its middle on, as after
   * an attach.
   */
  | { type: "text"; id: string; text: string }
  | { type: "call-start"; call: ToolCall }
  | { type: "call-end"; harnessId: string }
  | { type: "context"; tokens: number; window: number }
  /**
   * A model call of the agent's own conversation, not of a sub-agent's, for
   * the prompt cache's state. The runner stamps its time.
   */
  | { type: "cache"; call: Omit<CacheCall, "at"> }
  /**
   * The session's accumulated cost and tokens, as Pi's `get_session_stats`
   * reports it, or null when zero.
   */
  | {
      type: "cost";
      cost: {
        usd: number;
        input: number;
        cacheRead: number;
        cacheWrite: number;
        output: number;
      } | null;
    }
  /**
   * What the harness runs in the background, all of it after each change:
   * the descriptions of the tasks whose end starts a turn of their own, such
   * as Claude's background shells and subagents.
   */
  | { type: "background"; tasks: string[] }
  /** A setting that the harness changed by itself, such as Claude's mode after a plan. */
  | { type: "settings"; settings: Settings }
  /** The slash commands that the harness offers in its session, all of them after each update. */
  | { type: "commands"; commands: HarnessCommand[] }
  /**
   * At an attach, how the harness is now: whether a turn runs, or null when
   * the harness does not say, and the harness IDs of the requests that still
   * wait. It comes after the lines that waited for this logic, and mends
   * what a line that the earlier logic took but never handled would have
   * changed.
   */
  | { type: "state"; working: boolean | null; requests: string[] }
  /**
   * The MCP servers that need a sign-in or failed, all of them after each
   * change, which the harness reports by itself, as at its start.
   */
  | { type: "mcp-issues"; issues: McpIssue[] }
  /** Something Robert should know, such as a request that the adapter declined. */
  | { type: "note"; text: string }
  /** The harness process ended. */
  | { type: "exit"; code: number | null; signal: string | null };

export interface HarnessRequest {
  kind: RequestKind;
  /** The harness's own ID, which the answer names. */
  harnessId: string;
  question: RequestQuestion;
  /** When the harness ends the request by itself, or null. */
  endsAt: number | null;
  /**
   * The next prompt that is no answer ends the request, as for Codex's plan
   * approval and async question, so the queue does not wait for it.
   */
  endsWithPrompt: boolean;
}

export interface Settings {
  model?: string | null;
  effort?: string | null;
  fast?: boolean;
  permissionMode?: string | null;
  /** The auto-compact window that an /autocompact set, or null for auto. */
  compactWindow?: number | null;
}

/** A command that a harness announces in its session, without a leading "/". */
export interface HarnessCommand {
  name: string;
  description: string;
}

/** A conversation that a harness's session list reports, such as Antigravity's `session/list`. */
export interface HarnessSession {
  id: string;
  cwd: string | null;
  title: string | null;
  /** When the conversation last changed, in ms since the epoch. */
  updatedAt: number;
}

export interface Prompt {
  text: string;
  /**
   * The absolute paths of image files on the agent's machine. The runner
   * checks that each names an image file, so a type or a content that the
   * harness does not take is the adapter's to refuse.
   */
  images: string[];
}

export interface Adapter {
  /** Starts a turn. */
  prompt(prompt: Prompt): Promise<void>;
  /** Adds to the running turn. */
  steer(prompt: Prompt): Promise<void>;
  /** Ends the running turn. */
  interrupt(): Promise<void>;
  /**
   * Answers a request, one answer per question, or with "Chat about this"
   * for a question that offers it (offersChat in question.ts).
   */
  answer(harnessId: string, answers: Answer[] | "chat"): Promise<void>;
  set(settings: Settings): Promise<void>;
  /** Goes back to before a prompt, given by its ID in the transcript. */
  rewind(promptId: string, files: boolean): Promise<void>;
  /**
   * Goes on in a new conversation, with the harness's own command, as
   * Claude's /clear, and the same model, effort, and mode. The old one stays
   * in the harness's data folder. A "conversation" event names the new one,
   * which may come after this resolves, as Claude names it at the end of its
   * /clear's turn.
   */
  clear(): Promise<void>;
  /**
   * Answers a side question from a copy of the conversation, after the
   * earlier questions and answers of its side chat, and drops the copy: the
   * conversation, its transcript, and a running turn stay as they are. It
   * changes no files. It runs also during a turn and while a request waits.
   */
  side(question: string, history: SideExchange[]): Promise<string>;
  /** Refreshes the idle thread's cache and reports the sample's token usage, if available. */
  warmCache?(prompt: string): Promise<{ prompt: number; read: number } | null>;
  /**
   * Appends a merge's turns to the end of the conversation's history,
   * between its two markers. The runner calls it only while no turn runs.
   * It starts no turn, the conversation keeps its ID, and it resolves once
   * the harness holds the turns. An adapter without it takes a merge as one
   * prompt with the turns as text.
   */
  merge?(merge: MergeHistory): Promise<void>;
  /** Lists the conversations in the harness's data folder, when the runner supplies them. */
  sessions?(): Promise<HarnessSession[]>;
  /**
   * The MCP servers of the harness's session, with how each one is now.
   * An adapter that cannot ask its harness lacks this and the other MCP
   * calls (BRIEF.org, "MCP servers").
   */
  mcpStatus?(): Promise<LiveMcpServer[]>;
  /** Connects an MCP server anew. Rejects with the harness's reason. */
  mcpReconnect?(name: string): Promise<void>;
  /** Turns an MCP server on or off for the session. */
  mcpToggle?(name: string, enabled: boolean): Promise<void>;
  /** Reads the MCP servers' config again, without a restart of the harness. */
  mcpReload?(): Promise<void>;
  /**
   * Starts an OAuth sign-in to an MCP server. Resolves with the page that
   * Robert opens, and with `done`, which resolves once the sign-in ended.
   */
  mcpOAuthLogin?(name: string): Promise<{
    authUrl: string;
    loginId: string;
    done: Promise<{ ok: boolean; error?: string }>;
  }>;
  /** Ends the harness. Resolves when its process has ended. */
  stop(): Promise<void>;
}

/** Starts the harness. Rejects when it cannot start, with the reason. */
export type StartAdapter = (options: AdapterOptions) => Promise<Adapter>;
