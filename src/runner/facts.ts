// Derives each open agent's transcript facts on the machine where it runs
// (DATA-FEED.org, "Facts derived on the machine"): the time of its newest real
// message, the model and effort when its record lacks them, and the task list
// and background tasks of a Claude or Antigravity agent.
//
// Reads run locally (ssh = null) with a bound on reads at once across agents
// and at most one read per agent at a time. While an agent works, polls stat
// the transcript file directly in Node and skip the read when nothing changed.
// Kept task lines stay in memory across turns (up to MAX_KEPT_BYTES) so each
// poll greps only new bytes and idle agents with a running monitor can re-fold
// their kept lines against the clock without touching the disk.

import type { Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  readLastActivity,
  type Agent as TranscriptAgent,
} from "../ai/transcript.ts";
import { type ModelSetting, readModel } from "../conversation/model.ts";
import {
  type ConversationRef,
  parseLines,
  readTasks,
  type Ssh,
  type TaskLines,
} from "../conversation/read.ts";
import { foldTasks, TASK_AGENTS, type Tasks } from "../conversation/tasks.ts";
import { errorMessage } from "../shared/errors.ts";
import { canonical } from "../view/table.ts";
import type { AgentRecord } from "./record.ts";

export interface AgentFacts {
  /** ISO time of the newest real message, or null. */
  lastActivity: string | null;
  /** The model and effort that the transcript names last. */
  model: ModelSetting;
  /** A Claude or Antigravity agent's tasks, or null for other harnesses or no transcript. */
  tasks: Tasks | null;
}

export interface FactsOptions {
  /** Stand-in for readLastActivity. */
  readLastActivity?: (
    agent: TranscriptAgent,
    ssh: Ssh,
  ) => Promise<string | null>;
  /** Stand-in for readModel. */
  readModel?: (agent: TranscriptAgent, ssh: Ssh) => Promise<ModelSetting>;
  /** Stand-in for readTasks. */
  readTasks?: (
    agent: TranscriptAgent,
    ssh: Ssh,
    kept?: TaskLines,
  ) => Promise<{ tasks: Tasks; kept: TaskLines } | null>;
  /**
   * Stand-in for the transcript change check: returns a fingerprint of the
   * transcript file (or null when none exists). Working polls read only when
   * this differs from the fingerprint captured before the last read.
   */
  transcriptStamp?: (
    record: AgentRecord,
  ) => Promise<string | null> | string | null;
  /** Clock in ms since the epoch for monitor expiry (default: Date.now). */
  now?: () => number;
  /** Working poll and monitor expiry interval in ms (default: 10 s). */
  pollMs?: number;
  /** Delay after a turn ends before the settle read in ms (default: 3 s). */
  settleMs?: number;
  /** Maximum concurrent reads across agents (default: 4). */
  readsAtOnce?: number;
}

export interface FactsTracker {
  update(record: AgentRecord): void;
  remove(id: string): void;
  /**
   * Resolves once every agent named by `update()` so far has finished its
   * first read, failed its first read, or been removed.
   */
  firstReads(): Promise<void>;
  stop(): void;
}

const DEFAULT_POLL_MS = 10_000;
const DEFAULT_SETTLE_MS = 3_000;
const DEFAULT_READS_AT_ONCE = 4;

// lessismore: kept task lines are dropped once they pass 1 MB, so the next read
// greps the transcript from byte 0 again. Revisit if long sessions hit this cap
// often enough to show up in CPU load.
const MAX_KEPT_BYTES = 1_048_576;

const NO_MODEL: ModelSetting = { model: null, effort: null };

const DEFAULT_DIRS: Record<string, string> = {
  claude: ".claude",
  codex: ".codex",
  pi: ".pi/agent",
  grok: ".grok",
  antigravity: ".gemini",
};

