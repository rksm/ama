import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppLogBatchItem } from "../shared/status.ts";
import {
  type ConsoleLike,
  installAppLogCapture,
  installEarlyAppLogCapture,
  MAX_APP_LOG_ENTRY_CHARS,
} from "./logs.ts";

const dirs: string[] = [];
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ama-app-logs-"));
  dirs.push(dir);
  return dir;
}

function makeFakeConsole() {
  const calls: string[] = [];
  const obj: ConsoleLike = {
    log: (...args) => calls.push(`log:${args.join(" ")}`),
    warn: (...args) => calls.push(`warn:${args.join(" ")}`),
    error: (...args) => calls.push(`error:${args.join(" ")}`),
  };
  return { obj, calls };
}

test("writes to rotating <userData>/logs/ama-app.log, rotates to .1 at maxFileBytes, and truncates oversized entries", () => {
  const dataDir = makeDataDir();
  const { obj: consoleObj } = makeFakeConsole();
  const proc = new EventEmitter();
  const capture = installAppLogCapture({
    dataDir,
    backendUrl: "http://127.0.0.1:4781",
    appId: "app-rot",
    maxFileBytes: 150,
    consoleObj,
    proc,
    fetchImpl: async () => ({ ok: true, status: 204 }),
    adoptEarly: false,
  });
  cleanups.push(() => capture.dispose());

  capture.record("info", "main", "first entry with some padding text", 1_000);
  capture.record("warn", "main", "second entry with some padding text", 2_000);
  capture.record("error", "main", "third entry triggers rotation here", 3_000);

  const backup = `${capture.logFile}.1`;
  expect(existsSync(capture.logFile)).toBe(true);
  expect(existsSync(backup)).toBe(true);
  const activeText = readFileSync(capture.logFile, "utf8");
  const backupText = readFileSync(backup, "utf8");
  expect(activeText).toContain("third entry triggers rotation here");
  expect(backupText).toContain("first entry with some padding text");

  // Oversized entry is truncated cleanly instead of blowing up file size.
  capture.record("info", "main", "z".repeat(MAX_APP_LOG_ENTRY_CHARS + 500));
  const afterOversize = readFileSync(capture.logFile, "utf8");
  expect(afterOversize).toContain(" …(truncated)");
  expect(afterOversize.length).toBeLessThan(MAX_APP_LOG_ENTRY_CHARS + 200);
});

test("captures console, uncaughtExceptionMonitor, and WebContents events, supports console: false for tabs, and requeues failed uploads silently", async () => {
  const dataDir = makeDataDir();
  const { obj: consoleObj, calls } = makeFakeConsole();
  const proc = new EventEmitter();
  const posted: {
    url: string;
    origin: string | null;
    items: AppLogBatchItem[];
  }[] = [];
  let mode: "ok" | "throw" | "503" | "400" = "ok";
  let currentAppId = "ama-42";

  const capture = installAppLogCapture({
    dataDir,
    backendUrl: "http://127.0.0.1:4791",
    appId: () => currentAppId,
    flushIntervalMs: 5_000,
    maxBatchSize: 50,
    consoleObj,
    proc,
    fetchImpl: async (input, init) => {
      if (mode === "throw") throw new Error("ECONNREFUSED");
      if (mode === "503") return { ok: false, status: 503 };
      if (mode === "400") return { ok: false, status: 400 };
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as {
        items: AppLogBatchItem[];
      };
      posted.push({
        url: String(input),
        origin: headers.get("origin"),
        items: body.items,
      });
      return { ok: true, status: 204 };
    },
    adoptEarly: false,
    now: () => 123_456,
  });
  cleanups.push(() => capture.dispose());

  // Does not attach unhandledRejection listener (leaves Node/Electron handling intact).
  expect(proc.listenerCount("unhandledRejection")).toBe(0);
  expect(proc.listenerCount("uncaughtExceptionMonitor")).toBe(1);

  // Console capture forwards and records.
  consoleObj.log("started %d", 1);
  consoleObj.warn("heads up");
  consoleObj.error("oops");
  expect(calls).toEqual(["log:started %d 1", "warn:heads up", "error:oops"]);

  // Process error capture (both uncaughtException and escalated unhandledRejection).
  proc.emit("uncaughtExceptionMonitor", new Error("boom"), "uncaughtException");
  proc.emit(
    "uncaughtExceptionMonitor",
    "rejected-reason",
    "unhandledRejection",
  );

  // Strip WebContents with console capture enabled.
  const stripWc = new EventEmitter();
  const detachStrip = capture.attachWebContents(stripWc, "strip", {
    console: true,
  });
  stripWc.emit("console-message", {
    level: "info",
    message: "ignore info",
    lineNumber: 1,
    sourceId: "strip.js",
  });
  stripWc.emit("console-message", {
    level: "warning",
    message: "strip warn",
    lineNumber: 12,
    sourceId: "strip.js",
  });
  stripWc.emit("console-message", {}, 3, "legacy err", 9, "old.js");

  // Tab WebContents with console: false (crashes & failed loads only; no console duplication).
  const tabWc = new EventEmitter();
  const detachTab = capture.attachWebContents(tabWc, "tab:t1", {
    console: false,
  });
  tabWc.emit("render-process-gone", {}, { reason: "crashed", exitCode: 139 });
  tabWc.emit("did-fail-load", {}, -3, "ERR_ABORTED", "http://127.0.0.1/", true); // ignored
  tabWc.emit(
    "did-fail-load",
    {},
    -102,
    "ERR_CONNECTION_REFUSED",
    "http://127.0.0.1/",
    true,
  );
  tabWc.emit(
    "did-fail-load",
    {},
    -102,
    "ERR_CONNECTION_REFUSED",
    "data:text/html,hi",
    true,
  ); // ignored
  tabWc.emit("console-message", {
    level: "error",
    message: "tab console error should not duplicate page capture",
    lineNumber: 1,
    sourceId: "frame.js",
  });

  await capture.flush();
  expect(posted).toHaveLength(1);
  expect(posted[0]?.url).toBe("http://127.0.0.1:4791/api/app/ama-42/logs");
  expect(posted[0]?.origin).toBe("http://127.0.0.1:4791");
  expect(posted[0]?.items.map((i) => [i.level, i.source, i.text])).toEqual([
    ["info", "main", "started 1"],
    ["warn", "main", "heads up"],
    ["error", "main", "oops"],
    ["error", "main", expect.stringContaining("uncaughtException:")],
    ["error", "main", "unhandledRejection: rejected-reason"],
    ["warn", "strip", "strip warn (strip.js:12)"],
    ["error", "strip", "legacy err (old.js:9)"],
    ["error", "tab:t1", "render-process-gone (reason=crashed, exitCode=139)"],
    [
      "error",
      "tab:t1",
      "did-fail-load (-102 ERR_CONNECTION_REFUSED) http://127.0.0.1/",
    ],
  ]);

  // Network error and HTTP 503 both fail silently without logging recursively
  // AND requeue entries for when the backend recovers.
  mode = "throw";
  const callsBefore = calls.length;
  capture.record("error", "main", "during restart");
  await capture.flush();
  expect(calls.length).toBe(callsBefore);
  expect(posted).toHaveLength(1);

  mode = "503";
  await capture.flush();
  expect(posted).toHaveLength(1);

  // Dynamic appId update is picked up on next successful flush.
  currentAppId = "ama-real-id";
  mode = "ok";
  await capture.flush();
  expect(posted).toHaveLength(2);
  expect(posted[1]?.url).toBe("http://127.0.0.1:4791/api/app/ama-real-id/logs");
  expect(posted[1]?.items.map((i) => i.text)).toEqual(["during restart"]);

  // Permanent 4xx rejection drops the bad batch so later entries still upload.
  mode = "400";
  capture.record("info", "main", "rejected batch");
  await capture.flush();
  expect(posted).toHaveLength(2);
  mode = "ok";
  capture.record("info", "main", "after 400");
  await capture.flush();
  expect(posted).toHaveLength(3);
  expect(posted[2]?.items.map((i) => i.text)).toEqual(["after 400"]);

  // Detaching WebContents stops capturing its events.
  detachStrip();
  detachTab();
  tabWc.emit("render-process-gone", {}, { reason: "killed", exitCode: 9 });
  await capture.flush();
  expect(posted).toHaveLength(3);
});

