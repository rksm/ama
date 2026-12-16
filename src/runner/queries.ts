// The queries that `ama agent query KIND` answers for a dashboard
// (src/conversation/query.ts): each runs a reader on this machine's own
// files, with the JSON input that the dashboard sent, and returns its
// answer. A dashboard and a machine can run different code for a while,
// so a query keeps the shape of its input and answer once it is live: a
// new shape takes a new kind.

import { readTranscript } from "../ai/transcript.ts";
import { chainLine, chainPage } from "../conversation/chain.ts";
import { tryWriteEditedCopy } from "../conversation/edited-copy.ts";
import {
  type RunnerConversation,
  readPromptHistoryParts,
} from "../conversation/history.ts";
import { readModel } from "../conversation/model.ts";
import {
  type Agent,
  type ConversationRef,
  missingTranscripts,
  newestPage,
  readTaskOutput,
} from "../conversation/read.ts";
import { type FoldSeed, scanTurns } from "../conversation/stats.ts";
import { listSubagents } from "../conversation/subagents.ts";
import type { BackgroundTask } from "../conversation/tasks.ts";
import { type LineTurns, readTurns } from "../conversation/turns.ts";
import { readCalls, sumCalls } from "../conversation/usage.ts";
import { distinctWords, recentMessages } from "../conversation/words.ts";

export const QUERIES: Record<string, (input: unknown) => Promise<unknown>> = {
  /**
   * The turns of each member's conversation, for their family
   * (src/server/branches.ts). It reads one at a time, so that the process
   * holds one whole conversation at once.
   */
  async turns(input) {
    const members = input as { agent: Agent; rewind: string | null }[];
    const answers: (LineTurns | null)[] = [];
    for (const { agent, rewind } of members) {
      answers.push(
        agent.conversation
          ? await readTurns((before) => chainPage(agent, null, before), rewind)
          : null,
      );
    }
    return answers;
  },
  /** A page of the conversation page (machinePage in chain.ts). */
  page(input) {
    const { agent, before } = input as { agent: Agent; before: number | null };
    return chainPage(agent, null, before);
  },
  /** The entries of a transcript line (machineLine in chain.ts). */
  line(input) {
    const { agent, at, previous } = input as {
      agent: Agent;
      at: number;
      previous?: number;
    };
    return chainLine(agent, null, at, undefined, previous);
  },

  /** The excerpt, first prompt, last activity, and context of a transcript (src/server/refresh.ts, reply.ts). */
  excerpt(input) {
    const { conversation } = input as { conversation: ConversationRef };
    return readTranscript({ id: "", status: "", conversation }, null);
  },

  /** Distinct words and symbols of a conversation's newest messages (src/server/words.ts). */
  async words(input) {
    const { conversation, messages } = input as {
      conversation: ConversationRef;
      messages: number;
    };
    const page = await newestPage({ conversation }, null);
    return distinctWords(recentMessages(page?.entries ?? [], messages));
  },

  /** Past prompts of a machine's harnesses and uncached runners (src/server/conversation.ts). */
  "prompt-history"(input) {
    const { folder, runners } = input as {
      folder: string | null;
      runners?: RunnerConversation[];
    };
    return readPromptHistoryParts(folder, null, undefined, runners ?? [], true);
  },

  /** Incremental turn fold of one transcript from byte `from` on (src/server/stats.ts). */
  stats(input) {
    const { agent, from, version, seed, whole } = input as {
      agent: Agent;
      from: number;
      version: number | null;
      seed: FoldSeed | null;
      whole?: boolean;
    };
    return scanTurns(agent, from, version, seed, whole ?? false, null);
  },

  /** Token sums by harness, model, and 5-minute interval for the quota seed (src/server/quota-seed.ts). */
  async "quota-seed"(input) {
    const { days } = input as { days: number };
    return sumCalls(await readCalls(null, days));
  },

  /** The harness subagents of a conversation (src/server/conversation.ts, stats.ts). */
  subagents(input) {
    const { conversation } = input as { conversation: ConversationRef };
    return listSubagents({ conversation }, null);
  },

  /** The newest model and effort named in a transcript (src/server/start.ts). */
  model(input) {
    const { conversation } = input as { conversation: ConversationRef };
    return readModel({ conversation }, null);
  },

  /** The tail of a background task's output file on its machine (src/server/conversation.ts). */
  "task-output"(input) {
    const { task, session } = input as {
      task: Pick<BackgroundTask, "id" | "output">;
      session?: ConversationRef;
    };
    return readTaskOutput(task, null, undefined, session);
  },

  /** Writes an edited copy of a Claude, Codex, or Pi transcript on its machine (src/server/requests.ts). */
  "edit-copy"(input) {
    const { conversation, edit } = input as {
      conversation: ConversationRef;
      edit: { at: number; n: number; text: string };
    };
    return tryWriteEditedCopy({ conversation }, null, edit);
  },

  /** Keys of closed entries whose transcripts no longer exist, in one batch (src/server/closed.ts). */
  "closed-transcripts"(input) {
    const { checks } = input as {
      checks: { key: string; conversation: ConversationRef }[];
    };
    return missingTranscripts(checks, null);
  },
};
