// The runner's code runs here in the test process, with its own state and
// runtime folders, stand-ins for direnv and systemctl, and no systemd unit.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    profile: { name: "fake", command: process.execPath, args: [], env: {} },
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
  const reason = (await (await run(again)).done).reason;
  expect(reason).not.toContain("holds the conversation");
});
