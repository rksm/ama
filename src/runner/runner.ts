// The runner: `ama run <id> --session <session>`. It owns one agent's harness
// process through the harness's adapter, is the only writer of the agent's
// record, and answers requests about the agent on its socket, one at a time.
// It runs as a systemd user unit of its own, and exits when the agent closes,
// so that systemd ends what the harness left in the unit. RUNTIME.org, "The
// runner" and "The runner's requests", is the spec.

import { appendFileSync, readFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type {
  Adapter,
  AdapterEvent,
  Settings,
  StartAdapter,
} from "./adapter.ts";
import { harnessSetup } from "./environment.ts";
import { startFake } from "./fake.ts";
import {
  agentDir,
  type Env,
  sessionPaths,
  sessionsDir,
  socketFile,
} from "./paths.ts";
import {
  type Activity,
  type AgentRecord,
  type Closed,
  type Conversation,
  type Harness,
  PROTO,
  type Profile,
  type RunnerInfo,
  readRecord,
  type ToolCall,
  type WorkspaceRef,
  writeRecord,
} from "./record.ts";

const ADAPTERS: { [H in Harness]?: StartAdapter } = { fake: startFake };

/** The file start.json in a new agent's folder, from `ama agent start`. */
export interface StartParams {
  harness: Harness;
  profile: Profile;
  cwd: string;
  name: string;
  workspace: WorkspaceRef;
  parent: string | null;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
  /** A conversation to continue or to fork, or null for a new one. */
  from: { conversation: Conversation; fork: boolean } | null;
}

export interface Runner {
  /** Resolves when the agent is closed and the socket is gone. */
  done: Promise<Closed>;
  /** Closes the agent for a SIGTERM, with the reason shutdown or signal. */
  terminate(): void;
}

/** Runs `ama run`. Returns the exit code. */
export async function runCommand(args: string[], env: Env): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { session: { type: "string" } },
  });
  const session = values.session ?? env.AMA_SESSION;
  if (positionals.length !== 1 || !session) {
    console.error("usage: ama run <agent ID> --session <session>");
    return 2;
  }
  let runner: Runner;
  try {
    runner = await startRunner(positionals[0] as string, session, env);
  } catch (err) {
    console.error(`ama run: ${message(err)}`);
    return 1;
  }
  process.on("SIGTERM", () => runner.terminate());
  await runner.done;
  return 0;
}

/**
 * Starts the runner of one agent: from the start parameters of a new agent,
 * or from its record for a resume. Throws when the agent has neither, or
 * when the socket cannot listen. Every later failure closes the agent with
 * its reason.
 */
