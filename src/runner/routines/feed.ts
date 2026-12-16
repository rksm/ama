// The machine's side of the feed's `routines` table (DATA-FEED.org,
// "Routines"): reads each routine's slim indicator row (RoutineRow) and
// removed routines, and watches the routines repo and state folder with
// cheap file stats so idle minutes run no git commands and send nothing.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { QuotaSnapshot } from "../../view/quota.ts";
import {
  type CheckLine,
  type LogEntry,
  type RemovedRoutine,
  type RoutineEvent,
  type RoutineFeedRow,
  type RoutineRow,
  recentEvents,
  removedFeedKey,
  routineApprover,
} from "../../view/routines.ts";
import { configFile, type Env, quotaFile } from "../paths.ts";
import { machineApprover } from "./change.ts";
import {
  atHead,
  filesAtHead,
  LISTEN,
  MEMORY,
  OLD_TRIGGER,
  ROUTINE_FILE,
  readSandbox,
  repoDir,
  routineOf,
  routineWorkspace,
  SANDBOX_FILE,
  TRIGGER,
  withOldTrigger,
} from "./files.ts";
import { git } from "./git.ts";
import { listRemoved, markText, readMove } from "./moves.ts";
import { ACTIONS, type ActionLine, foldActions, isUnknown } from "./once.ts";
import { machineZone } from "./schedule.ts";
import {
  CHANGES,
  CHECKS,
  EVENTS,
  LOG,
  RECORD,
  REMOVED,
  RUNS,
  readChanges,
  readLines,
  readRoutineRecord,
  readRuns,
  routinesStateDir,
} from "./store.ts";
import { type Machine, routineContext, routineNames } from "./tick.ts";
import {
  dollarsOf,
  machineSnapshot,
  USAGE as USAGE_FILE,
  type UsageLine,
} from "./usage.ts";

const WEEK = 7 * 24 * 60 * 60_000;

/** How often the feed stats routine files by default (ms). */
const DEFAULT_ROUTINES_LOOK_MS = 2_000;

export function routinesLookMs(env: Env): number {
  const custom = Number(env.AMA_ROUTINES_LOOK_MS);
  if (Number.isFinite(custom) && custom > 0) return custom;
  const watch = Number(env.AMA_WATCH_MS);
  if (Number.isFinite(watch) && watch > 0) return watch;
  return DEFAULT_ROUTINES_LOOK_MS;
}

/**
 * Reads one routine's slim indicator row at `now`, plus `expiresAt`: the
 * earliest timestamp at which a check, run, or usage entry currently inside
 * the 7-day window will age out (or null when none are inside it).
 */
