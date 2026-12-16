// Unit & integration tests for Internal Status & Logs (src/server/status.ts).
// Uses stand-ins and temp folders only — never touches systemd, SSH, $EDITOR,
// or Robert's config/state folders.

import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HealthIssue,
  LogChunk,
  LogEntry,
  MachineProbe,
  StatusRunnersPage,
  StatusSnapshot,
} from "../shared/status.ts";
import { countTraffic, resetTraffic } from "../shared/traffic.ts";
import { Cleaner } from "./cleanup.ts";
import { ClosedList } from "./closed.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import type { ConversationReader } from "./conversation.ts";
import { testMcpBackend } from "./fixtures/mcp.ts";
import { record } from "./fixtures/record.ts";
import { Switcher } from "./harness.ts";
import { installConsoleCapture, StatusLogs } from "./log-buffer.ts";
import { CommandFailed, type MachineClient, type Target } from "./machine.ts";
import { McpManager } from "./mcp.ts";
import { PageStreams } from "./page-streams.ts";
import { QuotaEventLog } from "./quota-events.ts";
import { agentOf, type RecordView } from "./records.ts";
import { type RefreshClient, Refresher } from "./refresh.ts";
import { saver } from "./saved.ts";
import { serve } from "./server.ts";
import { Store } from "./state.ts";
import {
  isOwnServiceUnit,
  type LiveUndo,
  loadStatusIssues,
  type ProbeLocal,
  type RestartDashboard,
  realLiveUndo,
  realRestartDashboard,
  type SavedStatusIssues,
  StatusService,
  type SyncMachine,
  statusIssuesFile,
  UNDO_HELPER_SCRIPT,
  undoSystemdSetenvArgs,
} from "./status.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAgent(
  id: string,
  patch: Partial<RecordView> = {},
  runnerPatch: Partial<RecordView["runner"]> = {},
): RecordView {
  const base = agentOf(
    record({
      id,
      name: `agent-${id}`,
      run: {
        pid: 4100,
        version: "1111111111111111111111111111111111111111",
        startedAt: 1_000,
        bootId: "boot-1",
        holder: {
          proto: 1,
          pid: 4000,
          version: "1111111111111111111111111111111111111111",
          startedAt: 900,
        },
      },
    }),
  );
  return {
    ...base,
    workspaceId: "w1",
    harness: "claude",
    status: "idle",
    ...patch,
    runner: {
      ...base.runner,
      ...runnerPatch,
    },
  };
}

interface SetupOptions {
  now?: () => number;
  probeLocal?: ProbeLocal;
  probeIntervalMs?: number;
  restartDashboard?: RestartDashboard;
  liveUndo?: LiveUndo;
  syncMachine?: SyncMachine;
  remoteRun?: MachineClient["run"];
  remoteRunStream?: MachineClient["runStream"];
  remoteCall?: MachineClient["call"];
  localCall?: MachineClient["call"];
  withEditor?: boolean;
  metaRepo?: string | null;
  savedIssues?: SavedStatusIssues;
  saveIssues?: () => void;
}

function setup(opts: SetupOptions = {}) {
  const root = makeTempDir("ama-status-test-");
  const stateDir = join(root, "state");
  const runtimeDir = join(root, "runtime");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    AMA_STATE_DIR: stateDir,
    AMA_RUNTIME_DIR: runtimeDir,
    XDG_RUNTIME_DIR: runtimeDir,
  };

  let currentTime = 1_700_000_000_000;
  const now = opts.now ?? (() => currentTime);
  const advanceTime = (ms: number) => {
    currentTime += ms;
  };

  const local: Target = {
    id: "local",
    label: "storm",
    session: "ama-test-status",
    ssh: null,
  };
  const remote: Target = {
    id: "agent-1",
    label: "agent-1",
    session: "remote-sess",
    ssh: ["ssh", "agent-1"],
    live: true,
  };
  const remote2: Target = {
    id: "airy",
    label: "airy",
    session: "airy-sess",
    ssh: ["ssh", "airy"],
    live: true,
  };
  const targets: Target[] = [local, remote, remote2];

  const closed = new ClosedList([]);
  const store = new Store(targets, undefined, closed);
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      metaRepo: opts.metaRepo ?? null,
    },
    null,
  );
  store.setStatus("local", "online", null);
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents: [
      makeAgent("alpha-1", { status: "working" }),
      // Hidden sub-agent should still appear in /api/status runners!
      makeAgent("worker-1", { status: "idle" }, { parent: "alpha-1" }),
    ],
  });
  store.setStatus("agent-1", "online", null);
  store.applySnapshot("agent-1", { workspaces: [], agents: [] });
  store.setStatus("airy", "offline", "ssh: no route", now() + 60_000);

  const logs = new StatusLogs({ now });
  const pages = new PageStreams({ logs });
  const quotaEvents = new QuotaEventLog(null, [
    {
      kind: "patch",
      at: now() - 5_000,
      provider: "claude",
      accountId: "acc-1",
      label: "acct1",
      tier: "behind",
      fromPriority: 0,
      toPriority: 1,
      reason: "behind pace",
    },
  ]);

  let localReconnects = 0;
  let remoteReconnects = 0;
  const localCalls: { id: string; req: Record<string, unknown> }[] = [];
  const remoteCalls: { id: string; req: Record<string, unknown> }[] = [];

  const localClient: MachineClient = {
    async call(id, req) {
      localCalls.push({ id, req });
      if (opts.localCall) return opts.localCall(id, req);
      return { ok: true };
    },
    async run() {
      return "";
    },
    stream: () => ({ stop() {} }),
    reconnect() {
      localReconnects++;
    },
    stop() {},
  };

  const remoteClient: MachineClient = {
    async call(id, req) {
      remoteCalls.push({ id, req });
      if (opts.remoteCall) return opts.remoteCall(id, req);
      return { ok: true };
    },
    async run(args, stdin, timeoutMs) {
      if (opts.remoteRun) return opts.remoteRun(args, stdin, timeoutMs);
      if (args[0] === "agent" && args[1] === "machine-status") {
        const probe: MachineProbe = {
          platform: "linux",
          load: [0.5, 0.4, 0.3],
          diskFreeBytes: 50_000_000_000,
          diskTotalBytes: 100_000_000_000,
          liveCurrent: "2222222222222222222222222222222222222222",
          liveLastGood: "2222222222222222222222222222222222222222",
          service: {
            unit: "all-my-agents.service",
            running: true,
            pid: 9001,
            startedAt: now() - 3600_000,
          },
          processes: {
            9001: { cpuPct: 1.5, rssBytes: 64 * 1024 * 1024 },
          },
          runnerUnitErrors: {},
        };
        return JSON.stringify(probe);
      }
      return "";
    },
    stream: () => ({ stop() {} }),
    ...(opts.remoteRunStream ? { runStream: opts.remoteRunStream } : {}),
    reconnect() {
      remoteReconnects++;
    },
    stop() {},
  };

  const machines = new Map<string, MachineClient>([
    ["local", localClient],
    ["agent-1", remoteClient],
    ["airy", remoteClient],
  ]);

  let probeCount = 0;
  const defaultLocalProbe: ProbeLocal = async () => {
    probeCount++;
    return {
      platform: "linux",
      load: [1.1, 0.9, 0.7],
      diskFreeBytes: 80_000_000_000,
      diskTotalBytes: 200_000_000_000,
      liveCurrent: "1111111111111111111111111111111111111111",
      liveLastGood: "1111111111111111111111111111111111111111",
      service: {
        unit: "all-my-agents.service",
        running: true,
        pid: process.pid,
        startedAt: now() - 7200_000,
      },
      processes: {
        [process.pid]: { cpuPct: 2.3, rssBytes: 120 * 1024 * 1024 },
        4100: { cpuPct: 12.5, rssBytes: 300 * 1024 * 1024 },
        4000: { cpuPct: 0.5, rssBytes: 20 * 1024 * 1024 },
      },
      runnerUnitErrors: {},
    };
  };

  const editorLog = join(root, "editor-opened.txt");
  const editorScript = join(root, "fake-editor.sh");
  writeFileSync(
    editorScript,
    `#!/bin/sh\nprintf '%s\\n' "$1" >> "${editorLog}"\n`,
  );
  chmodSync(editorScript, 0o755);

  const refresher = new Refresher(store, targets, {
    client: {} as RefreshClient,
    concurrency: 2,
    machines: new Map(),
    log: logs.subsystems.auto,
  });
  const mcp = new McpManager(
    store,
    targets,
    machines,
    testMcpBackend(root),
    2_000,
    logs.subsystems.mcp,
  );

  const status = new StatusService({
    store,
    closed,
    targets,
    machines,
    logs,
    pages,
    refresher,
    quotaEvents,
    mcp,
    editor: opts.withEditor === false ? undefined : editorScript,
    env,
    now,
    startedAt: now() - 10_000,
    probeLocal: opts.probeLocal ?? defaultLocalProbe,
    probeIntervalMs: opts.probeIntervalMs ?? 80,
    remoteProbeIntervalMs: 0,
    issueDebounceMs: 15,
    restartDashboard: opts.restartDashboard,
    liveUndo: opts.liveUndo,
    syncMachine: opts.syncMachine,
    countUnitErrors: async () => 0,
    savedIssues: opts.savedIssues,
    saveIssues: opts.saveIssues,
  });

  const server = serve({
    port: 0,
    store,
    refresher,
    targets,
    machines,
    cleaner: new Cleaner(store),
    switcher: new Switcher(store, machines),
    conversations: {} as ConversationReader,
    save: () => {},
    closed,
    pages,
    mcp,
    status,
    editor: opts.withEditor === false ? undefined : editorScript,
  });

  cleanups.push(() => {
    status.stop();
    refresher.stop();
    mcp.stop();
    server.stop(true);
  });

  const base = `http://127.0.0.1:${server.port}`;
  const get = (path: string, signal?: AbortSignal) =>
    fetch(`${base}${path}`, { signal });
  const post = (path: string, body: unknown = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  return {
    root,
    stateDir,
    env,
    store,
    closed,
    logs,
    pages,
    quotaEvents,
    status,
    base,
    get,
    post,
    now,
    advanceTime,
    editorLog,
    get probeCount() {
      return probeCount;
    },
    get localReconnects() {
      return localReconnects;
    },
    get remoteReconnects() {
      return remoteReconnects;
    },
    localCalls,
    remoteCalls,
  };
}

