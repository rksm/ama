// The runner's code runs here in the test process, with its own state and
// runtime folders, stand-ins for direnv and systemctl, and no systemd unit.

import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeEntries, branchEntries } from "../conversation/chain.ts";
import {
  MARKER_ID,
  MERGE_ID,
  mergeMarkerText,
  newMergeId,
} from "../conversation/marker.ts";
import { nextReply, type Streamed } from "../page/streamed.ts";
import { FAKE_HARNESS } from "./fake.ts";
import { notify, rpc } from "./fixtures/codex.ts";
import {
  claudeTranscript,
  claudeFake as fakeProfile,
} from "./fixtures/switch.ts";
import { fakeTools, type Tools } from "./fixtures/tools.ts";
import { type HolderLink, holderHere, startsOtherwise } from "./held.ts";
import {
  agentDir,
  type Env,
  type SessionPaths,
  sessionPaths,
  socketFile,
} from "./paths.ts";
import {
  type AgentRecord,
  type Conversation,
  PROTO,
  type QueuedPrompt,
  readRecord,
  writeRecord,
} from "./record.ts";
import {
  LOG,
  type ReplyLine,
  type Runner,
  replyPart,
  type StartParams,
  startRunner,
} from "./runner.ts";

let root: string;
let count = 0;
const runners: Runner[] = [];
const servers: Server[] = [];
/** The runners that run as processes of their own. */
const processes: Bun.Subprocess[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-runner-"));
});
afterEach(async () => {
  for (const runner of runners.splice(0)) {
    runner.terminate();
    await runner.done;
  }
  for (const server of servers.splice(0)) server.close();
  for (const child of processes.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  await rm(root, { recursive: true });
});

interface TestAgent {
  id: string;
  session: string;
  env: Env;
  paths: SessionPaths;
  dir: string;
  socket: string;
}

/** Writes the start parameters of a new agent in a session of its own. */
async function newAgent(
  params: Partial<StartParams> = {},
  tools: Tools = {},
): Promise<TestAgent> {
  const session = `ama-test-${process.pid}-${++count}`;
  const id = `a${count}`;
  const folder = join(root, "folder");
  await mkdir(folder, { recursive: true });
  const env = {
    PATH: await fakeTools(root, tools),
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
    // Not Robert's: configFile reads the process's home, not HOME.
    AMA_CONFIG: join(root, "config.yaml"),
    HOME: root,
  };
  const paths = sessionPaths(session, env);
  const dir = agentDir(paths, id);
  await mkdir(dir, { recursive: true });
  const start: StartParams = {
    harness: "fake",
    profile: {
      name: "fake",
      command: process.execPath,
      args: [FAKE_HARNESS],
      env: {},
    },
    cwd: folder,
    name: `agent ${id}`,
    workspace: { id: "w1", name: "tests", folder },
    parent: null,
    model: "fake-1",
    effort: "low",
    permissionMode: "default",
    from: null,
    ...params,
  };
  await writeFile(join(dir, "start.json"), JSON.stringify(start));
  return { id, session, env, paths, dir, socket: socketFile(paths, id) };
}

async function run(agent: TestAgent): Promise<Runner> {
  const runner = await startRunner(agent.id, agent.session, agent.env);
  runners.push(runner);
  return runner;
}

type Reply = Record<string, unknown> & {
  ok: boolean;
  error?: string;
  record?: AgentRecord;
  commands?: { name: string; description: string }[];
  sessions?: {
    id: string;
    cwd: string | null;
    title: string | null;
    updatedAt: number;
  }[];
  prompt?: QueuedPrompt;
  queued?: { id: string; rev: number };
  prompts?: QueuedPrompt[];
  failed?: { id: string; error: string }[];
  result?: unknown;
  answer?: string;
  message?: string;
  supported?: boolean;
  servers?: unknown[];
  loginId?: string;
  authUrl?: string;
  state?: string;
};

/**
 * Sends one request to the runner's socket and returns its answer. A request
 * other than get or commands gets a new ID and the time, unless it names them.
 */
function call(
  agent: TestAgent,
  request: { type: string } & Record<string, unknown>,
): Promise<Reply> {
  const line =
    request.type === "get" ||
    request.type === "commands" ||
    request.type === "sessions"
      ? request
      : { id: crypto.randomUUID(), at: Date.now(), ...request };
  return new Promise((resolve, reject) => {
    const conn = createConnection(agent.socket);
    let text = "";
    conn.setEncoding("utf8");
    // Ends its side after the request, as a CLI's stdin does.
    conn.on("connect", () => conn.end(`${JSON.stringify(line)}\n`));
    conn.on("data", (chunk) => {
      text += chunk;
    });
    // A runner that dies resets the connection on Linux, and ends it on macOS.
    conn.on("end", () =>
      text ? resolve(JSON.parse(text)) : reject(new Error("no answer")),
    );
    conn.on("error", reject);
  });
}

/** Waits until the record on disk fits. */
async function until(
  agent: TestAgent,
  fits: (record: AgentRecord) => boolean,
): Promise<AgentRecord> {
  for (let i = 0; i < 500; i++) {
    const record = await readRecord(agent.dir);
    if (record && fits(record)) return record;
    await Bun.sleep(10);
  }
  throw new Error(
    `the record never fit: ${await readFile(join(agent.dir, "agent.json"), "utf8")}`,
  );
}

/**
 * Checks that no turn ran after the record showed `turns`: a plain prompt
 * sent now must run as the very next turn. A sleep would pass also when the
 * unwanted turn came after it.
 */
async function nextTurnIsOurs(
  agent: TestAgent,
  turns: number,
): Promise<AgentRecord> {
  await call(agent, { type: "prompt", text: "ours" });
  const after = await until(
    agent,
    (r) =>
      r.turns > turns &&
      r.activity === "idle" &&
      r.queue.every((prompt) => prompt.held),
  );
  expect(after.turns).toBe(turns + 1);
  return after;
}

test("a start that fails closes the agent with the reason", async () => {
  const agent = await newAgent({
    profile: { name: "gone", command: "no-such-harness", args: [], env: {} },
  });
  const runner = await run(agent);
  const closed = await runner.done;
  const reason = `no-such-harness is not in the PATH: ${agent.env.PATH}`;
  expect(closed).toMatchObject({
    by: "error",
    reason,
    turn: false,
    call: null,
  });
  const record = await until(agent, (r) => r.closed !== null);
  expect(record.activity).toBe("closed");
  expect(record.run?.pid).toBe(process.pid);
  expect(await Bun.file(agent.socket).exists()).toBe(false);
  const log = await readFile(join(agent.dir, "runner.log"), "utf8");
  expect(log).toContain(`closed by error: ${reason}`);
});

test("a connection that ends before a request gets closed", async () => {
  const agent = await newAgent();
  await run(agent);
  await until(agent, (r) => r.activity === "idle");
  // As a check whether the runner lives: connect and end. The runner must
  // end its side too, or each check leaves a connection open in it.
  await new Promise<void>((resolve, reject) => {
    const conn = createConnection(agent.socket);
    conn.on("connect", () => conn.end());
    conn.on("close", () => resolve());
    conn.on("error", reject);
  });
});

test("a second runner of a live agent does not start", async () => {
  const { agent } = await idleAgent();
  await expect(startRunner(agent.id, agent.session, agent.env)).rejects.toThrow(
    "another runner listens",
  );
  expect((await call(agent, { type: "get" })).record?.activity).toBe("idle");
});

test("an .envrc that is not allowed fails the start", async () => {
  const agent = await newAgent({}, { envrc: { allowed: 1 } });
  const closed = await (await run(agent)).done;
  expect(closed.reason).toContain("the folder's .envrc is not allowed");
});

test("an agent without a record and start parameters does not run", async () => {
  const agent = await newAgent();
  await rm(join(agent.dir, "start.json"));
  await expect(startRunner(agent.id, agent.session, agent.env)).rejects.toThrow(
    "no record and no start parameters",
  );
});

test("a conversation that another live agent holds refuses the start", async () => {
  const conversation = {
    source: "ama:fake",
    agent: "fake",
    kind: "id" as const,
    value: "c1",
    configDir: "",
  };
  // Another session's agent holds it: its record is open, and its socket
  // takes connections.
  const holder = await newAgent({ from: { conversation, fork: false } });
  const record = JSON.parse(
    await readFile(join(holder.dir, "start.json"), "utf8"),
  );
  await writeFile(
    join(holder.dir, "agent.json"),
    JSON.stringify({
      ...record,
      proto: 1,
      rev: 1,
      id: holder.id,
      session: holder.session,
      createdAt: 0,
      // The holder's adapter named the config folder. A start by the ID
      // alone, as `ama agent start --continue` makes it, knows none.
      conversation: { ...conversation, configDir: "/config" },
      activity: "idle",
      requests: [],
      turns: 0,
      readTurns: 0,
      seq: 0,
      queue: [],
      handled: [],
      context: null,
      notes: [],
      run: null,
      closed: null,
    }),
  );
  await mkdir(holder.paths.sockets, { recursive: true });
  const server = createServer(() => {}).listen(holder.socket);
  servers.push(server);
  await new Promise((resolve) => server.once("listening", resolve));

  const agent = await newAgent({ from: { conversation, fork: false } });
  const closed = await (await run(agent)).done;
  expect(closed.reason).toBe(
    `the agent "agent ${holder.id}" (${holder.session}:${holder.id}) holds the conversation c1`,
  );

  // Once the holder's runner is gone, the conversation is free.
  server.close();
  const again = await newAgent({ from: { conversation, fork: false } });
  await run(again);
  const started = await until(again, (r) => r.activity === "idle");
  expect(started.conversation?.value).toBe("c1");
});

/** Starts a fake agent and waits until it is idle. */
async function idleAgent(
  params: Partial<StartParams> = {},
  tools: Tools = {},
): Promise<{ agent: TestAgent; runner: Runner; record: AgentRecord }> {
  const agent = await newAgent(params, tools);
  const runner = await run(agent);
  const record = await until(agent, (r) => r.activity === "idle");
  return { agent, runner, record };
}

test("a fake agent starts, takes a prompt, and ends its turn", async () => {
  const { agent, record } = await idleAgent();
  expect(record).toMatchObject({
    id: agent.id,
    session: agent.session,
    harness: "fake",
    model: "fake-1",
    turns: 0,
    closed: null,
    conversation: { source: "ama:fake", agent: "fake", kind: "id" },
  });
  expect(record.run?.startedAt).toBeGreaterThan(0);
  expect((await call(agent, { type: "get" })).record?.id).toBe(agent.id);

  expect(await call(agent, { type: "prompt", text: "work 100" })).toEqual({
    ok: true,
  });
  const working = await call(agent, { type: "get" });
  expect(working.record?.activity).toBe("working");
  const done = await until(agent, (r) => r.turns === 1);
  expect(done.activity).toBe("idle");
  expect(done.context).toEqual({ tokens: 1000, window: 200000 });
  expect(done.cache).toEqual({
    at: expect.any(Number),
    prompt: 1000,
    read: 0,
    life: 3600,
  });
  // starting → idle → working → idle, each a change of the activity.
  expect(done.seq).toBe(record.seq + 2);
  expect(await call(agent, { type: "nope" })).toMatchObject({
    ok: false,
    error: "unknown_request",
  });
});

test("the read mark moves forward, and unread marks the last turn", async () => {
  const { agent } = await idleAgent();
  for (const n of [1, 2]) {
    await call(agent, { type: "prompt", text: `turn ${n}` });
    await until(agent, (r) => r.turns === n);
  }
  const readTurns = async () =>
    (await call(agent, { type: "get" })).record?.readTurns;
  await call(agent, { type: "read", turns: 2 });
  expect(await readTurns()).toBe(2);
  // An old page's read moves nothing back, and no read passes the turns.
  await call(agent, { type: "read", turns: 1 });
  expect(await readTurns()).toBe(2);
  await call(agent, { type: "unread" });
  expect(await readTurns()).toBe(1);
  await call(agent, { type: "read", turns: 9 });
  expect(await readTurns()).toBe(2);
});

test("a side question gets the harness's answer during a turn, and changes nothing", async () => {
  const { agent } = await idleAgent();
  await call(agent, { type: "prompt", text: "work 2000" });
  await until(agent, (r) => r.activity === "working");
  const history = [{ question: "first?", response: "one" }];
  expect(
    await call(agent, { type: "side", question: "second?", history }),
  ).toEqual({ ok: true, answer: "Side answer 2: second?" });
  // The turn runs on, and the queue holds no prompt.
  const record = (await call(agent, { type: "get" })).record;
  expect(record).toMatchObject({ activity: "working", turns: 0, queue: [] });
  expect(
    await call(agent, { type: "side", question: " ", history: [] }),
  ).toMatchObject({ ok: false, error: "bad_request" });
  expect(
    await call(agent, { type: "side", question: "q", history: [{}] }),
  ).toMatchObject({ ok: false, error: "bad_request" });
});

test("set changes the settings, the name, and the workspace", async () => {
  const { agent } = await idleAgent();
  const workspace = { id: "w2", name: "other", folder: "/tmp" };
  expect(
    await call(agent, {
      type: "set",
      model: "fake-2",
      effort: null,
      name: "renamed",
      workspace,
    }),
  ).toEqual({ ok: true });
  const { record } = await call(agent, { type: "get" });
  expect(record).toMatchObject({
    model: "fake-2",
    effort: null,
    permissionMode: "default",
    name: "renamed",
    workspace,
  });
  expect(await call(agent, { type: "set", colour: "red" })).toMatchObject({
    ok: false,
    error: "unknown_request",
  });
});

test("each kind of request reaches the record and leaves it", async () => {
  const { agent } = await idleAgent();
  for (const kind of ["choice", "permission", "plan", "form"]) {
    const before = await until(agent, (r) => r.activity === "idle");
    await call(agent, { type: "prompt", text: `ask ${kind}` });
    const asking = await until(agent, (r) => r.requests.length === 1);
    const request = asking.requests[0];
    expect(request?.kind).toBe(kind as never);
    // The fake's permission asks about a Bash call, as Claude's does.
    const tool = kind === "permission" ? "Bash" : kind;
    expect(request?.question).toMatchObject({ agent: "fake", tool });
    expect(request?.question.questions.length).toBeGreaterThan(0);
    // The fake takes the request back when its turn stops.
    await call(agent, { type: "interrupt" });
    const after = await until(
      agent,
      (r) => r.requests.length === 0 && r.turns === before.turns + 1,
    );
    // working, the request, its end, and the turn's end.
    expect(after.seq).toBe(before.seq + 4);
  }
});

test("an answer to a form fills its required fields with values of their types", async () => {
  const { agent } = await idleAgent();
  await call(agent, { type: "prompt", text: "ask form" });
  const asking = await until(agent, (r) => r.requests.length === 1);
  const request = asking.requests[0]?.id;
  const none = { picks: [], text: "" };
  // The fake's form: name and count are required, count is a number.
  const answer = (count: string) =>
    call(agent, {
      type: "answer",
      request,
      answers: [
        { picks: [], text: "Robert" },
        { picks: [], text: count },
        none,
        none,
        none,
      ],
    });
  expect(await answer("")).toMatchObject({ ok: false, error: "bad_request" });
  expect(await answer("two")).toMatchObject({
    ok: false,
    error: "bad_request",
  });
  expect(await answer("2")).toEqual({ ok: true });
  await until(agent, (r) => r.requests.length === 0);
});

/**
 * The start parameters of an agent on recorded Codex connections, one for
 * each start of Codex.
 */
function codexReplay(...recordings: string[]): Partial<StartParams> {
  return {
    harness: "codex",
    profile: {
      name: "codex",
      command: process.execPath,
      args: [
        new URL("codex-replay.ts", import.meta.url).pathname,
        ...recordings.map((name) =>
          name.startsWith("/")
            ? name
            : new URL(`fixtures/codex/${name}.jsonl`, import.meta.url).pathname,
        ),
      ],
      env: {},
    },
    model: null,
    effort: null,
    permissionMode: "plan",
  };
}

test("a prompt that is no answer ends a Codex plan, and does not wait for it", async () => {
  const { agent } = await idleAgent(codexReplay("plan-text"));
  await call(agent, { type: "prompt", text: "Plan how to create plan.txt" });
  const planned = await until(
    agent,
    (r) => r.turns === 1 && r.requests.length === 1,
  );
  expect(planned.activity).toBe("idle");
  expect(planned.requests[0]?.kind).toBe("plan");
  // A steer on an idle agent starts a turn too, and the plan goes.
  await call(agent, { type: "prompt", mode: "steer", text: "Never mind" });
  const next = await until(agent, (r) => r.turns === 2);
  expect(next.queue).toEqual([]);
  expect(next.requests.map((r) => r.id)).not.toContain(planned.requests[0]?.id);
});

test("a switch drops the requests of the harness that it stops", async () => {
  const { agent } = await idleAgent(codexReplay("plan-mode", "resume-thread"));
  await call(agent, { type: "prompt", text: "Plan how to create plan.txt" });
  const planned = await until(
    agent,
    (r) => r.turns === 1 && r.requests.length === 1,
  );
  const conversation = planned.conversation;
  expect(
    await call(agent, {
      type: "switch",
      conversation: conversation?.value,
      to: conversation,
    }),
  ).toEqual({ ok: true });
  const switched = await until(agent, (r) => r.activity === "idle");
  expect(switched.requests).toEqual([]);
});

test("a request of an unknown kind is declined with a note", async () => {
  const { agent } = await idleAgent();
  await call(agent, { type: "prompt", text: "ask telepathy" });
  const record = await until(agent, (r) => r.turns === 1);
  expect(record.requests).toEqual([]);
  expect(record.notes.map((n) => n.text)).toEqual([
    "declined a request of the kind telepathy, which no form shows",
  ]);
});

test("a request that the harness fails gets the same answer when it comes again", async () => {
  const { agent, record } = await idleAgent();
  const rewind = {
    type: "rewind",
    id: "r1",
    conversation: record.conversation?.value,
    prompt: "p1",
    files: true,
  };
  const first = await call(agent, rewind);
  expect(first).toMatchObject({
    ok: false,
    error: "failed",
    message: "the fake harness restores no files",
  });
  expect((await readRecord(agent.dir))?.handled.map((h) => h.id)).toContain(
    "r1",
  );
  expect(await call(agent, rewind)).toEqual(first);
});

test("the record keeps the newest 50 notes", async () => {
  const { agent } = await idleAgent();
  const asks = Array.from({ length: 55 }, (_, i) => `ask kind${i}`);
  await call(agent, { type: "prompt", text: asks.join("; ") });
  const record = await until(agent, (r) => r.turns === 1);
  expect(record.notes).toHaveLength(50);
  expect(record.notes.at(-1)?.text).toContain("kind54");
});

test("the agent closes when its harness ends, with the code or signal", async () => {
  const { agent, runner } = await idleAgent();
  await call(agent, { type: "prompt", text: "exit 3" });
  expect(await runner.done).toMatchObject({
    by: "exit",
    reason: "the harness exited with code 3",
    turn: true,
    call: null,
  });
  expect(await Bun.file(agent.socket).exists()).toBe(false);

  const killed = await idleAgent();
  await call(killed.agent, { type: "prompt", text: "exit KILL" });
  expect((await killed.runner.done).reason).toBe(
    "the harness ended by the signal SIGKILL",
  );

  // A death in a tool call names the call, which the transcript can miss.
  const inCall = await idleAgent();
  await call(inCall.agent, { type: "prompt", text: "exit KILL make deploy" });
  expect(await inCall.runner.done).toMatchObject({
    by: "exit",
    turn: true,
    call: { tool: "Bash", title: "make deploy", harnessId: "fake-1" },
  });
});

test("a close names the turn and the tool call that ran", async () => {
  const { agent, runner } = await idleAgent();
  await call(agent, { type: "prompt", text: "work 1000; work 1000" });
  const log = join(agent.dir, "runner.log");
  for (
    let i = 0;
    !(await readFile(log, "utf8")).includes("fake-1 starts");
    i++
  ) {
    if (i > 500) throw new Error("the call never started");
    await Bun.sleep(10);
  }
  expect(await call(agent, { type: "close" })).toEqual({ ok: true });
  const closed = await runner.done;
  expect(closed).toMatchObject({
    by: "request",
    turn: true,
    call: { tool: "Bash", title: "sleep 1000", harnessId: "fake-1" },
  });
  const record = await until(agent, (r) => r.closed !== null);
  expect(record.activity).toBe("closed");
  expect(record.closed).toEqual(closed);
  // A runner that closed takes no more requests.
  await expect(call(agent, { type: "get" })).rejects.toThrow();
});

test("a call that waits on Robert is no call that ran", async () => {
  const { agent, runner } = await idleAgent();
  await call(agent, { type: "prompt", text: "ask permission" });
  await until(agent, (r) => r.requests.length === 1);
  await call(agent, { type: "close" });
  expect(await runner.done).toMatchObject({ turn: true, call: null });
  expect((await until(agent, (r) => r.closed !== null)).requests).toEqual([]);
});

test("SIGTERM closes with shutdown while systemd stops, else with signal", async () => {
  for (const [systemState, by] of [
    ["stopping", "shutdown"],
    ["running", "signal"],
    [undefined, "shutdown"],
  ] as const) {
    const { agent, runner } = await idleAgent({}, { systemState });
    runner.terminate();
    const closed = await runner.done;
    // On macOS, every SIGTERM counts as a shutdown (terminatedBy in units.ts).
    const shown = process.platform === "darwin" ? "shutdown" : by;
    expect(closed.by).toBe(shown);
    expect(closed.turn).toBe(false);
    await rm(join(root, "bin"), { recursive: true });
    expect((await readRecord(agent.dir))?.closed?.by).toBe(shown);
  }
});

test("a harness exit while systemd stops counts as shutdown, not exit", async () => {
  for (const [systemState, by] of [
    ["stopping", "shutdown"],
    ["running", "exit"],
    [undefined, "exit"],
  ] as const) {
    const { agent, runner } = await idleAgent({}, { systemState });
    await call(agent, { type: "prompt", text: "exit 0" });
    const closed = await runner.done;
    // On macOS, shuttingDown only sees kern.willshutdown=1, not fake systemctl.
    const shown = process.platform === "darwin" ? "exit" : by;
    expect(closed.by).toBe(shown);
    if (shown === "shutdown") {
      expect(closed.reason).toContain("the harness exited with code 0");
      expect(closed.reason).toContain("stopping");
    }
    await rm(join(root, "bin"), { recursive: true });
    expect((await readRecord(agent.dir))?.closed?.by).toBe(shown);
  }
});

test("SIGTERM claims close before a racing harness exit", async () => {
  const { agent, runner } = await idleAgent({}, { systemState: "stopping" });
  runner.terminate();
  void call(agent, { type: "prompt", text: "exit 0" }).catch(() => {});
  const closed = await runner.done;
  expect(closed.by).toBe("shutdown");
  await rm(join(root, "bin"), { recursive: true });
  expect((await readRecord(agent.dir))?.closed?.by).toBe("shutdown");
});

test("a resume reopens the record on the same conversation", async () => {
  const { agent, runner, record } = await idleAgent();
  await call(agent, { type: "prompt", text: "hi" });
  const done = await until(agent, (r) => r.turns === 1);
  await call(agent, { type: "close" });
  await runner.done;
  // The agent did nothing, so its close counts as no change.
  expect((await readRecord(agent.dir))?.seq).toBe(done.seq);
  // As if an older runner had written it.
  const file = join(agent.dir, "agent.json");
  const closed = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...closed, proto: 0 }));

  const resumed = await run(agent);
  const reopened = await until(
    agent,
    (r) => r.activity === "idle" && r.closed === null,
  );
  expect(reopened.proto).toBe(PROTO);
  expect(reopened.conversation).toEqual(record.conversation);
  expect(reopened.turns).toBe(1);
  // Neither does its resume, but its next turn does.
  expect(reopened.seq).toBe(done.seq);
  await call(agent, { type: "prompt", text: "hi" });
  expect((await until(agent, (r) => r.turns === 2)).seq).toBe(done.seq + 2);
  expect(reopened.createdAt).toBe(record.createdAt);
  expect(reopened.run?.startedAt).toBeGreaterThanOrEqual(
    record.run?.startedAt ?? 0,
  );
  const log = await readFile(join(agent.dir, "runner.log"), "utf8");
  expect(log).toContain("resumes the agent");
  resumed.terminate();
  await resumed.done;
});

