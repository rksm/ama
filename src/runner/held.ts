// The logic's side of the holder (holder.ts): the link over which the logic
// starts the harness, or finds the one that an earlier logic started, and
// the harness's process as the adapters use it.

import {
  createHolder,
  type Exit,
  type FromLogic,
  type HarnessSpec,
  HOLDER_PROTO,
  type HolderInfo,
  type ToLogic,
} from "./holder.ts";
import { lines } from "./lines.ts";

/** A harness's process, which the holder owns. */
export interface HarnessProcess {
  pid: number | null;
  /** The lines of its stdout, each with the time when the holder got it. */
  lines: AsyncIterable<{ text: string; at: number }>;
  stderr: AsyncIterable<string>;
  write(line: string): void;
  /** Closes its stdin. */
  end(): void;
  kill(signal: string): void;
  exited: Promise<Exit>;
}

export interface HolderLink {
  holder: HolderInfo;
  /** Why this logic runs the code that ran before, or null. */
  fallback: string | null;
  /** The harness that an earlier logic started, and how it ended, or null. */
  held: {
    process: HarnessProcess;
    spec: HarnessSpec;
    exit: Exit | null;
  } | null;
  /** The listening socket as an fd, or null when the logic listens itself. */
  socket: number | null;
  spawn(spec: HarnessSpec): HarnessProcess;
  /** The logic answers on the socket. */
  ready(): void;
  /** The agent closed. */
  done(): void;
  /** Resolves once the harness's later lines wait for the next logic. */
  detach(): Promise<void>;
}

/**
 * The link of a logic that its holder started: its stdin and stdout carry
 * the messages, and fd 3 is the listening socket.
 */
export async function linkToHolder(): Promise<HolderLink> {
  // Only the link writes to stdout.
  console.log = console.error;
  const input = lines(Bun.stdin.stream());
  const first = await input.next();
  if (first.done) throw new Error("the holder sent no hello");
  const hello = JSON.parse(first.value);
  const link = makeLink(hello, 3, (message) => {
    // After main.ts's exit ended stdout, a late write would keep the logic
    // spinning (Bun).
    if (process.stdout.writableEnded) return;
    try {
      process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch {
      // The holder is gone, and the end of its lines ends this logic.
    }
  });
  // The Agent SDK kills each process that it started when the logic exits
  // (its killAll), and a kill must not reach the harness, which outlives the
  // logic. This handler runs first, since it came first.
  process.on("exit", link.quiet);
  void (async () => {
    for await (const line of input) link.deliver(JSON.parse(line));
    // Without its holder the logic can do nothing: the harness ended with
    // it, and a new runner may start.
    process.exit(1);
  })();
  return link.link;
}

/**
 * A holder in this process: for the tests that run the logic there, for a
 * logic without a holder, and for an Antigravity side question's own agy,
 * which ends with the logic. Each call of `link` attaches a new logic to it.
 */
export function holderHere() {
  const holder = createHolder({
    pid: process.pid,
    proto: HOLDER_PROTO,
    version: process.execPath,
    startedAt: Date.now(),
  });
  return {
    link(): HolderLink {
      const early: ToLogic[] = [];
      let made: ReturnType<typeof makeLink> | undefined;
      holder.attach((message) => {
        if (made) made.deliver(message);
        else early.push(message);
      }, null);
      const [hello, ...waited] = early;
      made = makeLink(hello as Hello, null, (m) => holder.receive(m));
      for (const message of waited) made.deliver(message);
      return made.link;
    },
    /** As if the logic died: the lines wait. */
    detach: () => holder.detach(),
    end: () => holder.end(),
  };
}

type Hello = Extract<ToLogic, { type: "hello" }>;

function makeLink(
  hello: Hello,
  socket: number | null,
  sendAlways: (message: FromLogic) => void,
) {
  /** Set once the logic left: it says nothing more to the holder. */
  let left = false;
  const send = (message: FromLogic) => {
    if (!left) sendAlways(message);
  };
  let current: Feed | null = null;
  let detached = () => {};
  let held: HolderLink["held"] = null;
  if (hello.harness) {
    current = feed(hello.harness.pid, send);
    held = {
      process: current.process,
      spec: hello.harness.spec,
      exit: hello.harness.exit,
    };
    if (hello.harness.exit) current.exit(hello.harness.exit);
  }
  const link: HolderLink = {
    holder: hello.holder,
    fallback: hello.fallback,
    held,
    socket,
    spawn(spec) {
      send({ type: "spawn", spec });
      current = feed(null, send);
      return current.process;
    },
    ready: () => send({ type: "ready" }),
    done: () => send({ type: "done" }),
    detach() {
      const answered = new Promise<void>((resolve) => {
        detached = resolve;
      });
      send({ type: "detach" });
      left = true;
      return answered;
    },
  };
  return {
    link,
    quiet() {
      left = true;
    },
    deliver(message: ToLogic) {
      if (message.type === "out") current?.out(message.line, message.at);
      else if (message.type === "err") current?.err(message.line);
      else if (message.type === "exit") current?.exit(message);
      else if (message.type === "detached") detached();
    },
  };
}

type Feed = ReturnType<typeof feed>;

/** A harness's process, fed by the holder's messages. */
function feed(pid: number | null, send: (message: FromLogic) => void) {
  const out = queue<{ text: string; at: number }>();
  const err = queue<string>();
  let exited = (_: Exit) => {};
  const process: HarnessProcess = {
    pid,
    lines: out,
    stderr: err,
    write: (line) => send({ type: "in", line }),
    end: () => send({ type: "end" }),
    kill: (signal) => send({ type: "kill", signal }),
    exited: new Promise((resolve) => {
      exited = resolve;
    }),
  };
  return {
    process,
    out: (text: string, at: number) => out.push({ text, at }),
    err: (line: string) => err.push(line),
    exit(exit: Exit) {
      out.close();
      err.close();
      exited(exit);
    },
  };
}

/** An async iterable that a sender fills, and that ends when it closes. */
function queue<T>() {
  const items: T[] = [];
  let closed = false;
  let wake = () => {};
  return {
    push(item: T) {
      if (closed) return;
      items.push(item);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const item = items.shift();
        if (item !== undefined) yield item;
        else if (closed) return;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  };
}

/** Summarize argv diffs when any argument is multi-line/long or the full diff exceeds this. */
const MAX_ARG_LEN = 160;
const MAX_ARGV_DIFF = 500;

/** Groups an argv list into flag-value entries so long flag values can be summarized by flag name. */
function flagValues(argv: readonly string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i] as string;
    if (!token.startsWith("-")) continue;
    const eq = token.indexOf("=");
    if (eq > 0) {
      const flag = token.slice(0, eq);
      const list = map.get(flag) ?? [];
      list.push(token.slice(eq + 1));
      map.set(flag, list);
      continue;
    }
    const next = argv[i + 1];
    const hasVal = next !== undefined && !next.startsWith("-");
    const list = map.get(token) ?? [];
    list.push(hasVal ? next : "");
    map.set(token, list);
    if (hasVal) i++;
  }
  return map;
}

