// The interface between the runner and a harness. An adapter starts one
// harness process, speaks its protocol, and reports what happens as events.
// Claude (the Agent SDK), Codex (app-server), Pi (RPC), and the fake harness
// of the tests share it. RUNTIME.org, "The harness adapters", is the spec.
//
// A switch to another conversation stops the adapter and starts a new one,
// so no adapter has a call of its own for it.

import type { Answer } from "../conversation/question.ts";
import type {
  Activity,
  Conversation,
  RequestKind,
  RequestQuestion,
  ToolCall,
} from "./record.ts";

export interface AdapterOptions {
  /** The harness's program, found in the unit's PATH. */
  command: string;
  /** The profile's arguments. The adapter adds its own after them. */
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** The agent's folder on the machine, for the adapter's files, such as Pi's extension. */
  dir: string;
  /**
   * The conversation to continue, or to fork into a new one, or null for a
   * new conversation. The adapter names a new one, when its harness lets it,
   * so that the record names it before the first prompt.
   */
  from: { conversation: Conversation; fork: boolean } | null;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
  /** Gets every event, in order. */
  onEvent: (event: AdapterEvent) => void;
  /** A line for the runner's log, such as the harness's stderr. */
  log: (line: string) => void;
}

export type AdapterEvent =
  /** "idle" without a turn's end, such as when the harness is ready. */
  | { type: "activity"; activity: Exclude<Activity, "starting" | "closed"> }
  /** A turn ended, which also makes the agent idle. */
  | { type: "turn-end" }
  /** The harness names its conversation, also when it changes, as after /clear. */
  | { type: "conversation"; conversation: Conversation }
  /** The harness asks Robert. A kind that no form shows never comes here: the adapter declines it and sends a note. */
  | { type: "request"; request: HarnessRequest }
  /** A request went away: answered, taken back, or ended by the harness. */
  | { type: "request-gone"; harnessId: string }
  | { type: "call-start"; call: ToolCall }
  | { type: "call-end"; harnessId: string }
  | { type: "context"; tokens: number; window: number }
  /** A setting that the harness changed by itself, such as Claude's mode after a plan. */
  | { type: "settings"; settings: Settings }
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
  permissionMode?: string | null;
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
  /** Ends the harness. Resolves when its process has ended. */
  stop(): Promise<void>;
}

/** Starts the harness. Rejects when it cannot start, with the reason. */
export type StartAdapter = (options: AdapterOptions) => Promise<Adapter>;
