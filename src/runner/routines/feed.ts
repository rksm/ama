// The machine's side of the feed's `routines` table (DATA-FEED.org,
// "Routines"): builds each routine's slim indicator row via routineView +
// routineRowFromView, and watches the routines repo and state folder with
// synchronous file stats so idle minutes run no git commands and send nothing.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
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
import { USAGE as USAGE_FILE } from "./usage.ts";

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

  const removedStamp = () => dirTreeStamp(join(stateRoot, REMOVED));

  const routineStamp = (name: string, openRun: number | null) => {
    const state = join(stateRoot, name);
    return [
      dirChildrenStamp(join(m.repo, name)),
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

  async function readRow(name: string, t: number): Promise<RoutineRow> {
    return routineRowFromView(await routineView(m, name, t), t);
  }

  return {
    async first(): Promise<Map<string, RoutineFeedRow>> {
      const t = now();
      lastGlobal = globalStamp();
      lastRemoved = removedStamp();
      const [{ names }, nextRemoved] = await Promise.all([
        routineNames(m),
        readRemovedMap(),
      ]);
      active.clear();
      removed.clear();
      const rows = new Map<string, RoutineFeedRow>();
      const read = await Promise.all(
        names.map(async (name) => [name, await readRow(name, t)] as const),
      );
      for (const [name, row] of read) {
        active.set(name, {
          stamp: routineStamp(name, row.record?.openRun ?? null),
          row,
          at: t,
        });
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

      const changed: [string, RoutineFeedRow][] = [];
      const gone: string[] = [];

      if (globalChanged) lastGlobal = g;
      const names = globalChanged
        ? (await routineNames(m)).names
        : [...active.keys()];

      const present = new Set(names);
      for (const name of [...active.keys()]) {
        if (!present.has(name)) {
          active.delete(name);
          gone.push(name);
        }
      }

      const toRead = names.filter((name) => {
        const seen = active.get(name);
        return (
          !seen ||
          globalChanged ||
          t - seen.at >= ROLLING_MS ||
          routineStamp(name, seen.row.record?.openRun ?? null) !== seen.stamp
        );
      });

      if (toRead.length > 0) {
        const read = await Promise.all(
          toRead.map(async (name) => [name, await readRow(name, t)] as const),
        );
        for (const [name, row] of read) {
          active.set(name, {
            stamp: routineStamp(name, row.record?.openRun ?? null),
            row,
            at: t,
          });
          changed.push([name, row]);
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
