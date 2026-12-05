// In-memory ring buffers, console capture, and per-client log stores for
// /status and /api/status/logs/... (STATUS.org, "Log capture").

import { format } from "node:util";
import type {
  AppLogBatchItem,
  LogChunk,
  LogEntry,
  LogLevel,
  PageLogBatchItem,
  StatusSubsystemName,
} from "../shared/status.ts";

/** Default ring-buffer capacity for the dashboard server log. */
export const DEFAULT_SERVER_LOG_MAX = 2_000;
/** Default ring-buffer capacity for a subsystem or SSH watch log. */
export const DEFAULT_SUBSYSTEM_LOG_MAX = 1_000;
/** Default ring-buffer capacity for one browser page. */
export const DEFAULT_PAGE_LOG_MAX = 500;
/** Default ring-buffer capacity for one Ama desktop app. */
export const DEFAULT_APP_LOG_MAX = 1_000;
/** How long disconnected clients with warnings or errors stay inspectable (15 min). */
export const DEFAULT_DISCONNECTED_TTL_MS = 15 * 60_000;
/** Maximum number of disconnected clients retained at once. */
export const DEFAULT_MAX_DISCONNECTED = 20;
/** Maximum character length kept for a single log entry. */
export const MAX_LOG_ENTRY_CHARS = 16_384;
/** Suffix appended when a log entry exceeds MAX_LOG_ENTRY_CHARS. */
const TRUNCATED_SUFFIX = " …(truncated)";
/** Default page size for LogBuffer.slice(). */
const DEFAULT_SLICE_LINES = 500;

export interface LogPushInput {
  level: LogLevel;
  source: string;
  text: string;
  ts?: number | null;
}

export interface LogSliceOptions {
  lines?: number;
  before?: string | number | null;
}

export interface LogCounts {
  errors: number;
  warns: number;
  lastErrorAt: number | null;
  lastWarnAt: number | null;
  lastAt: number | null;
}

/** Cuts an oversized log line to at most `maxChars` characters. */
export function truncateLogText(
  text: string,
  maxChars = MAX_LOG_ENTRY_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, maxChars - TRUNCATED_SUFFIX.length);
  return `${text.slice(0, keep)}${TRUNCATED_SUFFIX}`;
}

/**
 * Reads UTF-8 lines from `stream` while bounding each line's memory to
 * `maxChars` characters, discarding any excess bytes until the next newline.
 */
export async function readBoundedLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
  maxChars = MAX_LOG_ENTRY_CHARS,
): Promise<void> {
  const decoder = new TextDecoder();
  let current = "";
  let dropping = false;
  const emit = () => {
    const line = current.endsWith("\r") ? current.slice(0, -1) : current;
    const out = dropping
      ? `${line.slice(0, Math.max(0, maxChars - TRUNCATED_SUFFIX.length))}${TRUNCATED_SUFFIX}`
      : line;
    current = "";
    dropping = false;
    onLine(out);
  };
  const consume = (chunk: string) => {
    let pos = 0;
    while (pos < chunk.length) {
      const nl = chunk.indexOf("\n", pos);
      if (nl === -1) {
        if (!dropping) {
          const room = maxChars - current.length;
          if (chunk.length - pos > room) {
            current += chunk.slice(pos, pos + Math.max(0, room));
            dropping = true;
          } else {
            current += chunk.slice(pos);
          }
        }
        return;
      }
      if (!dropping) {
        const room = maxChars - current.length;
        if (nl - pos > room) {
          current += chunk.slice(pos, pos + Math.max(0, room));
          dropping = true;
        } else {
          current += chunk.slice(pos, nl);
        }
      }
      emit();
      pos = nl + 1;
    }
  };
  for await (const bytes of stream) {
    consume(decoder.decode(bytes, { stream: true }));
  }
  consume(decoder.decode());
  if (current.length > 0 || dropping) emit();
}

