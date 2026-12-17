// Machine-side storage for per-agent metadata (`agents/<id>/meta.json`),
// workspace metadata (`workspaces/<id>.json`), and summary coordination leases
// (`<runtime>/<session>/summary-leases/`).
//
// `agent.json` stays strictly single-writer (the agent's runner). Dashboard
// annotations — labels, AI summaries, manual statuses, silences, and pins —
// live beside it in `meta.json`, written atomically under `meta.lock`, so open
// and closed agents work identically without touching or restarting runners.

import { mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type AgentMeta,
  applyAgentLabels,
  applyAgentPins,
  applyAgentSummary,
  applyManualStatus,
  applySilence,
  applyWorkspaceLabels,
  clearSilence,
  isProgressEntry,
  isSummaryCurrent,
  type ManualStatus,
  normalizeAgentMeta,
  type ProgressEntry,
  renameLabelInMeta,
  renameLabelInWorkspace,
  type Silence,
  type StoredLine,
  type StoredSummary,
} from "../view/meta.ts";
import type { PinChange } from "../view/pins.ts";
import { agentDir, isName, type SessionPaths } from "./paths.ts";
import {
  isObject,
  readRecord,
  readWorkspaces,
  type Workspace,
  writeWhole,
  writeWorkspace,
} from "./record.ts";

/** Stale lock threshold for crashed processes on another PID space. */
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ESRCH";
  }
}

/**
 * Atomic POSIX `O_CREAT | O_EXCL` file lock in `dir` without spawning `flock`.
 * Fast for bulk operations like rename-label and independent of PATH.
 */
