// Internal Status & Logs backend: runtime component aggregator, on-demand OS
// metrics polling, ambient health issue tracking, paginated/streaming log
// routes, $EDITOR opener, and operational controls (STATUS.org, Step 2).

import { spawn as spawnDetached } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Server } from "bun";
import {
  type ApplyEntry,
  LiveError,
  type LogEntry as LiveLogEntry,
  liveHead,
  short,
} from "../live/apply.ts";
import { codeDir, readPointer, runningCode } from "../live/code.ts";
import { syncLive } from "../live/sync.ts";
import {
  checkLogCursor,
  countUnitErrors,
  DEFAULT_LOG_LINES,
  followMergedRunnerLog,
  followRunnerLog,
  followServiceLog,
  followUnitJournal,
  formatLogEntry,
  MAX_LOG_LINES,
  parseLogLine,
  probeMachineStatus,
  probeProcessMetrics,
  readMergedRunnerLog,
  readRunnerLog,
  readServiceLog,
  readUnitJournal,
} from "../runner/logs.ts";
import { agentFolder, type Env, isName } from "../runner/paths.ts";
import type { Closed } from "../runner/record.ts";
import { LOG } from "../runner/runner.ts";
import { parseMetricSample } from "../runner/sys-metrics.ts";
import {
  checkUnitName,
  DEFAULT_SERVICE_UNIT,
  LAUNCHD,
  restartServiceDetached,
  SELF,
  serviceStatus,
} from "../runner/units.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type AppLogBatchItem,
  type HealthIssue,
  type LogChunk,
  type LogEntry,
  type LogLevel,
  type MachineMetricSample,
  type MachineMetricsSeries,
  type MachineProbe,
  METRICS_RANGES,
  type MetricsRange,
  type PageLogBatchItem,
  type ProcessMetrics,
  type RoutinesProbe,
  type RunnerLogSource,
  type ServerLogSource,
  type StatusClientInfo,
  type StatusMachineInfo,
  type StatusMetricEvent,
  type StatusMetricsSnapshot,
  type StatusRoutinesInfo,
  type StatusRunnerInfo,
  type StatusRunnersPage,
  type StatusServerInfo,
  type StatusSnapshot,
  type StatusSubsystemInfo,
  type StatusSubsystemName,
  SUBSYSTEM_NAMES,
} from "../shared/status.ts";
import { trafficCounts } from "../shared/traffic.ts";
import { blockLink, logLink } from "../view/agent-links.ts";
import type { QuotaPolicyEvent } from "../view/quota-policy.ts";
import { findMachine } from "../view/view.ts";
import { checkAction, errorResponse } from "./checks.ts";
import type { ClosedEntry, ClosedList } from "./closed.ts";
import { copilotStatus, GITHUB } from "./copilot.ts";
import { openInEditor } from "./edit.ts";
import type { StatusLogs } from "./log-buffer.ts";
import {
  CommandFailed,
  type MachineClient,
  sshTarget,
  type Target,
} from "./machine.ts";
import {
  isMetricsRange,
  MachineMetricsHistory,
  RANGE_SPECS,
} from "./machine-metrics.ts";
import type { McpManager } from "./mcp.ts";
import { CLIENT_ID, PAGE_PATH, type PageStreams } from "./page-streams.ts";
import type { Quota } from "./quota.ts";
import type { QuotaEventLog } from "./quota-events.ts";
import type { Refresher } from "./refresh.ts";
import { loadJson } from "./saved.ts";
import type { Store } from "./state.ts";

/** Closed runners within this window count as recent (24 h), matching src/runner/logs.ts. */
const RECENT_RUNNER_MS = 24 * 60 * 60 * 1000;
/** Retention window for dismissed health issue fingerprints (30 d). */
const DISMISSED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Default OS metrics polling interval while >= 1 /status SSE client is open. */
const DEFAULT_PROBE_INTERVAL_MS = 3_000;
/** Minimum cadence for local unit journal error batch scans (avoids spawning journalctl every 3 s). */
const UNIT_ERROR_POLL_MS = 30_000;
/** Default minimum cadence for remote SSH OS probes while subscribed. */
const DEFAULT_REMOTE_PROBE_MS = 15_000;
/** Maximum age for a cached OS metrics probe on `GET /api/status?probe=1`. */
const PROBE_CACHE_MS = 3_000;
/** Timeout for a remote `ama agent machine-status` SSH call. */
const REMOTE_PROBE_TIMEOUT_MS = 8_000;
/** Timeout for a remote log read or service restart over SSH. */
const REMOTE_LOG_TIMEOUT_MS = 15_000;
/** Backoff when a remote machine runs an older `ama` without `machine-status`. */
const OLD_AMA_BACKOFF_MS = 60_000;
/** Backoff when a remote probe fails due to transient error/timeout. */
const PROBE_ERROR_BACKOFF_MS = 15_000;
/** Default debounce before pushing ambient health issue updates on /api/events. */
const DEFAULT_ISSUE_DEBOUNCE_MS = 100;
/** Debounce for /api/status/events snapshot pushes after rapid state updates. */
const SNAPSHOT_DEBOUNCE_MS = 100;
/** Keep-alive comment interval on SSE streams. */
const SSE_PING_MS = 30_000;
/** Local live log poll interval while a client tails `/api/status/logs/live/:machine/stream`. */
const LIVE_LOG_POLL_MS = 2_000;
/** Maximum log entries accepted in one client upload batch. */
const MAX_INGEST_BATCH = 200;
/** Maximum runners returned per page by `GET /api/status/runners`. */
const MAX_RUNNERS_LIMIT = 200;
/** Default runners returned per page by `GET /api/status/runners`. */
const DEFAULT_RUNNERS_LIMIT = 50;
/** Retention window for temporary log files opened in $EDITOR (24 h). */
const TEMP_LOG_TTL_MS = 24 * 60 * 60 * 1000;
/** Valid numeric cursor pattern for ring buffers and file byte offsets. */
const NUMERIC_CURSOR = /^\d+$/;
/** Valid systemd journal cursor pattern. */
const JOURNAL_CURSOR = /^ji?_[A-Za-z0-9_-]+$/;
/** Valid merged runner+unit cursor pattern. */
const MERGED_CURSOR = /^m_[A-Za-z0-9_-]+$/;
/** Quiet note shown when a remote machine lacks `machine-status` / `service-log`. */
const OLD_REMOTE_NOTE =
  "sync or deploy ama for OS metrics and remote service logs";

const RUNNER_SOURCES = new Set<RunnerLogSource>(["runner", "unit", "merged"]);
const SERVER_SOURCES = new Set<ServerLogSource>(["ring", "journal"]);
const SUBSYSTEM_SET = new Set<string>(SUBSYSTEM_NAMES);

/** Stand-in for local OS probing (tests pass a fake to avoid touching /proc or systemd). */
export type ProbeLocal = (session: string, env: Env) => Promise<MachineProbe>;

/** Restarts a local or remote dashboard service; returns error string or null on success. */
export type RestartDashboard = (
  target: Target,
  unit: string,
  client: MachineClient | undefined,
) => Promise<string | null>;

/** Result of a live undo request (real detached launcher or test stand-in). */
export interface LiveUndoResult {
  ok: boolean;
  detail: string;
  error?: string;
  status?: number;
}

/** Triggers a live undo (outside the server's cgroup in production, or a stand-in in tests). */
export type LiveUndo = (context: {
  metaRepo: string | null;
  unit: string;
  url: string;
}) => Promise<LiveUndoResult>;

/** Stand-in for `POST /api/status/machines/:machine/sync`. */
export type SyncMachine = (
  target: Target,
  client: MachineClient,
) => Promise<{ live: string | null; error: string | null }>;

/** Environment variables forwarded into a detached `systemd-run --user` live undo unit. */
const UNDO_FORWARD_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "TMPDIR",
  "XDG_RUNTIME_DIR",
  "AMA_STATE_DIR",
  "AMA_RUNTIME_DIR",
  "AMA_DASHBOARD_STATE_DIR",
  "AMA_UNIT",
  "AMA_URL",
  "AMA_BOOT_ID",
  "AMA_BUILD",
  "AMA_BUN",
  "AMA_OMNI",
] as const;

/**
 * Checks whether the current process actually runs inside the named OS service
 * unit (Linux cgroup membership or macOS launchd job identity/PID), so an
 * ad-hoc `ama serve` started from a shell or agent runner unit can never
 * restart Robert's live dashboard service.
 */
export async function isOwnServiceUnit(
  unit: string,
  env: Env,
  opts?: {
    cgroupFile?: string;
    pid?: number;
    ppid?: number;
    launchd?: boolean;
    checkServiceStatus?: typeof serviceStatus;
  },
): Promise<boolean> {
  try {
    checkUnitName(unit);
  } catch {
    return false;
  }
  const isLaunchd = opts?.launchd ?? LAUNCHD;
  if (isLaunchd) {
    if (env.XPC_SERVICE_NAME === unit) return true;
    const st = await (opts?.checkServiceStatus ?? serviceStatus)(unit, env);
    const pid = opts?.pid ?? process.pid;
    const ppid = opts?.ppid ?? process.ppid;
    return Boolean(
      st?.running && st.pid !== null && (st.pid === pid || st.pid === ppid),
    );
  }
  try {
    const text = await readFile(
      opts?.cgroupFile ?? "/proc/self/cgroup",
      "utf8",
    );
    const suffix = `/${unit}`;
    const serviceSuffix = unit.includes(".") ? null : `/${unit}.service`;
    for (const line of text.split("\n")) {
      if (!line) continue;
      const first = line.indexOf(":");
      const second = first >= 0 ? line.indexOf(":", first + 1) : -1;
      if (second < 0) continue;
      const path = line.slice(second + 1).trim();
      if (
        path.endsWith(suffix) ||
        (serviceSuffix !== null && path.endsWith(serviceSuffix))
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Production dashboard service restarter (passed only by `src/main.ts`).
 * For the local machine, verifies via `isOwnServiceUnit` that this process
 * actually belongs to `unit` before restarting it, so `just dev` or an ad-hoc
 * `ama serve` started from an agent runner unit never restarts Robert's live
 * dashboard service.
 */
export function realRestartDashboard(
  env: Env,
  opts?: {
    cgroupFile?: string;
    pid?: number;
    ppid?: number;
    launchd?: boolean;
    checkServiceStatus?: typeof serviceStatus;
    restart?: (unit: string, env: Env) => Promise<string | null>;
  },
): RestartDashboard {
  return async (target, unit, client) => {
    if (target.ssh === null) {
      if (!(await isOwnServiceUnit(unit, env, opts))) {
        return `local dashboard restart is only allowed from inside ${unit}`;
      }
      return (opts?.restart ?? restartServiceDetached)(unit, env);
    }
    if (!client) return `no client for ${target.label}`;
    try {
      await client.run(
        ["agent", "service-restart", "--detach"],
        "",
        REMOTE_LOG_TIMEOUT_MS,
      );
      return null;
    } catch (err) {
      return errorMessage(err);
    }
  };
}

/** Reads `code/log.jsonl` synchronously, skipping unreadable/torn lines. */
function readLiveLogEntries(env: Env): LiveLogEntry[] {
  const file = join(codeDir(env), "log.jsonl");
  try {
    const text = readFileSync(file, "utf8");
    const entries: LiveLogEntry[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed === "object" && parsed !== null) {
          entries.push(parsed as LiveLogEntry);
        }
      } catch {
        // Skip torn or malformed lines.
      }
    }
    return entries;
  } catch {
    return [];
  }
}

function findUndoableApply(entries: LiveLogEntry[]): ApplyEntry | null {
  const last = entries.findLast(
    (e): e is ApplyEntry =>
      (e.kind === "apply" || e.kind === "undo") && e.result === "live",
  );
  return last?.from && last.from !== last.to ? last : null;
}

/** Strips `GIT_*` variables so detached git/undo helpers never inherit a caller's repo env. */
function stripGitEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || key.startsWith("GIT_")) continue;
    out[key] = value;
  }
  return out;
}

/** Builds `--setenv=KEY=VALUE` flags for a detached `systemd-run --user` live undo unit. */
export function undoSystemdSetenvArgs(env: Env): string[] {
  const args: string[] = [];
  for (const key of UNDO_FORWARD_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== "") {
      args.push(`--setenv=${key}=${value}`);
    }
  }
  return args;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** POSIX shell script run by the detached live-undo helper (exported for unit tests). */
export const UNDO_HELPER_SCRIPT = [
  "set -eu",
  "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX",
  'meta_repo="$1"; live="$2"; unit="$3"; url="$4"; base_tmp="$5"; log_file="$6"; lock_dir="$7"; shift 7',
  'tmp="$(mktemp -d "$base_tmp/ama-live-undo-XXXXXX")"',
  'wt="$tmp/worktree"',
  'out="$tmp/out.log"',
  "count_lines() {",
  '  if [ -f "$1" ]; then wc -l < "$1" 2>/dev/null | tr -d "[:space:]"; else echo 0; fi',
  "}",
  'before_lines="$(count_lines "$log_file")"',
  '[ -n "$before_lines" ] || before_lines=0',
  "cleanup() {",
  "  rc=$?",
  "  set +e",
  '  if [ "$rc" -ne 0 ]; then',
  '    after_lines="$(count_lines "$log_file")"',
  '    [ -n "$after_lines" ] || after_lines=0',
  '    if [ "$after_lines" -le "$before_lines" ]; then',
  "      detail=\"$(tail -c 400 \"$out\" 2>/dev/null | tr '\\r\\n\\t' '   ' | tr -cd '\\040-\\176' | sed 's/\\\\/\\\\\\\\/g; s/\"/\\\\\"/g')\"",
  '      if [ -n "$detail" ]; then detail="helper: $detail"; else detail="helper: live undo exited with code $rc"; fi',
  '      ts="$(date +%s)000"',
  '      mkdir -p "$(dirname "$log_file")" 2>/dev/null || true',
  '      printf \'{"at":%s,"kind":"undo","from":"%s","to":"%s","result":"health","detail":"%s"}\\n\' "$ts" "$live" "$live" "$detail" >> "$log_file" 2>/dev/null || true',
  "    fi",
  "  fi",
  '  git -C "$meta_repo" worktree remove --force "$wt" 2>/dev/null || true',
  '  rm -rf "$tmp"',
  '  [ -n "$lock_dir" ] && rm -rf "$lock_dir" 2>/dev/null || true',
  "}",
  "trap cleanup EXIT",
  'git -C "$meta_repo" worktree add --quiet --detach "$wt" "$live" >"$out" 2>&1',
  'cd "$wt"',
  '"$@" live undo --unit "$unit" --url "$url" >>"$out" 2>&1',
].join("\n");

/**
 * Production detached live-undo launcher (passed only by `src/main.ts`).
 * Validates `metaRepo`, the undoable live log entry, and `live` upfront, then
 * spawns a detached helper outside the dashboard's cgroup/process group
 * (`systemd-run --user` on Linux — refusing without fallback if unavailable —
 * and detached `sh` with a lock directory on macOS). The helper forwards the
 * server's `AMA_*`/`PATH` environment, strips `GIT_*`, prevents concurrent
 * double-undos (`409`), removes its temp worktree in `EXIT`, and appends a
 * failed entry to `code/log.jsonl` if it exits non-zero before `undo()` logs.
 */