/** Reads SSE frames (`event:` + `data:`) from a fetch Response stream. */
async function readSseEvents(
  res: Response,
  want: number,
  timeoutMs = 3_000,
): Promise<{ event: string; data: string; id?: string }[]> {
  if (!res.body) throw new Error("no response body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const events: { event: string; data: string; id?: string }[] = [];
  const deadline = Date.now() + timeoutMs;

  const parseFrames = () => {
    for (;;) {
      const idx = buf.indexOf("\n\n");
      if (idx === -1) break;
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = "message";
      let id: string | undefined;
      const dataLines: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("id:")) id = line.slice(3).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length > 0) {
        events.push({
          event,
          data: dataLines.join("\n"),
          ...(id !== undefined ? { id } : {}),
        });
      }
    }
  };

  try {
    while (events.length < want && Date.now() < deadline) {
      const result = await Promise.race([
        reader.read(),
        Bun.sleep(Math.max(10, deadline - Date.now())).then(() => null),
      ]);
      if (!result || result.done) break;
      buf += decoder.decode(result.value, { stream: true });
      parseFrames();
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return events;
}

// ---------------------------------------------------------------------------
// Page routes, Snapshot, & On-Demand OS Metrics Polling
// ---------------------------------------------------------------------------

test("GET /status and GET /status/log/* serve the frame page", async () => {
  const { get } = setup();
  for (const path of [
    "/status",
    "/status/log/server/storm",
    "/status/log/runner/storm/alpha-1",
    "/status/log/subsystem/copilot",
  ]) {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
  }
});

test("GET /api/status returns full runtime snapshot and runs ZERO polling without SSE subscribers", async () => {
  const ctx = setup({ probeIntervalMs: 30 });
  await Bun.sleep(80);
  // Zero periodic OS polling when no /status SSE subscriber is open.
  expect(ctx.probeCount).toBe(0);

  const res = await ctx.get("/api/status");
  expect(res.status).toBe(200);
  const snap = (await res.json()) as StatusSnapshot;
  expect(Array.isArray(snap.traffic)).toBe(true);
  expect(snap.servers).toHaveLength(1);
  expect(snap.servers[0]).toMatchObject({
    id: "local",
    machine: "storm",
    local: true,
    running: true,
    pid: process.pid,
    logLink: "ama:log:server:storm",
  });
  expect(snap.machines.map((m) => [m.id, m.online])).toEqual([
    ["local", true],
    ["agent-1", true],
    ["airy", false],
  ]);
  expect(snap.subsystems.map((s) => s.name)).toEqual([
    "copilot",
    "quota",
    "auto",
    "mcp",
  ]);
  // Includes both normal open runner and hidden sub-agent runner.
  expect(snap.runners.map((r) => r.id).sort()).toEqual(["alpha-1", "worker-1"]);
  expect(ctx.probeCount).toBe(0);

  // Traffic counts appear in GET /api/status sorted largest received bytes first.
  resetTraffic();
  countTraffic("agent-1", "reading the tasks", 100, 9_000, 12);
  countTraffic("local", "ama agent call", 50, 200, 3);
  const withTraffic = (await (
    await ctx.get("/api/status")
  ).json()) as StatusSnapshot;
  expect(withTraffic.traffic).toEqual([
    {
      machine: "agent-1",
      operation: "reading the tasks",
      calls: 1,
      sent: 100,
      received: 9_000,
      ms: 12,
    },
    {
      machine: "local",
      operation: "ama agent call",
      calls: 1,
      sent: 50,
      received: 200,
      ms: 3,
    },
  ]);

  // Explicit ?probe=1 runs probe once and caches within 3s.
  const probed = (await (
    await ctx.get("/api/status?probe=1")
  ).json()) as StatusSnapshot;
  expect(ctx.probeCount).toBe(1);
  expect(probed.machines[0]?.load).toEqual([1.1, 0.9, 0.7]);
  // Remote online machine with a dashboard service now appears in servers.
  expect(probed.servers.map((s) => s.machine)).toEqual(["storm", "agent-1"]);
  // Open runner combines logic + holder process metrics.
  const alpha = probed.runners.find((r) => r.id === "alpha-1");
  expect(alpha?.metrics).toEqual({
    cpuPct: 13,
    rssBytes: 320 * 1024 * 1024,
  });

  // Second ?probe=1 within 3s reuses cached probe.
  await ctx.get("/api/status?probe=1");
  expect(ctx.probeCount).toBe(1);

  // After advancing past 3s cache window, ?probe=1 probes again.
  ctx.advanceTime(3_500);
  await ctx.get("/api/status?probe=1");
  expect(ctx.probeCount).toBe(2);
});

test("GET /api/status/events polls OS metrics only while subscribed and stops on disconnect", async () => {
  const ctx = setup({ probeIntervalMs: 40 });
  expect(ctx.probeCount).toBe(0);

  const ac = new AbortController();
  const res = await ctx.get("/api/status/events", ac.signal);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");

  // Expect initial snapshot, initial issues, plus at least one probed snapshot.
  const events = await readSseEvents(res, 3, 2_000);
  ac.abort();
  expect(events[0]?.event).toBe("snapshot");
  expect(events[1]?.event).toBe("issues");
  expect(events.some((e, i) => i >= 2 && e.event === "snapshot")).toBe(true);
  expect(ctx.probeCount).toBeGreaterThanOrEqual(1);

  // Wait after disconnect and verify polling stopped completely.
  await Bun.sleep(60);
  const countAfterDisconnect = ctx.probeCount;
  await Bun.sleep(120);
  expect(ctx.probeCount).toBe(countAfterDisconnect);
});

test("remote machine with older ama degrades gracefully with probeNote and no HealthIssue", async () => {
  const ctx = setup({
    remoteRun: async (args) => {
      if (args[0] === "agent" && args[1] === "machine-status") {
        throw new CommandFailed("ama: no command agent machine-status", "");
      }
      return "";
    },
  });
  const snap = (await (
    await ctx.get("/api/status?probe=1")
  ).json()) as StatusSnapshot;
  const remote = snap.machines.find((m) => m.id === "agent-1");
  expect(remote?.online).toBe(true);
  expect(remote?.probeNote).toContain("sync or deploy ama");
  expect(snap.issues).toEqual([]);
});

// ---------------------------------------------------------------------------
// Closed Runners Pagination & Search
// ---------------------------------------------------------------------------

test("GET /api/status/runners paginates and filters closed runners lazily", async () => {
  const ctx = setup();
  const now = ctx.now();

  // Add 80 old closed runners (> 24h) + 5 recent closed runners across two machines.
  for (let i = 0; i < 80; i++) {
    const machine = i % 2 === 0 ? "local" : "agent-1";
    const label = machine === "local" ? "storm" : "agent-1";
    const id = `old-${String(i).padStart(3, "0")}`;
    ctx.closed.add({
      closedAt: now - 48 * 3600_000 - i * 1000,
      target: machine,
      machine: label,
      record: makeAgent(
        id,
        { name: `task-${i}` },
        {
          closed: {
            at: now - 48 * 3600_000 - i * 1000,
            by: "request",
            reason: "closed on request",
            turn: false,
            call: null,
          },
        },
      ),
      workspaceLabel: i === 5 ? "special-ws" : "alpha",
      labels: [],
      summary: null,
      manualStatus: null,
      lastActivity: null,
      outdated: false,
    });
  }
  for (let i = 0; i < 5; i++) {
    const id = `recent-${i}`;
    ctx.closed.add({
      closedAt: now - (i + 1) * 60_000,
      target: "local",
      machine: "storm",
      record: makeAgent(
        id,
        { name: `recent-${i}` },
        {
          closed: {
            at: now - (i + 1) * 60_000,
            by: i === 0 ? "error" : "request",
            reason: i === 0 ? "boom" : "closed on request",
            turn: false,
            call: null,
          },
        },
      ),
      workspaceLabel: "alpha",
      labels: [],
      summary: null,
      manualStatus: null,
      lastActivity: null,
      outdated: false,
    });
  }

  // Main /api/status only includes open (2) + recent closed (5), not the 80 old ones.
  const snap = (await (await ctx.get("/api/status")).json()) as StatusSnapshot;
  expect(snap.totalClosedRunners).toBe(85);
  expect(snap.runners).toHaveLength(7);

  // Page 1 of all closed runners.
  const page1 = (await (
    await ctx.get("/api/status/runners?closed=all&limit=20&offset=0")
  ).json()) as StatusRunnersPage;
  expect(page1.total).toBe(85);
  expect(page1.runners).toHaveLength(20);
  expect(page1.hasMore).toBe(true);
  expect(page1.runners[0]?.id).toBe("recent-0");

  // Last page.
  const lastPage = (await (
    await ctx.get("/api/status/runners?closed=all&limit=20&offset=80")
  ).json()) as StatusRunnersPage;
  expect(lastPage.runners).toHaveLength(5);
  expect(lastPage.hasMore).toBe(false);

  // Filter by machine & search query.
  const filtered = (await (
    await ctx.get("/api/status/runners?closed=all&machine=agent-1&q=special-ws")
  ).json()) as StatusRunnersPage;
  expect(filtered.total).toBe(1);
  expect(filtered.runners[0]?.id).toBe("old-005");

  // Filter failed only.
  const failed = (await (
    await ctx.get("/api/status/runners?closed=failed")
  ).json()) as StatusRunnersPage;
  expect(failed.runners.map((r) => r.id)).toEqual(["recent-0"]);

  // Bad params return 400.
  expect((await ctx.get("/api/status/runners?limit=-1")).status).toBe(400);
  expect((await ctx.get("/api/status/runners?offset=abc")).status).toBe(400);
  expect((await ctx.get("/api/status/runners?closed=invalid")).status).toBe(
    400,
  );
});

// ---------------------------------------------------------------------------
// Health Issues (Persistent vs Transient, Offline Excluded, Ack, Ambient SSE)
// ---------------------------------------------------------------------------

test("computes persistent & transient health issues, excludes offline machines, and clears transient on ack", async () => {
  let unitErrs: Record<string, number> = { "alpha-1": 2 };
  const ctx = setup({
    metaRepo: "/tmp/fake-meta-repo",
    probeLocal: async () => ({
      platform: "linux",
      load: [0.5, 0.4, 0.3],
      diskFreeBytes: 10_000,
      diskTotalBytes: 20_000,
      liveCurrent: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      liveLastGood: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      service: null,
      processes: {},
      runnerUnitErrors: unitErrs,
    }),
  });
  const now = ctx.now();

  // 1. Offline machine ("airy") with stale live sync error MUST NEVER generate an issue!
  ctx.store.setLive("airy", "live sync: diverged while offline");

  // 2. Online remote machine ("agent-1") with live sync error -> live-sync-diverged.
  ctx.store.setLive("agent-1", "live sync: commit diverged");

  // 3. Crashed closed runner within 24h -> runner-crashed; normal close & old crash -> NO issue.
  ctx.closed.add({
    closedAt: now - 10_000,
    target: "local",
    machine: "storm",
    record: makeAgent(
      "crashed-1",
      { name: "crasher" },
      {
        closed: {
          at: now - 10_000,
          by: "error",
          reason: "the runner died",
          turn: true,
          call: null,
        },
      },
    ),
    workspaceLabel: "alpha",
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  });
  ctx.closed.add({
    closedAt: now - 5_000,
    target: "local",
    machine: "storm",
    record: makeAgent(
      "normal-1",
      { name: "normal" },
      {
        closed: {
          at: now - 5_000,
          by: "request",
          reason: "closed on request",
          turn: false,
          call: null,
        },
      },
    ),
    workspaceLabel: "alpha",
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  });
  ctx.closed.add({
    closedAt: now - 48 * 3600_000,
    target: "local",
    machine: "storm",
    record: makeAgent(
      "old-crash",
      { name: "old-crash" },
      {
        closed: {
          at: now - 48 * 3600_000,
          by: "error",
          reason: "old crash",
          turn: false,
          call: null,
        },
      },
    ),
    workspaceLabel: "alpha",
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  });

  // 4. Connected Ama app with outdated bootstrap (1 < 2) -> app-bootstrap-old.
  ctx.pages.readApp(Promise.resolve({ hash: "h1", needs: 2 }));
  await Promise.resolve();
  const appStream = ctx.pages.startApp(
    new Request("http://127.0.0.1/api/app/events?app-id=ama-old&bootstrap=1"),
    () => {},
  );

  // 5. Failed apply in code/log.jsonl -> apply-failed.
  const codeDirPath = join(ctx.stateDir, "code");
  mkdirSync(codeDirPath, { recursive: true });
  const liveLogFile = join(codeDirPath, "log.jsonl");
  writeFileSync(
    liveLogFile,
    `${JSON.stringify({
      at: now - 20_000,
      kind: "apply",
      from: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      to: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      result: "health",
      detail: "server did not answer",
    })}\n`,
  );

  // 6. Transient errors: server, app, and page.
  ctx.logs.server.error("server", "db write error", now);
  await ctx.post("/api/app/ama-old/logs", {
    items: [{ ts: now, level: "error", source: "main", text: "app crashed" }],
  });
  await ctx.post("/api/pages/page-1/logs", {
    path: "/status",
    items: [{ ts: now, level: "error", source: "window", text: "TypeError" }],
  });

  // Trigger probe so alpha-1 unitErrors (2) are loaded.
  const snap = (await (
    await ctx.get("/api/status?probe=1")
  ).json()) as StatusSnapshot;
  expect(snap.canUndo).toBe(false);

  const byId = new Map(snap.issues.map((i) => [i.id, i]));
  // Offline machine airy MUST NOT appear in issues.
  expect(snap.issues.some((i) => i.machine === "airy")).toBe(false);
  // Persistent issues:
  expect(byId.get("runner-crashed:local:crashed-1")?.persistent).toBe(true);
  expect(byId.get("runner-crashed:local:alpha-1")?.logLink).toBe(
    "ama:log:runner:storm:alpha-1?source=unit",
  );
  expect(byId.has("runner-crashed:local:normal-1")).toBe(false);
  expect(byId.has("runner-crashed:local:old-crash")).toBe(false);
  expect(byId.get("live-sync-diverged:agent-1")?.persistent).toBe(true);
  expect(byId.get("app-bootstrap-old:ama-old")?.persistent).toBe(true);
  expect(byId.get(`apply-failed:${now - 20_000}`)?.persistent).toBe(true);
  // Transient issues:
  expect(byId.get("server-error")?.persistent).toBe(false);
  expect(byId.get("app-error:ama-old")?.persistent).toBe(false);
  expect(byId.get("page-error:page-1")?.persistent).toBe(false);

  // GET /api/state includes the same statusIssues.
  const stateJson = (await (await ctx.get("/api/state")).json()) as {
    statusIssues: HealthIssue[];
  };
  expect(stateJson.statusIssues.map((i) => i.id)).toEqual(
    snap.issues.map((i) => i.id),
  );

  // POST /api/status/issues/ack clears ALL transient errors (even at same timestamp)
  // while keeping persistent issues.
  const ackRes = await ctx.post("/api/status/issues/ack", {});
  expect(ackRes.status).toBe(200);
  const ackBody = (await ackRes.json()) as { ok: boolean; ackedAt: number };
  expect(ackBody.ok).toBe(true);
  expect(ackBody.ackedAt).toBe(now);

  const afterAck = (await (
    await ctx.get("/api/status")
  ).json()) as StatusSnapshot;
  expect(afterAck.issues.every((i) => i.persistent)).toBe(true);
  expect(afterAck.issues.some((i) => i.kind === "server-error")).toBe(false);
  expect(afterAck.issues.some((i) => i.kind === "app-error")).toBe(false);
  expect(afterAck.issues.some((i) => i.kind === "page-error")).toBe(false);

  // A new error strictly after ackedAt re-triggers transient issue.
  ctx.advanceTime(1);
  ctx.logs.server.error("server", "new error after ack", ctx.now());
  const afterNew = (await (
    await ctx.get("/api/status")
  ).json()) as StatusSnapshot;
  expect(afterNew.issues.some((i) => i.kind === "server-error")).toBe(true);

  // Successful apply clears apply-failed and enables canUndo.
  appendFileSync(
    liveLogFile,
    `${JSON.stringify({
      at: ctx.now(),
      kind: "apply",
      from: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      to: "cccccccccccccccccccccccccccccccccccccccc",
      result: "live",
      detail: "",
    })}\n`,
  );
  unitErrs = {};
  ctx.advanceTime(4_000);
  const resolved = (await (
    await ctx.get("/api/status?probe=1")
  ).json()) as StatusSnapshot;
  expect(resolved.canUndo).toBe(true);
  expect(resolved.issues.some((i) => i.kind === "apply-failed")).toBe(false);
  expect(
    resolved.issues.some((i) => i.id === "runner-crashed:local:alpha-1"),
  ).toBe(false);

  appStream.end();
});

test("GET /api/events pushes event: status-issues when issues change and on ack", async () => {
  const ctx = setup();
  const ac = new AbortController();
  const res = await ctx.get("/api/events", ac.signal);
  expect(res.status).toBe(200);

  // Trigger a server error, then ack it, and verify both status-issues events arrive.
  setTimeout(() => {
    ctx.logs.server.error("server", "ambient boom", ctx.now());
  }, 20);
  setTimeout(() => {
    void ctx.post("/api/status/issues/ack", {});
  }, 80);

  // Initial events on /api/events: state, config, snippets, quota (4) + 2 status-issues events.
  const events = await readSseEvents(res, 6, 2_000);
  ac.abort();
  const issueEvents = events.filter((e) => e.event === "status-issues");
  expect(issueEvents.length).toBeGreaterThanOrEqual(2);
  const first = JSON.parse(issueEvents[0]?.data ?? "[]") as HealthIssue[];
  const second = JSON.parse(issueEvents[1]?.data ?? "[]") as HealthIssue[];
  expect(first.some((i) => i.kind === "server-error")).toBe(true);
  expect(second.some((i) => i.kind === "server-error")).toBe(false);
});

// ---------------------------------------------------------------------------
// Log Ingestion, Reading, & Live SSE Streaming
// ---------------------------------------------------------------------------

test("POST /api/pages/:id/logs and /api/app/:id/logs ingest, cap batches at 200, read, and stream", async () => {
  const ctx = setup();
  const many = Array.from({ length: 250 }, (_, i) => ({
    level: i === 2 ? ("error" as const) : ("warn" as const),
    source: "console",
    text: `page line ${i}`,
  }));
  const res = await ctx.post("/api/pages/page-abc/logs", {
    path: "/agents/storm/alpha-1",
    items: many,
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, accepted: 200 });

  const chunk = (await (
    await ctx.get("/api/status/logs/page/page-abc?lines=10")
  ).json()) as LogChunk;
  expect(chunk.entries).toHaveLength(10);
  expect(chunk.hasMore).toBe(true);
  expect(chunk.entries.at(-1)?.text).toBe("page line 199");

  // Stream new app logs via SSE after initial tailCursor.
  await ctx.post("/api/app/ama-1/logs", {
    items: [{ level: "info", source: "main", text: "app init" }],
  });
  const initChunk = (await (
    await ctx.get("/api/status/logs/app/ama-1")
  ).json()) as LogChunk;
  expect(initChunk.entries.map((e) => e.text)).toEqual(["app init"]);

  const ac = new AbortController();
  const streamRes = await ctx.get(
    `/api/status/logs/app/ama-1/stream?after=${initChunk.tailCursor}`,
    ac.signal,
  );
  setTimeout(() => {
    void ctx.post("/api/app/ama-1/logs", {
      items: [{ level: "error", source: "main", text: "app streamed err" }],
    });
  }, 20);
  const streamed = await readSseEvents(streamRes, 1, 2_000);
  ac.abort();
  expect(streamed[0]?.event).toBe("entry");
  expect((JSON.parse(streamed[0]?.data ?? "{}") as LogEntry).text).toBe(
    "app streamed err",
  );
});

test("reads and live-streams local runner.log (with ANSI), server ring, watch, live, and quota subsystem", async () => {
  const ctx = setup();
  const agentDir = join(
    ctx.stateDir,
    "sessions",
    "ama-test-status",
    "agents",
    "alpha-1",
  );
  mkdirSync(agentDir, { recursive: true });
  const runnerLog = join(agentDir, "runner.log");
  writeFileSync(
    runnerLog,
    [
      "2026-12-05T10:00:00.000Z line one",
      "2026-12-05T10:00:01.000Z \x1b[31merror red\x1b[0m",
      "2026-12-05T10:00:02.000Z line three",
      "",
    ].join("\n"),
  );

  // Paginated local runner.log preserving ANSI.
  const page1 = (await (
    await ctx.get("/api/status/logs/runner/storm/alpha-1?source=runner&lines=2")
  ).json()) as LogChunk;
  expect(page1.entries.map((e) => e.text)).toEqual([
    "\x1b[31merror red\x1b[0m",
    "line three",
  ]);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextBefore).not.toBeNull();
  const page2 = (await (
    await ctx.get(
      `/api/status/logs/runner/storm/alpha-1?source=runner&lines=2&before=${page1.nextBefore}`,
    )
  ).json()) as LogChunk;
  expect(page2.entries.map((e) => e.text)).toEqual(["line one"]);
  expect(page2.hasMore).toBe(false);

  // Live SSE tailing of local runner.log.
  const ac = new AbortController();
  const streamRes = await ctx.get(
    `/api/status/logs/runner/storm/alpha-1/stream?source=runner&after=${page1.tailCursor}`,
    ac.signal,
  );
  setTimeout(() => {
    appendFileSync(runnerLog, "2026-12-05T10:00:03.000Z appended live\n");
  }, 30);
  const events = await readSseEvents(streamRes, 1, 2_000);
  ac.abort();
  expect(events[0]?.event).toBe("entry");
  expect((JSON.parse(events[0]?.data ?? "{}") as LogEntry).text).toBe(
    "appended live",
  );

  // Server ring read & stream.
  ctx.logs.server.info("server", "srv-1");
  ctx.logs.server.warn("server", "srv-2");
  const srvChunk = (await (
    await ctx.get("/api/status/logs/server/storm?source=ring")
  ).json()) as LogChunk;
  expect(srvChunk.entries.map((e) => e.text)).toEqual(["srv-1", "srv-2"]);

  // Watch log read.
  ctx.logs.watch("agent-1").warn("watch", "ssh reconnect");
  const watchChunk = (await (
    await ctx.get("/api/status/logs/watch/agent-1")
  ).json()) as LogChunk;
  expect(watchChunk.entries.map((e) => e.text)).toEqual(["ssh reconnect"]);

  // Local live log read (from code/log.jsonl).
  const codeDirPath = join(ctx.stateDir, "code");
  mkdirSync(codeDirPath, { recursive: true });
  writeFileSync(
    join(codeDirPath, "log.jsonl"),
    `${JSON.stringify({
      at: 1_700_000_000_000,
      kind: "apply",
      from: "1111111111111111111111111111111111111111",
      to: "2222222222222222222222222222222222222222",
      result: "live",
      detail: "",
    })}\n`,
  );
  const liveChunk = (await (
    await ctx.get("/api/status/logs/live/storm")
  ).json()) as LogChunk;
  expect(liveChunk.entries).toHaveLength(1);
  expect(liveChunk.entries[0]?.text).toContain("apply  1111111..2222222  live");

  // Quota subsystem merges QuotaEventLog entries on initial read.
  ctx.logs.subsystems.quota.info("quota", "Polled 3 account(s)");
  const quotaChunk = (await (
    await ctx.get("/api/status/logs/subsystem/quota")
  ).json()) as LogChunk;
  expect(quotaChunk.entries.some((e) => e.source === "quota-policy")).toBe(
    true,
  );
  expect(quotaChunk.entries.some((e) => e.text === "Polled 3 account(s)")).toBe(
    true,
  );
});