interface Entry {
  record: AgentRecord;
  conversation: string | null;
  seq: number;
  /** Resolved local transcript path, cached to avoid directory scans on polls. */
  cachedPath: string | null;
  /** Transcript fingerprint taken before the last successful read started. */
  stamp: string | null;
  /** Incremental task lines kept across turns, within MAX_KEPT_BYTES. */
  kept: TaskLines | undefined;
  /** Last derived facts, kept for monitor refolds and error fallback. */
  facts: AgentFacts | null;
  /** canonical() of the last facts handed to onFacts, or null before the first report. */
  reported: string | null;
  reading: boolean;
  queued: boolean;
  /** A change arrived while a read was in flight, so run exactly one more look after it. */
  again: boolean;
  /** Resolves once the agent's first read succeeds, fails, or the agent is removed. */
  firstRead: PromiseWithResolvers<void>;
  settleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Tracks open agents' records and calls `onFacts` after the first read of each
 * agent and whenever its derived facts change.
 */
export function trackFacts(
  onFacts: (id: string, facts: AgentFacts) => void,
  options: FactsOptions = {},
): FactsTracker {
  const readers = {
    lastActivity: options.readLastActivity ?? readLastActivity,
    model: options.readModel ?? readModel,
    tasks: options.readTasks ?? readTasks,
  };
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  const readsAtOnce = Math.max(1, options.readsAtOnce ?? DEFAULT_READS_AT_ONCE);

  const entries = new Map<string, Entry>();
  const queue: Entry[] = [];
  let inFlight = 0;
  let stopped = false;
  let polling = false;

  function clearSettle(entry: Entry): void {
    if (entry.settleTimer !== null) {
      clearTimeout(entry.settleTimer);
      entry.settleTimer = null;
    }
  }

  function scheduleSettle(entry: Entry): void {
    clearSettle(entry);
    const id = entry.record.id;
    entry.settleTimer = setTimeout(() => {
      entry.settleTimer = null;
      if (stopped || entries.get(id) !== entry) return;
      scheduleRead(entry);
    }, settleMs);
  }

  function scheduleRead(entry: Entry): void {
    if (stopped) return;
    if (entry.reading) {
      entry.again = true;
      return;
    }
    if (entry.queued) return;
    entry.queued = true;
    queue.push(entry);
    pump();
  }

  function emitIfChanged(entry: Entry, facts: AgentFacts): void {
    const text = canonical(facts);
    entry.facts = facts;
    if (text === entry.reported) return;
    entry.reported = text;
    onFacts(entry.record.id, facts);
  }

  async function stampOf(entry: Entry): Promise<string | null> {
    if (options.transcriptStamp) {
      return await options.transcriptStamp(entry.record);
    }
    const found = await localStamp(entry.record.conversation, entry.cachedPath);
    entry.cachedPath = found?.path ?? null;
    return found?.stamp ?? null;
  }

  function pump(): void {
    if (stopped) return;
    while (inFlight < readsAtOnce) {
      const entry = queue.shift();
      if (!entry) return;
      entry.queued = false;
      if (entries.get(entry.record.id) !== entry) continue;
      entry.reading = true;
      inFlight++;
      void runRead(entry);
    }
  }

  async function runRead(entry: Entry): Promise<void> {
    const record = entry.record;
    const id = record.id;
    const startedConv = entry.conversation;
    const stale = () =>
      stopped ||
      entries.get(id) !== entry ||
      entry.conversation !== startedConv;
    let facts: AgentFacts | null = null;
    try {
      // Take the stamp before reading so a write during the read still differs
      // on the next working poll.
      const stamp = await stampOf(entry);
      if (stale()) return;

      const agent = asAgent(record);
      const needsModel = !(record.model && record.effort);
      const hasTasks = TASK_AGENTS.includes(taskFormat(record));
      // A read takes the kept lines, so after a failed one the next read starts over.
      const kept = hasTasks ? entry.kept : undefined;
      if (hasTasks) entry.kept = undefined;

      const [lastActivity, model, found] = await Promise.all([
        readers.lastActivity(agent, null),
        needsModel ? readers.model(agent, null) : NO_MODEL,
        hasTasks ? readers.tasks(agent, null, kept) : null,
      ]);
      if (stale()) return;

      entry.stamp = stamp;
      if (
        hasTasks &&
        found &&
        Buffer.byteLength(found.kept.text) <= MAX_KEPT_BYTES
      ) {
        entry.kept = found.kept;
      } else {
        entry.kept = undefined;
      }
      facts = {
        lastActivity,
        model,
        tasks: hasTasks ? (found?.tasks ?? null) : null,
      };
    } catch (err) {
      console.error(
        `reading the transcript of ${id} failed: ${oneLine(errorMessage(err))}`,
      );
    } finally {
      entry.reading = false;
      inFlight--;
      const current = !stale();
      try {
        if (facts && current) emitIfChanged(entry, facts);
      } finally {
        if (current) entry.firstRead.resolve();
        if (!stopped && entries.get(id) === entry && entry.again) {
          entry.again = false;
          scheduleRead(entry);
        }
        pump();
      }
    }
  }

  async function poll(): Promise<void> {
    if (stopped || polling) return;
    polling = true;
    try {
      for (const entry of [...entries.values()]) {
        if (stopped) return;
        const id = entry.record.id;
        if (entries.get(id) !== entry || entry.reading || entry.queued) {
          continue;
        }
        const startedConv = entry.conversation;
        if (isWorking(entry.record.activity)) {
          let stamp: string | null;
          try {
            stamp = await stampOf(entry);
          } catch (err) {
            console.error(
              `checking the transcript of ${id} failed: ${oneLine(errorMessage(err))}`,
            );
            continue;
          }
          if (
            stopped ||
            entries.get(id) !== entry ||
            entry.reading ||
            entry.queued ||
            entry.conversation !== startedConv
          ) {
            continue;
          }
          if (stamp !== entry.stamp) {
            scheduleRead(entry);
            continue;
          }
        }
        // A running monitor expires by the clock even when the agent is idle or
        // its transcript did not grow.
        if (
          entry.facts?.tasks?.background.some((b) => b.status === "running") &&
          entry.kept?.text
        ) {
          const format = taskFormat(entry.record);
          if (TASK_AGENTS.includes(format)) {
            const tasks = foldTasks(parseLines(entry.kept.text, format), now());
            emitIfChanged(entry, { ...entry.facts, tasks });
          }
        }
      }
    } finally {
      polling = false;
    }
  }

  const pollTimer = setInterval(() => {
    void poll();
  }, pollMs);

  return {
    update(record: AgentRecord): void {
      if (stopped) return;
      const existing = entries.get(record.id);
      const nextConv = conversationKey(record);
      if (!existing) {
        const entry: Entry = {
          record,
          conversation: nextConv,
          seq: record.seq,
          cachedPath: null,
          stamp: null,
          kept: undefined,
          facts: null,
          reported: null,
          reading: false,
          queued: false,
          again: false,
          firstRead: Promise.withResolvers<void>(),
          settleTimer: null,
        };
        entries.set(record.id, entry);
        scheduleRead(entry);
        return;
      }

      const prevWorking = isWorking(existing.record.activity);
      const nextWorking = isWorking(record.activity);
      const convChanged = nextConv !== existing.conversation;
      const seqChanged = record.seq !== existing.seq;

      existing.record = record;
      existing.conversation = nextConv;
      existing.seq = record.seq;

      if (convChanged) {
        existing.kept = undefined;
        existing.cachedPath = null;
        existing.stamp = null;
        clearSettle(existing);
      } else if (seqChanged) {
        // Re-resolve on seq changes so a Codex rollout rotation is picked up.
        existing.cachedPath = null;
      }

      if (nextWorking) {
        clearSettle(existing);
      } else if (prevWorking) {
        scheduleSettle(existing);
      }

      if (convChanged || seqChanged) {
        scheduleRead(existing);
      }
    },

    remove(id: string): void {
      const entry = entries.get(id);
      if (!entry) return;
      clearSettle(entry);
      entries.delete(id);
      entry.firstRead.resolve();
    },

    firstReads(): Promise<void> {
      return Promise.all(
        [...entries.values()].map((entry) => entry.firstRead.promise),
      ).then(() => undefined);
    },

    stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(pollTimer);
      for (const entry of entries.values()) {
        clearSettle(entry);
        entry.firstRead.resolve();
      }
      entries.clear();
      queue.length = 0;
    },
  };
}