test("a close that cuts a turn counts once, and so does the resume of a runner that died in one", async () => {
  const { agent, runner } = await idleAgent();
  await call(agent, { type: "prompt", text: "work 20000" });
  const working = await until(agent, (r) => r.activity === "working");
  await call(agent, { type: "close" });
  await runner.done;
  expect((await readRecord(agent.dir))?.seq).toBe(working.seq + 1);
  // The resume after that close counts nothing.
  const resumed = await run(agent);
  const reopened = await until(
    agent,
    (r) => r.activity === "idle" && r.closed === null,
  );
  expect(reopened.seq).toBe(working.seq + 1);
  resumed.terminate();
  await resumed.done;

  // A runner that died in a turn wrote no close, so its resume counts.
  const file = join(agent.dir, "agent.json");
  const last = JSON.parse(await readFile(file, "utf8"));
  expect(last.seq).toBe(working.seq + 1);
  await writeFile(
    file,
    JSON.stringify({ ...last, activity: "working", closed: null }),
  );
  const again = await run(agent);
  const back = await until(agent, (r) => r.activity === "idle");
  expect(back.seq).toBe(last.seq + 1);
  again.terminate();
  await again.done;
});

test("a fork starts a new conversation, also while the old one runs", async () => {
  const { record } = await idleAgent();
  const conversation = record.conversation;
  if (!conversation) throw new Error("no conversation");
  const fork = await idleAgent({ from: { conversation, fork: true } });
  expect(fork.record.conversation?.value).not.toBe(conversation.value);
  const twin = await newAgent({ from: { conversation, fork: false } });
  expect((await (await run(twin)).done).reason).toContain(
    "holds the conversation",
  );
});

test("a branch of its parent's whole conversation starts with the parent's last model call", async () => {
  const { agent: parent, record } = await idleAgent();
  const conversation = record.conversation;
  if (!conversation) throw new Error("no conversation");
  await call(parent, { type: "prompt", text: "hi" });
  const done = await until(parent, (r) => r.turns === 1);
  const branch = async (
    cut?: { last: string; next: string },
    model = "fake-1",
    parent: AgentRecord = done,
  ) => {
    const agent = await newAgent({
      model,
      from: { conversation, fork: true, ...(cut && { cut }) },
      branch: { parent: "p1", turns: 1 },
    });
    // Each test agent has a session of its own, so the parent moves into
    // the branch's.
    await mkdir(agentDir(agent.paths, "p1"), { recursive: true });
    await writeRecord(agentDir(agent.paths, "p1"), { ...parent, id: "p1" });
    await run(agent);
    return until(agent, (r) => r.activity === "idle");
  };
  expect((await branch()).cache).toEqual(done.cache);
  // A branch at an earlier turn has no call of its own yet.
  expect((await branch({ last: "x", next: "y" })).cache).toBeUndefined();
  // Another model has no cache of the parent's.
  expect((await branch(undefined, "fake-2")).cache).toBeUndefined();
  // A rewind that no turn followed yet cuts the copy before the parent's last call.
  const rewound = {
    ...done,
    conversation: done.conversation && {
      ...done.conversation,
      rewind: { prompt: "hi", bytes: 10 },
    },
  };
  expect((await branch(undefined, "fake-1", rewound)).cache).toBeUndefined();
});

/** The texts of the queue's prompts. */
async function queueOf(agent: TestAgent): Promise<string[]> {
  const { record } = await call(agent, { type: "get" });
  return (record?.queue ?? []).map((prompt) => prompt.text);
}

