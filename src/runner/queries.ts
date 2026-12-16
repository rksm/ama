// The queries that `ama agent query KIND` answers for a dashboard
// (src/conversation/query.ts): each runs a reader on this machine's own
// files, with the JSON input that the dashboard sent, and returns its
// answer.

import { chainPage } from "../conversation/chain.ts";
import type { Agent } from "../conversation/read.ts";
import { readTurns } from "../conversation/turns.ts";

export const QUERIES: Record<string, (input: unknown) => Promise<unknown>> = {
  /** The turns of an agent's conversation, for its family (src/server/branches.ts). */
  turns(input) {
    const { agent, rewind } = input as { agent: Agent; rewind: string | null };
    return readTurns((before) => chainPage(agent, null, before), rewind);
  },
};
