// Runner logs, OS unit journals, dashboard OS service logs, live following,
// and lightweight OS process/machine probes. Used directly by the machine
// commands (`ama agent log`, `machine-status`, `service-log`) and the server's
// local status collector.

import { type FSWatcher, watch as fsWatch } from "node:fs";
import { open, readdir, readFile, stat, statfs } from "node:fs/promises";
import { loadavg } from "node:os";
import { basename, dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { readPointer } from "../live/code.ts";
import type { MachineMetricSample, RoutinesProbe } from "../shared/status.ts";
import { lines } from "./lines.ts";
import {
  agentFolder,
  checkName,
  type Env,
  isName,
  sessionPaths,
  sessionsDir,
  stateDir,
} from "./paths.ts";
import { RECORD, readRecord } from "./record.ts";
import { LOG } from "./runner.ts";
import {
  createSystemMetricsSampler,
  type SystemMetricsSampler,
} from "./sys-metrics.ts";
import {
  checkUnitName,
  DEFAULT_SERVICE_UNIT,
  LAUNCHD,
  runnerJobLog,
  serviceLogFile,
  serviceStatus,
  tickStatus,
  unitName,
} from "./units.ts";

export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  seq?: number;
  ts: number | null;
  level: LogLevel;
  source: string;
  text: string;
}

export interface LogChunk {
  entries: LogEntry[];
  hasMore: boolean;
  nextBefore: string | null;
  tailCursor: string | null;
  unitErrors?: number;
  note?: string | null;
}

export interface ProcessMetrics {
  cpuPct: number | null;
  rssBytes: number | null;
}

export interface MachineProbe {
  platform: string;
  load: [number, number, number] | null;
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
  liveCurrent: string | null;
  liveLastGood: string | null;
  service: {
    unit: string;
    running: boolean;
    pid: number | null;
    startedAt: number | null;
  } | null;
  processes: Record<number, ProcessMetrics>;
  runnerUnitErrors: Record<string, number>;
  /** Epoch ms timestamp of the newest counted OS unit error per runner ID. */
  runnerUnitErrorAt?: Record<string, number>;
  /** Error-level entries counted in the machine's dashboard OS service log. */
  serviceErrors?: number;
  /** The routines' timer, or null where none is set up. A machine with older ama leaves it out. */
  routines?: RoutinesProbe | null;
  /** Latest point-in-time system resource sample (optional for older ama). */
  system?: MachineMetricSample | null;
}

export interface ReadLogOptions {
  lines?: number;
  before?: string | null;
  ansi?: boolean;
}

export interface FollowLogOptions {
  after?: string | null;
  ansi?: boolean;
}

export type LogSource = "runner" | "unit" | "merged";

export const DEFAULT_LOG_LINES = 500;
export const MAX_LOG_LINES = 5000;

/** Size of each backward/forward read slice on log files. */
const CHUNK_BYTES = 64 * 1024;
/** Fallback poll interval while following a log file. */
const FOLLOW_POLL_MS = 500;
/** Closed runners modified within this window are checked for unit journal errors. */
const RECENT_RUNNER_MS = 24 * 60 * 60 * 1000;
/** Concurrency bound for per-unit journalctl error checks. */
const UNIT_ERROR_CONCURRENCY = 8;
/** Number of newest unit journal lines inspected per runner for the error badge. */
const UNIT_ERROR_LINES = 200;
/** Maximum total runners checked for unit errors in one probe. */
const MAX_ERROR_CHECK_RUNNERS = 100;
/** Concurrency bound for stat/readRecord/launchd.log scans. */
const SCAN_CONCURRENCY = 32;
/** Delta interval for first-time Linux /proc CPU % samples. */
const PROC_SAMPLE_MS = 100;
/** Linux USER_HZ clock ticks per second (standard 100 on x86_64/arm64). */
const LINUX_CLK_TCK = 100;

/** Shell-safe cursor token: byte offset, journal cursor (j_/ji_), or merged cursor (m_). */
const LOG_CURSOR = /^(?:\d+|ji?_[A-Za-z0-9_-]+|m_[A-Za-z0-9_-]+)$/;

const ISO_PREFIX =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))(?:\s+(.*))?$/;
const EXPLICIT_LEVEL_PREFIX =
  /^(?:[a-z0-9_-]+:\s+)?(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+)?(?:\[(INFO|DEBUG|TRACE|WARN|WARNING|ERROR|FATAL)\]|(INFO|DEBUG|TRACE|WARN|WARNING|ERROR|FATAL)(?::|\s+))/;
const FATAL_PATTERN = /\b(?:fatal|panic|uncaught|unhandled)\b/i;
const WARN_PATTERN = /\bwarn(?:ing)?\b|⚠|\bfallback\b|needs a restart\b/i;
const BENIGN_LIFECYCLE =
  /\bstatus=0\/\w+\b|\bon client request\b|\bexited\s+(?:with\s+)?(?:code|status)\s+0\b|\bclosed by shutdown\b/i;
const ERROR_PATTERN =
  /\b(?:error|failed|exception|crash(?:ed)?|killed|sigkill|sigterm|enoent|eacces|exited)\b/i;
const SYSTEMD_FAILURE_PATTERN =
  /failed with result|failed to start|main process exited.*status=[1-9]/i;
const JOURNAL_OUTPUT_FIELDS =
  "PRIORITY,MESSAGE,_TRANSPORT,SYSLOG_IDENTIFIER,COREDUMP_COMM,COREDUMP_PID,COREDUMP_SIGNAL_NAME,COREDUMP_EXE,_SYSTEMD_USER_UNIT,USER_UNIT,_SYSTEMD_INVOCATION_ID,USER_INVOCATION_ID";

/**
 * Validates that a log cursor matches the strict shell-safe grammar before it
 * is parsed or forwarded over SSH (`amaCommand`).
 */
export function checkLogCursor(cursor: string): string {
  if (!LOG_CURSOR.test(cursor)) {
    throw new Error(`invalid log cursor: ${JSON.stringify(cursor)}`);
  }
  return cursor;
}

/** Infers a log level from plain (ANSI-stripped) log text. */
export function inferLogLevel(plainText: string): LogLevel {
  const explicit = EXPLICIT_LEVEL_PREFIX.exec(plainText);
  const tag = explicit?.[1] ?? explicit?.[2];
  if (tag) {
    if (tag === "ERROR" || tag === "FATAL") return "error";
    if (tag === "WARN" || tag === "WARNING") return "warn";
    return "info";
  }
  if (FATAL_PATTERN.test(plainText)) return "error";
  if (WARN_PATTERN.test(plainText)) return "warn";
  if (BENIGN_LIFECYCLE.test(plainText)) return "info";
  if (ERROR_PATTERN.test(plainText)) return "error";
  return "info";
}

/** Parses one file log line (runner.log, launchd.log, or macOS service log). */
export function parseLogLine(
  rawLine: string,
  source: string,
  ansi = true,
): LogEntry {
  const m = ISO_PREFIX.exec(rawLine);
  let ts: number | null = null;
  let body = rawLine;
  if (m?.[1] !== undefined) {
    const parsed = Date.parse(m[1]);
    if (Number.isFinite(parsed)) {
      ts = parsed;
      body = m[2] ?? "";
    }
  }
  const plain = stripVTControlCharacters(body);
  return {
    ts,
    level: inferLogLevel(plain),
    source,
    text: ansi ? body : plain,
  };
}

/** Formats a LogEntry back into a single plain/ANSI text line for CLI output. */
export function formatLogEntry(
  entry: LogEntry,
  opts: { includeSource?: boolean } = {},
): string {
  const prefix: string[] = [];
  if (entry.ts !== null) prefix.push(new Date(entry.ts).toISOString());
  if (opts.includeSource) prefix.push(`[${entry.source}]`);
  return prefix.length > 0 ? `${prefix.join(" ")} ${entry.text}` : entry.text;
}