test("dispose detaches cleanly and flushes queued entries across live logic swaps without double-wrapping", async () => {
  const dataDir = makeDataDir();
  const { obj: consoleObj } = makeFakeConsole();
  const origLog = consoleObj.log;
  const proc = new EventEmitter();

  const early = installEarlyAppLogCapture({ consoleObj, proc, now: () => 500 });
  cleanups.push(() => early.dispose());
  consoleObj.warn("early boot warning");

  const posted1: AppLogBatchItem[] = [];
  const cap1 = installAppLogCapture({
    dataDir,
    backendUrl: "http://127.0.0.1:4791",
    appId: "app-swap",
    flushIntervalMs: 60_000,
    consoleObj,
    proc,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        items: AppLogBatchItem[];
      };
      posted1.push(...body.items);
      return { ok: true, status: 204 };
    },
    adoptEarly: true,
    now: () => 1_000,
  });
  consoleObj.log("from logic 1");

  // Dispose logic 1: flushes queued entries best-effort and restores console/process.
  cap1.dispose();
  cap1.dispose(); // idempotent
  await Bun.sleep(10);
  expect(posted1.map((i) => [i.source, i.text])).toEqual([
    ["bootstrap", "early boot warning"],
    ["main", "from logic 1"],
  ]);
  expect(consoleObj.log).toBe(origLog);
  expect(proc.listenerCount("uncaughtExceptionMonitor")).toBe(0);

  // Attach logic 2: exactly one wrapper, no duplicates.
  const posted2: AppLogBatchItem[] = [];
  const cap2 = installAppLogCapture({
    dataDir,
    backendUrl: "http://127.0.0.1:4791",
    appId: "app-swap",
    consoleObj,
    proc,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        items: AppLogBatchItem[];
      };
      posted2.push(...body.items);
      return { ok: true, status: 204 };
    },
    adoptEarly: true,
    now: () => 2_000,
  });
  cleanups.push(() => cap2.dispose());
  consoleObj.log("from logic 2");
  await cap2.flush();
  expect(posted2.map((i) => [i.source, i.text])).toEqual([
    ["main", "from logic 2"],
  ]);
  expect(proc.listenerCount("uncaughtExceptionMonitor")).toBe(1);
});

test("flushes automatically when maxBatchSize is reached", async () => {
  const dataDir = makeDataDir();
  const { obj: consoleObj } = makeFakeConsole();
  const proc = new EventEmitter();
  const batches: number[] = [];

  const capture = installAppLogCapture({
    dataDir,
    backendUrl: "http://127.0.0.1:4791",
    appId: "app-batch",
    flushIntervalMs: 60_000,
    maxBatchSize: 3,
    consoleObj,
    proc,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        items: AppLogBatchItem[];
      };
      batches.push(body.items.length);
      return { ok: true, status: 204 };
    },
    adoptEarly: false,
  });
  cleanups.push(() => capture.dispose());

  capture.record("info", "main", "1");
  capture.record("info", "main", "2");
  expect(batches).toEqual([]);
  capture.record("info", "main", "3");
  await Bun.sleep(10);
  expect(batches).toEqual([3]);
});
