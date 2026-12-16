// The queries that `ama agent query KIND` answers for a dashboard
// (src/conversation/query.ts): each runs a reader on this machine's own
// files, with the JSON input that the dashboard sent, and returns its
// answer.

import { readTranscript } from "../ai/transcript.ts";
import { chainPage } from "../conversation/chain.ts";
import {
  type RunnerConversation,
  readPromptHistoryParts,
} from "../conversation/history.ts";
import {
  type Agent,
  type ConversationRef,
  newestPage,
} from "../conversation/read.ts";
import { readTurns } from "../conversation/turns.ts";
import { distinctWords, recentMessages } from "../conversation/words.ts";

export const QUERIES: Record<string, (input: unknown) => Promise<unknown>> = {
  /** The turns of an agent's conversation, for its family (src/server/branches.ts). */
  turns(input) {
    const { agent, rewind } = input as { agent: Agent; rewind: string | null };
    return readTurns((before) => chainPage(agent, null, before), rewind);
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
};
