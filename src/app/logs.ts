// Ama desktop app main-process log capture (STATUS.org, "Log capture"):
// writes to a rotating local log file (<userData>/logs/ama-app.log and .1,
// rotating at 2 MB), captures main-process console/process errors and
// WebContents failures/warnings/errors, and batches entries to
// POST <backendUrl>/api/app/<appId>/logs without recursive error logging.
//
// Uses only Node built-ins and pure shared types (no runtime Electron imports)
// so unit tests run directly under Bun and logic.ts bundles cleanly.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import type { AppLogBatchItem, LogLevel } from "../shared/status.ts";

/** Global symbol used by bootstrap.ts (or an eval handshake) to share its appId without changing AppHost/BOOTSTRAP. */
export const APP_ID_SYMBOL = Symbol.for("ama.app.id");

/** Global symbol holding early-boot log capture state for handoff into logic.ts. */
export const EARLY_LOGS_SYMBOL = Symbol.for("ama.app.earlyLogs");

/** Rotate <userData>/logs/ama-app.log into ama-app.log.1 at 2 MiB. */
export const DEFAULT_MAX_LOG_FILE_BYTES = 2 * 1024 * 1024;
/** Flush batched entries to the backend every 500 ms. */
export const DEFAULT_FLUSH_INTERVAL_MS = 500;
/** Maximum retry backoff when the backend is unavailable (30 s). */
const MAX_RETRY_BACKOFF_MS = 30_000;
/** Flush immediately once a batch reaches 50 entries. */
export const DEFAULT_MAX_BATCH_SIZE = 50;
/** Maximum queued entries kept in memory while the backend is unreachable. */
export const DEFAULT_MAX_QUEUE_SIZE = 500;
/** Maximum UTF-16 character length kept for a single entry (protects file rotation and upload memory). */
export const MAX_APP_LOG_ENTRY_CHARS = 16_384;
const TRUNCATED_SUFFIX = " …(truncated)";
/** Maximum early-boot entries buffered before logic.ts attaches. */
const DEFAULT_EARLY_MAX = 200;

/** Minimal emitter interface compatible with Node's `process` and test doubles. */
export interface ProcessLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(
    event: string,
    listener: (...args: unknown[]) => void,
  ): unknown;
}

/** Minimal emitter interface compatible with Electron's `WebContents` and test doubles. */
export interface WebContentsLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(
    event: string,
    listener: (...args: unknown[]) => void,
  ): unknown;
  isDestroyed?(): boolean;
}

/** Minimal console interface for dependency injection in tests. */
export interface ConsoleLike {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<{ ok: boolean; status: number }>;

export interface EarlyAppLogCapture {
  /** Drains buffered early-boot items and detaches the early hooks so logic.ts can take over. */
  handoff(): AppLogBatchItem[];
  /** Detaches early hooks without draining. */
  dispose(): void;
}

export interface WebContentsAttachOptions {
  /** Whether to capture `console-message` warnings and errors (default true). Set false for dashboard tabs that run browser page capture. */
  console?: boolean;
}

export interface AppLogCaptureOptions {
  /** App userData directory; logs are written under `<dataDir>/logs/ama-app.log`. */
  dataDir: string;
  /** Dashboard backend origin URL (e.g. `http://127.0.0.1:4781`). */
  backendUrl: string | URL;
  /** Stable ID (or getter) for this running Ama app instance (matches /api/app/events?app-id=...). */
  appId: string | (() => string);
  maxFileBytes?: number;
  flushIntervalMs?: number;
  maxBatchSize?: number;
  maxQueueSize?: number;
  consoleObj?: ConsoleLike;
  proc?: ProcessLike;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Whether to drain & hand off any early-boot capture installed on globalThis (default true). */
  adoptEarly?: boolean;
}

export interface AppLogCapture {
  /** Path to the active local log file (`<dataDir>/logs/ama-app.log`). */
  readonly logFile: string;
  /** Records one entry manually (writes to file and queues for backend upload). */
  record(level: LogLevel, source: string, text: string, ts?: number): void;
  /** Hooks crash, load-failure, and optional console warn/error events on an Electron WebContents. */
  attachWebContents(
    wc: WebContentsLike,
    label: string,
    options?: WebContentsAttachOptions,
  ): () => void;
  /** Flushes queued entries to the backend immediately; requeues silently on failure. */
  flush(): Promise<void>;
  /** Detaches all console, process, WebContents, and timer hooks cleanly. */
  dispose(): void;
}

const globals = globalThis as Record<symbol, unknown>;

function truncateText(text: string): string {
  if (text.length <= MAX_APP_LOG_ENTRY_CHARS) return text;
  const keep = Math.max(0, MAX_APP_LOG_ENTRY_CHARS - TRUNCATED_SUFFIX.length);
  return `${text.slice(0, keep)}${TRUNCATED_SUFFIX}`;
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.stack || err.message || String(err);
  return format(err);
}

function formatLogLines(item: AppLogBatchItem): string {
  const ts = new Date(item.ts ?? Date.now()).toISOString();
  const lvl = item.level.toUpperCase();
  const src = item.source || "main";
  const lines = item.text.replace(/\r\n/g, "\n").split("\n");
  return `${lines.map((line) => `${ts} ${lvl} [${src}] ${line}`).join("\n")}\n`;
}

/**
 * Installs lightweight pre-attach capture in bootstrap.ts before logic.ts loads.
 * Buffered entries are drained and handed off when logic.ts calls
 * `installAppLogCapture()`, ensuring no double-wrapping of console/process.
 *
 * Uses `uncaughtExceptionMonitor` (not `unhandledRejection`) so Node/Electron's
 * default error reporting and escalation stay unchanged while still capturing
 * both uncaught exceptions and escalated unhandled rejections.
 */
export function installEarlyAppLogCapture(
  options: {
    maxEntries?: number;
    consoleObj?: ConsoleLike;
    proc?: ProcessLike;
    now?: () => number;
  } = {},
): EarlyAppLogCapture {
  const existing = globals[EARLY_LOGS_SYMBOL] as EarlyAppLogCapture | undefined;
  if (existing) return existing;

  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_EARLY_MAX);
  const consoleObj = options.consoleObj ?? console;
  const proc = options.proc ?? (process as unknown as ProcessLike);
  const now = options.now ?? (() => Date.now());
  const buffer: AppLogBatchItem[] = [];
  let capturing = false;
  let disposed = false;

