import { describe, expect, test } from "bun:test";
import type { HealthIssue, LogEntry } from "../shared/status.ts";
import {
  type LogLinkSpec,
  logHref,
  logSpecOfBufferPath,
  logTargetLabel,
} from "./agent-links.ts";
import { formatConsoleArgs, installPageLogCapture } from "./page-logs.ts";
import {
  activeLogSource,
  buildClosedRunnersUrl,
  buildLogChunkUrl,
  buildLogEditorRequest,
  buildLogStreamUrl,
  compileLogFilter,
  defaultFollowFor,
  filterLogEntries,
  formatBytes,
  formatCpu,
  formatEntriesForCopy,
  formatLoad,
  formatLogTime,
  hasTransientIssues,
  markdownLinkForLog,
  matchesComponentFilter,
  nextLogSource,
  shortCommit,
  statusRowKey,
  stripAnsi,
  withLogSource,
  worstIssueSeverity,
} from "./status-helpers.ts";

describe("logHref and logSpecOfBufferPath", () => {
  const cases: LogLinkSpec[] = [
    { kind: "runner", machine: "storm", id: "alpha-1" },
    { kind: "runner", machine: "storm", id: "alpha-1", source: "unit" },
    { kind: "runner", machine: "agent-1", id: "b-2", source: "merged" },
    { kind: "server", machine: "storm" },
    { kind: "server", machine: "airy", source: "journal" },
    { kind: "server", machine: "storm", source: "ring" },
    { kind: "watch", machine: "agent-1" },
    { kind: "live", machine: "storm" },
    { kind: "app", id: "app-123" },
    { kind: "page", id: "deadbeef" },
    { kind: "subsystem", name: "copilot" },
    { kind: "subsystem", name: "quota" },
  ];

  test("round-trips every valid LogLinkSpec through /status/log/...", () => {
    for (const spec of cases) {
      const href = logHref(spec);
      expect(href.startsWith("/status/log/")).toBe(true);
      expect(logSpecOfBufferPath(href)).toEqual(spec);
    }
  });

  test("rejects malformed buffer paths", () => {
    for (const bad of [
      "/status",
      "/status/log/",
      "/status/log/runner/storm",
      "/status/log/runner/storm/BAD_ID",
      "/status/log/runner/storm/ok-1?source=bogus",
      "/status/log/watch/storm?source=unit",
      "/status/log/subsystem/nope",
      "/status/log/app/BAD!",
      "/status/log/runner/storm/%E0%A4%A",
    ]) {
      expect(logSpecOfBufferPath(bad)).toBeNull();
    }
  });

  test("logTargetLabel formats readable names", () => {
    expect(
      logTargetLabel({
        kind: "runner",
        machine: "storm",
        id: "a-1",
        source: "unit",
      }),
    ).toBe("storm:a-1 · unit journal");
    expect(
      logTargetLabel({ kind: "server", machine: "airy", source: "journal" }),
    ).toBe("airy server · OS service log");
    expect(logTargetLabel({ kind: "subsystem", name: "copilot" })).toBe(
      "copilot subsystem",
    );
  });
});

