// Browser page error and warning capture (STATUS.org, "Log capture").
// Hooks window error, unhandledrejection, console.warn, and console.error,
// batches items every ~500 ms, and POSTs them to POST /api/pages/:id/logs.
// Carefully avoids feedback loops if uploading fails, caps keepalive payloads
// under the 64 KiB browser limit, and returns an uninstall function so unit
// tests can restore the originals cleanly.

import type { LogLevel, PageLogBatchItem } from "../shared/status.ts";

const DEFAULT_FLUSH_MS = 500;
const DEFAULT_MAX_QUEUE = 200;
const MAX_TEXT_CHARS = 4_000;
/** Cap per-batch payload well under the browser 64 KiB keepalive/beacon limit. */
const DEFAULT_MAX_BATCH_BYTES = 48 * 1024;

/** Formats one value passed to console.warn / console.error safely. */
function formatArg(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error)
    return value.stack || `${value.name}: ${value.message}`;
  if (value === null || value === undefined || typeof value !== "object") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Formats console arguments into one capped log line. */
export function formatConsoleArgs(args: readonly unknown[]): string {
  const joined = args.map(formatArg).join(" ");
  return joined.length > MAX_TEXT_CHARS
    ? `${joined.slice(0, MAX_TEXT_CHARS - 1)}…`
    : joined;
}

const utf8Bytes = (text: string): number =>
  new TextEncoder().encode(text).length;

/**
 * Takes a prefix of `queue` whose serialized `{ path, items }` payload fits
 * within `maxBytes` (always taking at least one item so a single large item
 * cannot stall the queue).
 */
function takeBatch(
  queue: PageLogBatchItem[],
  path: string,
  maxBytes: number,
): string {
  const taken: PageLogBatchItem[] = [];
  while (queue.length > 0) {
    const next = queue[0];
    if (!next) break;
    const candidate = JSON.stringify({ path, items: [...taken, next] });
    if (taken.length > 0 && utf8Bytes(candidate) > maxBytes) break;
    queue.shift();
    taken.push(next);
  }
  return JSON.stringify({ path, items: taken });
}

export interface PageLogCaptureOptions {
  pageId: string;
  getPath: () => string;
  fetchFn?: (
    input: string,
    init?: RequestInit,
  ) => Promise<Pick<Response, "ok">>;
  flushMs?: number;
  maxQueue?: number;
  maxBatchBytes?: number;
  target?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  consoleObj?: Pick<Console, "warn" | "error">;
}

/**
 * Installs error/warn capture for the current page and returns an uninstall
 * function that restores the original console methods and removes listeners.
 */
export function installPageLogCapture(
  options: PageLogCaptureOptions,
): () => void {
  const {
    pageId,
    getPath,
    fetchFn = (input, init) => fetch(input, init),
    flushMs = DEFAULT_FLUSH_MS,
    maxQueue = DEFAULT_MAX_QUEUE,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
    target = window,
    consoleObj = console,
  } = options;

  const endpoint = `/api/pages/${encodeURIComponent(pageId)}/logs`;
  const origWarn = consoleObj.warn;
  const origError = consoleObj.error;
  const queue: PageLogBatchItem[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let uninstalled = false;
  let inSyncCapture = false;

  function scheduleFlush(delay = flushMs): void {
    if (uninstalled || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, delay);
  }

  function enqueue(level: LogLevel, source: string, text: string): void {
    if (uninstalled || inSyncCapture || !text) return;
    const trimmed =
      text.length > MAX_TEXT_CHARS
        ? `${text.slice(0, MAX_TEXT_CHARS - 1)}…`
        : text;
    if (queue.length >= maxQueue) queue.shift();
    queue.push({ ts: Date.now(), level, source, text: trimmed });
    scheduleFlush();
  }

  async function flush(): Promise<void> {
    if (uninstalled || !queue.length) return;
    const body = takeBatch(queue, getPath(), maxBatchBytes);
    if (queue.length > 0) scheduleFlush(0);
    // Keep the re-entrancy guard synchronous so errors occurring elsewhere
    // while the POST is in flight are still captured normally.
    let pending: Promise<Pick<Response, "ok">>;
    inSyncCapture = true;
    try {
      pending = fetchFn(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
    } catch {
      return;
    } finally {
      inSyncCapture = false;
    }
    try {
      await pending;
    } catch {
      // Never log upload failures: that would create a feedback loop.
    }
  }

  const onError = (event: Event) => {
    const err = event as ErrorEvent;
    const location =
      err.filename && err.lineno
        ? ` (${err.filename}:${err.lineno}${err.colno ? `:${err.colno}` : ""})`
        : "";
    const detail =
      err.error instanceof Error
        ? err.error.stack || `${err.error.name}: ${err.error.message}`
        : `${err.message || "Uncaught error"}${location}`;
    enqueue("error", "onerror", detail);
  };

  const onRejection = (event: Event) => {
    const rej = event as PromiseRejectionEvent;
    const reason = formatConsoleArgs([rej.reason]);
    enqueue("error", "unhandledrejection", `Unhandled rejection: ${reason}`);
  };

  const onPageHide = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!queue.length) return;
    // Keep unload upload strictly under the 64 KiB beacon/keepalive limit.
    const payload = takeBatch(queue, getPath(), maxBatchBytes);
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.sendBeacon === "function"
    ) {
      try {
        const sent = navigator.sendBeacon(
          endpoint,
          new Blob([payload], { type: "application/json" }),
        );
        if (sent) return;
      } catch {
        // Fall through to keepalive fetch.
      }
    }
    inSyncCapture = true;
    try {
      void fetchFn(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    } catch {
      // Ignore synchronously thrown errors during unload.
    } finally {
      inSyncCapture = false;
    }
  };

  consoleObj.warn = (...args: unknown[]) => {
    origWarn.apply(consoleObj, args);
    enqueue("warn", "console.warn", formatConsoleArgs(args));
  };

  consoleObj.error = (...args: unknown[]) => {
    origError.apply(consoleObj, args);
    enqueue("error", "console.error", formatConsoleArgs(args));
  };

  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  target.addEventListener("pagehide", onPageHide);

  return () => {
    if (uninstalled) return;
    uninstalled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    queue.length = 0;
    consoleObj.warn = origWarn;
    consoleObj.error = origError;
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
    target.removeEventListener("pagehide", onPageHide);
  };
}