async function withLock<T>(
  dir: string,
  work: () => Promise<T>,
  lock = "meta.lock",
): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, lock);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      const handle = await open(file, "wx");
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, at: Date.now() }),
        );
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
      const info = await readFile(file, "utf8")
        .then((t) => JSON.parse(t) as { pid?: unknown; at?: unknown })
        .catch(() => null);
      const st = await stat(file).catch(() => null);
      const staleByTime = st ? Date.now() - st.mtimeMs > LOCK_STALE_MS : false;
      const staleByPid =
        typeof info?.pid === "number" &&
        Number.isInteger(info.pid) &&
        !pidAlive(info.pid);
      if (staleByPid || staleByTime) {
        await rm(file, { force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for lock ${file}`);
      }
      await Bun.sleep(10 + Math.floor(Math.random() * 15));
    }
  }
  try {
    return await work();
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

export const META = "meta.json";
export const META_STAMP = "meta.seq";
/** How long a dashboard holds a summary lease before another can take over. */
export const SUMMARY_LEASE_MS = 180_000;

/** Path to the session-wide mtime/inode stamp bumped on every `meta.json` write. */
export function metaStampPath(paths: SessionPaths): string {
  return join(paths.agents, "..", META_STAMP);
}

/** Bumps the session's meta stamp so `sessionLook` detects writes with one stat. */
export async function touchMetaStamp(paths: SessionPaths): Promise<void> {
  const file = metaStampPath(paths);
  await mkdir(join(file, ".."), { recursive: true });
  await writeWhole(file, { t: Date.now(), n: crypto.randomUUID() });
}

/** Reads `agents/<id>/meta.json`, returning `{}` when missing or unreadable. */
export async function readAgentMeta(dir: string): Promise<AgentMeta> {
  try {
    const text = await readFile(join(dir, META), "utf8");
    try {
      return normalizeAgentMeta(JSON.parse(text));
    } catch {
      return {};
    }
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      return {};
    }
    throw err;
  }
}

async function dirExists(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Updates `agents/<id>/meta.json` atomically under a per-agent lock.
 * Unless `createDir` is true (used during `ama agent start`), fails when the
 * agent's folder does not exist.
 */
export async function updateAgentMeta(
  paths: SessionPaths,
  id: string,
  change: (meta: AgentMeta) => AgentMeta | Promise<AgentMeta>,
  options?: { createDir?: boolean },
): Promise<AgentMeta> {
  const dir = agentDir(paths, id);
  if (options?.createDir) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } else if (!(await dirExists(dir))) {
    throw new Error(`no agent ${id}`);
  }
  const updated = await withLock(
    dir,
    async () => {
      const current = await readAgentMeta(dir);
      const next = normalizeAgentMeta(await change(current));
      await writeWhole(join(dir, META), next);
      return next;
    },
    "meta.lock",
  );
  await touchMetaStamp(paths);
  return updated;
}

/** Reads one workspace file by ID, or null if absent or unreadable. */
export async function readWorkspace(
  dir: string,
  id: string,
): Promise<Workspace | null> {
  if (!isName(id)) return null;
  const all = await readWorkspaces(dir);
  return all.find((w) => w.id === id) ?? null;
}

/** Updates `workspaces/<id>.json` atomically under a per-workspace lock. */
export async function updateWorkspace(
  paths: SessionPaths,
  id: string,
  change: (workspace: Workspace) => Workspace,
): Promise<Workspace> {
  if (!isName(id)) throw new Error(`bad workspace ID ${JSON.stringify(id)}`);
  await mkdir(paths.workspaces, { recursive: true, mode: 0o700 });
  return withLock(
    paths.workspaces,
    async () => {
      const file = join(paths.workspaces, `${id}.json`);
      let data: unknown;
      try {
        data = JSON.parse(await readFile(file, "utf8"));
      } catch (err) {
        if ((err as { code?: string }).code === "ENOENT") {
          throw new Error(`no such workspace ${id}`);
        }
        throw err;
      }
      if (!isObject(data) || data.id !== id) {
        throw new Error(`workspace ${id} is unreadable`);
      }
      const next = change(data as unknown as Workspace);
      await writeWorkspace(paths.workspaces, next);
      return next;
    },
    `${id}.lock`,
  );
}

/** Adds and/or removes labels on one agent. */
export function changeAgentLabels(
  paths: SessionPaths,
  id: string,
  add: readonly string[],
  remove: readonly string[],
): Promise<AgentMeta> {
  return updateAgentMeta(paths, id, (meta) =>
    applyAgentLabels(meta, add, remove),
  );
}

/**
 * Adds and/or removes labels on a workspace. When removing labels, also takes
 * them off every open agent in that workspace so the workspace no longer shows
 * them (BRIEF.org, "Labels").
 */
export async function changeWorkspaceLabels(
  paths: SessionPaths,
  workspaceId: string,
  add: readonly string[],
  remove: readonly string[],
): Promise<{ workspace: Workspace; updatedAgents: Record<string, AgentMeta> }> {
  const workspace = await updateWorkspace(paths, workspaceId, (w) => {
    const labels = applyWorkspaceLabels(w.labels, add, remove);
    const next: Workspace = { ...w };
    if (labels) next.labels = labels;
    else delete next.labels;
    return next;
  });
  const updatedAgents: Record<string, AgentMeta> = {};
  if (remove.length > 0) {
    const ids = await readdir(paths.agents).catch((): string[] => []);
    for (const id of ids) {
      if (!isName(id)) continue;
      const record = await readRecord(agentDir(paths, id)).catch(() => null);
      if (!record || record.closed || record.workspace.id !== workspaceId) {
        continue;
      }
      const meta = await updateAgentMeta(paths, id, (m) =>
        applyAgentLabels(m, [], remove),
      );
      updatedAgents[id] = meta;
    }
  }
  return { workspace, updatedAgents };
}

/** Applies a pin change (`pin`, `unpin`, `rename`) to one agent. */
export function changeAgentPins(
  paths: SessionPaths,
  id: string,
  change: PinChange,
): Promise<AgentMeta> {
  return updateAgentMeta(paths, id, (meta) => applyAgentPins(meta, change));
}

/** Sets an agent's manual status (clearing any silence). */
export function setAgentManualStatus(
  paths: SessionPaths,
  id: string,
  status: ManualStatus,
): Promise<AgentMeta> {
  return updateAgentMeta(paths, id, (meta) => applyManualStatus(meta, status));
}

/** Silences an agent until it acts. */
export function setAgentSilence(
  paths: SessionPaths,
  id: string,
  silence: Silence,
): Promise<AgentMeta> {
  return updateAgentMeta(paths, id, (meta) => applySilence(meta, silence));
}

/** Clears silences from every agent in the session that holds one. */
export async function unsilenceSession(
  paths: SessionPaths,
): Promise<{ cleared: string[] }> {
  const ids = await readdir(paths.agents).catch((): string[] => []);
  const cleared: string[] = [];
  for (const id of ids) {
    if (!isName(id)) continue;
    const current = await readAgentMeta(agentDir(paths, id)).catch(
      (): AgentMeta => ({}),
    );
    if (!current.silence) continue;
    await updateAgentMeta(paths, id, clearSilence);
    cleared.push(id);
  }
  return { cleared };
}

/**
 * Renames `from` to `to` (or removes `from` when `to` is null) across every
 * workspace and every agent (open and closed) in the session.
 */
export async function renameSessionLabel(
  paths: SessionPaths,
  from: string,
  to: string | null,
): Promise<{ changed: number }> {
  let changed = 0;

  const workspaces = await readWorkspaces(paths.workspaces);
  for (const w of workspaces) {
    if (!w.labels?.includes(from)) continue;
    let didChange = false;
    await updateWorkspace(paths, w.id, (cur) => {
      const res = renameLabelInWorkspace(cur.labels, from, to);
      didChange = res.changed;
      const next: Workspace = { ...cur };
      if (res.labels) next.labels = res.labels;
      else delete next.labels;
      return next;
    });
    if (didChange) changed++;
  }

  const ids = await readdir(paths.agents).catch((): string[] => []);
  for (const id of ids) {
    if (!isName(id)) continue;
    const dir = agentDir(paths, id);
    const current = await readAgentMeta(dir).catch(() => ({}));
    const preview = renameLabelInMeta(current, from, to);
    if (!preview.updated) continue;
    let didChange = false;
    await updateAgentMeta(paths, id, (cur) => {
      const res = renameLabelInMeta(cur, from, to);
      didChange = res.changed;
      return res.meta;
    });
    if (didChange) changed++;
  }

  return { changed };
}

// ---------------------------------------------------------------------------
// Summary coordination leases
// ---------------------------------------------------------------------------

interface SummaryLease {
  owner: string;
  acquiredAt: number;
  expiresAt: number;
}

export type LeaseKind = "agent" | "workspace";

export type ClaimResult =
  | { ok: true }
  | { ok: false; reason: "busy"; owner: string; expiresAt: number }
  | {
      ok: false;
      reason: "current";
      summary?: StoredSummary;
      line?: StoredLine;
    };

function leasesDir(paths: SessionPaths): string {
  return join(paths.sockets, "summary-leases");
}

function leaseKey(kind: LeaseKind, id: string): string {
  return `${kind}-${id}`;
}

async function readLease(file: string): Promise<SummaryLease | null> {
  try {
    const data: unknown = JSON.parse(await readFile(file, "utf8"));
    if (
      isObject(data) &&
      typeof data.owner === "string" &&
      typeof data.acquiredAt === "number" &&
      typeof data.expiresAt === "number"
    ) {
      return data as unknown as SummaryLease;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Claims the summary lease for an agent before calling Codex.
 * When `force` is false, skips if the stored summary on disk is already up to
 * date or if another dashboard holds an unexpired lease.
 */
export async function claimAgentSummary(
  paths: SessionPaths,
  id: string,
  opts: {
    owner: string;
    seq: number;
    conversation: string | null;
    lastActivity: number | null;
    force?: boolean;
    ttlMs?: number;
    now?: number;
  },
): Promise<ClaimResult> {
  if (!isName(id)) throw new Error(`bad agent ID ${JSON.stringify(id)}`);
  const dir = leasesDir(paths);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const key = leaseKey("agent", id);
  const file = join(dir, `${key}.json`);
  const now = opts.now ?? Date.now();
  const ttl = opts.ttlMs ?? SUMMARY_LEASE_MS;

  return withLock(
    dir,
    async (): Promise<ClaimResult> => {
      if (!opts.force) {
        const meta = await readAgentMeta(agentDir(paths, id)).catch(
          (): AgentMeta => ({}),
        );
        if (
          isSummaryCurrent(
            meta.summary,
            opts.seq,
            opts.conversation,
            opts.lastActivity,
          )
        ) {
          return { ok: false, reason: "current", summary: meta.summary };
        }
        const existing = await readLease(file);
        if (
          existing &&
          existing.expiresAt > now &&
          existing.owner !== opts.owner
        ) {
          return {
            ok: false,
            reason: "busy",
            owner: existing.owner,
            expiresAt: existing.expiresAt,
          };
        }
      }
      await writeWhole(file, {
        owner: opts.owner,
        acquiredAt: now,
        expiresAt: now + ttl,
      } satisfies SummaryLease);
      return { ok: true };
    },
    `${key}.lock`,
  );
}

/**
 * Claims the summary lease for a workspace line before calling Codex.
 * When `force` is false, skips if the stored workspace line is already at least
 * as new as `latestAgentRanAt` or if another dashboard holds an unexpired lease.
 */
export async function claimWorkspaceLine(
  paths: SessionPaths,
  id: string,
  opts: {
    owner: string;
    latestAgentRanAt: number;
    force?: boolean;
    ttlMs?: number;
    now?: number;
  },
): Promise<ClaimResult> {
  if (!isName(id)) throw new Error(`bad workspace ID ${JSON.stringify(id)}`);
  const dir = leasesDir(paths);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const key = leaseKey("workspace", id);
  const file = join(dir, `${key}.json`);
  const now = opts.now ?? Date.now();
  const ttl = opts.ttlMs ?? SUMMARY_LEASE_MS;

  return withLock(
    dir,
    async (): Promise<ClaimResult> => {
      if (!opts.force) {
        const workspace = await readWorkspace(paths.workspaces, id);
        if (workspace?.line && workspace.line.ranAt >= opts.latestAgentRanAt) {
          return { ok: false, reason: "current", line: workspace.line };
        }
        const existing = await readLease(file);
        if (
          existing &&
          existing.expiresAt > now &&
          existing.owner !== opts.owner
        ) {
          return {
            ok: false,
            reason: "busy",
            owner: existing.owner,
            expiresAt: existing.expiresAt,
          };
        }
      }
      await writeWhole(file, {
        owner: opts.owner,
        acquiredAt: now,
        expiresAt: now + ttl,
      } satisfies SummaryLease);
      return { ok: true };
    },
    `${key}.lock`,
  );
}

/** Releases a summary lease if held by `owner` (or expired). */
export async function releaseSummaryLease(
  paths: SessionPaths,
  kind: LeaseKind,
  id: string,
  owner: string,
  now = Date.now(),
): Promise<void> {
  if (!isName(id)) return;
  const dir = leasesDir(paths);
  if (!(await dirExists(dir))) return;
  const key = leaseKey(kind, id);
  const file = join(dir, `${key}.json`);
  await withLock(
    dir,
    async () => {
      const existing = await readLease(file);
      if (existing && (existing.owner === owner || existing.expiresAt <= now)) {
        await rm(file, { force: true });
      }
    },
    `${key}.lock`,
  );
}

const PROGRESS_FILE = "progress.json";
const NEAR_DUP_WINDOW_MS = 30 * 60_000;

function progressPath(dir: string): string {
  return join(dir, PROGRESS_FILE);
}

/** Keeps only the active timeline fields (stripping legacy outcome/related tags). */
function cleanProgressEntry(entry: ProgressEntry): ProgressEntry {
  return {
    at: entry.at,
    text: entry.text.trim(),
    block: entry.block,
    ...(entry.kind ? { kind: entry.kind } : {}),
    ...(entry.worker ? { worker: entry.worker } : {}),
  };
}

function progressTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3),
  );
}

function isNearDuplicate(a: ProgressEntry, b: ProgressEntry): boolean {
  if (Math.abs(a.at - b.at) > NEAR_DUP_WINDOW_MS) return false;
  if (a.text.trim().toLowerCase() === b.text.trim().toLowerCase()) return true;
  const ta = progressTokens(a.text);
  const tb = progressTokens(b.text);
  if (ta.size < 2 || tb.size < 2) return false;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared++;
  const union = ta.size + tb.size - shared;
  return union > 0 && shared / union >= 0.75;
}

/** Merges new progress entries into existing ones, preserving existing entries on conflicts. */
export function mergeProgressEntries(
  existing: readonly ProgressEntry[],
  incoming: readonly ProgressEntry[],
): ProgressEntry[] {
  const byKey = new Map<string, ProgressEntry>();
  const keyOf = (e: ProgressEntry) => `${e.worker ?? ""}\0${e.block}`;
  const merged: ProgressEntry[] = [];
  for (const raw of existing) {
    const item = cleanProgressEntry(raw);
    const key = keyOf(item);
    if (byKey.has(key)) continue;
    byKey.set(key, item);
    merged.push(item);
  }
  for (const raw of incoming) {
    const item = cleanProgressEntry(raw);
    const key = keyOf(item);
    if (byKey.has(key)) continue;
    if (merged.some((prev) => isNearDuplicate(prev, item))) continue;
    byKey.set(key, item);
    merged.push(item);
  }
  merged.sort((a, b) => b.at - a.at || b.block.localeCompare(a.block));
  return merged;
}

async function readProgressFile(path: string): Promise<ProgressEntry[]> {
  try {
    const raw: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw.filter(isProgressEntry).map(cleanProgressEntry);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * Reads an agent's chronological progress timeline from `progress.json`
 * together with any legacy `progress-<hash>.json` files, deduplicated by
 * source block and sorted newest first.
 */
export async function readProgress(
  dir: string,
  _conversation?: string,
): Promise<ProgressEntry[]> {
  const primary = await readProgressFile(progressPath(dir));
  let legacyFiles: string[] = [];
  try {
    legacyFiles = (await readdir(dir))
      .filter((name) => /^progress-[0-9a-f]+\.json$/.test(name))
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const byKey = new Map<string, ProgressEntry>();
  const keyOf = (e: ProgressEntry) => `${e.worker ?? ""}\0${e.block}`;
  for (const item of primary) byKey.set(keyOf(item), item);
  for (const file of legacyFiles) {
    try {
      for (const item of await readProgressFile(join(dir, file))) {
        const key = keyOf(item);
        if (!byKey.has(key)) byKey.set(key, item);
      }
    } catch {
      // Ignore a corrupt legacy progress file rather than breaking history.
    }
  }
  return [...byKey.values()].sort(
    (a, b) => b.at - a.at || b.block.localeCompare(a.block),
  );
}

/** Merges backfilled progress entries into an agent's `progress.json` under `meta.lock`. */
export async function mergeAgentProgress(
  paths: SessionPaths,
  id: string,
  entries: readonly ProgressEntry[],
): Promise<ProgressEntry[]> {
  if (!isName(id)) throw new Error(`bad agent ID: ${id}`);
  const dir = agentDir(paths, id);
  if (!(await dirExists(dir))) throw new Error(`no agent ${id}`);
  return withLock(
    dir,
    async () => {
      const existing = await readProgress(dir);
      const merged = mergeProgressEntries(existing, entries);
      await writeWhole(progressPath(dir), merged);
      return merged;
    },
    "meta.lock",
  );
}

/** Stores a new summary on an agent (clearing `manualStatus`) and releases any lease held by `owner`. */
export async function setAgentSummary(
  paths: SessionPaths,
  id: string,
  summary: StoredSummary,
  owner?: string,
): Promise<AgentMeta> {
  const meta = await updateAgentMeta(paths, id, async (cur) => {
    const { conversation, milestone, ...rest } = summary;
    const dir = agentDir(paths, id);
    // Write history first under meta.lock. Retrying after a failed meta write
    // picks up the same milestone without adding it twice.
    const existing = await readProgress(dir);
    const merged = milestone
      ? mergeProgressEntries(existing, [milestone])
      : existing;
    if (merged.length !== existing.length) {
      await writeWhole(progressPath(dir), merged);
    }
    return applyAgentSummary(cur, {
      ...rest,
      ...(conversation !== undefined && { conversation }),
      ...(merged[0] && { milestone: merged[0] }),
    });
  });
  if (owner) await releaseSummaryLease(paths, "agent", id, owner);
  return meta;
}

/** Stores a new workspace summary line and releases any lease held by `owner`. */
export async function setWorkspaceLine(
  paths: SessionPaths,
  id: string,
  line: StoredLine,
  owner?: string,
): Promise<Workspace> {
  const workspace = await updateWorkspace(paths, id, (cur) => ({
    ...cur,
    line,
  }));
  if (owner) await releaseSummaryLease(paths, "workspace", id, owner);
  return workspace;
}