test("queued prompts run together in the next turn, and a steer joins the running turn", async () => {
  const agent = await newAgent();
  await run(agent);
  // Sent while the harness may still start: it waits, and runs once idle.
  // Its turn waits on a request, so it runs until the answer.
  await call(agent, { type: "prompt", text: "ask choice" });
  const asking = await until(agent, (r) => r.requests.length === 1);
  await call(agent, { type: "prompt", text: "work 10" });
  await call(agent, { type: "prompt", mode: "queue", text: "hi" });
  expect(await queueOf(agent)).toEqual(["work 10", "hi"]);
  // The steer goes into the running turn at once, past the queue.
  await call(agent, { type: "prompt", mode: "steer", text: "work 10" });
  expect(await queueOf(agent)).toEqual(["work 10", "hi"]);
  await call(agent, {
    type: "answer",
    request: asking.requests[0]?.id,
    answers: [{ picks: [0], text: "" }],
  });
  // The two queued prompts run as one turn after the asking one.
  const done = await until(agent, (r) => r.turns === 2);
  expect(done.queue).toEqual([]);
  await nextTurnIsOurs(agent, 2);
  // A steer to an idle agent starts a turn.
  await call(agent, { type: "prompt", mode: "steer", text: "hi" });
  await until(agent, (r) => r.turns === 4);
  expect(
    await call(agent, { type: "prompt", mode: "later", text: "hi" }),
  ).toMatchObject({ ok: false, error: "bad_request" });
});

test("the queue's plain prompts go as one, Robert's first and each agent's message under its sender", async () => {
  const { agent } = await idleAgent();
  const hold = join(root, "release-batch");
  await call(agent, { type: "prompt", text: `hold ${hold}` });
  await until(agent, (r) => r.activity === "working");
  await call(agent, { type: "prompt", text: "status", from: "cc-flow" });
  await call(agent, { type: "prompt", text: "mine" });
  // A command goes alone, unsigned, and splits the queue.
  await call(agent, { type: "prompt", text: "/compact", from: "cc-flow" });
  await call(agent, { type: "prompt", text: "later" });
  expect(
    await call(agent, { type: "prompt", text: "x", from: "Not An ID" }),
  ).toMatchObject({ ok: false, error: "bad_request" });
  const { record } = await call(agent, { type: "get" });
  expect(record?.queue[0]?.from).toEqual({
    agent: "cc-flow",
    at: expect.any(Number),
  });
  await writeFile(hold, "go");
  // The held turn, the two prompts, the command, and the last prompt.
  await until(agent, (r) => r.turns === 4 && r.activity === "idle");
  const log = await readFile(join(agent.dir, LOG), "utf8");
  const order = ["got: mine", "From [cc-flow](ama:cc-flow), sent ", "status"];
  order.push("got: /compact", "got: later");
  const at = order.map((text) => log.indexOf(text));
  expect(at.every((i) => i !== -1)).toBe(true);
  expect(at).toEqual(at.toSorted((a, b) => a - b));
});

test("an idle agent holds agents' messages for config.yaml's message-hold, and Robert's prompt or a steer ends the hold", async () => {
  const config = join(root, "config.yaml");
  await writeFile(config, "message-hold: 3\n");
  const { agent } = await idleAgent();
  // Both wait, and then start one turn together.
  const one = await call(agent, { type: "prompt", text: "one", from: "a" });
  expect(one.queued).toBeDefined();
  await call(agent, { type: "prompt", text: "two", from: "b" });
  await until(agent, (r) => r.turns === 1 && r.activity === "idle");
  expect(await readFile(join(agent.dir, LOG), "utf8")).toContain(
    "2 messages from other agents waited in your queue:",
  );
  // Robert's prompt, and a sender's --steer, go at once and take the
  // waiting message along.
  await writeFile(config, "message-hold: 600\n");
  await call(agent, { type: "prompt", text: "three", from: "a" });
  await call(agent, { type: "prompt", text: "mine" });
  await until(agent, (r) => r.turns === 2 && r.activity === "idle");
  await call(agent, { type: "prompt", text: "four", from: "a" });
  await call(agent, { type: "prompt", text: "five", from: "b", mode: "steer" });
  const done = await until(
    agent,
    (r) => r.turns === 3 && r.activity === "idle",
  );
  expect(done.queue).toEqual([]);
}, 30_000);

test("dequeue takes a prompt out of the queue", async () => {
  const { agent } = await idleAgent();
  expect(await call(agent, { type: "prompt", text: "work 300" })).toEqual({
    ok: true,
  });
  // A prompt that waits in the queue answers its ID there, and the write
  // of the record from which on the queue holds it.
  const queued = await call(agent, { type: "prompt", id: "q1", text: "hi" });
  expect(queued).toEqual({
    ok: true,
    queued: { id: "q1", rev: expect.any(Number) },
  });
  const { record } = await call(agent, { type: "get" });
  expect(record?.queue.map((p) => p.id)).toEqual(["q1"]);
  expect(record?.rev).toBeGreaterThanOrEqual(queued.queued?.rev ?? Infinity);
  expect(await call(agent, { type: "dequeue", prompt: "q1" })).toEqual({
    ok: true,
    prompt: { id: "q1", text: "hi", images: [], held: false },
  });
  expect(await call(agent, { type: "dequeue", prompt: "q1" })).toMatchObject({
    ok: false,
    error: "prompt_gone",
  });
  await until(agent, (r) => r.turns === 1);
  await nextTurnIsOurs(agent, 1);
});

test("steer-queue sends all non-held queued prompts into the running turn in order", async () => {
  const { agent } = await idleAgent();
  const png = join(root, "a.png");
  const hold = join(root, "release");
  await writeFile(png, "png");
  // Empty queue refuses with prompt_gone.
  expect(await call(agent, { type: "steer-queue" })).toMatchObject({
    ok: false,
    error: "prompt_gone",
  });
  await call(agent, { type: "prompt", text: `hold ${hold}` });
  await until(agent, (r) => r.activity === "working");
  await call(agent, { type: "prompt", id: "q1", text: "first", images: [png] });
  await call(agent, { type: "prompt", id: "q2", text: "second" });
  expect(await queueOf(agent)).toEqual(["first", "second"]);
  const req = { type: "steer-queue", id: "sq-1" };
  const reply = await call(agent, req);
  expect(reply).toEqual({
    ok: true,
    prompts: [
      { id: "q1", text: "first", images: [png], held: false },
      { id: "q2", text: "second", images: [], held: false },
    ],
  });
  // Idempotent repeat returns the cached answer.
  expect(await call(agent, req)).toEqual(reply);
  expect(await queueOf(agent)).toEqual([]);
  await writeFile(hold, "go");
  // All prompts ran inside the single running turn.
  const done = await until(agent, (r) => r.turns === 1);
  expect(done.activity).toBe("idle");
  expect(done.queue).toEqual([]);
  const log = await readFile(join(agent.dir, LOG), "utf8");
  expect(log).toContain("got: first");
  expect(log).toContain(`got image: ${png}`);
  expect(log).toContain("got: second");
  expect(log.indexOf("got: first")).toBeLessThan(log.indexOf("got: second"));
  await nextTurnIsOurs(agent, 1);
});

test("steer-queue skips held prompts and holds prompts the harness refuses", async () => {
  const { agent } = await idleAgent();
  const gif = join(root, "a.gif");
  const hold = join(root, "release");
  await writeFile(gif, "gif");
  // Start a turn, queue a prompt, close and resume so it becomes held.
  await call(agent, { type: "prompt", text: `hold ${hold}` });
  await until(agent, (r) => r.activity === "working");
  await call(agent, { type: "prompt", id: "old", text: "from-before" });
  await call(agent, { type: "close" });
  await run(agent);
  await until(agent, (r) => r.activity === "idle");
  expect(await call(agent, { type: "steer-queue" })).toMatchObject({
    ok: false,
    error: "prompt_gone",
  });
  // Start a new turn alongside the held prompt, queue a refused prompt and a good one.
  await call(agent, { type: "prompt", text: `hold ${hold}` });
  await until(agent, (r) => r.activity === "working");
  await call(agent, { type: "prompt", id: "bad", text: "bad", images: [gif] });
  await call(agent, { type: "prompt", id: "good", text: "good" });
  const reply = await call(agent, { type: "steer-queue" });
  expect(reply).toMatchObject({
    ok: true,
    prompts: [{ id: "good", text: "good", images: [], held: false }],
    failed: [{ id: "bad", error: expect.stringContaining("a.gif") }],
  });
  const after = await readRecord(agent.dir);
  expect(after?.queue).toMatchObject([
    { id: "old", held: true },
    { id: "bad", held: true },
  ]);
  // With only held prompts left, another steer-queue refuses.
  expect(await call(agent, { type: "steer-queue" })).toMatchObject({
    ok: false,
    error: "prompt_gone",
  });
  // When every non-held prompt is refused, steer-queue refuses with not_sent.
  await call(agent, {
    type: "prompt",
    id: "bad2",
    text: "bad2",
    images: [gif],
  });
  expect(await call(agent, { type: "steer-queue" })).toMatchObject({
    ok: false,
    error: "not_sent",
  });
  await writeFile(hold, "go");
  await until(agent, (r) => r.turns === 1);
});

test("a prompt's images must be absolute paths of image files", async () => {
  const { agent } = await idleAgent();
  const png = join(root, "a.png");
  const text = join(root, "a.txt");
  await writeFile(png, "png");
  await writeFile(text, "text");
  for (const images of [["a.png"], [join(root, "gone.png")], [text]]) {
    expect(
      await call(agent, { type: "prompt", text: "hi", images }),
    ).toMatchObject({ ok: false, error: "bad_request" });
  }
  expect(
    await call(agent, { type: "prompt", text: "hi", images: [png] }),
  ).toEqual({ ok: true });
  expect((await until(agent, (r) => r.turns === 1)).queue).toEqual([]);
});

test("a prompt that the live harness refuses leaves the agent idle", async () => {
  const { agent, record } = await idleAgent();
  const gif = join(root, "a.gif");
  await writeFile(gif, "gif");
  // Sent at once: the answer says why, and the prompt leaves the queue.
  const first = { type: "prompt", id: "p1", text: "hi", images: [gif] };
  const refused = await call(agent, first);
  expect(refused).toMatchObject({ ok: false, error: "not_sent" });
  expect(await call(agent, first)).toEqual(refused);
  expect(await readRecord(agent.dir)).toMatchObject({
    activity: "idle",
    queue: [],
    seq: record.seq + 2,
  });
  // A steer into a turn gets the same answer.
  await call(agent, { type: "prompt", text: "work 300" });
  await until(agent, (r) => r.activity === "working");
  expect(
    await call(agent, {
      type: "prompt",
      mode: "steer",
      text: "hi",
      images: [gif],
    }),
  ).toMatchObject({ ok: false, error: "not_sent" });
  // Sent at the turn's end: the prompt stays held for the page, with a
  // note, and the next one goes.
  await call(agent, { type: "prompt", id: "p2", text: "hi", images: [gif] });
  await call(agent, { type: "prompt", text: "next" });
  const done = await until(agent, (r) => r.turns === 2);
  expect(done.queue).toMatchObject([{ id: "p2", held: true }]);
  expect(done.notes.at(-1)?.text).toContain("the prompt p2 was not sent");
  expect(done.activity).toBe("idle");
});

test("an interrupt empties the queue before it ends the turn", async () => {
  const { agent } = await idleAgent();
  await call(agent, { type: "prompt", text: "work 20000" });
  await call(agent, { type: "prompt", text: "one" });
  await call(agent, { type: "prompt", text: "two" });
  await until(agent, (r) => r.activity === "working");
  const reply = await call(agent, { type: "interrupt" });
  expect(reply.prompts?.map((prompt) => prompt.text)).toEqual(["one", "two"]);
  const stopped = await until(agent, (r) => r.turns === 1);
  expect(stopped.queue).toEqual([]);
  // The turn's end sent none of the stopped prompts.
  await nextTurnIsOurs(agent, 1);
});

test("of two answers to one request, the first wins", async () => {
  const { agent } = await idleAgent();
  await call(agent, { type: "prompt", text: "ask choice" });
  const asking = await until(agent, (r) => r.requests.length === 1);
  const request = asking.requests[0]?.id;
  // No answer, an option that the question does not have, and none at all.
  for (const answers of [
    [],
    [{ picks: [2], text: "" }],
    [{ picks: [], text: "" }],
  ]) {
    expect(
      await call(agent, { type: "answer", request, answers }),
    ).toMatchObject({ ok: false, error: "bad_request" });
  }
  // Only Claude's AskUserQuestion offers "Chat about this".
  expect(
    await call(agent, { type: "answer", request, chat: true }),
  ).toMatchObject({ ok: false, error: "bad_request" });
  const answers = [{ picks: [0], text: "" }];
  expect(
    await call(agent, { type: "answer", request, answers, chat: true }),
  ).toMatchObject({ ok: false, error: "bad_request" });
  const replies = await Promise.all([
    call(agent, { type: "answer", request, answers }),
    call(agent, { type: "answer", request, answers }),
  ]);
  expect(replies.map((r) => r.error ?? "ok").sort()).toEqual([
    "ok",
    "request_gone",
  ]);
  const done = await until(agent, (r) => r.turns === 1);
  expect(done.requests).toEqual([]);
});

test("an answer after the harness took the request back is refused", async () => {
  const { agent } = await idleAgent();
  // Long enough that a slow look at the record still sees it.
  await call(agent, { type: "prompt", text: "ask permission 1000" });
  const asking = await until(agent, (r) => r.requests.length === 1);
  await until(agent, (r) => r.requests.length === 0);
  expect(
    await call(agent, {
      type: "answer",
      request: asking.requests[0]?.id,
      answers: [{ picks: [0], text: "" }],
    }),
  ).toMatchObject({ ok: false, error: "request_gone" });
});

test("a request that comes again gets the first answer and runs once", async () => {
  const { agent } = await idleAgent();
  const prompt = { type: "prompt", id: "p1", at: Date.now(), text: "hi" };
  expect(await call(agent, prompt)).toEqual({ ok: true });
  await until(agent, (r) => r.turns === 1);
  expect(await call(agent, prompt)).toEqual({ ok: true });
  await nextTurnIsOurs(agent, 1);

  await call(agent, { type: "prompt", text: "work 20000" });
  await call(agent, { type: "prompt", text: "one" });
  const stop = { type: "interrupt", id: "stop", at: Date.now() };
  const first = await call(agent, stop);
  expect(first.prompts?.map((p) => p.text)).toEqual(["one"]);
  expect(await call(agent, stop)).toEqual(first);
});

