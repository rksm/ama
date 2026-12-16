// Automatic pruning of old live code snapshots under code/ and unreferenced
// code/modules/<lockHash>/ folders (BRIEF.org, "The live commit, the
// snapshots, and the apply"). Runs under code/lock after a successful apply,
// undo, or take, and periodically from `ama routine tick` (including
// `--waits-only` headless hosts).

import { lstat, mkdir, readdir, readlink, rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
  agentFolder,
  configFile,
  type Env,
  runtimeDir,
  sessionsDir,
} from "../runner/paths.ts";
import { readRecord } from "../runner/record.ts";
import { accepts, shownRecord } from "../runner/units.ts";
import { readConfig } from "../server/config.ts";
import {
  codeDir,
  lockFile,
  type Pointer,
  readPointer,
  runningCode,
} from "./code.ts";

const COMMIT_RE = /^[0-9a-f]{40}$/;
const MODULE_HASH_RE = /^[0-9a-f]{40,64}$/;
const TEMP_SNAPSHOT_RE = /^[0-9a-f]{40}\.\d+\.new$/;
const DAY_MS = 86_400_000;
const POINTERS: readonly Pointer[] = ["current", "last-good", "here"];

export interface PruneResult {
  /** Commit hashes of removed snapshot folders under code/. */
  snapshots: string[];
  /** Lock hashes of removed folders under code/modules/. */
  modules: string[];
}

export interface PruneOptions {
  /** Retention window in days; overrides config.yaml when set. 0 keeps only protected snapshots. */
  days?: number;
  /** Reference timestamp in ms (defaults to Date.now()). */
  now?: number;
  /** Additional commit hashes to protect (e.g. the commit just applied/taken). */
  keep?: Iterable<string>;
}

/**
 * The machine's configured `live.snapshot-days` (default 5 when config.yaml
 * is missing or omits the key), or null when config.yaml exists but fails to
 * parse — in which case pruning skips safely rather than deleting snapshots
 * under a default shorter than what Robert configured.
 */
export function snapshotRetentionDays(env: Env): number | null {
  try {
    return readConfig(configFile(env)).live.snapshotDays;
  } catch {
    return null;
  }
}

/**
 * Prunes expired live code snapshots and unreferenced `code/modules/<hash>/`
 * folders. Caller must already hold `code/lock`.
 */
export async function pruneSnapshotsLocked(
  env: Env,
  options: PruneOptions = {},
): Promise<PruneResult> {
  const days = options.days ?? snapshotRetentionDays(env);
  if (days === null) return { snapshots: [], modules: [] };

  const dir = codeDir(env);
  const entries = await readdir(dir).catch(() => null);
  if (!entries) return { snapshots: [], modules: [] };

  const keep = await protectedCommits(env, options.keep);
  // Fail safe when a live dashboard server could not be queried for its commit.
  if (keep === null) return { snapshots: [], modules: [] };

  const now = options.now ?? Date.now();
  const cutoff = now - days * DAY_MS;
  const removedSnapshots: string[] = [];

  for (const entry of entries) {
    if (!COMMIT_RE.test(entry)) continue;
    if (keep.has(entry)) continue;
    const full = join(dir, entry);
    const info = await lstat(full).catch(() => null);
    if (!info?.isDirectory()) continue;
    if (days > 0 && info.mtimeMs > cutoff) continue;
    await rm(full, { recursive: true, force: true });
    removedSnapshots.push(entry);
  }

  const removedModules = await pruneOrphanedModules(dir);
  return { snapshots: removedSnapshots, modules: removedModules };
}

/**
 * Non-blocking periodic prune for `ama routine tick`: skips with zero
 * subprocesses when nothing is eligible to prune, and skips cleanly if an
 * `apply`, `undo`, or `take` currently holds `code/lock`. Returns null when
 * skipped because the lock was busy.
 */
export async function tryPruneSnapshots(
  env: Env,
  options: PruneOptions = {},
): Promise<PruneResult | null> {
  const days = options.days ?? snapshotRetentionDays(env);
  if (days === null) return { snapshots: [], modules: [] };

  const now = options.now ?? Date.now();
  if (!(await hasPruneCandidates(env, days, now, options.keep))) {
    return { snapshots: [], modules: [] };
  }

  const release = await tryLock(env);
  if (!release) return null;
  try {
    return await pruneSnapshotsLocked(env, { ...options, days, now });
  } finally {
    await release();
  }
}