export function realLiveUndo(env: Env, opts?: { launchd?: boolean }): LiveUndo {
  const isLaunchd = opts?.launchd ?? LAUNCHD;
  return async ({ metaRepo, unit, url }) => {
    if (!metaRepo) {
      return {
        ok: false,
        detail: "",
        error: "config.yaml names no meta-repo, so live undo is unavailable",
        status: 400,
      };
    }
    checkUnitName(unit);
    const lastApply = findUndoableApply(readLiveLogEntries(env));
    if (!lastApply) {
      return {
        ok: false,
        detail: "",
        error: "no applied commit to undo",
        status: 400,
      };
    }
    let live: string;
    try {
      live = await liveHead(metaRepo, env);
    } catch (err) {
      return {
        ok: false,
        detail: "",
        error: errorMessage(err),
        status: err instanceof LiveError ? 400 : 502,
      };
    }
    if (lastApply.to !== live) {
      return {
        ok: false,
        detail: "",
        error: `the log's last apply brought ${short(lastApply.to)}, but live is at ${short(live)}`,
        status: 400,
      };
    }

    const dir = codeDir(env);
    const logFile = join(dir, "log.jsonl");
    const lockDir = isLaunchd ? join(dir, "undo.lock") : "";

    const sh = Bun.which("sh", { PATH: env.PATH ?? "" }) ?? "/bin/sh";
    const runner = [
      sh,
      "-c",
      UNDO_HELPER_SCRIPT,
      "ama-live-undo",
      metaRepo,
      live,
      unit,
      url,
      tmpdir(),
      logFile,
      lockDir,
      ...SELF,
    ];

    if (!isLaunchd) {
      const systemdRun = Bun.which("systemd-run", { PATH: env.PATH ?? "" });
      if (!systemdRun) {
        return {
          ok: false,
          detail: "",
          error:
            "systemd-run is not in PATH; cannot detach live undo outside the dashboard service",
          status: 502,
        };
      }
      const undoUnit = `ama-live-undo-${Bun.hash(dir).toString(16).slice(0, 8)}.service`;
      const systemctl = Bun.which("systemctl", { PATH: env.PATH ?? "" });
      if (systemctl) {
        try {
          const check = Bun.spawn(
            [
              systemctl,
              "--user",
              "show",
              "-p",
              "ActiveState",
              "--value",
              undoUnit,
            ],
            {
              env: env as Record<string, string>,
              stdin: "ignore",
              stdout: "pipe",
              stderr: "ignore",
              timeout: 3_000,
            },
          );
          const [stateOut, stateCode] = await Promise.all([
            new Response(check.stdout).text(),
            check.exited,
          ]);
          const active = stateCode === 0 ? stateOut.trim() : "";
          if (
            active === "active" ||
            active === "activating" ||
            active === "reloading"
          ) {
            return {
              ok: false,
              detail: "",
              error: "a live undo is already running",
              status: 409,
            };
          }
          if (active === "failed") {
            const reset = Bun.spawn(
              [systemctl, "--user", "reset-failed", undoUnit],
              {
                env: env as Record<string, string>,
                stdin: "ignore",
                stdout: "ignore",
                stderr: "ignore",
                timeout: 3_000,
              },
            );
            await reset.exited;
          }
        } catch {
          // Proceed and let systemd-run enforce unit uniqueness.
        }
      }
      try {
        const child = Bun.spawn(
          [
            systemdRun,
            "--user",
            "--collect",
            "--quiet",
            `--unit=${undoUnit}`,
            ...undoSystemdSetenvArgs(env),
            ...runner,
          ],
          {
            env: env as Record<string, string>,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "pipe",
            timeout: 5_000,
          },
        );
        const [stderr, code] = await Promise.all([
          new Response(child.stderr).text(),
          child.exited,
        ]);
        if (code !== 0) {
          const msg = stderr.trim();
          if (/already exists|already active/i.test(msg)) {
            return {
              ok: false,
              detail: "",
              error: "a live undo is already running",
              status: 409,
            };
          }
          return {
            ok: false,
            detail: "",
            error: `could not schedule live undo: ${msg || `systemd-run exited with code ${code}`}`,
            status: 502,
          };
        }
        return {
          ok: true,
          detail: "Live undo started; follow the live log for progress",
        };
      } catch (err) {
        return {
          ok: false,
          detail: "",
          error: `could not schedule live undo: ${errorMessage(err)}`,
          status: 502,
        };
      }
    }

    // macOS (launchd): acquire atomic lock directory before detaching.
    try {
      await mkdir(dir, { recursive: true });
      try {
        await mkdir(lockDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
        const pidText = await readFile(join(lockDir, "pid"), "utf8").catch(
          () => "",
        );
        const existingPid = Number.parseInt(pidText.trim(), 10);
        if (isPidAlive(existingPid)) {
          return {
            ok: false,
            detail: "",
            error: "a live undo is already running",
            status: 409,
          };
        }
        await rm(lockDir, { recursive: true, force: true });
        try {
          await mkdir(lockDir);
        } catch (retryErr) {
          if ((retryErr as NodeJS.ErrnoException)?.code === "EEXIST") {
            return {
              ok: false,
              detail: "",
              error: "a live undo is already running",
              status: 409,
            };
          }
          throw retryErr;
        }
      }

      const child = spawnDetached(runner[0] as string, runner.slice(1), {
        env: stripGitEnv(env),
        stdio: "ignore",
        detached: true,
      });
      const spawnErr = await new Promise<Error | null>((resolve) => {
        child.once("spawn", () => resolve(null));
        child.once("error", resolve);
      });
      if (spawnErr) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        return {
          ok: false,
          detail: "",
          error: `could not schedule live undo: ${spawnErr.message}`,
          status: 502,
        };
      }
      if (child.pid !== undefined) {
        await writeFile(join(lockDir, "pid"), `${child.pid}\n`, "utf8").catch(
          () => {},
        );
      }
      child.unref();
      return {
        ok: true,
        detail: "Live undo started; follow the live log for progress",
      };
    } catch (err) {
      await rm(lockDir, { recursive: true, force: true }).catch(() => {});
      return {
        ok: false,
        detail: "",
        error: `could not schedule live undo: ${errorMessage(err)}`,
        status: 502,
      };
    }
  };
}

/** Saved fingerprint of a dismissed health issue. */
export interface DismissedIssue {
  at: number;
  count: number;
  detail: string;
  dismissedAt: number;
}

/** Persisted health issue acknowledgements and dismissals (`status-issues.json`). */
export interface SavedStatusIssues {
  ackedAt: number;
  dismissed: Record<string, DismissedIssue>;
}

export function statusIssuesFile(stateDir: string): string {
  return join(stateDir, "status-issues.json");
}

function isDismissedIssue(value: unknown): value is DismissedIssue {
  const v = value as DismissedIssue | null;
  return (
    typeof v === "object" &&
    v !== null &&
    typeof v.at === "number" &&
    Number.isFinite(v.at) &&
    typeof v.count === "number" &&
    Number.isFinite(v.count) &&
    typeof v.detail === "string" &&
    typeof v.dismissedAt === "number" &&
    Number.isFinite(v.dismissedAt)
  );
}

export function loadStatusIssues(file: string): Promise<SavedStatusIssues> {
  const empty: SavedStatusIssues = { ackedAt: 0, dismissed: {} };
  return loadJson(file, empty, (data) => {
    const raw = data as Partial<SavedStatusIssues> | null;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error("status issues must be an object");
    }
    const ackedAt =
      typeof raw.ackedAt === "number" &&
      Number.isFinite(raw.ackedAt) &&
      raw.ackedAt >= 0
        ? Math.floor(raw.ackedAt)
        : 0;
    const dismissed: Record<string, DismissedIssue> = {};
    if (
      typeof raw.dismissed === "object" &&
      raw.dismissed !== null &&
      !Array.isArray(raw.dismissed)
    ) {
      for (const [id, entry] of Object.entries(raw.dismissed)) {
        if (isDismissedIssue(entry)) dismissed[id] = entry;
      }
    }
    return { ackedAt, dismissed };
  });
}

export interface StatusServiceOptions {
  store: Store;
  closed: ClosedList;
  targets: Target[];
  machines: Map<string, MachineClient>;
  logs: StatusLogs;
  pages?: PageStreams;
  refresher: Refresher;
  quota?: Quota;
  quotaEvents?: QuotaEventLog;
  mcp?: McpManager;
  editor?: string;
  env?: Env;
  now?: () => number;
  startedAt?: number;
  probeLocal?: ProbeLocal;
  probeIntervalMs?: number;
  remoteProbeIntervalMs?: number;
  issueDebounceMs?: number;
  restartDashboard?: RestartDashboard;
  liveUndo?: LiveUndo;
  syncMachine?: SyncMachine;
  countUnitErrors?: (session: string, id: string, env: Env) => Promise<number>;
  /** Initial persisted ackedAt and dismissed issues (from `status-issues.json`). */
  savedIssues?: SavedStatusIssues;
  /** Called whenever ackedAt or dismissed issues change, to persist `status-issues.json`. */
  saveIssues?: () => void;
  /** Persistent time-series history for per-machine OS system metrics. */
  metricsHistory?: MachineMetricsHistory;
}

interface ProbeState {
  probe: MachineProbe | null;
  note: string | null;
  at: number;
  backoffUntil: number;
  unitErrorsAt: number;
}

interface LiveLogCache {
  path: string;
  mtimeMs: number;
  size: number;
  entries: LiveLogEntry[];
}

interface StatusSubscriber {
  write: (text: string) => void;
  close: () => void;
}

type ParsedLogTarget =
  | { kind: "runner"; machine: string; id: string }
  | { kind: "server"; machine: string }
  | { kind: "routines"; machine: string }
  | { kind: "watch"; machine: string }
  | { kind: "live"; machine: string }
  | { kind: "app"; id: string }
  | { kind: "page"; id: string }
  | { kind: "subsystem"; name: StatusSubsystemName };

type LogAction = "read" | "stream" | "editor";

interface ParsedLogRequest {
  target: ParsedLogTarget;
  action: LogAction;
}

/**
 * Runtime status aggregator, OS metrics poller, log router/streamer, and
 * operational action handler for `/status` and `/api/status/*`.
 */
export class StatusService {
  private readonly env: Env;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly probeIntervalMs: number;
  private readonly remoteProbeIntervalMs: number;
  private readonly issueDebounceMs: number;
  private readonly probes = new Map<string, ProbeState>();
  private readonly probeGen = new Map<string, number>();
  private readonly wasOnline = new Map<string, boolean>();
  private readonly liveSyncErrorSince = new Map<
    string,
    { text: string; at: number }
  >();
  private readonly statusSubs = new Set<StatusSubscriber>();
  private readonly issueListeners = new Set<(issues: HealthIssue[]) => void>();
  private readonly activeStreamClosers = new Set<() => void>();
  private readonly dismissed = new Map<string, DismissedIssue>();
  private readonly metricsHistory: MachineMetricsHistory;
  private readonly lastFeedMetricAt = new Map<string, number>();
  private lastIssues: HealthIssue[] = [];
  private lastAckedAt = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private probeInFlight: Promise<void> | null = null;
  private liveUndoPending = false;
  private issueTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private liveLogCache: LiveLogCache | null = null;
  private stopped = false;
  private readonly unsubs: (() => void)[] = [];

  constructor(private readonly opts: StatusServiceOptions) {
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? (() => Date.now());
    this.startedAt = opts.startedAt ?? this.now();
    this.probeIntervalMs = opts.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    this.remoteProbeIntervalMs =
      opts.remoteProbeIntervalMs ?? DEFAULT_REMOTE_PROBE_MS;
    this.issueDebounceMs = opts.issueDebounceMs ?? DEFAULT_ISSUE_DEBOUNCE_MS;
    this.metricsHistory =
      opts.metricsHistory ??
      new MachineMetricsHistory({ v: 1, machines: {} }, undefined, {
        now: this.now,
      });
    if (opts.savedIssues) {
      if (opts.savedIssues.ackedAt > 0) {
        opts.logs.ack(opts.savedIssues.ackedAt);
      }
      const cutoff = this.now() - DISMISSED_TTL_MS;
      for (const [id, entry] of Object.entries(opts.savedIssues.dismissed)) {
        if (entry.dismissedAt >= cutoff) this.dismissed.set(id, entry);
      }
    }
    this.lastAckedAt = opts.logs.ackedAt;
    for (const t of opts.store.state().targets) {
      this.wasOnline.set(t.id, t.status === "online");
    }

    // Mirror historical and live quota policy events into the quota subsystem
    // ring buffer so pagination and SSE streaming share one consistent cursor.
    if (opts.quotaEvents) {
      for (const event of opts.quotaEvents.recentEvents(200)) {
        opts.logs.subsystems.quota.push(formatQuotaPolicyEvent(event));
      }
      this.unsubs.push(
        opts.quotaEvents.listen((event) => {
          opts.logs.subsystems.quota.push(formatQuotaPolicyEvent(event));
        }),
      );
    }

    this.unsubs.push(
      opts.store.listen((change) => {
        if (change.type === "target") {
          const id = change.target.id;
          const prevOnline = this.wasOnline.get(id) ?? false;
          const nowOnline = change.target.status === "online";
          this.wasOnline.set(id, nowOnline);
          const state = this.probes.get(id);
          if (!nowOnline) {
            this.probeGen.set(id, (this.probeGen.get(id) ?? 0) + 1);
            if (state) {
              state.backoffUntil = 0;
              state.note = null;
              if (state.probe) {
                state.probe = {
                  ...state.probe,
                  processes: {},
                  runnerUnitErrors: {},
                };
              }
            }
          } else if (!prevOnline && state) {
            // Reset probe backoff only on a fresh transition into online,
            // not on workspace/live/problem updates while already online.
            state.backoffUntil = 0;
          }
        }
        this.notifyChange();
      }),
    );

    this.unsubs.push(
      opts.closed.listen(() => {
        this.notifyChange();
      }),
    );

    this.unsubs.push(
      opts.logs.server.subscribe((entry) => {
        if (entry.level === "error") this.scheduleIssueCheck();
        this.scheduleSnapshotPush();
      }),
    );

    opts.pages?.setOnChange(() => this.notifyChange());
    this.lastIssues = this.computeIssues();
  }

  /** Stops all timers, listeners, and open status/log SSE streams. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopPolling();
    this.metricsHistory.flush();
    if (this.issueTimer !== null) {
      clearTimeout(this.issueTimer);
      this.issueTimer = null;
    }
    if (this.snapshotTimer !== null) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    this.opts.pages?.setOnChange(undefined);
    for (const unsub of this.unsubs.splice(0)) unsub();
    for (const sub of [...this.statusSubs]) sub.close();
    this.statusSubs.clear();
    for (const closeStream of [...this.activeStreamClosers]) closeStream();
    this.activeStreamClosers.clear();
    this.issueListeners.clear();
  }

  /** Notifies status subscribers and checks for ambient health issue changes. */
  notifyChange(): void {
    if (this.stopped) return;
    this.scheduleIssueCheck();
    this.scheduleSnapshotPush();
  }

  /** Current computed health issues (persistent + unacknowledged transient). */
  issues(): HealthIssue[] {
    return this.computeIssues();
  }

  /** Subscribes to debounced ambient health issue updates (for `/api/events`). */
  listenIssues(fn: (issues: HealthIssue[]) => void): () => void {
    this.issueListeners.add(fn);
    return () => {
      this.issueListeners.delete(fn);
    };
  }

  /** Builds a complete `StatusSnapshot` from current in-memory state + cached OS probes. */
  snapshot(): StatusSnapshot {
    const now = this.now();
    const liveEntries = this.readLocalLiveLog();
    const localTarget = this.localTarget();
    const localProbe = localTarget
      ? (this.probes.get(localTarget.id)?.probe ?? null)
      : null;

    const liveCurrent =
      localProbe?.liveCurrent ?? readPointer(this.env, "current");
    const liveLastGood =
      localProbe?.liveLastGood ?? readPointer(this.env, "last-good");

    const machines = this.buildMachines(liveCurrent, liveLastGood);
    const servers = this.buildServers(localProbe);
    const routines = this.buildRoutines();
    const clients = this.buildClients();
    const subsystems = this.buildSubsystems(localProbe);
    const openRunners = this.buildOpenRunners();
    const openKeys = new Set(openRunners.map((r) => `${r.machine}\0${r.id}`));
    const allClosed = this.buildClosedRunners(openKeys);
    const recentClosed = allClosed.filter((r) => isRecentOrErrored(r, now));
    const runners = [...openRunners, ...recentClosed];
    const issues = this.computeIssuesFast({
      now,
      machines,
      clients,
      liveEntries,
      localLabel: localTarget?.label ?? "local",
    });

    return {
      generatedAt: now,
      liveCurrent,
      liveLastGood,
      canUndo: this.canUndo(liveEntries),
      ackedAt: this.opts.logs.ackedAt,
      issues,
      servers,
      machines,
      routines,
      clients,
      subsystems,
      runners,
      totalClosedRunners: allClosed.length,
      traffic: trafficCounts(),
    };
  }

  // -------------------------------------------------------------------------
  // HTTP / SSE Routes
  // -------------------------------------------------------------------------