test("the runner refuses an old request, an unknown field, and no ID", async () => {
  const { agent } = await idleAgent();
  const tenMinutesAgo = Date.now() - 10 * 60_000 - 1000;
  expect(
    await call(agent, { type: "prompt", text: "hi", at: tenMinutesAgo }),
  ).toMatchObject({ ok: false, error: "too_old" });
  expect(
    await call(agent, { type: "prompt", text: "hi", colour: "red" }),
  ).toMatchObject({ ok: false, error: "unknown_request" });
  expect(await call(agent, { type: "get", colour: "red" })).toMatchObject({
    ok: false,
    error: "unknown_request",
  });
  expect(
    await call(agent, { type: "prompt", text: "hi", id: undefined }),
  ).toMatchObject({ ok: false, error: "bad_request" });
  const record = await until(agent, (r) => r.activity === "idle");
  expect(record.turns).toBe(0);
  expect(record.handled).toEqual([]);
});

test("switch and rewind wait for an idle agent on their conversation", async () => {
  const { agent, record } = await idleAgent();
  const conversation = record.conversation?.value;
  const to = { ...record.conversation, value: "c2" };
  const rewind = { type: "rewind", conversation, prompt: "x", files: false };
  await call(agent, { type: "prompt", text: "work 300" });
  await until(agent, (r) => r.activity === "working");
  for (const request of [{ type: "switch", conversation, to }, rewind]) {
    expect(await call(agent, request)).toMatchObject({
      ok: false,
      error: "busy",
    });
  }
  await until(agent, (r) => r.turns === 1);
  expect(await call(agent, { ...rewind, conversation: "other" })).toMatchObject(
    { ok: false, error: "conversation_changed" },
  );
  // It reaches the harness, which says so in the log.
  expect(await call(agent, rewind)).toEqual({ ok: true });
  const log = join(agent.dir, "runner.log");
  while (!(await readFile(log, "utf8")).includes("fake: rewound to: x")) {
    await Bun.sleep(20);
  }

  expect(await call(agent, { type: "switch", conversation, to })).toEqual({
    ok: true,
  });
  await until(
    agent,
    (r) => r.conversation?.value === "c2" && r.activity === "idle",
  );
  // The old harness's exit closed nothing, and the new one takes prompts.
  await call(agent, { type: "prompt", text: "hi" });
  const after = await until(agent, (r) => r.turns === 2);
  expect(after.closed).toBeNull();
});

test("clear waits for an idle agent on its conversation, and goes on in a new one", async () => {
  const { agent, record } = await idleAgent();
  const conversation = record.conversation?.value;
  await call(agent, { type: "prompt", text: "work 300" });
  await until(agent, (r) => r.activity === "working");
  expect(await call(agent, { type: "clear", conversation })).toMatchObject({
    ok: false,
    error: "busy",
  });
  await until(agent, (r) => r.turns === 1);
  expect(
    await call(agent, { type: "clear", conversation: "other" }),
  ).toMatchObject({ ok: false, error: "conversation_changed" });

  expect(await call(agent, { type: "clear", conversation })).toEqual({
    ok: true,
  });
  const cleared = await until(
    agent,
    (r) => r.conversation?.value !== conversation && r.activity === "idle",
  );
  expect(cleared.closed).toBeNull();
  expect(cleared.conversation).not.toHaveProperty("marker");
});

test("a close keeps the queue, and a resume holds it for the page", async () => {
  const { agent, runner } = await idleAgent();
  await call(agent, { type: "prompt", text: "work 20000" });
  await call(agent, { type: "prompt", id: "later", text: "later" });
  const close = { type: "close", id: "close", at: Date.now() };
  await call(agent, close);
  await runner.done;
  expect((await readRecord(agent.dir))?.queue).toEqual([
    { id: "later", text: "later", images: [], held: false },
  ]);

  await run(agent);
  const resumed = await until(
    agent,
    (r) => r.activity === "idle" && r.closed === null,
  );
  expect(resumed.queue).toEqual([
    { id: "later", text: "later", images: [], held: true },
  ]);
  // The close that comes again closes the resumed agent no more.
  expect(await call(agent, close)).toEqual({ ok: true });
  // A new prompt runs, and the held one stays after its turn.
  await call(agent, { type: "prompt", text: "now" });
  await until(agent, (r) => r.turns === 1);
  await nextTurnIsOurs(agent, 1);
  expect(await queueOf(agent)).toEqual(["later"]);
  const conversation = resumed.conversation?.value;
  expect(
    await call(agent, {
      type: "switch",
      conversation,
      to: resumed.conversation,
    }),
  ).toMatchObject({ ok: false, error: "queued" });
  await call(agent, { type: "dequeue", prompt: "later" });
  expect(await queueOf(agent)).toEqual([]);
  expect((await readRecord(agent.dir))?.closed).toBeNull();
});

const MAIN = new URL("../main.ts", import.meta.url).pathname;

/**
 * Runs `ama run` as a process of its own, which a test can kill, and waits
 * until the agent is idle. The process is the holder, which starts the
 * logic.
 */
async function runProcess(agent: TestAgent): Promise<Bun.Subprocess> {
  const child = Bun.spawn(
    [process.execPath, MAIN, "run", agent.id, "--session", agent.session],
    { env: agent.env, stdout: "ignore", stderr: "inherit" },
  );
  processes.push(child);
  await until(
    agent,
    (r) => r.run?.holder?.pid === child.pid && r.activity === "idle",
  );
  return child;
}

/** The PID of the runner's logic. */
const logicOf = async (agent: TestAgent) =>
  (await readRecord(agent.dir))?.run?.pid as number;

/**
 * Kills a runner as a crash would: its holder and its logic. Its fake
 * harness ends with its stdin.
 */
async function kill(agent: TestAgent, child: Bun.Subprocess): Promise<void> {
  const logic = await logicOf(agent);
  child.kill("SIGKILL");
  process.kill(logic, "SIGKILL");
  await child.exited;
}

test("a runner that dies loses no accepted prompt and runs none twice", async () => {
  const agent = await newAgent();
  let runner = await runProcess(agent);
  const at = Date.now();
  const prompt = (id: string, text: string) => ({
    type: "prompt",
    id,
    at,
    text,
  });

  // Killed before it read the prompt: nothing ran, and the repeat runs it.
  const first = prompt("p1", "hi");
  process.kill(await logicOf(agent), "SIGSTOP");
  const lost = call(agent, first).then(
    () => "answered",
    () => "lost",
  );
  await Bun.sleep(100);
  await kill(agent, runner);
  expect(await lost).toBe("lost");
  expect((await readRecord(agent.dir))?.handled).toEqual([]);
  runner = await runProcess(agent);
  expect(await call(agent, first)).toEqual({ ok: true });
  await until(agent, (r) => r.turns === 1);

  // Killed after the prompt entered the queue, before the harness took it.
  // A death between the harness's take and the queue's next write leaves
  // the same record.
  const long = prompt("p2", "work 20000");
  await call(agent, long);
  await until(agent, (r) => r.activity === "working" && r.queue.length === 0);
  const queued = prompt("p3", "hi");
  expect(await call(agent, queued)).toEqual({
    ok: true,
    queued: { id: "p3", rev: expect.any(Number) },
  });
  await kill(agent, runner);
  runner = await runProcess(agent);
  const held = { id: "p3", text: "hi", images: [], held: true };
  expect(await readRecord(agent.dir)).toMatchObject({
    activity: "idle",
    closed: null,
    turns: 1,
    queue: [held],
  });
  for (const request of [first, long]) {
    expect(await call(agent, request)).toEqual({ ok: true });
  }
  expect(await call(agent, queued)).toEqual({
    ok: true,
    queued: { id: "p3", rev: expect.any(Number) },
  });
  expect((await nextTurnIsOurs(agent, 1)).queue).toEqual([held]);

  // Killed after the harness took the prompt: the repeat runs nothing.
  const taken = prompt("p4", "work 20000");
  await call(agent, taken);
  await until(
    agent,
    (r) => r.activity === "working" && r.queue.every((p) => p.id !== "p4"),
  );
  await kill(agent, runner);
  runner = await runProcess(agent);
  expect(await call(agent, taken)).toEqual({ ok: true });
  expect(await nextTurnIsOurs(agent, 2)).toMatchObject({
    closed: null,
    queue: [held],
  });

  runner.kill("SIGTERM");
  expect(await runner.exited).toBe(0);
  expect((await readRecord(agent.dir))?.closed?.by).toBe("shutdown");
  // Four runners start as processes of their own, which takes a few seconds
  // on a busy machine.
}, 20_000);

test("a switch starts Codex again on the other thread", async () => {
  // The replay plays fork-thread at the start and resume-thread at the
  // switch, each a thread of Codex 0.169.1.
  const fixture = (name: string) =>
    new URL(`fixtures/codex/${name}.jsonl`, import.meta.url).pathname;
  const thread = "01a1eefd-94cb-74a2-aa66-9ab4023ca743";
  const conversation = {
    source: "ama:codex",
    agent: "codex",
    kind: "id" as const,
    value: thread,
    configDir: "/codex-home",
  };
  const agent = await newAgent({
    harness: "codex",
    profile: {
      name: "codex",
      command: process.execPath,
      args: [
        new URL("codex-replay.ts", import.meta.url).pathname,
        fixture("fork-thread"),
        fixture("resume-thread"),
      ],
      env: { CODEX_HOME: "/codex-home" },
    },
    model: null,
    effort: null,
    permissionMode: null,
    from: { conversation, fork: true },
  });
  await run(agent);
  const forked = await until(agent, (r) => r.activity === "idle");
  const fork = "01a1eefd-bf48-7402-bbce-b975cd5134e3";
  expect(forked.conversation?.value).toBe(fork);
  await call(agent, { type: "prompt", text: "Reply with the word three." });
  await until(agent, (r) => r.turns === 1 && r.activity === "idle");

  expect(
    await call(agent, { type: "switch", conversation: fork, to: conversation }),
  ).toEqual({ ok: true });
  await until(
    agent,
    (r) => r.conversation?.value === thread && r.activity === "idle",
  );
  // The old app-server's exit closed nothing, and the new one takes prompts.
  await call(agent, { type: "prompt", text: "Reply with the word two." });
  const after = await until(
    agent,
    (r) => r.turns === 2 && r.activity === "idle",
  );
  expect(after.closed).toBeNull();
  const log = await readFile(join(agent.dir, "runner.log"), "utf8");
  expect(log).toContain('"method":"thread/resume"');
});

/**
 * Opens the request stream as `ama agent stream` does, without ending its
 * side, and keeps the lines that come.
 */
function openStream(agent: TestAgent) {
  const conn = createConnection(agent.socket);
  const lines: unknown[] = [];
  let ended = false;
  let text = "";
  conn.setEncoding("utf8");
  conn.on("connect", () =>
    conn.write(`${JSON.stringify({ type: "stream" })}\n`),
  );
  conn.on("data", (chunk) => {
    const parts = (text + chunk).split("\n");
    text = parts.pop() ?? "";
    for (const part of parts) lines.push(JSON.parse(part));
  });
  conn.on("close", () => {
    ended = true;
  });
  return {
    /** Waits for a line that fits, and takes the lines up to it. */
    async until(fits: (line: ReplyLine) => boolean): Promise<ReplyLine[]> {
      for (let i = 0; i < 500; i++) {
        const at = lines.findIndex((line) => fits(line as ReplyLine));
        if (at >= 0) return lines.splice(0, at + 1) as ReplyLine[];
        if (ended) break;
        await Bun.sleep(10);
      }
      throw new Error(`no such line came: ${JSON.stringify(lines)}`);
    },
    lines,
    ended: () => ended,
    close: () => conn.destroy(),
  };
}

/** The reply that a stream's lines make, as the page folds them. */
const folded = (lines: ReplyLine[]) =>
  lines.reduce<Streamed | null>(
    (reply, line) => nextReply(reply, line.reply),
    null,
  );

test("replyPart gives a stream what it lacks of the reply", () => {
  const reply = { id: "m1", text: "hello world" };
  expect(replyPart(null, null)).toBeUndefined();
  expect(replyPart(null, { id: "m1", length: 5 })).toBeNull();
  expect(replyPart(reply, null)).toEqual({
    id: "m1",
    at: 0,
    text: "hello world",
  });
  expect(replyPart(reply, { id: "m1", length: 5 })).toEqual({
    id: "m1",
    at: 5,
    text: " world",
  });
  expect(replyPart(reply, { id: "m1", length: 11 })).toBeUndefined();
  // Another message starts anew.
  expect(replyPart(reply, { id: "m0", length: 3 })).toEqual({
    id: "m1",
    at: 0,
    text: "hello world",
  });
});

test("a stream follows the running reply, and ends it with the turn", async () => {
  const { agent } = await idleAgent();
  const stream = openStream(agent);
  await stream.until((line) => "stream" in line);
  // The first line says how the reply is: none runs.
  expect(await stream.until(() => true)).toEqual([{ reply: null }]);
  await call(agent, {
    type: "prompt",
    text: "say m1 400 one two three four five six seven eight; work 300",
  });
  // A page that opens during the reply gets what the harness wrote so far.
  const grown = await stream.until((line) => (line.reply?.at ?? 0) > 0);
  const late = openStream(agent);
  const [, first] = await late.until((line) => "reply" in line);
  expect(first?.reply).toMatchObject({ id: "m1", at: 0 });
  // The reply grows by parts, at most one per REPLY_MS.
  const all = [
    ...grown,
    ...(await stream.until(
      (line) => line.reply?.text.endsWith("eight") ?? false,
    )),
  ];
  expect(folded(all)).toEqual({
    id: "m1",
    text: "one two three four five six seven eight",
  });
  expect(all.length).toBeLessThan(8);
  // The turn's end drops it: the transcript holds the reply now.
  expect(await stream.until((line) => line.reply === null)).toEqual([
    { reply: null },
  ]);
  expect(
    folded([
      first as ReplyLine,
      ...(await late.until((l) => l.reply === null)),
    ]),
  ).toBeNull();
  await until(agent, (r) => r.activity === "idle");
  // No line goes to the record.
  const record = await readFile(join(agent.dir, "agent.json"), "utf8");
  expect(record).not.toContain("eight");
  stream.close();
  late.close();
});

test("a reply whose message ended goes to no new stream, and an open one keeps it", async () => {
  const { agent } = await idleAgent();
  const open = openStream(agent);
  await open.until((line) => "reply" in line);
  // A tool call after the reply ends its message.
  await call(agent, { type: "prompt", text: "say m1 200 one two; work 800" });
  await until(agent, (r) => r.activity === "working");
  await open.until((line) => line.reply?.text.endsWith("two") ?? false);
  for (let i = 0; i < 100; i++) {
    const log = await readFile(join(agent.dir, "runner.log"), "utf8");
    if (log.includes("fake: call fake-2 starts")) break;
    await Bun.sleep(10);
  }
  // Its transcript line may lie beyond a new page's newest entries.
  const late = openStream(agent);
  const lines = await late.until((line) => "reply" in line);
  expect(lines.at(-1)).toEqual({ reply: null });
  await until(agent, (r) => r.activity === "idle");
  await open.until((line) => line.reply === null);
  // It never got the reply, only that none runs.
  expect(late.lines.every((line) => (line as ReplyLine).reply === null)).toBe(
    true,
  );
  open.close();
  late.close();
});

