// GET /api/agents/<machine>/<pane>/words: the newest prompts and replies of
// the other conversations, whose words the prompt box's completion offers
// besides those of the agent's own conversation (BRIEF.org, "Agent actions").
// The other conversations are those of the open agents and of the agents
// that closed in the last days, on every machine that is online.
//
// A read of a transcript takes a while, over SSH more, so the server keeps
// each conversation's messages, and reads them again only after the agent
// did something. A closed agent's conversation is read once.

import type { Server } from "bun";
import { newestStint } from "../conversation/chain.ts";
import { recentMessages } from "../page/completion.ts";
import { findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { ClosedList } from "./closed.ts";
import type { ConversationReader } from "./conversation.ts";
import type { Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import type { Store } from "./state.ts";

/** The answer of GET words. */
export interface OtherMessages {
  /**
   * The texts of the other conversations' newest prompts and replies, the
   * least fitting first, as the completion takes its own messages oldest
   * first: the conversations in other working directories before those in
   * the agent's own, and each group by its last activity, oldest first.
   */
  texts: string[];
}

/** How many transcripts the server reads at once. */
const READS = 8;
const DAY_MS = 86_400_000;

/** A conversation with a transcript, of an open or a closed agent. */
interface Conversation {
  /** The machine and the session, which name the transcript. */
  key: string;
  target: Target;
  record: RecordView;
  /** When the agent last did something, or closed, in ms since the epoch. */
  at: number;
}

export type WordsReader = Pick<
  ConversationReader,
  "newestPage" | "readsTranscript"
>;

/** Returns the handler of GET words, which keeps the messages it read. */
export function otherWords(
  store: Store,
  targets: Target[],
  closed: ClosedList,
  reader: WordsReader,
  now: () => number = Date.now,
) {
  /** By conversation key: the messages, and what they were read for. */
  const kept = new Map<string, { stamp: string; texts: Promise<string[]> }>();
  let reading = 0;
  const waiting: (() => void)[] = [];

  /** The conversation's newest messages, read when one of READS slots is free. Empty when the read fails. */
  async function read(c: Conversation, count: number): Promise<string[]> {
    if (reading >= READS) await new Promise<void>((go) => waiting.push(go));
    else reading++;
    try {
      // The newest stint only, as before a harness switch.
      const page = await reader.newestPage(newestStint(c.record), c.target.ssh);
      return recentMessages(page?.entries ?? [], count);
    } catch {
      // The next request reads again.
      kept.delete(c.key);
      return [];
    } finally {
      // A waiting read takes the slot over.
      const next = waiting.shift();
      if (next) next();
      else reading--;
    }
  }

  /** The conversations on the machines that are online. An open agent's conversation replaces a closed one's. */
  function conversations(closedDays: number): Conversation[] {
    const found = new Map<string, Conversation>();
    const add = (target: Target, record: RecordView, at: number) => {
      const session = record.conversation?.value;
      if (session === undefined || !reader.readsTranscript(record)) return;
      const key = `${target.id} ${session}`;
      found.set(key, { key, target, record, at });
    };
    const state = store.state().targets;
    const online = targets.filter(
      (t) => state.find((s) => s.id === t.id)?.status === "online",
    );
    const since = now() - closedDays * DAY_MS;
    for (const entry of closed.saved()) {
      if (entry.record.runner.parent !== null) continue;
      const target = online.find((t) => t.id === entry.target);
      if (target && entry.closedAt >= since)
        add(target, entry.record, entry.lastActivity ?? entry.closedAt);
    }
    for (const target of online) {
      const agents = state.find((s) => s.id === target.id)?.agents ?? [];
      for (const agent of agents)
        add(target, agent.record, agent.lastActivity ?? 0);
    }
    return [...found.values()];
  }

  /** Handles GET words. The caller has checked the Host header. */
  return async function handleWords(
    req: Request,
    server: Server<undefined>,
    path: { machine: string; pane: string },
  ): Promise<Response> {
    if (req.method !== "GET") return errorResponse(405, "use GET");
    const own = findAgent(path, store, targets);
    if (!own) return errorResponse(404, "no such agent");
    const { otherConversations, closedDays, messages } =
      store.getConfig().completion;
    const answer = (texts: string[]) =>
      // Transcripts hold secrets, so the browser keeps no copy on disk.
      new Response(Bun.gzipSync(JSON.stringify({ texts })), {
        headers: {
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          "Cache-Control": "no-store",
        },
      });
    if (!otherConversations) return answer([]);
    // The first answer reads every transcript, which can take longer than
    // Bun's 10 s without traffic.
    server.timeout(req, 0);
    const all = conversations(closedDays);
    for (const key of kept.keys())
      if (!all.some((c) => c.key === key)) kept.delete(key);
    const ownSession = own.agent.record.conversation?.value;
    const cwd = own.agent.record.cwd;
    const near = (c: Conversation) =>
      cwd !== undefined && c.record.cwd === cwd ? 1 : 0;
    const others = all
      .filter((c) => c.key !== `${own.target.id} ${ownSession}`)
      .sort((a, b) => near(a) - near(b) || a.at - b.at);
    const texts = await Promise.all(
      others.map((c) => {
        const stamp = `${c.at} ${messages}`;
        let entry = kept.get(c.key);
        if (entry?.stamp !== stamp) {
          entry = { stamp, texts: read(c, messages) };
          kept.set(c.key, entry);
        }
        return entry.texts;
      }),
    );
    return answer(texts.flat());
  };
}