  /** Records a system metrics sample for `machineId` (from feed or probe fallback). */
  recordMetric(
    machineId: string,
    raw: MachineMetricSample,
    source: "feed" | "probe" = "feed",
  ): void {
    if (this.stopped) return;
    const now = this.now();
    if (source === "feed") {
      this.lastFeedMetricAt.set(machineId, now);
    } else {
      const lastFeed = this.lastFeedMetricAt.get(machineId) ?? 0;
      if (now - lastFeed < 30_000) return;
    }
    const counts = this.machineAgentCounts(machineId);
    // Stamp with the server's clock so all machines share one aligned time axis.
    const sample: MachineMetricSample = {
      ...raw,
      at: now,
      openAgents: counts.openAgents,
      workingAgents: counts.workingAgents,
    };
    this.metricsHistory.add(machineId, sample);
    if (this.statusSubs.size > 0) {
      const target = this.opts.targets.find((t) => t.id === machineId);
      const stateTarget = this.opts.store
        .state()
        .targets.find((t) => t.id === machineId);
      const probe = this.probes.get(machineId)?.probe ?? null;
      const payload: StatusMetricEvent = {
        machine: machineId,
        label: target?.label ?? machineId,
        online: stateTarget?.status === "online",
        platform:
          probe?.platform ?? (target?.ssh === null ? process.platform : null),
        openAgents: counts.openAgents,
        workingAgents: counts.workingAgents,
        sample,
      };
      const frame = `event: metric\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const sub of [...this.statusSubs]) sub.write(frame);
    }
  }

  private machineAgentCounts(machineId: string): {
    openAgents: number;
    workingAgents: number;
  } {
    const open = this.opts.store.openRecords(machineId);
    let workingAgents = 0;
    for (const rec of open) {
      if (rec.status === "working") workingAgents++;
    }
    return { openAgents: open.length, workingAgents };
  }

  /** Builds a downsampled `StatusMetricsSnapshot` for `GET /api/status/metrics`. */
  metricsSnapshot(
    range: MetricsRange = "1h",
    machineParam = "all",
  ): StatusMetricsSnapshot {
    const now = this.now();
    const spec = RANGE_SPECS[range];
    const from = now - spec.spanMs;
    const stateById = new Map(
      this.opts.store.state().targets.map((t) => [t.id, t]),
    );
    const wanted =
      machineParam && machineParam !== "all"
        ? findMachine(this.opts.targets, machineParam)
        : null;
    const filteredTargets =
      machineParam && machineParam !== "all"
        ? this.opts.targets.filter((t) =>
            wanted
              ? t.id === wanted.id
              : t.id === machineParam || t.label === machineParam,
          )
        : this.opts.targets;

    const machines: MachineMetricsSeries[] = filteredTargets.map((target) => {
      const local = target.ssh === null;
      const info = stateById.get(target.id);
      const online = info?.status === "online";
      const probe = this.probes.get(target.id)?.probe ?? null;
      const counts = this.machineAgentCounts(target.id);
      const latest =
        this.metricsHistory.latest(target.id) ?? probe?.system ?? null;
      const q = this.metricsHistory.points(target.id, range, now);
      return {
        id: target.id,
        label: target.label,
        local,
        online,
        platform: probe?.platform ?? (local ? process.platform : null),
        cpus: latest?.cpus ?? null,
        openAgents: counts.openAgents,
        workingAgents: counts.workingAgents,
        latest,
        points: q.points,
      };
    });

    return {
      generatedAt: now,
      range,
      from,
      to: now,
      stepMs: spec.stepMs,
      machines,
    };
  }

  /** `GET /api/status/metrics?range=15m|1h|6h|24h|7d[&machine=...]` */
  metricsRoute(req: Request): Response {
    if (req.method !== "GET") return errorResponse(405, "use GET");
    const params = new URL(req.url).searchParams;
    const rawRange = params.get("range")?.trim() || "1h";
    if (!isMetricsRange(rawRange)) {
      return errorResponse(
        400,
        `range must be one of ${METRICS_RANGES.join(", ")}`,
      );
    }
    const machineParam = params.get("machine")?.trim() || "all";
    return Response.json(this.metricsSnapshot(rawRange, machineParam));
  }

  /** `GET /api/status[?probe=1]` */
  async statusRoute(req: Request): Promise<Response> {
    if (req.method !== "GET") return errorResponse(405, "use GET");
    const url = new URL(req.url);
    const probeParam = url.searchParams.get("probe");
    if (probeParam === "1" || probeParam === "true" || probeParam === "force") {
      await this.probeAll(probeParam === "force");
    }
    return Response.json(this.snapshot());
  }

  /** `GET /api/status/runners?machine=…&closed=all&q=…&limit=50&offset=0` */
  runnersRoute(req: Request): Response {
    if (req.method !== "GET") return errorResponse(405, "use GET");
    const params = new URL(req.url).searchParams;
    const machineParam = params.get("machine")?.trim() ?? "";
    const closedParam = params.get("closed")?.trim() || "all";
    const query = (params.get("q") ?? "").trim().toLowerCase();

    const limitRaw = params.get("limit");
    let limit = DEFAULT_RUNNERS_LIMIT;
    if (limitRaw !== null && limitRaw !== "") {
      if (!/^\d+$/.test(limitRaw)) {
        return errorResponse(400, "limit must be a positive integer");
      }
      const parsed = Number.parseInt(limitRaw, 10);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return errorResponse(400, "limit must be a positive integer");
      }
      limit = Math.min(MAX_RUNNERS_LIMIT, parsed);
    }

    const offsetRaw = params.get("offset");
    let offset = 0;
    if (offsetRaw !== null && offsetRaw !== "") {
      if (!/^\d+$/.test(offsetRaw)) {
        return errorResponse(400, "offset must be a non-negative integer");
      }
      const parsed = Number.parseInt(offsetRaw, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return errorResponse(400, "offset must be a non-negative integer");
      }
      offset = parsed;
    }

    if (!["all", "recent", "failed", "errored", "open"].includes(closedParam)) {
      return errorResponse(
        400,
        "closed must be one of all, recent, failed, errored, open",
      );
    }

    const now = this.now();
    const openRunners = this.buildOpenRunners();
    const openKeys = new Set(openRunners.map((r) => `${r.machine}\0${r.id}`));
    const closedEntriesByKey = new Map<string, ClosedEntry>();
    for (const entry of this.opts.closed.saved()) {
      closedEntriesByKey.set(`${entry.target}\0${entry.record.id}`, entry);
    }

    let pool: StatusRunnerInfo[];
    if (closedParam === "open") {
      pool = openRunners;
    } else {
      const closedRunners = this.buildClosedRunners(openKeys);
      if (closedParam === "recent") {
        pool = closedRunners.filter((r) => isRecentOrErrored(r, now));
      } else if (closedParam === "failed" || closedParam === "errored") {
        pool = closedRunners.filter(
          (r) =>
            r.unitErrors > 0 ||
            isAbnormalClose(
              closedEntriesByKey.get(`${r.machine}\0${r.id}`)?.record.runner
                .closed ?? null,
            ),
        );
      } else {
        pool = closedRunners;
      }
    }

    if (machineParam && machineParam !== "all") {
      const target = findMachine(this.opts.targets, machineParam);
      pool = pool.filter((r) =>
        target
          ? r.machine === target.id || r.machineLabel === target.label
          : r.machine === machineParam || r.machineLabel === machineParam,
      );
    }

    if (query) {
      pool = pool.filter((r) => {
        const entry = closedEntriesByKey.get(`${r.machine}\0${r.id}`);
        const hay = [
          r.id,
          r.name,
          r.workspace,
          r.harness,
          r.machine,
          r.machineLabel,
          r.status,
          r.closeReason,
          entry?.record.cwd,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(query);
      });
    }

    const total = pool.length;
    const runners = pool.slice(offset, offset + limit);
    const page: StatusRunnersPage = {
      runners,
      total,
      offset,
      limit,
      hasMore: offset + runners.length < total,
    };
    return Response.json(page);
  }

  /** `GET /api/status/events` — SSE stream pushing snapshots, OS metrics, and issues. */
  eventsRoute(
    req: Request,
    server: Pick<Server<undefined>, "timeout">,
  ): Response {
    if (req.method !== "GET") return errorResponse(405, "use GET");
    server.timeout(req, 0);
    const encoder = new TextEncoder();
    let closed = false;
    let ping: ReturnType<typeof setInterval> | null = null;
    let sub: StatusSubscriber | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (ping !== null) {
        clearInterval(ping);
        ping = null;
      }
      if (sub) {
        this.statusSubs.delete(sub);
        sub = null;
      }
      if (this.statusSubs.size === 0) this.stopPolling();
    };

    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const write = (text: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            cleanup();
          }
        };
        sub = {
          write,
          close: () => {
            cleanup();
            try {
              controller.close();
            } catch {
              // Already closed.
            }
          },
        };
        this.statusSubs.add(sub);
        const snap = this.snapshot();
        write("retry: 1000\n\n");
        write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
        write(
          `event: issues\ndata: ${JSON.stringify({ issues: snap.issues, ackedAt: snap.ackedAt })}\n\n`,
        );

        ping = setInterval(() => write(": ping\n\n"), SSE_PING_MS);
        ping.unref?.();

        if (this.statusSubs.size === 1) {
          this.startPolling();
        }
      },
      cancel: () => {
        cleanup();
      },
    });
    req.signal.addEventListener("abort", cleanup, { once: true });
    if (req.signal.aborted) cleanup();
    return new Response(body, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      },
    });
  }

  /** Current persisted acknowledgement and dismissal state for `status-issues.json`. */
  savedIssues(): SavedStatusIssues {
    const cutoff = this.now() - DISMISSED_TTL_MS;
    const dismissed: Record<string, DismissedIssue> = {};
    for (const [id, entry] of this.dismissed) {
      if (entry.dismissedAt >= cutoff) dismissed[id] = entry;
    }
    return { ackedAt: this.opts.logs.ackedAt, dismissed };
  }

  /**
   * `POST /api/status/issues/ack` — acknowledges transient errors up to optional
   * `{ at }`, dismisses specific issue(s) via `{ id }` / `{ ids }`, or clears
   * all active issues via `{ all: true }`.
   */
  async ackRoute(req: Request): Promise<Response> {
    const body = await req.json().catch(() => ({}));
    const payload =
      typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as {
            at?: unknown;
            id?: unknown;
            ids?: unknown;
            all?: unknown;
          })
        : {};
    const { at: rawAt, id: rawId, ids: rawIds, all: rawAll } = payload;
    if (
      rawAt !== undefined &&
      (typeof rawAt !== "number" || !Number.isFinite(rawAt))
    ) {
      return errorResponse(400, "at must be a finite epoch millisecond number");
    }
    if (rawId !== undefined && (typeof rawId !== "string" || !rawId.trim())) {
      return errorResponse(400, "id must be a non-empty string");
    }
    if (
      rawIds !== undefined &&
      (!Array.isArray(rawIds) ||
        rawIds.some((item) => typeof item !== "string" || !item.trim()))
    ) {
      return errorResponse(400, "ids must be an array of non-empty strings");
    }
    if (rawAll !== undefined && typeof rawAll !== "boolean") {
      return errorResponse(400, "all must be a boolean");
    }

    const now = this.now();
    const dismissIds = new Set<string>();
    if (typeof rawId === "string") dismissIds.add(rawId);
    if (Array.isArray(rawIds)) {
      for (const item of rawIds) dismissIds.add(item);
    }

    let ackedAt = this.opts.logs.ackedAt;
    if (rawAll === true) {
      const current = this.computeIssues();
      ackedAt =
        rawAt !== undefined
          ? this.opts.logs.ack(Math.floor(rawAt))
          : this.opts.logs.ack();
      for (const issue of current) {
        this.dismissed.set(issue.id, {
          at: issue.at,
          count: issue.count ?? 0,
          detail: issue.detail,
          dismissedAt: now,
        });
      }
    } else if (dismissIds.size > 0) {
      const current = this.computeIssues();
      for (const issue of current) {
        if (!dismissIds.has(issue.id)) continue;
        this.dismissed.set(issue.id, {
          at: issue.at,
          count: issue.count ?? 0,
          detail: issue.detail,
          dismissedAt: now,
        });
      }
      if (rawAt !== undefined) {
        ackedAt = this.opts.logs.ack(Math.floor(rawAt));
      }
    } else {
      ackedAt =
        rawAt !== undefined
          ? this.opts.logs.ack(Math.floor(rawAt))
          : this.opts.logs.ack();
    }

    const cutoff = now - DISMISSED_TTL_MS;
    for (const [id, entry] of this.dismissed) {
      if (entry.dismissedAt < cutoff) this.dismissed.delete(id);
    }
    this.opts.saveIssues?.();

    this.flushIssueCheck(true);
    this.pushSnapshotNow();
    return Response.json({ ok: true, ackedAt, issues: this.issues() });
  }

  /** `POST /api/pages/:id/logs` and `POST /api/app/:id/logs` */
  async ingestClientLogsRoute(
    req: Request,
    kind: "page" | "app",
    rawId: string,
  ): Promise<Response> {
    const id = decodeSegment(rawId);
    if (!id || !CLIENT_ID.test(id)) {
      return errorResponse(400, `invalid ${kind} id`);
    }
    const body = await req.json().catch(() => undefined);
    if (
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      !Array.isArray((body as { items?: unknown }).items)
    ) {
      return errorResponse(400, "body must be { items: [...] }");
    }
    const rawItems = (body as { items: unknown[] }).items;
    const capped = rawItems.slice(0, MAX_INGEST_BATCH);
    const receiveAt = this.now();
    const items: (PageLogBatchItem | AppLogBatchItem)[] = [];
    for (const item of capped) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        continue;
      }
      const obj = item as Record<string, unknown>;
      if (typeof obj.text !== "string") continue;
      const level: LogLevel =
        obj.level === "error" || obj.level === "warn" ? obj.level : "info";
      // Stamp with the server's receive clock so ack() compares a single clock
      // and is immune to browser/remote clock skew or client batching delays.
      items.push({
        level,
        text: obj.text,
        ts: receiveAt,
        ...(typeof obj.source === "string" && obj.source.length > 0
          ? { source: obj.source }
          : {}),
      });
    }

    const store = kind === "page" ? this.opts.logs.pages : this.opts.logs.apps;
    const rawPath = (body as { path?: unknown }).path;
    const meta =
      kind === "page" &&
      (rawPath === null ||
        (typeof rawPath === "string" && PAGE_PATH.test(rawPath)))
        ? { path: rawPath }
        : {};

    const pushed = store.ingest(id, meta, items);
    if (pushed.some((e) => e.level === "error")) {
      this.scheduleIssueCheck();
    }
    if (pushed.length > 0) {
      this.scheduleSnapshotPush();
    }
    return Response.json({ ok: true, accepted: pushed.length });
  }

  /** Handles `GET /api/status/logs/...`, `GET .../stream`, and `POST .../editor`. */
  async logsRoute(
    req: Request,
    server: Pick<Server<undefined>, "timeout">,
  ): Promise<Response> {
    const url = new URL(req.url);
    const parsed = parseLogPathname(url.pathname);
    if (parsed instanceof Response) return parsed;

    if (parsed.action === "editor") {
      const rejected = checkAction(req);
      if (rejected) return rejected;
      return this.openLogInEditor(req, parsed.target, url.searchParams);
    }

    if (req.method !== "GET") return errorResponse(405, "use GET");

    if (parsed.action === "stream") {
      return this.streamLog(req, server, parsed.target, url.searchParams);
    }

    return this.readLogChunk(parsed.target, url.searchParams);
  }

  /** `POST /api/status/runners/:machine/:id/reload` */
  async reloadRunnerRoute(
    req: Request,
    params: { machine: string; id: string },
  ): Promise<Response> {
    if (req.method !== "POST") return errorResponse(405, "use POST");
    const machineName = decodeSegment(params.machine);
    const id = decodeSegment(params.id);
    if (!machineName || !isSafeSegment(machineName)) {
      return errorResponse(400, "invalid machine");
    }
    if (!id || !isName(id)) {
      return errorResponse(400, "invalid runner id");
    }
    const target = findMachine(this.opts.targets, machineName);
    if (!target) return errorResponse(404, `no such machine ${machineName}`);
    const client = this.opts.machines.get(target.id);
    if (!client) return errorResponse(404, `no client for ${target.label}`);
    try {
      const answer = await client.call(id, { type: "reload" });
      if (!answer.ok) {
        const status = answer.error === "not_open" ? 404 : 409;
        return errorResponse(
          status,
          String(answer.message ?? answer.error ?? "runner refused reload"),
        );
      }
      this.scheduleSnapshotPush();
      return Response.json({ ok: true, machine: target.label, id });
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }

  /** `POST /api/status/machines/:machine/reconnect` */
  reconnectMachineRoute(rawMachine: string): Response {
    const machineName = decodeSegment(rawMachine);
    if (!machineName || !isSafeSegment(machineName)) {
      return errorResponse(400, "invalid machine");
    }
    const target = findMachine(this.opts.targets, machineName);
    if (!target) return errorResponse(404, `no such machine ${machineName}`);
    const client = this.opts.machines.get(target.id);
    if (!client) return errorResponse(404, `no client for ${target.label}`);
    const probeState = this.probes.get(target.id);
    if (probeState) probeState.backoffUntil = 0;
    client.reconnect?.();
    this.scheduleSnapshotPush();
    return Response.json({ ok: true, machine: target.label });
  }

  /** `POST /api/status/machines/:machine/sync` */
  async syncMachineRoute(
    req: Request,
    server: Pick<Server<undefined>, "timeout">,
    rawMachine: string,
  ): Promise<Response> {
    const machineName = decodeSegment(rawMachine);
    if (!machineName || !isSafeSegment(machineName)) {
      return errorResponse(400, "invalid machine");
    }
    const target = findMachine(this.opts.targets, machineName);
    if (!target) return errorResponse(404, `no such machine ${machineName}`);
    if (target.ssh === null) {
      return errorResponse(400, "local machine does not use live sync");
    }
    const client = this.opts.machines.get(target.id);
    if (!client) return errorResponse(404, `no client for ${target.label}`);
    server.timeout(req, 0);

    let result: { live: string | null; error: string | null };
    try {
      if (this.opts.syncMachine) {
        result = await this.opts.syncMachine(target, client);
      } else if (client.syncLive) {
        result = await client.syncLive();
      } else {
        const said = await syncLive(target, client, this.env);
        if (said !== null) this.opts.store.setLive(target.id, said);
        result = { live: said, error: null };
      }
    } catch (err) {
      const msg = `live sync: ${errorMessage(err)}`;
      this.opts.store.setLive(target.id, msg);
      result = { live: msg, error: msg };
    }
    this.notifyChange();
    if (result.error) {
      return Response.json({ ok: false, error: result.error }, { status: 502 });
    }
    return Response.json({
      ok: true,
      machine: target.label,
      detail: result.live ?? "up to date",
    });
  }

  /** `POST /api/status/servers/:machine/restart` */
  async restartServerRoute(rawMachine: string): Promise<Response> {
    if (!this.opts.restartDashboard) {
      return errorResponse(
        409,
        "dashboard restart is unavailable on this server",
      );
    }
    const machineName = decodeSegment(rawMachine);
    if (!machineName || !isSafeSegment(machineName)) {
      return errorResponse(400, "invalid machine");
    }
    const target = findMachine(this.opts.targets, machineName);
    if (!target) return errorResponse(404, `no such machine ${machineName}`);
    const unit = this.env.AMA_UNIT ?? DEFAULT_SERVICE_UNIT;
    const client = this.opts.machines.get(target.id);

    try {
      const err = await this.opts.restartDashboard(target, unit, client);
      if (err) {
        return Response.json({ ok: false, error: err }, { status: 502 });
      }
      return Response.json(
        { ok: true, machine: target.label },
        { status: 202 },
      );
    } catch (err) {
      return Response.json(
        { ok: false, error: errorMessage(err) },
        { status: 502 },
      );
    }
  }

  /** `POST /api/status/live/undo` */
  async liveUndoRoute(
    server: Pick<Server<undefined>, "port">,
  ): Promise<Response> {
    if (!this.opts.liveUndo) {
      return errorResponse(409, "live undo is unavailable on this server");
    }
    if (this.liveUndoPending) {
      return errorResponse(409, "a live undo is already running");
    }
    const metaRepo = this.opts.store.getConfig().metaRepo;
    const unit = this.env.AMA_UNIT ?? DEFAULT_SERVICE_UNIT;
    const url = `http://127.0.0.1:${server.port ?? 4781}`;
    this.liveUndoPending = true;
    try {
      const res = await this.opts.liveUndo({ metaRepo, unit, url });
      if (!res.ok) {
        return Response.json(
          { ok: false, error: res.error ?? res.detail },
          { status: res.status ?? 400 },
        );
      }
      this.liveLogCache = null;
      this.notifyChange();
      return Response.json({ ok: true, detail: res.detail }, { status: 202 });
    } catch (err) {
      return Response.json(
        { ok: false, error: errorMessage(err) },
        { status: 502 },
      );
    } finally {
      this.liveUndoPending = false;
    }
  }

  // -------------------------------------------------------------------------
  // Log Reading, Streaming, and $EDITOR
  // -------------------------------------------------------------------------

  private async readLogChunk(
    targetSpec: ParsedLogTarget,
    params: URLSearchParams,
  ): Promise<Response> {
    const linesRes = parseLinesParam(params.get("lines"));
    if (linesRes instanceof Response) return linesRes;
    const lines = linesRes;

    const beforeRaw = params.get("before");
    let before: string | null = null;
    if (beforeRaw !== null && beforeRaw !== "") {
      try {
        before = checkLogCursor(beforeRaw);
      } catch {
        return errorResponse(400, `invalid cursor: ${beforeRaw}`);
      }
    }

    const sourceParam = params.get("source");
    try {
      const chunk = await this.fetchLogChunk(targetSpec, {
        lines,
        before,
        sourceParam,
      });
      if (chunk instanceof Response) return chunk;
      return Response.json(chunk);
    } catch (err) {
      if (isCursorError(err)) return errorResponse(400, errorMessage(err));
      return errorResponse(502, errorMessage(err));
    }
  }

  private async fetchLogChunk(
    targetSpec: ParsedLogTarget,
    opts: {
      lines: number;
      before: string | null;
      sourceParam: string | null;
    },
  ): Promise<LogChunk | Response> {
    const { lines, before, sourceParam } = opts;

    switch (targetSpec.kind) {
      case "runner": {
        const source = parseRunnerSource(sourceParam);
        if (source instanceof Response) return source;
        const target = findMachine(this.opts.targets, targetSpec.machine);
        if (!target) {
          return errorResponse(404, `no such machine ${targetSpec.machine}`);
        }
        if (before !== null) {
          const cursorErr = validateRunnerCursor(source, before);
          if (cursorErr) return errorResponse(400, cursorErr);
        }
        if (target.ssh === null) {
          if (!target.session) {
            return errorResponse(400, `machine ${target.label} has no session`);
          }
          const file = join(
            agentFolder(target.session, targetSpec.id, this.env),
            LOG,
          );
          const chunk =
            source === "runner"
              ? await readRunnerLog(file, { lines, before, ansi: true })
              : source === "unit"
                ? await readUnitJournal(
                    target.session,
                    targetSpec.id,
                    this.env,
                    { lines, before, ansi: true },
                  )
                : await readMergedRunnerLog(
                    target.session,
                    targetSpec.id,
                    this.env,
                    { lines, before, ansi: true },
                  );
          if (before === null) {
            const cached = this.probes.get(target.id)?.probe
              ?.runnerUnitErrors?.[targetSpec.id];
            if (cached !== undefined) {
              chunk.unitErrors = cached;
            } else if (this.opts.countUnitErrors) {
              chunk.unitErrors = await this.opts.countUnitErrors(
                target.session,
                targetSpec.id,
                this.env,
              );
            } else if (!this.opts.probeLocal) {
              chunk.unitErrors = await countUnitErrors(
                target.session,
                targetSpec.id,
                this.env,
              );
            }
          }
          return chunk;
        }
        const offline = this.offlineResponse(target);
        if (offline) return offline;
        return this.readRemoteRunnerLog(target, targetSpec.id, {
          source,
          lines,
          before,
        });
      }

      case "server": {
        const target = findMachine(this.opts.targets, targetSpec.machine);
        if (!target) {
          return errorResponse(404, `no such machine ${targetSpec.machine}`);
        }
        const defaultSource: ServerLogSource =
          target.ssh === null ? "ring" : "journal";
        const source = parseServerSource(sourceParam, defaultSource);
        if (source instanceof Response) return source;
        if (before !== null) {
          const cursorErr = validateServerCursor(
            source,
            target.ssh !== null,
            before,
          );
          if (cursorErr) return errorResponse(400, cursorErr);
        }
        if (target.ssh === null) {
          if (source === "ring") {
            return this.opts.logs.server.slice({ lines, before });
          }
          const unit = this.env.AMA_UNIT ?? DEFAULT_SERVICE_UNIT;
          return readServiceLog(unit, this.env, { lines, before, ansi: true });
        }
        if (source === "ring") {
          return {
            entries: [],
            hasMore: false,
            nextBefore: null,
            tailCursor: null,
            note: "In-memory server ring is only available on the local dashboard; use source=journal for remote servers",
          };
        }
        const offline = this.offlineResponse(target);
        if (offline) return offline;
        return this.readRemoteServiceLog(target, { lines, before });
      }

      case "routines": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "routines");
        if (sourceErr) return sourceErr;
        const target = findMachine(this.opts.targets, targetSpec.machine);
        if (!target) {
          return errorResponse(404, `no such machine ${targetSpec.machine}`);
        }
        if (before !== null) {
          const cursorErr = validateServerCursor(
            "journal",
            target.ssh !== null,
            before,
          );
          if (cursorErr) return errorResponse(400, cursorErr);
        }
        const offline = this.offlineResponse(target);
        if (offline) return offline;
        const routines = await this.routinesProbe(target);
        if (!routines) return noteChunk(routinesNote(target, routines));
        if (target.ssh === null) {
          return readServiceLog(routines.unit, this.env, {
            lines,
            before,
            ansi: true,
          });
        }
        return this.readRemoteServiceLog(target, {
          lines,
          before,
          unit: routines.unit,
        });
      }

      case "watch": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "watch");
        if (sourceErr) return sourceErr;
        if (before !== null && !NUMERIC_CURSOR.test(before)) {
          return errorResponse(400, `invalid cursor: ${before}`);
        }
        const target = findMachine(this.opts.targets, targetSpec.machine);
        if (!target) {
          return errorResponse(404, `no such machine ${targetSpec.machine}`);
        }
        return this.opts.logs.watch(target.id).slice({ lines, before });
      }

      case "live": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "live");
        if (sourceErr) return sourceErr;
        if (before !== null && !NUMERIC_CURSOR.test(before)) {
          return errorResponse(400, `invalid cursor: ${before}`);
        }
        const target = findMachine(this.opts.targets, targetSpec.machine);
        if (!target) {
          return errorResponse(404, `no such machine ${targetSpec.machine}`);
        }
        if (target.ssh === null) {
          const entries = this.readLocalLiveLog(false).map(formatLiveEntry);
          return sliceIndexedEntries(entries, lines, before);
        }
        const offline = this.offlineResponse(target);
        if (offline) return offline;
        return this.readRemoteLiveLog(target, { lines, before });
      }

      case "app": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "app");
        if (sourceErr) return sourceErr;
        if (before !== null && !NUMERIC_CURSOR.test(before)) {
          return errorResponse(400, `invalid cursor: ${before}`);
        }
        return this.opts.logs.apps.read(targetSpec.id, { lines, before });
      }

      case "page": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "page");
        if (sourceErr) return sourceErr;
        if (before !== null && !NUMERIC_CURSOR.test(before)) {
          return errorResponse(400, `invalid cursor: ${before}`);
        }
        return this.opts.logs.pages.read(targetSpec.id, { lines, before });
      }

      case "subsystem": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "subsystem");
        if (sourceErr) return sourceErr;
        if (before !== null && !NUMERIC_CURSOR.test(before)) {
          return errorResponse(400, `invalid cursor: ${before}`);
        }
        return this.opts.logs.subsystems[targetSpec.name].slice({
          lines,
          before,
        });
      }
    }
  }

  /**
   * Returns a 503 error response immediately when a remote machine is already
   * known offline, so log requests do not stall waiting on an SSH timeout.
   */
  private offlineResponse(target: Target): Response | null {
    if (target.ssh === null) return null;
    const info = this.opts.store
      .state()
      .targets.find((t) => t.id === target.id);
    if (info?.status !== "offline") return null;
    const detail = info.error ? `: ${info.error}` : "";
    return errorResponse(503, `machine ${target.label} is offline${detail}`);
  }

  private async readRemoteRunnerLog(
    target: Target,
    id: string,
    opts: { source: RunnerLogSource; lines: number; before: string | null },
  ): Promise<LogChunk> {
    const client = this.opts.machines.get(target.id);
    if (!client) throw new Error(`no client for ${target.label}`);
    const args = [
      "agent",
      "log",
      id,
      "--json",
      "--ansi",
      "--lines",
      String(opts.lines),
      "--source",
      opts.source,
      ...(opts.before ? ["--before", opts.before] : []),
    ];
    try {
      const stdout = await client.run(args, "", REMOTE_LOG_TIMEOUT_MS);
      return parseRemoteChunk(stdout);
    } catch (err) {
      if (isOlderAmaError(err)) {
        if (opts.source === "unit") {
          return {
            entries: [],
            hasMore: false,
            nextBefore: null,
            tailCursor: null,
            note: `Remote machine ${target.label} runs older ama; ${OLD_REMOTE_NOTE}`,
          };
        }
        const plain = await client.run(
          ["agent", "log", id],
          "",
          REMOTE_LOG_TIMEOUT_MS,
        );
        const rawLines = plain
          ? (plain.endsWith("\n") ? plain.slice(0, -1) : plain).split("\n")
          : [];
        const entries = rawLines
          .slice(-opts.lines)
          .map((line) => parseLogLine(line, "runner", true));
        return {
          entries,
          hasMore: false,
          nextBefore: null,
          tailCursor: null,
          note: `Remote machine ${target.label} runs older ama; pagination and unit journal require an update`,
        };
      }
      throw err;
    }
  }

  private async readRemoteServiceLog(
    target: Target,
    opts: { lines: number; before: string | null; unit?: string },
  ): Promise<LogChunk> {
    const client = this.opts.machines.get(target.id);
    if (!client) throw new Error(`no client for ${target.label}`);
    const args = [
      "agent",
      "service-log",
      ...(opts.unit ? ["--unit", opts.unit] : []),
      "--json",
      "--ansi",
      "--lines",
      String(opts.lines),
      ...(opts.before ? ["--before", opts.before] : []),
    ];
    try {
      const stdout = await client.run(args, "", REMOTE_LOG_TIMEOUT_MS);
      return parseRemoteChunk(stdout);
    } catch (err) {
      if (isOlderAmaError(err)) {
        return {
          entries: [],
          hasMore: false,
          nextBefore: null,
          tailCursor: null,
          note: `Remote machine ${target.label} runs older ama or has no dashboard service; ${OLD_REMOTE_NOTE}`,
        };
      }
      throw err;
    }
  }

  private async readRemoteLiveLog(
    target: Target,
    opts: { lines: number; before: string | null },
  ): Promise<LogChunk> {
    const client = this.opts.machines.get(target.id);
    if (!client) throw new Error(`no client for ${target.label}`);
    try {
      const stdout = await client.run(
        ["live", "log", "--json"],
        "",
        REMOTE_LOG_TIMEOUT_MS,
      );
      const raw = JSON.parse(stdout) as unknown;
      if (!Array.isArray(raw)) {
        throw new Error(
          `ama live log --json on ${target.label} returned no list`,
        );
      }
      const entries = (raw as LiveLogEntry[]).map(formatLiveEntry);
      return sliceIndexedEntries(entries, opts.lines, opts.before);
    } catch (err) {
      if (isOlderAmaError(err)) {
        try {
          const plain = await client.run(
            ["live", "log"],
            "",
            REMOTE_LOG_TIMEOUT_MS,
          );
          const rawLines = plain
            .split("\n")
            .filter((line) => line.trim().length > 0);
          const entries = rawLines.map((line, i) => ({
            ...parseLogLine(line, "live", false),
            seq: i + 1,
          }));
          return {
            ...sliceIndexedEntries(entries, opts.lines, opts.before),
            note: `Remote machine ${target.label} runs older ama; using plain live log`,
          };
        } catch (fallbackErr) {
          if (isOlderAmaError(fallbackErr)) {
            return {
              entries: [],
              hasMore: false,
              nextBefore: null,
              tailCursor: null,
              note: `Remote machine ${target.label} runs older ama; ${OLD_REMOTE_NOTE}`,
            };
          }
          throw fallbackErr;
        }
      }
      throw err;
    }
  }

  private async streamLog(
    req: Request,
    server: Pick<Server<undefined>, "timeout">,
    targetSpec: ParsedLogTarget,
    params: URLSearchParams,
  ): Promise<Response> {
    // Prefer Last-Event-ID over ?after= so browser EventSource auto-reconnects
    // (which reuse the original ?after= URL) advance from the last delivered id.
    const lastEventId = req.headers.get("last-event-id");
    const afterParam = params.get("after");
    const afterRaw =
      lastEventId !== null && lastEventId.trim() !== ""
        ? lastEventId.trim()
        : afterParam !== null && afterParam !== ""
          ? afterParam
          : null;
    let after: string | null = null;
    if (afterRaw !== null) {
      try {
        after = checkLogCursor(afterRaw);
      } catch {
        return errorResponse(400, `invalid cursor: ${afterRaw}`);
      }
    }
    const sourceParam = params.get("source");

    // Pre-validate target, source, and cursor before opening SSE 200 response.
    let setup:
      | {
          kind: "ring";
          backlog: () => LogEntry[];
          subscribe: (fn: (entry: LogEntry) => void) => () => void;
        }
      | {
          kind: "local-follow";
          run: (
            onEntry: (entry: LogEntry) => void,
            signal: AbortSignal,
          ) => Promise<void>;
        }
      | {
          kind: "local-live";
          afterSeq: number;
        }
      | {
          kind: "remote-follow";
          target: Target;
          client: MachineClient;
          args: string[];
        }
      | {
          kind: "note-only";
          note: string;
        };

    switch (targetSpec.kind) {
      case "runner": {
        const source = parseRunnerSource(sourceParam);
        if (source instanceof Response) return source;
        const target = findMachine(this.opts.targets, targetSpec.machine);
        if (!target) {
          return errorResponse(404, `no such machine ${targetSpec.machine}`);
        }
        if (after !== null) {
          const err = validateRunnerCursor(source, after);
          if (err) return errorResponse(400, err);
        }
        if (target.ssh === null) {
          if (!target.session) {
            return errorResponse(400, `machine ${target.label} has no session`);
          }
          const session = target.session;
          const file = join(agentFolder(session, targetSpec.id, this.env), LOG);
          setup = {
            kind: "local-follow",
            run: (onEntry, signal) =>
              source === "runner"
                ? followRunnerLog(file, { after, ansi: true }, onEntry, signal)
                : source === "unit"
                  ? followUnitJournal(
                      session,
                      targetSpec.id,
                      this.env,
                      { after, ansi: true },
                      onEntry,
                      signal,
                    )
                  : followMergedRunnerLog(
                      session,
                      targetSpec.id,
                      this.env,
                      { after, ansi: true },
                      onEntry,
                      signal,
                    ),
          };
        } else {
          const offline = this.offlineResponse(target);
          if (offline) return offline;
          const client = this.opts.machines.get(target.id);
          if (!client) {
            return errorResponse(404, `no client for ${target.label}`);
          }
          setup = {
            kind: "remote-follow",
            target,
            client,
            args: [
              "agent",
              "log",
              targetSpec.id,
              "--follow",
              "--json",
              "--ansi",
              "--source",
              source,
              ...(after ? ["--after", after] : []),
            ],
          };
        }
        break;
      }

      case "server": {
        const target = findMachine(this.opts.targets, targetSpec.machine);
        if (!target) {
          return errorResponse(404, `no such machine ${targetSpec.machine}`);
        }
        const defaultSource: ServerLogSource =
          target.ssh === null ? "ring" : "journal";
        const source = parseServerSource(sourceParam, defaultSource);
        if (source instanceof Response) return source;
        if (after !== null) {
          const err = validateServerCursor(source, target.ssh !== null, after);
          if (err) return errorResponse(400, err);
        }
        if (target.ssh === null) {
          if (source === "ring") {
            const buf = this.opts.logs.server;
            setup = {
              kind: "ring",
              backlog: () => buf.after(after),
              subscribe: (fn) => buf.subscribe(fn),
            };
          } else {
            const unit = this.env.AMA_UNIT ?? DEFAULT_SERVICE_UNIT;
            setup = {
              kind: "local-follow",
              run: (onEntry, signal) =>
                followServiceLog(
                  unit,
                  this.env,
                  { after, ansi: true },
                  onEntry,
                  signal,
                ),
            };
          }
        } else if (source === "ring") {
          setup = {
            kind: "note-only",
            note: "In-memory server ring is only available on the local dashboard; use source=journal for remote servers",
          };
        } else {
          const offline = this.offlineResponse(target);
          if (offline) return offline;
          const client = this.opts.machines.get(target.id);
          if (!client) {
            return errorResponse(404, `no client for ${target.label}`);
          }
          setup = {
            kind: "remote-follow",
            target,
            client,
            args: [
              "agent",
              "service-log",
              "--follow",
              "--json",
              "--ansi",
              ...(after ? ["--after", after] : []),
            ],
          };
        }
        break;
      }

      case "routines": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "routines");
        if (sourceErr) return sourceErr;
        const target = findMachine(this.opts.targets, targetSpec.machine);
        if (!target) {
          return errorResponse(404, `no such machine ${targetSpec.machine}`);
        }
        if (after !== null) {
          const err = validateServerCursor(
            "journal",
            target.ssh !== null,
            after,
          );
          if (err) return errorResponse(400, err);
        }
        const offline = this.offlineResponse(target);
        if (offline) return offline;
        const routines = await this.routinesProbe(target);
        if (!routines) {
          setup = { kind: "note-only", note: routinesNote(target, routines) };
        } else if (target.ssh === null) {
          setup = {
            kind: "local-follow",
            run: (onEntry, signal) =>
              followServiceLog(
                routines.unit,
                this.env,
                { after, ansi: true },
                onEntry,
                signal,
              ),
          };
        } else {
          const client = this.opts.machines.get(target.id);
          if (!client) {
            return errorResponse(404, `no client for ${target.label}`);
          }
          setup = {
            kind: "remote-follow",
            target,
            client,
            args: [
              "agent",
              "service-log",
              "--unit",
              routines.unit,
              "--follow",
              "--json",
              "--ansi",
              ...(after ? ["--after", after] : []),
            ],
          };
        }
        break;
      }

      case "watch": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "watch");
        if (sourceErr) return sourceErr;
        if (after !== null && !NUMERIC_CURSOR.test(after)) {
          return errorResponse(400, `invalid cursor: ${after}`);
        }
        const target = findMachine(this.opts.targets, targetSpec.machine);
        if (!target) {
          return errorResponse(404, `no such machine ${targetSpec.machine}`);
        }
        const buf = this.opts.logs.watch(target.id);
        setup = {
          kind: "ring",
          backlog: () => buf.after(after),
          subscribe: (fn) => buf.subscribe(fn),
        };
        break;
      }

      case "live": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "live");
        if (sourceErr) return sourceErr;
        if (after !== null && !NUMERIC_CURSOR.test(after)) {
          return errorResponse(400, `invalid cursor: ${after}`);
        }
        const target = findMachine(this.opts.targets, targetSpec.machine);
        if (!target) {
          return errorResponse(404, `no such machine ${targetSpec.machine}`);
        }
        if (target.ssh === null) {
          const initialCount = this.readLocalLiveLog(false).length;
          setup = {
            kind: "local-live",
            afterSeq:
              after !== null ? Number.parseInt(after, 10) : initialCount,
          };
        } else {
          setup = {
            kind: "note-only",
            note: "Remote live-change log refreshes on demand",
          };
        }
        break;
      }

      case "app": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "app");
        if (sourceErr) return sourceErr;
        if (after !== null && !NUMERIC_CURSOR.test(after)) {
          return errorResponse(400, `invalid cursor: ${after}`);
        }
        setup = {
          kind: "ring",
          backlog: () => this.opts.logs.apps.after(targetSpec.id, after),
          subscribe: (fn) => this.opts.logs.apps.subscribe(targetSpec.id, fn),
        };
        break;
      }

      case "page": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "page");
        if (sourceErr) return sourceErr;
        if (after !== null && !NUMERIC_CURSOR.test(after)) {
          return errorResponse(400, `invalid cursor: ${after}`);
        }
        setup = {
          kind: "ring",
          backlog: () => this.opts.logs.pages.after(targetSpec.id, after),
          subscribe: (fn) => this.opts.logs.pages.subscribe(targetSpec.id, fn),
        };
        break;
      }

      case "subsystem": {
        const sourceErr = rejectUnexpectedSource(sourceParam, "subsystem");
        if (sourceErr) return sourceErr;
        if (after !== null && !NUMERIC_CURSOR.test(after)) {
          return errorResponse(400, `invalid cursor: ${after}`);
        }
        const buf = this.opts.logs.subsystems[targetSpec.name];
        setup = {
          kind: "ring",
          backlog: () => buf.after(after),
          subscribe: (fn) => buf.subscribe(fn),
        };
        break;
      }
    }

    server.timeout(req, 0);
    const encoder = new TextEncoder();
    const ac = new AbortController();
    let closed = false;
    let ping: ReturnType<typeof setInterval> | null = null;
    let livePoll: ReturnType<typeof setInterval> | null = null;
    let unsub: (() => void) | null = null;
    let closeController = () => {};

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (ping !== null) {
        clearInterval(ping);
        ping = null;
      }
      if (livePoll !== null) {
        clearInterval(livePoll);
        livePoll = null;
      }
      if (unsub) {
        unsub();
        unsub = null;
      }
      ac.abort();
      this.activeStreamClosers.delete(forceClose);
    };

    const forceClose = () => {
      cleanup();
      closeController();
    };
    this.activeStreamClosers.add(forceClose);

    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        closeController = () => {
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        };
        const write = (text: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            cleanup();
          }
        };
        const emitEntry = (entry: LogEntry) => {
          const id =
            entry.seq != null && Number.isSafeInteger(entry.seq)
              ? `id: ${entry.seq}\n`
              : "";
          write(`${id}event: entry\ndata: ${JSON.stringify(entry)}\n\n`);
        };
        const emitNote = (note: string) =>
          write(`event: note\ndata: ${JSON.stringify({ note })}\n\n`);

        write("retry: 1000\n\n");
        ping = setInterval(() => write(": ping\n\n"), SSE_PING_MS);
        ping.unref?.();

        if (setup.kind === "ring") {
          // Both backlog() and subscribe() are synchronous, so no entry can
          // arrive between emitting the backlog and attaching the subscriber.
          for (const entry of setup.backlog()) emitEntry(entry);
          unsub = setup.subscribe(emitEntry);
          return;
        }

        if (setup.kind === "local-live") {
          let lastSeq = setup.afterSeq;
          const drain = () => {
            if (closed) return;
            const entries = this.readLocalLiveLog(false).map(formatLiveEntry);
            for (const entry of entries) {
              if ((entry.seq ?? 0) > lastSeq) {
                lastSeq = entry.seq ?? lastSeq;
                emitEntry(entry);
              }
            }
          };
          drain();
          livePoll = setInterval(drain, LIVE_LOG_POLL_MS);
          livePoll.unref?.();
          return;
        }

        if (setup.kind === "note-only") {
          emitNote(setup.note);
          return;
        }

        if (setup.kind === "local-follow") {
          void setup.run(emitEntry, ac.signal).catch((err) => {
            if (!ac.signal.aborted && !closed) {
              emitNote(errorMessage(err));
            }
          });
          return;
        }

        if (setup.kind === "remote-follow") {
          const { client, args, target } = setup;
          if (!client.runStream) {
            emitNote(`Live streaming is unavailable for ${target.label}`);
            return;
          }
          void client
            .runStream(
              args,
              (line) => {
                if (closed || !line.trim()) return;
                const entry = parseStreamEntry(line);
                if (entry) emitEntry(entry);
              },
              ac.signal,
            )
            .then(({ code, stderr }) => {
              if (ac.signal.aborted || closed) return;
              if (code !== 0) {
                const msg = /\b(?:Unknown option|no command)\b/i.test(stderr)
                  ? `Remote machine ${target.label} runs older ama; live streaming requires an update`
                  : stderr || `remote log stream exited with code ${code}`;
                emitNote(msg);
              }
            })
            .catch((err) => {
              if (!ac.signal.aborted && !closed) {
                emitNote(errorMessage(err));
              }
            });
        }
      },
      cancel: () => {
        cleanup();
      },
    });
    req.signal.addEventListener("abort", cleanup, { once: true });
    if (req.signal.aborted || this.stopped) forceClose();
    return new Response(body, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      },
    });
  }

  private async openLogInEditor(
    req: Request,
    targetSpec: ParsedLogTarget,
    queryParams: URLSearchParams,
  ): Promise<Response> {
    if (!this.opts.editor) {
      return errorResponse(409, "the server has no $EDITOR");
    }
    const body = await req.json().catch(() => ({}));
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return errorResponse(400, "body must be a JSON object");
    }
    const bodySource = (body as { source?: unknown }).source;
    if (bodySource !== undefined && typeof bodySource !== "string") {
      return errorResponse(400, "source must be a string");
    }
    const sourceParam =
      bodySource !== undefined ? bodySource : queryParams.get("source");

    // Local runner.log: open the file directly on disk if it exists.
    if (targetSpec.kind === "runner") {
      const source = parseRunnerSource(sourceParam);
      if (source instanceof Response) return source;
      const target = findMachine(this.opts.targets, targetSpec.machine);
      if (!target) {
        return errorResponse(404, `no such machine ${targetSpec.machine}`);
      }
      if (target.ssh === null && source === "runner" && target.session) {
        const directFile = join(
          agentFolder(target.session, targetSpec.id, this.env),
          LOG,
        );
        const exists = await stat(directFile)
          .then((s) => s.isFile())
          .catch(() => false);
        if (exists) {
          const failed = await openInEditor(this.opts.editor, [directFile]);
          if (failed) return errorResponse(502, failed);
          return Response.json({ ok: true, file: directFile });
        }
      }
    }

    let chunk: LogChunk | Response;
    try {
      chunk = await this.fetchLogChunk(targetSpec, {
        lines: MAX_LOG_LINES,
        before: null,
        sourceParam,
      });
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
    if (chunk instanceof Response) return chunk;

    const includeSource =
      targetSpec.kind === "runner" && sourceParam === "merged";
    const text = chunk.entries
      .map((entry) =>
        formatLogEntry(
          { ...entry, text: stripVTControlCharacters(entry.text) },
          { includeSource },
        ),
      )
      .join("\n");
    const content = text ? `${text}\n` : "";

    const folder = await ensurePrivateTempLogDir(this.env, this.now());
    const slug = logFileSlug(targetSpec, sourceParam);
    const file = join(folder, `${slug}-${crypto.randomUUID().slice(0, 8)}.log`);
    await writeFile(file, content, { mode: 0o600 });
    const failed = await openInEditor(this.opts.editor, [file]);
    if (failed) return errorResponse(502, failed);
    return Response.json({ ok: true, file });
  }

  // -------------------------------------------------------------------------
  // OS Metrics Polling
  // -------------------------------------------------------------------------

  private startPolling(): void {
    if (this.stopped || this.pollTimer !== null) return;
    const tick = () => {
      if (this.stopped || this.statusSubs.size === 0) return;
      void this.probeAll(true).then(() => {
        if (!this.stopped && this.statusSubs.size > 0) {
          this.flushIssueCheck(false);
          this.pushSnapshotNow();
        }
      });
    };
    // Trigger an immediate probe on first subscribe, then every ~3 s.
    tick();
    this.pollTimer = setInterval(tick, this.probeIntervalMs);
    this.pollTimer.unref?.();
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Probes local machine + online remote machines (respecting cache & backoff). */
  async probeAll(force = false): Promise<void> {
    if (this.stopped) return;
    if (this.probeInFlight) {
      await this.probeInFlight;
      return;
    }
    const run = this.runProbeAll(force).finally(() => {
      if (this.probeInFlight === run) this.probeInFlight = null;
    });
    this.probeInFlight = run;
    await run;
  }

  private async runProbeAll(force: boolean): Promise<void> {
    const now = this.now();
    const stateById = new Map(
      this.opts.store.state().targets.map((t) => [t.id, t]),
    );
    await Promise.all(
      this.opts.targets.map(async (target) => {
        const prev = this.probes.get(target.id);
        if (target.ssh === null) {
          if (!force && prev && now - prev.at < PROBE_CACHE_MS) return;
          await this.probeLocalTarget(target);
          return;
        }
        const info = stateById.get(target.id);
        if (info?.status !== "online") return;
        // Always respect error/older-ama backoff, even on forced poll ticks.
        if (prev && now < prev.backoffUntil) return;
        const minInterval = force
          ? this.remoteProbeIntervalMs
          : Math.max(PROBE_CACHE_MS, this.remoteProbeIntervalMs);
        if (prev && now - prev.at < minInterval) return;
        await this.probeRemoteTarget(target);
      }),
    );
  }

  private async probeLocalTarget(target: Target): Promise<void> {
    const session = target.session;
    if (!session) return;
    const now = this.now();
    const prev = this.probes.get(target.id);
    try {
      let probe: MachineProbe;
      let unitErrorsAt = prev?.unitErrorsAt ?? 0;
      if (this.opts.probeLocal) {
        probe = await this.opts.probeLocal(session, this.env);
        unitErrorsAt = now;
      } else {
        // Recount OS unit journal errors at most every 30 s, and only for the
        // in-memory known open + recent closed runner IDs (never scanning all
        // ~1,860 folders on disk every 3 s).
        const refreshUnitErrors =
          !prev || now - prev.unitErrorsAt >= UNIT_ERROR_POLL_MS;
        const runnerIds = refreshUnitErrors
          ? this.localRunnerIdsForErrorCheck(target.id, now)
          : [];
        probe = await probeMachineStatus(session, this.env, {
          runnerIds,
          skipServiceErrors: true,
        });
        if (refreshUnitErrors) {
          unitErrorsAt = now;
        } else if (prev?.probe) {
          const prunedErrors = this.pruneUnitErrors(
            target.id,
            prev.probe.runnerUnitErrors,
          );
          const prunedAt = prev.probe.runnerUnitErrorAt
            ? this.pruneUnitErrors(target.id, prev.probe.runnerUnitErrorAt)
            : undefined;
          probe = {
            ...probe,
            runnerUnitErrors: prunedErrors,
            ...(prunedAt && Object.keys(prunedAt).length > 0
              ? { runnerUnitErrorAt: prunedAt }
              : {}),
          };
        }

        const extraPids = new Set<number>();
        if (probe.processes[process.pid] === undefined) {
          extraPids.add(process.pid);
        }
        const copilotPid = copilotStatus().pid;
        if (copilotPid !== null && probe.processes[copilotPid] === undefined) {
          extraPids.add(copilotPid);
        }
        for (const rec of this.opts.store.openRecords(target.id)) {
          const logicPid = rec.runner.run?.pid;
          const holderPid = rec.runner.run?.holder?.pid;
          if (logicPid && probe.processes[logicPid] === undefined) {
            extraPids.add(logicPid);
          }
          if (holderPid && probe.processes[holderPid] === undefined) {
            extraPids.add(holderPid);
          }
        }
        if (extraPids.size > 0) {
          const extra = await probeProcessMetrics([...extraPids], this.env);
          probe = {
            ...probe,
            processes: { ...probe.processes, ...extra },
          };
        }
      }
      this.probes.set(target.id, {
        probe,
        note: null,
        at: this.now(),
        backoffUntil: 0,
        unitErrorsAt,
      });
      this.recordProbeMetrics(target.id, probe);
    } catch {
      // Keep any previous probe on transient failure.
    }
  }

  private localRunnerIdsForErrorCheck(targetId: string, now: number): string[] {
    const ids = new Set<string>();
    for (const rec of this.opts.store.openRecords(targetId)) {
      ids.add(rec.id);
    }
    const cutoff = now - RECENT_RUNNER_MS;
    for (const entry of this.opts.closed.saved()) {
      if (entry.target === targetId && entry.closedAt >= cutoff) {
        ids.add(entry.record.id);
      }
    }
    return [...ids];
  }

  private pruneUnitErrors(
    targetId: string,
    errors: Record<string, number>,
  ): Record<string, number> {
    if (Object.keys(errors).length === 0) return {};
    const valid = new Set<string>();
    for (const rec of this.opts.store.openRecords(targetId)) valid.add(rec.id);
    for (const entry of this.opts.closed.saved()) {
      if (entry.target === targetId) valid.add(entry.record.id);
    }
    const kept: Record<string, number> = {};
    for (const [id, count] of Object.entries(errors)) {
      if (valid.has(id) && count > 0) kept[id] = count;
    }
    return kept;
  }

  private async probeRemoteTarget(target: Target): Promise<void> {
    const client = this.opts.machines.get(target.id);
    if (!client) return;
    const prev = this.probes.get(target.id);
    const gen = this.probeGen.get(target.id) ?? 0;
    const stillCurrent = (): boolean => {
      if (this.stopped) return false;
      if ((this.probeGen.get(target.id) ?? 0) !== gen) return false;
      const info = this.opts.store
        .state()
        .targets.find((t) => t.id === target.id);
      return info?.status === "online";
    };
    try {
      const stdout = await client.run(
        ["agent", "machine-status"],
        "",
        REMOTE_PROBE_TIMEOUT_MS,
      );
      if (!stillCurrent()) return;
      const parsed = parseMachineProbe(stdout);
      const now = this.now();
      if (!parsed) {
        this.probes.set(target.id, {
          probe: prev?.probe ?? null,
          note: OLD_REMOTE_NOTE,
          at: now,
          backoffUntil: now + OLD_AMA_BACKOFF_MS,
          unitErrorsAt: prev?.unitErrorsAt ?? 0,
        });
        return;
      }
      this.probes.set(target.id, {
        probe: parsed,
        note: null,
        at: now,
        backoffUntil: 0,
        unitErrorsAt: now,
      });
      this.recordProbeMetrics(target.id, parsed);
    } catch (err) {
      if (!stillCurrent()) return;
      const now = this.now();
      if (isOlderAmaError(err)) {
        this.probes.set(target.id, {
          probe: prev?.probe ?? null,
          note: OLD_REMOTE_NOTE,
          at: now,
          backoffUntil: now + OLD_AMA_BACKOFF_MS,
          unitErrorsAt: prev?.unitErrorsAt ?? 0,
        });
      } else {
        this.probes.set(target.id, {
          probe: prev?.probe ?? null,
          note: prev?.note ?? null,
          at: now,
          backoffUntil: now + PROBE_ERROR_BACKOFF_MS,
          unitErrorsAt: prev?.unitErrorsAt ?? 0,
        });
      }
    }
  }

  private recordProbeMetrics(machineId: string, probe: MachineProbe): void {
    const sample: MachineMetricSample = probe.system ?? {
      at: this.now(),
      cpuPct: null,
      cpus: null,
      load1: probe.load?.[0] ?? null,
      memUsedBytes: null,
      memTotalBytes: null,
      swapUsedBytes: null,
      swapTotalBytes: null,
      netRxBytesPerSec: null,
      netTxBytesPerSec: null,
      diskReadBytesPerSec: null,
      diskWriteBytesPerSec: null,
      diskFreeBytes: probe.diskFreeBytes,
      diskTotalBytes: probe.diskTotalBytes,
    };
    this.recordMetric(machineId, sample, "probe");
  }

  // -------------------------------------------------------------------------
  // Snapshot & Health Issue Builders
  // -------------------------------------------------------------------------

  private localTarget(): Target | undefined {
    return (
      this.opts.targets.find((t) => t.ssh === null) ?? this.opts.targets[0]
    );
  }

  private buildMachines(
    localLiveCurrent: string | null,
    localLiveLastGood: string | null,
  ): StatusMachineInfo[] {
    const stateTargets = new Map(
      this.opts.store.state().targets.map((t) => [t.id, t]),
    );
    const now = this.now();

    return this.opts.targets.map((target) => {
      const local = target.ssh === null;
      const info = stateTargets.get(target.id);
      const online = info?.status === "online";
      const probeState = this.probes.get(target.id);
      const probe = probeState?.probe ?? null;
      const liveSyncError =
        !local && info?.live?.startsWith("live sync:") ? info.live : null;
      const liveDiverged = Boolean(
        !local &&
          online &&
          liveSyncError &&
          !liveSyncError.includes("has no live sync yet"),
      );

      if (liveDiverged && liveSyncError) {
        const tracked = this.liveSyncErrorSince.get(target.id);
        if (!tracked || tracked.text !== liveSyncError) {
          this.liveSyncErrorSince.set(target.id, {
            text: liveSyncError,
            at: now,
          });
        }
      } else {
        this.liveSyncErrorSince.delete(target.id);
      }

      const latest =
        this.metricsHistory.latest(target.id) ?? probe?.system ?? null;
      const diskFreeBytes =
        probe?.diskFreeBytes ?? latest?.diskFreeBytes ?? null;
      const diskTotalBytes =
        probe?.diskTotalBytes ?? latest?.diskTotalBytes ?? null;

      return {
        id: target.id,
        label: target.label,
        local,
        online,
        reason: online ? null : (info?.error ?? null),
        retryAt: online ? null : (info?.retryAt ?? null),
        problem: online ? (info?.error ?? null) : null,
        ssh: sshTarget(target),
        session: target.session ?? null,
        platform: probe?.platform ?? (local ? process.platform : null),
        cpus: latest?.cpus ?? null,
        cpuPct: latest?.cpuPct ?? null,
        load:
          probe?.load ??
          (latest?.load1 !== null && latest?.load1 !== undefined
            ? [latest.load1, latest.load1, latest.load1]
            : null),
        memUsedBytes: latest?.memUsedBytes ?? null,
        memTotalBytes: latest?.memTotalBytes ?? null,
        swapUsedBytes: latest?.swapUsedBytes ?? null,
        swapTotalBytes: latest?.swapTotalBytes ?? null,
        netRxBytesPerSec: latest?.netRxBytesPerSec ?? null,
        netTxBytesPerSec: latest?.netTxBytesPerSec ?? null,
        diskReadBytesPerSec: latest?.diskReadBytesPerSec ?? null,
        diskWriteBytesPerSec: latest?.diskWriteBytesPerSec ?? null,
        diskFreeBytes,
        diskTotalBytes,
        liveEnabled: local ? true : Boolean(target.live),
        liveCurrent: probe?.liveCurrent ?? (local ? localLiveCurrent : null),
        liveLastGood: probe?.liveLastGood ?? (local ? localLiveLastGood : null),
        liveSyncError,
        liveDiverged,
        probeNote: online ? (probeState?.note ?? null) : null,
        watchLogLink: logLink({ kind: "watch", machine: target.label }),
        liveLogLink: logLink({ kind: "live", machine: target.label }),
      };
    });
  }

  private buildServers(localProbe: MachineProbe | null): StatusServerInfo[] {
    const servers: StatusServerInfo[] = [];
    const stateTargets = new Map(
      this.opts.store.state().targets.map((t) => [t.id, t]),
    );
    const localTarget = this.localTarget();
    if (localTarget) {
      const unit =
        localProbe?.service?.unit ?? this.env.AMA_UNIT ?? DEFAULT_SERVICE_UNIT;
      const metrics =
        localProbe?.processes?.[process.pid] ??
        (localProbe?.service?.pid != null
          ? (localProbe.processes?.[localProbe.service.pid] ?? null)
          : null);
      servers.push({
        id: localTarget.id,
        machine: localTarget.label,
        local: true,
        running: true,
        unit,
        pid: process.pid,
        startedAt: localProbe?.service?.startedAt ?? this.startedAt,
        commit: runningCode,
        metrics,
        errorCount: this.opts.logs.server.counts().errors,
        logLink: logLink({ kind: "server", machine: localTarget.label }),
        note: null,
      });
    }

    for (const target of this.opts.targets) {
      if (target.ssh === null) continue;
      const info = stateTargets.get(target.id);
      if (info?.status !== "online") continue;
      const probe = this.probes.get(target.id)?.probe;
      if (!probe?.service) continue;
      servers.push({
        id: target.id,
        machine: target.label,
        local: false,
        running: probe.service.running,
        unit: probe.service.unit,
        pid: probe.service.pid,
        startedAt: probe.service.startedAt,
        commit: probe.liveCurrent,
        metrics:
          probe.service.pid !== null
            ? (probe.processes?.[probe.service.pid] ?? null)
            : null,
        errorCount: probe.serviceErrors ?? 0,
        logLink: logLink({
          kind: "server",
          machine: target.label,
          source: "journal",
        }),
        note: probe.service.running ? null : "Dashboard service is not running",
      });
    }
    return servers;
  }

  /**
   * The machine's routines' timer as its probe knows it, which names the
   * tick's unit: null where it has none, and undefined for older ama. A
   * probe without a timer, or none yet, as before /status opens, is
   * probed again, since a deploy or a sync may have brought the timer.
   */
  private async routinesProbe(
    target: Target,
  ): Promise<RoutinesProbe | null | undefined> {
    const prev = this.probes.get(target.id);
    const known = prev?.probe?.routines;
    if (known) return known;
    // Respect a remote's error or older-ama backoff, as the poll does.
    if (target.ssh !== null && prev && this.now() < prev.backoffUntil) {
      return known;
    }
    if (target.ssh === null) await this.probeLocalTarget(target);
    else await this.probeRemoteTarget(target);
    return this.probes.get(target.id)?.probe?.routines;
  }

  /** The routines' timer of each reachable machine whose probe knows it (ROUTINES.org, "The tick's log"). */
  private buildRoutines(): StatusRoutinesInfo[] {
    const stateTargets = new Map(
      this.opts.store.state().targets.map((t) => [t.id, t]),
    );
    return this.opts.targets.flatMap((target) => {
      const local = target.ssh === null;
      if (!local && stateTargets.get(target.id)?.status !== "online") return [];
      const routines = this.probes.get(target.id)?.probe?.routines;
      if (routines === undefined) return [];
      return [
        {
          machine: target.label,
          local,
          unit: routines?.unit ?? null,
          active: routines?.active ?? false,
          lastAt: routines?.lastAt ?? null,
          lastResult: routines?.lastResult ?? null,
          errorCount: routines?.errors ?? 0,
          logLink: logLink({ kind: "routines", machine: target.label }),
        },
      ];
    });
  }

  private buildClients(): StatusClientInfo[] {
    const listed = this.opts.pages?.list();
    const servedApp = listed?.app ?? null;
    const connectedByKey = new Map<string, StatusClientInfo>();

    for (const entry of listed?.open ?? []) {
      const kind: "app" | "page" = entry.page === "app" ? "app" : "page";
      const key = `${kind}\0${entry.id}`;
      const logRec =
        kind === "app"
          ? this.opts.logs.apps.get(entry.id)
          : this.opts.logs.pages.get(entry.id);
      const bootstrap = kind === "app" ? (entry.bootstrap ?? null) : null;
      const needsBootstrap = kind === "app" ? (servedApp?.needs ?? null) : null;
      const outdatedBootstrap =
        kind === "app" &&
        bootstrap !== null &&
        needsBootstrap !== null &&
        bootstrap < needsBootstrap;
      connectedByKey.set(key, {
        id: entry.id,
        kind,
        connected: true,
        path: entry.path,
        code: entry.code,
        commit: entry.commit,
        bootstrap,
        needsBootstrap,
        outdatedBootstrap,
        since: entry.since,
        disconnectedAt: null,
        errorCount: logRec?.errorCount ?? 0,
        warnCount: logRec?.warnCount ?? 0,
        lastErrorAt: logRec?.lastErrorAt ?? null,
        logLink: logLink({ kind, id: entry.id }),
      });
    }

    const clients: StatusClientInfo[] = [...connectedByKey.values()];

    for (const kind of ["app", "page"] as const) {
      const store = kind === "app" ? this.opts.logs.apps : this.opts.logs.pages;
      for (const rec of store.listDisconnected()) {
        if (connectedByKey.has(`${kind}\0${rec.id}`)) continue;
        clients.push({
          id: rec.id,
          kind,
          connected: false,
          path: rec.meta.path ?? null,
          code: rec.meta.code ?? null,
          commit: rec.meta.commit ?? null,
          bootstrap: kind === "app" ? (rec.meta.bootstrap ?? null) : null,
          needsBootstrap: kind === "app" ? (servedApp?.needs ?? null) : null,
          outdatedBootstrap: false,
          since: rec.connectedAt,
          disconnectedAt: rec.disconnectedAt,
          errorCount: rec.errorCount,
          warnCount: rec.warnCount,
          lastErrorAt: rec.lastErrorAt,
          logLink: logLink({ kind, id: rec.id }),
        });
      }
    }

    clients.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "app" ? -1 : 1;
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      return b.since - a.since || a.id.localeCompare(b.id);
    });
    return clients;
  }

  private buildSubsystems(
    localProbe: MachineProbe | null,
  ): StatusSubsystemInfo[] {
    const config = this.opts.store.getConfig();
    const settings = this.opts.store.getSettings();

    // Copilot
    const copilotCounts = this.opts.logs.subsystems.copilot.counts();
    const cs = copilotStatus();
    const completion = config.completion;
    let copilotState: StatusSubsystemInfo["state"];
    let copilotDetail: string;
    if (!completion.copilot) {
      copilotState = "off";
      copilotDetail = "Off in config.yaml";
    } else if (completion.copilotModel !== GITHUB) {
      copilotState = cs.lastError ? "error" : "running";
      copilotDetail = `Local llama-server (${completion.copilotModel})`;
    } else if (cs.running) {
      copilotState = "running";
      copilotDetail = `Running (${cs.completions} completion${cs.completions === 1 ? "" : "s"})`;
    } else if (cs.lastError) {
      copilotState = "error";
      copilotDetail = cs.lastError;
    } else {
      copilotState = "idle";
      copilotDetail = "Idle (starts on demand)";
    }
    const copilotInfo: StatusSubsystemInfo = {
      name: "copilot",
      label: "Copilot LSP",
      state: copilotState,
      detail: copilotDetail,
      pid: cs.pid,
      metrics:
        cs.pid !== null ? (localProbe?.processes?.[cs.pid] ?? null) : null,
      errorCount: copilotCounts.errors,
      lastError: cs.lastError,
      lastActivityAt: cs.lastErrorAt ?? copilotCounts.lastAt ?? cs.startedAt,
      actions:
        completion.copilot && completion.copilotModel === GITHUB
          ? ["restart"]
          : [],
      logLink: logLink({ kind: "subsystem", name: "copilot" }),
    };

    // Quota
    const quotaCounts = this.opts.logs.subsystems.quota.counts();
    const qs = this.opts.quota?.status();
    let quotaState: StatusSubsystemInfo["state"];
    let quotaDetail: string;
    if (!qs?.on) {
      quotaState = "off";
      quotaDetail = "Off (no quota.key-file)";
    } else if (qs.lastError) {
      quotaState = "error";
      quotaDetail = qs.lastError;
    } else if (qs.polling) {
      quotaState = "running";
      quotaDetail = "Polling accounts…";
    } else if (qs.usageStreamConnected) {
      quotaState = "running";
      quotaDetail = "Usage stream connected";
    } else {
      quotaState = "idle";
      quotaDetail =
        qs.lastFetchedAt !== null ? "Idle (polled)" : "Idle (waiting)";
    }
    const quotaInfo: StatusSubsystemInfo = {
      name: "quota",
      label: "Quota & Usage",
      state: quotaState,
      detail: quotaDetail,
      pid: null,
      metrics: null,
      errorCount: quotaCounts.errors,
      lastError: qs?.lastError ?? null,
      lastActivityAt:
        qs?.lastFetchedAt ?? qs?.lastErrorAt ?? quotaCounts.lastAt,
      actions: qs?.on ? ["refresh"] : [],
      logLink: logLink({ kind: "subsystem", name: "quota" }),
    };

    // Auto-summaries
    const autoCounts = this.opts.logs.subsystems.auto.counts();
    const rc = this.opts.refresher.counts();
    const summariesOff = config.summaries.provider === "none";
    const lastAutoErr =
      this.opts.logs.subsystems.auto.recentErrors(0).at(-1)?.text ?? null;
    let autoState: StatusSubsystemInfo["state"];
    let autoDetail: string;
    if (summariesOff) {
      autoState = "off";
      autoDetail = "Off (summaries.provider: none)";
    } else if (rc.running > 0 || rc.queued > 0) {
      autoState = "running";
      autoDetail = `${rc.running} running, ${rc.queued} queued`;
    } else if (!settings.autoSummaries) {
      autoState = "off";
      autoDetail = "Auto switch off";
    } else {
      autoState = "idle";
      autoDetail = "Idle (auto on)";
    }
    const autoInfo: StatusSubsystemInfo = {
      name: "auto",
      label: "Auto-summaries",
      state: autoState,
      detail: autoDetail,
      pid: null,
      metrics: null,
      errorCount: autoCounts.errors,
      lastError: lastAutoErr,
      lastActivityAt: autoCounts.lastAt,
      actions: [],
      logLink: logLink({ kind: "subsystem", name: "auto" }),
    };

    // MCP OAuth
    const mcpCounts = this.opts.logs.subsystems.mcp.counts();
    const ms = this.opts.mcp?.status();
    let mcpState: StatusSubsystemInfo["state"];
    let mcpDetail: string;
    if (ms && ms.activeLogins > 0) {
      mcpState = "running";
      mcpDetail = `${ms.activeLogins} active sign-in${ms.activeLogins === 1 ? "" : "s"}`;
    } else if (ms?.lastError) {
      mcpState = "error";
      mcpDetail = ms.lastError;
    } else {
      mcpState = "idle";
      mcpDetail = "Idle";
    }
    const mcpInfo: StatusSubsystemInfo = {
      name: "mcp",
      label: "MCP OAuth",
      state: mcpState,
      detail: mcpDetail,
      pid: null,
      metrics: null,
      errorCount: mcpCounts.errors,
      lastError: ms?.lastError ?? null,
      lastActivityAt: ms?.lastActivityAt ?? mcpCounts.lastAt,
      actions: [],
      logLink: logLink({ kind: "subsystem", name: "mcp" }),
    };

    return [copilotInfo, quotaInfo, autoInfo, mcpInfo];
  }

  private buildOpenRunners(): StatusRunnerInfo[] {
    const runners: StatusRunnerInfo[] = [];
    for (const target of this.opts.targets) {
      const probe = this.probes.get(target.id)?.probe ?? null;
      for (const rec of this.opts.store.openRecords(target.id)) {
        const view = this.opts.store.agent(target.id, rec.id);
        const labels = this.opts.store.labels(target.id, rec);
        const holderPid = rec.runner.run?.holder?.pid ?? null;
        const logicPid = rec.runner.run?.pid ?? null;
        runners.push({
          id: rec.id,
          machine: target.id,
          machineLabel: target.label,
          name: rec.name ?? null,
          workspace: labels.workspace,
          harness: rec.harness ?? null,
          open: true,
          status: rec.status,
          holderPid,
          logicPid,
          holderCommit: rec.runner.run?.holder?.version ?? null,
          logicCommit: rec.runner.run?.version ?? null,
          needsRestart: view?.restart ?? rec.runner.needsRestart ?? null,
          closeReason: null,
          closedAt: null,
          createdAt: rec.createdAt ?? null,
          unitErrors: probe?.runnerUnitErrors?.[rec.id] ?? 0,
          metrics: combineMetrics(probe, logicPid, holderPid),
          logLink: logLink({
            kind: "runner",
            machine: target.label,
            id: rec.id,
          }),
          agentLink: blockLink(`${target.label}:${rec.id}`),
        });
      }
    }
    return runners;
  }

  private buildClosedRunners(openKeys: Set<string>): StatusRunnerInfo[] {
    const targetLabels = new Map(this.opts.targets.map((t) => [t.id, t.label]));
    const out: StatusRunnerInfo[] = [];
    for (const entry of this.opts.closed.saved()) {
      const key = `${entry.target}\0${entry.record.id}`;
      if (openKeys.has(key)) continue;
      const machineLabel = targetLabels.get(entry.target) ?? entry.machine;
      const probe = this.probes.get(entry.target)?.probe ?? null;
      const closed = entry.record.runner.closed;
      out.push({
        id: entry.record.id,
        machine: entry.target,
        machineLabel,
        name: entry.record.name ?? null,
        workspace: entry.workspaceLabel,
        harness: entry.record.harness ?? null,
        open: false,
        status: isAbnormalClose(closed) ? "crashed" : "closed",
        holderPid: entry.record.runner.run?.holder?.pid ?? null,
        logicPid: entry.record.runner.run?.pid ?? null,
        holderCommit: entry.record.runner.run?.holder?.version ?? null,
        logicCommit: entry.record.runner.run?.version ?? null,
        needsRestart: null,
        closeReason: formatCloseReason(closed),
        closedAt: entry.closedAt,
        createdAt: entry.record.createdAt ?? null,
        unitErrors: probe?.runnerUnitErrors?.[entry.record.id] ?? 0,
        metrics: null,
        logLink: logLink({
          kind: "runner",
          machine: machineLabel,
          id: entry.record.id,
        }),
        agentLink: blockLink(`${machineLabel}:${entry.record.id}`),
      });
    }
    out.sort(
      (a, b) =>
        (b.closedAt ?? 0) - (a.closedAt ?? 0) || a.id.localeCompare(b.id),
    );
    return out;
  }

  /**
   * Computes current health issues without materializing or sorting all closed
   * runners (~1,860+ on storm). Only inspects online machines, open runners
   * with unit errors, and recent crashed/errored closed runners.
   */
  private computeIssues(): HealthIssue[] {
    const now = this.now();
    const localTarget = this.localTarget();
    const localProbe = localTarget
      ? (this.probes.get(localTarget.id)?.probe ?? null)
      : null;
    const liveCurrent =
      localProbe?.liveCurrent ?? readPointer(this.env, "current");
    const liveLastGood =
      localProbe?.liveLastGood ?? readPointer(this.env, "last-good");
    const machines = this.buildMachines(liveCurrent, liveLastGood);
    const clients = this.buildClients();
    return this.computeIssuesFast({
      now,
      machines,
      clients,
      liveEntries: this.readLocalLiveLog(),
      localLabel: localTarget?.label ?? "local",
    });
  }

  private computeIssuesFast(input: {
    now: number;
    machines: StatusMachineInfo[];
    clients: StatusClientInfo[];
    liveEntries: LiveLogEntry[];
    localLabel: string;
  }): HealthIssue[] {
    const { now, machines, clients, liveEntries, localLabel } = input;
    const issues: HealthIssue[] = [];
    const cutoff = now - RECENT_RUNNER_MS;
    const onlineMachines = new Map<string, StatusMachineInfo>();
    for (const m of machines) {
      if (m.online) onlineMachines.set(m.id, m);
    }

    // 1. Persistent: runner-crashed (ONLY for online machines; offline machines
    //    MUST NEVER generate a HealthIssue).
    const openKeys = new Set<string>();
    for (const target of this.opts.targets) {
      const machine = onlineMachines.get(target.id);
      if (!machine) continue;
      const probe = this.probes.get(target.id)?.probe;
      const unitErrorsMap = probe?.runnerUnitErrors;
      const unitErrorAtMap = probe?.runnerUnitErrorAt;
      for (const rec of this.opts.store.openRecords(target.id)) {
        openKeys.add(`${target.id}\0${rec.id}`);
        const unitErrors = unitErrorsMap?.[rec.id] ?? 0;
        if (unitErrors <= 0) continue;
        const label = rec.name || rec.id;
        issues.push({
          id: `runner-crashed:${target.id}:${rec.id}`,
          kind: "runner-crashed",
          severity: "error",
          persistent: true,
          machine: machine.label,
          title: `Runner unit errors: ${label}`,
          detail: `${unitErrors} error${unitErrors === 1 ? "" : "s"} in OS unit journal`,
          at: unitErrorAtMap?.[rec.id] ?? rec.createdAt ?? 0,
          logLink: logLink({
            kind: "runner",
            machine: machine.label,
            id: rec.id,
            source: "unit",
          }),
          count: unitErrors,
        });
      }
    }

    for (const entry of this.opts.closed.saved()) {
      if (entry.closedAt < cutoff) continue;
      const machine = onlineMachines.get(entry.target);
      if (!machine) continue;
      if (openKeys.has(`${entry.target}\0${entry.record.id}`)) continue;
      const closed = entry.record.runner.closed;
      const crashed = isAbnormalClose(closed);
      const closedProbe = this.probes.get(entry.target)?.probe;
      const unitErrors = closedProbe?.runnerUnitErrors?.[entry.record.id] ?? 0;
      const unitErrorAt = closedProbe?.runnerUnitErrorAt?.[entry.record.id];
      if (!crashed && unitErrors <= 0) continue;

      const label = entry.record.name || entry.record.id;
      const detailParts: string[] = [];
      if (crashed) {
        detailParts.push(
          formatCloseReason(closed) || "Runner exited unexpectedly",
        );
      }
      if (unitErrors > 0) {
        detailParts.push(
          `${unitErrors} error${unitErrors === 1 ? "" : "s"} in OS unit journal`,
        );
      }
      issues.push({
        id: `runner-crashed:${entry.target}:${entry.record.id}`,
        kind: "runner-crashed",
        severity: "error",
        persistent: true,
        machine: machine.label,
        title: crashed
          ? `Runner crashed: ${label}`
          : `Runner unit errors: ${label}`,
        detail: detailParts.join("; "),
        at: crashed ? entry.closedAt : (unitErrorAt ?? entry.closedAt),
        logLink:
          !crashed && unitErrors > 0
            ? logLink({
                kind: "runner",
                machine: machine.label,
                id: entry.record.id,
                source: "unit",
              })
            : logLink({
                kind: "runner",
                machine: machine.label,
                id: entry.record.id,
              }),
        ...(unitErrors > 0 ? { count: unitErrors } : {}),
      });
    }

    // 2. Persistent: live-sync-diverged (ONLY online remote machines; NEVER offline machines)
    for (const machine of machines) {
      if (machine.local || !machine.online || !machine.liveDiverged) continue;
      const tracked = this.liveSyncErrorSince.get(machine.id);
      issues.push({
        id: `live-sync-diverged:${machine.id}`,
        kind: "live-sync-diverged",
        severity: "error",
        persistent: true,
        machine: machine.label,
        title: `Live sync failed on ${machine.label}`,
        detail: machine.liveSyncError ?? "Live sync diverged",
        at: tracked?.at ?? 0,
        logLink: machine.liveLogLink,
      });
    }

    // 3. Persistent: app-bootstrap-old
    for (const client of clients) {
      if (
        client.kind !== "app" ||
        !client.connected ||
        !client.outdatedBootstrap
      )
        continue;
      issues.push({
        id: `app-bootstrap-old:${client.id}`,
        kind: "app-bootstrap-old",
        severity: "warn",
        persistent: true,
        machine: localLabel,
        title: `Ama desktop app ${client.id} has an outdated bootstrap`,
        detail: `Bootstrap v${client.bootstrap}, server needs v${client.needsBootstrap}`,
        at: client.since,
        logLink: client.logLink,
      });
    }

    // 4. Persistent: apply-failed (most recent apply/undo/take entry failed or rolled back)
    const lastApply = liveEntries.findLast(
      (e): e is ApplyEntry =>
        e.kind === "apply" || e.kind === "undo" || e.kind === "take",
    );
    if (lastApply && lastApply.result !== "live") {
      issues.push({
        id: `apply-failed:${lastApply.at}`,
        kind: "apply-failed",
        severity: "error",
        persistent: true,
        machine: localLabel,
        title: `Live ${lastApply.kind} failed (${lastApply.result})`,
        detail:
          lastApply.detail ||
          `${short(lastApply.from)}..${short(lastApply.to)} failed at ${lastApply.result}`,
        at: lastApply.at,
        logLink: logLink({ kind: "live", machine: localLabel }),
      });
    }

    // 5. Persistent: tick-timer-missing (online machines whose probe explicitly reports no active tick timer)
    for (const target of this.opts.targets) {
      const machine = onlineMachines.get(target.id);
      if (!machine) continue;
      const routines = this.probes.get(target.id)?.probe?.routines;
      if (routines === undefined || routines?.active) continue;
      const timerName = routines
        ? routines.unit.replace(/\.service$/, ".timer")
        : "ama-routine-tick.timer";
      issues.push({
        id: `tick-timer-missing:${target.id}`,
        kind: "tick-timer-missing",
        severity: "warn",
        persistent: true,
        machine: machine.label,
        title: routines
          ? `Tick timer is inactive on ${machine.label}`
          : `No tick timer on ${machine.label}`,
        detail: routines
          ? `${timerName} is not active; ama wait will not fire there`
          : `${timerName} is not installed; ama wait will not fire there (enable services.all-my-agents.agents.enable)`,
        at: 0,
        logLink: logLink({ kind: "routines", machine: machine.label }),
      });
    }

    // 5–7. Transient errors strictly newer than ackedAt (ts > ackedAt)
    const sinceMs = Math.floor(this.opts.logs.ackedAt) + 1;

    const serverErrs = this.opts.logs.server.recentErrors(sinceMs);
    const latestServerErr = serverErrs.at(-1);
    if (latestServerErr) {
      issues.push({
        id: "server-error",
        kind: "server-error",
        severity: "error",
        persistent: false,
        machine: localLabel,
        title:
          serverErrs.length === 1
            ? "Server error"
            : `${serverErrs.length} server errors`,
        detail: latestServerErr.text.slice(0, 200),
        at: latestServerErr.ts ?? 0,
        logLink: logLink({ kind: "server", machine: localLabel }),
        count: serverErrs.length,
      });
    }

    for (const { id, count, latest } of this.opts.logs.apps.recentErrors(
      sinceMs,
    )) {
      issues.push({
        id: `app-error:${id}`,
        kind: "app-error",
        severity: "error",
        persistent: false,
        machine: localLabel,
        title:
          count === 1
            ? `Ama app error (${id})`
            : `${count} Ama app errors (${id})`,
        detail: latest.text.slice(0, 200),
        at: latest.ts ?? 0,
        logLink: logLink({ kind: "app", id }),
        count,
      });
    }

    for (const { id, count, latest } of this.opts.logs.pages.recentErrors(
      sinceMs,
    )) {
      issues.push({
        id: `page-error:${id}`,
        kind: "page-error",
        severity: "error",
        persistent: false,
        machine: localLabel,
        title:
          count === 1
            ? `Browser page error (${id})`
            : `${count} browser page errors (${id})`,
        detail: latest.text.slice(0, 200),
        at: latest.ts ?? 0,
        logLink: logLink({ kind: "page", id }),
        count,
      });
    }

    const visible: HealthIssue[] = [];
    let pruned = false;
    for (const issue of issues) {
      const dismissed = this.dismissed.get(issue.id);
      if (dismissed) {
        const count = issue.count ?? 0;
        if (
          issue.at <= dismissed.at &&
          count <= dismissed.count &&
          issue.detail === dismissed.detail
        ) {
          continue;
        }
        this.dismissed.delete(issue.id);
        pruned = true;
      }
      visible.push(issue);
    }
    if (pruned) this.opts.saveIssues?.();

    visible.sort((a, b) => {
      if (a.persistent !== b.persistent) return a.persistent ? -1 : 1;
      if (a.severity !== b.severity) return a.severity === "error" ? -1 : 1;
      return b.at - a.at || a.id.localeCompare(b.id);
    });
    return visible;
  }

  private canUndo(liveEntries: LiveLogEntry[]): boolean {
    if (!this.opts.store.getConfig().metaRepo) return false;
    return findUndoableApply(liveEntries) !== null;
  }

  private readLocalLiveLog(bypassCache = false): LiveLogEntry[] {
    const file = join(codeDir(this.env), "log.jsonl");
    try {
      const st = statSync(file);
      if (
        !bypassCache &&
        this.liveLogCache &&
        this.liveLogCache.path === file &&
        this.liveLogCache.mtimeMs === st.mtimeMs &&
        this.liveLogCache.size === st.size
      ) {
        return this.liveLogCache.entries;
      }
      const text = readFileSync(file, "utf8");
      const entries: LiveLogEntry[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (typeof parsed === "object" && parsed !== null) {
            entries.push(parsed as LiveLogEntry);
          }
        } catch {
          // Skip torn or malformed lines.
        }
      }
      this.liveLogCache = {
        path: file,
        mtimeMs: st.mtimeMs,
        size: st.size,
        entries,
      };
      return entries;
    } catch {
      this.liveLogCache = null;
      return [];
    }
  }

  // -------------------------------------------------------------------------
  // Debounced Issue & Snapshot Broadcasts
  // -------------------------------------------------------------------------

  private scheduleIssueCheck(): void {
    if (this.stopped) return;
    if (this.issueTimer !== null) return;
    this.issueTimer = setTimeout(() => {
      this.issueTimer = null;
      this.flushIssueCheck(false);
    }, this.issueDebounceMs);
    this.issueTimer.unref?.();
  }

  private flushIssueCheck(forceStatusPush: boolean): void {
    if (this.stopped) return;
    if (this.issueTimer !== null) {
      clearTimeout(this.issueTimer);
      this.issueTimer = null;
    }
    const next = this.computeIssues();
    const ackedAt = this.opts.logs.ackedAt;
    const issuesChanged = !Bun.deepEquals(next, this.lastIssues);
    const ackChanged = ackedAt !== this.lastAckedAt;
    if (!issuesChanged && !ackChanged && !forceStatusPush) return;
    this.lastIssues = next;
    this.lastAckedAt = ackedAt;

    if (issuesChanged) {
      for (const listener of this.issueListeners) {
        try {
          listener(next);
        } catch {
          // Isolate listener errors.
        }
      }
    }

    if (
      this.statusSubs.size > 0 &&
      (issuesChanged || ackChanged || forceStatusPush)
    ) {
      const payload = `event: issues\ndata: ${JSON.stringify({ issues: next, ackedAt })}\n\n`;
      for (const sub of [...this.statusSubs]) sub.write(payload);
    }
  }

  private scheduleSnapshotPush(): void {
    if (this.stopped || this.statusSubs.size === 0) return;
    if (this.snapshotTimer !== null) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      this.pushSnapshotNow();
    }, SNAPSHOT_DEBOUNCE_MS);
    this.snapshotTimer.unref?.();
  }

  private pushSnapshotNow(): void {
    if (this.stopped || this.statusSubs.size === 0) return;
    const snap = this.snapshot();
    const payload = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`;
    for (const sub of [...this.statusSubs]) sub.write(payload);
  }
}

// ---------------------------------------------------------------------------
// Helpers & Validators
// ---------------------------------------------------------------------------

/**
 * Returns a user-private directory for temporary log files opened in $EDITOR,
 * pruning files older than 24 h. When XDG_RUNTIME_DIR is absent, validates
 * ownership and non-symlink status on a per-UID fallback dir (falling back to
 * a fresh mkdtemp directory if anything looks unsafe).
 */
async function ensurePrivateTempLogDir(env: Env, now: number): Promise<string> {
  const uid = process.getuid?.();
  const base = env.XDG_RUNTIME_DIR
    ? join(env.XDG_RUNTIME_DIR, "ama-logs")
    : join(tmpdir(), `ama-logs-${uid ?? "user"}`);
  let folder = base;
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    let st = await lstat(folder);
    const wrongOwner = uid !== undefined && st.uid !== uid;
    if (!st.isDirectory() || st.isSymbolicLink() || wrongOwner) {
      folder = await mkdtemp(join(tmpdir(), "ama-logs-"));
    } else if ((st.mode & 0o077) !== 0) {
      await chmod(folder, 0o700);
      st = await lstat(folder);
      if ((st.mode & 0o077) !== 0) {
        folder = await mkdtemp(join(tmpdir(), "ama-logs-"));
      }
    }
  } catch {
    folder = await mkdtemp(join(tmpdir(), "ama-logs-"));
  }
  for (const name of await readdir(folder).catch(() => [])) {
    const old = join(folder, name);
    const info = await stat(old).catch(() => null);
    if (info && now - info.mtimeMs > TEMP_LOG_TTL_MS) {
      await rm(old, { force: true }).catch(() => {});
    }
  }
  return folder;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isSafeSegment(value: string): boolean {
  if (!value || value.length > 128) return false;
  if (value === "." || value === "..") return false;
  if (value !== value.trim()) return false;
  if (hasControlChar(value)) return false;
  return !/[\\/:?#]/.test(value);
}

function decodeSegment(raw: string): string | null {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function parseLogPathname(pathname: string): ParsedLogRequest | Response {
  const prefix = "/api/status/logs/";
  if (!pathname.startsWith(prefix)) return errorResponse(404, "Not found");
  const rest = pathname.slice(prefix.length);
  if (!rest) return errorResponse(404, "Not found");
  const rawSegments = rest.split("/");
  if (rawSegments.some((s) => s.length === 0)) {
    return errorResponse(400, "invalid log path");
  }
  const segments: string[] = [];
  for (const raw of rawSegments) {
    const decoded = decodeSegment(raw);
    if (decoded === null) return errorResponse(400, "invalid URI encoding");
    if (!isSafeSegment(decoded)) {
      return errorResponse(400, "invalid path segment");
    }
    segments.push(decoded);
  }

  const kind = segments[0];
  if (kind === "runner") {
    let action: LogAction = "read";
    if (segments.length === 4) {
      if (segments[3] === "stream" || segments[3] === "editor") {
        action = segments[3];
      } else {
        return errorResponse(404, "Not found");
      }
    } else if (segments.length !== 3) {
      return errorResponse(404, "Not found");
    }
    const machine = segments[1] as string;
    const id = segments[2] as string;
    if (!isName(id)) return errorResponse(400, `invalid runner id: ${id}`);
    return { target: { kind: "runner", machine, id }, action };
  }

  let action: LogAction = "read";
  if (segments.length === 3) {
    if (segments[2] === "stream" || segments[2] === "editor") {
      action = segments[2];
    } else {
      return errorResponse(404, "Not found");
    }
  } else if (segments.length !== 2) {
    return errorResponse(404, "Not found");
  }
  const arg = segments[1] as string;

  if (
    kind === "server" ||
    kind === "routines" ||
    kind === "watch" ||
    kind === "live"
  ) {
    return { target: { kind, machine: arg }, action };
  }
  if (kind === "app" || kind === "page") {
    if (!CLIENT_ID.test(arg)) {
      return errorResponse(400, `invalid ${kind} id: ${arg}`);
    }
    return { target: { kind, id: arg }, action };
  }
  if (kind === "subsystem") {
    if (!SUBSYSTEM_SET.has(arg)) {
      return errorResponse(404, `unknown subsystem: ${arg}`);
    }
    return {
      target: { kind: "subsystem", name: arg as StatusSubsystemName },
      action,
    };
  }
  return errorResponse(404, `unknown log kind: ${kind}`);
}

function parseLinesParam(raw: string | null): number | Response {
  if (raw === null || raw === "") return DEFAULT_LOG_LINES;
  if (!/^\d+$/.test(raw)) {
    return errorResponse(400, "lines must be a positive integer");
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n <= 0) {
    return errorResponse(400, "lines must be a positive integer");
  }
  return Math.min(MAX_LOG_LINES, n);
}

function parseRunnerSource(raw: string | null): RunnerLogSource | Response {
  const source = raw ?? "runner";
  if (!RUNNER_SOURCES.has(source as RunnerLogSource)) {
    return errorResponse(400, `invalid runner log source: ${source}`);
  }
  return source as RunnerLogSource;
}

function parseServerSource(
  raw: string | null,
  fallback: ServerLogSource,
): ServerLogSource | Response {
  const source = raw ?? fallback;
  if (!SERVER_SOURCES.has(source as ServerLogSource)) {
    return errorResponse(400, `invalid server log source: ${source}`);
  }
  return source as ServerLogSource;
}

function rejectUnexpectedSource(
  raw: string | null,
  expected: string,
): Response | null {
  if (raw === null || raw === "" || raw === expected) return null;
  return errorResponse(400, `invalid ${expected} log source: ${raw}`);
}

function validateRunnerCursor(
  source: RunnerLogSource,
  cursor: string,
): string | null {
  if (source === "runner") {
    return NUMERIC_CURSOR.test(cursor)
      ? null
      : `invalid runner log cursor: ${cursor}`;
  }
  if (source === "merged") {
    return MERGED_CURSOR.test(cursor)
      ? null
      : `invalid merged log cursor: ${cursor}`;
  }
  // unit source can be numeric (launchd.log on macOS) or journal cursor (systemd on Linux).
  if (NUMERIC_CURSOR.test(cursor) || JOURNAL_CURSOR.test(cursor)) return null;
  return `invalid unit journal cursor: ${cursor}`;
}

function validateServerCursor(
  source: ServerLogSource,
  remote: boolean,
  cursor: string,
): string | null {
  if (source === "ring") {
    return NUMERIC_CURSOR.test(cursor)
      ? null
      : `invalid server ring cursor: ${cursor}`;
  }
  // Remote journal may be Linux (journald) or macOS (launchd.log); local follows LAUNCHD.
  if (remote) {
    return NUMERIC_CURSOR.test(cursor) || JOURNAL_CURSOR.test(cursor)
      ? null
      : `invalid server journal cursor: ${cursor}`;
  }
  if (LAUNCHD) {
    return NUMERIC_CURSOR.test(cursor)
      ? null
      : `invalid server journal cursor: ${cursor}`;
  }
  return JOURNAL_CURSOR.test(cursor)
    ? null
    : `invalid server journal cursor: ${cursor}`;
}

function isCursorError(err: unknown): boolean {
  return err instanceof Error && /invalid .*cursor/i.test(err.message);
}

/** A log chunk with no entries, only a quiet note. */
function noteChunk(note: string): LogChunk {
  return {
    entries: [],
    hasMore: false,
    nextBefore: null,
    tailCursor: null,
    note,
  };
}

/** Why a machine shows no tick's log: it has no routines' timer, or runs older ama. */
function routinesNote(target: Target, routines: null | undefined): string {
  return routines === null
    ? `${target.label} has no routines' timer: enable services.all-my-agents.agents.enable, enable, or routines.enable there`
    : `${target.label} runs older ama or did not answer; ${OLD_REMOTE_NOTE}`;
}