export async function startRunner(
  id: string,
  session: string,
  env: Env,
): Promise<Runner> {
  const paths = sessionPaths(session, env);
  const dir = agentDir(paths, id);
  const socket = socketFile(paths, id);
  const old = await readRecord(dir);
  const params = old ? null : await readStart(dir);
  const run = {
    pid: process.pid,
    // The executable's store path names the code that this runner keeps.
    version: process.execPath,
    startedAt: Date.now(),
    bootId: bootId(),
  };
  const record: AgentRecord = old
    ? {
        ...old,
        activity: "starting",
        requests: [],
        seq: old.seq + 1,
        run,
        closed: null,
      }
    : newRecord(id, session, params as StartParams, run);
  const logFile = join(dir, "runner.log");
  const log = (line: string) =>
    appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);

  let adapter: Adapter | null = null;
  /** The tool calls that run, oldest first. */
  const calls: ToolCall[] = [];
  let closing: Promise<Closed> | null = null;
  let saving: Promise<void> = Promise.resolve();
  /** Writes the record, one write after the other. */
  const save = () => {
    saving = saving.catch(() => {}).then(() => writeRecord(dir, record));
    return saving;
  };
  const saveAndLog = () =>
    save().catch((err) => log(`cannot write the record: ${message(err)}`));

  // The socket first, so that a reader sees a live runner from the start.
  await mkdir(paths.sockets, { recursive: true, mode: 0o700 });
  await chmod(paths.sockets, 0o700);
  await rm(socket, { force: true });
  let lastRequest: Promise<unknown> = Promise.resolve();
  /** The connections that have not sent a whole request yet. */
  const idle = new Set<Socket>();
  // Half-open: a client may end its side after the request, as socat does,
  // and still waits for the answer.
  const server = createServer({ allowHalfOpen: true }, (conn) => {
    let text = "";
    idle.add(conn);
    conn.setEncoding("utf8");
    conn.on("error", () => {});
    conn.on("close", () => idle.delete(conn));
    conn.on("data", (chunk) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) return;
      idle.delete(conn);
      conn.removeAllListeners("data");
      // One request at a time, in the order they came.
      const answer = lastRequest.then(() => answerLine(text.slice(0, end)));
      lastRequest = answer.catch(() => {});
      answer
        .catch((err) => refuse("failed", message(err)))
        .then((a) => conn.end(`${JSON.stringify(a)}\n`));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  let finished: (closed: Closed) => void = () => {};
  const done = new Promise<Closed>((resolve) => {
    finished = resolve;
  });

  await save();
  log(`runner ${process.pid} ${old ? "resumes" : "starts"} the agent`);

  function setActivity(activity: Activity) {
    if (record.activity === activity) return;
    record.activity = activity;
    record.seq += 1;
  }

  function onEvent(event: AdapterEvent) {
    if (closing) return;
    switch (event.type) {
      case "activity":
        setActivity(event.activity);
        break;
      case "turn-end":
        record.turns += 1;
        record.seq += 1;
        record.activity = "idle";
        calls.length = 0;
        break;
      case "conversation":
        record.conversation = event.conversation;
        break;
      case "request":
        record.requests.push({ id: crypto.randomUUID(), ...event.request });
        record.seq += 1;
        break;
      case "request-gone": {
        const left = record.requests.filter(
          (r) => r.harnessId !== event.harnessId,
        );
        if (left.length === record.requests.length) return;
        record.requests = left;
        record.seq += 1;
        break;
      }
      case "call-start":
        calls.push(event.call);
        return;
      case "call-end": {
        const i = calls.findIndex((c) => c.harnessId === event.harnessId);
        if (i >= 0) calls.splice(i, 1);
        return;
      }
      case "context":
        record.context = { tokens: event.tokens, window: event.window };
        break;
      case "settings":
        Object.assign(record, event.settings);
        break;
      case "note":
        log(`note: ${event.text}`);
        record.notes.push({ at: Date.now(), text: event.text });
        break;
      case "exit":
        void close(
          "exit",
          event.code !== null
            ? `the harness exited with code ${event.code}`
            : `the harness ended by the signal ${event.signal}`,
        );
        return;
    }
    void saveAndLog();
  }

  /** Closes the agent once: ends the harness, writes closed, and stops listening. */
  function close(by: Closed["by"], reason: string): Promise<Closed> {
    closing ??= (async () => {
      // Before the stop, which ends the turn.
      const turn = record.activity === "working";
      const call =
        turn && record.requests.length === 0 ? (calls.at(-1) ?? null) : null;
      if (adapter && by !== "exit") {
        await adapter
          .stop()
          .catch((err) => log(`cannot stop the harness: ${message(err)}`));
      }
      record.activity = "closed";
      record.requests = [];
      record.seq += 1;
      const closed = { at: Date.now(), by, reason, turn, call };
      record.closed = closed;
      await saveAndLog();
      log(`closed by ${by}: ${reason}`);
      // Done once the requests in flight, this close's too, have their
      // answers. A connection that sent no request yet gets none.
      server.close(() => finished(closed));
      for (const conn of idle) conn.destroy();
      await rm(socket, { force: true });
      return closed;
    })();
    return closing;
  }

  type Request = Record<string, unknown>;
  type Answer = { ok: true } & Record<string, unknown>;
  type Refusal = { ok: false; error: string; message: string };
  const ok = (fields: Record<string, unknown> = {}): Answer => ({
    ok: true,
    ...fields,
  });
  function refuse(error: string, text: string): Refusal {
    return { ok: false, error, message: text };
  }

  // One handler per request. RUNTIME.org, "The runner's requests".
  const REQUESTS: Record<string, (r: Request) => Promise<Answer | Refusal>> = {
    get: async () => ok({ record }),
    prompt: async (r) => {
      if (typeof r.text !== "string") return refuse("bad_request", "no text");
      // lessismore: no queue yet, so only an idle agent takes a prompt. Revisit in S1.5.
      if (!adapter || record.activity !== "idle") {
        return refuse("busy", `the agent is ${record.activity}`);
      }
      await adapter.prompt({ text: r.text, images: [] });
      setActivity("working");
      await save();
      return ok();
    },
    set: async (r) => {
      const harness: Settings = {};
      for (const [key, value] of Object.entries(r)) {
        if (key === "type") continue;
        if (key === "name" && typeof value === "string" && value) continue;
        if (key === "workspace" && isWorkspace(value)) continue;
        if (
          (key === "model" || key === "effort" || key === "permissionMode") &&
          (value === null || typeof value === "string")
        ) {
          harness[key] = value;
          continue;
        }
        return refuse("unknown_request", `set cannot take ${key}`);
      }
      if (Object.keys(harness).length > 0) {
        if (!adapter) return refuse("busy", "the harness is starting");
        await adapter.set(harness);
      }
      Object.assign(record, harness);
      if (typeof r.name === "string") record.name = r.name;
      if (isWorkspace(r.workspace)) record.workspace = r.workspace;
      await save();
      return ok();
    },
    read: async (r) => {
      if (!Number.isInteger(r.turns)) {
        return refuse("bad_request", "read needs the turn count");
      }
      // Never back: an old page must not unmark a turn that a newer one saw.
      const turns = Math.min(r.turns as number, record.turns);
      record.readTurns = Math.max(record.readTurns, turns);
      await save();
      return ok();
    },
    unread: async () => {
      record.readTurns = Math.min(
        record.readTurns,
        Math.max(0, record.turns - 1),
      );
      await save();
      return ok();
    },
    close: async () => {
      await close("request", "closed on request");
      return ok();
    },
  };

  async function answerLine(line: string): Promise<Answer | Refusal> {
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      return refuse("bad_request", "the request is no JSON");
    }
    const type = isObject(request) ? request.type : undefined;
    const handler =
      typeof type === "string" && Object.hasOwn(REQUESTS, type)
        ? REQUESTS[type]
        : undefined;
    if (!handler) {
      return refuse("unknown_request", `no request ${JSON.stringify(type)}`);
    }
    if (closing && type !== "get") return refuse("closed", "the agent closed");
    return handler(request as Request);
  }

  // The rest of the start runs while the socket answers.
  void (async () => {
    const holder = await conversationHolder(record, env);
    if (holder) {
      throw new Error(
        `the agent "${holder.name}" (${holder.session}:${holder.id}) holds the conversation ${holder.conversation?.value}`,
      );
    }
    const setup = await harnessSetup({
      cwd: record.cwd,
      unitEnv: env,
      profile: record.profile,
      agentEnv: {
        AMA_AGENT: record.id,
        AMA_SESSION: record.session,
        AMA_WORKSPACE: record.workspace.id,
      },
      log,
    });
    const startAdapter = ADAPTERS[record.harness];
    if (!startAdapter)
      throw new Error(`no adapter for the harness ${record.harness}`);
    const from = old
      ? record.conversation && {
          conversation: record.conversation,
          fork: false,
        }
      : (params?.from ?? null);
    log(`starting ${setup.command} ${record.profile.args.join(" ")}`);
    const started = await startAdapter({
      command: setup.command,
      args: record.profile.args,
      cwd: record.cwd,
      env: setup.env,
      from,
      model: record.model,
      effort: record.effort,
      permissionMode: record.permissionMode,
      onEvent,
      log,
    });
    // A close during the start found no adapter to stop.
    if (closing) await started.stop();
    else adapter = started;
  })().catch((err) => close("error", message(err)));

  return {
    done,
    terminate() {
      void systemState(env).then((state) =>
        close(
          state === "stopping" || state === null ? "shutdown" : "signal",
          `SIGTERM while the user's systemd was ${state ?? "not answering"}`,
        ),
      );
    },
  };
}