function isWorking(activity: AgentRecord["activity"]): boolean {
  return activity === "working" || activity === "starting";
}

function taskFormat(record: AgentRecord): string {
  return record.conversation?.agent ?? record.harness;
}

function conversationKey(record: AgentRecord): string | null {
  const c = record.conversation;
  return c ? `${c.agent}\0${c.kind}\0${c.value}\0${c.configDir}` : null;
}

function asAgent(record: AgentRecord): TranscriptAgent {
  return {
    id: record.id,
    harness: record.harness,
    conversation: record.conversation,
    cwd: record.cwd,
    status:
      record.requests.length > 0
        ? "blocked"
        : isWorking(record.activity)
          ? "working"
          : "idle",
  };
}

function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, " ");
}

/**
 * Resolves and stats an agent's local transcript without spawning a shell.
 * When `cachedPath` still exists, this is a single stat syscall; otherwise it
 * resolves the newest file using the same layout as `transcriptPaths` in
 * src/conversation/read.ts.
 */
async function localStamp(
  session: ConversationRef | null,
  cachedPath: string | null,
): Promise<{ path: string; stamp: string } | null> {
  if (!session) return null;
  if (session.kind === "path") {
    if (!session.value.startsWith("/") || !session.value.endsWith(".jsonl")) {
      return null;
    }
    const info = await statFile(session.value);
    return info
      ? { path: session.value, stamp: formatStamp(session.value, info) }
      : null;
  }
  if (!session.value || session.value.includes("/")) return null;

  if (cachedPath) {
    const info = await statFile(cachedPath);
    if (info) return { path: cachedPath, stamp: formatStamp(cachedPath, info) };
  }

  const folder = configDirOf(session);
  const id = session.value;
  switch (session.agent) {
    case "claude": {
      const projects = join(folder, "projects");
      const dirs = await listDir(projects);
      return newestByMtime(dirs.map((d) => join(projects, d, `${id}.jsonl`)));
    }
    case "antigravity": {
      const rel = join(
        "brain",
        id,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      );
      return newestByMtime([
        join(folder, rel),
        join(folder, "antigravity-cli", rel),
      ]);
    }
    case "grok": {
      const sessions = join(folder, "sessions");
      const dirs = await listDir(sessions);
      return newestByMtime(
        dirs.map((d) => join(sessions, d, id, "updates.jsonl")),
      );
    }
    case "pi": {
      const sessions = join(folder, "sessions");
      const dirs = await listDir(sessions);
      const suffix = `_${id}.jsonl`;
      const candidates: string[] = [];
      for (const d of dirs) {
        const dir = join(sessions, d);
        for (const name of await listDir(dir)) {
          if (name.endsWith(suffix)) candidates.push(join(dir, name));
        }
      }
      return newestByMtime(candidates);
    }
    case "codex":
      return newestCodexRollout(folder, id);
    default:
      return null;
  }
}