/** Matches CLI usage/missing-command errors from an older remote `ama` (not JSON parse errors). */
function isOlderAmaError(err: unknown): boolean {
  if (!(err instanceof CommandFailed)) return false;
  return /^ama(?:\s+[a-z-]+)*:\s+(?:no command|Unknown option|unexpected)\b/im.test(
    err.message,
  );
}

function isAbnormalClose(closed: Closed | null): boolean {
  if (!closed) return false;
  return (
    closed.by === "error" || closed.by === "exit" || closed.by === "signal"
  );
}

function isRecentOrErrored(runner: StatusRunnerInfo, now: number): boolean {
  if (runner.open) return true;
  if (runner.unitErrors > 0) return true;
  return runner.closedAt !== null && now - runner.closedAt <= RECENT_RUNNER_MS;
}

function formatCloseReason(closed: Closed | null): string | null {
  if (!closed) return null;
  if (closed.by === "shutdown") return closed.reason || "closed by the restart";
  if (closed.by === "request") return closed.reason || "closed on request";
  return closed.reason ? `${closed.by}: ${closed.reason}` : closed.by;
}

function combineMetrics(
  probe: MachineProbe | null,
  logicPid: number | null,
  holderPid: number | null,
): ProcessMetrics | null {
  if (!probe?.processes) return null;
  const logic = logicPid !== null ? (probe.processes[logicPid] ?? null) : null;
  const holder =
    holderPid !== null && holderPid !== logicPid
      ? (probe.processes[holderPid] ?? null)
      : null;
  if (!logic && !holder) return null;
  if (!logic) return holder;
  if (!holder) return logic;
  const cpuPct =
    logic.cpuPct !== null || holder.cpuPct !== null
      ? Math.round(((logic.cpuPct ?? 0) + (holder.cpuPct ?? 0)) * 10) / 10
      : null;
  const rssBytes =
    logic.rssBytes !== null || holder.rssBytes !== null
      ? (logic.rssBytes ?? 0) + (holder.rssBytes ?? 0)
      : null;
  return { cpuPct, rssBytes };
}

