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

test("a machine that cannot run the feed shows why, and the client tries again", async () => {
  const target = await machine('echo "ama: no such command" >&2; exit 2');
  const { events, until } = follow(target);
  const at = await until((e) => e.type === "offline");
  expect(events[at]).toMatchObject({
    reason: "ama: no such command",
    beforeSnapshot: true,
  });
  await until((e) => e.type === "offline", at + 1);

  // The machine gets its ama, and the next try connects.
  await machine(`exec ${process.execPath} ${MAIN} "$@"`);
  await until((e) => e.type === "snapshot");
});

test("a feed that ends before its snapshot never falls back to watch, sets beforeSnapshot unless exit 255 or local", async () => {
  const hello = JSON.stringify({
    type: "hello",
    proto: PROTO,
    feed: 1,
    session: "s",
  });
  // An ama without the feed, a feed that fails after its hello, and bad JSON
  // before ready: all stay offline with beforeSnapshot and never call watch.
  for (const body of [
    'echo "ama: no command agent feed" >&2; exit 2',
    `echo '${hello}'; exit 1`,
    'echo "not-json"',
  ]) {
    const calls = join(bin, "calls");
    await writeFile(calls, "");
    const target = await machine(`echo "$2" >> ${calls}\n${body}`);
    const { events, until, client } = follow(target);
    const first = await until((e) => e.type === "offline");
    expect(events[first]).toMatchObject({ beforeSnapshot: true });
    await until((e) => e.type === "offline", first + 1);
    client.stop();
    const seen = (await Bun.file(calls).text()).trim().split("\n");
    expect(seen.every((cmd) => cmd === "feed")).toBe(true);
    expect(seen.length).toBeGreaterThanOrEqual(2);
  }

  // SSH exit 255 (unreachable) sets no beforeSnapshot.
  const unreachable = await machine(
    'echo "ssh: connect timed out" >&2; exit 255',
  );
  const u = follow(unreachable);
  const uAt = await u.until((e) => e.type === "offline");
  expect(u.events[uAt]).toMatchObject({ reason: "ssh: connect timed out" });
  expect(
    (u.events[uAt] as Extract<MachineEvent, { type: "offline" }>)
      .beforeSnapshot,
  ).toBeUndefined();
  u.client.stop();

  // Local machine (ssh: null) sets no beforeSnapshot even if feed fails to start.
  const localBad: Target = {
    id: "local",
    label: "local",
    session: "bad/session",
    ssh: null,
  };
  const loc = follow(localBad);
  const locAt = await loc.until((e) => e.type === "offline");
  expect(
    (loc.events[locAt] as Extract<MachineEvent, { type: "offline" }>)
      .beforeSnapshot,
  ).toBeUndefined();
  loc.client.stop();
});

test("a feed that ends after its snapshot reconnects after backoff without beforeSnapshot, and stop cancels a pending retry", async () => {
  const hello = JSON.stringify({
    type: "hello",
    proto: PROTO,
    feed: 1,
    session: "s",
  });
  const ready = JSON.stringify({
    type: "ready",
    tables: ["agents", "workspaces", "unreadable"],
  });
  const calls = join(bin, "calls");
  await writeFile(calls, "");
  const target = await machine(
    `echo "$2" >> ${calls}\nread have\necho '${hello}'\necho '${ready}'\nexit 1`,
  );
  const { events, until, client } = follow(target);
  const s1 = await until((e) => e.type === "snapshot");
  const off = await until((e) => e.type === "offline", s1 + 1);
  expect(
    (events[off] as Extract<MachineEvent, { type: "offline" }>).beforeSnapshot,
  ).toBeUndefined();
  await until((e) => e.type === "snapshot", off + 1);
  client.stop();

  // Stopping during a pending backoff wait runs no further feed attempts.
  await writeFile(calls, "");
  const failing = await machine(`echo "$2" >> ${calls}\nexit 1`);
  const slowEvents: MachineEvent[] = [];
  const slowClient = connectMachine(failing, (e) => slowEvents.push(e), {
    retryMs: 60_000,
  });
  clients.push(slowClient);
  for (let i = 0; i < 100 && slowEvents.length === 0; i++) await Bun.sleep(20);
  expect(slowEvents[0]?.type).toBe("offline");
  slowClient.stop();
  await Bun.sleep(100);
  expect((await Bun.file(calls).text()).trim().split("\n")).toEqual(["feed"]);
});

test("a machine whose ama is too old shows that it needs a deploy", async () => {
  const hello = JSON.stringify({
    type: "hello",
    proto: PROTO - 1,
    feed: 1,
    session: "s",
  });
  const ready = JSON.stringify({
    type: "ready",
    tables: ["agents", "workspaces", "unreadable"],
  });
  const target = await machine(
    `read have; echo '${hello}'; echo '${ready}'; cat >/dev/null`,
  );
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

test("records feed connect, stderr lines, and disconnect in its optional log buffer", async () => {
  const log = new LogBuffer(50);
  const target = await machine('echo "ssh warning line" >&2; exit 1');
  const client = connectMachine(target, () => {}, { retryMs: 60_000, log });
  clients.push(client);
  for (let i = 0; i < 100; i++) {
    if (log.slice().entries.some((e) => e.text.includes("Feed disconnected")))
      break;
    await Bun.sleep(20);
  }
  const entries = log.slice().entries;
  expect(entries.some((e) => e.text.includes("Connecting feed"))).toBe(true);
  expect(
    entries.some(
      (e) => e.level === "warn" && e.text.includes("ssh warning line"),
    ),
  ).toBe(true);
  expect(entries.some((e) => e.text.includes("Feed disconnected"))).toBe(true);
});