test("remote runner/service/live logs handle JSON, older ama fallback, and SSE abort cleanup", async () => {
  let olderMode = false;
  let streamAborted = false;
  const ctx = setup({
    remoteRun: async (args) => {
      if (args[0] === "agent" && args[1] === "log") {
        if (olderMode && args.includes("--json")) {
          throw new CommandFailed("ama: Unknown option '--json'", "");
        }
        if (!args.includes("--json")) {
          return "2026-12-05T10:00:00.000Z legacy remote line\n";
        }
        return JSON.stringify({
          entries: [
            { ts: 1000, level: "info", source: "runner", text: "remote json" },
          ],
          hasMore: false,
          nextBefore: null,
          tailCursor: "12",
        } satisfies LogChunk);
      }
      if (args[0] === "agent" && args[1] === "service-log") {
        if (olderMode) {
          throw new CommandFailed("ama: no command agent service-log", "");
        }
        return JSON.stringify({
          entries: [
            { ts: 2000, level: "info", source: "journal", text: "remote svc" },
          ],
          hasMore: false,
          nextBefore: null,
          tailCursor: "j_abc",
        } satisfies LogChunk);
      }
      if (args[0] === "live" && args[1] === "log") {
        return JSON.stringify([
          {
            at: 3000,
            kind: "take",
            from: "1111111111111111111111111111111111111111",
            to: "2222222222222222222222222222222222222222",
            result: "live",
            detail: "",
          },
        ]);
      }
      return "";
    },
    remoteRunStream: async (_args, onLine, signal) => {
      onLine(
        JSON.stringify({
          ts: 5000,
          level: "info",
          source: "runner",
          text: "remote live entry",
        }),
      );
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          streamAborted = true;
          resolve();
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            streamAborted = true;
            resolve();
          },
          { once: true },
        );
      });
      return { code: 0, stderr: "" };
    },
  });

  // Modern remote JSON responses.
  const rChunk = (await (
    await ctx.get("/api/status/logs/runner/agent-1/alpha-1?source=runner")
  ).json()) as LogChunk;
  expect(rChunk.entries[0]?.text).toBe("remote json");

  const sChunk = (await (
    await ctx.get("/api/status/logs/server/agent-1?source=journal")
  ).json()) as LogChunk;
  expect(sChunk.entries[0]?.text).toBe("remote svc");

  const lChunk = (await (
    await ctx.get("/api/status/logs/live/agent-1")
  ).json()) as LogChunk;
  expect(lChunk.entries[0]?.text).toContain("take  1111111..2222222  live");

  // Remote server ring returns quiet note.
  const ringNote = (await (
    await ctx.get("/api/status/logs/server/agent-1?source=ring")
  ).json()) as LogChunk;
  expect(ringNote.note).toContain("source=journal");

  // Remote SSE stream emits entry and aborts child immediately on disconnect.
  const ac = new AbortController();
  const streamRes = await ctx.get(
    "/api/status/logs/runner/agent-1/alpha-1/stream?source=runner",
    ac.signal,
  );
  const events = await readSseEvents(streamRes, 1, 2_000);
  ac.abort();
  expect(events[0]?.event).toBe("entry");
  expect((JSON.parse(events[0]?.data ?? "{}") as LogEntry).text).toBe(
    "remote live entry",
  );
  await Bun.sleep(30);
  expect(streamAborted).toBe(true);

  // Older remote ama fallback.
  olderMode = true;
  const legacyRunner = (await (
    await ctx.get("/api/status/logs/runner/agent-1/alpha-1?source=runner")
  ).json()) as LogChunk;
  expect(legacyRunner.entries[0]?.text).toBe("legacy remote line");
  expect(legacyRunner.note).toContain("older ama");

  const legacyUnit = (await (
    await ctx.get("/api/status/logs/runner/agent-1/alpha-1?source=unit")
  ).json()) as LogChunk;
  expect(legacyUnit.entries).toEqual([]);
  expect(legacyUnit.note).toContain("older ama");

  const legacyService = (await (
    await ctx.get("/api/status/logs/server/agent-1?source=journal")
  ).json()) as LogChunk;
  expect(legacyService.entries).toEqual([]);
  expect(legacyService.note).toContain("older ama");
});

