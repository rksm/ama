// Shared types for the Internal Status and Logs feature (/status,
// /status/log/..., /api/status, /api/status/runners, /api/status/events,
// /api/status/logs/..., and /api/status/issues/ack; see STATUS.org).
//
// This module uses no Node, Bun, Electron, or DOM APIs, so the server, CLI,
// Electron desktop app, and browser pages can all import it.

import type { TrafficCount } from "./traffic.ts";

/** Severity of one log entry. */
export type LogLevel = "info" | "warn" | "error";

/** A single line or event in a component's log stream. */
export interface LogEntry {
  /** Monotonic sequence number within an in-memory buffer, when present. */
  seq?: number;
  /** Epoch time in milliseconds, or null when the underlying log had no timestamp. */
  ts: number | null;
  level: LogLevel;
  /** Subsystem or stream label (e.g. "server", "runner", "unit", "copilot", "page"). */
  source: string;
  /** Raw text of the line (may include ANSI SGR escape sequences). */
  text: string;
}

/** A paginated slice of a component's log, returned by GET /api/status/logs/... */
export interface LogChunk {
  entries: LogEntry[];
  /** Whether older entries exist before `entries[0]`. */
  hasMore: boolean;
  /** Opaque cursor to pass as `?before=` to load older entries, or null. */
  nextBefore: string | null;
  /** Cursor representing the latest position, for `?after=` on the SSE stream. */
  tailCursor: string | null;
  /** Number of error lines detected in the runner's OS unit journal, when relevant. */
  unitErrors?: number;
  /** Optional quiet note (for example, why a source is unavailable on an older machine). */
  note?: string | null;
}

/** Component kinds that expose an addressable log target. */
export type LogKind =
  | "runner"
  | "server"
  | "routines"
  | "watch"
  | "live"
  | "app"
  | "page"
  | "subsystem";

/** Log source selector values across component kinds. */
export type LogSource =
  | "runner"
  | "unit"
  | "merged"
  | "ring"
  | "journal"
  | "routines"
  | "watch"
  | "live"
  | "app"
  | "page"
  | "subsystem";

/** Source selector values for a runner log target. */
export type RunnerLogSource = "runner" | "unit" | "merged";

/** Source selector values for a dashboard server log target. */
export type ServerLogSource = "ring" | "journal";

/** Internal server subsystems exposed on /status. */
export const SUBSYSTEM_NAMES = ["copilot", "quota", "auto", "mcp"] as const;
export type StatusSubsystemName = (typeof SUBSYSTEM_NAMES)[number];

/** CPU and memory metrics for one OS process. */
export interface ProcessMetrics {
  cpuPct: number | null;
  rssBytes: number | null;
}

/** OS service info reported by a local or remote machine probe. */
export interface MachineServiceProbe {
  unit: string;
  running: boolean;
  pid: number | null;
  startedAt: number | null;
}

/** The routines' timer of a machine (ROUTINES.org, "The tick's log"), as its probe reports it. */
export interface RoutinesProbe {
  /** The tick's systemd unit or launchd label. */
  unit: string;
  /** Whether the timer starts the tick each minute. */
  active: boolean;
  /** When the last tick started, or null where the service manager does not say (macOS). */
  lastAt: number | null;
  /** How the last tick ended: "running", "ok", "exit N", or systemd's result, or null before the first. */
  lastResult: string | null;
  /** Error-level lines of the tick's log in the last 24 hours. */
  errors: number;
}

/** Lightweight runtime snapshot gathered locally or via `ama machine-status` over SSH. */
export interface MachineProbe {
  platform: string;
  load: [number, number, number] | null;
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
  liveCurrent: string | null;
  liveLastGood: string | null;
  service: MachineServiceProbe | null;
  processes: Record<number, ProcessMetrics>;
  runnerUnitErrors: Record<string, number>;
  /** Epoch ms timestamp of the newest counted OS unit error per runner ID. */
  runnerUnitErrorAt?: Record<string, number>;
  /** Error-level entries counted in the machine's dashboard OS service log. */
  serviceErrors?: number;
  /** The routines' timer, or null where none is set up. A machine with older ama leaves it out. */
  routines?: RoutinesProbe | null;
}

/** Kinds of health issues surfaced in /status and the ambient health badge. */
export type HealthIssueKind =
  | "runner-crashed"
  | "live-sync-diverged"
  | "tick-timer-missing"
  | "app-bootstrap-old"
  | "apply-failed"
  | "server-error"
  | "app-error"
  | "page-error";