/** Clamps a requested line count to [1, MAX_LOG_LINES]. */
function clampLines(lines?: number): number {
  if (lines === undefined || !Number.isFinite(lines)) return DEFAULT_LOG_LINES;
  return Math.max(1, Math.min(MAX_LOG_LINES, Math.floor(lines)));
}

/** Parses a byte-offset cursor (non-negative decimal integer). */
function parseByteCursor(cursor: string): number {
  checkLogCursor(cursor);
  if (!/^\d+$/.test(cursor)) {
    throw new Error(`invalid file log cursor: ${JSON.stringify(cursor)}`);
  }
  const n = Number(cursor);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`invalid file log cursor: ${JSON.stringify(cursor)}`);
  }
  return n;
}

/** Encodes a systemd journalctl cursor into a shell-safe [A-Za-z0-9_-] token. */
function encodeJournalCursor(raw: string, inclusive = false): string {
  const prefix = inclusive ? "ji_" : "j_";
  return `${prefix}${Buffer.from(raw, "utf8").toString("base64url")}`;
}

/** Decodes an encoded journal cursor (j_ exclusive or ji_ inclusive). Rejects raw cursors. */
function decodeJournalCursor(cursor: string): {
  raw: string;
  inclusive: boolean;
} {
  checkLogCursor(cursor);
  if (cursor.startsWith("ji_")) {
    const raw = Buffer.from(cursor.slice(3), "base64url").toString("utf8");
    if (!raw)
      throw new Error(`invalid journal cursor: ${JSON.stringify(cursor)}`);
    return { raw, inclusive: true };
  }
  if (cursor.startsWith("j_")) {
    const raw = Buffer.from(cursor.slice(2), "base64url").toString("utf8");
    if (!raw)
      throw new Error(`invalid journal cursor: ${JSON.stringify(cursor)}`);
    return { raw, inclusive: false };
  }
  throw new Error(`invalid journal cursor: ${JSON.stringify(cursor)}`);
}

interface MergedCursorState {
  r: string | null;
  u: string | null;
}

function encodeMergedCursor(state: MergedCursorState): string {
  return `m_${Buffer.from(JSON.stringify(state), "utf8").toString("base64url")}`;
}

function decodeMergedCursor(cursor: string): MergedCursorState {
  checkLogCursor(cursor);
  if (!cursor.startsWith("m_")) {
    throw new Error(`invalid merged log cursor: ${JSON.stringify(cursor)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(
      Buffer.from(cursor.slice(2), "base64url").toString("utf8"),
    );
  } catch {
    throw new Error(`invalid merged log cursor: ${JSON.stringify(cursor)}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error(`invalid merged log cursor: ${JSON.stringify(cursor)}`);
  }
  const obj = data as Record<string, unknown>;
  const parseField = (v: unknown): string | null => {
    if (v === null || v === undefined) return null;
    if (typeof v !== "string") {
      throw new Error(`invalid merged log cursor: ${JSON.stringify(cursor)}`);
    }
    return checkLogCursor(v);
  };
  return { r: parseField(obj.r), u: parseField(obj.u) };
}

interface IndexedChunk extends LogChunk {
  /** Per-entry cursor (byte offset string or encoded journal cursor). */
  cursors: (string | null)[];
  /** Exclusive upper byte bound of the read range (for file sources). */
  readEnd?: string | null;
}

/**
 * Reads a line-delimited log file backwards from `before` (or EOF) in
 * CHUNK_BYTES slices so large logs never load into memory all at once.
 */
async function readFileLogIndexed(
  file: string,
  source: string,
  opts: ReadLogOptions = {},
): Promise<IndexedChunk> {
  const limit = clampLines(opts.lines);
  const ansi = opts.ansi !== false;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(file, "r");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      return {
        entries: [],
        cursors: [],
        hasMore: false,
        nextBefore: null,
        tailCursor: "0",
      };
    }
    throw err;
  }

  try {
    const fileSize = (await handle.stat()).size;
    const endOffset =
      opts.before != null
        ? Math.min(parseByteCursor(opts.before), fileSize)
        : fileSize;

    if (endOffset === 0) {
      return {
        entries: [],
        cursors: [],
        hasMore: false,
        nextBefore: null,
        tailCursor: String(fileSize),
      };
    }

    let pos = endOffset;
    const chunks: Buffer[] = [];
    let ignoreTrailingLf = false;
    let newlinesFound = 0;
    let startOffset = 0;
    let foundStart = false;

    while (pos > 0 && !foundStart) {
      const readSize = Math.min(CHUNK_BYTES, pos);
      const chunkStart = pos - readSize;
      const buf = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await handle.read(buf, 0, readSize, chunkStart);
      if (bytesRead === 0) break;
      const slice = bytesRead === readSize ? buf : buf.subarray(0, bytesRead);
      let scanEnd = slice.length - 1;
      if (pos === endOffset && slice[scanEnd] === 0x0a) {
        ignoreTrailingLf = true;
        scanEnd -= 1;
      }
      for (let i = scanEnd; i >= 0; i--) {
        if (slice[i] === 0x0a) {
          newlinesFound++;
          if (newlinesFound === limit) {
            startOffset = chunkStart + i + 1;
            chunks.push(slice.subarray(i + 1));
            foundStart = true;
            break;
          }
        }
      }
      if (!foundStart) {
        chunks.push(slice);
        pos = chunkStart;
      }
    }

    chunks.reverse();
    let combined = Buffer.concat(chunks);
    if (ignoreTrailingLf && combined.length > 0) {
      combined = combined.subarray(0, combined.length - 1);
    }

    const entries: LogEntry[] = [];
    const cursors: (string | null)[] = [];
    let lineStart = 0;
    for (let i = 0; i <= combined.length; i++) {
      if (i === combined.length || combined[i] === 0x0a) {
        let lineEnd = i;
        if (lineEnd > lineStart && combined[lineEnd - 1] === 0x0d) {
          lineEnd -= 1;
        }
        const raw = combined.subarray(lineStart, lineEnd).toString("utf8");
        entries.push(parseLogLine(raw, source, ansi));
        cursors.push(String(startOffset + lineStart));
        lineStart = i + 1;
      }
    }

    const hasMore = startOffset > 0;
    // When reading to EOF and the last line has no trailing LF yet, keep the
    // line visible in entries but point tailCursor at its start offset so a
    // subsequent follow re-emits the complete line once finished instead of
    // splitting it into an untimestamped remainder.
    const unfinishedTail =
      endOffset === fileSize && !ignoreTrailingLf && cursors.length > 0;
    const tailCursor = unfinishedTail
      ? (cursors[cursors.length - 1] ?? String(fileSize))
      : String(fileSize);
    return {
      entries,
      cursors,
      readEnd: String(endOffset),
      hasMore,
      nextBefore: hasMore ? String(startOffset) : null,
      tailCursor,
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

function toLogChunk(chunk: IndexedChunk): LogChunk {
  const { cursors: _, readEnd: __, ...rest } = chunk;
  return rest;
}

/** Reads a line-delimited log file with byte-offset pagination. */
export async function readFileLog(
  file: string,
  source: string,
  opts: ReadLogOptions = {},
): Promise<LogChunk> {
  return toLogChunk(await readFileLogIndexed(file, source, opts));
}

/** Reads an agent's runner.log with efficient backward pagination. */
export function readRunnerLog(
  file: string,
  opts: ReadLogOptions = {},
): Promise<LogChunk> {
  return readFileLog(file, "runner", opts);
}

/** Decodes a journalctl -o json MESSAGE value (string or UTF-8 byte array). */
function decodeJournalMessage(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return new TextDecoder().decode(Uint8Array.from(value as number[]));
  }
  return "";
}

/**
 * Maps a journalctl entry's PRIORITY, _TRANSPORT, and plain text to a LogLevel.
 * Systemd's own lifecycle messages (`_TRANSPORT === "journal"`) at priority 5–7
 * stay "info", while unit stdout/stderr (`_TRANSPORT === "stdout"`) at
 * priority 6 and 7 uses text inference so stderr crashes show and count as
 * errors. A line at notice (5), as the routines' tick writes them, is info.
 * Child-process `systemd-coredump` records stay "warn" so a crashing test
 * binary inside a runner's cgroup is visible without triggering a runner crash
 * alert (if the runner itself dumps core, systemd logs its own failure line).
 */
export function journalEntryLevel(
  priorityRaw: unknown,
  transport: unknown,
  plain: string,
  isCoredump = false,
): LogLevel {
  if (isCoredump) return "warn";
  const p =
    priorityRaw !== undefined && priorityRaw !== null
      ? Number(priorityRaw)
      : Number.NaN;
  if (Number.isInteger(p) && p >= 0 && p <= 3) return "error";
  if (Number.isInteger(p) && p === 4) {
    return SYSTEMD_FAILURE_PATTERN.test(plain) ? "error" : "warn";
  }
  // A line that its writer marked notice is a normal one, such as the
  // routines' tick's (its unit's SyslogLevel; problems carry "<3>").
  // Other units' lines have the default info and keep the guess below.
  if (p === 5) return "info";
  if (transport === "journal") return "info";
  return inferLogLevel(plain);
}

interface ParsedJournalLine {
  entry: LogEntry;
  cursor: string | null;
  rawUnit: string;
  userUnit: string;
  isCoredump: boolean;
  invocationId: string;
}

/** Formats a readable line for `systemd-coredump` entries whose MESSAGE is null. */
function formatCoredumpMessage(obj: Record<string, unknown>): string {
  const comm =
    typeof obj.COREDUMP_COMM === "string" && obj.COREDUMP_COMM
      ? obj.COREDUMP_COMM
      : typeof obj.COREDUMP_EXE === "string" && obj.COREDUMP_EXE
        ? basename(obj.COREDUMP_EXE)
        : "process";
  const pid =
    typeof obj.COREDUMP_PID === "string" && obj.COREDUMP_PID
      ? ` ${obj.COREDUMP_PID}`
      : typeof obj.COREDUMP_PID === "number"
        ? ` ${obj.COREDUMP_PID}`
        : "";
  const signal =
    typeof obj.COREDUMP_SIGNAL_NAME === "string" && obj.COREDUMP_SIGNAL_NAME
      ? ` (${obj.COREDUMP_SIGNAL_NAME})`
      : "";
  return `Process${pid} (${comm}) dumped core${signal}`;
}

/** Keeps only entries from the latest non-coredump systemd invocation in `items`. */
function filterLatestInvocation(
  items: ParsedJournalLine[],
): ParsedJournalLine[] {
  let latest = "";
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i] as ParsedJournalLine;
    if (!item.isCoredump && item.invocationId) {
      latest = item.invocationId;
      break;
    }
  }
  if (!latest) return items;
  return items.filter(
    (item) => !item.invocationId || item.invocationId === latest,
  );
}