test("remote log reads and streams fail fast with 503 when machine is offline, while watch stays readable", async () => {
  let sshCalls = 0;
  const ctx = setup({
    remoteRun: async () => {
      sshCalls++;
      return "";
    },
    remoteRunStream: async () => {
      sshCalls++;
      return { code: 0, stderr: "" };
    },
  });

  for (const path of [
    "/api/status/logs/live/airy",
    "/api/status/logs/runner/airy/alpha-1?source=runner",
    "/api/status/logs/server/airy?source=journal",
    "/api/status/logs/runner/airy/alpha-1/stream?source=runner",
    "/api/status/logs/server/airy/stream?source=journal",
  ]) {
    const res = await ctx.get(path);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("machine airy is offline");
    expect(body.error).toContain("ssh: no route");
  }
  expect(sshCalls).toBe(0);

  // Watch logs live locally on the dashboard and stay readable even when offline.
  const watchRes = await ctx.get("/api/status/logs/watch/airy");
  expect(watchRes.status).toBe(200);
});

// ---------------------------------------------------------------------------
// $EDITOR Opener & Operational Actions
// ---------------------------------------------------------------------------

test("POST /api/status/logs/.../editor opens local runner.log directly and writes temp file for virtual logs", async () => {
  const ctx = setup();
  const agentDir = join(
    ctx.stateDir,
    "sessions",
    "ama-test-status",
    "agents",
    "alpha-1",
  );
  mkdirSync(agentDir, { recursive: true });
  const runnerLog = join(agentDir, "runner.log");
  writeFileSync(runnerLog, "2026-12-05T10:00:00.000Z direct file\n");

  // Direct local runner.log path.
  const res1 = await ctx.post("/api/status/logs/runner/storm/alpha-1/editor", {
    source: "runner",
  });
  expect(res1.status).toBe(200);
  const body1 = (await res1.json()) as { ok: boolean; file: string };
  expect(body1).toEqual({ ok: true, file: runnerLog });

  // Virtual server ring log writes a temp file with ANSI stripped.
  ctx.logs.server.info("server", "\x1b[32mhello virtual\x1b[0m");
  const res2 = await ctx.post("/api/status/logs/server/storm/editor", {
    source: "ring",
  });
  expect(res2.status).toBe(200);
  const body2 = (await res2.json()) as { ok: boolean; file: string };
  expect(body2.ok).toBe(true);
  expect(readFileSync(body2.file, "utf8")).toContain("hello virtual");
  expect(readFileSync(body2.file, "utf8")).not.toContain("\x1b[32m");

  const opened = readFileSync(ctx.editorLog, "utf8").trim().split("\n");
  expect(opened).toEqual([runnerLog, body2.file]);

  // Without $EDITOR configured -> 409.
  const noEd = setup({ withEditor: false });
  const res3 = await noEd.post("/api/status/logs/server/storm/editor", {});
  expect(res3.status).toBe(409);
});

test("operational actions: reload, reconnect, sync, restart, and live undo", async () => {
  const restarted: { machine: string; unit: string }[] = [];
  let undoCalled = 0;
  let syncCalls = 0;
  const ctx = setup({
    restartDashboard: async (target, unit) => {
      restarted.push({ machine: target.label, unit });
      return null;
    },
    liveUndo: async () => {
      undoCalled++;
      return { ok: true, detail: "reverted to aaaaaaa" };
    },
    syncMachine: async (target) => {
      syncCalls++;
      ctx.store.setLive(target.id, "bbbbbbb is live");
      return { live: "bbbbbbb is live", error: null };
    },
  });

  // Reload runner logic.
  const reloadRes = await ctx.post(
    "/api/status/runners/storm/alpha-1/reload",
    {},
  );
  expect(reloadRes.status).toBe(200);
  expect(ctx.localCalls).toEqual([{ id: "alpha-1", req: { type: "reload" } }]);

  // Reconnect remote machine watch.
  const reconRes = await ctx.post("/api/status/machines/agent-1/reconnect", {});
  expect(reconRes.status).toBe(200);
  expect(ctx.remoteReconnects).toBe(1);

  // Retry live sync on remote machine (and reject local machine with 400).
  const localSync = await ctx.post("/api/status/machines/storm/sync", {});
  expect(localSync.status).toBe(400);
  const syncRes = await ctx.post("/api/status/machines/agent-1/sync", {});
  expect(syncRes.status).toBe(200);
  expect(syncCalls).toBe(1);
  expect(await syncRes.json()).toMatchObject({
    ok: true,
    detail: "bbbbbbb is live",
  });

  // Restart dashboard server (local & remote) returns 202.
  const rstLocal = await ctx.post("/api/status/servers/storm/restart", {});
  expect(rstLocal.status).toBe(202);
  const rstRemote = await ctx.post("/api/status/servers/agent-1/restart", {});
  expect(rstRemote.status).toBe(202);
  expect(restarted.map((r) => r.machine)).toEqual(["storm", "agent-1"]);

  // Live undo uses stand-in and returns 202.
  const undoRes = await ctx.post("/api/status/live/undo", {});
  expect(undoRes.status).toBe(202);
  expect(undoCalled).toBe(1);
  expect(await undoRes.json()).toEqual({
    ok: true,
    detail: "reverted to aaaaaaa",
  });

  // Without stand-ins configured, restart and live undo refuse with 409 (never touch systemd/meta-repo).
  const noHooks = setup({ metaRepo: null });
  expect(
    (await noHooks.post("/api/status/servers/storm/restart", {})).status,
  ).toBe(409);
  expect((await noHooks.post("/api/status/live/undo", {})).status).toBe(409);

  // realRestartDashboard refuses local restart when not running inside the unit
  // (using a fixture cgroup file + spy restarter so the test never reads /proc/self/cgroup
  // or touches systemd even if tests ever run inside a service unit).
  const cgroupFixture = join(ctx.root, "runner.cgroup");
  writeFileSync(
    cgroupFixture,
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/ama-agent-storm_test.service\n",
  );
  let restartCalled = false;
  const localTarget: Target = {
    id: "local",
    label: "storm",
    session: "s1",
    ssh: null,
  };
  const refused = await realRestartDashboard(
    {
      INVOCATION_ID: "fake-inv",
      AMA_UNIT: "all-my-agents.service",
    },
    {
      cgroupFile: cgroupFixture,
      launchd: false,
      restart: async () => {
        restartCalled = true;
        return null;
      },
    },
  )(localTarget, "all-my-agents.service", undefined);
  expect(restartCalled).toBe(false);
  expect(refused).toContain("only allowed from inside all-my-agents.service");

  // realLiveUndo rejects missing metaRepo cleanly without spawning anything.
  const noRepoUndo = await realLiveUndo({})({
    metaRepo: null,
    unit: "all-my-agents.service",
    url: "http://127.0.0.1:4791",
  });
  expect(noRepoUndo.ok).toBe(false);
  expect(noRepoUndo.status).toBe(400);
});

