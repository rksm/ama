// GET /api/agents/<machine>/<pane>/words: the distinct words and inline-code
// symbols of the other conversations' newest prompts and replies, which the
// prompt box's completion offers besides those of the agent's own conversation
// (BRIEF.org, "Agent actions"). The other conversations are those of the open
// agents and of the agents that closed in the last days, on every machine that
// is online.
//
// Each remote machine's uncached conversations are read in one batched
// `ama agent query words` process (one conversation at a time on the machine),
// falling back to reading newest pages over SSH on an older machine. The
// server keeps each conversation's words, and reads them again only after the
// agent did something. A closed agent's conversation is read once.

import type { Server } from "bun";
import { newestStint } from "../conversation/chain.ts";
import { onMachine } from "../conversation/query.ts";
import { READ_TIMEOUT_MS } from "../conversation/read.ts";
import {
  distinctWords,
  NO_WORDS,
  recentMessages,
  type WordSet,
} from "../conversation/words.ts";
import { findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { ClosedList } from "./closed.ts";
import type { ConversationReader } from "./conversation.ts";
import type { Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import type { Store } from "./state.ts";

/**
 * The answer of GET words: the other conversations' distinct words and
 * inline-code symbols, most fitting first (conversations in the agent's own
 * working directory before others, each group newest first).
 */
export type OtherWords = WordSet;

/** How many transcripts the local/fallback reader reads at once. */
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

/** Returns the handler of GET words, which keeps the words it read. */
export function otherWords(
  store: Store,
  targets: Target[],
  closed: ClosedList,
  reader: WordsReader,
  now: () => number = Date.now,
) {
  /** By conversation key: the words, and what they were read for. */
  const kept = new Map<string, { stamp: string; words: Promise<WordSet> }>();
  let reading = 0;
  const waiting: (() => void)[] = [];

  /** Fallback/local read of one conversation, when one of READS slots is free. Null when the read fails. */
  async function readOne(
    c: Conversation,
    count: number,
  ): Promise<WordSet | null> {
    if (reading >= READS) await new Promise<void>((go) => waiting.push(go));
    else reading++;
    try {
      // The newest stint only, as before a harness switch.
      const page = await reader.newestPage(newestStint(c.record), c.target.ssh);
      return distinctWords(recentMessages(page?.entries ?? [], count));
    } catch {
      return null;
    } finally {
      // A waiting read takes the slot over.
      const next = waiting.shift();
      if (next) next();
      else reading--;
    }
  }

  /**
   * Starts one batched `words` query per machine for `misses` (or the local
   * fallback for this machine / an older ama) and records each conversation's
   * promise in `kept`.
   */
  function startBatches(misses: Conversation[], count: number): void {
    const byTarget = new Map<
      string,
      { target: Target; list: Conversation[] }
    >();
    for (const c of misses) {
      let group = byTarget.get(c.target.id);
      if (!group) {
        group = { target: c.target, list: [] };
        byTarget.set(c.target.id, group);
      }
      group.list.push(c);
    }
    for (const { target, list } of byTarget.values()) {
      const batch = onMachine<(WordSet | null)[]>(
        target.ssh,
        "words",
        {
          conversations: list.map(
            (c) => newestStint(c.record).conversation ?? null,
          ),
          messages: count,
        },
        () => Promise.all(list.map((c) => readOne(c, count))),
        undefined,
        READ_TIMEOUT_MS * list.length,
      ).catch(() => list.map(() => null));
      list.forEach((c, i) => {
        const entry = {
          stamp: `${c.at} ${count}`,
          words: batch.then((results) => {
            const got = results[i] ?? null;
            if (got === null) {
              // The next request reads again.
              if (kept.get(c.key) === entry) kept.delete(c.key);
              return NO_WORDS;
            }
            return got;
          }),
        };
        kept.set(c.key, entry);
      });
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
    const answer = (body: OtherWords) =>
      // Transcripts hold secrets, so the browser keeps no copy on disk.
      new Response(Bun.gzipSync(JSON.stringify(body)), {
        headers: {
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          "Cache-Control": "no-store",
        },
      });
    if (!otherConversations || messages <= 0) return answer(NO_WORDS);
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
      .sort((a, b) => near(b) - near(a) || b.at - a.at);
    const misses = others.filter(
      (c) => kept.get(c.key)?.stamp !== `${c.at} ${messages}`,
    );
    if (misses.length) startBatches(misses, messages);
    const sets = await Promise.all(
      others.map((c) => kept.get(c.key)?.words ?? Promise.resolve(NO_WORDS)),
    );
    const words = new Set<string>();
    const symbols = new Set<string>();
    for (const set of sets) {
      for (const w of set.words) words.add(w);
      for (const s of set.symbols) symbols.add(s);
    }
    return answer({ words: [...words], symbols: [...symbols] });
  };
}
