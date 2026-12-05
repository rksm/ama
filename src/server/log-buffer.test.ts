import { expect, test } from "bun:test";
import { parseLogLine } from "../runner/logs.ts";
import type { LogEntry } from "../shared/status.ts";
import {
  ClientLogStore,
  installConsoleCapture,
  LogBuffer,
  MAX_LOG_ENTRY_CHARS,
  readBoundedLines,
  StatusLogs,
} from "./log-buffer.ts";

test("LogBuffer assigns monotonic seq, caps entries, truncates oversized text, and paginates backwards", () => {
  const buf = new LogBuffer(5);
  expect(buf.slice()).toEqual({
    entries: [],
    hasMore: false,
    nextBefore: null,
    tailCursor: null,
  });

  for (let i = 1; i <= 7; i++) {
    buf.push({ level: "info", source: "srv", text: `line ${i}`, ts: i * 100 });
  }
  expect(buf.size).toBe(5);
  expect(buf.lastSeq).toBe(7);

  // Latest 2 entries: seq 6, 7.
  const page1 = buf.slice({ lines: 2 });
  expect(page1.entries.map((e) => e.seq)).toEqual([6, 7]);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextBefore).toBe("6");
  expect(page1.tailCursor).toBe("7");

  // Previous 2 entries before 6: seq 4, 5.
  const page2 = buf.slice({ lines: 2, before: page1.nextBefore });
  expect(page2.entries.map((e) => e.seq)).toEqual([4, 5]);
  expect(page2.hasMore).toBe(true);
  expect(page2.nextBefore).toBe("4");
  expect(page2.tailCursor).toBe("7");

  // Remaining entry before 4: seq 3 (1 and 2 were evicted).
  const page3 = buf.slice({ lines: 2, before: page2.nextBefore });
  expect(page3.entries.map((e) => e.seq)).toEqual([3]);
  expect(page3.hasMore).toBe(false);
  expect(page3.nextBefore).toBeNull();
  expect(page3.tailCursor).toBe("7");

  // Invalid or out-of-range before cursor returns empty chunk cleanly.
  expect(buf.slice({ before: "not-a-number" }).entries).toEqual([]);
  expect(buf.slice({ before: "1" }).entries).toEqual([]);

  // after() returns entries strictly after the cursor.
  expect(buf.after("5").map((e) => e.seq)).toEqual([6, 7]);
  expect(buf.after("7")).toEqual([]);
  expect(buf.after(null)).toEqual([]);

  // Oversized text is truncated cleanly.
  const huge = "x".repeat(MAX_LOG_ENTRY_CHARS + 500);
  const pushed = buf.info("srv", huge, 800);
  expect(pushed.text.length).toBeLessThanOrEqual(MAX_LOG_ENTRY_CHARS);
  expect(pushed.text).toEndWith(" …(truncated)");
});

test("readBoundedLines bounds runaway lines without newlines and preserves short lines", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode("short\n"));
      controller.enqueue(enc.encode(`${"a".repeat(100)}\n`));
      controller.enqueue(enc.encode(`${"b".repeat(29)}\rX\n`));
      controller.enqueue(enc.encode("tail"));
      controller.close();
    },
  });
  const got: string[] = [];
  await readBoundedLines(stream, (line) => got.push(line), 30);
  expect(got).toHaveLength(4);
  expect(got[0]).toBe("short");
  expect(got[1]?.length).toBeLessThanOrEqual(30);
  expect(got[1]).toEndWith(" …(truncated)");
  expect(got[2]?.length).toBeLessThanOrEqual(30);
  expect(got[2]).toEndWith(" …(truncated)");
  expect(got[2]?.includes("\0")).toBe(false);
  expect(got[3]).toBe("tail");
});