/**
 * Leaves the agent to a new logic on the same holder, as the holder does
 * after a reload, and returns it with the link that it got.
 */
async function reload(
  agent: TestAgent,
  runner: Runner,
  holder: ReturnType<typeof holderHere>,
  link: (made: HolderLink) => HolderLink = (made) => made,
): Promise<{ runner: Runner; link: HolderLink }> {
  expect(await call(agent, { type: "reload" })).toEqual({ ok: true });
  await runner.detached;
  const next = link(holder.link());
  return {
    runner: await startRunner(agent.id, agent.session, agent.env, next),
    link: next,
  };
}

test("a reload goes on with the harness: idle, in a turn, and with a request", async () => {
  const agent = await newAgent();
  const holder = holderHere();
  const first = await startRunner(
    agent.id,
    agent.session,
    agent.env,
    holder.link(),
  );
  const started = await until(agent, (r) => r.activity === "idle");

  // Idle: the new logic takes the record as it is, and the same harness.
  let { runner, link } = await reload(agent, first, holder);
  const harness = link.held?.process.pid;
  expect(harness).toBeNumber();
  await until(agent, (r) => r.rev > started.rev);
  expect(await call(agent, { type: "get" })).toMatchObject({
    record: {
      activity: "idle",
      conversation: started.conversation,
      needsRestart: null,
      closed: null,
    },
  });

  // In a turn: it ends in the new logic, and the queue goes on.
  await call(agent, { type: "prompt", text: "work 500" });
  await call(agent, { type: "prompt", id: "next", text: "hi" });
  await until(agent, (r) => r.activity === "working");
  ({ runner, link } = await reload(agent, runner, holder));
  expect(link.held?.process.pid).toBe(harness);
  await until(agent, (r) => r.turns === 2 && r.activity === "idle");

  // With a request: it keeps its ID, and the new logic answers it.
  await call(agent, { type: "prompt", text: "ask choice" });
  const asked = await until(agent, (r) => r.requests.length === 1);
  ({ runner, link } = await reload(agent, runner, holder));
  expect(link.held?.process.pid).toBe(harness);
  const kept = await until(
    agent,
    (r) => r.run?.startedAt !== asked.run?.startedAt,
  );
  expect(kept.requests).toEqual(asked.requests);
  expect(
    await call(agent, {
      type: "answer",
      request: asked.requests[0]?.id,
      answers: [{ picks: [0], text: "" }],
    }),
  ).toEqual({ ok: true });
  const done = await until(
    agent,
    (r) => r.turns === 3 && r.activity === "idle",
  );
  expect(done.requests).toEqual([]);
  runners.push(runner);
});

test("a reload ends the streams, and the next logic shows no reply from its middle", async () => {
  const agent = await newAgent();
  const holder = holderHere();
  const first = await startRunner(
    agent.id,
    agent.session,
    agent.env,
    holder.link(),
  );
  await until(agent, (r) => r.activity === "idle");
  const stream = openStream(agent);
  await call(agent, {
    type: "prompt",
    text: "say m1 600 one two three four five six; work 200",
  });
  await stream.until((line) => (line.reply?.text.length ?? 0) > 0);
  const { runner } = await reload(agent, first, holder);
  runners.push(runner);
  for (let i = 0; i < 100 && !stream.ended(); i++) await Bun.sleep(10);
  expect(stream.ended()).toBe(true);
  // The new logic saw no start of the message, so its deltas show nothing.
  const next = openStream(agent);
  const lines = await next.until((line) => "reply" in line);
  expect(lines.at(-1)).toEqual({ reply: null });
  await until(agent, (r) => r.turns === 1 && r.activity === "idle");
  expect(next.lines).toEqual([]);
  next.close();
});

test("an attach tells what needs a Restart: an older holder, another command line", async () => {
  const agent = await newAgent();
  const holder = holderHere();
  const first = await startRunner(
    agent.id,
    agent.session,
    agent.env,
    holder.link(),
  );
  await until(agent, (r) => r.activity === "idle");
  const older = (link: HolderLink) => ({
    ...link,
    holder: { ...link.holder, proto: 0 },
  });
  let { runner } = await reload(agent, first, holder, older);
  const old = await until(agent, (r) => r.needsRestart !== null);
  expect(old.needsRestart).toMatch(/^its holder is older than this code/);

  // A profile with another argument, as a changed config would bring.
  ({ runner } = await reload(agent, runner, holder));
  await until(agent, (r) => r.needsRestart === null);
  ({ runner } = await reload(agent, runner, holder, (link) => {
    const record = JSON.parse(
      readFileSync(join(agent.dir, "agent.json"), "utf8"),
    );
    record.profile.args.push("--new");
    writeFileSync(join(agent.dir, "agent.json"), JSON.stringify(record));
    return link;
  }));
  const changed = await until(agent, (r) => r.needsRestart !== null);
  expect(changed.needsRestart).toBe(
    `the harness would start as ${process.execPath} ${FAKE_HARNESS} --new, not as ${process.execPath} ${FAKE_HARNESS}`,
  );
  // A second reload with the exact same restart reason does not log it again.
  ({ runner } = await reload(agent, runner, holder));
  await until(agent, (r) => r.needsRestart === changed.needsRestart);
  const runnerLog = readFileSync(join(agent.dir, "runner.log"), "utf8");
  const restartLogs = runnerLog
    .split("\n")
    .filter((line) =>
      line.includes("needs a Restart: the harness would start"),
    );
  expect(restartLogs).toHaveLength(1);

  // Long or multi-line flag values (such as Pi's --append-system-prompt) are summarized by flag name.
  const longReason = startsOtherwise(
    {
      argv: [],
      cwd: "/tmp",
      env: {},
      fixed: [
        "pi",
        "--mode",
        "rpc",
        "--append-system-prompt",
        "old\n".repeat(100),
      ],
    },
    {
      argv: [],
      cwd: "/tmp",
      env: {},
      fixed: [
        "pi",
        "--mode",
        "rpc",
        "--append-system-prompt",
        "new\n".repeat(100),
      ],
    },
  );
  expect(longReason).toBe(
    "the harness would start with a different --append-system-prompt",
  );
  // The harness that runs takes prompts as before.
  await call(agent, { type: "prompt", text: "hi" });
  await until(agent, (r) => r.turns === 1 && r.activity === "idle");
  runners.push(runner);
});

