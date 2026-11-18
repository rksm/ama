// The runner: `ama run <id> --session <session>`. It owns one agent's harness
// process through the harness's adapter, is the only writer of the agent's
// record, and answers requests about the agent on its socket, one at a time.
// It runs as a systemd user unit of its own, and exits when the agent closes,
// so that systemd ends what the harness left in the unit. RUNTIME.org, "The
// runner" and "The runner's requests", is the spec.

import { appendFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { offersChat, type Question } from "../conversation/question.ts";
import type { Answer as QuestionAnswer } from "../server/answer.ts";
import type {
  Adapter,
  AdapterEvent,
  Settings,
  StartAdapter,
} from "./adapter.ts";
import { startClaude } from "./claude.ts";
import { startCodex } from "./codex.ts";
import { harnessSetup } from "./environment.ts";
import { startFake } from "./fake.ts";
import {
  agentDir,
  type Env,
  sessionPaths,
  sessionsDir,
  socketFile,
} from "./paths.ts";
import { startPi } from "./pi.ts";
import {
  type Activity,
  type AgentRecord,
  type Closed,
  type Conversation,
  type Harness,
  isConversation,
  PROTO,
  type Profile,
  type QueuedPrompt,
  type RunnerInfo,
  readRecord,
  shareable,
  type ToolCall,
  type WorkspaceRef,
  writeRecord,
} from "./record.ts";
import { accepts, bootId, runnerLives } from "./units.ts";

const ADAPTERS: { [H in Harness]?: StartAdapter } = {
  claude: startClaude,
  codex: startCodex,
  fake: startFake,
  pi: startPi,
};

/** How long the runner takes a request, and keeps its answer for a repeat. */
const MAX_AGE_MS = 10 * 60_000;

/** How many notes the record keeps. */
const MAX_NOTES = 50;

/**
 * How long the runner waits for the harness to stop or to end a turn, so that
 * a harness that hangs cannot hold the requests behind it, a close too.
 */
const HARNESS_LIMIT_MS = 10_000;

/** The files that `ama agent start` and `ama agent resume` write for the runner. */
export const START = "start.json";
export const RESUME = "resume.json";
/** The runner's log in the agent's folder. */
export const LOG = "runner.log";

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
  // A resume can bring the profile as the caller's config has it now.
  const resume = old ? await readResume(dir) : null;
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
        // This runner's protocol, which a reader checks for Restart.
        proto: PROTO,
        profile: resume?.profile ?? old.profile,
        activity: "starting",
        requests: [],
        // A resumed agent does not send its old queue: the page offers it.
        queue: old.queue.map((prompt) => ({ ...prompt, held: true })),
        seq: old.seq + 1,
        run,
        closed: null,
      }
    : newRecord(id, session, params as StartParams, run);
  const logFile = join(dir, LOG);
  const log = (line: string) =>
    appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);

  let adapter: Adapter | null = null;
  /**
   * Counts the harness's starts. The events of an older harness, such as the
   * exit of the one that a switch stopped, go nowhere.
   */
  let generation = 0;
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
  // A socket that takes connections belongs to a runner that lives, as when
  // `ama run` runs by hand. Only one that refuses is an earlier runner's.
  if (await accepts(socket)) {
    throw new Error(`another runner listens on ${socket}`);
  }
  await rm(socket, { force: true });
  let order: Promise<unknown> = Promise.resolve();
  /**
   * Runs fn after all that came before: the requests, in the order they came,
   * and the sends of the queue. So a request sees the queue as it is.
   */
  function inOrder<T>(fn: () => Promise<T>): Promise<T> {
    const result = order.then(fn);
    order = result.catch(() => {});
    return result;
  }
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
    // A client that ends its side before a whole request, such as a check
    // whether the runner lives, gets no answer. Without this end, the
    // half-open connection would stay for good.
    conn.on("end", () => {
      if (idle.has(conn)) conn.end();
    });
    conn.on("data", (chunk) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) return;
      idle.delete(conn);
      conn.removeAllListeners("data");
      inOrder(() => answerLine(text.slice(0, end)))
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
  // The record holds the profile now, so a later resume without one keeps it.
  await rm(join(dir, RESUME), { force: true });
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
        note(event.text);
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
    pump();
  }

  /**
   * The prompt of the queue to send now, when the agent is idle and nothing
   * waits on Robert. A request that the next prompt ends waits on nothing.
   * A prompt from before this runner stays.
   */
  function nextPrompt(): QueuedPrompt | undefined {
    if (!adapter || closing || record.activity !== "idle") return undefined;
    if (record.requests.some((r) => !r.endsWithPrompt)) return undefined;
    return record.queue.find((prompt) => !prompt.held);
  }

  /**
   * Sends the next prompt of the queue. A prompt that the harness does not
   * take stays in the queue as held, so that the page offers it again, and
   * the next one goes.
   */
  function pump(): void {
    void inOrder(async () => {
      for (let next = nextPrompt(); next; next = nextPrompt()) {
        const failure = await send(next, "prompt");
        if (failure === null) continue;
        next.held = true;
        note(`the prompt ${next.id} was not sent: ${failure}`);
        await saveAndLog();
      }
    });
  }

  /**
   * Hands a queued prompt to the harness, and then takes it out of the
   * queue. Returns why the harness did not take it, or null. A harness that
   * died closes the agent through its exit, which keeps the prompt queued.
   */
  async function send(
    prompt: QueuedPrompt,
    how: "prompt" | "steer",
  ): Promise<string | null> {
    const harness = adapter;
    if (!harness) return null;
    // Before the call, since the turn's end can come before the call returns.
    if (how === "prompt") setActivity("working");
    try {
      await harness[how]({ text: prompt.text, images: prompt.images });
    } catch (err) {
      log(`cannot send the prompt ${prompt.id}: ${message(err)}`);
      if (closing) return null;
      // The harness lives and refused the prompt, so no turn runs for it.
      if (how === "prompt") setActivity("idle");
      return message(err);
    }
    record.queue = record.queue.filter((p) => p !== prompt);
    await saveAndLog();
    return null;
  }

  /**
   * Puts a note into the record and the log. The record keeps the newest
   * notes only, since every write and every watch line carries them all. The
   * caller saves the record.
   */
  function note(text: string): void {
    log(`note: ${text}`);
    record.notes = [...record.notes, { at: Date.now(), text }].slice(
      -MAX_NOTES,
    );
  }

  /** Starts the harness through its adapter, on a new or another conversation. */
  async function startHarness(from: StartParams["from"]): Promise<void> {
    const own = ++generation;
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
    if (!startAdapter) {
      throw new Error(`no adapter for the harness ${record.harness}`);
    }
    log(`starting ${setup.command} ${record.profile.args.join(" ")}`);
    const started = await startAdapter({
      command: setup.command,
      args: record.profile.args,
      cwd: record.cwd,
      env: setup.env,
      dir,
      from,
      model: record.model,
      effort: record.effort,
      permissionMode: record.permissionMode,
      onEvent: (event) => {
        if (own === generation) onEvent(event);
      },
      log,
    });
    // A close or a switch during the start found no adapter to stop.
    if (closing || own !== generation) await started.stop();
    else adapter = started;
  }

  /** Closes the agent once: ends the harness, writes closed, and stops listening. */
  function close(by: Closed["by"], reason: string): Promise<Closed> {
    closing ??= (async () => {
      // Before the stop, which ends the turn.
      const turn = record.activity === "working";
      const call =
        turn && record.requests.length === 0 ? (calls.at(-1) ?? null) : null;
      // After a stop that failed, the runner's exit ends the harness with
      // the unit.
      if (adapter && by !== "exit") {
        await inTime(adapter.stop()).catch((err) =>
          log(`cannot stop the harness: ${message(err)}`),
        );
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
  type Handler = {
    /** The fields that the request takes besides type, id, and at. */
    fields: string[];
    run: (r: Request) => Promise<Answer | Refusal>;
  };
  const ok = (fields: Record<string, unknown> = {}): Answer => ({
    ok: true,
    ...fields,
  });
  function refuse(error: string, text: string): Refusal {
    return { ok: false, error, message: text };
  }

  /**
   * Keeps a request's answer for a repeat, with the next write of the
   * record. A later answer to the same request takes the place of the first.
   */
  function remember(r: Request, answer: Answer | Refusal): void {
    const since = Date.now() - MAX_AGE_MS;
    record.handled = record.handled.filter(
      (h) => h.at >= since && h.id !== r.id,
    );
    record.handled.push({ id: r.id as string, at: r.at as number, answer });
  }

  /**
   * Writes the request's change and its answer in one write. A runner that
   * dies before it ran nothing, and a repeat after it gets the answer.
   */
  async function accept<A extends Answer | Refusal>(
    r: Request,
    answer: A = ok() as A,
  ): Promise<A> {
    remember(r, answer);
    await save();
    return answer;
  }

  /**
   * Why a switch or a rewind cannot run now, or null. Each needs the
   * conversation that it was made for, an idle agent, and an empty queue.
   */
  function refuseChange(r: Request): Refusal | null {
    if (typeof r.conversation !== "string") {
      return refuse("bad_request", `${r.type} needs its conversation`);
    }
    const now = record.conversation?.value;
    if (r.conversation !== now) {
      return refuse("conversation_changed", `the conversation is ${now} now`);
    }
    if (!adapter || record.activity !== "idle") {
      return refuse("busy", `the agent is ${record.activity}`);
    }
    if (record.queue.length > 0) {
      return refuse("queued", "the queue holds a prompt");
    }
    return null;
  }

  // One handler per request. RUNTIME.org, "The runner's requests".
  const REQUESTS: Record<string, Handler> = {
    get: { fields: [], run: async () => ok({ record: shareable(record) }) },
    prompt: {
      fields: ["text", "mode", "images"],
      run: async (r) => {
        const mode = r.mode ?? "queue";
        const images = r.images ?? [];
        if (
          typeof r.text !== "string" ||
          (mode !== "queue" && mode !== "steer") ||
          !isTextList(images)
        ) {
          return refuse(
            "bad_request",
            "a prompt takes a text, the mode queue or steer, and image files",
          );
        }
        const bad = await badImage(images);
        if (bad) return refuse("bad_request", bad);
        const prompt = {
          id: r.id as string,
          text: r.text,
          images,
          held: false,
        };
        record.queue.push(prompt);
        const answer = await accept(r);
        // A prompt that goes to the harness now gets the harness's refusal
        // as its answer. A later one becomes held, with a note.
        const how =
          mode === "steer" && record.activity === "working"
            ? "steer"
            : nextPrompt() === prompt
              ? "prompt"
              : null;
        const failure = how && (await send(prompt, how));
        if (failure) {
          record.queue = record.queue.filter((p) => p !== prompt);
          return accept(
            r,
            refuse("not_sent", `the harness did not take it: ${failure}`),
          );
        }
        pump();
        return answer;
      },
    },
    dequeue: {
      fields: ["prompt"],
      run: async (r) => {
        const prompt = record.queue.find((p) => p.id === r.prompt);
        if (!prompt)
          return refuse("prompt_gone", "no such prompt in the queue");
        record.queue = record.queue.filter((p) => p !== prompt);
        return accept(r, ok({ prompt }));
      },
    },
    interrupt: {
      fields: [],
      run: async (r) => {
        // The queue first, so that the turn's end sends none of its prompts.
        const prompts = record.queue;
        record.queue = [];
        const answer = await accept(r, ok({ prompts }));
        if (adapter && record.activity === "working") {
          await inTime(adapter.interrupt()).catch((err) =>
            log(`cannot interrupt: ${message(err)}`),
          );
        }
        return answer;
      },
    },
    answer: {
      // answers, or chat: true for "Chat about this".
      fields: ["request", "answers", "chat"],
      run: async (r) => {
        const request = record.requests.find((q) => q.id === r.request);
        if (!request) return refuse("request_gone", "the request is gone");
        const answers = r.chat === true ? "chat" : r.answers;
        const questions = request.question.questions;
        if (answers === "chat" ? "answers" in r : "chat" in r) {
          return refuse("bad_request", "answers or chat, not both");
        }
        if (answers === "chat" && !offersChat(request.question)) {
          return refuse("bad_request", "this question offers no chat");
        }
        if (
          answers !== "chat" &&
          (!isAnswers(answers) ||
            answers.length !== questions.length ||
            // The harness waits until it gets an answer that it can take.
            !answers.every((a, i) => answerFits(a, questions[i] as Question)))
        ) {
          return refuse(
            "bad_request",
            "one answer per question, with its options or a text",
          );
        }
        // Out of the record first, so that a second answer finds it gone.
        record.requests = record.requests.filter((q) => q !== request);
        record.seq += 1;
        const answer = await accept(r);
        await adapter
          ?.answer(request.harnessId, answers)
          .catch((err) => log(`cannot answer: ${message(err)}`));
        pump();
        return answer;
      },
    },
    set: {
      fields: ["model", "effort", "permissionMode", "name", "workspace"],
      run: async (r) => {
        const harness: Settings = {};
        for (const key of ["model", "effort", "permissionMode"] as const) {
          if (!(key in r)) continue;
          const value = r[key];
          if (value !== null && typeof value !== "string") {
            return refuse("bad_request", `${key} is no text`);
          }
          harness[key] = value;
        }
        if ("name" in r && (typeof r.name !== "string" || !r.name)) {
          return refuse("bad_request", "the name is empty");
        }
        if ("workspace" in r && !isWorkspace(r.workspace)) {
          return refuse(
            "bad_request",
            "the workspace needs an ID, a name, and a folder",
          );
        }
        if (Object.keys(harness).length > 0) {
          if (!adapter) return refuse("busy", "the harness is starting");
          await adapter.set(harness);
        }
        Object.assign(record, harness);
        if (typeof r.name === "string") record.name = r.name;
        if (isWorkspace(r.workspace)) record.workspace = r.workspace;
        return accept(r);
      },
    },
    read: {
      fields: ["turns"],
      run: async (r) => {
        if (!Number.isInteger(r.turns)) {
          return refuse("bad_request", "read needs the turn count");
        }
        // Never back: an old page must not unmark a turn that a newer one saw.
        const turns = Math.min(r.turns as number, record.turns);
        record.readTurns = Math.max(record.readTurns, turns);
        return accept(r);
      },
    },
    unread: {
      fields: [],
      run: async (r) => {
        record.readTurns = Math.min(
          record.readTurns,
          Math.max(0, record.turns - 1),
        );
        return accept(r);
      },
    },
    switch: {
      fields: ["conversation", "to"],
      run: async (r) => {
        const to = r.to;
        if (!isConversation(to)) {
          return refuse(
            "bad_request",
            "switch needs the conversation to go to",
          );
        }
        const refusal = refuseChange(r);
        if (refusal) return refusal;
        const holder = await conversationHolder(record, to, env);
        if (holder) return refuse("held", heldBy(holder));
        // The harness stops and starts again on the other conversation.
        const old = adapter as Adapter;
        adapter = null;
        generation += 1;
        record.conversation = to;
        // The harness that asked them is gone.
        record.requests = [];
        setActivity("starting");
        const answer = await accept(r);
        void old
          .stop()
          .then(() => startHarness({ conversation: to, fork: false }))
          .catch((err) => close("error", message(err)));
        return answer;
      },
    },
    rewind: {
      fields: ["conversation", "prompt", "files"],
      run: async (r) => {
        if (typeof r.prompt !== "string" || typeof r.files !== "boolean") {
          return refuse("bad_request", "rewind needs a prompt and files");
        }
        const refusal = refuseChange(r);
        if (refusal) return refusal;
        // The harness may refuse, so the answer waits for it.
        await (adapter as Adapter).rewind(r.prompt, r.files);
        return accept(r);
      },
    },
    close: {
      fields: [],
      run: async (r) => {
        // The close's write keeps it.
        remember(r, ok());
        await close("request", "closed on request");
        return ok();
      },
    },
  };

  async function answerLine(line: string): Promise<Answer | Refusal> {
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      return refuse("bad_request", "the request is no JSON");
    }
    if (!isObject(request)) return refuse("bad_request", "no request object");
    const type = request.type;
    const handler =
      typeof type === "string" && Object.hasOwn(REQUESTS, type)
        ? REQUESTS[type]
        : undefined;
    if (!handler) {
      return refuse("unknown_request", `no request ${JSON.stringify(type)}`);
    }
    const unknown = Object.keys(request).find(
      (key) => !["type", "id", "at", ...handler.fields].includes(key),
    );
    if (unknown !== undefined) {
      return refuse("unknown_request", `${type} takes no field ${unknown}`);
    }
    if (type === "get") return handler.run(request);
    // Every other request changes something, so it runs once per ID.
    const { id, at } = request;
    if (typeof id !== "string" || !id || !Number.isInteger(at)) {
      return refuse("bad_request", `${type} needs an ID and its time`);
    }
    if (Date.now() - (at as number) > MAX_AGE_MS) {
      return refuse("too_old", "the request is older than ten minutes");
    }
    const first = record.handled.find((h) => h.id === id);
    if (first) return first.answer as Answer;
    if (closing) return refuse("closed", "the agent closed");
    // A harness that fails a request, such as a rewind, fails its repeat
    // with the same answer, without a second try.
    return handler
      .run(request)
      .catch((err) => accept(request, refuse("failed", message(err))));
  }

  // The rest of the start runs while the socket answers.
  void (async () => {
    const own = record.conversation;
    const holder = own && (await conversationHolder(record, own, env));
    if (holder) throw new Error(heldBy(holder));
    await startHarness(
      old ? own && { conversation: own, fork: false } : (params?.from ?? null),
    );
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

/** The file resume.json in a closed agent's folder, from `ama agent resume`. */
export interface ResumeParams {
  profile: Profile;
}

async function readResume(dir: string): Promise<ResumeParams | null> {
  try {
    return JSON.parse(await readFile(join(dir, RESUME), "utf8"));
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return null;
    throw err;
  }
}

async function readStart(dir: string): Promise<StartParams> {
  const file = join(dir, START);
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    throw new Error(`no record and no start parameters: ${message(err)}`);
  }
}

/**
 * The other open agent of this machine, in any session, whose runner lives
 * and holds the conversation, or null. A conversation that a start names by
 * its ID alone has no config folder yet, so then the IDs alone count.
 */
async function conversationHolder(
  record: AgentRecord,
  own: Conversation,
  env: Env,
): Promise<AgentRecord | null> {
  const root = sessionsDir(env);
  for (const session of await readdir(root).catch(() => [])) {
    const paths = sessionPaths(session, env);
    for (const id of await readdir(paths.agents).catch(() => [])) {
      if (session === record.session && id === record.id) continue;
      const other = await readRecord(join(paths.agents, id)).catch(() => null);
      const theirs = other?.conversation;
      if (!other || other.closed || other.harness !== record.harness) continue;
      if (theirs?.value !== own.value) continue;
      if (
        theirs.configDir &&
        own.configDir &&
        theirs.configDir !== own.configDir
      ) {
        continue;
      }
      if (await runnerLives(session, id, env)) return other;
    }
  }
  return null;
}

const heldBy = (holder: AgentRecord) =>
  `the agent "${holder.name}" (${holder.session}:${holder.id}) holds the conversation ${holder.conversation?.value}`;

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

/** The harness's call, or a failure after HARNESS_LIMIT_MS. */
function inTime(call: Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("the harness gave no answer in 10 s")),
      HARNESS_LIMIT_MS,
    );
    call.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Why the runner cannot hand these images to a harness, or null. Each must
 * be the absolute path of an image file on this machine, since the harness
 * runs in another folder than the caller. The harness may still refuse its
 * type or its content.
 */
async function badImage(images: string[]): Promise<string | null> {
  for (const image of images) {
    if (!isAbsolute(image)) return `the image ${image} is no absolute path`;
    const file = await stat(image).catch(() => null);
    if (!file?.isFile()) return `the image ${image} is no file`;
    if (!Bun.file(image).type.startsWith("image/")) {
      return `the file ${image} is no image`;
    }
  }
  return null;
}

const isTextList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((item) => typeof item === "string");

function isAnswers(v: unknown): v is QuestionAnswer[] {
  return (
    Array.isArray(v) &&
    v.every(
      (a) =>
        isObject(a) &&
        typeof a.text === "string" &&
        Array.isArray(a.picks) &&
        a.picks.every(Number.isInteger),
    )
  );
}

/** Whether the answer picks only the question's options, and gives one. */
function answerFits(answer: QuestionAnswer, question: Question): boolean {
  return (
    answer.picks.every((p) => p >= 0 && p < question.options.length) &&
    (answer.text === "" || question.other) &&
    answer.picks.length + (answer.text ? 1 : 0) > 0
  );
}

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