/** Human-readable one-line summary of what a prune removed. */
export function pruneSummary(result: PruneResult): string {
  const parts: string[] = [];
  if (result.snapshots.length > 0) {
    parts.push(
      `${result.snapshots.length} old live ${result.snapshots.length === 1 ? "snapshot" : "snapshots"}`,
    );
  }
  if (result.modules.length > 0) {
    parts.push(
      `${result.modules.length} unused ${result.modules.length === 1 ? "modules folder" : "modules folders"}`,
    );
  }
  return `pruned ${parts.join(" and ")}`;
}

/**
 * Takes the machine's live lock (`code/lock`) without waiting. Returns an
 * async release function, or null when another process holds the lock.
 */
async function tryLock(env: Env): Promise<(() => Promise<void>) | null> {
  await mkdir(codeDir(env), { recursive: true });
  const holder = Bun.spawn(
    ["flock", "-n", lockFile(env), "sh", "-c", "echo locked; exec cat"],
    {
      ...(env.PATH ? { env: env as Record<string, string> } : {}),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const { value } = await holder.stdout.getReader().read();
  if (!value) {
    await holder.exited;
    return null;
  }
  return async () => {
    holder.stdin.end();
    await holder.exited;
  };
}

/**
 * Fast, lock-free check for whether any snapshot or `modules/<hash>` folder
 * appears eligible to prune, so the 1-minute tick spawns no `flock` when
 * everything is within retention.
 */
async function hasPruneCandidates(
  env: Env,
  days: number,
  now: number,
  extraKeep?: Iterable<string>,
): Promise<boolean> {
  const dir = codeDir(env);
  const entries = await readdir(dir).catch(() => null);
  if (!entries) return false;

  const quickKeep = new Set<string>();
  for (const pointer of POINTERS) {
    const target = readPointer(env, pointer);
    if (target && COMMIT_RE.test(target)) quickKeep.add(target);
  }
  if (COMMIT_RE.test(runningCode)) quickKeep.add(runningCode);
  for (const commit of extraKeep ?? []) {
    if (COMMIT_RE.test(commit)) quickKeep.add(commit);
  }

  const cutoff = now - days * DAY_MS;
  for (const entry of entries) {
    if (!COMMIT_RE.test(entry)) continue;
    if (quickKeep.has(entry)) continue;
    const info = await lstat(join(dir, entry)).catch(() => null);
    if (!info?.isDirectory()) continue;
    if (days === 0 || info.mtimeMs <= cutoff) return true;
  }

  const modulesDir = join(dir, "modules");
  const moduleEntries = await readdir(modulesDir).catch(() => null);
  if (!moduleEntries || moduleEntries.length === 0) return false;

  const used = await referencedModules(dir, entries);
  if (used === null) return false;
  for (const entry of moduleEntries) {
    if (!MODULE_HASH_RE.test(entry)) continue;
    if (used.has(entry)) continue;
    const info = await lstat(join(modulesDir, entry)).catch(() => null);
    if (info?.isDirectory()) return true;
  }
  return false;
}

/**
 * All commits that must not be deleted: pointers (`current`, `last-good`,
 * `here`), `runningCode`, caller-provided `extraKeep`, every live runner's
 * logic and holder version across all sessions, and every live dashboard
 * server running in `runtimeDir(env)`. Returns null if a live server's commit
 * could not be determined (fail safe).
 */
async function protectedCommits(
  env: Env,
  extraKeep?: Iterable<string>,
): Promise<Set<string> | null> {
  const keep = new Set<string>();
  const add = (value: string | null | undefined) => {
    if (value && COMMIT_RE.test(value)) keep.add(value);
  };

  for (const pointer of POINTERS) add(readPointer(env, pointer));
  add(runningCode);
  for (const commit of extraKeep ?? []) add(commit);

  for (const commit of await liveRunnerCommits(env)) add(commit);

  const serverCommits = await liveServerCommits(env);
  if (serverCommits === null) return null;
  for (const commit of serverCommits) add(commit);

  return keep;
}

/**
 * Commit hashes referenced by any open, live agent runner (its logic version
 * or holder version) across every session on this machine.
 */
async function liveRunnerCommits(env: Env): Promise<string[]> {
  const commits: string[] = [];
  const root = sessionsDir(env);
  const sessions = await readdir(root).catch(() => []);
  for (const session of sessions) {
    const agentsDir = join(root, session, "agents");
    const ids = await readdir(agentsDir).catch(() => []);
    for (const id of ids) {
      let folder: string;
      try {
        folder = agentFolder(session, id, env);
      } catch {
        continue;
      }
      const record = await readRecord(folder).catch(() => null);
      if (!record || record.closed) continue;
      // Check liveness through shownRecord; if checking fails (e.g. missing
      // XDG_RUNTIME_DIR), fail safe and keep the unclosed record's commits.
      const shown = await shownRecord(session, id, env).catch(() => record);
      if (!shown || shown.closed) continue;
      if (shown.run?.version) commits.push(shown.run.version);
      if (shown.run?.holder?.version) commits.push(shown.run.holder.version);
    }
  }
  return commits;
}

/**
 * Commit hashes of live dashboard servers whose eval socket exists in
 * `runtimeDir(env)` and accepts connections. Returns null if a live server
 * fails to answer `/api/state` so pruning aborts safely.
 */
async function liveServerCommits(env: Env): Promise<string[] | null> {
  let dir: string;
  try {
    dir = runtimeDir(env);
  } catch {
    return [];
  }
  const entries = await readdir(dir).catch(() => []);
  const commits: string[] = [];
  for (const name of entries) {
    const match = /^server-(\d+)\.sock$/.exec(name);
    if (!match) continue;
    if (!(await accepts(join(dir, name)))) continue;
    try {
      const res = await fetch(`http://127.0.0.1:${match[1]}/api/state`, {
        signal: AbortSignal.timeout(1000),
      });
      if (!res.ok) return null;
      const state = (await res.json()) as { code?: unknown };
      if (typeof state.code === "string" && COMMIT_RE.test(state.code)) {
        commits.push(state.code);
      }
    } catch {
      return null;
    }
  }
  return commits;
}

/**
 * Removes `code/modules/<lockHash>/` folders that no remaining snapshot in
 * `code/` links to.
 */
async function pruneOrphanedModules(dir: string): Promise<string[]> {
  const modulesDir = join(dir, "modules");
  const moduleEntries = await readdir(modulesDir).catch(() => null);
  if (!moduleEntries || moduleEntries.length === 0) return [];

  const remaining = await readdir(dir).catch(() => null);
  if (!remaining) return [];

  const used = await referencedModules(dir, remaining);
  if (used === null) return [];

  const removed: string[] = [];
  for (const entry of moduleEntries) {
    if (!MODULE_HASH_RE.test(entry)) continue;
    if (used.has(entry)) continue;
    const full = join(modulesDir, entry);
    const info = await lstat(full).catch(() => null);
    if (!info?.isDirectory()) continue;
    await rm(full, { recursive: true, force: true });
    removed.push(entry);
  }
  return removed;
}

/**
 * The set of `modules/<hash>` folder names linked by `node_modules` symlinks
 * in `entries` under `dir`, or null if reading any symlink failed unexpectedly.
 */
async function referencedModules(
  dir: string,
  entries: readonly string[],
): Promise<Set<string> | null> {
  const modulesDir = join(dir, "modules");
  const used = new Set<string>();
  for (const entry of entries) {
    if (!COMMIT_RE.test(entry) && !TEMP_SNAPSHOT_RE.test(entry)) continue;
    const snapshotDir = join(dir, entry);
    const info = await lstat(snapshotDir).catch(() => null);
    if (!info?.isDirectory()) continue;
    let target: string;
    try {
      target = await readlink(join(snapshotDir, "node_modules"));
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ENOENT" || code === "EINVAL") continue;
      return null;
    }
    const resolved = resolve(snapshotDir, target);
    const rel = relative(modulesDir, resolved);
    const first = rel.split("/")[0];
    if (first && first !== ".." && !rel.startsWith("..")) used.add(first);
  }
  return used;
}
