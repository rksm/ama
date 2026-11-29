// The holder: the main process of a runner's unit (BRIEF.org, "The runner:
// holder and logic"). It owns the agent's harness process and the runner's
// listening socket, and it starts the runner's logic, again whenever the
// logic ends, so that the logic can end and start on new code while the
// harness runs on. It has no logic of its own: it relays the harness's lines
// to the logic, keeps them while no logic is attached, and does what the
// logic asks. A change to this file needs each agent's Restart, so it should
// rarely change, and HOLDER_PROTO grows with each change.
//
// The logic speaks to the holder in JSON lines over its stdin and stdout
// (ToLogic, FromLogic), and takes the listening socket as fd 3. held.ts is
// the logic's side.

import { dlopen, FFIType, ptr } from "bun:ffi";
import { appendFileSync } from "node:fs";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { runningCode } from "../live/code.ts";
import { lines } from "./lines.ts";
import { agentDir, type Env, sessionPaths, socketFile } from "./paths.ts";
import { accepts } from "./units.ts";

/**
 * The version of the holder's code and of its messages. A logic that knows a
 * higher one asks for a Restart, which brings the package's holder.
 */
export const HOLDER_PROTO = 1;

/** How long a new logic may take to answer on the socket. */
const READY_MS = 10_000;

/** The first pause before a crashed logic starts again, the longest, and how long a logic runs before the pause starts over. */
const PAUSE_MS = 500;
const MAX_PAUSE_MS = 30_000;
const CALM_MS = 60_000;

/** What a harness runs. The holder keeps it for the next logic. */
export interface HarnessSpec {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /**
   * The part of argv that names no conversation and no setting, which a new
   * logic compares with its own (held.ts). The holder does not read it.
   */
  fixed: string[];
}

export interface HolderInfo {
  pid: number;
  proto: number;
  /** The code that the holder runs, as run.version names a logic's. */
  version: string;
  startedAt: number;
}

export type Exit = { code: number | null; signal: string | null };

export type ToLogic =
  /** The first line to each logic. The harness is the newest one that a logic started. */
  | {
      type: "hello";
      holder: HolderInfo;
      harness: { pid: number; spec: HarnessSpec; exit: Exit | null } | null;
      /** Why this logic runs the code that ran before, or null. */
      fallback: string | null;
    }
  /** A line of the harness's stdout, with the time when the holder got it. */
  | { type: "out"; line: string; at: number }
  | { type: "err"; line: string }
  | ({ type: "exit" } & Exit)
  /** The answer to detach: the lines after it wait for the next logic. */
  | { type: "detached" };

export type FromLogic =
  | { type: "spawn"; spec: HarnessSpec }
  /** A line for the harness's stdin. */
  | { type: "in"; line: string }
  /** Closes the harness's stdin. */
  | { type: "end" }
  | { type: "kill"; signal: string }
  /** The logic answers on the socket: it passed its health check. */
  | { type: "ready" }
  /** The logic ends: keep the harness's lines for the next one. */
  | { type: "detach" }
  /** The agent closed, so the holder ends after the logic. */
  | { type: "done" };

export type Holder = ReturnType<typeof createHolder>;

/**
 * The harness's process and the relay of its lines, without the process
 * around it, so that a test can attach logics in its own process.
 */