test("offline machines never produce runner crash or unit-error issues, even after going offline", async () => {
  const ctx = setup({
    remoteRun: async (args) => {
      if (args[0] === "agent" && args[1] === "machine-status") {
        return JSON.stringify({
          platform: "linux",
          load: [0.1, 0.1, 0.1],
          diskFreeBytes: 1000,
          diskTotalBytes: 2000,
          liveCurrent: null,
          liveLastGood: null,
          service: null,
          processes: {},
          runnerUnitErrors: { "remote-r1": 3 },
        } satisfies MachineProbe);
      }
      return "";
    },
  });
  const now = ctx.now();

  // Add an open runner on agent-1 (online) and a crashed runner on airy (offline).
  ctx.store.applySnapshot("agent-1", {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents: [makeAgent("remote-r1")],
  });
  ctx.closed.add({
    closedAt: now - 1_000,
    target: "airy",
    machine: "airy",
    record: makeAgent(
      "airy-crash",
      { name: "airy-crash" },
      {
        closed: {
          at: now - 1_000,
          by: "error",
          reason: "the runner died",
          turn: false,
          call: null,
        },
      },
    ),
    workspaceLabel: "alpha",
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  });

  // While agent-1 is online, its unit error raises an issue; offline airy produces none.
  const onlineSnap = (await (
    await ctx.get("/api/status?probe=1")
  ).json()) as StatusSnapshot;
  expect(
    onlineSnap.issues.some((i) => i.id === "runner-crashed:agent-1:remote-r1"),
  ).toBe(true);
  expect(onlineSnap.issues.some((i) => i.machine === "airy")).toBe(false);

  // Once agent-1 goes offline, its cached unit errors clear and produce zero issues.
  ctx.store.setStatus("agent-1", "offline", "ssh: closed", now + 60_000);
  const offlineSnap = (await (
    await ctx.get("/api/status")
  ).json()) as StatusSnapshot;
  expect(offlineSnap.issues.some((i) => i.machine === "agent-1")).toBe(false);
});

test("remote probe respects error backoff across forced poll ticks and older live-sync note is non-diverged", async () => {
  let remoteProbes = 0;
  const ctx = setup({
    remoteRun: async (args) => {
      if (args[0] === "agent" && args[1] === "machine-status") {
        remoteProbes++;
        throw new Error("ssh timeout");
      }
      return "";
    },
  });

  // Older ama without live sync yet does not raise live-sync-diverged.
  ctx.store.setLive(
    "agent-1",
    "live sync: its ama has no live sync yet; deploy it there once",
  );
  await ctx.status.probeAll(true);
  await ctx.status.probeAll(true);
  // Second forced probe within PROBE_ERROR_BACKOFF_MS is skipped.
  expect(remoteProbes).toBe(1);
  expect(ctx.status.issues().some((i) => i.kind === "live-sync-diverged")).toBe(
    false,
  );

  // After backoff expires, probe runs again.
  ctx.advanceTime(16_000);
  await ctx.status.probeAll(true);
  expect(remoteProbes).toBe(2);
});

test("client log timestamps use server clock and ack supports optional { at } cutoff", async () => {
  const ctx = setup();
  const t1 = ctx.now();

  // Client reports a skewed future timestamp (+10 min); server stamps receive time t1.
  await ctx.post("/api/pages/page-skew/logs", {
    items: [{ ts: t1 + 600_000, level: "error", text: "skewed err" }],
  });
  expect(ctx.status.issues().some((i) => i.id === "page-error:page-skew")).toBe(
    true,
  );

  // Another error arrives later at t2.
  ctx.advanceTime(5_000);
  const t2 = ctx.now();
  ctx.logs.server.error("server", "newer server err", t2);

  // Acking only up to t1 clears the page error at t1 but preserves the newer server error at t2.
  const ackRes = await ctx.post("/api/status/issues/ack", { at: t1 });
  expect(ackRes.status).toBe(200);
  const remaining = ctx.status.issues();
  expect(remaining.some((i) => i.id === "page-error:page-skew")).toBe(false);
  expect(remaining.some((i) => i.id === "server-error")).toBe(true);
});

test("quota subsystem log paginates losslessly with policy events and streams new policy events live", async () => {
  const ctx = setup();
  ctx.logs.subsystems.quota.info("quota", "Polled 2 account(s)", ctx.now());

  // Paginate 1 entry at a time and verify every entry (both policy + poller) is reachable.
  const p1 = (await (
    await ctx.get("/api/status/logs/subsystem/quota?lines=1")
  ).json()) as LogChunk;
  expect(p1.entries).toHaveLength(1);
  expect(p1.entries[0]?.text).toBe("Polled 2 account(s)");
  expect(p1.hasMore).toBe(true);
  expect(p1.nextBefore).not.toBeNull();

  const p2 = (await (
    await ctx.get(
      `/api/status/logs/subsystem/quota?lines=1&before=${p1.nextBefore}`,
    )
  ).json()) as LogChunk;
  expect(p2.entries).toHaveLength(1);
  expect(p2.entries[0]?.source).toBe("quota-policy");
  expect(p2.hasMore).toBe(false);

  // Live stream receives new QuotaEventLog events immediately.
  const ac = new AbortController();
  const streamRes = await ctx.get(
    `/api/status/logs/subsystem/quota/stream?after=${p1.tailCursor}`,
    ac.signal,
  );
  setTimeout(() => {
    ctx.quotaEvents.patched({
      at: ctx.now() + 1_000,
      provider: "codex",
      accountId: "acc-2",
      label: "acct2",
      tier: "expiring",
      fromPriority: 0,
      toPriority: 2,
      reason: "expiring soon",
    });
  }, 20);
  const events = await readSseEvents(streamRes, 1, 2_000);
  ac.abort();
  expect(events[0]?.event).toBe("entry");
  expect((JSON.parse(events[0]?.data ?? "{}") as LogEntry).text).toContain(
    "[patch] codex acct2",
  );
});

test("StatusService.stop() tears down open log streams and non-CLI errors do not trigger older-ama fallback", async () => {
  const ctx = setup({
    remoteRun: async (args) => {
      if (args[0] === "agent" && args[1] === "log") {
        throw new CommandFailed("Unexpected token < in JSON", "");
      }
      return "";
    },
  });

  // Non-CLI "Unexpected token" error returns 502 instead of falling back to plain log.
  const badJson = await ctx.get(
    "/api/status/logs/runner/agent-1/alpha-1?source=runner",
  );
  expect(badJson.status).toBe(502);

  // Open a ring log SSE stream, stop StatusService, and verify stream terminates cleanly.
  const streamRes = await ctx.get("/api/status/logs/server/storm/stream");
  expect(streamRes.status).toBe(200);
  ctx.status.stop();
  ctx.logs.server.info("server", "after stop should not arrive");
  const events = await readSseEvents(streamRes, 1, 300);
  expect(events).toEqual([]);
});

test("SSE log stream emits id: <seq> on ring entries and resumes from Last-Event-ID fallback", async () => {
  const ctx = setup();
  ctx.logs.server.info("server", "entry-1");
  ctx.logs.server.info("server", "entry-2");

  // Initial stream receives entries with SSE id matching entry.seq.
  const ac1 = new AbortController();
  const res1 = await fetch(
    `${ctx.base}/api/status/logs/server/storm/stream?after=0`,
    {
      signal: ac1.signal,
    },
  );
  expect(res1.status).toBe(200);
  const firstTwo = await readSseEvents(res1, 2, 2_000);
  ac1.abort();
  expect(firstTwo.length).toBe(2);
  const e1 = JSON.parse(firstTwo[0]?.data ?? "{}") as LogEntry;
  const e2 = JSON.parse(firstTwo[1]?.data ?? "{}") as LogEntry;
  expect(e1.text).toBe("entry-1");
  expect(e2.text).toBe("entry-2");
  expect(firstTwo[0]?.id).toBe(String(e1.seq));
  expect(firstTwo[1]?.id).toBe(String(e2.seq));

  // Push a third entry while disconnected, then reconnect with Last-Event-ID (no ?after=).
  ctx.logs.server.info("server", "entry-3");
  const ac2 = new AbortController();
  const res2 = await fetch(`${ctx.base}/api/status/logs/server/storm/stream`, {
    headers: { "Last-Event-ID": String(e2.seq) },
    signal: ac2.signal,
  });
  expect(res2.status).toBe(200);
  setTimeout(() => {
    ctx.logs.server.info("server", "entry-4");
  }, 20);
  const resumed = await readSseEvents(res2, 2, 2_000);
  ac2.abort();
  expect(resumed.map((ev) => (JSON.parse(ev.data) as LogEntry).text)).toEqual([
    "entry-3",
    "entry-4",
  ]);
  expect(resumed.map((ev) => ev.id)).toEqual([
    String((JSON.parse(resumed[0]?.data ?? "{}") as LogEntry).seq),
    String((JSON.parse(resumed[1]?.data ?? "{}") as LogEntry).seq),
  ]);

  // On browser EventSource reconnect, Last-Event-ID takes precedence over the
  // stale initial ?after= query param so already-delivered entries are not replayed.
  const ac3 = new AbortController();
  const res3 = await fetch(
    `${ctx.base}/api/status/logs/server/storm/stream?after=${e1.seq}`,
    {
      headers: { "Last-Event-ID": String(e2.seq) },
      signal: ac3.signal,
    },
  );
  expect(res3.status).toBe(200);
  const reconnect = await readSseEvents(res3, 2, 2_000);
  ac3.abort();
  expect(reconnect.map((ev) => (JSON.parse(ev.data) as LogEntry).text)).toEqual(
    ["entry-3", "entry-4"],
  );

  // Clock-seeded seqs keep rising across server restarts so a client
  // reconnecting with the previous server's Last-Event-ID receives new entries.
  const restartedLogs = new StatusLogs({ now: () => ctx.now() + 5_000 });
  const afterRestart = restartedLogs.server.info("server", "after-restart");
  expect(afterRestart.seq).toBeGreaterThan(e2.seq ?? 0);
  expect(restartedLogs.server.after(String(e2.seq)).map((e) => e.text)).toEqual(
    ["after-restart"],
  );

  // Invalid Last-Event-ID is rejected with 400.
  const bad1 = await fetch(`${ctx.base}/api/status/logs/server/storm/stream`, {
    headers: { "Last-Event-ID": "not-numeric" },
  });
  expect(bad1.status).toBe(400);
  const bad2 = await fetch(`${ctx.base}/api/status/logs/server/storm/stream`, {
    headers: { "Last-Event-ID": "--evil" },
  });
  expect(bad2.status).toBe(400);
});