export async function readRoutineRow(
  m: Machine,
  name: string,
  now: number,
  snapshot: QuotaSnapshot | null,
): Promise<{ row: RoutineRow; expiresAt: number | null }> {
  const ctx = routineContext(m, name);
  const [
    head,
    sandbox,
    changedOut,
    record,
    checks,
    events,
    runs,
    log,
    memory,
    changes,
    actions,
    usage,
    move,
    scripts,
  ] = await Promise.all([
    atHead(m.repo, join(name, ROUTINE_FILE), m.env),
    readSandbox(m.repo, name, m.env),
    git(
      m.repo,
      [
        "status",
        "--porcelain",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        "--",
        name,
        SANDBOX_FILE,
      ],
      m.env,
    ).catch(() => ""),
    readRoutineRecord(ctx.state),
    readLines<CheckLine>(ctx.state, CHECKS, 200),
    readLines<RoutineEvent>(ctx.state, EVENTS, 200),
    readRuns(ctx.state, 20),
    readLines<LogEntry>(ctx.state, LOG, 200),
    atHead(m.repo, join(name, MEMORY), m.env),
    readChanges(ctx.state, 5),
    readLines<ActionLine>(ctx.state, ACTIONS),
    readLines<UsageLine>(ctx.state, USAGE_FILE),
    readMove(ctx.state).catch(() => null),
    filesAtHead(m.repo, name, [TRIGGER, LISTEN, OLD_TRIGGER], m.env),
  ]);

  const read = withOldTrigger(routineOf(head), scripts.includes(OLD_TRIGGER));
  const triggered =
    scripts.includes(TRIGGER) ||
    scripts.includes(LISTEN) ||
    Boolean(read.settings?.gate.triage);
  const open =
    record?.openRun == null
      ? undefined
      : runs.find((r) => r.n === record.openRun);
  const unknown = Object.values(foldActions(actions)).filter(
    (a) => isUnknown(a) && a.run !== record?.openRun,
  );
  const askingChanges = changes.filter((c) => c.state === "asks");
  const cutoff = now - WEEK;

  let fresh = 0;
  let passed = 0;
  let dropped = 0;
  let earliest: number | null = null;
  const track = (at: number) => {
    if (at > cutoff && (earliest === null || at < earliest)) earliest = at;
  };
  for (const c of checks) {
    if (c.at <= cutoff) continue;
    track(c.at);
    fresh += c.events - c.seen;
    passed += c.passed;
    dropped += sum(Object.values(c.dropped)) + sum(Object.values(c.triaged));
  }
  let runsInWeek = 0;
  for (const run of runs) {
    if (run.startedAt > cutoff) {
      track(run.startedAt);
      runsInWeek++;
    }
  }
  const weekUsage = usage.filter((line) => line.at > cutoff);
  for (const line of weekUsage) track(line.at);
  const week = dollarsOf(weekUsage, snapshot);

  // Match routineView's recentEvents() so lastActivity matches routineRowFromView identically.
  const recent = recentEvents(
    events,
    runs.map((run) => ({
      ...run,
      events: run.events.map(({ line: _, ...e }) => e),
    })),
    record && {
      ...record,
      waiting: record.waiting.map(({ line: _, ...e }) => e),
      pending: record.pending.map(({ line: _, ...e }) => e),
    },
  );
  const lastActivity = Math.max(
    0,
    ...runs.flatMap((run) => [run.startedAt, run.endedAt ?? 0]),
    ...recent.map((e) => e.at),
    ...(record?.waiting ?? []).map((e) => e.at),
    ...(record?.pending ?? []).map((e) => e.at),
    ...log.map((e) => e.at),
  );
  const readUntil = record?.readUntil ?? Infinity;
  const unread = log.filter(
    (e) =>
      e.kind === "run" &&
      (e.verdict === "done" || e.verdict === "failed") &&
      e.at > readUntil,
  ).length;

  const row: RoutineRow = {
    name,
    folder: ctx.folder,
    workspace: routineWorkspace(head),
    error: move ? markText(move) : (read.error ?? sandbox.error),
    changed: changedOut
      .split("\0")
      .filter(Boolean)
      .map((e) => e.slice(3)),
    trigger: triggered ? (record?.triggerOff ? "off" : "on") : "none",
    approver: routineApprover(record?.approver, machineApprover(ctx)),
    zone:
      read.settings?.cron || read.settings?.by != null
        ? (read.settings.tz ?? machineZone())
        : null,
    hasMemory: Boolean(memory?.trim()),
    settings: read.settings
      ? {
          every: read.settings.every,
          cron: read.settings.cron,
          once: read.settings.once,
          by: read.settings.by,
          triage: read.settings.gate.triage !== null,
          batch: read.settings.gate.batch,
          model: read.settings.run.model,
        }
      : null,
    record: record
      ? {
          name: record.name,
          createdAt: record.createdAt,
          trial: record.trial,
          paused: record.paused,
          ...(record.silent !== undefined && { silent: record.silent }),
          broken: record.broken,
          ...(record.ended !== undefined && { ended: record.ended }),
          openRun: record.openRun,
          runs: record.runs,
          keeper: record.keeper,
          ...(record.approver !== undefined && { approver: record.approver }),
          ...(record.formerNames !== undefined && {
            formerNames: record.formerNames,
          }),
          ...(record.namedSince !== undefined && {
            namedSince: record.namedSince,
          }),
          ...(record.tidy !== undefined && { tidy: record.tidy }),
          use: record.use,
          readUntil: record.readUntil,
          limit: record.limit,
          ...(record.soft !== undefined && { soft: record.soft }),
          ...(record.over !== undefined && { over: record.over }),
          waitingCount: record.waiting.length,
          pendingCount: record.pending.length,
          firstWaitingAt: record.waiting[0]?.at ?? null,
          waitingHasDeadline: record.waiting.some(
            (e) => e.source === "deadline",
          ),
        }
      : null,
    nextCheck: record?.nextCheck ?? null,
    openRun: open
      ? {
          n: open.n,
          agent: open.agent,
          verdict: open.verdict,
          waits: log.filter(
            (e) =>
              e.kind === "run" && e.verdict === "needs-you" && e.run === open.n,
          ).length,
        }
      : null,
    asking: {
      changes: askingChanges.filter((c) => !c.tidy).length,
      tidies: askingChanges.filter((c) => Boolean(c.tidy)).length,
      unknown: unknown.length,
      firstUnknown: unknown[0]?.key ?? null,
    },
    unread,
    lastActivity,
    funnel: { fresh, passed, dropped, runs: runsInWeek },
    weekCost: { dollars: week.dollars, unpriced: week.unpriced },
  };
  return { row, expiresAt: earliest !== null ? earliest + WEEK : null };
}