/** Parses one JSON line from `journalctl -o json`. */
function parseJournalJsonLine(
  line: string,
  source: string,
  ansi: boolean,
): ParsedJournalLine | null {
  if (!line.trim()) return null;
  let obj: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const us = Number(obj.__REALTIME_TIMESTAMP);
  const ts = Number.isFinite(us) && us > 0 ? Math.floor(us / 1000) : null;
  const syslogId =
    typeof obj.SYSLOG_IDENTIFIER === "string" ? obj.SYSLOG_IDENTIFIER : "";
  const isCoredump =
    syslogId === "systemd-coredump" ||
    (typeof obj.COREDUMP_COMM === "string" && obj.COREDUMP_COMM.length > 0);
  let rawMessage = decodeJournalMessage(obj.MESSAGE);
  if (!rawMessage && isCoredump) {
    rawMessage = formatCoredumpMessage(obj);
  }
  const plain = stripVTControlCharacters(rawMessage);
  const cursor =
    typeof obj.__CURSOR === "string" ? encodeJournalCursor(obj.__CURSOR) : null;
  const invocationId =
    typeof obj.USER_INVOCATION_ID === "string" && obj.USER_INVOCATION_ID
      ? obj.USER_INVOCATION_ID
      : typeof obj._SYSTEMD_INVOCATION_ID === "string" &&
          obj._SYSTEMD_INVOCATION_ID
        ? obj._SYSTEMD_INVOCATION_ID
        : "";
  return {
    entry: {
      ts,
      level: journalEntryLevel(obj.PRIORITY, obj._TRANSPORT, plain, isCoredump),
      source,
      text: ansi ? rawMessage : plain,
    },
    cursor,
    rawUnit:
      typeof obj._SYSTEMD_USER_UNIT === "string" ? obj._SYSTEMD_USER_UNIT : "",
    userUnit: typeof obj.USER_UNIT === "string" ? obj.USER_UNIT : "",
    isCoredump,
    invocationId,
  };
}