function formatLiveEntry(entry: LiveLogEntry, index: number): LogEntry {
  const seq = index + 1;
  if (entry.kind === "eval") {
    const level: LogLevel = entry.result === "error" ? "error" : "info";
    const detail = entry.detail
      ? `: ${entry.detail.replaceAll(/\s+/g, " ").slice(0, 300)}`
      : "";
    return {
      seq,
      ts: entry.at,
      level,
      source: "live",
      text: `eval  ${entry.component} ${entry.file}  ${entry.result}${detail}`,
    };
  }
  const level: LogLevel = entry.result === "live" ? "info" : "error";
  const detail = entry.detail ? `: ${entry.detail}` : "";
  return {
    seq,
    ts: entry.at,
    level,
    source: "live",
    text: `${entry.kind}  ${short(entry.from)}..${short(entry.to)}  ${entry.result}${detail}`,
  };
}

function formatQuotaPolicyEvent(event: QuotaPolicyEvent): LogEntry {
  switch (event.kind) {
    case "patch":
      return {
        ts: event.at,
        level: "info",
        source: "quota-policy",
        text: `[patch] ${event.provider} ${event.label}: priority ${event.fromPriority} -> ${event.toPriority} (${event.tier}: ${event.reason})`,
      };
    case "held":
      return {
        ts: event.at,
        level: "info",
        source: "quota-policy",
        text: `[held] ${event.provider} ${event.label}: kept override ${event.override} (policy wanted ${event.toPriority}: ${event.reason})`,
      };
    case "cooldown":
      return {
        ts: event.at,
        level: "warn",
        source: "quota-policy",
        text: `[cooldown] ${event.provider} ${event.label}: ${event.scope}${event.model ? ` ${event.model}` : ""} until ${new Date(event.retryAt).toISOString()}${event.reason ? ` (${event.reason})` : ""}`,
      };
    case "credits": {
      const delta =
        event.delta !== null
          ? ` (${event.delta >= 0 ? "+" : ""}${event.delta.toFixed(2)})`
          : "";
      return {
        ts: event.at,
        level: "info",
        source: "quota-policy",
        text: `[credits] ${event.provider} ${event.label}: balance ${event.balance.toFixed(2)}${delta}`,
      };
    }
  }
}

