// The machine client runs the real `ama` behind a stand-in for the SSH
// prefix: `env` with a PATH that holds an `ama` script, and the state and
// runtime folders of this test. A runner is a stand-in socket that echoes
// each request, so no harness and no unit runs.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentDir, sessionPaths, socketFile } from "../runner/paths.ts";
import {
  type AgentRecord,
  PROTO,
  writeRecord,
  writeWorkspace,
} from "../runner/record.ts";
import { SELF } from "../runner/units.ts";
import { LogBuffer } from "./log-buffer.ts";
import {
  amaCommand,
  CommandFailed,
  connectMachine,
  type MachineClient,
  type MachineEvent,
  type Target,
  Unreachable,
} from "./machine.ts";
import { resumeAfterBoot } from "./reboot.ts";

const MAIN = new URL("../main.ts", import.meta.url).pathname;

let root: string;
let bin: string;
let count = 0;
const clients: MachineClient[] = [];
const servers: Server[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-machine-"));
  bin = join(root, "bin");
  await mkdir(bin);
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.stop();
  for (const server of servers.splice(0)) server.close();
  await rm(root, { recursive: true });
});

const env = () => ({
  AMA_STATE_DIR: join(root, "state"),
  AMA_RUNTIME_DIR: join(root, "run"),
});

/** A machine whose `ama` is the script `body`, as the real one or a stand-in. */
async function machine(
  body = `exec ${process.execPath} ${MAIN} "$@"`,
): Promise<Target> {
  await writeFile(join(bin, "ama"), `#!/bin/sh\n${body}\n`);
  await chmod(join(bin, "ama"), 0o755);
  return {
    id: "m1",
    label: "m1",
    session: `ama-test-${process.pid}-${++count}`,
    ssh: [
      "env",
      `PATH=${bin}`,
      `HOME=${root}`,
      ...Object.entries(env()).map(([key, value]) => `${key}=${value}`),
    ],
  };
}

/** Follows the target, and keeps its events. */
function follow(target: Target) {
  const events: MachineEvent[] = [];
  const client = connectMachine(target, (e) => events.push(e), {
    retryMs: 50,
  });
  clients.push(client);
  /** Waits for the first event from `from` on that fits, and returns its index. */
  async function until(
    fits: (event: MachineEvent) => boolean,
    from = 0,
  ): Promise<number> {
    for (let i = 0; i < 500; i++) {
      const at = events.findIndex((e, j) => j >= from && fits(e));
      if (at >= 0) return at;
      await Bun.sleep(20);
    }
    throw new Error(`no fitting event in ${JSON.stringify(events)}`);
  }
  return { client, events, until };
}