function configDirOf(session: ConversationRef): string {
  if (session.configDir?.startsWith("/")) return session.configDir;
  const rel = DEFAULT_DIRS[session.agent];
  return rel ? join(homedir(), rel) : homedir();
}

function formatStamp(path: string, info: Stats): string {
  return `${path}\0${info.ino}:${info.size}:${info.mtimeMs}`;
}

async function statFile(path: string): Promise<Stats | null> {
  try {
    const info = await stat(path);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function newestByMtime(
  paths: string[],
): Promise<{ path: string; stamp: string } | null> {
  let best: { path: string; info: Stats } | null = null;
  const results = await Promise.all(
    paths.map(async (path) => ({ path, info: await statFile(path) })),
  );
  for (const { path, info } of results) {
    if (!info) continue;
    if (!best || info.mtimeMs > best.info.mtimeMs) best = { path, info };
  }
  return best
    ? { path: best.path, stamp: formatStamp(best.path, best.info) }
    : null;
}

/** Matches Codex's `newest(paths, true)`: greatest rollout basename wins. */
async function newestCodexRollout(
  folder: string,
  id: string,
): Promise<{ path: string; stamp: string } | null> {
  const exact = `-${id}.jsonl`;
  const suffixed = `-${id}_`;
  const matches = (name: string) =>
    name.startsWith("rollout-") &&
    (name.endsWith(exact) ||
      (name.endsWith(".jsonl") && name.includes(suffixed, "rollout-".length)));

  const hits: { name: string; path: string }[] = [];
  const collect = async (dir: string) => {
    for (const name of await listDir(dir)) {
      if (matches(name)) hits.push({ name, path: join(dir, name) });
    }
  };

  await collect(join(folder, "archived_sessions"));
  const sessions = join(folder, "sessions");
  for (const y of await listDir(sessions)) {
    const yDir = join(sessions, y);
    for (const m of await listDir(yDir)) {
      const mDir = join(yDir, m);
      for (const d of await listDir(mDir)) {
        await collect(join(mDir, d));
      }
    }
  }

  hits.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  for (const { path } of hits) {
    const info = await statFile(path);
    if (info) return { path, stamp: formatStamp(path, info) };
  }
  return null;
}