/** Reads a systemd user unit's journal via `journalctl --user -o json`. */
async function readSystemdJournalIndexed(
  unit: string,
  source: string,
  env: Env,
  opts: ReadLogOptions = {},
): Promise<IndexedChunk> {
  checkUnitName(unit);
  const journalctl = Bun.which("journalctl", { PATH: env.PATH ?? "" });
  if (!journalctl) {
    return {
      entries: [],
      cursors: [],
      hasMore: false,
      nextBefore: null,
      tailCursor: null,
      note: "journalctl is not available on this machine",
    };
  }
  const limit = clampLines(opts.lines);
  const ansi = opts.ansi !== false;
  const args = ["--user", "-u", unit];
  if (opts.before) {
    const decoded = decodeJournalCursor(opts.before);
    args.push(
      "-r",
      decoded.inclusive
        ? `--cursor=${decoded.raw}`
        : `--after-cursor=${decoded.raw}`,
    );
  }
  args.push(
    "-n",
    String(limit + 1),
    "-o",
    "json",
    `--output-fields=${JOURNAL_OUTPUT_FIELDS}`,
    "--no-pager",
  );

  const child = Bun.spawn([journalctl, ...args], {
    env: env as Record<string, string>,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    return {
      entries: [],
      cursors: [],
      hasMore: false,
      nextBefore: null,
      tailCursor: null,
      note: stderr.trim() || `journalctl exited with code ${code}`,
    };
  }

  const parsed: ParsedJournalLine[] = [];
  for (const line of stdout.split("\n")) {
    const item = parseJournalJsonLine(line, source, ansi);
    if (item) parsed.push(item);
  }

  const hasMore = parsed.length > limit;
  const page = opts.before
    ? (hasMore ? parsed.slice(0, limit) : parsed).reverse()
    : hasMore
      ? parsed.slice(parsed.length - limit)
      : parsed;

  return {
    entries: page.map((p) => p.entry),
    cursors: page.map((p) => p.cursor),
    hasMore,
    nextBefore: hasMore ? (page[0]?.cursor ?? null) : null,
    tailCursor: page.at(-1)?.cursor ?? null,
  };
}

/** Reads an agent runner's OS unit journal (systemd on Linux, launchd.log on macOS). */
export async function readUnitJournal(
  session: string,
  id: string,
  env: Env,
  opts: ReadLogOptions = {},
): Promise<LogChunk> {
  if (LAUNCHD) {
    return readFileLog(runnerJobLog(session, id, env), "unit", opts);
  }
  return toLogChunk(
    await readSystemdJournalIndexed(unitName(session, id), "unit", env, opts),
  );
}

/** Reads the dashboard OS service log (systemd journal on Linux, launchd log on macOS). */
export async function readServiceLog(
  unit: string,
  env: Env,
  opts: ReadLogOptions = {},
): Promise<LogChunk> {
  checkUnitName(unit);
  if (LAUNCHD) {
    return readFileLog(serviceLogFile(env, unit), "journal", opts);
  }
  return toLogChunk(
    await readSystemdJournalIndexed(unit, "journal", env, opts),
  );
}

/**
 * Counts error-level entries and tracks the newest error timestamp in each
 * named runner's OS unit journal, scoped to the current boot and latest unit
 * invocation on systemd so errors from older boots or earlier restarts do not
 * persist forever. Only runners with >= 1 error appear in the result.
 */
async function countUnitErrorsWithTimeBatch(
  session: string,
  ids: string[],
  env: Env,
): Promise<{
  counts: Record<string, number>;
  lastAt: Record<string, number>;
}> {
  const unique = [...new Set(ids)].slice(0, MAX_ERROR_CHECK_RUNNERS);
  if (unique.length === 0) return { counts: {}, lastAt: {} };

  const counts: Record<string, number> = {};
  const lastAt: Record<string, number> = {};
  if (LAUNCHD) {
    await runBounded(unique, SCAN_CONCURRENCY, async (id) => {
      const chunk = await readFileLog(runnerJobLog(session, id, env), "unit", {
        lines: UNIT_ERROR_LINES,
        ansi: false,
      }).catch(() => null);
      if (!chunk) return;
      let n = 0;
      let newest: number | null = null;
      for (const e of chunk.entries) {
        if (e.level !== "error") continue;
        n++;
        if (e.ts !== null && (newest === null || e.ts > newest)) newest = e.ts;
      }
      if (n > 0) {
        counts[id] = n;
        if (newest !== null) lastAt[id] = newest;
      }
    });
    return { counts, lastAt };
  }

  const journalctl = Bun.which("journalctl", { PATH: env.PATH ?? "" });
  if (!journalctl) return { counts: {}, lastAt: {} };

  await runBounded(unique, UNIT_ERROR_CONCURRENCY, async (id) => {
    const u = unitName(session, id);
    try {
      const child = Bun.spawn(
        [
          journalctl,
          "--user",
          "-b",
          "-u",
          u,
          "-n",
          String(UNIT_ERROR_LINES),
          "-o",
          "json",
          `--output-fields=${JOURNAL_OUTPUT_FIELDS}`,
          "--no-pager",
        ],
        {
          env: env as Record<string, string>,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          timeout: 3000,
          killSignal: "SIGKILL",
        },
      );
      const [stdout, code] = await Promise.all([
        new Response(child.stdout).text(),
        child.exited,
      ]);
      if (code !== 0) return;
      const items: ParsedJournalLine[] = [];
      for (const line of stdout.split("\n")) {
        const parsed = parseJournalJsonLine(line, "unit", false);
        if (parsed) items.push(parsed);
      }
      const scoped = filterLatestInvocation(items);
      let errCount = 0;
      let newest: number | null = null;
      for (const item of scoped) {
        if (item.entry.level !== "error") continue;
        errCount++;
        if (
          item.entry.ts !== null &&
          (newest === null || item.entry.ts > newest)
        ) {
          newest = item.entry.ts;
        }
      }
      if (errCount > 0) {
        counts[id] = errCount;
        if (newest !== null) lastAt[id] = newest;
      }
    } catch {
      // Ignore timeouts or missing systemd user bus.
    }
  });
  return { counts, lastAt };
}

/**
 * Counts error-level entries in each named runner's OS unit journal using the
 * exact same classification rule as `readUnitJournal`. Queries each unit's own
 * bounded window (`UNIT_ERROR_LINES`) with bounded concurrency so one noisy
 * runner never crowds out another runner's errors. Only runners with >= 1
 * error appear in the result.
 */
export async function countUnitErrorsBatch(
  session: string,
  ids: string[],
  env: Env,
): Promise<Record<string, number>> {
  return (await countUnitErrorsWithTimeBatch(session, ids, env)).counts;
}

/** Fast check for error-level entries in a single runner's OS unit journal. */
export async function countUnitErrors(
  session: string,
  id: string,
  env: Env,
): Promise<number> {
  const counts = await countUnitErrorsBatch(session, [id], env);
  return counts[id] ?? 0;
}

/**
 * Reads both `runner.log` and the OS unit journal for an agent and merges them
 * chronologically using a two-pointer merge from the newest end, so each source
 * yields a contiguous suffix and pagination never drops or duplicates entries
 * even when timestamps go backwards or new lines arrive between pages.
 */
export async function readMergedRunnerLog(
  session: string,
  id: string,
  env: Env,
  opts: ReadLogOptions = {},
): Promise<LogChunk> {
  const limit = clampLines(opts.lines);
  const ansi = opts.ansi !== false;
  const hasBefore = opts.before != null;
  const state = hasBefore
    ? decodeMergedCursor(opts.before as string)
    : { r: null, u: null };

  const runnerFile = join(agentFolder(session, id, env), LOG);
  const empty: IndexedChunk = {
    entries: [],
    cursors: [],
    hasMore: false,
    nextBefore: null,
    tailCursor: null,
  };

  const fetchRunner = !hasBefore || state.r !== null;
  const fetchUnit = !hasBefore || state.u !== null;

  const [runnerChunk, unitChunk] = await Promise.all([
    fetchRunner
      ? readFileLogIndexed(runnerFile, "runner", {
          lines: limit,
          before: state.r,
          ansi,
        })
      : Promise.resolve(empty),
    fetchUnit
      ? LAUNCHD
        ? readFileLogIndexed(runnerJobLog(session, id, env), "unit", {
            lines: limit,
            before: state.u,
            ansi,
          })
        : readSystemdJournalIndexed(unitName(session, id), "unit", env, {
            lines: limit,
            before: state.u,
            ansi,
          })
      : Promise.resolve(empty),
  ]);

  const effectiveTs = (chunk: IndexedChunk): number[] => {
    let last = 0;
    return chunk.entries.map((e) => {
      if (e.ts !== null) last = e.ts;
      return e.ts ?? last;
    });
  };
  const rTs = effectiveTs(runnerChunk);
  const uTs = effectiveTs(unitChunk);

  // Two-pointer merge from the newest end. Unit wins ties from the back so
  // runner entries precede unit entries in final chronological order.
  const taken: LogEntry[] = [];
  let ri = runnerChunk.entries.length - 1;
  let ui = unitChunk.entries.length - 1;
  while (taken.length < limit && (ri >= 0 || ui >= 0)) {
    if (ri < 0) {
      taken.push(unitChunk.entries[ui--] as LogEntry);
    } else if (ui < 0) {
      taken.push(runnerChunk.entries[ri--] as LogEntry);
    } else if ((uTs[ui] as number) >= (rTs[ri] as number)) {
      taken.push(unitChunk.entries[ui--] as LogEntry);
    } else {
      taken.push(runnerChunk.entries[ri--] as LogEntry);
    }
  }
  taken.reverse();

  const nextSourceCursor = (
    chunk: IndexedChunk,
    prevBefore: string | null,
    fetched: boolean,
    remainingIdx: number,
    isJournald: boolean,
  ): string | null => {
    if (!fetched || chunk.entries.length === 0) return null;
    if (remainingIdx < 0) {
      return chunk.hasMore ? chunk.nextBefore : null;
    }
    if (remainingIdx + 1 < chunk.entries.length) {
      // At least one entry was taken from this source: next page starts
      // strictly before the oldest taken entry.
      return chunk.cursors[remainingIdx + 1] ?? null;
    }
    // Zero entries were taken from this source on this page: fix the upper
    // bound so page 2 starts at the newest untaken entry without leaking
    // lines appended after page 1.
    if (!isJournald) {
      return prevBefore ?? chunk.readEnd ?? chunk.tailCursor;
    }
    const newest = chunk.cursors[chunk.entries.length - 1];
    if (!newest) return null;
    const { raw } = decodeJournalCursor(newest);
    return encodeJournalCursor(raw, true);
  };

  const nextR = nextSourceCursor(runnerChunk, state.r, fetchRunner, ri, false);
  const nextU = nextSourceCursor(unitChunk, state.u, fetchUnit, ui, !LAUNCHD);
  const hasMore = nextR !== null || nextU !== null;

  const notes = [runnerChunk.note, unitChunk.note].filter(Boolean);
  return {
    entries: taken,
    hasMore,
    nextBefore: hasMore ? encodeMergedCursor({ r: nextR, u: nextU }) : null,
    tailCursor: encodeMergedCursor({
      r: runnerChunk.tailCursor,
      u: unitChunk.tailCursor,
    }),
    ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
  };
}

/** Stats a file, returning null only for ENOENT and rethrowing permission/other errors. */
function statIfExists(file: string) {
  return stat(file).catch((err) => {
    if ((err as { code?: string }).code === "ENOENT") return null;
    throw err;
  });
}

/**
 * Live-follows a log file (runner.log, launchd.log, or macOS service log)
 * starting at `opts.after` byte offset (or current EOF), using fs.watch plus
 * a 500ms fallback poll. Handles truncation and rotation cleanly, propagates
 * errors via promise rejection, and stops immediately when `signal` aborts.
 */
export async function followFileLog(
  file: string,
  source: string,
  opts: FollowLogOptions,
  onEntry: (entry: LogEntry) => void,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const ansi = opts.ansi !== false;
  const initialStat = await statIfExists(file);
  let offset =
    opts.after != null ? parseByteCursor(opts.after) : (initialStat?.size ?? 0);
  let lastIno: number | null = initialStat?.ino ?? null;
  let pendingBytes = Buffer.alloc(0);

  let reading = false;
  let dirty = false;

  async function drain(): Promise<void> {
    if (signal.aborted) return;
    if (reading) {
      dirty = true;
      return;
    }
    reading = true;
    try {
      do {
        dirty = false;
        if (signal.aborted) return;
        const st = await statIfExists(file);
        if (!st) {
          offset = 0;
          lastIno = null;
          pendingBytes = Buffer.alloc(0);
          return;
        }
        if ((lastIno !== null && st.ino !== lastIno) || st.size < offset) {
          offset = 0;
          lastIno = st.ino;
          pendingBytes = Buffer.alloc(0);
        } else if (lastIno === null) {
          lastIno = st.ino;
        }
        if (st.size <= offset) continue;

        const handle = await open(file, "r").catch((err) => {
          if ((err as { code?: string }).code === "ENOENT") return null;
          throw err;
        });
        if (!handle) continue;
        try {
          while (!signal.aborted && offset < st.size) {
            const toRead = Math.min(CHUNK_BYTES, st.size - offset);
            const buf = Buffer.allocUnsafe(toRead);
            const { bytesRead } = await handle.read(buf, 0, toRead, offset);
            if (bytesRead <= 0) break;
            offset += bytesRead;
            const slice =
              bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
            pendingBytes =
              pendingBytes.length > 0
                ? Buffer.concat([pendingBytes, slice])
                : Buffer.from(slice);

            let nl = pendingBytes.indexOf(0x0a);
            while (nl >= 0 && !signal.aborted) {
              const end = nl > 0 && pendingBytes[nl - 1] === 0x0d ? nl - 1 : nl;
              const raw = pendingBytes.subarray(0, end).toString("utf8");
              pendingBytes = pendingBytes.subarray(nl + 1);
              onEntry(parseLogLine(raw, source, ansi));
              nl = pendingBytes.indexOf(0x0a);
            }
          }
        } finally {
          await handle.close().catch(() => {});
        }
      } while (dirty && !signal.aborted);
    } finally {
      reading = false;
    }
  }

  // Drain any bytes appended between the initial read and follow start.
  await drain();
  if (signal.aborted) return;

  await new Promise<void>((resolve, reject) => {
    const targetName = basename(file);
    let settled = false;
    let watcher: FSWatcher | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      watcher?.close();
      watcher = null;
      signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const trigger = () => {
      if (settled || signal.aborted) return;
      drain().catch(fail);
    };

    try {
      watcher = fsWatch(dirname(file), (_event, filename) => {
        if (!filename || filename === targetName) trigger();
      });
      watcher.on("error", () => {
        watcher?.close();
        watcher = null;
      });
    } catch {
      // Directory may not exist yet or watch limit reached; rely on fallback poll.
    }

    timer = setInterval(trigger, FOLLOW_POLL_MS);

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Live-follows a runner's `runner.log` file. */
export function followRunnerLog(
  file: string,
  opts: FollowLogOptions,
  onEntry: (entry: LogEntry) => void,
  signal: AbortSignal,
): Promise<void> {
  return followFileLog(file, "runner", opts, onEntry, signal);
}

/** Live-follows a systemd user unit via `journalctl -f -o json`. */
async function followSystemdJournal(
  unit: string,
  source: string,
  env: Env,
  opts: FollowLogOptions,
  onEntry: (entry: LogEntry) => void,
  signal: AbortSignal,
): Promise<void> {
  checkUnitName(unit);
  if (signal.aborted) return;
  const journalctl = Bun.which("journalctl", { PATH: env.PATH ?? "" });
  if (!journalctl) {
    throw new Error("journalctl is not available on this machine");
  }

  const ansi = opts.ansi !== false;
  const args = ["--user", "-u", unit, "-f"];
  if (opts.after) {
    const decoded = decodeJournalCursor(opts.after);
    args.push(`--after-cursor=${decoded.raw}`);
  } else {
    args.push("-n", "0");
  }
  args.push(
    "-o",
    "json",
    `--output-fields=${JOURNAL_OUTPUT_FIELDS}`,
    "--no-pager",
  );

  const child = Bun.spawn([journalctl, ...args], {
    env: env as Record<string, string>,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderrPromise = new Response(child.stderr).text();

  const killChild = () => {
    try {
      child.kill();
    } catch {
      // Already exited.
    }
  };
  signal.addEventListener("abort", killChild, { once: true });
  if (signal.aborted) killChild();

  let loopErr: unknown = null;
  try {
    for await (const line of lines(child.stdout)) {
      if (signal.aborted) break;
      const parsed = parseJournalJsonLine(line, source, ansi);
      if (parsed) onEntry(parsed.entry);
    }
  } catch (err) {
    if (!signal.aborted) loopErr = err;
  } finally {
    signal.removeEventListener("abort", killChild);
    killChild();
  }
  const [stderr, code] = await Promise.all([
    stderrPromise.catch(() => ""),
    child.exited.catch(() => 0),
  ]);
  if (loopErr) throw loopErr;
  if (!signal.aborted && code !== 0) {
    throw new Error(stderr.trim() || `journalctl exited with code ${code}`);
  }
}

/** Live-follows a runner's OS unit journal (systemd or launchd.log). */
export function followUnitJournal(
  session: string,
  id: string,
  env: Env,
  opts: FollowLogOptions,
  onEntry: (entry: LogEntry) => void,
  signal: AbortSignal,
): Promise<void> {
  if (LAUNCHD) {
    return followFileLog(
      runnerJobLog(session, id, env),
      "unit",
      opts,
      onEntry,
      signal,
    );
  }
  return followSystemdJournal(
    unitName(session, id),
    "unit",
    env,
    opts,
    onEntry,
    signal,
  );
}

/** Live-follows both `runner.log` and the OS unit journal for a runner. */
export async function followMergedRunnerLog(
  session: string,
  id: string,
  env: Env,
  opts: FollowLogOptions,
  onEntry: (entry: LogEntry) => void,
  signal: AbortSignal,
): Promise<void> {
  let runnerAfter: string | null = null;
  let unitAfter: string | null = null;
  if (opts.after != null) {
    const decoded = decodeMergedCursor(opts.after);
    runnerAfter = decoded.r;
    unitAfter = decoded.u;
  }
  const runnerFile = join(agentFolder(session, id, env), LOG);
  // If journalctl is unavailable on Linux, match readMergedRunnerLog by still
  // following runner.log instead of failing the whole merged follow.
  const hasUnitStream =
    LAUNCHD || Boolean(Bun.which("journalctl", { PATH: env.PATH ?? "" }));
  if (!hasUnitStream) {
    return followRunnerLog(
      runnerFile,
      { after: runnerAfter, ansi: opts.ansi },
      onEntry,
      signal,
    );
  }
  const inner = new AbortController();
  const onOuterAbort = () => inner.abort();
  signal.addEventListener("abort", onOuterAbort, { once: true });
  if (signal.aborted) inner.abort();
  try {
    await Promise.all([
      followRunnerLog(
        runnerFile,
        { after: runnerAfter, ansi: opts.ansi },
        onEntry,
        inner.signal,
      ).catch((err) => {
        inner.abort();
        throw err;
      }),
      followUnitJournal(
        session,
        id,
        env,
        { after: unitAfter, ansi: opts.ansi },
        onEntry,
        inner.signal,
      ).catch((err) => {
        inner.abort();
        throw err;
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onOuterAbort);
  }
}

/** Live-follows the dashboard OS service log (systemd journal or launchd log). */
export function followServiceLog(
  unit: string,
  env: Env,
  opts: FollowLogOptions,
  onEntry: (entry: LogEntry) => void,
  signal: AbortSignal,
): Promise<void> {
  checkUnitName(unit);
  if (LAUNCHD) {
    return followFileLog(
      serviceLogFile(env, unit),
      "journal",
      opts,
      onEntry,
      signal,
    );
  }
  return followSystemdJournal(unit, "journal", env, opts, onEntry, signal);
}

interface ProcCpuSample {
  ticks: number;
  startTime: string;
  atMs: number;
}

/** Previous /proc/<pid>/stat CPU samples for instant delta CPU % across polls. */
const prevProcCpu = new Map<number, ProcCpuSample>();

async function readLinuxProcStat(pid: number): Promise<ProcCpuSample | null> {
  const text = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
  if (!text) return null;
  const close = text.lastIndexOf(")");
  if (close < 0) return null;
  const fields = text
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  // 0-indexed after `)`: 11 = utime, 12 = stime, 19 = starttime.
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const startTime = fields[19];
  if (!Number.isFinite(utime) || !Number.isFinite(stime) || !startTime) {
    return null;
  }
  return { ticks: utime + stime, startTime, atMs: Date.now() };
}

async function readLinuxProcRss(pid: number): Promise<number | null> {
  const text = await readFile(`/proc/${pid}/status`, "utf8").catch(() => null);
  if (!text) return null;
  const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(text);
  if (!match?.[1]) return null;
  const kb = Number(match[1]);
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
}

/**
 * Probes live CPU % and RSS memory (bytes) for a list of PIDs.
 * On Linux, reads `/proc/<pid>/stat` (delta CPU % since previous sample, or a
 * brief 100 ms delta on first sample) and `/proc/<pid>/status` (`VmRSS`).
 * On macOS, uses a single `ps -o pid=,pcpu=,rss=` call (BSD `ps` reports a
 * decaying recent CPU %). Missing or exited PIDs are omitted cleanly.
 */
export async function probeProcessMetrics(
  pids: number[],
  env?: Env,
): Promise<Record<number, ProcessMetrics>> {
  const valid = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  if (valid.length === 0) return {};

  if (process.platform === "linux") {
    return probeLinuxProcessMetrics(valid);
  }
  return probePsProcessMetrics(valid, env);
}

async function probeLinuxProcessMetrics(
  pids: number[],
): Promise<Record<number, ProcessMetrics>> {
  const first = await Promise.all(
    pids.map(async (pid) => ({
      pid,
      stat: await readLinuxProcStat(pid),
      rss: await readLinuxProcRss(pid),
    })),
  );

  const needDelta: { pid: number; first: ProcCpuSample; rss: number | null }[] =
    [];
  const metrics: Record<number, ProcessMetrics> = {};

  for (const item of first) {
    if (!item.stat) {
      prevProcCpu.delete(item.pid);
      continue;
    }
    const prev = prevProcCpu.get(item.pid);
    if (prev && prev.startTime === item.stat.startTime) {
      const dtMs = item.stat.atMs - prev.atMs;
      const dTicks = item.stat.ticks - prev.ticks;
      const cpuPct =
        dtMs > 0 && dTicks >= 0
          ? Math.round((dTicks / LINUX_CLK_TCK / (dtMs / 1000)) * 1000) / 10
          : 0;
      prevProcCpu.set(item.pid, item.stat);
      metrics[item.pid] = { cpuPct, rssBytes: item.rss };
    } else {
      needDelta.push({ pid: item.pid, first: item.stat, rss: item.rss });
    }
  }

  if (needDelta.length > 0) {
    await Bun.sleep(PROC_SAMPLE_MS);
    const second = await Promise.all(
      needDelta.map(async (item) => ({
        ...item,
        second: await readLinuxProcStat(item.pid),
      })),
    );
    for (const item of second) {
      if (!item.second || item.second.startTime !== item.first.startTime) {
        prevProcCpu.delete(item.pid);
        continue;
      }
      const dtMs = item.second.atMs - item.first.atMs;
      const dTicks = item.second.ticks - item.first.ticks;
      const cpuPct =
        dtMs > 0 && dTicks >= 0
          ? Math.round((dTicks / LINUX_CLK_TCK / (dtMs / 1000)) * 1000) / 10
          : 0;
      prevProcCpu.set(item.pid, item.second);
      metrics[item.pid] = { cpuPct, rssBytes: item.rss };
    }
  }

  // Prune stale cache entries so long-lived server processes stay bounded.
  if (prevProcCpu.size > 512) {
    const keep = new Set(pids);
    for (const pid of prevProcCpu.keys()) {
      if (!keep.has(pid)) prevProcCpu.delete(pid);
    }
  }
  return metrics;
}

async function probePsProcessMetrics(
  valid: number[],
  env?: Env,
): Promise<Record<number, ProcessMetrics>> {
  const searchPath = env ? (env.PATH ?? "") : (process.env.PATH ?? "");
  const ps = Bun.which("ps", { PATH: searchPath });
  if (!ps) return {};

  try {
    const baseEnv = (env ?? process.env) as Record<string, string>;
    const child = Bun.spawn(
      [ps, "-o", "pid=,pcpu=,rss=", "-p", valid.join(",")],
      {
        env: { ...baseEnv, LC_ALL: "C" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: 3000,
      },
    );
    const [stdout] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    const metrics: Record<number, ProcessMetrics> = {};
    for (const line of stdout.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const pid = Number(parts[0]);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const cpuRaw = Number((parts[1] ?? "").replace(",", "."));
      const rssKb = Number((parts[2] ?? "").replace(",", "."));
      metrics[pid] = {
        cpuPct: Number.isFinite(cpuRaw) ? cpuRaw : null,
        rssBytes:
          Number.isFinite(rssKb) && rssKb >= 0
            ? Math.round(rssKb * 1024)
            : null,
      };
    }
    return metrics;
  } catch {
    return {};
  }
}

/**
 * Counts error-level entries for a dashboard service log, scoped to the
 * service's current run (or last run when stopped) so errors from earlier runs
 * before a restart do not persist forever in an append-only launchd log file.
 */
export function countServiceLogErrors(
  entries: readonly LogEntry[],
  opts: { running: boolean; startedAt: number | null },
): number {
  let lastStartupIdx = -1;
  let hasAnyTs = false;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as LogEntry;
    if (e.ts !== null) hasAnyTs = true;
    if (/\bama:\s+https?:\/\//.test(e.text)) lastStartupIdx = i;
  }
  const slice = lastStartupIdx >= 0 ? entries.slice(lastStartupIdx) : entries;
  if (!opts.running) {
    return slice.filter((e) => e.level === "error").length;
  }
  const since = opts.startedAt !== null ? opts.startedAt - 2000 : null;
  let count = 0;
  for (const e of slice) {
    if (e.level !== "error") continue;
    if (since !== null) {
      if (e.ts !== null) {
        if (e.ts < since) continue;
      } else if (lastStartupIdx < 0 && hasAnyTs) {
        continue;
      }
    }
    count++;
  }
  return count;
}

/**
 * Counts error-level entries in this machine's dashboard OS service log
 * (`~/Library/Logs/all-my-agents.log` on macOS, systemd user journal on Linux),
 * scoped to the current run so remote server `errorCount` reflects real errors.
 */
export async function countServiceErrors(
  unit: string,
  service: MachineProbe["service"],
  env: Env,
): Promise<number> {
  if (!service) return 0;
  checkUnitName(unit);
  if (LAUNCHD) {
    const chunk = await readFileLog(serviceLogFile(env, unit), "journal", {
      lines: UNIT_ERROR_LINES,
      ansi: false,
    }).catch(() => null);
    if (!chunk) return 0;
    return countServiceLogErrors(chunk.entries, service);
  }
  const journalctl = Bun.which("journalctl", { PATH: env.PATH ?? "" });
  if (!journalctl) return 0;
  try {
    const child = Bun.spawn(
      [
        journalctl,
        "--user",
        "-b",
        "-u",
        unit,
        "-n",
        String(UNIT_ERROR_LINES),
        "-o",
        "json",
        `--output-fields=${JOURNAL_OUTPUT_FIELDS}`,
        "--no-pager",
      ],
      {
        env: env as Record<string, string>,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: 3000,
        killSignal: "SIGKILL",
      },
    );
    const [stdout, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    if (code !== 0) return 0;
    const items: ParsedJournalLine[] = [];
    for (const line of stdout.split("\n")) {
      const parsed = parseJournalJsonLine(line, "journal", false);
      if (parsed) items.push(parsed);
    }
    return countServiceLogErrors(
      filterLatestInvocation(items).map((p) => p.entry),
      service,
    );
  } catch {
    return 0;
  }
}

/**
 * Given `ps -eo pid=,ppid=,args=` output and a launchd wrapper shell PID
 * (`launchd-serve`), finds the descendant `ama serve` / `bun` server PID so
 * process metrics report the real server's RSS and CPU instead of the 6 MB
 * bash wrapper. Falls back to `rootPid` if no matching child exists.
 */
export function findServiceChildPid(psOutput: string, rootPid: number): number {
  const byParent = new Map<number, { pid: number; args: string }[]>();
  for (const line of psOutput.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m?.[1] || !m[2] || !m[3]) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid)) continue;
    let list = byParent.get(ppid);
    if (!list) {
      list = [];
      byParent.set(ppid, list);
    }
    list.push({ pid, args: m[3].trim() });
  }

  // BFS from rootPid so the shallowest `serve` process wins (and we never
  // descend past the server into its `agent watch` child).
  const queue: number[] = [rootPid];
  const seen = new Set<number>([rootPid]);
  let fallbackBun: number | null = null;
  while (queue.length > 0) {
    const parent = queue.shift() as number;
    for (const child of byParent.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      if (/\bagent\s+watch\b/.test(child.args)) continue;
      if (!/launchd-serve/.test(child.args) && /\bserve\b/.test(child.args)) {
        return child.pid;
      }
      if (fallbackBun === null && /\bbun\b/.test(child.args)) {
        fallbackBun = child.pid;
      }
      queue.push(child.pid);
    }
  }
  return fallbackBun ?? rootPid;
}

/** Resolves a launchd wrapper PID to its child `bun` server PID on macOS. */
async function resolveServiceChildPid(
  rootPid: number,
  env: Env,
): Promise<number> {
  const ps = Bun.which("ps", { PATH: env.PATH ?? "" });
  if (!ps) return rootPid;
  try {
    const child = Bun.spawn([ps, "-eo", "pid=,ppid=,args="], {
      env: { ...(env as Record<string, string>), LC_ALL: "C" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2000,
    });
    const [stdout, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    if (code !== 0) return rootPid;
    return findServiceChildPid(stdout, rootPid);
  } catch {
    return rootPid;
  }
}

/** Reads disk free & total bytes for `dir` (walking up to an existing parent if needed). */
async function probeDiskSpace(
  dir: string,
): Promise<{ free: number | null; total: number | null }> {
  let current = dir;
  for (let depth = 0; depth < 16; depth++) {
    try {
      const info = await statfs(current);
      const free = info.bavail * info.bsize;
      const total = info.blocks * info.bsize;
      return {
        free: Number.isFinite(free) ? free : null,
        total: Number.isFinite(total) ? total : null,
      };
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") {
        return { free: null, total: null };
      }
      const parent = dirname(current);
      if (parent === current) return { free: null, total: null };
      current = parent;
    }
  }
  return { free: null, total: null };
}

/** Per-stateDir sampler so repeated probeMachineStatus calls yield CPU/net/disk deltas. */
const probeSamplers = new Map<string, SystemMetricsSampler>();

function probeSamplerFor(dir: string, env: Env): SystemMetricsSampler {
  let sampler = probeSamplers.get(dir);
  if (!sampler) {
    if (probeSamplers.size >= 32) probeSamplers.clear();
    sampler = createSystemMetricsSampler(dir, env);
    probeSamplers.set(dir, sampler);
  }
  return sampler;
}

/**
 * Probes this machine's runtime status: platform, load averages, state-dir
 * disk space, live pointers, dashboard service status, process metrics for
 * the dashboard and open runners, and OS unit journal error counts for open
 * and recently closed runners.
 */
export async function probeMachineStatus(
  session: string,
  env: Env,
  opts: {
    unit?: string;
    runnerIds?: string[];
    skipServiceErrors?: boolean;
  } = {},
): Promise<MachineProbe> {
  const unit = checkUnitName(opts.unit ?? env.AMA_UNIT ?? DEFAULT_SERVICE_UNIT);
  const rawLoad = loadavg();
  const load: [number, number, number] | null =
    rawLoad.length === 3 && rawLoad.every((n) => Number.isFinite(n))
      ? [rawLoad[0] as number, rawLoad[1] as number, rawLoad[2] as number]
      : null;

  const stateRoot = stateDir(env);
  const [disk, rawService, candidates, system] = await Promise.all([
    probeDiskSpace(stateRoot),
    serviceStatus(unit, env),
    collectRunnerCandidates(session, env, opts.runnerIds),
    probeSamplerFor(stateRoot, env)
      .sample()
      .catch(() => null),
  ]);

  // Under launchd, the job's root PID is `launchd-serve` (a thin bash wrapper);
  // resolve it to the child `bun` server PID so PID and RSS reflect the server.
  const service =
    LAUNCHD && rawService?.running && rawService.pid !== null
      ? {
          ...rawService,
          pid: await resolveServiceChildPid(rawService.pid, env),
        }
      : rawService;

  const pids: number[] = [];
  if (service?.running && service.pid !== null) {
    pids.push(service.pid);
  }
  for (const pid of candidates.openPids) {
    pids.push(pid);
  }

  const [processes, unitErrors, serviceErrors, routines] = await Promise.all([
    probeProcessMetrics(pids, env),
    countUnitErrorsWithTimeBatch(session, candidates.errorCheckIds, env),
    opts.skipServiceErrors
      ? Promise.resolve(0)
      : countServiceErrors(unit, service, env),
    probeRoutines(env),
  ]);

  return {
    platform: process.platform,
    load,
    diskFreeBytes: disk.free,
    diskTotalBytes: disk.total,
    liveCurrent: readPointer(env, "current"),
    liveLastGood: readPointer(env, "last-good"),
    service,
    processes,
    runnerUnitErrors: unitErrors.counts,
    ...(Object.keys(unitErrors.lastAt).length > 0
      ? { runnerUnitErrorAt: unitErrors.lastAt }
      : {}),
    ...(opts.skipServiceErrors ? {} : { serviceErrors }),
    routines,
    ...(system ? { system } : {}),
  };
}

/** How often probeRoutines counts the tick's errors: as often as the server counts the runners' (UNIT_ERROR_POLL_MS in src/server/status.ts). */
const TICK_ERRORS_MS = 30_000;
/** The last count of the tick's errors. */
let tickErrors: { unit: string; at: number; errors: number } | null = null;

/**
 * The routines' timer (tickStatus) with the errors of its log in the last
 * 24 hours, or null where none is set up. It counts them every
 * TICK_ERRORS_MS, not at each probe.
 */
async function probeRoutines(env: Env): Promise<RoutinesProbe | null> {
  const status = await tickStatus(env);
  if (!status) return null;
  const now = Date.now();
  if (
    tickErrors?.unit !== status.unit ||
    now - tickErrors.at >= TICK_ERRORS_MS
  ) {
    // lessismore: counts within the log's last lines only, which a quiet
    // tick fills slowly. Revisit when a day's lines outnumber them.
    const chunk = await readServiceLog(status.unit, env, {
      lines: UNIT_ERROR_LINES,
      ansi: false,
    }).catch(() => null);
    const errors =
      chunk?.entries.filter(
        (e) =>
          e.level === "error" &&
          e.ts !== null &&
          e.ts >= now - RECENT_RUNNER_MS,
      ).length ?? 0;
    tickErrors = { unit: status.unit, at: now, errors };
  }
  return { ...status, errors: tickErrors.errors };
}

interface CachedRecordSummary {
  mtimeMs: number;
  closed: boolean;
  closedAt: number | null;
  closedBy: string | null;
  pids: number[];
}

/** Per-record mtime cache so repeated 3 s probes skip re-reading unchanged closed records. */
const recordScanCache = new Map<string, CachedRecordSummary>();

async function readRecordSummary(
  dir: string,
  mtimeMs: number,
): Promise<CachedRecordSummary | null> {
  const cached = recordScanCache.get(dir);
  if (cached && cached.mtimeMs === mtimeMs) return cached;
  const record = await readRecord(dir).catch(() => null);
  if (!record) return null;
  const pids: number[] = [];
  if (!record.closed) {
    if (record.run?.pid) pids.push(record.run.pid);
    if (record.run?.holder?.pid) pids.push(record.run.holder.pid);
  }
  const summary: CachedRecordSummary = {
    mtimeMs,
    closed: record.closed !== null,
    closedAt: record.closed?.at ?? null,
    closedBy: record.closed?.by ?? null,
    pids,
  };
  if (recordScanCache.size >= 4096) recordScanCache.clear();
  recordScanCache.set(dir, summary);
  return summary;
}

/**
 * Finds open runners and recently modified/closed runners (last 24 h) in a
 * deterministic order (open first, then newest closed). When no runtime folder
 * is available (e.g. non-login SSH without XDG_RUNTIME_DIR), uses the mtime
 * cache to check all records so older idle open runners are never missed.
 */
async function collectRunnerCandidates(
  session: string,
  env: Env,
  explicitIds?: string[],
): Promise<{ openPids: number[]; errorCheckIds: string[] }> {
  checkName("session name", session);
  const agentsDir = join(sessionsDir(env), session, "agents");
  let socketsDir: string | null = null;
  try {
    socketsDir = sessionPaths(session, env).sockets;
  } catch {
    // Runtime dir may be unset in tests or minimal SSH environments.
  }
  const cutoff = Date.now() - RECENT_RUNNER_MS;
  const openIds: string[] = [];
  const closedCandidates: { id: string; at: number }[] = [];
  const openPids: number[] = [];

  if (explicitIds) {
    const valid = [...new Set(explicitIds.filter(isName))];
    await runBounded(valid, SCAN_CONCURRENCY, async (id) => {
      const dir = join(agentsDir, id);
      const st = await stat(join(dir, RECORD)).catch(() => null);
      if (!st) return;
      const summary = await readRecordSummary(dir, st.mtimeMs);
      if (!summary) return;
      if (!summary.closed) {
        openIds.push(id);
        openPids.push(...summary.pids);
      } else {
        closedCandidates.push({ id, at: summary.closedAt ?? st.mtimeMs });
      }
    });
  } else {
    const [socketNames, agentNames] = await Promise.all([
      socketsDir
        ? readdir(socketsDir).catch((): string[] | null => null)
        : Promise.resolve(null),
      readdir(agentsDir).catch((): string[] => []),
    ]);
    const hasSocketsDir = socketNames !== null;
    const socketIds = new Set<string>();
    if (socketNames) {
      for (const name of socketNames) {
        if (name.endsWith(".sock")) {
          const id = name.slice(0, -".sock".length);
          if (isName(id)) socketIds.add(id);
        }
      }
    }

    const validAgents = agentNames.filter(isName);
    await runBounded(validAgents, SCAN_CONCURRENCY, async (id) => {
      const dir = join(agentsDir, id);
      const st = await stat(join(dir, RECORD)).catch(() => null);
      if (!st) return;
      // When the sockets folder exists, any open runner has a socket there,
      // so unchanged closed folders older than 24 h need not be opened.
      if (hasSocketsDir && !socketIds.has(id) && st.mtimeMs < cutoff) return;
      const summary = await readRecordSummary(dir, st.mtimeMs);
      if (!summary) return;
      if (!summary.closed) {
        openIds.push(id);
        openPids.push(...summary.pids);
      } else if (
        (summary.closedAt ?? st.mtimeMs) >= cutoff ||
        (st.mtimeMs >= cutoff && summary.closedBy === "error")
      ) {
        closedCandidates.push({ id, at: summary.closedAt ?? st.mtimeMs });
      }
    });
  }

  openIds.sort();
  closedCandidates.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  const errorCheckIds = [...openIds, ...closedCandidates.map((c) => c.id)];

  return { openPids, errorCheckIds };
}

/** Runs an async callback over items with bounded concurrency. */
async function runBounded<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const idx = next++;
        await fn(items[idx] as T);
      }
    },
  );
  await Promise.all(workers);
}
