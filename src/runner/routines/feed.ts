// The machine's side of the feed's `routines` table (DATA-FEED.org,
// "Routines"): builds each routine's slim indicator row via routineView +
// routineRowFromView, and watches the routines repo and state folder with
// synchronous file stats so idle minutes run no git commands and send nothing.

import {
  type Dirent,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { errorMessage } from "../../shared/errors.ts";
import {
  type RemovedRoutine,
  type RoutineFeedRow,
  type RoutineRow,
  removedFeedKey,
  routineRowFromView,
} from "../../view/routines.ts";
import { configFile, type Env, quotaFile } from "../paths.ts";
import { routineView } from "./commands.ts";
import { repoDir, SANDBOX_FILE } from "./files.ts";
import { listRemoved } from "./moves.ts";
import { ACTIONS } from "./once.ts";
import {
  CHANGES,
  CHECKS,
  EVENTS,
  LOG,
  RECORD,
  REMOVED,
  RUNS,
  routinesStateDir,
} from "./store.ts";
import { type Machine, routineNames } from "./tick.ts";
import { machineSnapshot, USAGE as USAGE_FILE } from "./usage.ts";

/** How often the feed stats routine files by default (ms). */
const DEFAULT_ROUTINES_LOOK_MS = 2_000;

// lessismore: while files stay still, rebuild each routine's row once an hour
// so rolling 7-day funnel and cost drop aged-out entries within an hour.
// Revisit when exact minute-level 7-day rolloff matters.
const ROLLING_MS = 60 * 60_000;

export function routinesLookMs(env: Env): number {
  const custom = Number(env.AMA_ROUTINES_LOOK_MS);
  if (Number.isFinite(custom) && custom > 0) return custom;
  const watch = Number(env.AMA_WATCH_MS);
  if (Number.isFinite(watch) && watch > 0) return watch;
  return DEFAULT_ROUTINES_LOOK_MS;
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

  let lastGlobal = "";
  let lastRemoved = "";
  const active = new Map<
    string,
    { stamp: string; row: RoutineRow; at: number }
  >();
  const removed = new Map<string, { removed: RemovedRoutine }>();

  const globalStamp = () =>
    [
      fileStamp(m.repo),
      gitHeadStamp(m.repo),
      fileStamp(join(m.repo, SANDBOX_FILE)),
      fileStamp(stateRoot),
      fileStamp(configFile(env)),
      fileStamp(quotaFile(env)),
      fileStamp(join(stateRoot, "quota.json")),
    ].join("|");

  const removedStamp = () => removedRecordStamp(join(stateRoot, REMOVED));

  const routineBaseStamp = (name: string) => {
    const state = join(stateRoot, name);
    return [
      dirTreeStamp(join(m.repo, name)),
      fileStamp(state),
      fileStamp(join(state, RECORD)),
      fileStamp(join(state, CHECKS)),
      fileStamp(join(state, EVENTS)),
      fileStamp(join(state, LOG)),
      fileStamp(join(state, USAGE_FILE)),
      fileStamp(join(state, ACTIONS)),
      fileStamp(join(state, "move.json")),
      fileStamp(join(state, RUNS)),
      dirTreeStamp(join(state, CHANGES)),
    ].join("|");
  };

  const openRunStamp = (name: string, openRun: number | null) =>
    openRun !== null
      ? fileStamp(join(stateRoot, name, RUNS, `${openRun}.json`))
      : "";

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

  async function readRow(
    name: string,
    t: number,
    snapshot: Awaited<ReturnType<typeof machineSnapshot>>,
  ): Promise<RoutineRow> {
    try {
      return routineRowFromView(await routineView(m, name, t, snapshot), t);
    } catch (err) {
      return errorRow(name, join(m.repo, name), errorMessage(err));
    }
  }

  return {
    async first(): Promise<Map<string, RoutineFeedRow>> {
      const t = now();
      // Resolve the machine quota snapshot once before taking lastGlobal so
      // updating stateRoot/quota.json does not trigger a second rebuild.
      const snapshot = await machineSnapshot(session, env).catch(() => null);
      const nextGlobal = globalStamp();
      const nextRemovedStamp = removedStamp();
      const [{ names }, nextRemoved] = await Promise.all([
        routineNames(m),
        readRemovedMap(),
      ]);
      const read = await Promise.all(
        names.map(async (name) => {
          // Stamp before readRow so any write during routineView is caught on the next pass.
          const base = routineBaseStamp(name);
          const row = await readRow(name, t, snapshot);
          const stamp = `${base}|${openRunStamp(name, row.record?.openRun ?? null)}`;
          return [name, row, stamp] as const;
        }),
      );
      lastGlobal = nextGlobal;
      lastRemoved = nextRemovedStamp;
      active.clear();
      removed.clear();
      const rows = new Map<string, RoutineFeedRow>();
      for (const [name, row, stamp] of read) {
        active.set(name, { stamp, row, at: t });
        rows.set(name, row);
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

      let snapshot: Awaited<ReturnType<typeof machineSnapshot>> | undefined;
      let nextGlobal = lastGlobal;
      if (globalChanged) {
        snapshot = await machineSnapshot(session, env).catch(() => null);
        nextGlobal = globalStamp();
      }

      // Run async directory/removed reads before mutating local state so a
      // transient failure leaves stamps untouched for the next retry.
      const [names, nextRemoved] = await Promise.all([
        globalChanged
          ? routineNames(m).then((r) => r.names)
          : Promise.resolve([...active.keys()]),
        removedChanged ? readRemovedMap() : Promise.resolve(null),
      ]);

      const toRead: [string, string, number | null, string][] = [];
      for (const name of names) {
        const seen = active.get(name);
        const prevOpen = seen?.row.record?.openRun ?? null;
        const base = routineBaseStamp(name);
        const preStamp = `${base}|${openRunStamp(name, prevOpen)}`;
        if (
          !seen ||
          globalChanged ||
          t - seen.at >= ROLLING_MS ||
          preStamp !== seen.stamp
        ) {
          toRead.push([name, base, prevOpen, preStamp]);
        }
      }

      let read: (readonly [string, RoutineRow, string])[] = [];
      if (toRead.length > 0) {
        const snap =
          snapshot !== undefined
            ? snapshot
            : await machineSnapshot(session, env).catch(() => null);
        read = await Promise.all(
          toRead.map(async ([name, base, prevOpen, preStamp]) => {
            const row = await readRow(name, t, snap);
            const openRun = row.record?.openRun ?? null;
            const stamp =
              openRun === prevOpen
                ? preStamp
                : `${base}|${openRunStamp(name, openRun)}`;
            return [name, row, stamp] as const;
          }),
        );
      }

      const changed: [string, RoutineFeedRow][] = [];
      const gone: string[] = [];

      if (globalChanged) lastGlobal = nextGlobal;
      const present = new Set(names);
      for (const name of [...active.keys()]) {
        if (!present.has(name)) {
          active.delete(name);
          gone.push(name);
        }
      }
      for (const [name, row, stamp] of read) {
        active.set(name, { stamp, row, at: t });
        changed.push([name, row]);
      }

      if (nextRemoved !== null) {
        lastRemoved = rem;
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

function errorRow(name: string, folder: string, error: string): RoutineRow {
  return {
    name,
    folder,
    workspace: null,
    error,
    changed: [],
    trigger: "none",
    approver: null,
    zone: null,
    hasMemory: false,
    settings: null,
    record: null,
    nextCheck: null,
    openRun: null,
    asking: { changes: 0, tidies: 0, unknown: 0, firstUnknown: null },
    unread: 0,
    lastActivity: 0,
    funnel: { fresh: 0, passed: 0, dropped: 0, runs: 0 },
    weekCost: { dollars: 0, unpriced: [] },
  };
}

const MAX_STAMP_DEPTH = 6;
const MAX_STAMP_ENTRIES = 500;

function fileStamp(path: string): string {
  try {
    const s = statSync(path);
    return `${s.ino}:${s.mtimeMs}:${s.size}`;
  } catch {
    return "";
  }
}

function lfileStamp(path: string): string {
  try {
    const s = lstatSync(path);
    return `${s.ino}:${s.mtimeMs}:${s.size}`;
  } catch {
    return "";
  }
}

function removedRecordStamp(dir: string): string {
  const self = fileStamp(dir);
  if (!self) return "";
  try {
    const entries = readdirSync(dir).sort();
    return `${self};${entries.map((e) => `${e}=${fileStamp(join(dir, e, RECORD))}`).join(",")}`;
  } catch {
    return self;
  }
}

function dirTreeStamp(dir: string): string {
  const parts: string[] = [];
  let seen = 0;
  const walk = (cur: string, rel: string, depth: number): void => {
    const self = fileStamp(cur);
    if (!self) return;
    parts.push(`${rel}=${self}`);
    if (depth >= MAX_STAMP_DEPTH || seen >= MAX_STAMP_ENTRIES) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      if (++seen > MAX_STAMP_ENTRIES) {
        parts.push("!");
        return;
      }
      const child = join(cur, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        parts.push(`${childRel}=${lfileStamp(child)}`);
      } else if (entry.isDirectory()) {
        walk(child, childRel, depth + 1);
      } else {
        parts.push(`${childRel}=${fileStamp(child)}`);
      }
    }
  };
  walk(dir, "", 0);
  return parts.join(";");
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