/** Reads every active and removed routine of the machine at `now`. */
export async function readAllRoutineRows(
  m: Machine,
  now: number,
): Promise<{
  rows: Map<string, RoutineFeedRow>;
  expires: Map<string, number | null>;
}> {
  const [{ names }, removed, snapshot] = await Promise.all([
    routineNames(m),
    listRemoved(m.session, m.env),
    machineSnapshot(m.session, m.env),
  ]);
  const rows = new Map<string, RoutineFeedRow>();
  const expires = new Map<string, number | null>();
  const read = await Promise.all(
    names.map(async (name) => ({
      name,
      ...(await readRoutineRow(m, name, now, snapshot)),
    })),
  );
  for (const item of read) {
    rows.set(item.name, item.row);
    expires.set(item.name, item.expiresAt);
  }
  for (const r of removed) {
    const to = r.record?.removed?.to;
    const entry: RemovedRoutine = {
      name: r.name,
      machine: m.session,
      at: r.at,
      commit: r.record?.removed?.commit ?? null,
      ...(to && { to }),
    };
    rows.set(removedFeedKey(entry), { removed: entry });
  }
  return { rows, expires };
}

export interface RoutinesChanges {
  changed: [string, RoutineFeedRow][];
  gone: string[];
}

/**
 * Watches a machine's routines repo and state folder for changes, using
 * synchronous file stats between scans so idle minutes run no git commands
 * and emit no rows.
 */
