// The branches of a conversation (BRIEF.org, "The family"), as the server,
// the pages, and the CLI share them: the query of GET /api/branches and its
// checks, and its JSON, the family of an agent.
//
// A branch is an agent whose record says where its conversation left
// another agent's (BranchLink in src/runner/record.ts). Its conversation
// holds its parent's first turns and then its own. The family is the root,
// an agent that is no branch, and every branch below it, open and closed,
// with the parts that a rewind dropped as branches without an agent.
//
// Turns are counted along a branch's line: the turns that it shares with
// its parents come first, from 1, and its own turns go on from there. A
// branch whose `shared` is s leaves after the turn s of its parent's line,
// which is one of its parent's own turns.
//
// The page bundle imports this file, so, like view.ts, it imports only types
// and page-safe code, and uses no server APIs.

import type { MergeWay } from "../conversation/marker.ts";
import type { Harness } from "../runner/record.ts";
import {
  findMachine,
  paramErrors,
  type Status,
  splitName,
  unknownMachine,
} from "./view.ts";

export const BRANCHES_PARAMS = ["agent", "fresh"] as const;

/**
 * The path of GET /api/branches for the agent "<machine>:<agent ID>". With
 * `fresh`, the server reads every member's transcript again, not only those
 * whose record or last activity changed.
 */
export const branchesApiPath = (agent: string, fresh = false): string =>
  `/api/branches?agent=${encodeURIComponent(agent)}${fresh ? "&fresh=1" : ""}`;

/**
 * Reads the query of GET /api/branches: `agent`, an agent of any branch of
 * the family, open or closed, as "<machine>:<agent ID>". Answers the machine
 * as the list names it, and the agent's ID, or the errors, for a 400.
 */
export function parseBranchesQuery<M extends { id: string; label: string }>(
  params: URLSearchParams,
  machines: readonly M[],
): { machine: M; agentId: string } | { errors: string[] } {
  const errors = paramErrors(params, BRANCHES_PARAMS);
  const [machineName = "", agentId = ""] =
    splitName(params.get("agent") ?? "") ?? [];
  const machine = findMachine(machines, machineName);
  if (!machineName) errors.push('agent must be "<machine>:<agent ID>"');
  else if (!machine) errors.push(...unknownMachine(machineName, machines));
  return machine && errors.length === 0 ? { machine, agentId } : { errors };
}

/** The answer of GET /api/branches: the family of the agent that it names. */
export interface FamilyJson {
  /** The machine's label. A fork runs on its source's machine, so a family has one. */
  machine: string;
  /** The ID of the branch that the query named. */
  asked: string;
  /** Every branch, the root first, and each branch after its parent, oldest first among siblings. */
  branches: BranchJson[];
}

export interface BranchJson {
  /**
   * The branch's key in the family: its agent's ID, or for a part that a
   * rewind dropped, "<agent ID>@<offset>", with the offset of the rewind's
   * entry in that agent's conversation, or for a rewind that no turn
   * followed yet, one past its last entry.
   */
  id: string;
  /** The agent, or null for a part that a rewind dropped. */
  agent: BranchAgentJson | null;
  /**
   * The ID of the agent whose conversation page shows this branch's own
   * turns: the agent's own, or for a dropped part the agent that rewound,
   * whose page folds it.
   */
  conversation: string;
  /**
   * The key of the branch that holds the branch point among its own turns,
   * or null for the root. A fork of a branch at one of the turns that the
   * branch shares leaves from the branch that owns that turn.
   */
  parent: string | null;
  /**
   * How many turns of its line it shares with its parent's line: it leaves
   * after the parent line's turn of this number. 0 for the root.
   */
  shared: number;
  /** Its own turns, oldest first, numbered from shared + 1. */
  turns: TurnJson[];
  /** The merges that its conversation holds, oldest first. */
  merges: MergeJson[];
}

/** A branch's agent. */
export interface BranchAgentJson {
  name: string;
  harness: Harness;
  /** The model that the agent shows, or null when nothing names it. */
  model: string | null;
  /** The view's merged status for an open agent, or "closed". */
  status: Status | "closed";
  /** The agent's page: its conversation, or its read-only one once it closed. */
  address: string;
}

/** An entry of a conversation, as its page names it: the byte offset of its line, and its place in the line. */
export interface EntryRef {
  at: number;
  n: number;
  /**
   * The block part of a link to the entry's block, as the conversation page
   * makes it (blockPart in agent-links.ts), or null when no stamp names its
   * line apart: a link then names the agent alone.
   */
  block: string | null;
}

/**
 * A turn: a prompt and what followed it, until the next prompt. A merge as
 * a prompt is a turn too, as the harness took it, and a branch can leave
 * before or after it. A merge of turns as history is none.
 */
export interface TurnJson {
  /** Its number along its branch's line, from 1. */
  number: number;
  /** The prompt's entry in the conversation of the branch's `conversation`. */
  prompt: EntryRef;
  /**
   * For a merge as a prompt, the merge's ID: the prompt is the merge's
   * divider, whose MergeJson sits after the turn before. Else null.
   */
  merge: string | null;
  /** When the prompt came, in ms since the epoch, or null when the transcript does not say. */
  time: number | null;
  /** The prompt's first line. */
  text: string;
  /** The turn's replies, progress notes too, oldest first. */
  replies: ReplyJson[];
  /**
   * The share of the model's window that its context held after the turn's
   * last model call, from 0 to 1, or null when the transcript does not say.
   * A turn took the difference to the turn before.
   */
  context: number | null;
}

export interface ReplyJson extends EntryRef {
  time: number | null;
  /** The reply's first line. */
  text: string;
  /** False for a progress note, such as Codex's commentary. */
  final: boolean;
}

/** A merge into a branch: where it sits in the branch's conversation, and where it came from. */
export interface MergeJson {
  /** The merge's entry in the conversation of the branch's `conversation`. */
  entry: EntryRef;
  time: number | null;
  /**
   * The merge sits after the turn of this number along the branch's line.
   * A merge as a prompt is the turn after it (TurnJson.merge), unless it
   * was steered into turn `after`, which then holds it.
   */
  after: number;
  /** The source's key in the family, or null when the source is no branch of it. */
  source: string | null;
  /** The source's name as the marker gives it, for a source outside the family. */
  sourceName: string;
  way: MergeWay;
  /** The merge brought the source's line up to its turn of this number. */
  through: number;
}