// ---------------------------------------------------------------------------
// Security & Validation
// ---------------------------------------------------------------------------

test("rejects invalid cursors, path traversal, unknown kinds/sources, and bad Host/Origin", async () => {
  const ctx = setup();

  // Invalid cursors -> 400.
  for (const path of [
    "/api/status/logs/server/storm?before=not-a-cursor",
    "/api/status/logs/server/storm?before=1;rm%20-rf%20/",
    "/api/status/logs/server/storm?source=ring&before=j_abc",
    "/api/status/logs/runner/storm/alpha-1?source=runner&before=j_abc",
    "/api/status/logs/runner/storm/alpha-1/stream?after=--evil",
    "/api/status/logs/server/storm?lines=0",
    "/api/status/logs/server/storm?lines=abc",
  ]) {
    expect([path, (await ctx.get(path)).status]).toEqual([path, 400]);
  }

  // Path traversal & invalid IDs -> 400.
  for (const path of [
    "/api/status/logs/runner/storm/..%2fetc",
    "/api/status/logs/runner/..%2fstorm/alpha-1",
    "/api/status/logs/runner/storm/-bad-id",
    "/api/status/logs/runner/storm/UPPER",
    "/api/status/logs/app/BAD_ID!",
    "/api/status/logs/page/..",
  ]) {
    const status = (await ctx.get(path)).status;
    expect([path, status === 400 || status === 404]).toEqual([path, true]);
  }

  // Unknown kinds, subsystems, and machines -> 404.
  for (const path of [
    "/api/status/logs/bogus/storm",
    "/api/status/logs/subsystem/bogus",
    "/api/status/logs/server/no-such-machine",
    "/api/status/logs/runner/no-such-machine/alpha-1",
  ]) {
    expect([path, (await ctx.get(path)).status]).toEqual([path, 404]);
  }

  // Unknown sources -> 400.
  for (const path of [
    "/api/status/logs/runner/storm/alpha-1?source=bogus",
    "/api/status/logs/server/storm?source=bogus",
    "/api/status/logs/watch/agent-1?source=bogus",
  ]) {
    expect([path, (await ctx.get(path)).status]).toEqual([path, 400]);
  }

  // Invalid client log ingestion -> 400.
  expect((await ctx.post("/api/pages/BAD_ID/logs", { items: [] })).status).toBe(
    400,
  );
  expect(
    (await ctx.post("/api/app/ama-1/logs", { items: "nope" })).status,
  ).toBe(400);

  // Bad Host -> 403; POST without Origin -> 403; POST with wrong Content-Type -> 415.
  const badHost = await fetch(`${ctx.base}/api/status`, {
    headers: { Host: "evil.example" },
  });
  expect(badHost.status).toBe(403);

  const badOrigin = await fetch(`${ctx.base}/api/status/issues/ack`, {
    method: "POST",
    headers: {
      Origin: "http://evil.example",
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  expect(badOrigin.status).toBe(403);

  const badType = await fetch(`${ctx.base}/api/status/issues/ack`, {
    method: "POST",
    headers: { Origin: ctx.base, "Content-Type": "text/plain" },
    body: "{}",
  });
  expect(badType.status).toBe(415);
});

test("installConsoleCapture restores console cleanly and StatusService integrates with it", () => {
  const origError = console.error;
  const ctx = setup();
  const restore = installConsoleCapture(ctx.logs.server);
  try {
    console.error("captured test error");
  } finally {
    restore();
  }
  expect(console.error).toBe(origError);
  expect(ctx.status.issues().some((i) => i.kind === "server-error")).toBe(true);
});

// ---------------------------------------------------------------------------
// Round 2 hardening tests (B1, B2, M3, M4, M5, M6, L2, L4, L5)
// ---------------------------------------------------------------------------

test("isOwnServiceUnit verifies Linux cgroup membership and macOS launchd identity (B1)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ama-cgroup-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const runnerCgroup = join(dir, "runner.cgroup");
  writeFileSync(
    runnerCgroup,
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/ama-agent-storm_review-1.service\n",
  );
  // Even with INVOCATION_ID and AMA_UNIT set in env, a runner cgroup MUST be rejected.
  expect(
    await isOwnServiceUnit(
      "all-my-agents.service",
      {
        INVOCATION_ID: "abc123",
        AMA_UNIT: "all-my-agents.service",
      },
      { cgroupFile: runnerCgroup, launchd: false },
    ),
  ).toBe(false);

  const serviceCgroup = join(dir, "service.cgroup");
  writeFileSync(
    serviceCgroup,
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/all-my-agents.service\n",
  );
  expect(
    await isOwnServiceUnit(
      "all-my-agents.service",
      {},
      { cgroupFile: serviceCgroup, launchd: false },
    ),
  ).toBe(true);
  expect(
    await isOwnServiceUnit(
      "all-my-agents",
      {},
      { cgroupFile: serviceCgroup, launchd: false },
    ),
  ).toBe(true);

  // macOS: terminal XPC_SERVICE_NAME does not match, matching label or PID does.
  const noService = async () => null;
  expect(
    await isOwnServiceUnit(
      "org.nix-community.home.all-my-agents",
      { XPC_SERVICE_NAME: "application.com.apple.Terminal.1234" },
      { launchd: true, checkServiceStatus: noService },
    ),
  ).toBe(false);
  expect(
    await isOwnServiceUnit(
      "org.nix-community.home.all-my-agents",
      { XPC_SERVICE_NAME: "org.nix-community.home.all-my-agents" },
      { launchd: true, checkServiceStatus: noService },
    ),
  ).toBe(true);
  expect(
    await isOwnServiceUnit(
      "org.nix-community.home.all-my-agents",
      {},
      {
        launchd: true,
        pid: 4242,
        ppid: 4200,
        checkServiceStatus: async () => ({
          unit: "org.nix-community.home.all-my-agents",
          running: true,
          pid: 4200,
          startedAt: 1000,
        }),
      },
    ),
  ).toBe(true);
});

test("realLiveUndo validates log upfront, forwards clean env, refuses Linux fallback without systemd-run, and blocks concurrent double-undo (B2, M6, L5)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ama-undo-guard-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    AMA_STATE_DIR: dir,
    AMA_RUNTIME_DIR: join(dir, "runtime"),
    AMA_BUILD: "/nix/store/fake/bin/ama",
    PATH: "/usr/bin:/bin",
    GIT_DIR: "/evil/git",
    GIT_WORK_TREE: "/evil/wt",
  };

  // undoSystemdSetenvArgs forwards AMA_* and PATH but never GIT_*.
  const setenvs = undoSystemdSetenvArgs(env);
  expect(setenvs).toContain(`--setenv=AMA_STATE_DIR=${dir}`);
  expect(setenvs).toContain("--setenv=AMA_BUILD=/nix/store/fake/bin/ama");
  expect(setenvs).toContain("--setenv=PATH=/usr/bin:/bin");
  expect(setenvs.some((a) => a.includes("GIT_"))).toBe(false);

  // Without an applied entry in code/log.jsonl, realLiveUndo returns 400 immediately.
  const undoNoLog = realLiveUndo(env, { launchd: false });
  const r1 = await undoNoLog({
    metaRepo: dir,
    unit: "all-my-agents.service",
    url: "http://127.0.0.1:4799",
  });
  expect(r1.ok).toBe(false);
  expect(r1.status).toBe(400);

  // Create a minimal temp git repo with branch `live` and matching code/log.jsonl,
  // then verify Linux refuses (502) when systemd-run is absent in PATH (L5).
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const runGit = (args: string[]) => {
    const res = Bun.spawnSync(["git", ...args], { cwd: repo, env: gitEnv });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
    }
    return res.stdout.toString().trim();
  };
  runGit(["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a.txt"), "1\n");
  runGit(["add", "a.txt"]);
  runGit(["commit", "-q", "-m", "c1"]);
  const c1 = runGit(["rev-parse", "HEAD"]);
  runGit(["checkout", "-q", "-b", "live"]);
  writeFileSync(join(repo, "a.txt"), "2\n");
  runGit(["add", "a.txt"]);
  runGit(["commit", "-q", "-m", "c2"]);
  const c2 = runGit(["rev-parse", "HEAD"]);

  mkdirSync(join(dir, "code"), { recursive: true });
  writeFileSync(
    join(dir, "code", "log.jsonl"),
    `${JSON.stringify({ at: 1000, kind: "apply", from: c1, to: c2, result: "live", detail: "" })}\n`,
  );

  // Build a PATH that has git/sh but NO systemd-run.
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const gitBin = Bun.which("git") ?? "/usr/bin/git";
  const shBin = Bun.which("sh") ?? "/bin/sh";
  writeFileSync(join(binDir, "git"), `#!/bin/sh\nexec "${gitBin}" "$@"\n`);
  writeFileSync(join(binDir, "sh"), `#!/bin/sh\nexec "${shBin}" "$@"\n`);
  chmodSync(join(binDir, "git"), 0o755);
  chmodSync(join(binDir, "sh"), 0o755);

  const undoNoSystemd = realLiveUndo(
    { AMA_STATE_DIR: dir, PATH: binDir, HOME: dir },
    { launchd: false },
  );
  const r2 = await undoNoSystemd({
    metaRepo: repo,
    unit: "all-my-agents.service",
    url: "http://127.0.0.1:4799",
  });
  expect(r2.ok).toBe(false);
  expect(r2.status).toBe(502);
  expect(r2.error).toContain("systemd-run");

  // Concurrent double-click on POST /api/status/live/undo returns 409 (M6).
  let releaseUndo!: () => void;
  const blocker = new Promise<void>((resolve) => {
    releaseUndo = resolve;
  });
  const ctx = setup({
    liveUndo: async () => {
      await blocker;
      return { ok: true, detail: "started" };
    },
  });
  const first = ctx.post("/api/status/live/undo", {});
  await Bun.sleep(10);
  const second = await ctx.post("/api/status/live/undo", {});
  expect(second.status).toBe(409);
  releaseUndo();
  expect((await first).status).toBe(202);
});

test("malformed remote probe is rejected cleanly without breaking /api/state or /api/status (M3)", async () => {
  const ctx = setup({
    remoteRun: async (args) => {
      if (args[0] === "agent" && args[1] === "machine-status") {
        // Missing `processes` and `runnerUnitErrors`.
        return JSON.stringify({ platform: "linux" });
      }
      return "";
    },
  });
  await ctx.status.probeAll(true);

  const stateRes = await ctx.get("/api/state");
  expect(stateRes.status).toBe(200);
  const statusRes = await ctx.get("/api/status");
  expect(statusRes.status).toBe(200);
  const snap = (await statusRes.json()) as StatusSnapshot;
  const remote = snap.machines.find((m) => m.id === "agent-1");
  expect(remote?.probeNote).toContain("sync or deploy ama");
});