export function createHolder(info: HolderInfo) {
  let harness: {
    child: Subprocess<"pipe", "pipe", "pipe">;
    spec: HarnessSpec;
    exit: Exit | null;
  } | null = null;
  let send: ((message: ToLogic) => void) | null = null;
  /** The harness's lines while no logic is attached, in their order. */
  const buffer: ToLogic[] = [];
  /**
   * The lines that the attached logic got before it said ready, which go
   * back to the buffer when it fails, for the logic that ran before.
   */
  let unconfirmed: ToLogic[] | null = null;
  const toLogic = (message: ToLogic) => {
    if (!send) return buffer.push(message);
    send(message);
    unconfirmed?.push(message);
  };

  function spawn(spec: HarnessSpec) {
    let child: Subprocess<"pipe", "pipe", "pipe">;
    try {
      child = Bun.spawn(spec.argv, {
        cwd: spec.cwd,
        env: spec.env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (err) {
      toLogic({ type: "err", line: `cannot start ${spec.argv[0]}: ${err}` });
      toLogic({ type: "exit", code: 127, signal: null });
      return;
    }
    const own = { child, spec, exit: null as Exit | null };
    harness = own;
    // A harness that a later spawn replaced speaks to no one.
    const current = () => harness === own;
    void (async () => {
      for await (const line of lines(child.stdout)) {
        if (current()) toLogic({ type: "out", line, at: Date.now() });
      }
      await child.exited;
      own.exit = {
        code: child.signalCode ? null : child.exitCode,
        signal: child.signalCode ?? null,
      };
      if (current()) toLogic({ type: "exit", ...own.exit });
    })();
    void (async () => {
      for await (const line of lines(child.stderr)) {
        if (current()) toLogic({ type: "err", line });
      }
    })();
  }

  return {
    /** Attaches a logic: its hello first, then the lines that waited. */
    attach(to: (message: ToLogic) => void, fallback: string | null) {
      send = to;
      to({
        type: "hello",
        holder: info,
        harness: harness && {
          pid: harness.child.pid,
          spec: harness.spec,
          exit: harness.exit,
        },
        fallback,
      });
      unconfirmed = buffer.splice(0);
      for (const message of unconfirmed) to(message);
    },
    /**
     * The logic is gone: the lines wait from now on, after those that it
     * got before it said ready.
     */
    detach() {
      send = null;
      buffer.unshift(...(unconfirmed ?? []));
      unconfirmed = null;
    },
    receive(message: FromLogic) {
      const child = harness?.child;
      switch (message.type) {
        case "spawn":
          return spawn(message.spec);
        case "in":
          if (!child || harness?.exit) return;
          child.stdin.write(`${message.line}\n`);
          void child.stdin.flush();
          return;
        case "end":
          if (child && !harness?.exit) void child.stdin.end();
          return;
        case "kill":
          child?.kill(message.signal as NodeJS.Signals);
          return;
        case "ready":
          // The lines that it got stay with it.
          unconfirmed = null;
          return;
        case "detach":
          send?.({ type: "detached" });
          send = null;
          return;
      }
    },
    /** Ends the harness, as the holder's own end does. */
    async end() {
      if (!harness || harness.exit) return;
      harness.child.kill("SIGKILL");
      await harness.child.exited;
    },
  };
}

/**
 * Runs the holder of one agent: `ama run <id> --session <session>`. It
 * listens on the agent's socket, and starts the logic, `logicCommand()`, as
 * its child with the socket as fd 3, again whenever the logic ends without
 * closing the agent. A logic that fails its health check, by its end or by
 * READY_MS without ready, gives way to the command of the last logic that
 * passed it, which names the code that ran before: its snapshot, or the
 * same build without one. Returns the exit code.
 */
export async function hold(
  id: string,
  session: string,
  env: Env,
  logicCommand: () => string[],
): Promise<number> {
  const paths = sessionPaths(session, env);
  const socket = socketFile(paths, id);
  const logFile = join(agentDir(paths, id), "runner.log");
  const log = (line: string) =>
    appendFileSync(logFile, `${new Date().toISOString()} holder: ${line}\n`);
  await mkdir(paths.sockets, { recursive: true, mode: 0o700 });
  await chmod(paths.sockets, 0o700);
  // A socket that takes connections belongs to a runner that lives, as when
  // `ama run` runs by hand. Only one that refuses is an earlier runner's.
  if (await accepts(socket)) {
    throw new Error(`another runner listens on ${socket}`);
  }
  await rm(socket, { force: true });
  const fd = listenFd(socket);
  const holder = createHolder({
    pid: process.pid,
    proto: HOLDER_PROTO,
    version: runningCode,
    startedAt: Date.now(),
  });
  log(`${process.pid} holds the agent ${id}`);

  let logic: Subprocess<"pipe", "pipe", "inherit"> | null = null;
  let terminating = false;
  // The logic closes the agent and then tells done.
  process.on("SIGTERM", () => {
    terminating = true;
    logic?.kill("SIGTERM");
  });
  /** The command of the last logic that passed its health check. */
  let lastGood: string[] | null = null;
  /** The pause before a crashed logic starts again. It grows while they keep crashing. */
  let pause = PAUSE_MS;
  let fallback: string | null = null;
  const end = async (code: number) => {
    await holder.end();
    await rm(socket, { force: true });
    return code;
  };
  for (;;) {
    const command: string[] =
      fallback === null ? logicCommand() : (lastGood as string[]);
    const child: Subprocess<"pipe", "pipe", "inherit"> = Bun.spawn(command, {
      env,
      stdio: ["pipe", "pipe", "inherit", fd],
    });
    logic = child;
    const startedAt = Date.now();
    let ready = false;
    let done = false;
    const timer = setTimeout(() => {
      if (!ready) child.kill("SIGKILL");
    }, READY_MS);
    holder.attach((message) => {
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
        void child.stdin.flush();
      } catch {
        // The logic is gone. Its end detaches it.
      }
    }, fallback);
    for await (const line of lines(child.stdout)) {
      let message: FromLogic;
      try {
        message = JSON.parse(line);
      } catch {
        log(`logic: ${line}`);
        continue;
      }
      if (message.type === "ready") {
        ready = true;
        lastGood = command;
      }
      if (message.type === "done") done = true;
      holder.receive(message);
    }
    // Its output ended, so it is gone or going: from now on the lines wait.
    holder.detach();
    await child.exited;
    clearTimeout(timer);
    logic = null;
    const why: string = child.signalCode
      ? `ended by the signal ${child.signalCode}`
      : `exited with code ${child.exitCode}`;
    if (done) return end(0);
    if (terminating) {
      log(`the logic ${why} during a SIGTERM`);
      return end(1);
    }
    if (ready) {
      fallback = null;
      // A reload exits with 0, and its next logic starts at once.
      if (child.exitCode === 0) continue;
      if (Date.now() - startedAt > CALM_MS) pause = PAUSE_MS;
      log(`the logic ${child.pid} ${why}; it starts again in ${pause} ms`);
      await Bun.sleep(pause);
      pause = Math.min(2 * pause, MAX_PAUSE_MS);
      if (terminating) return end(1);
      continue;
    }
    if (fallback !== null || lastGood === null) {
      log(
        `the logic ${child.pid} did not start: it ${why}; the holder ends the agent`,
      );
      return end(1);
    }
    fallback = `the new logic did not start: it ${why}`;
    log(`${fallback}; it starts the code that ran before`);
  }
}

/**
 * A listening Unix socket that no event loop watches, from libc's socket,
 * bind, and listen. Bun's own listeners accept by themselves, and the holder
 * must leave each connection to the logic (BRIEF.org, "The runner's attach").
 */
function listenFd(path: string): number {
  const darwin = process.platform === "darwin";
  const libc = dlopen(darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    socket: {
      args: [FFIType.i32, FFIType.i32, FFIType.i32],
      returns: FFIType.i32,
    },
    bind: {
      args: [FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    listen: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  const AF_UNIX = 1;
  const SOCK_STREAM = 1;
  const fd = libc.symbols.socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) throw new Error("socket() failed");
  // struct sockaddr_un, then the path, which ends with a NUL: on Linux a
  // 16-bit family and 108 bytes, on macOS a byte for the length, a byte for
  // the family, and 104 bytes.
  const address = new Uint8Array(darwin ? 106 : 110);
  const name = new TextEncoder().encode(path);
  if (name.length >= address.length - 2) {
    throw new Error(`the socket's path is too long: ${path}`);
  }
  if (darwin) address.set([address.length, AF_UNIX]);
  else new DataView(address.buffer).setUint16(0, AF_UNIX, true);
  address.set(name, 2);
  if (libc.symbols.bind(fd, ptr(address), address.length) !== 0) {
    throw new Error(`bind() failed for ${path}`);
  }
  // The most connections that wait while no logic runs. Linux caps it at
  // net.core.somaxconn, and macOS at kern.ipc.somaxconn.
  if (libc.symbols.listen(fd, 511) !== 0) throw new Error("listen() failed");
  libc.close();
  return fd;
}
