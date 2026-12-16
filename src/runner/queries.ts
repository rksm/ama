// The queries that `ama agent query KIND` answers for a dashboard
// (src/conversation/query.ts): each runs a reader on this machine's own
// files, with the JSON input that the dashboard sent, and returns its
// answer. A dashboard and a machine can run different code for a while,
// so a query keeps the shape of its input and answer once it is live: a
// new shape takes a new kind.

import { chainLine, chainPage } from "../conversation/chain.ts";
import type { Agent } from "../conversation/read.ts";
import { type LineTurns, readTurns } from "../conversation/turns.ts";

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
};