/**
 * Summarizes a long or multi-line argv difference (such as Pi's
 * `--append-system-prompt`) by the changed flag names rather than dumping both
 * full command lines into `record.needsRestart`, logs, and `ama status`.
 */
function summarizeArgvDiff(
  running: readonly string[],
  built: readonly string[],
): string {
  const hasLongArg = [...running, ...built].some(
    (arg) => arg.length > MAX_ARG_LEN || arg.includes("\n"),
  );
  const full = `the harness would start as ${built.join(" ")}, not as ${running.join(" ")}`;
  if (!hasLongArg && full.length <= MAX_ARGV_DIFF) return full;
  if (running[0] !== built[0]) {
    return `the harness would start as ${built[0] ?? ""}, not as ${running[0] ?? ""}`;
  }
  const oldFlags = flagValues(running);
  const newFlags = flagValues(built);
  const allFlags = new Set([...oldFlags.keys(), ...newFlags.keys()]);
  const changed = [...allFlags].filter(
    (flag) =>
      JSON.stringify(oldFlags.get(flag)) !== JSON.stringify(newFlags.get(flag)),
  );
  if (changed.length === 1) {
    return `the harness would start with a different ${changed[0]}`;
  }
  if (changed.length > 1) {
    return `the harness would start with different ${changed.sort().join(", ")}`;
  }
  return "the harness's command line changed";
}

/**
 * How the harness that runs would start otherwise, by the spec that a new
 * logic builds for it from the running one's environment, or null when it
 * would start the same: its program, its arguments without the
 * conversation and the settings, its folder, and what the adapter adds to
 * the environment. It names the variables, not their values, which can
 * hold a key.
 */
export function startsOtherwise(
  running: HarnessSpec,
  built: HarnessSpec,
): string | null {
  if (running.fixed.join("\0") !== built.fixed.join("\0")) {
    return summarizeArgvDiff(running.fixed, built.fixed);
  }
  if (running.cwd !== built.cwd) {
    return `the harness would start in ${built.cwd}, not in ${running.cwd}`;
  }
  const names = new Set([
    ...Object.keys(running.env),
    ...Object.keys(built.env),
  ]);
  const changed = [...names].filter((n) => running.env[n] !== built.env[n]);
  if (changed.length > 0) {
    return `the harness would start with other values of ${changed.sort().join(", ")}`;
  }
  return null;
}
