// The stats page's data (BRIEF.org, "Stats"): the turns of every open agent
// and of every agent of the closed list, on every machine that is online.
//
// A read runs one script per transcript on the agent's machine, which
// prints only the lines that the turns need, and the conversation page's
// parsers make the turns of them (src/conversation/stats.ts). stats.json in
// --state-dir keeps each transcript's turns and the byte that the read
// reached, so the next read takes only what an agent wrote since, and
// nothing at all for an agent that closed. GET /api/stats answers with what
// the file holds, and with `refresh` also starts a read, and waits a moment
// for its end: the page asks again until the read ended.

import { readChain } from "../conversation/chain.ts";
import { onMachine } from "../conversation/query.ts";
import {
  type ConversationRef,
  READ_TIMEOUT_MS,
  readsTranscript,
  type Stint,
} from "../conversation/read.ts";
import {
  applyFoldDelta,
  emptyFold,
  foldSeed,
  foldTurns,
  readsOn,
  readTurnItems,
  STATS_VERSION,
  type StatsJobInput,
  type StatsJobResult,
  type StatsSavedSubagent,
  type Turn,
  type TurnFold,
} from "../conversation/stats.ts";
import { listSubagents } from "../conversation/subagents.ts";
import { isMetaProfile } from "../runner/profiles.ts";
import { errorMessage } from "../shared/errors.ts";
import { ROUTINES_WORKSPACE } from "../view/routines.ts";
import {
  type PricesJson,
  projectOf,
  type StatsAgentJson,
  type StatsJson,
  type TurnRow,
  toRow,
} from "../view/stats.ts";
import { closedAddress, conversationAddress } from "../view/view.ts";
import { checkAction, errorResponse } from "./checks.ts";
import type { ClosedList } from "./closed.ts";
import type { Price } from "./config.ts";
import type { Target } from "./machine.ts";
import type { Priced, Prices } from "./prices.ts";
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
  /** The SCAN_VERSION that wrote it. */
  version?: number;
  /** The IDs of the harness's own subagents that the transcript's agent started. Each has a scan of its own. */
  subagents?: string[];
  /**
   * For a subagent's transcript: when it last changed and its size, as the
   * listing found them before the last whole read. One whose size and time
   * are unchanged needs no read; the time alone counts in whole seconds.
   */
  written?: number | null;
  bytes?: number;
}

const SCAN_VERSION = STATS_VERSION;

/** The scan, unless an older version wrote it: then a read starts anew. */
const current = (scan: Scan | undefined) =>
  scan?.version === SCAN_VERSION ? scan : undefined;

/** An agent to read: its machine, its record, and what the dashboard knows about it. */
interface Job {
  target: Target;
  record: RecordView;
  conversation: ConversationRef | null;
  labels: string[];
  /** The path of the agent's page, or empty when it has none. */
  page: string;
  closedAt?: number;
  /** A sub-agent: an agent that another agent started. */
  sub: boolean;
}

/** How many transcripts a read reads at once. */
const AT_ONCE = 4;

/**
 * How long GET /api/stats?refresh waits for its read: a read that ends by
 * then, as one with little new does, answers with its turns at once, and the
 * page need not ask again.
 */
const QUICK_MS = 500;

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