/** A single persistent or transient health issue. */
export interface HealthIssue {
  id: string;
  kind: HealthIssueKind;
  severity: "error" | "warn";
  /** Persistent issues remain until fixed; transient errors clear on ack. */
  persistent: boolean;
  machine: string | null;
  title: string;
  detail: string;
  at: number;
  /** Addressable `ama:log:...` link to inspect this issue. */
  logLink: string;
  count?: number;
}

/** Dashboard server runtime summary (local or remote). */
export interface StatusServerInfo {
  id: string;
  machine: string;
  local: boolean;
  running: boolean;
  unit: string | null;
  pid: number | null;
  startedAt: number | null;
  commit: string | null;
  metrics: ProcessMetrics | null;
  errorCount: number;
  logLink: string;
  note?: string | null;
}

/** The routines' timer of one machine, on /status and in ama status. */
export interface StatusRoutinesInfo {
  machine: string;
  local: boolean;
  /** The tick's unit, or null where the machine has no routines' timer. */
  unit: string | null;
  active: boolean;
  lastAt: number | null;
  lastResult: string | null;
  /** Error-level lines of the tick's log in the last 24 hours. */
  errorCount: number;
  logLink: string;
}

/** Machine runtime summary: SSH watch, live sync, and OS metrics. */
export interface StatusMachineInfo {
  id: string;
  label: string;
  local: boolean;
  online: boolean;
  reason: string | null;
  retryAt: number | null;
  problem: string | null;
  ssh: string | null;
  session: string | null;
  platform: string | null;
  load: [number, number, number] | null;
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
  liveEnabled: boolean;
  liveCurrent: string | null;
  liveLastGood: string | null;
  liveSyncError: string | null;
  liveDiverged: boolean;
  probeNote: string | null;
  watchLogLink: string;
  liveLogLink: string;
}

/** Connected Ama desktop app or open / recently-disconnected browser page. */
export interface StatusClientInfo {
  id: string;
  kind: "app" | "page";
  connected: boolean;
  path: string | null;
  code: string | null;
  commit: string | null;
  bootstrap: number | null;
  needsBootstrap: number | null;
  outdatedBootstrap: boolean;
  since: number;
  disconnectedAt: number | null;
  errorCount: number;
  warnCount: number;
  lastErrorAt: number | null;
  logLink: string;
}

/** Internal server subsystem status (Copilot, Quota, Auto-summaries, MCP). */
export interface StatusSubsystemInfo {
  name: StatusSubsystemName;
  label: string;
  state: "running" | "idle" | "off" | "error";
  detail: string;
  pid: number | null;
  metrics: ProcessMetrics | null;
  errorCount: number;
  lastError: string | null;
  lastActivityAt: number | null;
  actions: string[];
  logLink: string;
}

/** Open or closed agent runner summary. */
export interface StatusRunnerInfo {
  id: string;
  machine: string;
  machineLabel: string;
  name: string | null;
  workspace: string | null;
  harness: string | null;
  open: boolean;
  status: string;
  holderPid: number | null;
  logicPid: number | null;
  holderCommit: string | null;
  logicCommit: string | null;
  needsRestart: string | null;
  closeReason: string | null;
  closedAt: number | null;
  createdAt: number | null;
  unitErrors: number;
  metrics: ProcessMetrics | null;
  logLink: string;
  agentLink: string;
}

/** Full runtime snapshot returned by GET /api/status. */
export interface StatusSnapshot {
  generatedAt: number;
  liveCurrent: string | null;
  liveLastGood: string | null;
  canUndo: boolean;
  ackedAt: number;
  issues: HealthIssue[];
  servers: StatusServerInfo[];
  machines: StatusMachineInfo[];
  /** The routines' timer of each machine whose probe knows it. */
  routines: StatusRoutinesInfo[];
  clients: StatusClientInfo[];
  subsystems: StatusSubsystemInfo[];
  runners: StatusRunnerInfo[];
  totalClosedRunners: number;
  /** Dashboard traffic counts since server start, largest received bytes first. */
  traffic: TrafficCount[];
}

/** Paginated runner list returned by GET /api/status/runners. */
export interface StatusRunnersPage {
  runners: StatusRunnerInfo[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

/** One log item uploaded by a browser page or Ama desktop app. */
export interface LogBatchItem {
  ts?: number;
  level: LogLevel;
  source?: string;
  text: string;
}

/** One log item uploaded by a browser page to POST /api/pages/:id/logs. */
export type PageLogBatchItem = LogBatchItem;

/** One log item uploaded by the Ama desktop app to POST /api/app/:id/logs. */
export type AppLogBatchItem = LogBatchItem;
