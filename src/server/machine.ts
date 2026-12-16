// The machine client: the server's only way to a machine's agents. It runs
// `ama` on the machine, here or behind the target's SSH prefix: one
// `ama agent feed` per target for the live state, and one machine command
// per action, such as `ama agent call` with the page's request. BRIEF.org,
// "The dashboard server", is the design.
//
// The live state comes from the machine's feed (src/runner/feed.ts), whose
// tables the client keeps a copy of (feed.ts) and turns into events: a
// snapshot at each connect and then one per change. The machine looks twice
// a second, but asks whether the runners live only every 30 s. So a call
// that finds a runner's socket refusing starts a new connection, whose
// snapshot shows that runner's agent as closed at once.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FeedFacts, OpenRow } from "../runner/feed.ts";
import { lines } from "../runner/lines.ts";
import { isObject, PROTO, type Workspace } from "../runner/record.ts";
import type { ReplyLine, ReplyPart } from "../runner/runner.ts";
import { SELF } from "../runner/units.ts";
import type { Unreadable } from "../runner/watch.ts";
import { errorMessage } from "../shared/errors.ts";
import { SIDE_MS } from "../shared/side.ts";
import type { MachineMetricSample } from "../shared/status.ts";
import { countTraffic } from "../shared/traffic.ts";
import type { AgentMeta } from "../view/meta.ts";
import type { RoutineFeedRow } from "../view/routines.ts";
import { type FeedEvent, feedCopy, parseFeedLine } from "./feed.ts";
import { type LogBuffer, readBoundedLines } from "./log-buffer.ts";

/** A machine and the way to reach it. */
export interface Target {
  /** "local", or the label of a machine of config.yaml. */
  id: string;
  label: string;
  /** The session that the dashboard follows there. */
  session?: string;
  /** For another machine, the SSH command prefix that runs a command there. Null for this machine. */
  ssh: string[] | null;
  /** Whether the live sync brings the machine to this dashboard's live commit (src/live/sync.ts). */
  live?: boolean;
}

/**
 * The SSH command prefix for another machine. The machine client, the AI
 * module, and `ama agent --machine` run their remote commands through it.
 *
 * BatchMode keeps SSH from ever prompting. Connection sharing lets every
 * request reuse one login. The keepalive ends a watch when the machine
 * goes away, so the dashboard notices and connects again. Compression
 * shrinks the JSON and transcript lines about fivefold, which counts on a
 * slow uplink: the routine list of 2026-12-14 had 600 kB, 124 kB compressed.
 */
export function sshPrefix(sshTarget: string): string[] {
  // A target that starts with "-" would turn into an SSH option.
  if (!sshTarget || sshTarget.startsWith("-"))
    throw new Error(`invalid SSH target: ${JSON.stringify(sshTarget)}`);
  return [
    "ssh",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
    "-o",
    "Compression=yes",
    "-o",
    "ControlMaster=auto",
    // A master keeps the options that it started with, and the watch keeps
    // it open for good, so other options need a socket of another name:
    // "z" for the one with compression.
    "-o",
    `ControlPath=${controlDir()}/z%C`,
    "-o",
    "ControlPersist=600",
    sshTarget,
  ];
}

/** The targets of config.yaml's machines. A machine's label is its ID. */
export function machineTargets(
  machines: { label: string; ssh: string; session: string; live: boolean }[],
): Target[] {
  return machines.map((m) => ({
    id: m.label,
    label: m.label,
    session: m.session,
    ssh: sshPrefix(m.ssh),
    live: m.live,
  }));
}

/** Another machine's SSH target, which sshPrefix puts last. Null for this machine. */
export function sshTarget(target: Target): string | null {
  return target.ssh?.at(-1) ?? null;
}

/**
 * Our own directory for SSH control sockets, so the dashboard never shares a
 * master with Robert's SSH setup.
 *
 * macOS allows socket paths of at most 104 bytes, and SSH first binds the
 * socket under a name 17 bytes longer than ControlPath. macOS has no
 * XDG_RUNTIME_DIR, and its $TMPDIR is too long for that, so the sockets go
 * into ~/.ssh there.
 */