test("late remote probe finishing after offline transition is dropped (M4) and online target updates keep backoff (M5)", async () => {
  let resolveLateProbe!: (v: string) => void;
  let probeCalls = 0;
  const ctx = setup({
    remoteRun: async (args) => {
      if (args[0] === "agent" && args[1] === "machine-status") {
        probeCalls++;
        if (probeCalls === 1) {
          return new Promise<string>((resolve) => {
            resolveLateProbe = resolve;
          });
        }
        throw new CommandFailed("ama: no command agent machine-status", "");
      }
      return "";
    },
  });

  // Start remote probe while online, then take machine offline mid-flight.
  const inflight = ctx.status.probeAll(true);
  await Bun.sleep(10);
  ctx.store.setStatus("agent-1", "offline", "ssh connection lost");
  resolveLateProbe(
    JSON.stringify({
      platform: "linux",
      load: [1, 1, 1],
      diskFreeBytes: 1000,
      diskTotalBytes: 2000,
      liveCurrent: null,
      liveLastGood: null,
      service: null,
      processes: { 999: { cpuPct: 50, rssBytes: 123456 } },
      runnerUnitErrors: { "remote-r1": 7 },
    } satisfies MachineProbe),
  );
  await inflight;

  // Bring machine back online — the dropped late probe's stale unit errors MUST NOT appear.
  ctx.store.setStatus("agent-1", "online");
  expect(
    ctx.status
      .issues()
      .some((i) => i.id === "runner-crashed:agent-1:remote-r1"),
  ).toBe(false);

  // Trigger probe 2 -> older-ama error sets 60 s backoff.
  await ctx.status.probeAll(true);
  expect(probeCalls).toBe(2);

  // An online target update (setLive) MUST NOT reset the 60 s backoff (M5).
  ctx.store.setLive("agent-1", "live sync: its ama has no live sync yet");
  await ctx.status.probeAll(true);
  expect(probeCalls).toBe(2);

  // Going offline and coming back online DOES reset backoff.
  ctx.store.setStatus("agent-1", "offline", "reboot");
  ctx.store.setStatus("agent-1", "online");
  await ctx.status.probeAll(true);
  expect(probeCalls).toBe(3);
});

test("fractional ack timestamp floors to integer ms (L2) and unanchored Unknown option is not older-ama fallback (L4)", async () => {
  const ctx = setup({
    remoteRun: async (args) => {
      if (args[0] === "agent" && args[1] === "log") {
        throw new CommandFailed("git: Unknown option --bogus", "");
      }
      return "";
    },
  });

  // L2: error at 1001 must remain visible after ack({ at: 1000.5 }).
  ctx.logs.server.error("server", "err at 1001", 1001);
  const ackRes = await ctx.post("/api/status/issues/ack", { at: 1000.5 });
  expect(ackRes.status).toBe(200);
  const ackJson = (await ackRes.json()) as { ok: boolean; ackedAt: number };
  expect(ackJson.ackedAt).toBe(1000);
  expect(ctx.status.issues().some((i) => i.kind === "server-error")).toBe(true);

  // L4: unanchored "Unknown option" from non-ama command returns 502 (no fallback).
  const logRes = await ctx.get(
    "/api/status/logs/runner/agent-1/alpha-1?source=runner",
  );
  expect(logRes.status).toBe(502);
});

test("UNDO_HELPER_SCRIPT cleans up temp worktree/lock and logs valid JSON on failure (Round 3 L2/L3)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ama-undo-script-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const repo = join(dir, "repo");
  const baseTmp = join(dir, "tmp");
  const logFile = join(dir, "code", "log.jsonl");
  const lockDir = join(dir, "code", "undo.lock");
  mkdirSync(repo, { recursive: true });
  mkdirSync(baseTmp, { recursive: true });
  mkdirSync(lockDir, { recursive: true });

  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const runGit = (args: string[]) => {
    const res = Bun.spawnSync(["git", ...args], { cwd: repo, env: gitEnv });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
    }
    return res.stdout.toString().trim();
  };
  runGit(["init", "-q", "-b", "live"]);
  writeFileSync(join(repo, "f.txt"), "hello\n");
  runGit(["add", "f.txt"]);
  runGit(["commit", "-q", "-m", "init"]);
  const liveSha = runGit(["rev-parse", "HEAD"]);

  // Fake ama script that emits quotes, backslashes, tabs, and non-ASCII, then fails.
  const fakeAma = join(dir, "fake-ama.sh");
  writeFileSync(
    fakeAma,
    "#!/bin/sh\nprintf 'boom \"quoted\" \\\\path\\t—fail\\n' >&2\nexit 3\n",
  );
  chmodSync(fakeAma, 0o755);

  const res = Bun.spawnSync(
    [
      Bun.which("sh") ?? "/bin/sh",
      "-c",
      UNDO_HELPER_SCRIPT,
      "ama-live-undo",
      repo,
      liveSha,
      "all-my-agents.service",
      "http://127.0.0.1:4799",
      baseTmp,
      logFile,
      lockDir,
      fakeAma,
    ],
    { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir } },
  );
  expect(res.exitCode).toBe(3);

  // Appended log entry parses cleanly as JSON with sanitized detail and helper prefix.
  const lines = readFileSync(logFile, "utf8").trim().split("\n");
  expect(lines).toHaveLength(1);
  const entry = JSON.parse(lines[0] as string) as {
    kind: string;
    from: string;
    to: string;
    result: string;
    detail: string;
  };
  expect(entry.kind).toBe("undo");
  expect(entry.from).toBe(liveSha);
  expect(entry.to).toBe(liveSha);
  expect(entry.result).toBe("health");
  expect(entry.detail).toContain('helper: boom "quoted" \\path');

  // Temporary worktree and lock directory were both removed by the EXIT trap.
  const worktrees = runGit(["worktree", "list", "--porcelain"]);
  expect(
    worktrees.split("\n").filter((l) => l.startsWith("worktree ")),
  ).toHaveLength(1);
  expect(Bun.file(lockDir).size).toBe(0);
});

test("dismisses individual and all persistent issues, persists across restarts, and reappears on recurrence", async () => {
  let unitErrs: Record<string, number> = { "alpha-1": 2 };
  const persistRoot = makeTempDir("ama-status-dismiss-");
  const issuesPath = statusIssuesFile(persistRoot);
  let activeStatus: StatusService | null = null;
  const issuesSaver = saver(issuesPath, () => activeStatus?.savedIssues());

  const ctx = setup({
    probeLocal: async () => ({
      platform: "linux",
      load: [0.5, 0.4, 0.3],
      diskFreeBytes: 10_000,
      diskTotalBytes: 20_000,
      liveCurrent: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      liveLastGood: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      service: null,
      processes: {},
      runnerUnitErrors: unitErrs,
    }),
    saveIssues: issuesSaver.save,
  });
  activeStatus = ctx.status;
  const now = ctx.now();

  const addCrash = (
    id: string,
    at: number,
    reason = "the harness exited with code 0",
  ) => {
    ctx.closed.add({
      closedAt: at,
      target: "local",
      machine: "storm",
      record: makeAgent(
        id,
        { name: id },
        { closed: { at, by: "exit", reason, turn: false, call: null } },
      ),
      workspaceLabel: "alpha",
      labels: [],
      summary: null,
      manualStatus: null,
      lastActivity: null,
      outdated: false,
    });
  };
  addCrash("crashed-a", now - 10_000);
  addCrash("crashed-b", now - 5_000);
  ctx.logs.server.error("server", "transient boom", now);

  const initial = (await (
    await ctx.get("/api/status?probe=1")
  ).json()) as StatusSnapshot;
  expect(initial.issues.map((i) => i.id).sort()).toEqual([
    "runner-crashed:local:alpha-1",
    "runner-crashed:local:crashed-a",
    "runner-crashed:local:crashed-b",
    "server-error",
  ]);

  // Validation rejects bad id/ids/all payloads.
  expect((await ctx.post("/api/status/issues/ack", { id: "" })).status).toBe(
    400,
  );
  expect(
    (await ctx.post("/api/status/issues/ack", { ids: [123] })).status,
  ).toBe(400);
  expect(
    (await ctx.post("/api/status/issues/ack", { all: "yes" })).status,
  ).toBe(400);

  // Dismissing one persistent issue removes only that issue.
  const dismissOne = await ctx.post("/api/status/issues/ack", {
    id: "runner-crashed:local:crashed-a",
  });
  expect(dismissOne.status).toBe(200);
  const dismissOneBody = (await dismissOne.json()) as {
    ok: boolean;
    issues: HealthIssue[];
  };
  expect(dismissOneBody.ok).toBe(true);
  expect(dismissOneBody.issues.map((i) => i.id).sort()).toEqual([
    "runner-crashed:local:alpha-1",
    "runner-crashed:local:crashed-b",
    "server-error",
  ]);

  // Persist to disk and load into a brand-new StatusService (simulating restart).
  await issuesSaver.flushed();
  const loaded = await loadStatusIssues(issuesPath);
  expect(loaded.dismissed["runner-crashed:local:crashed-a"]).toBeDefined();

  const restarted = setup({
    now: () => ctx.now(),
    savedIssues: loaded,
  });
  restarted.closed.add({
    closedAt: now - 10_000,
    target: "local",
    machine: "storm",
    record: makeAgent(
      "crashed-a",
      { name: "crashed-a" },
      {
        closed: {
          at: now - 10_000,
          by: "exit",
          reason: "the harness exited with code 0",
          turn: false,
          call: null,
        },
      },
    ),
    workspaceLabel: "alpha",
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  });
  const restartedSnap = (await (
    await restarted.get("/api/status")
  ).json()) as StatusSnapshot;
  expect(
    restartedSnap.issues.some((i) => i.id === "runner-crashed:local:crashed-a"),
  ).toBe(false);

  // If the same agent later crashes again with a newer closedAt, it reappears!
  ctx.advanceTime(2_000);
  addCrash("crashed-a", ctx.now());
  const recurred = (await (
    await ctx.get("/api/status")
  ).json()) as StatusSnapshot;
  expect(
    recurred.issues.some((i) => i.id === "runner-crashed:local:crashed-a"),
  ).toBe(true);

  // Dismissing all clears both persistent and transient issues.
  const dismissAll = await ctx.post("/api/status/issues/ack", { all: true });
  expect(dismissAll.status).toBe(200);
  const dismissAllBody = (await dismissAll.json()) as {
    ok: boolean;
    issues: HealthIssue[];
  };
  expect(dismissAllBody.issues).toEqual([]);

  // New unit errors on an open runner reappear after dismissal.
  unitErrs = { "alpha-1": 3 };
  ctx.advanceTime(4_000);
  const moreUnitErrs = (await (
    await ctx.get("/api/status?probe=1")
  ).json()) as StatusSnapshot;
  expect(moreUnitErrs.issues.map((i) => i.id)).toEqual([
    "runner-crashed:local:alpha-1",
  ]);
  expect(moreUnitErrs.issues[0]?.count).toBe(3);
});