test("LogBuffer subscribe receives live entries, isolates errors, and recentErrors filters by timestamp", () => {
  const buf = new LogBuffer(10);
  const seen: LogEntry[] = [];
  const unsub1 = buf.subscribe((e) => seen.push(e));
  const unsub2 = buf.subscribe(() => {
    throw new Error("bad subscriber");
  });

  buf.info("srv", "ok", 1_000);
  buf.warn("srv", "warn", 2_000);
  buf.error("srv", "err1", 3_000);
  buf.error("srv", "err2", 4_000);

  expect(seen.map((e) => e.text)).toEqual(["ok", "warn", "err1", "err2"]);
  expect(buf.recentErrors(2_500).map((e) => e.text)).toEqual(["err1", "err2"]);
  expect(buf.recentErrors(3_500).map((e) => e.text)).toEqual(["err2"]);
  expect(buf.recentErrors(5_000)).toEqual([]);
  expect(buf.counts()).toEqual({
    errors: 2,
    warns: 1,
    lastErrorAt: 4_000,
    lastWarnAt: 2_000,
    lastAt: 4_000,
  });

  unsub1();
  unsub2();
  buf.info("srv", "after-unsub", 5_000);
  expect(seen).toHaveLength(4);
});

test("installConsoleCapture with stamp times each line that it forwards", () => {
  const origError = console.error;
  const forwarded: string[] = [];
  console.error = (...args: unknown[]) => forwarded.push(args.join(" "));
  const uninstall = installConsoleCapture(new LogBuffer(20), "server", true);
  const before = Date.now();
  try {
    console.error("reading %s failed\n  at %s", "x", "read.ts");
  } finally {
    uninstall();
    console.error = origError;
  }
  // As the macOS service log reader reads the file back.
  const entries = forwarded
    .join("\n")
    .split("\n")
    .map((line) => parseLogLine(line, "journal", false));
  expect(entries.map((e) => [e.level, e.text])).toEqual([
    ["error", "reading x failed"],
    ["info", "at read.ts"],
  ]);
  for (const e of entries) {
    expect(e.ts).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);
    expect(e.ts).toBeLessThanOrEqual(Date.now());
  }
});