function sliceIndexedEntries(
  all: LogEntry[],
  lines: number,
  before: string | null,
): LogChunk {
  const tailCursor = all.length > 0 ? String(all.length) : null;
  let pool = all;
  if (before !== null) {
    const beforeSeq = Number.parseInt(before, 10);
    if (!Number.isSafeInteger(beforeSeq) || beforeSeq <= 1) {
      return { entries: [], hasMore: false, nextBefore: null, tailCursor };
    }
    pool = all.filter((e) => (e.seq ?? 0) < beforeSeq);
  }
  const start = Math.max(0, pool.length - lines);
  const entries = pool.slice(start);
  const hasMore = start > 0;
  const firstSeq = entries[0]?.seq;
  return {
    entries,
    hasMore,
    nextBefore: hasMore && firstSeq !== undefined ? String(firstSeq) : null,
    tailCursor,
  };
}

function parseRemoteChunk(stdout: string): LogChunk {
  const parsed: unknown = JSON.parse(stdout);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("remote log command did not return a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.entries)) {
    throw new Error("remote log chunk has no entries array");
  }
  return obj as unknown as LogChunk;
}

function parseStreamEntry(line: string): LogEntry | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.text !== "string" || typeof obj.source !== "string") {
      return null;
    }
    const level: LogLevel =
      obj.level === "error" || obj.level === "warn" ? obj.level : "info";
    const ts =
      typeof obj.ts === "number" && Number.isFinite(obj.ts) ? obj.ts : null;
    return {
      ...(typeof obj.seq === "number" ? { seq: obj.seq } : {}),
      ts,
      level,
      source: obj.source,
      text: obj.text,
    };
  } catch {
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptionalNullableNumber(
  value: unknown,
): number | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

function parseOptionalNullableString(
  value: unknown,
): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  return undefined;
}