test("remote server errorCount uses probe.serviceErrors and runner unit-error issues use probe.runnerUnitErrorAt", async () => {
  const now = 1_796_500_000_000;
  const unitErrTs = now - 45_000;

  const ctx = setup({
    now: () => now,
    probeLocal: async () => ({
      platform: "linux",
      load: [0.2, 0.2, 0.2],
      diskFreeBytes: 100_000,
      diskTotalBytes: 200_000,
      liveCurrent: "aaaa111",
      liveLastGood: "aaaa111",
      service: {
        unit: "all-my-agents.service",
        running: true,
        pid: process.pid,
        startedAt: now - 60_000,
      },
      processes: {},
      runnerUnitErrors: { "alpha-1": 2 },
      runnerUnitErrorAt: { "alpha-1": unitErrTs },
    }),
    remoteRun: async (args) => {
      if (args[0] === "agent" && args[1] === "machine-status") {
        return JSON.stringify({
          platform: "darwin",
          load: [1.0, 0.8, 0.5],
          diskFreeBytes: 50_000,
          diskTotalBytes: 100_000,
          liveCurrent: "aaaa111",
          liveLastGood: "aaaa111",
          service: {
            unit: "org.nix-community.home.all-my-agents",
            running: true,
            pid: 86592,
            startedAt: now - 30_000,
          },
          processes: {
            86592: { cpuPct: 0.4, rssBytes: 260 * 1024 * 1024 },
          },
          runnerUnitErrors: {},
          serviceErrors: 7,
        });
      }
      return "";
    },
  });
  try {
    const snap = (await (
      await ctx.get("/api/status?probe=1")
    ).json()) as StatusSnapshot;

    const remoteServer = snap.servers.find((s) => !s.local);
    expect(remoteServer?.errorCount).toBe(7);
    expect(remoteServer?.pid).toBe(86592);
    expect(remoteServer?.metrics?.rssBytes).toBe(260 * 1024 * 1024);

    const unitIssue = snap.issues.find(
      (i) => i.id === "runner-crashed:local:alpha-1",
    );
    expect(unitIssue?.at).toBe(unitErrTs);
    expect(unitIssue?.count).toBe(2);
  } finally {
    ctx.status.stop();
  }
});

test("the routines' timer: rows from each probe, its log from the unit that the probe names, and notes", async () => {
  const runs: string[][] = [];
  let localRoutines: unknown = null;
  let remoteRoutines: unknown = {
    unit: "ama-routine-tick.service",
    active: true,
    lastAt: 1_699_999_990_000,
    lastResult: "exit 1",
    errors: 3,
  };
  const ctx = setup({
    // The local machine has no timer.
    probeLocal: async () => ({
      platform: "linux",
      load: null,
      diskFreeBytes: null,
      diskTotalBytes: null,
      liveCurrent: null,
      liveLastGood: null,
      service: null,
      processes: {},
      runnerUnitErrors: {},
      routines: localRoutines as null,
    }),
    remoteRun: async (args) => {
      runs.push(args);
      if (args[1] === "machine-status") {
        return JSON.stringify({
          platform: "linux",
          load: null,
          diskFreeBytes: null,
          diskTotalBytes: null,
          liveCurrent: null,
          liveLastGood: null,
          service: null,
          processes: {},
          runnerUnitErrors: {},
          routines: remoteRoutines,
        });
      }
      return JSON.stringify({
        entries: [
          { ts: 1, level: "info", source: "journal", text: "errand: check" },
        ],
        hasMore: false,
        nextBefore: null,
        tailCursor: null,
      } satisfies LogChunk);
    },
  });

  // Before any probe, the log's read probes the machine for its unit.
  const remote = (await (
    await ctx.get("/api/status/logs/routines/agent-1")
  ).json()) as LogChunk;
  expect(remote.entries[0]?.text).toBe("errand: check");
  expect(runs.at(-1)).toEqual([
    "agent",
    "service-log",
    "--unit",
    "ama-routine-tick.service",
    "--json",
    "--ansi",
    "--lines",
    "500",
  ]);
  const local = (await (
    await ctx.get("/api/status/logs/routines/storm")
  ).json()) as LogChunk;
  expect(local.note).toContain("storm has no routines' timer");

  const snap = (await (
    await ctx.get("/api/status?probe=1")
  ).json()) as StatusSnapshot;
  expect(snap.routines).toEqual([
    {
      machine: "storm",
      local: true,
      unit: null,
      active: false,
      lastAt: null,
      lastResult: null,
      errorCount: 0,
      logLink: "ama:log:routines:storm",
    },
    {
      machine: "agent-1",
      local: false,
      unit: "ama-routine-tick.service",
      active: true,
      lastAt: 1_699_999_990_000,
      lastResult: "exit 1",
      errorCount: 3,
      logLink: "ama:log:routines:agent-1",
    },
  ]);
  expect(snap.issues).toContainEqual(
    expect.objectContaining({
      id: "tick-timer-missing:local",
      kind: "tick-timer-missing",
      severity: "warn",
      persistent: true,
      machine: "storm",
      logLink: "ama:log:routines:storm",
    }),
  );

  // A timer that came after the last probe, as by a deploy, counts at the next read.
  localRoutines = {
    unit: "ama-test-status-tick.service",
    active: true,
    lastAt: null,
    lastResult: null,
    errors: 0,
  };
  const later = (await (
    await ctx.get("/api/status/logs/routines/storm")
  ).json()) as LogChunk;
  expect(later.note ?? "").not.toContain("no routines' timer");
  ctx.advanceTime(60_000);
  const healthy = (await (
    await ctx.get("/api/status?probe=1")
  ).json()) as StatusSnapshot;
  expect(healthy.issues.some((i) => i.kind === "tick-timer-missing")).toBe(
    false,
  );

  // Older ama leaves the field out, and a unit name that is none is refused:
  // no row, and the log says why.
  for (const routines of [undefined, { unit: "a b; rm -rf ~", active: true }]) {
    remoteRoutines = routines;
    ctx.advanceTime(60_000);
    const older = (await (
      await ctx.get("/api/status?probe=1")
    ).json()) as StatusSnapshot;
    expect(older.routines.map((r) => r.machine)).toEqual(["storm"]);
    const note = (await (
      await ctx.get("/api/status/logs/routines/agent-1")
    ).json()) as LogChunk;
    expect(note.note).toContain("agent-1 runs older ama");
  }
});

test("GET /api/status/metrics returns downsampled machine series, validates range, and streams live metric SSE events", async () => {
  const ctx = setup();
  const baseAt = 1_700_000_000_000;
  ctx.status.recordMetric(
    "local",
    {
      at: baseAt,
      cpuPct: 32.5,
      cpus: 32,
      load1: 4.2,
      memUsedBytes: 24 * 1024 ** 3,
      memTotalBytes: 96 * 1024 ** 3,
      swapUsedBytes: 0,
      swapTotalBytes: 16 * 1024 ** 3,
      netRxBytesPerSec: 250_000,
      netTxBytesPerSec: 80_000,
      diskReadBytesPerSec: 1_000_000,
      diskWriteBytesPerSec: 500_000,
      diskFreeBytes: 200 * 1024 ** 3,
      diskTotalBytes: 1000 * 1024 ** 3,
    },
    "feed",
  );
  ctx.advanceTime(10_000);
  ctx.status.recordMetric(
    "agent-1",
    {
      at: baseAt + 10_000,
      cpuPct: 78.0,
      cpus: 8,
      load1: 7.5,
      memUsedBytes: 28 * 1024 ** 3,
      memTotalBytes: 32 * 1024 ** 3,
      swapUsedBytes: 1024 ** 3,
      swapTotalBytes: 4 * 1024 ** 3,
      netRxBytesPerSec: 500_000,
      netTxBytesPerSec: 120_000,
      diskReadBytesPerSec: 2_000_000,
      diskWriteBytesPerSec: 800_000,
      diskFreeBytes: 4 * 1024 ** 3,
      diskTotalBytes: 245 * 1024 ** 3,
    },
    "feed",
  );

  // Invalid range returns 400
  const bad = await ctx.get("/api/status/metrics?range=99y");
  expect(bad.status).toBe(400);

  // Valid range returns both machines with enriched agent counts
  const res = await ctx.get("/api/status/metrics?range=15m");
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    range: string;
    stepMs: number;
    machines: {
      id: string;
      label: string;
      cpus: number | null;
      latest: { cpuPct: number | null } | null;
      points: { cpuPct: number | null }[];
    }[];
  };
  expect(body.range).toBe("15m");
  expect(body.stepMs).toBe(10_000);
  const storm = body.machines.find((m) => m.id === "local");
  const agent1 = body.machines.find((m) => m.id === "agent-1");
  expect(storm?.cpus).toBe(32);
  expect(storm?.latest?.cpuPct).toBe(32.5);
  expect(storm?.points).toHaveLength(1);
  expect(agent1?.cpus).toBe(8);
  expect(agent1?.latest?.cpuPct).toBe(78);

  // Machine filter query param narrows machines list
  const filtered = (await (
    await ctx.get("/api/status/metrics?range=1h&machine=agent-1")
  ).json()) as { machines: { label: string }[] };
  expect(filtered.machines.map((m) => m.label)).toEqual(["agent-1"]);

  // Live SSE stream emits `event: metric` when a new sample arrives
  const ac = new AbortController();
  const sseRes = await fetch(`${ctx.base}/api/status/events`, {
    signal: ac.signal,
  });
  expect(sseRes.status).toBe(200);
  const reader = sseRes.body?.getReader();
  if (!reader) throw new Error("expected SSE stream body");
  const dec = new TextDecoder();
  let buf = "";
  const readUntil = async (needle: string): Promise<string> => {
    const deadline = Date.now() + 2_000;
    while (!buf.includes(needle) && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
    }
    return buf;
  };
  await readUntil("event: issues");
  ctx.advanceTime(10_000);
  ctx.status.recordMetric(
    "local",
    {
      at: baseAt + 20_000,
      cpuPct: 44.0,
      cpus: 32,
      load1: 5.0,
      memUsedBytes: 25 * 1024 ** 3,
      memTotalBytes: 96 * 1024 ** 3,
      swapUsedBytes: 0,
      swapTotalBytes: 16 * 1024 ** 3,
      netRxBytesPerSec: 300_000,
      netTxBytesPerSec: 90_000,
      diskReadBytesPerSec: 900_000,
      diskWriteBytesPerSec: 400_000,
      diskFreeBytes: 200 * 1024 ** 3,
      diskTotalBytes: 1000 * 1024 ** 3,
    },
    "feed",
  );
  const streamed = await readUntil('"cpuPct":44');
  expect(streamed).toContain("event: metric");
  expect(streamed).toContain('"cpuPct":44');
  ac.abort();
  await reader.cancel().catch(() => {});
});
