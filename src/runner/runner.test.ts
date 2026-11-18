// The runner's code runs here in the test process, with its own state and
// runtime folders, stand-ins for direnv and systemctl, and no systemd unit.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_HARNESS } from "./fake.ts";
import { fakeTools, type Tools } from "./fixtures/tools.ts";
import {
  agentDir,
  type Env,
  type SessionPaths,
  sessionPaths,
  socketFile,
} from "./paths.ts";
import { type AgentRecord, readRecord } from "./record.ts";
import { type Runner, type StartParams, startRunner } from "./runner.ts";

let root: string;
let count = 0;
const runners: Runner[] = [];
const servers: Server[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-runner-"));
});
afterEach(async () => {
  for (const runner of runners.splice(0)) {
    runner.terminate();
    await runner.done;
  }
  for (const server of servers.splice(0)) server.close();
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

/** Sends one request to the runner's socket and returns its answer. */
function call(
  agent: TestAgent,
  request: object,
): Promise<{ ok: boolean; error?: string; record?: AgentRecord }> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(agent.socket);
    let text = "";
    conn.setEncoding("utf8");
    // Ends its side after the request, as a CLI's stdin does.
    conn.on("connect", () => conn.end(`${JSON.stringify(request)}\n`));
    conn.on("data", (chunk) => {
      text += chunk;
    });
    conn.on("end", () => resolve(JSON.parse(text)));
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

test("a start that fails closes the agent with the reason", async () => {
  const agent = await newAgent({ harness: "claude" });
  const runner = await run(agent);
  const closed = await runner.done;
  expect(closed).toMatchObject({
    by: "error",
    reason: "no adapter for the harness claude",
    turn: false,
    call: null,
  });
  const record = await until(agent, (r) => r.closed !== null);
  expect(record.activity).toBe("closed");
  expect(record.run?.pid).toBe(process.pid);
  expect(await Bun.file(agent.socket).exists()).toBe(false);
  const log = await readFile(join(agent.dir, "runner.log"), "utf8");
  expect(log).toContain("closed by error: no adapter for the harness claude");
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
      conversation,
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
  expect(await call(agent, { type: "prompt", text: "hi" })).toMatchObject({
    ok: false,
    error: "busy",
  });
  const done = await until(agent, (r) => r.turns === 1);
  expect(done.activity).toBe("idle");
  expect(done.context).toEqual({ tokens: 1000, window: 200000 });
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
    // The fake takes the request back after 300 ms.
    await call(agent, { type: "prompt", text: `ask ${kind} 300` });
    const asking = await until(agent, (r) => r.requests.length === 1);
    const request = asking.requests[0];
    expect(request?.kind).toBe(kind as never);
    expect(request?.question).toMatchObject({ agent: "fake", tool: kind });
    expect(request?.question.questions.length).toBeGreaterThan(0);
    const after = await until(
      agent,
      (r) => r.requests.length === 0 && r.turns === before.turns + 1,
    );
    // working, the request, its end, and the turn's end.
    expect(after.seq).toBe(before.seq + 4);
  }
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
});

test("a close names the turn and the tool call that ran", async () => {
  const { agent, runner } = await idleAgent();
  await call(agent, { type: "prompt", text: "work 1000; work 1000" });
  await Bun.sleep(100);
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
    expect(closed.by).toBe(by);
    expect(closed.turn).toBe(false);
    await rm(join(root, "bin"), { recursive: true });
    expect((await readRecord(agent.dir))?.closed?.by).toBe(by);
  }
});

test("a resume reopens the record on the same conversation", async () => {
  const { agent, runner, record } = await idleAgent();
  await call(agent, { type: "prompt", text: "hi" });
  await until(agent, (r) => r.turns === 1);
  await call(agent, { type: "close" });
  await runner.done;

  const resumed = await run(agent);
  const reopened = await until(
    agent,
    (r) => r.activity === "idle" && r.closed === null,
  );
  expect(reopened.conversation).toEqual(record.conversation);
  expect(reopened.turns).toBe(1);
  expect(reopened.createdAt).toBe(record.createdAt);
  expect(reopened.run?.startedAt).toBeGreaterThanOrEqual(
    record.run?.startedAt ?? 0,
  );
  const log = await readFile(join(agent.dir, "runner.log"), "utf8");
  expect(log).toContain("resumes the agent");
  resumed.terminate();
  await resumed.done;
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