function parseMachineProbe(stdout: string): MachineProbe | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!isPlainRecord(parsed)) return null;
    if (typeof parsed.platform !== "string" || parsed.platform.length === 0) {
      return null;
    }

    let load: [number, number, number] | null = null;
    if (parsed.load !== undefined && parsed.load !== null) {
      if (
        !Array.isArray(parsed.load) ||
        parsed.load.length !== 3 ||
        !parsed.load.every((v) => typeof v === "number" && Number.isFinite(v))
      ) {
        return null;
      }
      load = [parsed.load[0], parsed.load[1], parsed.load[2]];
    }

    const diskFreeBytes = parseOptionalNullableNumber(parsed.diskFreeBytes);
    const diskTotalBytes = parseOptionalNullableNumber(parsed.diskTotalBytes);
    if (diskFreeBytes === undefined || diskTotalBytes === undefined) {
      return null;
    }

    const liveCurrent = parseOptionalNullableString(parsed.liveCurrent);
    const liveLastGood = parseOptionalNullableString(parsed.liveLastGood);
    if (liveCurrent === undefined || liveLastGood === undefined) return null;

    let service: MachineProbe["service"] = null;
    if (parsed.service !== undefined && parsed.service !== null) {
      if (!isPlainRecord(parsed.service)) return null;
      if (
        typeof parsed.service.unit !== "string" ||
        typeof parsed.service.running !== "boolean"
      ) {
        return null;
      }
      const pid = parseOptionalNullableNumber(parsed.service.pid);
      const startedAt = parseOptionalNullableNumber(parsed.service.startedAt);
      if (pid === undefined || startedAt === undefined) return null;
      service = {
        unit: parsed.service.unit,
        running: parsed.service.running,
        pid,
        startedAt,
      };
    }

    if (!isPlainRecord(parsed.processes)) return null;
    const processes: Record<number, ProcessMetrics> = {};
    for (const [key, val] of Object.entries(parsed.processes)) {
      const pid = Number(key);
      if (!Number.isInteger(pid) || pid <= 0 || !isPlainRecord(val)) continue;
      const cpuPct = parseOptionalNullableNumber(val.cpuPct);
      const rssBytes = parseOptionalNullableNumber(val.rssBytes);
      if (cpuPct === undefined || rssBytes === undefined) continue;
      processes[pid] = { cpuPct, rssBytes };
    }

    if (!isPlainRecord(parsed.runnerUnitErrors)) return null;
    const runnerUnitErrors: Record<string, number> = {};
    for (const [id, count] of Object.entries(parsed.runnerUnitErrors)) {
      if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
        runnerUnitErrors[id] = count;
      }
    }

    let runnerUnitErrorAt: Record<string, number> | undefined;
    if (isPlainRecord(parsed.runnerUnitErrorAt)) {
      const timestamps: Record<string, number> = {};
      for (const [id, ts] of Object.entries(parsed.runnerUnitErrorAt)) {
        if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
          timestamps[id] = ts;
        }
      }
      if (Object.keys(timestamps).length > 0) {
        runnerUnitErrorAt = timestamps;
      }
    }

    const serviceErrors =
      typeof parsed.serviceErrors === "number" &&
      Number.isFinite(parsed.serviceErrors) &&
      parsed.serviceErrors >= 0
        ? Math.floor(parsed.serviceErrors)
        : undefined;

    // The unit goes back to the machine as service-log's --unit.
    const r = parsed.routines;
    const routines: RoutinesProbe | null | undefined =
      r === null
        ? null
        : isPlainRecord(r) &&
            typeof r.unit === "string" &&
            isUnitName(r.unit) &&
            typeof r.active === "boolean"
          ? {
              unit: r.unit,
              active: r.active,
              lastAt: parseOptionalNullableNumber(r.lastAt) ?? null,
              lastResult: parseOptionalNullableString(r.lastResult) ?? null,
              errors:
                typeof r.errors === "number" && r.errors >= 0
                  ? Math.floor(r.errors)
                  : 0,
            }
          : undefined;

    const system =
      parsed.system !== undefined && parsed.system !== null
        ? parseMetricSample(parsed.system)
        : undefined;

    return {
      platform: parsed.platform,
      load,
      diskFreeBytes,
      diskTotalBytes,
      liveCurrent,
      liveLastGood,
      service,
      processes,
      runnerUnitErrors,
      ...(runnerUnitErrorAt ? { runnerUnitErrorAt } : {}),
      ...(serviceErrors !== undefined ? { serviceErrors } : {}),
      ...(routines !== undefined ? { routines } : {}),
      ...(system ? { system } : {}),
    };
  } catch {
    return null;
  }
}

function isUnitName(unit: string): boolean {
  try {
    checkUnitName(unit);
    return true;
  } catch {
    return false;
  }
}

function logFileSlug(target: ParsedLogTarget, source: string | null): string {
  const clean = (s: string) =>
    s.replaceAll(/[^A-Za-z0-9._-]/g, "_").slice(0, 48);
  const parts: string[] = [target.kind];
  switch (target.kind) {
    case "runner":
      parts.push(clean(target.machine), clean(target.id));
      if (source) parts.push(clean(source));
      break;
    case "server":
      parts.push(clean(target.machine));
      if (source) parts.push(clean(source));
      break;
    case "routines":
    case "watch":
    case "live":
      parts.push(clean(target.machine));
      break;
    case "app":
    case "page":
      parts.push(clean(target.id));
      break;
    case "subsystem":
      parts.push(clean(target.name));
      break;
  }
  return parts.join("-");
}