describe("status-log pure helpers", () => {
  test("URL builders preserve source and append lines/before/after cleanly", () => {
    const unit: LogLinkSpec = {
      kind: "runner",
      machine: "storm",
      id: "a-1",
      source: "unit",
    };
    expect(buildLogChunkUrl(unit, { lines: 200, before: "cur-1" })).toBe(
      "/api/status/logs/runner/storm/a-1?source=unit&lines=200&before=cur-1",
    );
    expect(buildLogStreamUrl(unit, "tail-9")).toBe(
      "/api/status/logs/runner/storm/a-1/stream?source=unit&after=tail-9",
    );
    expect(buildLogEditorRequest(unit)).toEqual({
      url: "/api/status/logs/runner/storm/a-1/editor",
      body: { source: "unit" },
    });

    const sub: LogLinkSpec = { kind: "subsystem", name: "quota" };
    expect(buildLogChunkUrl(sub)).toBe(
      "/api/status/logs/subsystem/quota?lines=500",
    );
    expect(buildLogStreamUrl(sub)).toBe(
      "/api/status/logs/subsystem/quota/stream",
    );
    expect(buildLogEditorRequest(sub)).toEqual({
      url: "/api/status/logs/subsystem/quota/editor",
      body: {},
    });
  });

  test("source helpers switch and cycle runner and server sources", () => {
    const runner: LogLinkSpec = { kind: "runner", machine: "storm", id: "a-1" };
    expect(activeLogSource(runner)).toBe("runner");
    const u = nextLogSource(runner);
    expect(u).toEqual({
      kind: "runner",
      machine: "storm",
      id: "a-1",
      source: "unit",
    });
    if (!u) throw new Error("expected runner unit source");
    expect(nextLogSource(u)).toEqual({
      kind: "runner",
      machine: "storm",
      id: "a-1",
      source: "merged",
    });
    expect(withLogSource(u, "runner")).toEqual(runner);

    const server: LogLinkSpec = { kind: "server", machine: "storm" };
    expect(nextLogSource(server)).toEqual({
      kind: "server",
      machine: "storm",
      source: "journal",
    });
    expect(nextLogSource({ kind: "watch", machine: "agent-1" })).toBeNull();
  });

  test("filtering handles level, plain substring, regex, invalid regex, and ANSI", () => {
    const entries: LogEntry[] = [
      {
        ts: 1000,
        level: "info",
        source: "runner",
        text: "\x1b[32mboot ok\x1b[0m",
      },
      { ts: 2000, level: "warn", source: "unit", text: "slow response" },
      {
        ts: 3000,
        level: "error",
        source: "runner",
        text: "\x1b[31mCRASH: boom\x1b[0m",
      },
    ];
    expect(stripAnsi("\x1b[31mCRASH: boom\x1b[0m")).toBe("CRASH: boom");

    expect(
      filterLogEntries(entries, { level: "warn", query: "", regex: false })
        .entries,
    ).toHaveLength(2);
    expect(
      filterLogEntries(entries, { level: "error", query: "", regex: false })
        .entries,
    ).toHaveLength(1);
    expect(
      filterLogEntries(entries, {
        level: "all",
        query: "crash",
        regex: false,
      }).entries.map((e) => e.ts),
    ).toEqual([3000]);
    expect(
      filterLogEntries(entries, {
        level: "all",
        query: "boot|slow",
        regex: true,
      }).entries.map((e) => e.ts),
    ).toEqual([1000, 2000]);

    const bad = compileLogFilter("[unclosed", true);
    expect(bad.ok).toBe(false);
    const badFiltered = filterLogEntries(entries, {
      level: "error",
      query: "[unclosed",
      regex: true,
    });
    expect(badFiltered.error).toBeTruthy();
    expect(badFiltered.entries).toHaveLength(1);
  });

  test("formatLogTime, formatEntriesForCopy, markdownLinkForLog, defaultFollowFor", () => {
    const now = new Date(2026, 11, 5, 16, 30, 0).getTime();
    const sameDay = new Date(2026, 11, 5, 9, 5, 4).getTime();
    const prevDay = new Date(2026, 11, 4, 23, 1, 2).getTime();
    expect(formatLogTime(null, now)).toBe("");
    expect(formatLogTime(sameDay, now)).toBe("09:05:04");
    expect(formatLogTime(prevDay, now)).toBe("Dec 4 23:01:02");

    expect(
      formatEntriesForCopy(
        [
          {
            ts: sameDay,
            level: "info",
            source: "runner",
            text: "\x1b[1mhi\x1b[0m",
          },
        ],
        now,
      ),
    ).toBe("09:05:04 [runner] hi");

    expect(
      markdownLinkForLog(
        { kind: "runner", machine: "storm", id: "x-1", source: "unit" },
        "my-agent",
      ),
    ).toBe("[my-agent · unit journal](ama:log:runner:storm:x-1?source=unit)");

    expect(defaultFollowFor({ kind: "live", machine: "storm" })).toBe(false);
    expect(defaultFollowFor({ kind: "server", machine: "storm" })).toBe(true);
    expect(
      defaultFollowFor({ kind: "runner", machine: "storm", id: "a" }, false),
    ).toBe(false);
  });
});

