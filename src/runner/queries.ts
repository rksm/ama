// The queries that `ama agent query KIND` answers for a dashboard
// (src/conversation/query.ts): each runs a reader on this machine's own
// files, with the JSON input that the dashboard sent, and returns its
// answer. A dashboard and a machine can run different code for a while,
// so a query keeps the shape of its input and answer once it is live: a
// new shape takes a new kind.

import { readTranscript } from "../ai/transcript.ts";
import {
  chainLine,
  chainOutline,
  chainPage,
  chainSpan,
} from "../conversation/chain.ts";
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
  type Span,
} from "../conversation/read.ts";
import { listSubagents } from "../conversation/subagents.ts";
import type { BackgroundTask } from "../conversation/tasks.ts";
import {
  type LineTurns,
  readTurns,
  type TurnsDelta,
  type TurnsHave,
  turnsSince,
} from "../conversation/turns.ts";
import { readCalls, sumCalls } from "../conversation/usage.ts";
import {
  distinctWords,
  recentMessages,
  type WordSet,
} from "../conversation/words.ts";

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
  /**
   * Like `turns`, but each member also names what the dashboard already
   * holds (`have`): answers only the turns from `have.count - 1` on and
   * only changed `merges`, `late`, or `dropped` when the earlier turns
   * match `have.before`, else the whole line.
   */
  async "turns-since"(input) {
    const members = input as {
      agent: Agent;
      rewind: string | null;
      have: TurnsHave | null;
    }[];
    const answers: (TurnsDelta | null)[] = [];
    for (const { agent, rewind, have } of members) {
      const line = agent.conversation
        ? await readTurns((before) => chainPage(agent, null, before), rewind)
        : null;
      answers.push(line ? turnsSince(line, have) : null);
    }
    return answers;
  },
  /** A page of the conversation page (machinePage in chain.ts). */
  page(input) {
    const { agent, before } = input as { agent: Agent; before: number | null };
    return chainPage(agent, null, before);
  },
  /** A page of a gap of the conversation page (machineSpan in chain.ts). */
  span(input) {
    const { agent, span } = input as { agent: Agent; span: Span };
    return chainSpan(agent, null, span);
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
  /** The outline of a conversation: its prompts (machineOutline in chain.ts). */
  outline(input) {
    const { agent } = input as { agent: Agent };
    return chainOutline(agent, null);
  },

  /** The excerpt, first prompt, last activity, and context of a transcript (src/server/refresh.ts, reply.ts). */
  excerpt(input) {
    const { conversation } = input as { conversation: ConversationRef };
    return readTranscript({ id: "", status: "", conversation }, null);
  },

  /**
   * Distinct words and symbols of each conversation's newest messages, for
   * word completion (src/server/words.ts). Reads one at a time in one
   * process so a burst of conversations does not multiply ama processes on
   * the machine. A failing conversation answers null so only it is retried.
   */
  async words(input) {
    const { conversations, messages } = input as {
      conversations: (ConversationRef | null)[];
      messages: number;
    };
    const answers: (WordSet | null)[] = [];
    for (const conversation of conversations) {
      if (!conversation) {
        answers.push(null);
        continue;
      }
      try {
        const page = await newestPage({ conversation }, null);
        answers.push(
          distinctWords(recentMessages(page?.entries ?? [], messages)),
        );
      } catch {
        answers.push(null);
      }
    }
    return answers;
  },

  /** Past prompts of a machine's harnesses and uncached runners (src/server/conversation.ts). */
  "prompt-history"(input) {
    const { folder, runners } = input as {
      folder: string | null;
      runners?: RunnerConversation[];
    };
    return readPromptHistoryParts(folder, null, undefined, runners ?? [], true);
  },

  /** Token sums by harness, model, and 5-minute interval for the quota seed (src/server/quota-seed.ts). */
  async "quota-seed"(input) {
    const { days } = input as { days: number };
    return sumCalls(await readCalls(null, days));
  },

  /** The harness subagents of a conversation (src/server/conversation.ts). */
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