test("eval runs a module against the logic's live object, and logs it", async () => {
  const { agent } = await idleAgent();
  const file = join(root, "probe.ts");
  const evaluate = (source: string) => {
    writeFileSync(file, source);
    return call(agent, { type: "eval", file });
  };
  expect(
    await evaluate(
      "export default ({ record, adapter, queue, requests }) => ({ turns: record.turns, adapter: typeof adapter, queue: queue.length, requests: requests.length });\n",
    ),
  ).toEqual({
    ok: true,
    result: { turns: 0, adapter: "object", queue: 0, requests: 0 },
  });
  // The file as it is now, and what it throws comes back.
  expect(
    await evaluate("export default () => { throw new Error('no luck'); };\n"),
  ).toMatchObject({
    ok: false,
    error: "failed",
    message: expect.stringContaining("no luck"),
  });
  const log = (
    await readFile(
      join(agent.env.AMA_STATE_DIR as string, "code", "log.jsonl"),
      "utf8",
    )
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const component = `runner/${agent.session}/${agent.id}`;
  expect(log.map((e) => [e.kind, e.component, e.result])).toEqual([
    ["eval", component, "ok"],
    ["eval", component, "error"],
  ]);
  expect(log[1].source).toContain("no luck");
});

// The harness switch (BRIEF.org, "The harness switch"), between
// fake profiles whose transcripts are Claude Code's, so that the runner
// reads the old conversation and the fake writes the history.

const claudeFake = (name: string) => fakeProfile(root, name);

/** A conversation of the fake profile `name`, by its ID. */
function claudeConversation(name: string, value: string): Conversation {
  const configDir = join(root, name);
  return { source: "ama:fake", agent: "claude", kind: "id", value, configDir };
}

/**
 * An idle agent of the profile fake-a on a Claude Code transcript with a
 * prompt and its reply.
 */
async function switchable(): Promise<{
  agent: TestAgent;
  record: AgentRecord;
  transcript: string;
}> {
  const conversation = claudeConversation("fake-a", crypto.randomUUID());
  const transcript = await claudeTranscript(root, "fake-a", conversation.value);
  const { agent, record } = await idleAgent({
    profile: claudeFake("fake-a"),
    from: { conversation, fork: false },
  });
  return { agent, record, transcript };
}

/** The request that switches the agent to the fake profile `name`. */
const toProfile = (record: AgentRecord, name: string) => ({
  type: "harness",
  conversation: record.conversation?.value,
  profile: { harness: "fake", ...claudeFake(name) },
  model: `${name}-model`,
  effort: "high",
  permissionMode: "plan",
});

test("a harness switch moves the agent to the next profile, and its conversation goes on", async () => {
  const { agent, record: first, transcript } = await switchable();
  await call(agent, { type: "prompt", text: "hi" });
  await until(agent, (r) => r.turns === 1);
  await call(agent, { type: "read", turns: 1 });
  const before = (await call(agent, { type: "get" })).record as AgentRecord;
  expect(before.context).not.toBeNull();

  // The preview changes nothing, needs no ID, and counts what the next
  // model gets: the fake harness has no fixed part.
  const {
    id: _,
    at: __,
    ...preview
  } = {
    ...toProfile(first, "fake-b"),
    preview: true,
    id: "",
    at: 0,
  };
  const previewed = await call(agent, preview);
  expect(previewed).toMatchObject({
    ok: true,
    counts: { prompts: 1, replies: 1, calls: 0, characters: 18, tokens: 6 },
    estimate: 6,
  });
  expect(await call(agent, preview)).toEqual(previewed);
  expect((await call(agent, { type: "get" })).record?.rev).toBe(before.rev);

  expect(await call(agent, toProfile(first, "fake-b"))).toEqual({ ok: true });
  const { record: after } = await call(agent, { type: "get" });
  const conversation = after?.conversation;
  expect(after).toMatchObject({
    harness: "fake",
    profile: { name: "fake-b" },
    model: "fake-b-model",
    effort: "high",
    permissionMode: "plan",
    context: null,
    activity: "idle",
    // The agent did nothing.
    id: before.id,
    name: before.name,
    turns: 1,
    readTurns: 1,
    seq: before.seq,
  });
  expect(conversation?.value).not.toBe(first.conversation?.value);
  expect(conversation?.marker).toMatch(MARKER_ID);
  const { marker: ___, earlier: ____, ...old } = first.conversation ?? {};
  expect(conversation?.earlier).toEqual([
    {
      conversation: old as Conversation,
      marker: null,
      start: 0,
      end: (await stat(transcript)).size,
      profile: "fake-a",
      model: "fake-1",
      switchedAt: expect.any(Number),
    },
  ]);

  // The fake wrote the history as a Claude Code transcript: what the next
  // model got, and the marker.
  const [written] = await Array.fromAsync(
    new Bun.Glob(`**/${conversation?.value}.jsonl`).scan(join(root, "fake-b")),
  );
  const history = await readFile(join(root, "fake-b", written ?? ""), "utf8");
  for (const text of ["Name a color.", "Teal.", conversation?.marker ?? ""])
    expect(history).toContain(text);
  // The chain reads it after the old stint, from the marker on.
  const stints = await activeEntries(
    conversation as Conversation,
    after?.model ?? null,
    null,
  );
  expect(stints.map((s) => s.entries.map((e) => e.kind))).toEqual([
    ["prompt", "reply"],
    ["divider"],
  ]);
  expect(stints[1]?.entries[0]).toMatchObject({
    label:
      "Switched from the fake harness · fake-1 to the fake harness · fake-b-model",
  });
  await nextTurnIsOurs(agent, 1);

  // And back: the chain grows by the second stint.
  const back = (await call(agent, { type: "get" })).record as AgentRecord;
  expect(await call(agent, toProfile(back, "fake-a"))).toEqual({ ok: true });
  const twice = (await call(agent, { type: "get" })).record;
  expect(twice?.profile.name).toBe("fake-a");
  expect(
    twice?.conversation?.earlier?.map((s) => [s.profile, s.marker]),
  ).toEqual([
    ["fake-a", null],
    ["fake-b", conversation?.marker ?? null],
  ]);
});

test("a harness switch refuses what it cannot switch", async () => {
  const { agent, record } = await switchable();
  const request = toProfile(record, "fake-b");
  const refused = async (fields: Record<string, unknown>) =>
    (await call(agent, { ...request, ...fields })).error;
  expect(await refused({ profile: { name: "x" } })).toBe("bad_request");
  expect(await refused({ model: 5 })).toBe("bad_request");
  expect(
    await refused({ profile: { harness: "fake", ...claudeFake("fake-a") } }),
  ).toBe("bad_request");
  expect(await refused({ preview: "yes" })).toBe("bad_request");
  expect(await refused({ conversation: "other" })).toBe("conversation_changed");
  // A meta profile is no target of an agent of another profile (D18).
  for (const name of ["meta", "meta-codex"]) {
    expect(
      await refused({
        profile: { harness: "fake", ...claudeFake("fake-b"), name },
      }),
    ).toBe("bad_request");
  }
  // No switch from the fake harness goes onto Antigravity, and it is refused
  // before the old harness stops.
  const before = (await call(agent, { type: "get" })).record as AgentRecord;
  expect(
    await call(agent, {
      ...request,
      profile: {
        harness: "antigravity",
        name: "antigravity",
        command: "agy",
        args: [],
        env: {},
      },
    }),
  ).toMatchObject({
    ok: false,
    error: "bad_request",
    message:
      "no harness switch goes from the fake harness onto Antigravity yet",
  });
  expect((await call(agent, { type: "get" })).record?.rev).toBe(before.rev);
  await call(agent, { type: "prompt", text: "work 2000" });
  await until(agent, (r) => r.activity === "working");
  expect(await refused({})).toBe("busy");
  expect(await refused({ preview: true })).toBe("busy");
  await call(agent, { type: "interrupt" });
});

test("an agent with a guard, even without a sandbox, does not switch away from Claude Code", async () => {
  const conversation = claudeConversation("fake-a", crypto.randomUUID());
  await claudeTranscript(root, "fake-a", conversation.value);
  // As an unsandboxed routine run's guard: rules and limits only.
  const guard = {
    sandbox: null,
    settings: { permissions: { ask: ["Edit(//r/SANDBOX.yaml)"] } },
    maxTurns: null,
    maxBudgetUsd: null,
  };
  const { agent, record } = await idleAgent({
    profile: claudeFake("fake-a"),
    from: { conversation, fork: false },
    guard,
  });
  expect(record.guard).toEqual(guard);
  expect(await call(agent, toProfile(record, "fake-b"))).toMatchObject({
    ok: false,
    error: "bad_request",
    message: "an agent with a routine's guard stays on Claude Code",
  });
});

test("a meta agent switches onto another meta profile", async () => {
  const conversation = claudeConversation("meta", crypto.randomUUID());
  await claudeTranscript(root, "meta", conversation.value);
  const { agent, record } = await idleAgent({
    profile: claudeFake("meta"),
    from: { conversation, fork: false },
  });
  expect(
    (await call(agent, { ...toProfile(record, "fake-b"), preview: true }))
      .error,
  ).toBe("bad_request");
  expect(
    await call(agent, { ...toProfile(record, "meta-b"), preview: true }),
  ).toMatchObject({ ok: true });
});

test("a harness switch of an agent that holds nothing yet starts the next harness new", async () => {
  // The fake writes no transcript.
  const { agent, record: first } = await idleAgent();
  expect(
    await call(agent, { ...toProfile(first, "fake-b"), preview: true }),
  ).toMatchObject({
    ok: true,
    counts: { prompts: 0, replies: 0, calls: 0, tokens: 0 },
    estimate: 0,
    empty: true,
  });

  const request = { ...toProfile(first, "fake-b"), id: "h", at: Date.now() };
  expect(await call(agent, request)).toEqual({ ok: true });
  expect(await call(agent, request)).toEqual({ ok: true });
  const { record: after } = await call(agent, { type: "get" });
  expect(after).toMatchObject({
    id: first.id,
    harness: "fake",
    profile: { name: "fake-b" },
    model: "fake-b-model",
    effort: "high",
    permissionMode: "plan",
    activity: "idle",
    turns: 0,
  });
  expect(after?.conversation?.value).not.toBe(first.conversation?.value);
  expect(after?.conversation).not.toHaveProperty("marker");
  expect(after?.conversation).not.toHaveProperty("earlier");
  // No history: the fake writes one only for a start from a history.
  expect(await Array.fromAsync(new Bun.Glob("**/*.jsonl").scan(root))).toEqual(
    [],
  );
  await nextTurnIsOurs(agent, 0);
});

test("a harness switch of an agent that holds nothing yet goes back to a new start of the old harness", async () => {
  const { agent, record } = await idleAgent();
  const failed = await call(agent, {
    ...toProfile(record, "gone"),
    profile: { harness: "fake", ...claudeFake("gone"), command: "no-harness" },
  });
  expect(failed).toMatchObject({ ok: false, error: "failed" });
  const back = await until(agent, (r) => r.activity === "idle");
  expect(back).toMatchObject({
    profile: record.profile,
    model: record.model,
    closed: null,
  });
  // A new conversation, not a resume of the one that holds nothing.
  expect(back.conversation?.value).not.toBe(record.conversation?.value);
  await nextTurnIsOurs(agent, 0);
});

test("a harness switch refuses an agent that worked and whose transcript is missing", async () => {
  // A turn ended.
  const { agent } = await idleAgent();
  await call(agent, { type: "prompt", text: "hi" });
  const worked = await until(agent, (r) => r.turns === 1);
  for (const preview of [false, true]) {
    expect(
      await call(agent, { ...toProfile(worked, "fake-b"), preview }),
    ).toMatchObject({ ok: false, error: "no_transcript" });
  }

  // An earlier stint, whose newest transcript is missing.
  const earlier = {
    conversation: claudeConversation("fake-z", "old"),
    marker: null,
    start: 0,
    end: 10,
    profile: "fake-z",
    model: null,
    switchedAt: 1,
  };
  const { agent: chained, record: none } = await idleAgent({
    from: {
      conversation: {
        ...claudeConversation("fake-a", "c1"),
        marker: `hs-${crypto.randomUUID()}`,
        earlier: [earlier],
      },
      fork: false,
    },
  });
  expect(none.turns).toBe(0);
  expect(await call(chained, toProfile(none, "fake-b"))).toMatchObject({
    ok: false,
    error: "no_transcript",
  });
});

test("a harness switch refuses while a request waits", async () => {
  const { agent } = await idleAgent(codexReplay("plan-mode", "resume-thread"));
  await call(agent, { type: "prompt", text: "Plan how to create plan.txt" });
  const planned = await until(
    agent,
    (r) => r.turns === 1 && r.requests.length === 1,
  );
  expect(await call(agent, toProfile(planned, "fake-b"))).toMatchObject({
    ok: false,
    error: "busy",
    message: "the agent waits on a request",
  });
});

test("a harness switch whose next harness does not start goes back to the old one", async () => {
  const { agent, record } = await switchable();
  // A program that is not there, and one that exits during its start.
  const nexts = [
    { name: "gone", command: "no-harness", args: [], env: {} },
    { ...claudeFake("ends"), args: ["-e", "process.exit(3)"] },
  ];
  for (const [i, profile] of nexts.entries()) {
    const request = {
      ...toProfile(record, profile.name),
      id: `h${i}`,
      at: Date.now(),
      profile: { harness: "fake", ...profile },
    };
    const failed = await call(agent, request);
    expect(failed).toMatchObject({
      ok: false,
      error: "failed",
      message: expect.stringContaining(`${profile.name} did not start: `),
    });
    // A repeat gets the first answer.
    expect(await call(agent, request)).toEqual(failed);
    const back = await until(agent, (r) => r.activity === "idle");
    expect(back).toMatchObject({
      harness: record.harness,
      profile: { name: "fake-a" },
      model: record.model,
      conversation: record.conversation as Conversation,
      closed: null,
    });
    await nextTurnIsOurs(agent, i);
  }
});

test("a harness switch closes the agent when neither harness starts", async () => {
  // The old profile runs the fake through a script that then exits at once.
  const script = join(root, "fake-a.sh");
  await writeFile(script, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  await chmod(script, 0o755);
  const conversation = claudeConversation("fake-a", crypto.randomUUID());
  await claudeTranscript(root, "fake-a", conversation.value);
  const { agent, runner, record } = await idleAgent({
    profile: { ...claudeFake("fake-a"), command: script },
    from: { conversation, fork: false },
  });
  await writeFile(script, "#!/bin/sh\nexit 3\n");
  const failed = await call(agent, {
    ...toProfile(record, "gone"),
    profile: { harness: "fake", ...claudeFake("gone"), command: "no-harness" },
  });
  expect(failed).toMatchObject({ ok: false, error: "failed" });
  const closed = await runner.done;
  expect(closed.by).toBe("error");
  expect(closed.reason).toContain("gone did not start: no-harness");
  expect(closed.reason).toContain("fake-a did not start again: ");
});

test("an attach gives no chain to a conversation that the harness named while no logic ran", async () => {
  const chain = {
    marker: `hs-${crypto.randomUUID()}`,
    earlier: [
      {
        conversation: claudeConversation("fake-z", "old"),
        marker: null,
        start: 0,
        end: 10,
        profile: "fake-z",
        model: null,
        switchedAt: 1,
      },
    ],
  };
  const agent = await newAgent({
    from: {
      conversation: { ...claudeConversation("fake-a", "c1"), ...chain },
      fork: false,
    },
  });
  const holder = holderHere();
  const first = await startRunner(
    agent.id,
    agent.session,
    agent.env,
    holder.link(),
  );
  await until(agent, (r) => r.activity === "idle");
  await call(agent, { type: "prompt", text: "work 200; clear" });
  await until(agent, (r) => r.activity === "working");
  expect(await call(agent, { type: "reload" })).toEqual({ ok: true });
  await first.detached;
  // The turn ends in a new conversation while no logic runs.
  await Bun.sleep(500);
  runners.push(
    await startRunner(agent.id, agent.session, agent.env, holder.link()),
  );
  const after = await until(agent, (r) => r.turns === 1);
  expect(after.conversation?.value).not.toBe("c1");
  expect(after.conversation).not.toHaveProperty("marker");
  expect(after.conversation).not.toHaveProperty("earlier");
});

test("a harness switch that comes again gets the first answer and switches once", async () => {
  const { agent, record } = await switchable();
  const request = { ...toProfile(record, "fake-b"), id: "h1", at: Date.now() };
  expect(await call(agent, request)).toEqual({ ok: true });
  expect(await call(agent, request)).toEqual({ ok: true });
  const after = (await call(agent, { type: "get" })).record;
  expect(after?.conversation?.earlier).toHaveLength(1);
});

test("a runner that dies during a harness switch starts again in the old harness", async () => {
  const { agent, record } = await switchable();
  // The test's runner gives the agent to one in a process of its own.
  await call(agent, { type: "close" });
  await rm(join(agent.dir, "agent.json"));
  await writeFile(
    join(agent.dir, "start.json"),
    JSON.stringify({
      ...JSON.parse(await readFile(join(agent.dir, "start.json"), "utf8")),
      from: { conversation: record.conversation, fork: false },
    }),
  );
  // The chain's reads run sh and its tools, after the stand-ins, of which
  // systemctl hides the real one.
  await fakeTools(root, { systemState: "running" });
  agent.env.PATH = `${agent.env.PATH}:${process.env.PATH}`;
  let runner = await runProcess(agent);
  // A next harness that never gets ready, and ends with its stdin.
  const hangs = {
    name: "hangs",
    command: process.execPath,
    args: ["-e", "for await (const _ of console);"],
    env: {},
  };
  const switching = call(agent, {
    ...toProfile(record, "fake-b"),
    profile: { harness: "fake", ...hangs },
  }).catch(() => "lost");
  const starting = await until(agent, (r) => r.activity === "starting");
  expect(starting.profile.name).toBe("fake-a");
  await kill(agent, runner);
  expect(await switching).toBe("lost");
  runner = await runProcess(agent);
  expect(await readRecord(agent.dir)).toMatchObject({
    profile: { name: "fake-a" },
    conversation: record.conversation as Conversation,
    activity: "idle",
  });
  runner.kill("SIGTERM");
  await runner.exited;
}, 20_000);

test("a copy of the conversation keeps its chain, and another conversation has none", async () => {
  const earlier = [
    {
      conversation: claudeConversation("fake-z", "old"),
      marker: null,
      start: 0,
      end: 10,
      profile: "fake-z",
      model: null,
      switchedAt: 1,
    },
  ];
  const chain = { marker: `hs-${crypto.randomUUID()}`, earlier };
  const chained = (value: string) => ({
    ...claudeConversation("fake-a", value),
    ...chain,
  });
  const conversationOf = async (agent: TestAgent) =>
    (await call(agent, { type: "get" })).record?.conversation;
  // A start on a conversation keeps its chain.
  const { agent } = await idleAgent({
    profile: claudeFake("fake-a"),
    from: { conversation: chained("c1"), fork: false },
  });
  expect(await conversationOf(agent)).toMatchObject({ value: "c1", ...chain });
  // So does a rewind's copy, as Claude Code's cut behind a compaction.
  await call(agent, {
    type: "rewind",
    conversation: "c1",
    prompt: "cut",
    files: false,
  });
  const cut = await conversationOf(agent);
  expect(cut?.value).not.toBe("c1");
  expect(cut).toMatchObject(chain);
  // A switch takes the conversation as the server names it: an edit's copy
  // with the chain, another session without one.
  const switchTo = async (to: Conversation) => {
    const now = await conversationOf(agent);
    await call(agent, { type: "switch", conversation: now?.value, to });
    await until(
      agent,
      (r) => r.activity === "idle" && r.conversation?.value === to.value,
    );
    return conversationOf(agent);
  };
  expect(await switchTo(chained("edited"))).toMatchObject(chain);
  const other = await switchTo(claudeConversation("fake-a", "other"));
  expect(other).not.toHaveProperty("marker");
  expect(other).not.toHaveProperty("earlier");
  // A conversation that the harness names by itself, as after /clear, has none.
  await switchTo(chained("c2"));
  await call(agent, { type: "prompt", text: "clear" });
  await until(agent, (r) => r.turns === 1);
  const cleared = await conversationOf(agent);
  expect(cleared?.value).not.toBe("c2");
  expect(cleared).not.toHaveProperty("marker");
  // A fork keeps the chain.
  const { record: forked } = await idleAgent({
    profile: claudeFake("fake-a"),
    from: { conversation: chained("c2"), fork: true },
  });
  expect(forked.conversation?.value).not.toBe("c2");
  expect(forked.conversation).toMatchObject(chain);
});

test("set forgets the context and the cache when the model changes", async () => {
  const { agent } = await idleAgent();
  await call(agent, { type: "prompt", text: "hi" });
  await until(agent, (r) => r.turns === 1);
  await call(agent, { type: "set", model: "fake-1" });
  expect((await call(agent, { type: "get" })).record?.context).not.toBeNull();
  await call(agent, { type: "set", model: "fake-2" });
  const { record } = await call(agent, { type: "get" });
  expect(record?.context).toBeNull();
  expect(record?.cache).toBeUndefined();
});

test("commands answers the harness's newest session commands from memory, and clears on reload", async () => {
  const replay = new URL("replay-harness.ts", import.meta.url).pathname;
  const recording = new URL(
    "fixtures/antigravity/new-session.jsonl",
    import.meta.url,
  ).pathname;
  const agy = join(root, "agy");
  await writeFile(
    agy,
    // It drops `acp`, the flag that approves every permission, and the agent's data folder.
    `#!/bin/sh\nshift 4\nexec ${process.execPath} ${replay} "$@"\n`,
  );
  await chmod(agy, 0o755);
  const agent = await newAgent({
    harness: "antigravity",
    profile: {
      name: "antigravity",
      command: agy,
      args: [recording, "--gemini-dir", "/g"],
      env: {},
    },
    model: "gemini-3.8-flash",
    effort: "low",
    permissionMode: null,
  });
  const holder = holderHere();
  const first = await startRunner(
    agent.id,
    agent.session,
    agent.env,
    holder.link(),
  );
  await until(agent, (r) => r.activity === "idle");

  const got = await call(agent, { type: "commands" });
  expect(got.ok).toBe(true);
  expect(got.commands?.map((c) => c.name).slice(0, 3)).toEqual([
    "goal",
    "compact",
    "schedule",
  ]);
  // Commands stay in memory, not in the record.
  expect((await call(agent, { type: "get" })).record).not.toHaveProperty(
    "commands",
  );

  // After a reload of the logic, the list starts empty until agy sends another update.
  const { runner } = await reload(agent, first, holder);
  runners.push(runner);
  expect(await call(agent, { type: "commands" })).toEqual({
    ok: true,
    commands: [],
  });
});

test("sessions asks an Antigravity adapter for session/list, also after a logic reload, and refuses harnesses without it", async () => {
  const replay = new URL("replay-harness.ts", import.meta.url).pathname;
  const baseLines = (
    await readFile(
      new URL("fixtures/antigravity/list-sessions.jsonl", import.meta.url)
        .pathname,
      "utf8",
    )
  )
    .trim()
    .split("\n");
  // Two session/list calls (before and after a logic reload) plus close.
  const recording = join(root, "list-sessions-twice.jsonl");
  await writeFile(
    recording,
    [
      ...baseLines.slice(0, 8),
      JSON.stringify({
        dir: "in",
        msg: { jsonrpc: "2.0", id: "t-4b", method: "session/list", params: {} },
      }),
      JSON.stringify({
        dir: "out",
        msg: {
          jsonrpc: "2.0",
          id: "t-4b",
          result: {
            sessions: [
              {
                sessionId: "6555fe0e-6cfb-471b-80c9-fbf8e8c05b29",
                cwd: "/tmp/ama-agy-e11/projA",
                title: "After reload",
                updatedAt: "2026-11-26T18:50:00Z",
              },
            ],
          },
        },
      }),
      ...baseLines.slice(8),
    ].join("\n"),
  );
  const agy = join(root, "agy-sessions");
  await writeFile(
    agy,
    `#!/bin/sh\nshift 2\nif [ "$1" = --app-data-dir ]; then shift 2; fi\nexec ${process.execPath} ${replay} "$@"\n`,
  );
  await chmod(agy, 0o755);

  const agent = await newAgent({
    harness: "antigravity",
    profile: {
      name: "antigravity",
      command: agy,
      args: [recording, "--gemini-dir", "/g"],
      env: {},
    },
    model: "gemini-3.8-flash",
    effort: "high",
    permissionMode: null,
  });
  const holder = holderHere();
  const first = await startRunner(
    agent.id,
    agent.session,
    agent.env,
    holder.link(),
  );
  await until(agent, (r) => r.activity === "idle");

  const got = await call(agent, { type: "sessions" });
  expect(got).toEqual({
    ok: true,
    sessions: [
      {
        id: "ba3ccda2-87a8-4519-b1a1-0ee9dfd1b5b4",
        cwd: "/tmp/ama-agy-e11/projA",
        title: "Remembering the Word Cedar",
        updatedAt: Date.parse("2026-11-26T18:49:29Z"),
      },
      {
        id: "6555fe0e-6cfb-471b-80c9-fbf8e8c05b29",
        cwd: "/tmp/ama-agy-e11/projA",
        title: "Remember the word CEDAR. Reply with OK only.",
        updatedAt: Date.parse("2026-11-26T18:49:28Z"),
      },
      {
        id: "888afd90-5dc8-43d7-bf37-d2549ef4802d",
        cwd: "/tmp/ama-agy-e11/projB",
        title: "Remembering The Word Maple",
        updatedAt: Date.parse("2026-11-26T18:49:21Z"),
      },
    ],
  });

  // Still works after a logic reload on the attached agy process.
  const { runner } = await reload(agent, first, holder);
  runners.push(runner);
  expect(await call(agent, { type: "sessions" })).toEqual({
    ok: true,
    sessions: [
      {
        id: "6555fe0e-6cfb-471b-80c9-fbf8e8c05b29",
        cwd: "/tmp/ama-agy-e11/projA",
        title: "After reload",
        updatedAt: Date.parse("2026-11-26T18:50:00Z"),
      },
    ],
  });

  // A harness without adapter.sessions refuses cleanly.
  const plain = await newAgent({});
  await run(plain);
  await until(plain, (r) => r.activity === "idle");
  expect(await call(plain, { type: "sessions" })).toMatchObject({
    ok: false,
    error: "unsupported",
  });
});

test("the MCP requests ask the harness, keep its servers' issues in the record, and answer during a turn", async () => {
  const servers = [
    { name: "docs", status: "connected", tools: [{ name: "search" }] },
    // A sign-in that takes long enough for the check of its wait.
    { name: "linear", status: "needs-auth", loginMs: 1000 },
    {
      name: "broken",
      status: "failed",
      error: "ENOENT",
      reconnectError: "still ENOENT",
    },
    { name: "flaky", status: "failed", error: "timeout" },
  ];
  const agent = await newAgent({
    profile: {
      name: "fake",
      command: process.execPath,
      args: [FAKE_HARNESS],
      env: { AMA_FAKE_MCP: JSON.stringify(servers) },
    },
  });
  await run(agent);
  // The harness tells its issues at its start, before anybody asks.
  const started = await until(agent, (r) => r.activity === "idle");
  expect(started.mcpIssues).toEqual([
    { name: "linear", status: "needs-auth" },
    { name: "broken", status: "failed", error: "ENOENT" },
    { name: "flaky", status: "failed", error: "timeout" },
  ]);
  expect(await call(agent, { type: "mcp-status" })).toEqual({
    ok: true,
    supported: true,
    servers: [
      { name: "docs", status: "connected", tools: [{ name: "search" }] },
      { name: "linear", status: "needs-auth" },
      { name: "broken", status: "failed", error: "ENOENT" },
      { name: "flaky", status: "failed", error: "timeout" },
    ],
  });

  // A turn runs on while the MCP requests answer.
  const held = join(root, "held");
  await call(agent, { type: "prompt", text: `hold ${held}` });
  await until(agent, (r) => r.activity === "working");
  expect(await call(agent, { type: "mcp-reconnect", name: "flaky" })).toEqual({
    ok: true,
  });
  expect((await readRecord(agent.dir))?.mcpIssues).toEqual([
    { name: "linear", status: "needs-auth" },
    { name: "broken", status: "failed", error: "ENOENT" },
  ]);
  expect(
    await call(agent, { type: "mcp-reconnect", name: "broken" }),
  ).toMatchObject({ ok: false, error: "failed", message: "still ENOENT" });
  expect(
    (await readRecord(agent.dir))?.mcpIssues?.find((i) => i.name === "broken"),
  ).toEqual({ name: "broken", status: "failed", error: "still ENOENT" });
  expect(await call(agent, { type: "mcp-reconnect", name: "" })).toMatchObject({
    ok: false,
    error: "bad_request",
  });
  expect(
    await call(agent, { type: "mcp-toggle", name: "broken", enabled: "no" }),
  ).toMatchObject({ ok: false, error: "bad_request" });
  expect(
    await call(agent, { type: "mcp-toggle", name: "broken", enabled: false }),
  ).toEqual({ ok: true });
  expect((await readRecord(agent.dir))?.mcpIssues).toEqual([
    { name: "linear", status: "needs-auth" },
  ]);

  const login = await call(agent, { type: "mcp-login", name: "linear" });
  const { loginId, authUrl } = login;
  expect(login.ok).toBe(true);
  expect(loginId).toMatch(/^[0-9a-f-]{36}$/);
  expect(authUrl).toStartWith("https://auth.example/fake-mcp/linear");
  const status = async () => call(agent, { type: "mcp-login-status", loginId });
  expect(await status()).toEqual({ ok: true, state: "awaiting-auth", authUrl });
  // None is left, so the record holds no field of them.
  const signedIn = await until(agent, (r) => !("mcpIssues" in r));
  expect(signedIn.activity).toBe("working");
  expect(await status()).toEqual({ ok: true, state: "completed", authUrl });
  expect(
    await call(agent, { type: "mcp-login-status", loginId: "nope" }),
  ).toMatchObject({ ok: false, error: "not_found" });

  await writeFile(held, "");
  await until(agent, (r) => r.activity === "idle" && r.turns === 1);
  expect(await call(agent, { type: "mcp-reload" })).toEqual({ ok: true });
  expect(
    await call(agent, { type: "mcp-toggle", name: "nope", enabled: true }),
  ).toMatchObject({ ok: false, error: "failed" });
});

// Merges (BRIEF.org, "Merges"), from a source's Claude Code transcript
// into a fake agent on one of its own, which the fake appends to.

test("a merge of turns appends the source's new turns as history, and starts no turn", async () => {
  const { agent, record } = await switchable();
  const sourceId = crypto.randomUUID();
  await claudeTranscript(root, "fake-src", sourceId);
  const source = {
    agent: "source-agent",
    name: "the source",
    harness: "claude",
    model: "opus",
    conversation: claudeConversation("fake-src", sourceId),
  };
  const merge = { type: "merge", source, from: 0, way: "turns" };
  const preview = await call(agent, { ...merge, preview: true });
  expect(preview).toMatchObject({
    ok: true,
    from: 0,
    blocks: [
      { kind: "prompt", text: "Name a color." },
      { kind: "reply", text: "Teal." },
    ],
    turns: { prompts: 1, replies: 1, calls: 0, tokens: 6 },
    as: "history",
  });
  const upto = preview.upto as number;
  expect(upto).toBeGreaterThan(0);
  // A source without a turn after where its line left brings nothing.
  expect(
    await call(agent, { ...merge, from: null, preview: true }),
  ).toMatchObject({ ok: true, from: upto, upto, blocks: [] });
  expect(await call(agent, { ...merge, from: null })).toMatchObject({
    ok: false,
    error: "nothing_new",
  });

  const merged = await call(agent, merge);
  expect(merged).toMatchObject({ ok: true, as: "history", queued: false });
  expect(merged.merge).toMatch(MERGE_ID);
  const after = (await call(agent, { type: "get" })).record as AgentRecord;
  expect(after).toMatchObject({
    seq: record.seq + 1,
    turns: record.turns,
    activity: "idle",
    queue: [],
    conversation: record.conversation,
    merges: [{ source: "source-agent", name: "the source", turns: null }],
  });
  // The target reads the merge's divider, the merged turns, and its end.
  const conversation = after.conversation as Conversation;
  const [stint] = await activeEntries(conversation, null, null);
  const read = await branchEntries(conversation, null, 0, null);
  const shown = (await Promise.resolve(stint?.entries ?? [])).map((e) => [
    e.kind,
    e.kind === "divider" ? e.label : "",
  ]);
  expect(shown).toEqual([
    ["prompt", ""],
    ["reply", ""],
    ["divider", "Merged from the source"],
    ["prompt", ""],
    ["reply", ""],
    ["divider", "End of the merge from the source"],
  ]);
  // A merge from the target leaves out what the target got by a merge.
  expect(read.stints.flatMap((s) => s.entries).map((e) => e.kind)).toEqual([
    "prompt",
    "reply",
  ]);
  // The next merge starts after the first one's upto.
  expect(await call(agent, merge)).toMatchObject({
    ok: false,
    error: "nothing_new",
  });
  await nextTurnIsOurs(agent, record.turns);
});

test("a merge from a source that got a merge as a prompt brings its reply, not that merge", async () => {
  const { agent } = await switchable();
  const sourceId = crypto.randomUUID();
  const got = mergeMarkerText({
    id: newMergeId(),
    way: "message",
    source: { agent: "third", name: "a third", harness: "pi", model: null },
    upto: 5,
  });
  await claudeTranscript(root, "fake-src", sourceId, [
    ["Name a color.", "Teal."],
    [`${got}\n\nThe third found the leak.`, "Noted: the leak."],
  ]);
  const source = {
    agent: "source-agent",
    name: "the source",
    harness: "claude",
    model: "opus",
    conversation: claudeConversation("fake-src", sourceId),
  };
  const plan = await call(agent, {
    type: "merge",
    source,
    from: 0,
    way: "turns",
    preview: true,
  });
  expect(
    (plan.blocks as { kind: string; text: string }[]).map((b) => b.text),
  ).toEqual(["Name a color.", "Teal.", "Noted: the leak."]);
});

test("a merge of turns that stopped before its end counts as none", async () => {
  const { agent, transcript } = await switchable();
  const sourceId = crypto.randomUUID();
  await claudeTranscript(root, "fake-src", sourceId);
  const source = {
    agent: "source-agent",
    name: "the source",
    harness: "claude",
    model: "opus",
    conversation: claudeConversation("fake-src", sourceId),
  };
  // The opening marker of a merge from the source, up to far beyond its
  // end, without the end marker: the harness took none of its turns.
  const lines = readFileSync(transcript, "utf8").trim().split("\n");
  const last = JSON.parse(lines.at(-1) ?? "{}");
  const { conversation: _, ...named } = source;
  const opening = mergeMarkerText({
    id: newMergeId(),
    way: "turns",
    source: named,
    upto: 1_000_000,
  });
  writeFileSync(
    transcript,
    `${JSON.stringify({
      type: "user",
      uuid: crypto.randomUUID(),
      parentUuid: last.uuid,
      sessionId: last.sessionId,
      timestamp: "2026-11-25T10:01:00.000Z",
      message: { role: "user", content: opening },
    })}\n`,
    { flag: "a" },
  );
  expect(
    await call(agent, {
      type: "merge",
      source,
      from: 0,
      way: "turns",
      preview: true,
    }),
  ).toMatchObject({ ok: true, from: 0, turns: { prompts: 1, replies: 1 } });
});

test("a merge of turns waits for the turn's end, ahead of the queued prompts", async () => {
  const { agent } = await switchable();
  const sourceId = crypto.randomUUID();
  await claudeTranscript(root, "fake-src", sourceId);
  const source = {
    agent: "source-agent",
    name: "the source",
    harness: "claude",
    model: "opus",
    conversation: claudeConversation("fake-src", sourceId),
  };
  const hold = join(root, "release-merge");
  await call(agent, { type: "prompt", text: `hold ${hold}` });
  await until(agent, (r) => r.activity === "working");
  await call(agent, { type: "prompt", text: "after" });
  const merged = await call(agent, {
    type: "merge",
    source,
    from: 0,
    way: "turns",
  });
  expect(merged).toMatchObject({ ok: true, as: "history", queued: true });
  const queued = (await call(agent, { type: "get" })).record as AgentRecord;
  expect(queued.queue.map((p) => [p.text, p.merge?.id])).toEqual([
    ["Merge of the turns of the source", merged.merge as string],
    ["after", undefined],
  ]);
  // A steer of the queue takes the prompts, and leaves a merge as a prompt
  // for after the turn.
  expect(
    await call(agent, {
      type: "merge",
      source,
      from: 0,
      way: "message",
      text: "We found the leak.",
    }),
  ).toMatchObject({ ok: true, as: "prompt" });
  expect(await call(agent, { type: "steer-queue" })).toMatchObject({
    ok: true,
  });
  const steered = (await call(agent, { type: "get" })).record as AgentRecord;
  expect(
    steered.queue.map((p) => p.merge?.id ?? p.text.split("\n\n").at(-1)),
  ).toEqual([merged.merge as string, "We found the leak."]);
  writeFileSync(hold, "");
  // "after" went into the held turn, and the merge as a prompt runs after
  // the merge of turns.
  const done = await until(
    agent,
    (r) => r.queue.length === 0 && r.turns >= 2 && r.activity === "idle",
  );
  expect(done.activity).not.toBe("closed");
  const [stint] = await activeEntries(
    done.conversation as Conversation,
    null,
    null,
  );
  expect(
    stint?.entries.filter((e) => e.kind === "divider").map((e) => e.label),
  ).toEqual(["Merged from the source", "End of the merge from the source"]);
});

test("a merge by message or by blocks is a prompt with the merge's marker", async () => {
  const { agent } = await switchable();
  const sourceId = crypto.randomUUID();
  await claudeTranscript(root, "fake-src", sourceId);
  const source = {
    agent: "source-agent",
    name: "the source",
    harness: "claude",
    model: "opus",
    conversation: claudeConversation("fake-src", sourceId),
  };
  const message = await call(agent, {
    type: "merge",
    source,
    from: 0,
    way: "message",
    text: "We found the leak.",
  });
  expect(message).toMatchObject({ ok: true, as: "prompt" });
  const { blocks } = await call(agent, {
    type: "merge",
    source,
    from: 0,
    way: "blocks",
    preview: true,
  });
  const reply = (blocks as { at: number; kind: string }[]).find(
    (b) => b.kind === "reply",
  );
  expect(
    await call(agent, {
      type: "merge",
      source,
      from: 0,
      way: "blocks",
      blocks: [reply?.at],
    }),
  ).toMatchObject({ ok: true, as: "prompt" });
  // The fake got both as prompts, one after the other.
  const done = await until(
    agent,
    (r) => r.turns === 2 && r.activity === "idle",
  );
  // The record notes the newest merge of the source, for the overview's
  // marks. The source has no record here, so its turns are unknown.
  expect(done.merges).toEqual([
    {
      source: "source-agent",
      name: "the source",
      at: expect.any(Number),
      turns: null,
    },
  ]);
  const log = readFileSync(join(agent.dir, "runner.log"), "utf8");
  expect(log).toContain("We found the leak.");
  expect(log).toContain("--- Claude Code · opus");
  expect(log).toContain("Teal.");
  expect(
    await call(agent, {
      type: "merge",
      source,
      from: 0,
      way: "blocks",
      blocks: [reply?.at, 1],
    }),
  ).toMatchObject({
    ok: false,
    error: "bad_request",
    message: expect.stringContaining("the blocks at 1 are none"),
  });
  expect(
    await call(agent, { type: "merge", source, from: 0, way: "message" }),
  ).toMatchObject({ ok: false, error: "bad_request" });
  expect(
    await call(agent, {
      type: "merge",
      source,
      from: 0,
      way: "blocks",
      blocks: [],
    }),
  ).toMatchObject({ ok: false, error: "bad_request" });
});

test("keep-warm refreshes a warm cache via side questions, stops at deadline or off, and clears on model switch", async () => {
  const { agent } = await idleAgent({
    profile: {
      name: "fake",
      command: process.execPath,
      args: [FAKE_HARNESS, "--cache-life", "1"],
      env: {},
    },
  });

  // Refused before any model call.
  expect(
    await call(agent, { type: "keep-warm", until: Date.now() + 60_000 }),
  ).toMatchObject({ ok: false, error: "no_cache" });

  // Run one turn to establish a 1-second prompt cache.
  await call(agent, { type: "prompt", text: "hi" });
  const afterTurn = await until(
    agent,
    (r) => r.turns === 1 && r.activity === "idle" && r.cache !== undefined,
  );
  const initialCacheAt = afterTurn.cache?.at ?? 0;

  // Enable keep-warm for 1.6s: with 1s life and 150ms lead, one ping fires at ~850ms
  // and covers the 1.6s deadline, then clears once the deadline passes.
  const deadline = Date.now() + 1_600;
  expect(
    await call(agent, { type: "keep-warm", until: deadline }),
  ).toMatchObject({ ok: true, keepWarm: { until: deadline, pings: 0 } });

  // Wait for at least one keep-warm ping to bump cache.at and keepWarm.pings.
  const warmed = await until(agent, (r) => (r.keepWarm?.pings ?? 0) >= 1);
  expect(warmed.cache?.at).toBeGreaterThan(initialCacheAt);
  expect(warmed.keepWarm?.lastAt).toBeGreaterThanOrEqual(initialCacheAt);
  // Side question ping does not add turns.
  expect(warmed.turns).toBe(1);

  // Once deadline passes, keepWarm clears itself.
  await until(agent, (r) => r.keepWarm === undefined);

  // Run another turn so cache is warm again, enable keep-warm, then cancel with null.
  await call(agent, { type: "prompt", text: "hi2" });
  await until(agent, (r) => r.turns === 2 && r.activity === "idle");
  expect(
    await call(agent, { type: "keep-warm", until: Date.now() + 60_000 }),
  ).toMatchObject({ ok: true });
  expect(await call(agent, { type: "keep-warm", until: null })).toMatchObject({
    ok: true,
  });
  expect((await call(agent, { type: "get" })).record?.keepWarm).toBeUndefined();

  // Changing model clears keepWarm as well as cache.
  await call(agent, { type: "prompt", text: "hi3" });
  await until(agent, (r) => r.turns === 3 && r.activity === "idle");
  expect(
    await call(agent, { type: "keep-warm", until: Date.now() + 60_000 }),
  ).toMatchObject({ ok: true });
  await call(agent, { type: "set", model: "fake-2" });
  const afterSwitch = (await call(agent, { type: "get" })).record;
  expect(afterSwitch?.cache).toBeUndefined();
  expect(afterSwitch?.keepWarm).toBeUndefined();
});

for (const [usage, expected] of [
  ["120030:119900", 119_900],
  ["120030:120020", 120_000],
  ["120000:0", "cache missed on refresh (0% cached)"],
  ["90000:90000", "sample prompt shrank (90k vs 120k tokens)"],
  ["null", "the refresh returned no token usage"],
] as const) {
  test(`keep-warm verifies sample usage ${usage} before advancing the cache`, async () => {
    const { agent } = await idleAgent({
      profile: {
        name: "fake",
        command: process.execPath,
        args: [FAKE_HARNESS, "--cache-life", "1", "--warm-cache", usage],
        env: {},
      },
    });
    await call(agent, { type: "prompt", text: "hi" });
    const before = await until(
      agent,
      (r) => r.turns === 1 && r.activity === "idle",
    );
    expect(
      await call(agent, { type: "keep-warm", until: Date.now() + 60_000 }),
    ).toMatchObject({ ok: true, keepWarm: { pings: 0 } });
    const after = await until(
      agent,
      (r) => r.keepWarm?.pings === 1 || r.notes.length > before.notes.length,
    );
    expect(after.turns).toBe(before.turns);
    if (typeof expected === "string") {
      expect(after.keepWarm).toBeUndefined();
      expect(after.notes.at(-1)?.text).toBe(
        `Keep cache warm stopped: ${expected}`,
      );
      expect(after.cache).toEqual(before.cache);
    } else {
      expect(after.keepWarm?.pings).toBe(1);
      expect(after.cache?.at).toBeGreaterThan(before.cache?.at ?? 0);
      expect(after.cache).toMatchObject({ prompt: 120_000, read: expected });
    }
  });
}

test("Fast stays with the selected Codex model", async () => {
  const { agent } = await idleAgent(codexReplay("new-thread"));
  await call(agent, { type: "set", model: "gpt-6.3-astra", fast: true });
  expect((await call(agent, { type: "get" })).record?.fast).toBe(true);
  await call(agent, { type: "set", model: "gpt-6-luna" });
  expect((await call(agent, { type: "get" })).record?.fast).toBeUndefined();
});

test("Codex enforces the Astra cap and clears its cache on reset to Luna", async () => {
  const { agent } = await idleAgent(codexReplay("new-thread"));
  const warm = (until: number) => call(agent, { type: "keep-warm", until });
  const hour = 3_600_000;
  expect(await warm(Date.now() + hour)).toMatchObject({
    ok: false,
    error: "unsupported",
  });
  await call(agent, { type: "set", model: "gpt-6.3-astra" });
  await call(agent, { type: "prompt", text: "hi" });
  const before = await until(agent, (r) => r.turns === 1);
  expect(await warm(Date.now() + 4 * hour + 120_000)).toMatchObject({
    ok: false,
    error: "bad_request",
  });
  const cap = Date.now() + 4 * hour;
  expect(await warm(cap + 30_000)).toMatchObject({ ok: true });
  const deadline = (await call(agent, { type: "get" })).record?.keepWarm?.until;
  expect(deadline).toBeGreaterThanOrEqual(cap);
  expect(deadline).toBeLessThanOrEqual(Date.now() + 4 * hour);
  await call(agent, { type: "set", model: null });
  const reset = (await call(agent, { type: "get" })).record;
  expect(reset?.model).toBe("gpt-6-luna");
  expect(reset?.cache).toBeUndefined();
  expect(reset?.keepWarm).toBeUndefined();
  expect(before.cache?.life).toBe(7200);
});

function codexTurn(id: string, inputTokens: number, cachedInputTokens: number) {
  const turn = { id, status: "inProgress" };
  const last = { inputTokens, cachedInputTokens };
  return [
    ...rpc("turn/start", { turn }),
    notify("turn/started", { turn }),
    notify("thread/tokenUsage/updated", {
      turnId: id,
      tokenUsage: { total: last, last },
    }),
    notify("turn/completed", { turn: { id, status: "completed" } }),
  ];
}

for (const change of ["restart", "turn", "extend", "small prompt"] as const) {
  test(`keep-warm handles a pending Codex sample: ${change}`, async () => {
    const file = join(root, "sample.jsonl");
    const small = change === "small prompt";
    const model = "gpt-6.3-astra";
    await writeFile(
      file,
      [
        ...rpc("initialize", {}),
        JSON.stringify({ dir: "in", msg: { method: "initialized" } }),
        ...rpc("thread/start", {
          thread: { id: "thread" },
          model,
          reasoningEffort: "low",
        }),
        ...codexTurn("first", small ? 900 : 13_660, 0),
        ...rpc("thread/turns/list", {
          data: [{ id: "first", status: "completed" }],
        }),
        ...(change === "turn" ? codexTurn("next", 25_000, 13_600) : []),
        ...rpc("thread/sample", {
          inputTokens: small ? 900 : 14_000,
          cachedInputTokens: small || change === "restart" ? 0 : 13_650,
        }),
      ].join("\n"),
    );
    const agent = await newAgent(codexReplay(file));
    // Hold the sample until the competing change has reached the runner.
    const pending = Promise.withResolvers<() => void>();
    const link = holderHere().link();
    const spawn = link.spawn;
    link.spawn = (spec) => {
      const child = spawn(spec);
      const write = child.write;
      child.write = (line) => {
        if (JSON.parse(line).method === "thread/sample")
          pending.resolve(() => write(line));
        else write(line);
      };
      return child;
    };
    runners.push(await startRunner(agent.id, agent.session, agent.env, link));
    await until(agent, (r) => r.activity === "idle");
    await call(agent, { type: "prompt", text: "hi" });
    const before = await until(agent, (r) => r.turns === 1);
    const warm = (until: number | null) =>
      call(agent, { type: "keep-warm", until });
    try {
      setSystemTime(Date.now() + 51 * 60_000);
      let deadline = Date.now() + 2 * 3_600_000;
      expect(await warm(deadline)).toMatchObject({ ok: true });
      const release = await pending.promise;
      let cache = before.cache;
      if (change === "restart") {
        expect(await warm(null)).toMatchObject({ ok: true });
        // The new deadline is covered, so only the stale sample can finish.
        deadline = Date.now() + 60_000;
        expect(await warm(deadline)).toMatchObject({ ok: true });
      } else if (change === "turn") {
        await call(agent, { type: "prompt", text: "next" });
        cache = (await until(agent, (r) => r.turns === 2)).cache;
        expect(cache?.prompt).toBe(25_000);
      } else if (change === "extend") {
        await call(agent, { type: "set", model: null });
        expect((await call(agent, { type: "get" })).record).toMatchObject({
          model,
          cache,
          keepWarm: { until: deadline, pings: 0 },
        });
        deadline += 3_600_000;
        expect(await warm(deadline)).toMatchObject({ ok: true });
      }
      release();
      // A round trip on the same connection puts the sample response behind us.
      expect(await call(agent, { type: "mcp-status" })).toMatchObject({
        ok: true,
      });
      const after = (await call(agent, { type: "get" })).record;
      if (small) {
        expect(after?.keepWarm).toBeUndefined();
        expect(after?.notes.at(-1)?.text).toContain(
          "cache missed on refresh (0% cached)",
        );
      } else {
        expect(after?.keepWarm).toMatchObject({
          until: deadline,
          pings: change === "extend" ? 1 : 0,
        });
        expect(after?.notes).toEqual(before.notes);
      }
      if (change !== "extend") expect(after?.cache).toEqual(cache);
    } finally {
      setSystemTime();
    }
  });
}