test("installConsoleCapture intercepts console without recursion and restores cleanly", () => {
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  const forwarded: string[] = [];
  console.log = (...args: unknown[]) => forwarded.push(`log:${args.join(" ")}`);
  console.warn = (...args: unknown[]) =>
    forwarded.push(`warn:${args.join(" ")}`);
  console.error = (...args: unknown[]) =>
    forwarded.push(`err:${args.join(" ")}`);

  const buf = new LogBuffer(20);
  let uninstall: (() => void) | null = null;
  try {
    uninstall = installConsoleCapture(buf, "server");
    // A subscriber that itself logs must not recurse back into buf.push().
    buf.subscribe(() => {
      console.log("reentrant");
    });

    console.log("hello %s", "world");
    console.warn("careful", 42);
    console.error("boom");

    const entries = buf.slice().entries;
    expect(entries.map((e) => [e.level, e.source, e.text])).toEqual([
      ["info", "server", "hello world"],
      ["warn", "server", "careful 42"],
      ["error", "server", "boom"],
    ]);
    expect(forwarded).toContain("log:hello %s world");
    expect(forwarded).toContain("log:reentrant");
    expect(forwarded).toContain("warn:careful 42");
    expect(forwarded).toContain("err:boom");

    uninstall();
    uninstall(); // idempotent
    const before = buf.size;
    console.log("after restore");
    expect(buf.size).toBe(before);
  } finally {
    uninstall?.();
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
});

test("ClientLogStore retains disconnected pages with warn/error for 15 min capped at 20, never resurrects closed clients on late ingest, and keeps counts consistent with buffer", () => {
  let now = 1_000_000;
  const store = new ClientLogStore({
    maxEntries: 3,
    retainDisconnectedMs: 15 * 60_000,
    maxDisconnected: 20,
    retainOnlyWithIssues: true,
    defaultSource: "page",
    now: () => now,
  });

  // Subscribe before the page ever logs anything.
  const live: LogEntry[] = [];
  const unsub = store.subscribe("p-live", (e) => live.push(e));
  store.connect("p-live", { path: "/status" });
  store.ingest("p-live", {}, [{ level: "error", text: "first error" }]);
  expect(live.map((e) => e.text)).toEqual(["first error"]);
  unsub();

  // Counts stay consistent when old errors are evicted from the ring buffer.
  store.ingest("p-live", {}, [
    { level: "info", text: "a" },
    { level: "info", text: "b" },
    { level: "info", text: "c" },
  ]);
  expect(store.get("p-live")?.errorCount).toBe(0);

  // Healthy page (info only) is dropped immediately on disconnect.
  store.connect("p-clean", { path: "/" });
  store.ingest("p-clean", {}, [{ level: "info", text: "hello" }]);
  store.disconnect("p-clean");
  expect(store.get("p-clean")).toBeNull();
  expect(store.listDisconnected()).toEqual([]);

  // Page with a warning is retained on disconnect, and a late unload batch does
  // NOT flip it back to connected.
  store.connect("p-warn", { path: "/notes" });
  store.ingest("p-warn", {}, [{ level: "warn", text: "slow render" }]);
  store.disconnect("p-warn");
  store.ingest("p-warn", {}, [{ level: "error", text: "unload error" }]);
  expect(store.get("p-warn")?.connected).toBe(false);
  expect(store.listDisconnected().map((r) => r.id)).toEqual(["p-warn"]);
  expect(store.read("p-warn").entries.map((e) => e.text)).toEqual([
    "slow render",
    "unload error",
  ]);

  // Unknown client IDs ingested without connect() start disconnected and are
  // bounded by the disconnected cap and TTL.
  for (let i = 1; i <= 21; i++) {
    now += 1_000;
    store.ingest(`p-${i}`, { path: `/p/${i}` }, [
      { level: "error", text: `err ${i}` },
    ]);
  }
  const disc = store.listDisconnected();
  expect(disc).toHaveLength(20);
  expect(disc.some((r) => r.id === "p-warn")).toBe(false);
  expect(disc.some((r) => r.id === "p-1")).toBe(false);
  expect(disc[0]?.id).toBe("p-21");

  // Advance clock past 15 minutes: all disconnected entries expire.
  now += 15 * 60_000;
  expect(store.listDisconnected()).toEqual([]);
  // Still-connected page remains.
  expect(store.get("p-live")?.connected).toBe(true);
});

test("StatusLogs initializes server, pages, apps, subsystems, lazy watches, and clamps ack timestamp", () => {
  let now = 50_000;
  const logs = new StatusLogs({ now: () => now });
  expect(logs.ackedAt).toBe(0);

  logs.server.error("server", "server oops", 40_000);
  expect(logs.server.recentErrors(logs.ackedAt)).toHaveLength(1);

  expect(logs.ack()).toBe(50_000);
  expect(logs.ackedAt).toBe(50_000);
  expect(logs.server.recentErrors(logs.ackedAt)).toHaveLength(0);

  // Older timestamp does not move ackedAt backwards.
  expect(logs.ack(10_000)).toBe(50_000);

  // Future timestamp or Infinity is clamped to current clock.
  expect(logs.ack(999_999)).toBe(50_000);
  expect(logs.ack(Number.POSITIVE_INFINITY)).toBe(50_000);

  now = 60_000;
  // Apps retain info-only logs across disconnects / before stream connects.
  logs.apps.ingest("app-info", {}, [{ level: "info", text: "boot ok" }]);
  expect(logs.apps.read("app-info").entries.map((e) => e.text)).toEqual([
    "boot ok",
  ]);
  logs.apps.ingest("app-1", {}, [{ level: "error", text: "app crash" }]);
  expect(logs.apps.recentErrors(logs.ackedAt)).toHaveLength(1);

  const w1 = logs.watch("agent-1");
  const w2 = logs.watch("agent-1");
  expect(w1).toBe(w2);
  expect(logs.watchIds()).toEqual(["agent-1"]);

  expect(Object.keys(logs.subsystems).sort()).toEqual([
    "auto",
    "copilot",
    "mcp",
    "quota",
  ]);
});