  const push = (level: LogLevel, source: string, text: string): void => {
    if (disposed) return;
    buffer.push({ ts: now(), level, source, text: truncateText(text) });
    if (buffer.length > maxEntries) {
      buffer.splice(0, buffer.length - maxEntries);
    }
  };

  const origLog = consoleObj.log;
  const origWarn = consoleObj.warn;
  const origError = consoleObj.error;

  const wrap =
    (level: LogLevel, orig: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      orig.apply(consoleObj, args);
      if (capturing || disposed) return;
      capturing = true;
      try {
        push(level, "bootstrap", format(...args));
      } finally {
        capturing = false;
      }
    };

  const wrappedLog = wrap("info", origLog);
  const wrappedWarn = wrap("warn", origWarn);
  const wrappedError = wrap("error", origError);
  consoleObj.log = wrappedLog;
  consoleObj.warn = wrappedWarn;
  consoleObj.error = wrappedError;

  const onUncaught = (err: unknown, origin: unknown) => {
    const kind = String(origin ?? "uncaughtException");
    push("error", "bootstrap", `${kind}: ${formatError(err)}`);
  };
  proc.on("uncaughtExceptionMonitor", onUncaught);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (consoleObj.log === wrappedLog) consoleObj.log = origLog;
    if (consoleObj.warn === wrappedWarn) consoleObj.warn = origWarn;
    if (consoleObj.error === wrappedError) consoleObj.error = origError;
    proc.removeListener("uncaughtExceptionMonitor", onUncaught);
    if (globals[EARLY_LOGS_SYMBOL] === capture) {
      delete globals[EARLY_LOGS_SYMBOL];
    }
  };

  const capture: EarlyAppLogCapture = {
    handoff() {
      const drained = buffer.splice(0);
      dispose();
      return drained;
    },
    dispose,
  };

  globals[EARLY_LOGS_SYMBOL] = capture;
  return capture;
}

/**
 * Installs full desktop app log capture (rotating file + batched backend POST +
 * console/process/WebContents hooks). Returns a handle with `dispose()` for
 * clean detachment during live logic swaps.
 */
