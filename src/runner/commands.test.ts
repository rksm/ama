// The machine commands as a process, without systemd: the runner runs here
// in the test process, and the PATH has neither systemctl nor systemd-run.
// test/units.ts runs them with real units.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_HARNESS } from "./fake.ts";
import { fakeTools } from "./fixtures/tools.ts";
import { agentDir, type Env, sessionPaths } from "./paths.ts";
import { type AgentRecord, readRecord } from "./record.ts";
import { type Runner, START, type StartParams, startRunner } from "./runner.ts";

const MAIN = new URL("../main.ts", import.meta.url).pathname;

let root: string;
let env: Env;
let folder: string;
let count = 0;
const runners: Runner[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-commands-"));
  folder = join(root, "folder");
  await mkdir(folder);
  env = {
    PATH: await fakeTools(root, {}),
    HOME: root,
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
    AMA_SESSION: `ama-test-${process.pid}-${++count}`,
  };
});
afterEach(async () => {
  for (const runner of runners.splice(0)) {
    runner.terminate();
    await runner.done;
  }
  await rm(root, { recursive: true });
});

/** Runs `ama` with the args, and stdin. */
async function ama(args: string[], stdin = "", extra: Env = {}) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    env: { ...env, ...extra } as Record<string, string>,
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stderr, json: () => JSON.parse(stdout) };
}

const fakeProfile = JSON.stringify({
  harness: "fake",
  name: "fake",
  command: process.execPath,
  args: [FAKE_HARNESS],
  env: { KEY: "secret" },
});

/**
 * An idle fake agent: `ama agent start` writes its start parameters and
 * fails to start a unit, and its runner then runs here.
 */
async function startAgent(id: string, extra: Env = {}): Promise<AgentRecord> {
  await ama([
    "workspace",
    "create",
    "--id",
    "w1",
    "--name",
    "w",
    "--folder",
    folder,
  ]);
  const start = await ama(
    [
      "agent",
      "start",
      "--id",
      id,
      "--profile",
      "-",
      "--folder",
      folder,
      "--workspace",
      "w1",
    ],
    fakeProfile,
    extra,
  );
  expect(start.stderr).toContain("systemd-run is not in the PATH");
  const runner = await startRunner(id, env.AMA_SESSION as string, env);
  runners.push(runner);
  return until(id, (r) => r.activity === "idle");
}

async function until(
  id: string,
  fits: (record: AgentRecord) => boolean,
): Promise<AgentRecord> {
  const dir = agentDir(sessionPaths(env.AMA_SESSION as string, env), id);
  for (let i = 0; i < 500; i++) {
    const record = await readRecord(dir);
    if (record && fits(record)) return record;
    await Bun.sleep(10);
  }
  throw new Error("the record never fit");
}

test("workspaces keep their order with one file per change", async () => {
  const create = async (id: string, after: string[] = []) =>
    (
      await ama([
        "workspace",
        "create",
        "--id",
        id,
        "--name",
        id,
        "--folder",
        folder,
        ...after,
      ])
    ).json();
  expect(await create("a")).toEqual({ id: "a", name: "a", folder, order: 0 });
  expect((await create("b")).order).toBe(1);
  expect((await create("c", ["--after", "a"])).order).toBe(0.5);
  // A create that is tried again finds the workspace.
  expect((await create("c")).order).toBe(0.5);
  expect((await ama(["workspace", "rename", "c", "Cee"])).json().name).toBe(
    "Cee",
  );
  expect((await ama(["workspace", "move", "b", "--first"])).json().order).toBe(
    -1,
  );
  expect(
    (await ama(["workspace", "move", "a", "--after", "b"])).json().order,
  ).toBe(-0.25);
  expect((await ama(["workspace", "move", "a"])).code).toBe(2);
  expect((await ama(["workspace", "move", "x", "--first"])).stderr).toContain(
    "no workspace x",
  );
  const dir = sessionPaths(env.AMA_SESSION as string, env).workspaces;
  expect(JSON.parse(await readFile(join(dir, "c.json"), "utf8"))).toEqual({
    id: "c",
    name: "Cee",
    folder,
    order: 0.5,
  });
});

test("a start writes the parameters, and a second start finds the agent", async () => {
  expect(
    (await ama(["agent", "start", "--profile", "claude", "--folder", folder]))
      .code,
  ).toBe(2);
  const id = "a1";
  const record = await startAgent(id, { AMA_AGENT: "parent1" });
  const params: StartParams = JSON.parse(
    await readFile(
      join(agentDir(sessionPaths(env.AMA_SESSION as string, env), id), START),
      "utf8",
    ),
  );
  expect(params).toMatchObject({
    harness: "fake",
    cwd: folder,
    name: "folder",
    workspace: { id: "w1", name: "w", folder },
    parent: "parent1",
    from: null,
  });
  expect(record.parent).toBe("parent1");

  const again = await ama([
    "agent",
    "start",
    "--id",
    id,
    "--profile",
    "pi",
    "--folder",
    "/",
  ]);
  expect(again.code).toBe(0);
  expect(again.json()).toMatchObject({ id, harness: "fake", activity: "idle" });
  // The values of the profile's environment stay on the machine.
  expect(again.json().profile.env).toEqual({ KEY: "" });
});

test("the short forms reach the runner", async () => {
  const id = "a1";
  await startAgent(id);
  expect((await ama(["agent", "prompt", id, "ask", "choice"])).json()).toEqual({
    ok: true,
  });
  const waited = (await ama(["agent", "wait", id])).json();
  expect(waited.requests).toHaveLength(1);
  expect((await ama(["agent", "answer", id, "2"])).json()).toEqual({
    ok: true,
  });
  expect((await ama(["agent", "wait", id])).json()).toMatchObject({
    turns: 1,
    requests: [],
  });
  expect((await ama(["agent", "answer", id, "2"])).stderr).toContain(
    "waits on no request",
  );

  await ama(["agent", "prompt", id, "work 20000"]);
  await until(id, (r) => r.activity === "working");
  await ama(["agent", "prompt", id], "later");
  const stopped = (await ama(["agent", "stop", id])).json();
  expect(stopped.prompts.map((p: { text: string }) => p.text)).toEqual([
    "later",
  ]);
  await until(id, (r) => r.turns === 2);

  const get = await ama(["agent", "call", id], '{"type":"get"}');
  expect(get.json().record.profile.env).toEqual({ KEY: "" });
  const refused = await ama(["agent", "call", id], '{"type":"nope"}');
  expect(refused.code).toBe(1);
  expect(refused.json().error).toBe("unknown_request");

  expect((await ama(["agent", "forget", id])).stderr).toContain("is open");
  expect((await ama(["agent", "close", id])).json()).toEqual({ ok: true });
  expect((await ama(["agent", "wait", id])).json().closed.by).toBe("request");
  expect((await ama(["agent", "log", id])).code).toBe(0);
  expect((await ama(["agent", "prompt", id, "hi"])).stderr).toContain(
    "is not open",
  );
  expect((await ama(["agent", "forget", id])).code).toBe(0);
  expect((await ama(["agent", "wait", id])).stderr).toContain("no agent a1");
});
