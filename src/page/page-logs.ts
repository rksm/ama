// Browser page error and warning capture (STATUS.org, "Log capture").
// Hooks window error, unhandledrejection, console.warn, and console.error,
// batches items every ~500 ms, and POSTs them to POST /api/pages/:id/logs.
// Carefully avoids feedback loops if uploading fails, and returns an
// uninstall function so unit tests can restore the originals cleanly.

import type { LogLevel, PageLogBatchItem } from "../shared/status.ts";

const DEFAULT_FLUSH_MS = 500;
const DEFAULT_MAX_QUEUE = 200;
const MAX_TEXT_CHARS = 4_000;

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

export interface PageLogCaptureOptions {
  pageId: string;
  getPath: () => string;
  fetchFn?: (
    input: string,
    init?: RequestInit,
  ) => Promise<Pick<Response, "ok">>;
  flushMs?: number;
  maxQueue?: number;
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
    target = window,
    consoleObj = console,
  } = options;

  const endpoint = `/api/pages/${encodeURIComponent(pageId)}/logs`;
  const origWarn = consoleObj.warn;
  const origError = consoleObj.error;
  const queue: PageLogBatchItem[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let uninstalled = false;
  let inCapture = false;

  function enqueue(level: LogLevel, source: string, text: string): void {
    if (uninstalled || inCapture || !text) return;
    const trimmed =
      text.length > MAX_TEXT_CHARS
        ? `${text.slice(0, MAX_TEXT_CHARS - 1)}…`
        : text;
    if (queue.length >= maxQueue) queue.shift();
    queue.push({ ts: Date.now(), level, source, text: trimmed });
    if (timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        void flush();
      }, flushMs);
    }
  }

  async function flush(): Promise<void> {
    if (!queue.length) return;
    const items = queue.splice(0, queue.length);
    const body = JSON.stringify({ path: getPath(), items });
    inCapture = true;
    try {
      await fetchFn(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
      });
    } catch {
      // Never log upload failures: that would create a feedback loop.
    } finally {
      inCapture = false;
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
    const items = queue.splice(0, queue.length);
    const payload = JSON.stringify({ path: getPath(), items });
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.sendBeacon === "function"
    ) {
      try {
        navigator.sendBeacon(
          endpoint,
          new Blob([payload], { type: "application/json" }),
        );
        return;
      } catch {
        // Fall through to keepalive fetch.
      }
    }
    inCapture = true;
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
      inCapture = false;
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