export function installAppLogCapture(
  options: AppLogCaptureOptions,
): AppLogCapture {
  const adoptEarly = options.adoptEarly ?? true;
  const early = adoptEarly
    ? (globals[EARLY_LOGS_SYMBOL] as EarlyAppLogCapture | undefined)
    : undefined;
  // Hand off early capture BEFORE wrapping console/process to avoid double-wrapping.
  const earlyItems = early ? early.handoff() : [];

  const logsDir = join(options.dataDir, "logs");
  const logFile = join(logsDir, "ama-app.log");
  const backupFile = join(logsDir, "ama-app.log.1");
  const maxFileBytes = Math.max(
    1,
    Math.floor(options.maxFileBytes ?? DEFAULT_MAX_LOG_FILE_BYTES),
  );
  const flushIntervalMs = Math.max(
    10,
    Math.floor(options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS),
  );
  const maxBatchSize = Math.max(
    1,
    Math.floor(options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE),
  );
  const maxQueueSize = Math.max(
    maxBatchSize,
    Math.floor(options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE),
  );
  const consoleObj = options.consoleObj ?? console;
  const proc = options.proc ?? (process as unknown as ProcessLike);
  const fetchImpl: FetchLike | undefined =
    options.fetchImpl ??
    (typeof globalThis.fetch === "function"
      ? (input, init) => globalThis.fetch(input, init)
      : undefined);
  const now = options.now ?? (() => Date.now());
  const rawAppId = options.appId;
  const getAppId: () => string =
    typeof rawAppId === "function" ? rawAppId : () => rawAppId;

  const backend =
    options.backendUrl instanceof URL
      ? options.backendUrl
      : new URL(options.backendUrl);
  const uploadUrl = () =>
    new URL(`/api/app/${encodeURIComponent(getAppId())}/logs`, backend).href;

  let dirReady = false;
  let currentBytes = -1;
  let capturing = false;
  let disposed = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let retryDelayMs = flushIntervalMs;
  const queue: AppLogBatchItem[] = [];
  const wcCleanups = new Set<() => void>();

  function writeToFile(item: AppLogBatchItem): void {
    try {
      if (!dirReady) {
        mkdirSync(logsDir, { recursive: true });
        dirReady = true;
      }
      if (currentBytes < 0) {
        try {
          currentBytes = statSync(logFile).size;
        } catch {
          currentBytes = 0;
        }
      }
      const chunk = formatLogLines(item);
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (currentBytes > 0 && currentBytes + chunkBytes > maxFileBytes) {
        try {
          renameSync(logFile, backupFile);
        } catch {
          // Ignore rotation races if the file disappeared.
        }
        currentBytes = 0;
      }
      appendFileSync(logFile, chunk, "utf8");
      currentBytes += chunkBytes;
    } catch {
      // Never throw or call console.* on file write errors.
    }
  }

  function scheduleFlush(delayMs = flushIntervalMs): void {
    if (disposed || flushTimer !== null || queue.length === 0) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flush();
    }, delayMs);
    flushTimer.unref?.();
  }

  function record(
    level: LogLevel,
    source: string,
    text: string,
    ts = now(),
  ): void {
    if (disposed) return;
    const item: AppLogBatchItem = {
      ts,
      level,
      source,
      text: truncateText(text),
    };
    writeToFile(item);
    queue.push(item);
    if (queue.length > maxQueueSize) {
      queue.splice(0, queue.length - maxQueueSize);
    }
    if (queue.length >= maxBatchSize && retryDelayMs === flushIntervalMs) {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      void flush();
    } else {
      scheduleFlush(retryDelayMs);
    }
  }

  function isRetryableStatus(status: number): boolean {
    return status >= 500 || status === 404 || status === 408 || status === 429;
  }

  async function flush(): Promise<void> {
    if (inFlight) return inFlight;
    if (queue.length === 0 || !fetchImpl) return;
    const batch = queue.splice(0, maxBatchSize);
    let retryableFailure = false;
    const run = (async () => {
      try {
        const res = await fetchImpl(uploadUrl(), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: backend.origin,
          },
          body: JSON.stringify({ items: batch }),
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          retryableFailure = isRetryableStatus(res.status);
        }
      } catch {
        // Fail silently when the backend is restarting or unreachable.
        retryableFailure = true;
      }
      if (retryableFailure) {
        queue.unshift(...batch);
        if (queue.length > maxQueueSize) {
          queue.splice(0, queue.length - maxQueueSize);
        }
        retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_BACKOFF_MS);
      } else {
        retryDelayMs = flushIntervalMs;
      }
    })().finally(() => {
      inFlight = null;
      if (!disposed && queue.length > 0) {
        if (!retryableFailure && queue.length >= maxBatchSize) void flush();
        else scheduleFlush(retryableFailure ? retryDelayMs : flushIntervalMs);
      }
    });
    inFlight = run;
    return run;
  }

  const origLog = consoleObj.log;
  const origWarn = consoleObj.warn;
  const origError = consoleObj.error;

  const wrap =
    (level: LogLevel, orig: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      orig.apply(consoleObj, args);
      if (capturing || disposed) return;
      capturing = true;
      try {
        record(level, "main", format(...args));
      } finally {
        capturing = false;
      }
    };

  const wrappedLog = wrap("info", origLog);
  const wrappedWarn = wrap("warn", origWarn);
  const wrappedError = wrap("error", origError);
  consoleObj.log = wrappedLog;
  consoleObj.warn = wrappedWarn;
  consoleObj.error = wrappedError;

  // Use uncaughtExceptionMonitor so Node/Electron keeps its normal handling
  // for uncaught exceptions and escalated unhandled rejections.
  const onUncaught = (err: unknown, origin: unknown) => {
    const kind = String(origin ?? "uncaughtException");
    record("error", "main", `${kind}: ${formatError(err)}`);
  };
  proc.on("uncaughtExceptionMonitor", onUncaught);

  // Replay early-boot entries through the rotating log file and upload queue.
  for (const item of earlyItems) {
    record(item.level, item.source ?? "bootstrap", item.text, item.ts);
  }

  function attachWebContents(
    wc: WebContentsLike,
    label: string,
    attachOptions: WebContentsAttachOptions = {},
  ): () => void {
    if (disposed) return () => {};
    let active = true;
    const captureConsole = attachOptions.console ?? true;

    const onGone = (_event: unknown, details: unknown) => {
      const d = (details ?? {}) as { reason?: unknown; exitCode?: unknown };
      const reason = typeof d.reason === "string" ? d.reason : "unknown";
      const exitCode =
        typeof d.exitCode === "number" ? String(d.exitCode) : "?";
      record(
        "error",
        label,
        `render-process-gone (reason=${reason}, exitCode=${exitCode})`,
      );
    };

    const onFailLoad = (
      _event: unknown,
      errorCode: unknown,
      errorDescription: unknown,
      validatedURL: unknown,
      isMainFrame: unknown,
    ) => {
      if (errorCode === -3) return; // ERR_ABORTED: cancelled navigation
      const url = typeof validatedURL === "string" ? validatedURL : "";
      if (url.startsWith("data:")) return;
      const desc =
        typeof errorDescription === "string" && errorDescription
          ? errorDescription
          : `Error ${String(errorCode)}`;
      const level: LogLevel = isMainFrame === false ? "warn" : "error";
      record(
        level,
        label,
        `did-fail-load (${String(errorCode)} ${desc})${url ? ` ${url}` : ""}`,
      );
    };

    // Supports both Electron 35+ Event<WebContentsConsoleMessageEventParams>
    // and legacy positional (event, level: number, message, line, sourceId).
    const onConsoleMessage = (
      details: unknown,
      legacyLevel?: unknown,
      legacyMessage?: unknown,
      legacyLine?: unknown,
      legacySourceId?: unknown,
    ) => {
      const obj = (details ?? {}) as {
        level?: unknown;
        message?: unknown;
        lineNumber?: unknown;
        sourceId?: unknown;
      };
      let level: LogLevel | null = null;
      let message = "";
      let lineNumber: number | null = null;
      let sourceId = "";

      if (typeof obj.level === "string" && typeof obj.message === "string") {
        if (obj.level === "warning") level = "warn";
        else if (obj.level === "error") level = "error";
        message = obj.message;
        lineNumber = typeof obj.lineNumber === "number" ? obj.lineNumber : null;
        sourceId = typeof obj.sourceId === "string" ? obj.sourceId : "";
      } else if (
        typeof legacyLevel === "number" &&
        typeof legacyMessage === "string"
      ) {
        if (legacyLevel === 2) level = "warn";
        else if (legacyLevel >= 3) level = "error";
        message = legacyMessage;
        lineNumber = typeof legacyLine === "number" ? legacyLine : null;
        sourceId = typeof legacySourceId === "string" ? legacySourceId : "";
      }
      if (!level) return;
      const loc = sourceId
        ? ` (${sourceId}${lineNumber !== null ? `:${lineNumber}` : ""})`
        : "";
      record(level, label, `${message}${loc}`);
    };

    wc.on("render-process-gone", onGone);
    wc.on("did-fail-load", onFailLoad);
    if (captureConsole) wc.on("console-message", onConsoleMessage);

    const detach = () => {
      if (!active) return;
      active = false;
      wcCleanups.delete(detach);
      try {
        if (!wc.isDestroyed?.()) {
          wc.removeListener("render-process-gone", onGone);
          wc.removeListener("did-fail-load", onFailLoad);
          if (captureConsole) {
            wc.removeListener("console-message", onConsoleMessage);
          }
        }
      } catch {
        // Ignore already-destroyed WebContents.
      }
    };
    wcCleanups.add(detach);
    return detach;
  }

  function dispose(): void {
    if (disposed) return;
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    // Best-effort flush of one batch when idle before detaching across a live swap.
    if (queue.length > 0 && !inFlight && retryDelayMs === flushIntervalMs) {
      void flush();
    }
    disposed = true;
    if (consoleObj.log === wrappedLog) consoleObj.log = origLog;
    if (consoleObj.warn === wrappedWarn) consoleObj.warn = origWarn;
    if (consoleObj.error === wrappedError) consoleObj.error = origError;
    proc.removeListener("uncaughtExceptionMonitor", onUncaught);
    for (const detach of [...wcCleanups]) detach();
    wcCleanups.clear();
  }

  return {
    logFile,
    record,
    attachWebContents,
    flush,
    dispose,
  };
}