function controlDir(): string {
  const dir = process.env.XDG_RUNTIME_DIR
    ? join(process.env.XDG_RUNTIME_DIR, "ama-ssh")
    : join(homedir(), ".ssh", "ama");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** What the client reports of a machine, in order. */
export type MachineEvent =
  /**
   * A snapshot, at each connect. `problem` says why the machine's ama is too
   * old, or is null.
   */
  | {
      type: "snapshot";
      proto: number;
      session: string;
      agents: OpenRow[];
      workspaces: Workspace[];
      unreadable?: Unreadable[];
      /** Present when the machine's feed supports machine-side agent/workspace metadata. */
      meta?: Record<string, AgentMeta>;
      problem: string | null;
    }
  /** An open agent that is new or changed, or the whole record of a closed one (with its meta when supported). */
  | { type: "agent"; agent: OpenRow; meta?: AgentMeta }
  | ({ type: "unreadable" } & Unreadable)
  | { type: "agent-gone"; id: string }
  | { type: "workspace"; workspace: Workspace }
  | { type: "workspace-gone"; id: string }
  /** An open agent's metadata from its machine's feed, or null when empty/removed. */
  | { type: "meta"; id: string; meta: AgentMeta | null }
  /** An agent's facts from its machine's feed, or null when they went. */
  | { type: "facts"; id: string; facts: FeedFacts | null }
  /** Initial sync of the machine's routines table from its feed. */
  | { type: "routines-ready"; rows: [string, RoutineFeedRow][] }
  /** One routine row added, changed, or removed on the machine's feed. */
  | { type: "routine"; key: string; row: RoutineFeedRow | null }
  /** The machine's feed could not start its routines table. */
  | { type: "routines-error"; error: string }
  /** Periodic OS system metrics sample streamed over the machine's feed. */
  | { type: "metrics"; sample: MachineMetricSample }
  /**
   * The feed ended or did not start. The client tries again at `retryAt`.
   * `beforeSnapshot` is true when SSH reached the machine (not exit 255)
   * and the feed ended before its snapshot, so a live sync may bring the fix.
   */
  | {
      type: "offline";
      reason: string;
      retryAt: number;
      beforeSnapshot?: boolean;
    };

/** A runner's answer: ok, or a refusal with its error and message. */
export type RunnerAnswer = { ok: boolean } & Record<string, unknown>;

export interface MachineClient {
  /**
   * Sends one request to the agent's runner and returns its answer. The
   * request keeps the ID and the time that the page made, so a retry runs
   * once. A runner that is not there answers not_open.
   */
  call(id: string, request: Record<string, unknown>): Promise<RunnerAnswer>;
  /**
   * Runs another machine command, such as `agent start`, and returns its
   * output. Throws with its error. It may run for `timeoutMs`, by default
   * RUN_TIMEOUT_MS.
   */
  run(
    args: string[],
    stdin?: string | Uint8Array,
    timeoutMs?: number,
  ): Promise<string>;
  /**
   * Follows the reply that the agent's harness writes now, through `ama
   * agent stream`, until stop. `onReply` gets each part of the runner's
   * stream, and null when the stream ends by itself: the agent closed, the
   * connection broke, or the machine's ama or the runner has no stream.
   */
  stream(
    id: string,
    onReply: (reply: ReplyPart | null) => void,
  ): { stop(): void };
  /**
   * Streams lines from a long-running machine command (such as `agent log
   * --follow --json`) until the command exits or `signal` aborts. Kills the
   * child immediately on abort so no orphan SSH process stays behind.
   */
  runStream?(
    args: string[],
    onLine: (line: string) => void,
    signal: AbortSignal,
  ): Promise<{ code: number; stderr: string }>;
  /** Ends the current feed or backoff wait so a fresh feed connects at once. */
  reconnect?(): void;
  /** Runs a live sync retry on this machine (attached by followMachine). */
  syncLive?(): Promise<{ live: string | null; error: string | null }>;
  stop(): void;
}

/**
 * A machine command that failed, with what it printed before, such as the
 * agents that a resume after a boot resumed, and its exit code, which some
 * commands give a meaning of its own, or null when no command ran.
 */
export class CommandFailed extends Error {
  constructor(
    message: string,
    readonly output: string,
    readonly code: number | null = null,
  ) {
    super(message);
  }
}

/**
 * SSH could not reach the machine, so no runner got the request and no
 * command ran. A failed command, so the callers of `run` that read what a
 * command printed before it failed read nothing.
 */
export class Unreachable extends CommandFailed {
  constructor(message: string, output = "") {
    super(message, output);
  }
}

export interface MachineOptions {
  /** The first wait before the feed connects again. It doubles with each failure, up to MAX_RETRY_MS. */
  retryMs: number;
  /** Optional log buffer for feed connect/disconnect/stderr events. */
  log?: LogBuffer | null;
}

const MAX_RETRY_MS = 60_000;
/** A runner answers when it took the request, so a call that takes longer hangs. */
const CALL_TIMEOUT_MS = 30_000;
/**
 * An MCP request waits up to 30 s for the harness, and then up to 30 s
 * more for its servers' status (src/runner/runner.ts).
 */
const MCP_CALL_TIMEOUT_MS = 75_000;
/** A switch, a rewind, a clear, and a harness switch answer once the harness runs again, as a start does. */
const SLOW_REQUESTS = ["switch", "rewind", "clear", "harness"];
/** `ama agent start` waits up to 120 s for direnv and the harness (commands.ts). */
const RUN_TIMEOUT_MS = 150_000;

/**
 * The command line of `ama <args>` on the target, for its session. Here it
 * is this running code, and on another machine the `ama` of its PATH. Each
 * word is a plain name or flag, since SSH joins the words for the remote
 * shell, so everything else goes on stdin.
 */
export function amaCommand(target: Target, args: string[]): string[] {
  if (!target.session) {
    throw new Error(`the machine ${target.label} has no session`);
  }
  const words = [...args, "--session", target.session];
  return target.ssh === null
    ? [...SELF, ...words]
    : [...target.ssh, "ama", ...words];
}

/** Starts following the target's machine. `onEvent` gets each event, in order. */
export function connectMachine(
  target: Target,
  onEvent: (event: MachineEvent) => void,
  options: MachineOptions,
): MachineClient {
  let stopped = false;
  let feed: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
  /** The next end of the feed or backoff wait is a refresh, not a break. */
  let refreshing = false;
  let wake = () => {};
  const copy = feedCopy();

  const log = options.log ?? null;

  async function follow(): Promise<void> {
    let failures = 0;
    while (!stopped) {
      const { reason, online, beforeSnapshot } = await feedOnce();
      if (stopped) {
        log?.info("watch", `Stopped feed for ${target.label}`);
        return;
      }
      if (refreshing) {
        refreshing = false;
        failures = 0;
        log?.info("watch", `Refreshing feed for ${target.label}`);
        continue;
      }
      // A feed that got its snapshot starts the backoff over.
      failures = online ? 1 : failures + 1;
      const delay = Math.min(
        options.retryMs * 2 ** (failures - 1),
        MAX_RETRY_MS,
      );
      log?.warn(
        "watch",
        `Feed disconnected for ${target.label}: ${reason} (retry in ${Math.round(delay / 1000)}s)`,
      );
      onEvent({
        type: "offline",
        reason,
        retryAt: Date.now() + delay,
        ...(beforeSnapshot && { beforeSnapshot: true }),
      });
      if (stopped) return;
      if (refreshing) {
        refreshing = false;
        failures = 0;
        continue;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = () => {};
      if (refreshing) {
        refreshing = false;
        failures = 0;
      }
    }
  }

  /**
   * Runs one feed until it ends. Returns why, whether it got its snapshot,
   * and whether SSH reached the machine before a pre-snapshot failure.
   */
  async function feedOnce(): Promise<{
    reason: string;
    online: boolean;
    beforeSnapshot?: boolean;
  }> {
    let child: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
    log?.info("watch", `Connecting feed for ${target.label}`);
    const machine = sshTarget(target) ?? "local";
    const operation = "ama agent feed";
    const started = performance.now();
    try {
      // stdin stays open: its end ends the feed on the machine.
      child = Bun.spawn(amaCommand(target, ["agent", "feed"]), {
        env: callerEnv(),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const have = `${copy.have()}\n`;
      child.stdin.write(have);
      child.stdin.flush();
      countTraffic(machine, operation, Buffer.byteLength(have), 0, 0);
    } catch (err) {
      child?.kill();
      const reason = errorMessage(err);
      log?.error(
        "watch",
        `Failed to start feed for ${target.label}: ${reason}`,
      );
      return { reason, online: false };
    }
    feed = child;
    const stderrLines: string[] = [];
    const stderrDone = (async () => {
      try {
        await readBoundedLines(child.stderr, (line) => {
          stderrLines.push(line);
          if (stderrLines.length > 200) stderrLines.shift();
          const trimmed = line.trimEnd();
          if (trimmed) log?.warn("watch", trimmed);
        });
      } catch {
        // Stderr stream closed when child exited or was killed.
      }
    })();
    let online = false;
    const take = (event: FeedEvent) => {
      if (event.type === "snapshot") {
        online = true;
        log?.info(
          "watch",
          `Connected feed for ${target.label} (${event.agents.length} agent(s), proto ${event.proto})`,
        );
        onEvent({
          ...event,
          problem: protoProblem(event.proto),
        });
      } else if (online) {
        onEvent(event);
      }
    };
    const received = countChunks(child.stdout, (n) =>
      countTraffic(machine, operation, 0, n, 0, 0),
    );
    try {
      for await (const line of lines(received)) {
        const parsed = parseFeedLine(line);
        if (parsed) for (const event of copy.take(parsed)) take(event);
      }
    } catch (err) {
      child.kill();
      // A line that the copy cannot take still means SSH reached the machine.
      return {
        reason: errorMessage(err),
        online,
        beforeSnapshot: !online && target.ssh !== null,
      };
    } finally {
      feed = null;
      countTraffic(
        machine,
        operation,
        0,
        0,
        Math.round(performance.now() - started),
        0,
      );
    }
    const code = await child.exited;
    await stderrDone;
    const text = stderrLines.join("\n").trim();
    return {
      reason: text || `the feed ended with the code ${code}`,
      online,
      // SSH ends with 255 when it cannot reach the machine: no live sync then.
      // Any other pre-snapshot end on a remote machine means SSH reached it, so
      // a live sync may bring the fix (DATA-FEED.org, "Versions and live sync").
      beforeSnapshot: !online && target.ssh !== null && code !== 255,
    };
  }

  /** Ends the feed, or the wait for the next, so that a new one takes a fresh snapshot at once. */
  function refresh(): void {
    refreshing = true;
    if (feed) feed.kill();
    else wake();
  }

  void follow();
  return {
    async call(id, request) {
      const { code, stdout, stderr } = await exec(
        target,
        ["agent", "call", id],
        JSON.stringify(request),
        request.type === "side"
          ? SIDE_MS + CALL_TIMEOUT_MS
          : SLOW_REQUESTS.includes(request.type as string)
            ? RUN_TIMEOUT_MS
            : String(request.type).startsWith("mcp-")
              ? MCP_CALL_TIMEOUT_MS
              : CALL_TIMEOUT_MS,
      );
      let answer: unknown;
      try {
        answer = JSON.parse(stdout);
      } catch {
        const why =
          stderr.trim() || `ama agent call ended with the code ${code}`;
        // ssh ends with 255 when it cannot reach the machine; ama never does.
        throw target.ssh && code === 255
          ? new Unreachable(why)
          : new Error(why);
      }
      const runnerAnswer = answer as RunnerAnswer;
      if (runnerAnswer.error === "not_open") refresh();
      return runnerAnswer;
    },
    async run(args, stdin = "", timeoutMs = RUN_TIMEOUT_MS) {
      const { code, stdout, stderr } = await exec(
        target,
        args,
        stdin,
        timeoutMs,
      );
      if (code !== 0) {
        const why =
          stderr.trim() || `ama ${args.join(" ")} ended with the code ${code}`;
        // ssh ends with 255 when it cannot reach the machine; ama never does.
        throw target.ssh && code === 255
          ? new Unreachable(why, stdout)
          : new CommandFailed(why, stdout, code);
      }
      return stdout;
    },
    stream(id, onReply) {
      let ended = false;
      const machine = sshTarget(target) ?? "local";
      const started = performance.now();
      // stdin stays open: its end ends the stream on the machine.
      const child = Bun.spawn(amaCommand(target, ["agent", "stream", id]), {
        env: callerEnv(),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
      countTraffic(machine, "ama agent stream", 0, 0, 0, 1);
      void (async () => {
        try {
          for await (const line of lines(
            countChunks(child.stdout, (n) =>
              countTraffic(machine, "ama agent stream", 0, n, 0, 0),
            ),
          )) {
            const parsed = parseReply(line);
            if (!ended && parsed) onReply(parsed.reply);
          }
        } catch {
          // A broken connection ends the stream as its end does.
        } finally {
          countTraffic(
            machine,
            "ama agent stream",
            0,
            0,
            Math.round(performance.now() - started),
            0,
          );
        }
        if (!ended) onReply(null);
        ended = true;
      })();
      return {
        stop() {
          ended = true;
          child.stdin.end();
          child.kill();
        },
      };
    },
    async runStream(args, onLine, signal) {
      if (signal.aborted) return { code: 0, stderr: "" };
      const machine = sshTarget(target) ?? "local";
      const op = operationName(args);
      const started = performance.now();
      // stdin stays open: its end tells remote `ama --follow` to exit cleanly.
      const child = Bun.spawn(amaCommand(target, args), {
        env: callerEnv(),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      countTraffic(machine, op, 0, 0, 0, 1);
      let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
      const terminate = () => {
        try {
          child.stdin.end();
        } catch {
          // Already closed.
        }
        try {
          child.kill();
        } catch {
          // Already exited.
        }
        if (forceKillTimer === null) {
          forceKillTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Already exited.
            }
          }, 1_000);
          forceKillTimer.unref?.();
        }
      };
      signal.addEventListener("abort", terminate, { once: true });
      if (signal.aborted) terminate();

      const addBytes = (n: number) => countTraffic(machine, op, 0, n, 0, 0);
      const stderrLines: string[] = [];
      const stderrDone = (async () => {
        try {
          await readBoundedLines(
            countChunks(child.stderr, addBytes),
            (line) => {
              if (stderrLines.length < 200) stderrLines.push(line);
            },
          );
        } catch {
          // Closed when child exited or was killed.
        }
      })();
      try {
        await readBoundedLines(
          countChunks(child.stdout, addBytes),
          (line) => {
            if (!signal.aborted) onLine(line);
          },
          128 * 1024,
        );
      } catch {
        // Closed when child exited or was killed.
      } finally {
        signal.removeEventListener("abort", terminate);
        terminate();
      }
      const [code] = await Promise.all([child.exited, stderrDone]);
      if (forceKillTimer !== null) clearTimeout(forceKillTimer);
      countTraffic(
        machine,
        op,
        0,
        0,
        Math.round(performance.now() - started),
        0,
      );
      return { code, stderr: stderrLines.join("\n").trim() };
    },
    reconnect() {
      log?.info("watch", `Reconnect requested for ${target.label}`);
      refresh();
    },
    stop() {
      stopped = true;
      feed?.kill();
      wake();
    },
  };
}

/** A line of `ama agent stream`, or null for one of another shape. */
function parseReply(text: string): ReplyLine | null {
  const line: unknown = JSON.parse(text);
  if (!isObject(line)) return null;
  const reply = line.reply;
  if (reply === null) return { reply };
  return isObject(reply) &&
    typeof reply.id === "string" &&
    Number.isSafeInteger(reply.at) &&
    typeof reply.text === "string"
    ? { reply: { id: reply.id, at: reply.at as number, text: reply.text } }
    : null;
}

/** Why a machine's ama is too old for this dashboard, or null. */
function protoProblem(proto: number): string | null {
  return proto < PROTO
    ? `needs a deploy: its ama speaks the protocol ${proto}, and the dashboard needs ${PROTO}`
    : null;
}

function operationName(args: string[]): string {
  return `ama ${args.slice(0, 2).join(" ")}`.trimEnd();
}

async function* countChunks(
  stream: AsyncIterable<Uint8Array>,
  onBytes: (bytes: number) => void,
): AsyncIterable<Uint8Array> {
  for await (const chunk of stream) {
    onBytes(chunk.byteLength);
    yield chunk;
  }
}

async function exec(
  target: Target,
  args: string[],
  stdin: string | Uint8Array,
  timeout: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const input =
    typeof stdin === "string" ? new TextEncoder().encode(stdin) : stdin;
  const started = performance.now();
  const child = Bun.spawn(amaCommand(target, args), {
    env: callerEnv(),
    stdin: input,
    stdout: "pipe",
    stderr: "pipe",
    timeout,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  countTraffic(
    sshTarget(target) ?? "local",
    operationName(args),
    input.byteLength,
    Buffer.byteLength(stdout) + Buffer.byteLength(stderr),
    Math.round(performance.now() - started),
  );
  return { code, stdout, stderr };
}

/**
 * The server's environment without an agent's variables. A server that an
 * agent started would otherwise make every new agent its sub-agent (see
 * `ama agent start`). The state and runtime folders stay, for tests.
 */
function callerEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) =>
        value !== undefined &&
        !["AMA_AGENT", "AMA_SESSION", "AMA_WORKSPACE"].includes(key),
    ),
  ) as Record<string, string>;
}