function parseSeqCursor(
  cursor: string | number | null | undefined,
): number | null {
  if (cursor === undefined || cursor === null || cursor === "") return null;
  if (typeof cursor === "number") {
    return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : null;
  }
  if (!/^\d+$/.test(cursor)) return null;
  const n = Number.parseInt(cursor, 10);
  return Number.isSafeInteger(n) ? n : null;
}

function normalizeLevel(level: unknown): LogLevel {
  return level === "warn" || level === "error" ? level : "info";
}

/**
 * Bounded in-memory log ring buffer with monotonic sequence numbers,
 * backwards pagination (`slice`), catch-up (`after`), and live subscriptions.
 */
export class LogBuffer {
  private readonly maxEntries: number;
  private entries: LogEntry[] = [];
  private seq: number;
  private readonly listeners = new Set<(entry: LogEntry) => void>();

  constructor(maxEntries = DEFAULT_SERVER_LOG_MAX, initialSeq = 0) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.seq =
      Number.isFinite(initialSeq) && initialSeq > 0
        ? Math.floor(initialSeq)
        : 0;
  }

  get size(): number {
    return this.entries.length;
  }

  get lastSeq(): number {
    return this.seq;
  }

  push(input: LogPushInput): LogEntry {
    this.seq += 1;
    const entry: LogEntry = {
      seq: this.seq,
      ts: input.ts === undefined ? Date.now() : input.ts,
      level: normalizeLevel(input.level),
      source: input.source,
      text: truncateLogText(input.text),
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    for (const fn of this.listeners) {
      try {
        fn(entry);
      } catch {
        // Isolate subscriber failures so logging never breaks callers.
      }
    }
    return entry;
  }

  info(source: string, text: string, ts?: number | null): LogEntry {
    return this.push({ level: "info", source, text, ts });
  }

  warn(source: string, text: string, ts?: number | null): LogEntry {
    return this.push({ level: "warn", source, text, ts });
  }

  error(source: string, text: string, ts?: number | null): LogEntry {
    return this.push({ level: "error", source, text, ts });
  }

  slice(options: LogSliceOptions = {}): LogChunk {
    const limit = Math.max(1, Math.floor(options.lines ?? DEFAULT_SLICE_LINES));
    const tailCursor = this.entries.length > 0 ? String(this.seq) : null;
    const hasBefore =
      options.before !== undefined &&
      options.before !== null &&
      options.before !== "";
    let pool = this.entries;
    if (hasBefore) {
      const beforeSeq = parseSeqCursor(options.before);
      if (beforeSeq === null || beforeSeq <= 1) {
        return { entries: [], hasMore: false, nextBefore: null, tailCursor };
      }
      pool = this.entries.filter((e) => (e.seq ?? 0) < beforeSeq);
    }
    const start = Math.max(0, pool.length - limit);
    const entries = pool.slice(start);
    const hasMore = start > 0;
    const firstSeq = entries[0]?.seq;
    const nextBefore =
      hasMore && firstSeq !== undefined ? String(firstSeq) : null;
    return { entries, hasMore, nextBefore, tailCursor };
  }

  /** Returns buffered entries strictly newer than `cursor`, in chronological order. */
  after(cursor: string | number | null | undefined): LogEntry[] {
    const afterSeq = parseSeqCursor(cursor);
    if (afterSeq === null) return [];
    return this.entries.filter((e) => (e.seq ?? 0) > afterSeq);
  }

  subscribe(fn: (entry: LogEntry) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** Error-level entries with a timestamp at or after `sinceMs`. */
  recentErrors(sinceMs: number): LogEntry[] {
    return this.entries.filter(
      (e) => e.level === "error" && e.ts !== null && e.ts >= sinceMs,
    );
  }

  counts(sinceMs = 0): LogCounts {
    let errors = 0;
    let warns = 0;
    let lastErrorAt: number | null = null;
    let lastWarnAt: number | null = null;
    let lastAt: number | null = null;
    for (const e of this.entries) {
      if (e.ts !== null && (lastAt === null || e.ts > lastAt)) lastAt = e.ts;
      if (e.ts !== null && e.ts < sinceMs) continue;
      if (e.level === "error") {
        errors += 1;
        if (e.ts !== null && (lastErrorAt === null || e.ts > lastErrorAt)) {
          lastErrorAt = e.ts;
        }
      } else if (e.level === "warn") {
        warns += 1;
        if (e.ts !== null && (lastWarnAt === null || e.ts > lastWarnAt)) {
          lastWarnAt = e.ts;
        }
      }
    }
    return { errors, warns, lastErrorAt, lastWarnAt, lastAt };
  }

  clear(): void {
    this.entries = [];
  }
}

/**
 * Intercepts `console.log`, `console.warn`, and `console.error`, forwarding
 * every call to the original method while recording a formatted line into
 * `buffer`. Guards against re-entrant logging from subscribers. Returns an
 * idempotent restore function.
 *
 * With `stamp`, each forwarded line starts with its ISO time, which
 * `parseLogLine` reads back. macOS launchd writes the service's output to
 * a file as it is, while systemd's journal times each line itself.
 */
export function installConsoleCapture(
  buffer: LogBuffer,
  source = "server",
  stamp = false,
): () => void {
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  let capturing = false;
  let restored = false;

  const wrap =
    (
      level: LogLevel,
      original: (...args: unknown[]) => void,
    ): ((...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      if (stamp) {
        const time = new Date().toISOString();
        original.call(
          console,
          `${time} ${format(...args).replaceAll("\n", `\n${time} `)}`,
        );
      } else {
        original.apply(console, args);
      }
      if (capturing) return;
      capturing = true;
      try {
        buffer.push({ level, source, text: format(...args) });
      } finally {
        capturing = false;
      }
    };

  const wrappedLog = wrap("info", origLog);
  const wrappedWarn = wrap("warn", origWarn);
  const wrappedError = wrap("error", origError);

  console.log = wrappedLog;
  console.warn = wrappedWarn;
  console.error = wrappedError;

  return () => {
    if (restored) return;
    restored = true;
    if (console.log === wrappedLog) console.log = origLog;
    if (console.warn === wrappedWarn) console.warn = origWarn;
    if (console.error === wrappedError) console.error = origError;
  };
}

export interface ClientLogMeta {
  path?: string | null;
  since?: number;
  code?: string | null;
  commit?: string | null;
  bootstrap?: number | null;
}

export interface ClientLogRecord {
  id: string;
  meta: ClientLogMeta;
  connected: boolean;
  connectedAt: number;
  disconnectedAt: number | null;
  errorCount: number;
  warnCount: number;
  lastErrorAt: number | null;
  lastWarnAt: number | null;
}

export interface ClientLogStoreOptions {
  maxEntries?: number;
  retainDisconnectedMs?: number;
  maxDisconnected?: number;
  retainOnlyWithIssues?: boolean;
  defaultSource?: string;
  initialSeq?: number;
  now?: () => number;
}

interface InternalClientRecord {
  id: string;
  meta: ClientLogMeta;
  buffer: LogBuffer;
  connected: boolean;
  connectedAt: number;
  disconnectedAt: number | null;
}

/**
 * Per-client log store for browser pages and Ama desktop apps.
 * The SSE stream owns `connected` via `connect()` and `disconnect()`. Records
 * created by `ingest()` without a live stream start disconnected so TTL and
 * cap pruning always bound memory, including post-disconnect unload batches.
 */
export class ClientLogStore {
  private readonly maxEntries: number;
  private readonly retainDisconnectedMs: number;
  private readonly maxDisconnected: number;
  private readonly retainOnlyWithIssues: boolean;
  private readonly defaultSource: string;
  private readonly initialSeq: number;
  private readonly now: () => number;
  private readonly records = new Map<string, InternalClientRecord>();
  private readonly subscribers = new Map<
    string,
    Set<(entry: LogEntry) => void>
  >();

  constructor(options: ClientLogStoreOptions = {}) {
    this.maxEntries = Math.max(
      1,
      Math.floor(options.maxEntries ?? DEFAULT_PAGE_LOG_MAX),
    );
    this.retainDisconnectedMs = Math.max(
      0,
      options.retainDisconnectedMs ?? DEFAULT_DISCONNECTED_TTL_MS,
    );
    this.maxDisconnected = Math.max(
      0,
      Math.floor(options.maxDisconnected ?? DEFAULT_MAX_DISCONNECTED),
    );
    this.retainOnlyWithIssues = options.retainOnlyWithIssues ?? true;
    this.defaultSource = options.defaultSource ?? "page";
    this.initialSeq =
      options.initialSeq !== undefined &&
      Number.isFinite(options.initialSeq) &&
      options.initialSeq > 0
        ? Math.floor(options.initialSeq)
        : 0;
    this.now = options.now ?? (() => Date.now());
  }

  private nextSeed(): number {
    if (this.initialSeq <= 0) return 0;
    const now = this.now();
    return Number.isFinite(now)
      ? Math.max(this.initialSeq, Math.floor(now))
      : this.initialSeq;
  }

  /** Marks `id` as connected (creating its record if absent) and updates metadata. */
  connect(id: string, meta: ClientLogMeta = {}): void {
    this.prune();
    const now = this.now();
    let record = this.records.get(id);
    if (!record) {
      record = {
        id,
        meta: {},
        buffer: new LogBuffer(this.maxEntries, this.nextSeed()),
        connected: true,
        connectedAt: meta.since ?? now,
        disconnectedAt: null,
      };
      this.records.set(id, record);
    } else {
      record.connected = true;
      record.disconnectedAt = null;
    }
    mergeMeta(record.meta, meta);
  }

  /**
   * Appends a batch of log items for `id`. Preserves the existing `connected`
   * state so late unload batches never resurrect a closed client; unknown IDs
   * start disconnected and are bounded by the disconnected TTL and cap.
   */
  ingest(
    id: string,
    meta: ClientLogMeta,
    items: readonly (PageLogBatchItem | AppLogBatchItem)[],
  ): LogEntry[] {
    this.prune();
    const now = this.now();
    let record = this.records.get(id);
    if (!record) {
      record = {
        id,
        meta: {},
        buffer: new LogBuffer(this.maxEntries, this.nextSeed()),
        connected: false,
        connectedAt: meta.since ?? now,
        disconnectedAt: now,
      };
      this.records.set(id, record);
    } else if (!record.connected) {
      record.disconnectedAt = now;
    }
    mergeMeta(record.meta, meta);

    const listeners = this.subscribers.get(id);
    const pushed: LogEntry[] = [];
    for (const item of items) {
      if (typeof item.text !== "string") continue;
      const level = normalizeLevel(item.level);
      const ts =
        typeof item.ts === "number" && Number.isFinite(item.ts) ? item.ts : now;
      const source =
        typeof item.source === "string" && item.source.length > 0
          ? item.source
          : this.defaultSource;
      const entry = record.buffer.push({ level, source, text: item.text, ts });
      pushed.push(entry);
      if (listeners) {
        for (const fn of listeners) {
          try {
            fn(entry);
          } catch {
            // Isolate subscriber errors.
          }
        }
      }
    }

    if (!record.connected) {
      const counts = record.buffer.counts();
      const hasIssues = counts.errors > 0 || counts.warns > 0;
      if (
        this.maxDisconnected === 0 ||
        this.retainDisconnectedMs === 0 ||
        (this.retainOnlyWithIssues && !hasIssues)
      ) {
        this.records.delete(id);
      } else {
        this.enforceDisconnectedCap();
      }
    }
    return pushed;
  }

  /** Marks `id` disconnected, retaining it only when policy allows. */
  disconnect(id: string): void {
    this.prune();
    const record = this.records.get(id);
    if (!record) return;
    const counts = record.buffer.counts();
    const hasIssues = counts.errors > 0 || counts.warns > 0;
    if (
      this.maxDisconnected === 0 ||
      this.retainDisconnectedMs === 0 ||
      (this.retainOnlyWithIssues && !hasIssues)
    ) {
      this.records.delete(id);
      return;
    }
    record.connected = false;
    record.disconnectedAt = this.now();
    this.enforceDisconnectedCap();
  }

  /** Retained disconnected clients, newest disconnect first. */
  listDisconnected(): ClientLogRecord[] {
    this.prune();
    const out: ClientLogRecord[] = [];
    for (const r of this.records.values()) {
      if (!r.connected) out.push(toRecordSnapshot(r));
    }
    out.sort((a, b) => (b.disconnectedAt ?? 0) - (a.disconnectedAt ?? 0));
    return out;
  }

  /** All tracked clients (connected and retained disconnected). */
  list(): ClientLogRecord[] {
    this.prune();
    return [...this.records.values()].map(toRecordSnapshot);
  }

  /** Metadata and counts for one client, or null if not tracked. */
  get(id: string): ClientLogRecord | null {
    this.prune();
    const record = this.records.get(id);
    return record ? toRecordSnapshot(record) : null;
  }

  read(id: string, opts: LogSliceOptions = {}): LogChunk {
    this.prune();
    const record = this.records.get(id);
    if (!record) {
      return {
        entries: [],
        hasMore: false,
        nextBefore: null,
        tailCursor: null,
      };
    }
    return record.buffer.slice(opts);
  }

  after(id: string, cursor: string | number | null | undefined): LogEntry[] {
    this.prune();
    const record = this.records.get(id);
    return record ? record.buffer.after(cursor) : [];
  }

  /**
   * Subscribes to new entries for `id`. Works even before `id` has ingested
   * its first entry, so a viewer can tail a quiet open page or app.
   */
  subscribe(id: string, fn: (entry: LogEntry) => void): () => void {
    let set = this.subscribers.get(id);
    if (!set) {
      set = new Set();
      this.subscribers.set(id, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) this.subscribers.delete(id);
    };
  }

  /** Recent errors across all tracked clients at or after `sinceMs`. */
  recentErrors(
    sinceMs: number,
  ): { id: string; count: number; latest: LogEntry }[] {
    this.prune();
    const out: { id: string; count: number; latest: LogEntry }[] = [];
    for (const record of this.records.values()) {
      const errs = record.buffer.recentErrors(sinceMs);
      const latest = errs.at(-1);
      if (latest) out.push({ id: record.id, count: errs.length, latest });
    }
    return out;
  }

  private prune(): void {
    const cutoff = this.now() - this.retainDisconnectedMs;
    for (const [id, record] of this.records) {
      if (
        !record.connected &&
        record.disconnectedAt !== null &&
        record.disconnectedAt <= cutoff
      ) {
        this.records.delete(id);
      }
    }
  }

  private enforceDisconnectedCap(): void {
    const disconnected: InternalClientRecord[] = [];
    for (const r of this.records.values()) {
      if (!r.connected) disconnected.push(r);
    }
    if (disconnected.length <= this.maxDisconnected) return;
    disconnected.sort(
      (a, b) => (a.disconnectedAt ?? 0) - (b.disconnectedAt ?? 0),
    );
    const excess = disconnected.length - this.maxDisconnected;
    for (let i = 0; i < excess; i++) {
      const victim = disconnected[i];
      if (victim) this.records.delete(victim.id);
    }
  }
}

function mergeMeta(target: ClientLogMeta, patch: ClientLogMeta): void {
  if (patch.path !== undefined) target.path = patch.path;
  if (patch.since !== undefined) target.since = patch.since;
  if (patch.code !== undefined) target.code = patch.code;
  if (patch.commit !== undefined) target.commit = patch.commit;
  if (patch.bootstrap !== undefined) target.bootstrap = patch.bootstrap;
}

function toRecordSnapshot(record: InternalClientRecord): ClientLogRecord {
  const counts = record.buffer.counts();
  return {
    id: record.id,
    meta: { ...record.meta },
    connected: record.connected,
    connectedAt: record.connectedAt,
    disconnectedAt: record.disconnectedAt,
    errorCount: counts.errors,
    warnCount: counts.warns,
    lastErrorAt: counts.lastErrorAt,
    lastWarnAt: counts.lastWarnAt,
  };
}

export interface StatusLogsOptions {
  now?: () => number;
  serverMaxEntries?: number;
  subsystemMaxEntries?: number;
  initialSeq?: number;
}

/**
 * Container holding every in-memory log buffer managed by the dashboard server:
 * server console ring, browser pages, Ama desktop apps, server subsystems,
 * per-machine SSH watches, and the transient-error acknowledgment timestamp.
 */
export class StatusLogs {
  readonly server: LogBuffer;
  readonly pages: ClientLogStore;
  readonly apps: ClientLogStore;
  readonly subsystems: Record<StatusSubsystemName, LogBuffer>;
  private readonly watches = new Map<string, LogBuffer>();
  private readonly subsystemMaxEntries: number;
  private readonly seedSeq: number;
  private readonly now: () => number;
  private _ackedAt = 0;

  constructor(options: StatusLogsOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.subsystemMaxEntries =
      options.subsystemMaxEntries ?? DEFAULT_SUBSYSTEM_LOG_MAX;
    // Seed ring sequence numbers from the clock so an open LogViewer following
    // a ring buffer still receives entries after a server restart.
    // lessismore: seqs overlap only if a process logs more than one entry per
    // ms over its whole life or the clock jumps backwards. Revisit if needed.
    const rawSeed = options.initialSeq ?? this.now();
    this.seedSeq =
      Number.isFinite(rawSeed) && rawSeed > 0 ? Math.floor(rawSeed) : 0;
    this.server = new LogBuffer(
      options.serverMaxEntries ?? DEFAULT_SERVER_LOG_MAX,
      this.seedSeq,
    );
    this.pages = new ClientLogStore({
      maxEntries: DEFAULT_PAGE_LOG_MAX,
      retainDisconnectedMs: DEFAULT_DISCONNECTED_TTL_MS,
      maxDisconnected: DEFAULT_MAX_DISCONNECTED,
      retainOnlyWithIssues: true,
      defaultSource: "page",
      initialSeq: this.seedSeq,
      now: this.now,
    });
    this.apps = new ClientLogStore({
      maxEntries: DEFAULT_APP_LOG_MAX,
      retainDisconnectedMs: DEFAULT_DISCONNECTED_TTL_MS,
      maxDisconnected: DEFAULT_MAX_DISCONNECTED,
      retainOnlyWithIssues: false,
      defaultSource: "app",
      initialSeq: this.seedSeq,
      now: this.now,
    });
    this.subsystems = {
      copilot: new LogBuffer(this.subsystemMaxEntries, this.seedSeq),
      quota: new LogBuffer(this.subsystemMaxEntries, this.seedSeq),
      auto: new LogBuffer(this.subsystemMaxEntries, this.seedSeq),
      mcp: new LogBuffer(this.subsystemMaxEntries, this.seedSeq),
    };
  }

  /** Returns the SSH watch log buffer for `machineId`, creating it lazily. */
  watch(machineId: string): LogBuffer {
    let buf = this.watches.get(machineId);
    if (!buf) {
      buf = new LogBuffer(this.subsystemMaxEntries, this.seedSeq);
      this.watches.set(machineId, buf);
    }
    return buf;
  }

  /** Machine IDs that currently have a watch log buffer. */
  watchIds(): string[] {
    return [...this.watches.keys()];
  }

  /** Timestamp (ms) through which transient server/app/page errors are acknowledged. */
  get ackedAt(): number {
    return this._ackedAt;
  }

  /** Acknowledges transient errors up to `at`, clamped to the current clock. */
  ack(at = this.now()): number {
    const now = this.now();
    const target = Number.isFinite(at) ? Math.min(at, now) : now;
    if (target > this._ackedAt) this._ackedAt = target;
    return this._ackedAt;
  }
}