/** An open agent's record, and a socket that lives and echoes each request. */
async function openAgent(target: Target, id: string): Promise<Server> {
  const paths = sessionPaths(target.session as string, env());
  const dir = agentDir(paths, id);
  await mkdir(dir, { recursive: true });
  await mkdir(paths.sockets, { recursive: true });
  const record: AgentRecord = {
    proto: PROTO,
    rev: 1,
    id,
    session: target.session as string,
    harness: "fake",
    profile: { name: "fake", command: "fake", args: [], env: {} },
    cwd: root,
    name: id,
    workspace: { id: "w1", name: "tests", folder: root },
    parent: null,
    createdAt: Date.now(),
    model: null,
    effort: null,
    permissionMode: null,
    conversation: null,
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
  };
  await writeRecord(dir, record);
  const server = createServer({ allowHalfOpen: true }, (conn) => {
    let text = "";
    conn.setEncoding("utf8");
    // A check whether the runner lives sends nothing and ends its side.
    conn.on("end", () => conn.end());
    conn.on("data", (chunk) => {
      text += chunk;
      if (text.includes("\n")) {
        conn.end(`${JSON.stringify({ ok: true, got: JSON.parse(text) })}\n`);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(socketFile(paths, id), resolve),
  );
  return server;
}

test("ama runs as this code here, and from the PATH on another machine", () => {
  const here: Target = { id: "local", label: "here", session: "s1", ssh: null };
  expect(amaCommand(here, ["agent", "watch"])).toEqual([
    ...SELF,
    "agent",
    "watch",
    "--session",
    "s1",
  ]);
  const there = { ...here, ssh: ["ssh", "-T", "box"] };
  expect(amaCommand(there, ["agent", "list"])).toEqual([
    "ssh",
    "-T",
    "box",
    "ama",
    "agent",
    "list",
    "--session",
    "s1",
  ]);
  expect(() => amaCommand({ ...here, session: undefined }, [])).toThrow(
    "the machine here has no session",
  );
});

test("the feed gives a snapshot and then each change", async () => {
  const target = await machine();
  const paths = sessionPaths(target.session as string, env());
  await mkdir(paths.workspaces, { recursive: true });
  await writeWorkspace(paths.workspaces, {
    id: "w1",
    name: "tests",
    folder: root,
    order: 1,
  });
  await openAgent(target, "a1");
  const { events, until } = follow(target);
  const at = await until((e) => e.type === "snapshot");
  expect(events[at]).toMatchObject({
    type: "snapshot",
    proto: PROTO,
    problem: null,
    facts: true,
    agents: [{ id: "a1", activity: "idle" }],
    workspaces: [{ id: "w1", name: "tests" }],
  });
  await writeWorkspace(paths.workspaces, {
    id: "w2",
    name: "more",
    folder: root,
    order: 2,
  });
  await until((e) => e.type === "workspace" && e.workspace.id === "w2", at);
});

test("a call passes the page's request on, and a refusing socket brings a fresh snapshot", async () => {
  const target = await machine();
  const server = await openAgent(target, "a1");
  const { client, events, until } = follow(target);
  const first = await until((e) => e.type === "snapshot");

  const request = { type: "read", id: "page-1", at: 1234, turns: 0 };
  expect(await client.call("a1", request)).toEqual({ ok: true, got: request });

  // The runner dies, which the watch would see only at its next check.
  await new Promise((resolve) => server.close(resolve));
  const answer = await client.call("a1", { type: "read", turns: 0 });
  expect(answer).toMatchObject({ ok: false, error: "not_open" });
  const fresh = await until((e) => e.type === "snapshot", first + 1);
  expect(events[fresh]).toMatchObject({ agents: [] });
  // A refresh is no break.
  expect(events.some((e) => e.type === "offline")).toBe(false);
});

test("a stream passes each part of the reply on, connects again after a reload, and ends with null", async () => {
  const target = await machine();
  const paths = sessionPaths(target.session as string, env());
  await mkdir(paths.sockets, { recursive: true });
  // A runner's logic that sends two lines and leaves, as at a reload, and
  // then the next one, which ends its stream as the agent closes.
  let logic = 0;
  const lines = [
    [
      { ok: true, stream: true },
      { reply: { id: "m1", at: 0, text: "Hel" } },
      { reply: { id: "m1", at: 3, text: "lo" } },
    ],
    [{ ok: true, stream: true }, { odd: 1 }, { reply: null }],
  ];
  const server = createServer({ allowHalfOpen: true }, (conn) => {
    conn.once("data", () => {
      const own = lines[logic++] ?? [];
      conn.end(own.map((line) => `${JSON.stringify(line)}\n`).join(""));
      if (logic === lines.length) server.close();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(socketFile(paths, "a1"), resolve),
  );
  const { client } = follow(target);
  const parts: unknown[] = [];
  client.stream("a1", (part) => parts.push(part));
  for (let i = 0; i < 300 && parts.length < 4; i++) await Bun.sleep(20);
  // A line of another shape goes nowhere. The closed socket ends the
  // stream, which says that no reply runs.
  expect(parts).toEqual([
    { id: "m1", at: 0, text: "Hel" },
    { id: "m1", at: 3, text: "lo" },
    null,
    null,
  ]);
});

test("a stopped stream passes nothing on", async () => {
  const target = await machine("sleep 5");
  const { client } = follow(target);
  const parts: unknown[] = [];
  client.stream("a1", (part) => parts.push(part)).stop();
  await Bun.sleep(100);
  expect(parts).toEqual([]);
});

test("a call that SSH could not bring to the machine throws Unreachable, and one that ama failed does not", async () => {
  // ssh ends with 255 when it cannot reach the machine.
  const offline = await machine('echo "ssh: connect timed out" >&2; exit 255');
  const call = follow(offline).client.call("a1", { type: "read", turns: 0 });
  await expect(call).rejects.toBeInstanceOf(Unreachable);
  await expect(call).rejects.toThrow("ssh: connect timed out");

  const broken = await machine('echo "the agent a1 closed" >&2; exit 1');
  const failed = follow(broken).client.call("a1", { type: "read", turns: 0 });
  await expect(failed).rejects.toThrow("the agent a1 closed");
  await expect(failed).rejects.not.toBeInstanceOf(Unreachable);
});

test("a machine that cannot run the watch shows why, and the client tries again", async () => {
  const target = await machine('echo "ama: no such command" >&2; exit 2');
  const { events, until } = follow(target);
  const at = await until((e) => e.type === "offline");
  expect(events[at]).toMatchObject({ reason: "ama: no such command" });
  await until((e) => e.type === "offline", at + 1);

  // The machine gets its ama, and the next try connects.
  await machine(`exec ${process.execPath} ${MAIN} "$@"`);
  await until((e) => e.type === "snapshot");
});

test("a feed that ends without its snapshot gives way to the watch for one connection", async () => {
  const snapshot = JSON.stringify({
    type: "snapshot",
    proto: PROTO,
    session: "s",
    agents: [],
    workspaces: [],
  });
  const hello = JSON.stringify({
    type: "hello",
    proto: PROTO,
    feed: 1,
    session: "s",
  });
  // An ama without the feed, and a feed that fails after its hello. The
  // watch ends after its snapshot, so the client connects again.
  for (const feed of [
    'echo "ama: no command agent feed" >&2; exit 2',
    `echo '${hello}'; exit 1`,
  ]) {
    const calls = join(bin, "calls");
    await writeFile(calls, "");
    const target = await machine(`echo "$2" >> ${calls}
case "$2" in
  feed) ${feed} ;;
  watch) echo '${snapshot}'; exit 1 ;;
esac`);
    const { events, until, client } = follow(target);
    const at = await until((e) => e.type === "snapshot");
    expect(events[at]).toMatchObject({ facts: false, problem: null });
    await until((e) => e.type === "snapshot", at + 1);
    client.stop();
    const seen = (await Bun.file(calls).text()).split("\n").slice(0, 4);
    expect(seen).toEqual(["feed", "watch", "feed", "watch"]);
  }
});

test("a machine whose ama is too old shows that it needs a deploy", async () => {
  const old = JSON.stringify({
    type: "snapshot",
    proto: PROTO - 1,
    session: "s",
    agents: [],
    workspaces: [],
  });
  const target = await machine(`echo '${old}'; cat >/dev/null`);
  const { events, until } = follow(target);
  const at = await until((e) => e.type === "snapshot");
  expect(events[at]).toMatchObject({
    problem: expect.stringContaining("needs a deploy"),
  });
});

test("a command that SSH could not bring to the machine throws Unreachable, which is a failed command", async () => {
  const offline = await machine(
    'echo partial; echo "ssh: connect timed out" >&2; exit 255',
  );
  const run = follow(offline).client.run(["agent", "list"]);
  await expect(run).rejects.toBeInstanceOf(Unreachable);
  await expect(run).rejects.toBeInstanceOf(CommandFailed);
  await expect(run).rejects.toThrow("ssh: connect timed out");

  const broken = await machine(
    'echo "ama: no command agent search" >&2; exit 2',
  );
  const failed = follow(broken).client.run(["agent", "search", "--json"]);
  await expect(failed).rejects.toBeInstanceOf(CommandFailed);
  await expect(failed).rejects.not.toBeInstanceOf(Unreachable);
});

test("run returns a command's output, and throws with its error", async () => {
  const target = await machine();
  const { client } = follow(target);
  const created = JSON.parse(
    await client.run(["workspace", "create", "--name", "w", "--folder", root]),
  );
  expect(created).toMatchObject({ name: "w", folder: root });
  await expect(client.run(["agent", "wait", "nope"])).rejects.toThrow(
    "no agent nope",
  );
});

test("a resume after a boot that fails for one agent still names those that it resumed", async () => {
  const line = JSON.stringify({ id: "a1" });
  const target = await machine(
    `echo '${line}'; echo "the agent a2 did not resume: gone" >&2; exit 1`,
  );
  const { client } = follow(target);
  expect(await resumeAfterBoot(client, true)).toEqual({
    resumed: ["a1"],
    error: "the agent a2 did not resume: gone",
  });
});

test("records watch connect, stderr lines, and disconnect in its optional log buffer", async () => {
  const log = new LogBuffer(50);
  const target = await machine('echo "ssh warning line" >&2; exit 1');
  const client = connectMachine(target, () => {}, { retryMs: 60_000, log });
  clients.push(client);
  for (let i = 0; i < 100; i++) {
    if (log.slice().entries.some((e) => e.text.includes("Watch disconnected")))
      break;
    await Bun.sleep(20);
  }
  const entries = log.slice().entries;
  expect(entries.some((e) => e.text.includes("Connecting watch"))).toBe(true);
  expect(
    entries.some(
      (e) => e.level === "warn" && e.text.includes("ssh warning line"),
    ),
  ).toBe(true);
  expect(entries.some((e) => e.text.includes("Watch disconnected"))).toBe(true);
});
