// The stats page's data (BRIEF.org, "Stats"): the turns of every open agent
// and of every agent of the closed list, on every machine that is online.
//
// A read runs one script per transcript on the agent's machine, which
// prints only the lines that the turns need, and the conversation page's
// parsers make the turns of them (src/conversation/stats.ts). stats.json in
// --state-dir keeps each transcript's turns and the byte that the read
// reached, so the next read takes only what an agent wrote since, and
// nothing at all for an agent that closed. GET /api/stats answers with what
// the file holds, at once, and with `refresh` also starts a read: the page
// asks again until the read ended.

import { readChain } from "../conversation/chain.ts";
import type { ConversationRef, Stint } from "../conversation/read.ts";
import {
  emptyFold,
  foldTurns,
  readsOn,
  readTurnItems,
  type Turn,
  type TurnFold,
} from "../conversation/stats.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  projectOf,
  type StatsAgentJson,
  type StatsJson,
  type TurnRow,
  toRow,
} from "../view/stats.ts";
import { conversationAddress } from "../view/view.ts";
import type { ClosedList } from "./closed.ts";
import type { Price } from "./config.ts";
import type { Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import { loadJson } from "./saved.ts";
import type { Store } from "./state.ts";

/** What stats.json keeps of one transcript: its turns, and where the read of it ended. */
interface Scan {
  /** The byte of the transcript that the read reached. */
  reached: number;
  fold: TurnFold;
  /** When its agent closed, once a read saw all of it: such a transcript needs no further read. */
  closedAt?: number;
}

/** An agent to read: its machine, its record, and what the dashboard knows about it. */
interface Job {
  target: Target;
  record: RecordView;
  conversation: ConversationRef;
  labels: string[];
  page: string;
  closedAt?: number;
}

/** How many transcripts a read reads at once. */
const AT_ONCE = 4;

export function statsFile(stateDir: string): string {
  return `${stateDir}/stats.json`;
}

export function loadStats(file: string): Promise<Record<string, Scan>> {
  return loadJson(file, {}, (data) => {
    if (typeof data !== "object" || data === null || Array.isArray(data))
      throw new Error("not an object");
    // A hand edit that breaks an entry costs only a read of its transcript.
    return Object.fromEntries(
      Object.entries(data as Record<string, Scan>).filter(
        ([, scan]) =>
          typeof scan?.reached === "number" && Array.isArray(scan.fold?.turns),
      ),
    );
  });
}

/** A transcript's key in stats.json: its machine, its harness, and the conversation's ID or path. */
const keyOf = (target: Target, conversation: Stint["conversation"]) =>
  `${target.id}|${conversation.agent}|${conversation.value}`;

/**
 * The price of the model: that of its own name, or of the longest name that
 * its name starts with. Null without one.
 */
export function priceOf(
  model: string,
  prices: Record<string, Price>,
): Price | null {
  let best: string | null = null;
  for (const name of Object.keys(prices)) {
    if (model.startsWith(name) && name.length > (best?.length ?? -1))
      best = name;
  }
  return best === null ? null : (prices[best] ?? null);
}

/** What the turn cost, in dollars: the harness's own count, or else its tokens at the model's price. */
export function costOf(turn: Turn, price: Price | null): number | null {
  if (turn.cost !== null) return turn.cost;
  if (!price) return null;
  return (
    (turn.input * price.input +
      turn.cacheRead * price.cacheRead +
      turn.cacheWrite * price.cacheWrite +
      turn.output * price.output) /
    1e6
  );
}

export class Stats {
  private scans: Map<string, Scan>;
  private running = false;
  private done = 0;
  private total = 0;
  private errors: string[] = [];

  constructor(
    saved: Record<string, Scan>,
    private readonly save: () => void,
    private readonly store: Store,
    private readonly closed: ClosedList,
    private readonly targets: Target[],
    /** Reads a transcript's new items. Tests pass a stand-in. */
    private readonly read = readTurnItems,
    private readonly chain = readChain,
  ) {
    this.scans = new Map(Object.entries(saved));
  }

  /** What stats.json holds. */
  saved(): Record<string, Scan> {
    return Object.fromEntries(this.scans);
  }

  /** The open agents of the machines that are online, and the closed list's agents of those machines. */
  private jobs(): Job[] {
    const jobs: Job[] = [];
    for (const view of this.store.state().targets) {
      const target = this.targets.find((t) => t.id === view.id);
      if (!target || view.status !== "online") continue;
      for (const agent of view.agents) {
        const { conversation } = agent.record;
        if (!conversation) continue;
        jobs.push({
          target,
          record: agent.record,
          conversation,
          labels: this.store.agentLabels(target.id, agent),
          page: conversationAddress(target.label, agent.record.id),
        });
      }
      for (const entry of this.closed.ofMachine(target.id)) {
        const { conversation } = entry.record;
        if (!conversation) continue;
        jobs.push({
          target,
          record: entry.record,
          conversation,
          labels: entry.labels,
          page: `/closed/${entry.id}`,
          closedAt: entry.closedAt,
        });
      }
    }
    return jobs;
  }

  /** Starts a read of every agent's transcript, unless one runs. Resolves when it ended. */
  async refresh(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const jobs = this.jobs();
    this.done = 0;
    this.total = jobs.length;
    this.errors = [];
    try {
      const work = async () => {
        for (let job = jobs.pop(); job; job = jobs.pop()) {
          try {
            await this.scan(job);
          } catch (err) {
            const error = `${job.target.label}:${job.record.id}: ${errorMessage(err)}`;
            if (this.errors.length < 5) this.errors.push(error);
          }
          this.done++;
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, work));
    } finally {
      this.running = false;
      this.save();
    }
  }

  /** Reads what the agent's transcripts hold beyond the last read: of each stint, its own part. */
  private async scan(job: Job): Promise<void> {
    const { target, conversation } = job;
    const newest = this.scans.get(keyOf(target, conversation));
    if (
      newest &&
      job.closedAt !== undefined &&
      newest.closedAt === job.closedAt
    )
      return;
    for (const part of await this.chain(conversation, target.ssh)) {
      const key = keyOf(target, part.conversation);
      const on = readsOn(part.conversation.agent);
      const had = on ? this.scans.get(key) : undefined;
      const from = Math.max(had?.reached ?? 0, part.start);
      if (had && from >= part.end) continue;
      const read = await this.read(
        { conversation: part.conversation, own: part },
        from,
        target.ssh,
      );
      if (!read) continue;
      const scan = had ?? { reached: from, fold: emptyFold() };
      foldTurns(scan.fold, read.items);
      scan.reached = read.reached;
      this.scans.set(key, scan);
    }
    const read = this.scans.get(keyOf(target, conversation));
    if (read && job.closedAt !== undefined) read.closedAt = job.closedAt;
  }

  /** The turns that stats.json holds, of the agents that the dashboard lists now. */
  json(prices: Record<string, Price>): StatsJson {
    const jobs = this.jobs();
    const folders = new Set(
      jobs.map((j) => (j.record.cwd ?? "").replace(/\/+$/, "")),
    );
    const index = (list: string[], value: string) => {
      const i = list.indexOf(value);
      return i === -1 ? list.push(value) - 1 : i;
    };
    const agents: StatsAgentJson[] = [];
    const harnesses: string[] = [];
    const models: string[] = [];
    const efforts: string[] = [];
    const turns: TurnRow[] = [];
    const unpriced = new Set<string>();
    // A fork's transcript holds its source's turns too, and a conversation
    // that an agent resumed belongs to both agents: each turn counts once.
    const seen = new Set<string>();
    for (const job of jobs) {
      const { target, record, conversation } = job;
      const agent = agents.length;
      let counted = 0;
      const stints = [
        ...(conversation.earlier ?? []).map((s) => s.conversation),
        conversation,
      ];
      for (const stint of stints) {
        const scan = this.scans.get(keyOf(target, stint));
        for (const turn of scan?.fold.turns ?? []) {
          const same = `${target.id}|${turn.at}|${turn.chars}`;
          if (seen.has(same)) continue;
          seen.add(same);
          const model = turn.model ?? "unknown";
          const price = priceOf(model, prices);
          const cost = costOf(turn, price);
          if (cost === null && turn.model) unpriced.add(model);
          turns.push(
            toRow(
              turn,
              cost,
              agent,
              index(harnesses, stint.agent),
              index(models, model),
              index(efforts, turn.effort ?? "default"),
            ),
          );
          counted++;
        }
      }
      if (counted === 0) continue;
      agents.push({
        id: `${target.label}:${record.id}`,
        machine: target.label,
        name: record.name || record.id,
        project: job.labels.includes("scratch")
          ? "scratch"
          : projectOf(record.cwd ?? "", folders),
        kind:
          record.runner.profile === "meta"
            ? "meta"
            : job.labels.includes("scratch")
              ? "scratch"
              : record.runner.parent
                ? "worker"
                : "agent",
        page: job.page,
      });
    }
    return {
      agents,
      harnesses,
      models,
      efforts,
      turns,
      unpriced: [...unpriced].sort(),
      scan: {
        done: this.done,
        total: this.total,
        running: this.running,
        errors: this.errors,
      },
    };
  }

  /** Answers GET /api/stats. With `refresh`, it also starts a read. */
  respond(req: Request, prices: Record<string, Price>): Response {
    if (new URL(req.url).searchParams.has("refresh")) void this.refresh();
    return Response.json(this.json(prices));
  }
}