export function routinesLook(
  session: string,
  env: Env,
  now: () => number = Date.now,
) {
  const m: Machine = { session, repo: repoDir(session, env), env };
  const stateRoot = routinesStateDir(session, env);

  interface SeenRoutine {
    stamp: string;
    row: RoutineRow;
    expiresAt: number | null;
  }

  let lastGlobal = "";
  let lastRemoved = "";
  let cachedSnapshot: QuotaSnapshot | null = null;
  let lastQuotaStamp = "";
  const active = new Map<string, SeenRoutine>();
  const removed = new Map<string, { removed: RemovedRoutine }>();

  const quotaStamp = () =>
    `${fileStamp(quotaFile(env))}|${fileStamp(join(stateRoot, "quota.json"))}`;

  const globalStamp = () =>
    [
      fileStamp(m.repo),
      gitHeadStamp(m.repo),
      fileStamp(join(m.repo, SANDBOX_FILE)),
      fileStamp(stateRoot),
      fileStamp(configFile(env)),
      quotaStamp(),
    ].join("|");

  const removedStamp = () => dirTreeStamp(join(stateRoot, REMOVED));

  const routineStamp = (name: string, openRun: number | null) => {
    const folder = join(m.repo, name);
    const state = join(stateRoot, name);
    return [
      dirChildrenStamp(folder),
      fileStamp(state),
      fileStamp(join(state, RECORD)),
      fileStamp(join(state, CHECKS)),
      fileStamp(join(state, EVENTS)),
      fileStamp(join(state, LOG)),
      fileStamp(join(state, USAGE_FILE)),
      fileStamp(join(state, ACTIONS)),
      fileStamp(join(state, "move.json")),
      fileStamp(join(state, RUNS)),
      openRun !== null ? fileStamp(join(state, RUNS, `${openRun}.json`)) : "",
      dirChildrenStamp(join(state, CHANGES)),
    ].join("|");
  };

  async function snapshotNow(): Promise<QuotaSnapshot | null> {
    const q = quotaStamp();
    if (q !== lastQuotaStamp) {
      cachedSnapshot = await machineSnapshot(session, env);
      lastQuotaStamp = q;
    }
    return cachedSnapshot;
  }

  async function readRemovedMap(): Promise<
    Map<string, { removed: RemovedRoutine }>
  > {
    const out = new Map<string, { removed: RemovedRoutine }>();
    for (const r of await listRemoved(session, env)) {
      const to = r.record?.removed?.to;
      const entry: RemovedRoutine = {
        name: r.name,
        machine: session,
        at: r.at,
        commit: r.record?.removed?.commit ?? null,
        ...(to && { to }),
      };
      out.set(removedFeedKey(entry), { removed: entry });
    }
    return out;
  }

  return {
    async first(): Promise<Map<string, RoutineFeedRow>> {
      const t = now();
      lastGlobal = globalStamp();
      lastRemoved = removedStamp();
      const snapshot = await snapshotNow();
      const [{ names }, nextRemoved] = await Promise.all([
        routineNames(m),
        readRemovedMap(),
      ]);
      active.clear();
      removed.clear();
      const rows = new Map<string, RoutineFeedRow>();
      const read = await Promise.all(
        names.map(async (name) => ({
          name,
          ...(await readRoutineRow(m, name, t, snapshot)),
        })),
      );
      for (const item of read) {
        const stamp = routineStamp(item.name, item.row.record?.openRun ?? null);
        active.set(item.name, {
          stamp,
          row: item.row,
          expiresAt: item.expiresAt,
        });
        rows.set(item.name, item.row);
      }
      for (const [key, val] of nextRemoved) {
        removed.set(key, val);
        rows.set(key, val);
      }
      return rows;
    },

    async next(): Promise<RoutinesChanges> {
      const t = now();
      const g = globalStamp();
      const globalChanged = g !== lastGlobal;
      const rem = removedStamp();
      const removedChanged = rem !== lastRemoved;

      const changed: [string, RoutineFeedRow][] = [];
      const gone: string[] = [];

      let names: string[];
      if (globalChanged) {
        lastGlobal = g;
        names = (await routineNames(m)).names;
      } else {
        names = [...active.keys()];
      }

      const present = new Set(names);
      for (const name of [...active.keys()]) {
        if (!present.has(name)) {
          active.delete(name);
          gone.push(name);
        }
      }

      const toRead: string[] = [];
      for (const name of names) {
        const seen = active.get(name);
        if (!seen) {
          toRead.push(name);
          continue;
        }
        const expired = seen.expiresAt !== null && t >= seen.expiresAt;
        if (
          globalChanged ||
          expired ||
          routineStamp(name, seen.row.record?.openRun ?? null) !== seen.stamp
        ) {
          toRead.push(name);
        }
      }

      if (toRead.length > 0) {
        const snapshot = await snapshotNow();
        const read = await Promise.all(
          toRead.map(async (name) => ({
            name,
            ...(await readRoutineRow(m, name, t, snapshot)),
          })),
        );
        for (const item of read) {
          const stamp = routineStamp(
            item.name,
            item.row.record?.openRun ?? null,
          );
          active.set(item.name, {
            stamp,
            row: item.row,
            expiresAt: item.expiresAt,
          });
          changed.push([item.name, item.row]);
        }
      }

      if (removedChanged) {
        lastRemoved = rem;
        const nextRemoved = await readRemovedMap();
        for (const key of [...removed.keys()]) {
          if (!nextRemoved.has(key)) {
            removed.delete(key);
            gone.push(key);
          }
        }
        for (const [key, val] of nextRemoved) {
          removed.set(key, val);
          changed.push([key, val]);
        }
      }

      return { changed, gone };
    },
  };
}

function fileStamp(path: string): string {
  try {
    const s = statSync(path);
    return `${s.ino}:${s.mtimeMs}:${s.size}`;
  } catch {
    return "";
  }
}

function dirChildrenStamp(dir: string): string {
  const self = fileStamp(dir);
  if (!self) return "";
  try {
    const entries = readdirSync(dir).sort();
    return `${self};${entries.map((e) => `${e}=${fileStamp(join(dir, e))}`).join(",")}`;
  } catch {
    return self;
  }
}

function dirTreeStamp(dir: string): string {
  const self = fileStamp(dir);
  if (!self) return "";
  try {
    const entries = readdirSync(dir).sort();
    return `${self};${entries.map((e) => `${e}=${fileStamp(join(dir, e, RECORD))}`).join(",")}`;
  } catch {
    return self;
  }
}

function gitHeadStamp(repo: string): string {
  const gitDir = join(repo, ".git");
  const headPath = join(gitDir, "HEAD");
  const head = fileStamp(headPath);
  if (!head) return "";
  let refStamp = "";
  try {
    const content = readFileSync(headPath, "utf8").trim();
    if (content.startsWith("ref: ")) {
      refStamp = fileStamp(join(gitDir, content.slice(5).trim()));
    }
  } catch {
    // Detached or unreadable HEAD.
  }
  return [
    head,
    refStamp,
    fileStamp(join(gitDir, "packed-refs")),
    fileStamp(join(gitDir, "index")),
  ].join(",");
}

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