describe("status page pure helpers", () => {
  test("formatters and filters", () => {
    expect(formatBytes(null)).toBe("—");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(142 * 1024 * 1024)).toBe("142 MB");
    expect(formatBytes(4.5 * 1024 * 1024 * 1024)).toBe("4.5 GB");
    expect(formatCpu(null)).toBe("—");
    expect(formatCpu(1.44)).toBe("1.4%");
    expect(formatCpu(42.8)).toBe("43%");
    expect(formatLoad([0.4, 1.25, 0.999])).toBe("0.40 1.25 1.00");
    expect(shortCommit("abcdef1234567890")).toBe("abcdef1");

    expect(
      matchesComponentFilter(["storm", "copilot", "running"], "cop storm"),
    ).toBe(true);
    expect(matchesComponentFilter(["storm", "copilot"], "airy")).toBe(false);

    expect(
      statusRowKey({
        kind: "runner",
        machine: "storm",
        id: "a-1",
        source: "unit",
      }),
    ).toBe("ama:log:runner:storm:a-1");

    expect(
      buildClosedRunnersUrl({
        machine: "storm",
        q: "bug",
        limit: 50,
        offset: 100,
      }),
    ).toBe(
      "/api/status/runners?machine=storm&closed=all&q=bug&limit=50&offset=100",
    );
    expect(
      buildClosedRunnersUrl({ machine: "all", q: "", limit: 50, offset: 0 }),
    ).toBe("/api/status/runners?closed=all&limit=50&offset=0");
  });

  test("health issue helpers", () => {
    const persistent: HealthIssue = {
      id: "1",
      kind: "runner-crashed",
      severity: "error",
      persistent: true,
      machine: "storm",
      title: "Runner crashed",
      detail: "exit 1",
      at: 100,
      logLink: "ama:log:runner:storm:a-1",
    };
    const transient: HealthIssue = {
      id: "2",
      kind: "page-error",
      severity: "warn",
      persistent: false,
      machine: null,
      title: "Page warning",
      detail: "warn",
      at: 200,
      logLink: "ama:log:page:abcd",
    };
    expect(hasTransientIssues([persistent])).toBe(false);
    expect(hasTransientIssues([persistent, transient])).toBe(true);
    expect(worstIssueSeverity([])).toBeNull();
    expect(worstIssueSeverity([transient])).toBe("warn");
    expect(worstIssueSeverity([transient, persistent])).toBe("error");
  });
});

describe("page log capture", () => {
  test("batches console.warn and console.error, avoids upload feedback loops, and restores cleanly", async () => {
    expect(formatConsoleArgs(["hello", { a: 1 }])).toBe('hello {"a":1}');

    const sent: { url: string; body: { path: string; items: unknown[] } }[] =
      [];
    const target = new EventTarget();
    const warns: unknown[][] = [];
    const errors: unknown[][] = [];
    const origWarn = (...args: unknown[]) => warns.push(args);
    const origError = (...args: unknown[]) => errors.push(args);
    const fakeConsole = { warn: origWarn, error: origError };

    const uninstall = installPageLogCapture({
      pageId: "p-1234",
      getPath: () => "/status",
      flushMs: 10,
      maxQueue: 3,
      target,
      consoleObj: fakeConsole,
      fetchFn: async (input, init) => {
        sent.push({
          url: input,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        // Even if the upload fails, it must never re-enter console.error.
        throw new Error("network down");
      },
    });

    fakeConsole.warn("first warn");
    fakeConsole.error("second err");
    fakeConsole.warn("third warn");
    fakeConsole.error("fourth err"); // pushes out "first warn" (maxQueue=3)

    await Bun.sleep(30);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("/api/pages/p-1234/logs");
    expect(sent[0]?.body.path).toBe("/status");
    expect(sent[0]?.body.items).toHaveLength(3);
    expect(warns).toHaveLength(2);
    expect(errors).toHaveLength(2);

    uninstall();
    expect(fakeConsole.warn).toBe(origWarn);
    expect(fakeConsole.error).toBe(origError);
  });

  test("splits large batches under maxBatchBytes and captures errors arriving during in-flight POST", async () => {
    const rawBatches: string[] = [];
    const sent: { items: { text: string }[] }[] = [];
    let releaseFirst: (() => void) | undefined;
    let calls = 0;
    const target = new EventTarget();
    const fakeConsole: Pick<Console, "warn" | "error"> = {
      warn: () => {},
      error: () => {},
    };

    const uninstall = installPageLogCapture({
      pageId: "p-batch",
      getPath: () => "/status",
      flushMs: 5,
      maxBatchBytes: 250,
      target,
      consoleObj: fakeConsole,
      fetchFn: async (_input, init) => {
        calls++;
        const raw = String(init?.body ?? "{}");
        rawBatches.push(raw);
        sent.push(JSON.parse(raw));
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { ok: true };
      },
    });

    // Two medium messages (~205 bytes each) exceed maxBatchBytes=250 together, so they split into 2 batches.
    fakeConsole.error("a".repeat(120));
    fakeConsole.error("b".repeat(120));
    await Bun.sleep(20);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    // Log another error while the first POST is still in flight — must NOT be dropped.
    fakeConsole.error("during-flight");
    releaseFirst?.();
    await Bun.sleep(30);

    expect(rawBatches.length).toBeGreaterThanOrEqual(2);
    for (const raw of rawBatches) {
      expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(250);
    }
    const texts = sent.flatMap((b) => b.items.map((i) => i.text));
    expect(texts).toContain("a".repeat(120));
    expect(texts).toContain("b".repeat(120));
    expect(texts).toContain("during-flight");

    uninstall();
  });
});