/** What the turn cost, in dollars: the harness's own count, or else its tokens at the model's price. */
export function costOf(
  turn: Pick<Turn, "input" | "cacheRead" | "cacheWrite" | "output"> & {
    cost?: number | null;
  },
  price: Price | null,
): number | null {
  if (typeof turn.cost === "number") return turn.cost;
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
    private readonly prices: Prices,
    /** Reads a transcript's new items. Tests pass a stand-in for each read. */
    private readonly read = readTurnItems,
    private readonly chain = readChain,
    private readonly subagents = listSubagents,
  ) {
    // A scan of an older version counts as it is, without the data that
    // it lacks, until a read of its transcript from the start replaces it:
    // a machine that is offline, or a transcript that is gone, keeps its
    // turns.
    for (const scan of Object.values(saved))
      for (const turn of scan.fold.turns) {
        turn.misses ??= [];
        turn.commands ??= {};
      }
    this.scans = new Map(Object.entries(saved));
  }

  /** What stats.json holds. */
  saved(): Record<string, Scan> {
    return Object.fromEntries(this.scans);
  }

  /**
   * The agents of the machines that are online: the open ones, those of the
   * closed list, and the sub-agents, which the overview hides and the closed
   * list leaves out.
   */
  private jobs(): Job[] {
    const jobs: Job[] = [];
    for (const view of this.store.state().targets) {
      const target = this.targets.find((t) => t.id === view.id);
      if (!target || view.status !== "online") continue;
      // With "Show sub-agents" on, the open sub-agents are among the agents.
      const listed = new Set<string>();
      for (const agent of view.agents) {
        listed.add(agent.record.id);
        jobs.push({
          target,
          record: agent.record,
          conversation: agent.record.conversation ?? null,
          labels: this.store.agentLabels(target.id, agent),
          page: conversationAddress(target.label, agent.record.id),
          sub: agent.record.runner.parent !== null,
        });
      }
      for (const entry of this.closed.ofMachine(target.id)) {
        if (listed.has(entry.record.id)) continue;
        listed.add(entry.record.id);
        jobs.push({
          target,
          record: entry.record,
          conversation: entry.record.conversation ?? null,
          labels: entry.labels,
          page: closedAddress(target.label, entry.record.id),
          closedAt: entry.closedAt,
          sub: entry.record.runner.parent !== null,
        });
      }
      for (const record of this.store.subAgents(target.id)) {
        if (listed.has(record.id)) continue;
        const closed = record.runner.closed;
        jobs.push({
          target,
          record,
          conversation: record.conversation ?? null,
          labels: [],
          page: closed
            ? closedAddress(target.label, record.id)
            : conversationAddress(target.label, record.id),
          ...(closed && { closedAt: closed.at }),
          sub: true,
        });
      }
    }
    return jobs;
  }

  /** Whether `job` is a closed agent whose scan is already complete at SCAN_VERSION. */
  private isDone(job: Job): boolean {
    if (!job.conversation || job.closedAt === undefined) return false;
    const newest = this.scans.get(keyOf(job.target, job.conversation));
    return Boolean(
      newest?.subagents &&
        newest.version === SCAN_VERSION &&
        newest.closedAt === job.closedAt,
    );
  }

  /** Whether any stint of `conversation` has a transcript reader. */
  private readable(conversation: ConversationRef): boolean {
    return (
      readsTranscript({ conversation }) ||
      (conversation.earlier?.some((s) =>
        readsTranscript({ conversation: s.conversation }),
      ) ??
        false)
    );
  }

  /** Builds the compact saved-state input for one job in a remote `stats` batch. */
  private batchInput(
    target: Target,
    conversation: ConversationRef,
  ): StatsJobInput {
    const allStints = [
      ...(conversation.earlier ?? []).map((s) => s.conversation),
      conversation,
    ];
    const stints: StatsJobInput["stints"] = {};
    for (const stint of allStints) {
      const stintId = `${stint.agent}|${stint.value}`;
      const key = keyOf(target, stint);
      const saved = this.scans.get(key);
      const cur = current(saved);
      const entry: StatsJobInput["stints"][string] = {};
      if (cur && readsOn(stint.agent)) {
        entry.scan = {
          reached: cur.reached,
          version: cur.version ?? SCAN_VERSION,
          seed: foldSeed(cur.fold),
        };
      }
      if (saved?.subagents?.length) {
        const subs: Record<string, StatsSavedSubagent> = {};
        for (const id of saved.subagents) {
          const subCur = current(this.scans.get(`${key}|${id}`));
          if (!subCur) continue;
          subs[id] = {
            reached: subCur.reached,
            version: subCur.version ?? SCAN_VERSION,
            seed: foldSeed(subCur.fold),
            ...(subCur.written !== undefined && { written: subCur.written }),
            ...(subCur.bytes !== undefined && { bytes: subCur.bytes }),
          };
        }
        if (Object.keys(subs).length) entry.subagents = subs;
      }
      if (entry.scan || entry.subagents) stints[stintId] = entry;
    }
    return { conversation, stints };
  }

  /** Applies one job's answer from a remote `stats` batch onto `this.scans`. */
  private applyBatchResult(job: Job, res: StatsJobResult): void {
    const { target, conversation } = job;
    if (!conversation) return;
    if (!res.ok) {
      const error = `${target.label}:${job.record.id}: ${res.error}`;
      if (this.errors.length < 5) this.errors.push(error);
      return;
    }
    let complete = res.complete;
    for (const stint of res.stints) {
      const key = `${target.id}|${stint.stintId}`;
      const on = readsOn(stint.agent);
      const had = on ? current(this.scans.get(key)) : undefined;
      if (stint.readAttempted) {
        const read = stint.delta;
        if (!read || read.reached < read.end) complete = false;
        if (!read) continue;
        // A read from the start replaces a scan, such as one of an older
        // version, only once it reached the end.
        if (!had && this.scans.has(key) && read.reached < read.end) {
          complete = false;
          continue;
        }
        const subagents = this.scans.get(key)?.subagents;
        const scan = had ?? {
          reached: stint.from,
          fold: emptyFold(),
          version: read.version,
          ...(subagents && { subagents }),
        };
        applyFoldDelta(scan.fold, read);
        scan.reached = read.reached;
        scan.version = read.version;
        this.scans.set(key, scan);
      }
      const scan = this.scans.get(key);
      if (!scan || stint.subIds === null) {
        complete = false;
        continue;
      }
      scan.subagents = [
        ...new Set([...(scan.subagents ?? []), ...stint.subIds]),
      ];
      for (const sub of stint.subDeltas) {
        const subKey = `${key}|${sub.id}`;
        const hadSub = this.scans.get(subKey);
        const onSub = on ? current(hadSub) : undefined;
        if (!onSub && hadSub && !sub.done) continue;
        const next = onSub ?? {
          reached: 0,
          fold: emptyFold(),
          version: sub.delta.version,
        };
        applyFoldDelta(next.fold, sub.delta);
        next.reached = sub.delta.reached;
        next.version = sub.delta.version;
        if (sub.done) {
          next.written = sub.written;
          next.bytes = sub.bytes;
        }
        this.scans.set(subKey, next);
      }
    }
    const read = this.scans.get(keyOf(target, conversation));
    if (read && complete && job.closedAt !== undefined)
      read.closedAt = job.closedAt;
  }

  /** Scans `jobs` locally or over SSH fallback with up to `AT_ONCE` concurrent reads. */
  private async scanPool(jobs: Job[]): Promise<void> {
    const queue = [...jobs];
    const work = async () => {
      for (let job = queue.pop(); job; job = queue.pop()) {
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
  }

  /** Starts a read of every agent's transcript, unless one runs. Resolves when it ended. */
  async refresh(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const jobs = this.jobs().filter((j) => j.conversation !== null);
    this.done = 0;
    this.total = jobs.length;
    this.errors = [];
    try {
      const localJobs: Job[] = [];
      const remoteByTarget = new Map<string, { target: Target; jobs: Job[] }>();
      for (const job of jobs) {
        if (job.target.ssh === null) {
          localJobs.push(job);
        } else {
          let group = remoteByTarget.get(job.target.id);
          if (!group) {
            group = { target: job.target, jobs: [] };
            remoteByTarget.set(job.target.id, group);
          }
          group.jobs.push(job);
        }
      }
      const runRemote = async (target: Target, targetJobs: Job[]) => {
        const pending: Job[] = [];
        for (const job of targetJobs) {
          if (
            this.isDone(job) ||
            !job.conversation ||
            !this.readable(job.conversation)
          ) {
            this.done++;
          } else {
            pending.push(job);
          }
        }
        if (!pending.length) return;
        const inputs = pending.map((job) =>
          this.batchInput(target, job.conversation as ConversationRef),
        );
        let results: StatsJobResult[] | null;
        try {
          results = await onMachine<StatsJobResult[] | null>(
            target.ssh,
            "stats",
            inputs,
            async () => null,
            undefined,
            READ_TIMEOUT_MS * pending.length,
          );
        } catch (err) {
          const error = `${target.label}: ${errorMessage(err)}`;
          if (this.errors.length < 5) this.errors.push(error);
          this.done += pending.length;
          return;
        }
        if (results === null) {
          // Older ama without the stats query: fall back to per-job remote reads.
          await this.scanPool(pending);
          return;
        }
        pending.forEach((job, i) => {
          const res = results[i];
          if (res) this.applyBatchResult(job, res);
          this.done++;
        });
      };
      await Promise.all([
        this.scanPool(localJobs),
        ...[...remoteByTarget.values()].map(({ target, jobs: list }) =>
          runRemote(target, list),
        ),
      ]);
    } finally {
      this.running = false;
      this.save();
    }
  }

  /**
   * Reads what the agent's transcripts hold beyond the last read: of each
   * stint, its own part, and the transcripts of the subagents that the stint
   * started. Used for this machine and as fallback for an older remote ama.
   */
  private async scan(job: Job): Promise<void> {
    const { target, conversation } = job;
    if (!conversation || this.isDone(job)) return;
    const parts = await this.chain(conversation, target.ssh);
    // Whether every read reached its transcript's end: only then is a
    // closed agent read for good.
    let complete = true;
    for (const part of parts) {
      const key = keyOf(target, part.conversation);
      const on = readsOn(part.conversation.agent);
      const had = on ? current(this.scans.get(key)) : undefined;
      const from = Math.max(had?.reached ?? 0, part.start);
      if (!had || from < part.end) {
        const read = await this.read(
          { conversation: part.conversation, own: part },
          from,
          target.ssh,
        );
        if (!read || read.reached < read.end) complete = false;
        if (!read) continue;
        // A read from the start replaces a scan, such as one of an older
        // version, only once it reached the end.
        if (!had && this.scans.has(key) && read.reached < read.end) continue;
        // A scan read anew keeps the subagents that the old one counted.
        const subagents = this.scans.get(key)?.subagents;
        const scan = had ?? {
          reached: from,
          fold: emptyFold(),
          version: SCAN_VERSION,
          ...(subagents && { subagents }),
        };
        foldTurns(scan.fold, read.lines);
        scan.reached = read.reached;
        this.scans.set(key, scan);
      }
      // Each stint's subagents, also an earlier stint's: a subagent can
      // grow after its stint's last read. An unchanged one is not read.
      if (!(await this.scanSubagents(target, part.conversation, key)))
        complete = false;
    }
    const read = this.scans.get(keyOf(target, conversation));
    if (read && complete && job.closedAt !== undefined)
      read.closedAt = job.closedAt;
  }

  /**
   * Reads the transcripts of the harness's own subagents of a conversation,
   * each as far as it changed since the last read. A subagent can write
   * while its agent's transcript stands still. Says whether every read
   * reached its transcript's end.
   */
  private async scanSubagents(
    target: Target,
    conversation: Stint["conversation"],
    key: string,
  ): Promise<boolean> {
    const scan = this.scans.get(key);
    if (!scan) return false;
    let complete = true;
    const subagents = await this.subagents({ conversation }, target.ssh);
    // A subagent that the listing no longer finds, as when its transcript
    // is gone, keeps its saved scan and its counted turns.
    scan.subagents = [
      ...new Set([...(scan.subagents ?? []), ...subagents.map((s) => s.id)]),
    ];
    for (const { id, lastWrite, bytes } of subagents) {
      const subKey = `${key}|${id}`;
      const had = this.scans.get(subKey);
      if (
        had?.version === SCAN_VERSION &&
        had.written === lastWrite &&
        had.bytes === bytes
      )
        continue;
      const on = readsOn(conversation.agent) ? current(had) : undefined;
      const read = await this.read(
        { conversation, subagent: id },
        on?.reached ?? 0,
        target.ssh,
      );
      const done = read !== null && read.reached >= read.end;
      if (!done) complete = false;
      if (!read || (!on && had && !done)) continue;
      const next = on ?? {
        reached: 0,
        fold: emptyFold(),
        version: SCAN_VERSION,
      };
      foldTurns(next.fold, read.lines, true);
      next.reached = read.reached;
      // A read that stopped before the end goes on at the next refresh.
      if (done) {
        next.written = lastWrite;
        next.bytes = bytes;
      }
      this.scans.set(subKey, next);
    }
    return complete;
  }

  /** The turns that stats.json holds, of the agents that the dashboard lists now. */
  json(own: Record<string, Price>): StatsJson {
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
    /** Each model's price, and the models whose turns bring the harness's own cost. */
    const priced: Record<string, Priced> = {};
    const harnessCost = new Set<string>();
    // A fork's transcript holds its source's turns too, and a conversation
    // that an agent resumed belongs to both agents: each turn counts once.
    const seen = new Set<string>();
    for (const job of jobs) {
      const { target, record, conversation } = job;
      const agent = agents.length;
      let earliestTurn: number | null = null;
      let latestTurnAt = -1;
      let lastModel: string | null = null;
      let lastEffort: string | null = null;
      const stints = conversation
        ? [
            ...(conversation.earlier ?? []).map((s) => s.conversation),
            conversation,
          ]
        : [];
      const count = (turn: Turn, harness: string, sub: 0 | 1 | 2) => {
        const same = `${target.id}|${turn.at}|${turn.chars}`;
        if (seen.has(same)) return;
        seen.add(same);
        if (sub !== 2) {
          if (earliestTurn === null || turn.at < earliestTurn)
            earliestTurn = turn.at;
          if (turn.at >= latestTurnAt) {
            latestTurnAt = turn.at;
            if (turn.model) lastModel = turn.model;
            if (turn.effort) lastEffort = turn.effort;
          }
        }
        const model = turn.model ?? "unknown";
        const price = this.prices.of(model, own);
        if (price) priced[model] = price;
        if (turn.cost !== null) harnessCost.add(model);
        const cost = costOf(turn, price);
        if (cost === null && turn.model) unpriced.add(model);
        turns.push(
          toRow(
            turn,
            cost,
            (model) => this.prices.of(model, own),
            agent,
            index(harnesses, harness),
            index(models, model),
            index(efforts, turn.effort ?? "default"),
            sub,
          ),
        );
      };
      for (const stint of stints) {
        const key = keyOf(target, stint);
        const scan = this.scans.get(key);
        for (const turn of scan?.fold.turns ?? [])
          count(turn, stint.agent, job.sub ? 1 : 0);
        for (const id of scan?.subagents ?? []) {
          for (const turn of this.scans.get(`${key}|${id}`)?.fold.turns ?? [])
            count(turn, stint.agent, 2);
        }
      }
      const knownStart = [record.createdAt, earliestTurn].filter(
        (t): t is number => typeof t === "number" && t > 0,
      );
      const createdAt = knownStart.length
        ? Math.min(...knownStart)
        : (record.runner.run?.startedAt ?? null);
      agents.push({
        id: `${target.label}:${record.id}`,
        machine: target.label,
        name: record.name || record.id,
        project: job.labels.includes("scratch")
          ? "scratch"
          : projectOf(record.cwd ?? "", folders),
        kind: job.sub
          ? "worker"
          : record.runner.routine
            ? "routine"
            : record.workspaceId === ROUTINES_WORKSPACE
              ? "keeper"
              : isMetaProfile(record.runner.profile)
                ? "meta"
                : job.labels.includes("scratch")
                  ? "scratch"
                  : "agent",
        parent:
          record.runner.parent !== null
            ? `${target.label}:${record.runner.parent}`
            : null,
        page: job.page,
        harness: record.harness ?? conversation?.agent ?? "unknown",
        model: lastModel ?? record.runner.model ?? "unknown",
        effort: lastEffort ?? record.runner.effort ?? "default",
        createdAt,
        closedAt: job.closedAt ?? null,
        status: job.closedAt !== undefined ? null : (record.status ?? "idle"),
      });
    }
    return {
      agents,
      harnesses,
      models,
      efforts,
      turns,
      unpriced: [...unpriced].sort(),
      prices: {
        source: this.prices.fetched?.source ?? null,
        fetchedAt: this.prices.fetched?.fetchedAt ?? null,
        of: priced,
        counted: [...harnessCost].sort(),
      },
      scan: {
        done: this.done,
        total: this.total,
        running: this.running,
        errors: this.errors,
      },
    };
  }

  /** Answers GET /api/stats. With `refresh`, it also starts a read, and waits QUICK_MS for its end. */
  async respond(req: Request, own: Record<string, Price>): Promise<Response> {
    if (new URL(req.url).searchParams.has("refresh")) {
      await Promise.race([this.refresh(), Bun.sleep(QUICK_MS)]);
    }
    return Response.json(this.json(own));
  }

  /**
   * Answers /api/stats/prices with the price of each model that the stats
   * count. A POST fetches the public price list first.
   */
  async respondPrices(
    req: Request,
    own: Record<string, Price>,
  ): Promise<Response> {
    if (req.method === "POST") {
      const refused = checkAction(req);
      if (refused) return refused;
      try {
        await this.prices.fetch();
      } catch (err) {
        return errorResponse(
          502,
          `Could not fetch the prices: ${errorMessage(err)}`,
        );
      }
    } else if (req.method !== "GET") {
      return errorResponse(405, "Method not allowed");
    }
    const { models, prices, unpriced } = this.json(own);
    const json: PricesJson = {
      source: prices.source,
      fetchedAt: prices.fetchedAt,
      listed: Object.keys(this.prices.fetched?.prices ?? {}).length,
      models: models
        .filter((model) => model !== "unknown")
        .map((model) => ({
          model,
          price: prices.of[model] ?? null,
          counted: prices.counted.includes(model),
        })),
      unpriced,
    };
    return Response.json(json);
  }
}