function newRecord(
  id: string,
  session: string,
  params: StartParams,
  run: RunnerInfo,
): AgentRecord {
  return {
    proto: PROTO,
    rev: 0,
    id,
    session,
    harness: params.harness,
    profile: params.profile,
    cwd: params.cwd,
    name: params.name,
    workspace: params.workspace,
    parent: params.parent,
    createdAt: Date.now(),
    model: params.model,
    effort: params.effort,
    permissionMode: params.permissionMode,
    conversation:
      params.from && !params.from.fork ? params.from.conversation : null,
    activity: "starting",
    requests: [],
    turns: 0,
    readTurns: 0,
    seq: 0,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run,
    closed: null,
  };
}

async function readStart(dir: string): Promise<StartParams> {
  const file = join(dir, "start.json");
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    throw new Error(`no record and no start parameters: ${message(err)}`);
  }
}

/**
 * The open agent of this machine, in any session, whose runner lives and
 * holds the record's conversation, or null.
 */
async function conversationHolder(
  record: AgentRecord,
  env: Env,
): Promise<AgentRecord | null> {
  const own = record.conversation;
  if (!own) return null;
  const root = sessionsDir(env);
  for (const session of await readdir(root).catch(() => [])) {
    const paths = sessionPaths(session, env);
    for (const id of await readdir(paths.agents).catch(() => [])) {
      if (session === record.session && id === record.id) continue;
      const other = await readRecord(join(paths.agents, id)).catch(() => null);
      const theirs = other?.conversation;
      if (!other || other.closed || other.harness !== record.harness) continue;
      if (theirs?.value !== own.value || theirs.configDir !== own.configDir) {
        continue;
      }
      // An open record whose socket refuses belongs to a runner that died.
      // lessismore: a refusal can also be a full backlog of a busy runner, which only the unit's state tells apart. Revisit when the machine commands check units (S1.6).
      if (await accepts(socketFile(paths, id))) return other;
    }
  }
  return null;
}

function accepts(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = createConnection(socket);
    conn.once("connect", () => {
      conn.destroy();
      resolve(true);
    });
    conn.once("error", () => resolve(false));
  });
}

/**
 * What `systemctl --user is-system-running` says, or null when it gives no
 * answer. During a shutdown the user's systemd is "stopping" (E5).
 */
async function systemState(env: Env): Promise<string | null> {
  const systemctl = Bun.which("systemctl", { PATH: env.PATH ?? "" });
  if (!systemctl) return null;
  try {
    const child = Bun.spawn([systemctl, "--user", "is-system-running"], {
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2000,
    });
    // Its exit code is not 0 for most states, so only the text counts.
    const state = (await new Response(child.stdout).text()).trim();
    return state || null;
  } catch {
    return null;
  }
}

function bootId(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isWorkspace(v: unknown): v is WorkspaceRef {
  return (
    isObject(v) &&
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    typeof v.folder === "string"
  );
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
