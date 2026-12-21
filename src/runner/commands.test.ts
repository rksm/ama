// The machine commands as a process, without systemd: the runner runs here
// in the test process, and the PATH has neither systemctl nor systemd-run.
// test/units.ts runs them with real units.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readTranscript } from "../ai/transcript.ts";
import { chainLine, chainOutline, chainPage } from "../conversation/chain.ts";
import {
  mergePromptHistory,
  type PastPrompt,
  type PromptHistoryAnswer,
  readPromptHistory,
} from "../conversation/history.ts";
import { readModel } from "../conversation/model.ts";
import {
  missingTranscripts,
  newestPage,
  readTaskOutput,
} from "../conversation/read.ts";
import { listSubagents } from "../conversation/subagents.ts";
import {
  applyTurnsDelta,
  readTurns,
  type TurnsDelta,
} from "../conversation/turns.ts";
import { readCalls, sumCalls } from "../conversation/usage.ts";
import { distinctWords, recentMessages } from "../conversation/words.ts";
import { groupDigests, groupOf, rowTag } from "../view/table.ts";
import { remoteCallerFlags } from "./commands.ts";
import { FAKE_HARNESS } from "./fake.ts";
import { fakeTools } from "./fixtures/tools.ts";
import { agentDir, type Env, sessionPaths } from "./paths.ts";
import {
  type AgentRecord,
  PROTO,
  RECORD,
  type RunnerInfo,
  readRecord,
  writeRecord,
  writeWhole,
} from "./record.ts";
import {
  LOG,
  type Runner,
  START,
  type StartParams,
  startRunner,
} from "./runner.ts";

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
    // A wait's settle, short where no background task ends a turn.
    AMA_SETTLE_MS: "200",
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
async function ama(
  args: string[],
  stdin: string | Uint8Array = "",
  extra: Env = {},
) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    env: { ...env, ...extra } as Record<string, string>,
    stdin: typeof stdin === "string" ? new TextEncoder().encode(stdin) : stdin,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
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
  expect(start.stderr).toMatch(/(systemd-run|launchctl) is not in the PATH/);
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
  // The dashboard sends a name with any text on stdin.
  const named = await ama(
    ["workspace", "rename", "c", "--json"],
    JSON.stringify({ name: "it's -- C" }),
  );
  expect(named.json().name).toBe("it's -- C");
  expect(
    (await ama(["workspace", "rename", "c", "x", "--json"], "{}")).code,
  ).toBe(2);
  await ama(["workspace", "rename", "c", "Cee"]);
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

test("an agent that starts another without a profile gets a worker that runs as it does", async () => {
  const fake = await startAgent("a1");
  const paths = sessionPaths(env.AMA_SESSION as string, env);
  // A Claude agent's record, as the caller of the starts below. Its
  // profile is not one of this machine's config.yaml.
  const caller: AgentRecord = {
    ...fake,
    id: "caller",
    harness: "claude",
    profile: {
      name: "second-account",
      command: "claude",
      args: ["--flag"],
      env: { KEY: "secret" },
    },
    cwd: folder,
    model: "claude-opus-x",
    effort: "high",
    permissionMode: "default",
  };
  await mkdir(agentDir(paths, "caller"), { recursive: true });
  await writeFile(
    join(agentDir(paths, "caller"), RECORD),
    JSON.stringify(caller),
  );
  // Each start writes its parameters, and then finds no systemd-run.
  const started = async (id: string, args: string[]): Promise<StartParams> => {
    await ama(["agent", "start", "--id", id, ...args], "", {
      AMA_AGENT: "caller",
      AMA_WORKSPACE: "w1",
    });
    return JSON.parse(await readFile(join(agentDir(paths, id), START), "utf8"));
  };
  expect(await started("twin", [])).toMatchObject({
    harness: "claude",
    profile: caller.profile,
    cwd: folder,
    parent: "caller",
    model: "claude-opus-x",
    effort: "high",
    permissionMode: "default",
  });
  // A standalone agent runs as the caller does, and names no parent.
  expect(await started("alone", ["--standalone"])).toMatchObject({
    profile: caller.profile,
    cwd: folder,
    parent: null,
    model: "claude-opus-x",
    effort: "high",
    permissionMode: "default",
  });
  // A named model comes without the caller's effort, on the caller's profile.
  expect(await started("model", ["--model", "sonnet"])).toMatchObject({
    profile: caller.profile,
    model: "sonnet",
    effort: null,
  });
  // A conversation keeps its own model.
  expect(await started("goes-on", ["--continue", "c1"])).toMatchObject({
    profile: caller.profile,
    model: null,
    effort: null,
  });
  // A named profile takes nothing from the caller but its folder.
  expect(await started("codex", ["--profile", "codex"])).toMatchObject({
    harness: "codex",
    profile: { name: "codex", env: {} },
    cwd: folder,
    model: null,
    effort: null,
    permissionMode: "full-access",
  });
  expect(await started("claude", ["--profile", "claude"])).toMatchObject({
    profile: { name: "claude", args: [] },
    model: null,
    permissionMode: "bypassPermissions",
  });
  // Without a caller, a start names both.
  const alone = await ama(["agent", "start", "--workspace", "w1"]);
  expect(alone.code).toBe(2);
  expect(alone.stderr).toContain("start needs --profile");
  // A caller's record that cannot be read says so.
  await writeFile(join(agentDir(paths, "caller"), RECORD), "{");
  const broken = await ama(["agent", "start", "--id", "b1"], "", {
    AMA_AGENT: "caller",
    AMA_WORKSPACE: "w1",
  });
  expect(broken.code).not.toBe(0);
  expect(broken.stderr).toContain(join(agentDir(paths, "caller"), RECORD));
});

test("--json takes the options of a start and a create from stdin, with any text", async () => {
  const name = "a 'name' with $(spaces)";
  const created = await ama(
    ["workspace", "create", "--json"],
    JSON.stringify({ id: "w1", name, folder }),
  );
  expect(created.json()).toMatchObject({ id: "w1", name, folder });
  const start = await ama(
    ["agent", "start", "--json"],
    JSON.stringify({
      id: "a1",
      profile: JSON.parse(fakeProfile),
      folder,
      name,
      workspace: "w1",
      model: "m1",
      "permission-mode": "plan",
    }),
  );
  expect(start.stderr).toMatch(/(systemd-run|launchctl) is not in the PATH/);
  const params: StartParams = JSON.parse(
    await readFile(
      join(agentDir(sessionPaths(env.AMA_SESSION as string, env), "a1"), START),
      "utf8",
    ),
  );
  expect(params).toMatchObject({
    harness: "fake",
    profile: { name: "fake", env: { KEY: "secret" } },
    name,
    model: "m1",
    permissionMode: "plan",
  });
  // A fork of the whole conversation keeps its chain.
  const chain = {
    marker: `hs-${crypto.randomUUID()}`,
    earlier: [
      {
        conversation: {
          source: "ama:claude",
          agent: "claude",
          kind: "id" as const,
          value: "old",
          configDir: "/c",
        },
        marker: null,
        start: 0,
        end: 9,
        profile: "claude",
        model: null,
        switchedAt: 1,
      },
    ],
  };
  const fork = { value: "c1", configDir: "/f", ...chain };
  await ama(
    ["agent", "start", "--json"],
    JSON.stringify({
      id: "a2",
      profile: JSON.parse(fakeProfile),
      folder,
      workspace: "w1",
      fork,
    }),
  );
  const forked: StartParams = JSON.parse(
    await readFile(
      join(agentDir(sessionPaths(env.AMA_SESSION as string, env), "a2"), START),
      "utf8",
    ),
  );
  expect(forked.from).toEqual({
    conversation: {
      source: "ama:fake",
      agent: "fake",
      kind: "id",
      value: "c1",
      configDir: "",
      ...chain,
    },
    fork: true,
  });
  // An option that the command does not take, one that is no text, and a
  // conversation whose chain is bad.
  for (const options of [
    { after: "w1" },
    { name: 1 },
    { fork: { value: "c1", marker: "no" } },
    { fork: { value: "c1", earlier: 0 } },
  ]) {
    const bad = await ama(
      ["agent", "start", "--json"],
      JSON.stringify(options),
    );
    expect(bad.code).toBe(2);
  }
});

test("a start takes a routine's guard only for Claude Code", async () => {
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
  const guard = {
    sandbox: { enabled: true },
    settings: null,
    maxTurns: null,
    maxBudgetUsd: 0.5,
  };
  const options = { id: "g1", folder, workspace: "w1", guard };
  await ama(
    ["agent", "start", "--json"],
    JSON.stringify({ ...options, profile: "claude" }),
  );
  const params: StartParams = JSON.parse(
    await readFile(
      join(agentDir(sessionPaths(env.AMA_SESSION as string, env), "g1"), START),
      "utf8",
    ),
  );
  expect(params.guard).toEqual(guard);
  const fake = await ama(
    ["agent", "start", "--json"],
    JSON.stringify({ ...options, id: "g2", profile: JSON.parse(fakeProfile) }),
  );
  expect(fake.code).toBe(2);
  expect(fake.stderr).toContain("a guard needs Claude Code");
  const broken = await ama([
    "agent",
    "start",
    "--id",
    "g4",
    "--profile",
    "claude",
    "--folder",
    folder,
    "--workspace",
    "w1",
    "--guard",
    JSON.stringify({ ...guard, maxTurns: -1 }),
  ]);
  expect(broken.code).toBe(2);
  expect(broken.stderr).toContain("--guard needs");
});

test("a sandboxed routine's run resumes only in its own folder", async () => {
  const live = await startAgent("a1");
  await ama(["agent", "close", "a1"]);
  const paths = sessionPaths(env.AMA_SESSION as string, env);
  const closed = {
    at: Date.now(),
    by: "request",
    reason: "",
    turn: false,
    call: null,
  };
  const guard = {
    sandbox: {},
    settings: null,
    maxTurns: null,
    maxBudgetUsd: null,
  };
  await mkdir(agentDir(paths, "g5"), { recursive: true });
  await writeWhole(join(agentDir(paths, "g5"), RECORD), {
    ...live,
    id: "g5",
    closed,
    guard,
  });
  const other = await mkdtemp(join(tmpdir(), "ama-other-"));
  const moved = await ama(["agent", "resume", "g5", "--folder", other]);
  expect(moved.code).toBe(2);
  expect(moved.stderr).toContain("whose walls name its folder");
  await rm(other, { recursive: true });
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
  await ama(["agent", "prompt", id], "one");
  await ama(["agent", "prompt", id], "two");
  const steered = (await ama(["agent", "steer-queue", id])).json();
  expect(steered.prompts.map((p: { preview: string }) => p.preview)).toEqual([
    "one",
    "two",
  ]);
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

  // The fake writes no transcript, and the agent ended turns, so the switch
  // and its preview refuse.
  const profile = { ...JSON.parse(fakeProfile), name: "other" };
  for (const preview of [[], ["--preview"]]) {
    const switched = await ama(
      ["agent", "harness", id, "--profile", "-", ...preview],
      JSON.stringify(profile),
    );
    expect(switched.code).toBe(1);
    expect(switched.json()).toMatchObject({ error: "no_transcript" });
  }
  expect((await ama(["agent", "harness", id])).code).toBe(2);

  expect((await ama(["agent", "forget", id])).stderr).toContain("is open");
  expect((await ama(["agent", "close", id])).json()).toEqual({ ok: true });
  expect((await ama(["agent", "wait", id])).json().closed.by).toBe("request");
  // Codex colors its stderr, which the log keeps. The log prints it plain.
  const dir = agentDir(sessionPaths(env.AMA_SESSION as string, env), id);
  await appendFile(join(dir, LOG), "\x1b[2m2026\x1b[0m \x1b[32mINFO\x1b[0m\n");
  const log = await ama(["agent", "log", id]);
  expect(log.code).toBe(0);
  expect(log.stdout).toEndWith("2026 INFO\n");
  const notOpen = await ama(["agent", "prompt", id, "hi"]);
  expect(notOpen.code).toBe(1);
  expect(notOpen.json()).toMatchObject({ ok: false, error: "not_open" });
  expect((await ama(["agent", "forget", id])).code).toBe(0);
  expect((await ama(["agent", "wait", id])).stderr).toContain("no agent a1");
});

test("harness switches an agent that holds nothing yet, and the preview says so", async () => {
  const id = "a1";
  await startAgent(id);
  const profile = JSON.stringify({ ...JSON.parse(fakeProfile), name: "other" });
  const harness = ["agent", "harness", id, "--profile", "-"];
  expect((await ama([...harness, "--preview"], profile)).json()).toMatchObject({
    ok: true,
    empty: true,
  });
  expect((await ama(harness, profile)).json()).toEqual({ ok: true });
  expect((await ama(["agent", "get", id])).json().profile.name).toBe("other");
});

test("save keeps a file in the agent's folder, and a prompt takes it as an image", async () => {
  const id = "a1";
  await startAgent(id);
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const saved = await ama(["agent", "save", id, "shot.png"], png);
  expect(saved.code).toBe(0);
  const file = saved.stdout.trim();
  const dir = agentDir(sessionPaths(env.AMA_SESSION as string, env), id);
  expect(file.startsWith(join(dir, "files"))).toBe(true);
  expect(await Bun.file(file).bytes()).toEqual(png);
  const prompt = await ama(["agent", "prompt", id, "--image", file, "look"]);
  expect(prompt.json()).toEqual({ ok: true });
  expect((await ama(["agent", "save", id, ".profile"])).code).toBe(2);
  expect((await ama(["agent", "save", id, "--", "-notes.txt"])).code).toBe(2);
  expect((await ama(["agent", "save", id, "a/b"])).code).toBe(2);
  expect((await ama(["agent", "save", "a2", "a.txt"])).stderr).toContain(
    "no agent a2",
  );
});

test("artifact prints the whole page into a pipe, also a large one", async () => {
  const dir = agentDir(sessionPaths(env.AMA_SESSION as string, env), "a1");
  const id = "0123456789abcdef";
  const page = `<p>${"x".repeat(1024 * 1024)}</p>`;
  await mkdir(join(dir, "artifacts"), { recursive: true });
  await writeFile(join(dir, "artifacts", `${id}.html`), page);
  const printed = await ama(["agent", "artifact", "a1", id]);
  expect(printed.code).toBe(0);
  expect(printed.stdout).toBe(page);
});

test("keep-warm parses the local harness's durations and --off", async () => {
  const id = "warm";
  await startAgent(id);
  await ama(["agent", "prompt", id, "hi"]);
  const record = await until(id, (r) => r.turns === 1);
  const dir = agentDir(sessionPaths(record.session, env), id);
  const warm = (arg: string) => ama(["agent", "keep-warm", id, arg]);

  // The CLI reads the local record before sending a deadline to the fake runner.
  await writeRecord(dir, { ...record, harness: "claude" });
  const duration = 5 * 3_600_000;
  const start = Date.now();
  const enabled = await warm("5h");
  expect(enabled.code).toBe(0);
  const { until: deadline } = enabled.json().keepWarm;
  expect(deadline).toBeGreaterThanOrEqual(start + duration);
  expect(deadline).toBeLessThanOrEqual(Date.now() + duration);
  expect((await warm("--off")).code).toBe(0);
  expect((await readRecord(dir))?.keepWarm).toBeUndefined();

  await writeRecord(dir, {
    ...record,
    harness: "codex",
    model: "gpt-6.3-astra",
  });
  const tooLong = await warm("5h");
  expect(tooLong.code).toBe(2);
  expect(tooLong.stderr).toContain("on Codex can be set for at most 4 hours");
});

test("get, a wait that runs out, and read with a request", async () => {
  const id = "a1";
  await startAgent(id);
  expect((await ama(["agent", "get", id])).json()).toMatchObject({
    id,
    activity: "idle",
  });
  await ama(["agent", "prompt", id, "work 20000"]);
  const waited = await ama(["agent", "wait", id, "--timeout", "0.3"]);
  expect(waited.code).toBe(3);
  expect(waited.json().activity).toBe("working");
  await ama(["agent", "stop", id]);
  await until(id, (r) => r.activity === "idle");

  await ama(["agent", "prompt", id, "ask choice"]);
  expect((await ama(["agent", "wait", id])).json().requests).toHaveLength(1);
  // The fake harness writes no transcript, so only the request shows.
  const read = await ama(["agent", "read", id]);
  expect(read.code).toBe(0);
  expect(read.stderr).toContain("has no transcript");
  expect(read.stdout).toContain(`ama agent answer ${id} ANSWER...`);
  expect((await ama(["agent", "read", id, "--turns", "1.5"])).code).toBe(2);
  expect((await ama(["agent", "get", "a2"])).stderr).toContain("no agent a2");
});

test("an agent that closes itself closes at the end of its turn", async () => {
  const id = "a1";
  await startAgent(id);
  const done = join(root, "done");
  await ama(["agent", "prompt", id, `hold ${done}`]);
  await until(id, (r) => r.activity === "working");
  // The agent's own shell names it in AMA_AGENT.
  const closed = await ama(["agent", "close", id], "", { AMA_AGENT: id });
  expect(closed.json()).toEqual({ ok: true, atTurnEnd: true });
  expect((await ama(["agent", "get", id])).json().activity).toBe("working");
  await writeFile(done, "");
  expect((await ama(["agent", "wait", id])).json().closed).toMatchObject({
    by: "request",
    reason: "closed itself at the end of its turn",
    turn: false,
  });
});

test("wait waits for an idle agent's background tasks, and for the turn that their end starts", async () => {
  const id = "a1";
  await startAgent(id);
  const started = Date.now();
  await ama(["agent", "prompt", id, "background 1500"]);
  // The turn ends at once, and the task runs on.
  await until(id, (r) => r.turns === 1 && r.background?.length === 1);
  const early = await ama(["agent", "wait", id, "--timeout", "0.3"]);
  expect(early.code).toBe(3);
  expect(early.stderr).toContain("its background tasks still run: sleep 1500");
  // The whole settle: the task's end starts its turn a moment later.
  const settled = await ama(["agent", "wait", id], "", { AMA_SETTLE_MS: "" });
  expect(settled.json()).toMatchObject({
    activity: "idle",
    turns: 2,
    background: [],
  });
  expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
});

test("--machine runs a command on a machine of config.yaml, over SSH", async () => {
  await startAgent("a1");
  const bin = env.PATH as string;
  // Stands in for ssh: it drops the options and the target, and hands the
  // rest to the login shell as one line, as ssh does. LOGIN_SHELL can hold
  // the shell's options.
  await writeScript(
    join(bin, "ssh"),
    `while [ "$1" = -T ] || [ "$1" = -o ]; do [ "$1" = -o ] && shift; shift; done
shift
unset AMA_AGENT AMA_WORKSPACE AMA_SESSION
exec $LOGIN_SHELL -c "$*"`,
  );
  await writeScript(join(bin, "ama"), `exec ${process.execPath} ${MAIN} "$@"`);
  const config = join(root, "config.yaml");
  await writeFile(
    config,
    `machines:\n  - label: m1\n    ssh: m1\n    session: ${env.AMA_SESSION}\n`,
  );
  // The machine's session comes from config.yaml, not from this one's.
  const here = { AMA_CONFIG: config, AMA_SESSION: "elsewhere" };

  // The input reaches the runner there.
  const get = await ama(
    ["agent", "call", "a1", "--machine", "m1"],
    `{"type":"get"}`,
    {
      ...here,
      LOGIN_SHELL: "/bin/sh",
    },
  );
  expect(get.json().record.id).toBe("a1");

  // An agent's message names its sender and this machine there, where ssh
  // brings no AMA_AGENT. The runner, which reads the env that it started
  // with, holds no message for this check.
  await writeFile(config, "message-hold: 0\n", { flag: "a" });
  env.AMA_CONFIG = config;
  await ama(["agent", "prompt", "a1", "--machine", "m1", "hi"], "", {
    ...here,
    LOGIN_SHELL: "/bin/sh",
    AMA_AGENT: "lead-x",
  });
  await until("a1", (r) => r.turns === 1 && r.activity === "idle");
  const sender = `${hostname()}:lead-x`;
  expect((await ama(["agent", "log", "a1"])).stdout).toContain(
    `got: From [${sender}](ama:${sender}), sent `,
  );

  // Every word arrives as it was, in sh, in zsh, macOS's login shell, and in
  // fish, Robert's. Without their config, which can set another PATH.
  const fish = Bun.which("fish");
  const zsh = Bun.which("zsh");
  const shells = [
    "/bin/sh",
    ...(zsh ? [`${zsh} -f`] : []),
    ...(fish ? [`${fish} --no-config`] : []),
  ];
  for (const [i, shell] of shells.entries()) {
    const name = `it's a \\ "$HOME" \`x\` *\nin ${shell}`;
    const created = await ama(
      [
        "workspace",
        "create",
        "--machine=m1",
        "--id",
        `w${i + 2}`,
        "--name",
        name,
        "--folder",
        folder,
      ],
      "",
      { ...here, LOGIN_SHELL: shell },
    );
    expect(created.json().name).toBe(name);
  }

  const unknown = await ama(["agent", "list", "--machine", "m2"], "", here);
  expect(unknown.code).toBe(2);
  expect(unknown.stderr).toContain(`no machine m2 in ${config}`);
});

test("--machine forwards AMA_AGENT as --parent for agent start", async () => {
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
  const bin = env.PATH as string;
  await writeScript(
    join(bin, "ssh"),
    `while [ "$1" = -T ] || [ "$1" = -o ]; do [ "$1" = -o ] && shift; shift; done
shift
unset AMA_AGENT AMA_WORKSPACE AMA_SESSION
exec /bin/sh -c "$*"`,
  );
  await writeScript(join(bin, "ama"), `exec ${process.execPath} ${MAIN} "$@"`);
  const config = join(root, "config.yaml");
  await writeFile(
    config,
    `machines:\n  - label: m1\n    ssh: m1\n    session: ${env.AMA_SESSION}\n`,
  );
  const here = { AMA_CONFIG: config, AMA_SESSION: "elsewhere" };
  const readStart = async (id: string): Promise<StartParams> =>
    JSON.parse(
      await readFile(
        join(agentDir(sessionPaths(env.AMA_SESSION as string, env), id), START),
        "utf8",
      ),
    );
  const startRemote = (
    id: string,
    extraArgs: string[],
    stdin: string,
    extraEnv: Env,
  ) =>
    ama(
      ["agent", "start", "--machine", "m1", "--id", id, ...extraArgs],
      stdin,
      { ...here, ...extraEnv },
    );

  // Run the five independent starts in parallel so the test stays fast even
  // under load.
  await Promise.all([
    startRemote(
      "remote-child",
      ["--profile", "-", "--folder", folder, "--workspace", "w1"],
      fakeProfile,
      { AMA_AGENT: "lead-x" },
    ),
    startRemote(
      "remote-standalone",
      [
        "--standalone",
        "--profile",
        "-",
        "--folder",
        folder,
        "--workspace",
        "w1",
      ],
      fakeProfile,
      { AMA_AGENT: "lead-x" },
    ),
    startRemote(
      "remote-explicit",
      [
        "--parent",
        "other-lead",
        "--profile",
        "-",
        "--folder",
        folder,
        "--workspace",
        "w1",
      ],
      fakeProfile,
      { AMA_AGENT: "lead-x" },
    ),
    startRemote(
      "remote-json",
      ["--json"],
      JSON.stringify({
        profile: JSON.parse(fakeProfile),
        folder,
        workspace: "w1",
        parent: "json-lead",
      }),
      { AMA_AGENT: "lead-x" },
    ),
    startRemote(
      "remote-human",
      ["--profile", "-", "--folder", folder, "--workspace", "w1"],
      fakeProfile,
      {},
    ),
  ]);

  expect((await readStart("remote-child")).parent).toBe("lead-x");
  expect((await readStart("remote-standalone")).parent).toBeNull();
  expect((await readStart("remote-explicit")).parent).toBe("other-lead");
  expect((await readStart("remote-json")).parent).toBe("json-lead");
  expect((await readStart("remote-human")).parent).toBeNull();
});

test("remoteCallerFlags forwards caller identity only when appropriate", () => {
  const lead: Env = { AMA_AGENT: "lead-1" };
  expect(remoteCallerFlags("agent", "start", ["--id", "w1"], lead)).toEqual([
    "--parent",
    "lead-1",
  ]);
  expect(remoteCallerFlags("agent", "start", ["--standalone"], lead)).toEqual(
    [],
  );
  expect(
    remoteCallerFlags("agent", "start", ["--parent", "other"], lead),
  ).toEqual([]);
  expect(remoteCallerFlags("agent", "start", ["--parent=other"], lead)).toEqual(
    [],
  );
  expect(remoteCallerFlags("agent", "start", ["--id", "w1"], {})).toEqual([]);
  expect(remoteCallerFlags("workspace", "create", [], lead)).toEqual([]);
  expect(remoteCallerFlags("agent", "prompt", ["w1", "hi"], lead)).toEqual([
    "--from",
    `${hostname()}:lead-1`,
  ]);
});

async function writeScript(file: string, body: string): Promise<void> {
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
}

/**
 * Runs `ama agent watch`, or with `command` "feed" `ama agent feed` with
 * `first` as its first line of input, which look every 50 ms here, and reads
 * its lines. A runner can write its record twice for one change, and a look
 * between the writes prints a line for each, so a check skips the lines that
 * it does not wait for.
 */
function startWatch(command = "watch", first?: string) {
  const child = Bun.spawn([process.execPath, MAIN, "agent", command], {
    env: { ...env, AMA_WATCH_MS: "50" } as Record<string, string>,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  if (first !== undefined) child.stdin.write(`${first}\n`);
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  /** The next line that fits, after the lines that do not. */
  async function next(fits: (line: WatchLine) => boolean): Promise<WatchLine> {
    for (;;) {
      const end = text.indexOf("\n");
      if (end >= 0) {
        const line = JSON.parse(text.slice(0, end));
        text = text.slice(end + 1);
        if (fits(line)) return line;
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("the watch ended");
      text += value;
    }
  }
  return { child, next };
}

// biome-ignore lint/suspicious/noExplicitAny: a line of any type
type WatchLine = any;

test("the watch prints a snapshot and each change, and ends with its input", async () => {
  await startAgent("a1");
  const { child, next } = startWatch();
  const snapshot = await next(() => true);
  expect(snapshot).toMatchObject({
    type: "snapshot",
    proto: 1,
    session: env.AMA_SESSION,
    agents: [{ id: "a1", activity: "idle", profile: { env: { KEY: "" } } }],
    workspaces: [{ id: "w1", name: "w", folder, order: 0 }],
  });

  // The watch prints the state that it finds at each look, not each write.
  // The turn lasts long enough that a slow look still sees it.
  await ama(["agent", "prompt", "a1", "work 1000"]);
  const isAgent = (activity: string) => (line: WatchLine) =>
    line.type === "agent" && line.agent.activity === activity;
  await next(isAgent("working"));
  expect((await next(isAgent("idle"))).agent.turns).toBe(1);

  await ama(["workspace", "rename", "w1", "renamed"]);
  expect(await next((line) => line.type === "workspace")).toEqual({
    type: "workspace",
    workspace: { id: "w1", name: "renamed", folder, order: 0 },
  });

  await ama(["agent", "close", "a1"]);
  expect((await next(isAgent("closed"))).agent.closed.by).toBe("request");
  await ama(["agent", "forget", "a1"]);
  expect(await next((line) => line.type === "agent-gone")).toEqual({
    type: "agent-gone",
    id: "a1",
  });

  // The list is the snapshot alone, and a closed agent is not in it.
  const list = await ama(["agent", "list"]);
  expect(list.json()).toMatchObject({ type: "snapshot", agents: [] });

  child.stdin.end();
  expect(await child.exited).toBe(0);
}, 15_000);

test("the feed sends only the groups that the dashboard lacks, and then each change", async () => {
  await startAgent("a1");
  const have = (groups: Record<string, Record<string, string>>) =>
    JSON.stringify({ feed: 1, groups });
  const first = startWatch("feed", have({}));
  expect(await first.next(() => true)).toMatchObject({
    type: "hello",
    proto: 1,
    feed: 1,
    session: env.AMA_SESSION,
  });
  // The dashboard has nothing, so every row comes in its group.
  const tables: Record<string, Record<string, unknown>> = {};
  const take = (line: WatchLine) => {
    if (line.type === "group")
      tables[line.table] = { ...tables[line.table], ...line.rows };
    return line.type === "ready";
  };
  expect(await first.next(take)).toEqual({
    type: "ready",
    tables: ["agents", "workspaces", "unreadable", "meta"],
  });
  expect(tables.agents?.a1).toMatchObject({ id: "a1", activity: "idle" });
  expect(tables.agents?.a1).not.toHaveProperty("handled");
  expect(tables.workspaces?.w1).toMatchObject({ name: "w" });
  expect(await first.next(take)).toEqual({ type: "ready", tables: ["facts"] });
  expect(tables.facts?.a1).toMatchObject({ lastActivity: null, tasks: null });

  // A dashboard with all of it gets no group.
  const digests = Object.fromEntries(
    Object.entries(tables).map(([table, rows]) => [
      table,
      groupDigests(Object.entries(rows).map(([k, v]) => [k, rowTag(v)])),
    ]),
  );
  const second = startWatch("feed", have(digests));
  const lines: WatchLine[] = [];
  await second.next((line) => {
    lines.push(line);
    return line.type === "ready" && line.tables[0] === "facts";
  });
  expect(lines.map((l) => l.type)).toEqual(["hello", "ready", "ready"]);
  second.child.stdin.end();
  expect(await second.child.exited).toBe(0);

  // A change sends only the fields that changed.
  await ama(["agent", "prompt", "a1", "work 1000"]);
  const working = await first.next(
    (line) => line.type === "set" && line.fields.activity === "working",
  );
  expect(working).toMatchObject({ table: "agents", key: "a1", unset: [] });
  await first.next(
    (line) => line.type === "set" && line.fields.activity === "idle",
  );
  await ama(["workspace", "rename", "w1", "renamed"]);
  expect(await first.next((line) => line.table === "workspaces")).toEqual({
    type: "set",
    table: "workspaces",
    key: "w1",
    fields: { name: "renamed" },
    unset: [],
  });

  // A close leaves the open agents and takes the agent's facts along.
  await ama(["agent", "close", "a1"]);
  const closed = await first.next((line) => line.type === "closed");
  expect(closed.record.closed.by).toBe("request");
  expect(closed.meta).toEqual({});
  expect(closed.record).toHaveProperty("handled");
  expect(await first.next((line) => line.type === "remove")).toEqual({
    type: "remove",
    table: "facts",
    key: "a1",
  });
  await ama(["agent", "forget", "a1"]);
  expect(await first.next((line) => line.type === "gone")).toEqual({
    type: "gone",
    id: "a1",
  });

  // A first line that is not the digests is refused.
  const bad = await ama(["agent", "feed"], "{}\n");
  expect(bad.code).toBe(2);
  first.child.stdin.end();
  expect(await first.child.exited).toBe(0);
}, 20_000);

test("a pipe gets all of a snapshot over 200 KiB before ama ends", async () => {
  // Process.stdout.write to a pipe ran after process.exit, which cut the
  // list at 64 KiB.
  const dir = sessionPaths(env.AMA_SESSION as string, env).workspaces;
  await mkdir(dir, { recursive: true });
  const folder = `/${"f".repeat(1000)}`;
  for (let i = 0; i < 250; i++) {
    const workspace = { id: `w${i}`, name: `w${i}`, folder, order: i };
    await writeFile(join(dir, `w${i}.json`), JSON.stringify(workspace));
  }
  const list = await ama(["agent", "list"]);
  expect(list.code).toBe(0);
  expect(list.stdout.length).toBeGreaterThan(200 * 1024);
  expect(list.json().workspaces).toHaveLength(250);
  // Through a shell's pipe to a reader that starts late, as `| jq`.
  // The test's PATH holds only fake tools.
  const tool = (name: string) => Bun.which(name) ?? name;
  const piped = Bun.spawn(
    [
      tool("sh"),
      "-c",
      '"$0" "$1" agent list | ("$2" 0.5; "$3" -c)',
      process.execPath,
      MAIN,
      tool("sleep"),
      tool("wc"),
    ],
    { env: env as Record<string, string>, stdout: "pipe" },
  );
  const bytes = Number((await new Response(piped.stdout).text()).trim());
  expect(await piped.exited).toBe(0);
  expect(bytes).toBe(list.stdout.length);
});

test("the stream prints the running reply, ends with its input, and ends when the agent closes", async () => {
  await startAgent("a1");
  const stream = () => {
    const child = Bun.spawn([process.execPath, MAIN, "agent", "stream", "a1"], {
      env: env as Record<string, string>,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = child.stdout
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let text = "";
    /** The lines up to the next that fits. */
    async function until(fits: (line: WatchLine) => boolean) {
      const got: WatchLine[] = [];
      for (;;) {
        const end = text.indexOf("\n");
        if (end >= 0) {
          got.push(JSON.parse(text.slice(0, end)));
          text = text.slice(end + 1);
          if (fits(got.at(-1))) return got;
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("the stream ended");
        text += value;
      }
    }
    return { child, until };
  };
  // Its answer goes on line after line, which call does not print.
  const call = await ama(["agent", "call", "a1"], '{"type":"stream"}');
  expect([call.code, call.stderr]).toEqual([
    2,
    expect.stringContaining("ama agent stream follows the reply"),
  ]);
  const first = stream();
  // How the reply is, before any change.
  expect(await first.until(() => true)).toEqual([{ reply: null }]);
  await ama(["agent", "prompt", "a1", "say m1 300 one two three; work 300"]);
  const lines = await first.until((line) => line.reply?.text.endsWith("three"));
  expect(lines.map((line) => line.reply.text).join("")).toBe("one two three");
  expect(lines[0].reply).toMatchObject({ id: "m1", at: 0 });
  await first.until((line) => line.reply === null);
  first.child.stdin.end();
  expect(await first.child.exited).toBe(0);

  // A stream whose input is already closed exits right away instead of
  // stranding `once(conn, "connect")` when stdin EOF races the connect.
  const closed = Bun.spawn([process.execPath, MAIN, "agent", "stream", "a1"], {
    env: env as Record<string, string>,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  closed.stdin.end();
  expect(await closed.exited).toBe(0);

  // A close ends the stream, and the socket that is gone ends the command.
  const second = stream();
  await second.until(() => true);
  await ama(["agent", "close", "a1"]);
  expect(await second.child.exited).toBe(0);
}, 15_000);

test("under a newer record, the watch takes what it knows, says which record it cannot read, and goes on", async () => {
  const live = await startAgent("a1");
  const paths = sessionPaths(env.AMA_SESSION as string, env);
  const write = async (id: string, record: object) => {
    await mkdir(agentDir(paths, id), { recursive: true });
    await writeWhole(join(agentDir(paths, id), RECORD), record);
  };
  // A newer runner's record with a field that this ama does not know, and
  // one whose activity it does not know either.
  const closed = {
    at: Date.now(),
    by: "request",
    reason: "",
    turn: false,
    call: null,
  };
  await write("a2", { ...live, id: "a2", proto: PROTO + 1, closed, future: 1 });
  await write("a3", {
    ...live,
    id: "a3",
    proto: PROTO + 1,
    activity: "paused",
  });
  // A stray file, and the folder of an agent that is still starting, are
  // no records.
  await writeFile(join(paths.agents, "stray"), "");
  await mkdir(agentDir(paths, "a5"));
  const { child, next } = startWatch();
  const snapshot = await next(() => true);
  expect(snapshot.agents.map((r: AgentRecord) => r.id)).toEqual(["a1"]);
  expect(snapshot.unreadable).toEqual([
    { id: "a3", reason: expect.stringContaining("bad fields: activity") },
  ]);
  const listed = (await ama(["agent", "closed"])).json();
  expect(listed).toMatchObject({ id: "a2", proto: PROTO + 1, future: 1 });

  // A record that turns unreadable says so, and the other agents go on.
  await write("a4", { ...live, id: "a4", proto: PROTO + 1, closed });
  await next((line) => line.type === "agent" && line.agent.id === "a4");
  await write("a4", { ...live, id: "a4", rev: 9, requests: "new" });
  expect(await next((line) => line.type === "unreadable")).toEqual({
    type: "unreadable",
    id: "a4",
    reason: expect.stringContaining("bad fields: requests"),
  });
  await ama(["agent", "prompt", "a1", "work 10"]);
  await next((line) => line.type === "agent" && line.agent.turns === 1);
  await rm(agentDir(paths, "a3"), { recursive: true });
  expect(await next((line) => line.type === "agent-gone")).toEqual({
    type: "agent-gone",
    id: "a3",
  });
  child.stdin.end();
  expect(await child.exited).toBe(0);
}, 15_000);

test("an open record whose runner died shows as closed, and stays as it is", async () => {
  const live = await startAgent("a1");
  const paths = sessionPaths(env.AMA_SESSION as string, env);
  // Records of runners that died: no socket, and no unit, since the PATH
  // has no systemctl. One ran before the machine's last boot.
  const write = async (id: string, bootId: string) => {
    const dir = agentDir(paths, id);
    await mkdir(dir);
    const run = { ...(live.run as RunnerInfo), bootId };
    await writeWhole(join(dir, RECORD), { ...live, id, run, rev: 7 });
    return (await stat(join(dir, RECORD))).mtimeMs;
  };
  const died = await write("a2", live.run?.bootId as string);
  await write("a3", "an-older-boot");

  const list = (await ama(["agent", "list"])).json();
  expect(list.agents.map((r: AgentRecord) => r.id)).toEqual(["a1"]);

  const closed = (await ama(["agent", "closed"])).stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const byId = Object.fromEntries(closed.map((r) => [r.id, r]));
  expect(Object.keys(byId).sort()).toEqual(["a2", "a3"]);
  expect(byId.a2).toMatchObject({
    activity: "closed",
    rev: 7,
    closed: { at: Math.round(died), by: "error", reason: "the runner died" },
  });
  expect(byId.a3.closed).toMatchObject({
    by: "shutdown",
    reason: "the machine restarted",
  });
  const later = await ama(["agent", "closed", "--since", `${Date.now() + 1}`]);
  expect(later.stdout).toBe("");

  const waited = await ama(["agent", "wait", "a2"]);
  expect(waited.code).toBe(0);
  expect(waited.json().closed.by).toBe("error");
  // Only a runner writes a record.
  expect(await readRecord(agentDir(paths, "a2"))).toMatchObject({
    rev: 7,
    closed: null,
  });
});

test("a runner that writes its close and ends between a reader's read and its check shows its close", async () => {
  const live = await startAgent("a1");
  const dir = agentDir(sessionPaths(env.AMA_SESSION as string, env), "a2");
  await mkdir(dir);
  await writeWhole(join(dir, RECORD), {
    ...live,
    id: "a2",
    activity: "working",
  });
  const closed = {
    at: Date.now(),
    by: "request",
    reason: "closed itself at the end of its turn",
    turn: false,
    call: null,
  };
  const last = join(root, "last.json");
  await writeWhole(last, { ...live, id: "a2", activity: "closed", closed });
  // The reader asks systemctl, or launchctl on macOS, once it finds no
  // socket: by then the runner wrote its close and ended. The PATH holds
  // only the stand-ins.
  await writeScript(
    join(
      env.PATH as string,
      process.platform === "darwin" ? "launchctl" : "systemctl",
    ),
    `${Bun.which("mv")} -f ${last} ${join(dir, RECORD)}; echo inactive`,
  );
  expect((await ama(["agent", "get", "a2"])).json().closed).toEqual(closed);
});

test("resume-after-boot tries the agents that a reboot closed, once per boot unless forced", async () => {
  const live = await startAgent("a1");
  const paths = sessionPaths(env.AMA_SESSION as string, env);
  // Runners that died: one in this boot, one before the machine's last boot.
  for (const [id, bootId] of [
    ["a2", live.run?.bootId],
    ["a3", "an-older-boot"],
  ]) {
    const dir = agentDir(paths, id as string);
    await mkdir(dir);
    const run = { ...(live.run as RunnerInfo), bootId };
    await writeWhole(join(dir, RECORD), { ...live, id, run });
  }
  // The PATH has no systemd-run, so each resume fails, and says so.
  const first = await ama(["agent", "resume-after-boot"]);
  expect([first.code, first.stdout]).toEqual([1, ""]);
  expect(first.stderr.trim()).toMatch(
    /^the agent a3 did not resume: (systemd-run|launchctl) is not in the PATH$/,
  );
  // The marker keeps the boot that the reboot ended.
  const marker = join(paths.boots, live.run?.bootId as string);
  expect(await readFile(marker, "utf8")).toBe("an-older-boot");
  const again = await ama(["agent", "resume-after-boot"]);
  expect([again.code, again.stderr.trim()]).toEqual([
    0,
    "the resume after this boot ran already",
  ]);
  const forced = await ama(["agent", "resume-after-boot", "--force"]);
  expect([forced.code, forced.stderr]).toEqual([1, first.stderr]);
  // A new boot has its own marker, and the old one goes.
  const next = await ama(["agent", "resume-after-boot"], "", {
    AMA_BOOT_ID: "a-later-boot",
  });
  expect(next.stderr).toContain("did not resume");
  expect(await readdir(paths.boots)).toEqual(["a-later-boot"]);
});

test("edit-copy edits an Antigravity conversation on the agent's machine and reports refusals as JSON", async () => {
  const { Database } = await import("bun:sqlite");
  const dataDir = join(root, "agy-edit-cmd");
  const sid = "77777777-7777-7777-7777-777777777777";
  const logsOf = (id: string) =>
    join(
      dataDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
  await mkdir(join(dataDir, "conversations"), { recursive: true });
  await mkdir(join(dataDir, "brain", sid, ".system_generated", "logs"), {
    recursive: true,
  });
  await writeFile(
    logsOf(sid),
    `${JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      content: "<USER_REQUEST>\nHello world\n</USER_REQUEST>",
    })}\n`,
  );
  const db = new Database(join(dataDir, "conversations", `${sid}.db`));
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id));
    CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx));
    CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id));
  `);
  db.run("INSERT INTO trajectory_meta VALUES ('t1', ?, 4, 17)", [sid]);
  const sidBytes = Buffer.from(sid, "utf8");
  db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
    Buffer.from([0x32, sidBytes.length, ...sidBytes]),
  ]);
  const txt = Buffer.from("Hello world", "utf8");
  const item = [0x0a, txt.length, ...txt];
  const inner = [0x12, txt.length, ...txt, 0x1a, item.length, ...item];
  db.run("INSERT INTO steps VALUES (0, 14, 3, ?)", [
    Buffer.from([0x08, 14, 0x9a, 0x01, inner.length, ...inner]),
  ]);
  db.close();

  const ok = await ama(
    ["agent", "edit-copy"],
    JSON.stringify({
      configDir: dataDir,
      session: sid,
      at: 0,
      n: 0,
      text: "Updated prompt",
    }),
  );
  expect(ok.code).toBe(0);
  const parsed = JSON.parse(ok.stdout) as { ok: boolean; session: string };
  expect(parsed.ok).toBe(true);
  expect(parsed.session).not.toBe(sid);
  expect(await readFile(logsOf(parsed.session), "utf8")).toContain(
    "Updated prompt",
  );

  const refused = await ama(
    ["agent", "edit-copy"],
    JSON.stringify({
      configDir: dataDir,
      session: sid,
      at: 0,
      n: 5,
      text: "No such entry",
    }),
  );
  expect(refused.code).toBe(0);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    ok: false,
    refused: true,
  });

  // Dropping an unused copy removes the copied DB and brain folder, leaving the source intact.
  const dropped = await ama(
    ["agent", "edit-copy"],
    JSON.stringify({ drop: true, configDir: dataDir, session: parsed.session }),
  );
  expect(dropped.code).toBe(0);
  expect(
    await Bun.file(
      join(dataDir, "conversations", `${parsed.session}.db`),
    ).exists(),
  ).toBe(false);
  expect(await Bun.file(logsOf(parsed.session)).exists()).toBe(false);
  expect(
    await Bun.file(join(dataDir, "conversations", `${sid}.db`)).exists(),
  ).toBe(true);
});

test("forget removes an Antigravity agent's own data folder, and leaves legacy ~/.gemini untouched", async () => {
  const paths = sessionPaths(env.AMA_SESSION as string, env);
  const gemini = join(root, "forget-gemini");
  const ownData = join(gemini, "ama", "agy-own");
  const siblingData = join(gemini, "ama", "agy-other");
  const defaultData = join(gemini, "antigravity-cli");
  for (const d of [ownData, siblingData, defaultData]) {
    await mkdir(join(d, "conversations"), { recursive: true });
    await writeFile(join(d, "conversations", "c.db"), "x");
  }

  const writeClosedRecord = async (
    id: string,
    configDir: string,
    args: string[],
  ) => {
    const dir = agentDir(paths, id);
    await mkdir(dir, { recursive: true });
    const record: AgentRecord = {
      proto: PROTO,
      rev: 1,
      id,
      session: env.AMA_SESSION as string,
      harness: "antigravity",
      profile: { name: "antigravity", command: "agy", args, env: {} },
      cwd: root,
      name: id,
      workspace: { id: "w1", name: "one", folder: root },
      parent: null,
      createdAt: 1,
      model: null,
      effort: null,
      permissionMode: null,
      conversation: {
        source: "ama:antigravity",
        agent: "antigravity",
        kind: "id",
        value: "11111111-1111-1111-1111-111111111111",
        configDir,
      },
      activity: "closed",
      requests: [],
      turns: 1,
      readTurns: 1,
      seq: 1,
      queue: [],
      handled: [],
      context: null,
      notes: [],
      run: null,
      closed: {
        at: 2,
        by: "request",
        reason: "closed",
        turn: false,
        call: null,
      },
    };
    await writeWhole(join(dir, RECORD), record);
  };

  // Modern agent in <gemini>/ama/agy-own: forget deletes both agent dir and ownData.
  await writeClosedRecord("agy-own", ownData, ["--gemini-dir", gemini]);
  const resOwn = await ama(["agent", "forget", "agy-own"]);
  expect(resOwn.code).toBe(0);
  expect(await stat(ownData).catch(() => null)).toBeNull();
  expect(await stat(siblingData).catch(() => null)).not.toBeNull();
  expect(await stat(defaultData).catch(() => null)).not.toBeNull();

  // Legacy agent naming <gemini> itself: forget deletes only the agent dir, never <gemini>.
  await writeClosedRecord("agy-legacy", gemini, ["--gemini-dir", gemini]);
  const resLegacy = await ama(["agent", "forget", "agy-legacy"]);
  expect(resLegacy.code).toBe(0);
  expect(await stat(gemini).catch(() => null)).not.toBeNull();
  expect(await stat(defaultData).catch(() => null)).not.toBeNull();
});

test("find-antigravity finds a session in antigravity-cli or ama/<id> using geminiDir or HOME", async () => {
  const { Database } = await import("bun:sqlite");
  const gemini = join(root, "agy-find-gemini");
  const cliDir = join(gemini, "antigravity-cli");
  const agentDirPath = join(gemini, "ama", "worker-1");
  const makeDb = async (dataDir: string, sid: string, uri: string) => {
    await mkdir(join(dataDir, "conversations"), { recursive: true });
    const db = new Database(join(dataDir, "conversations", `${sid}.db`));
    db.exec(
      "CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id));",
    );
    const sidB = Buffer.from(sid, "utf8");
    const uriB = Buffer.from(uri, "utf8");
    db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
      Buffer.from([0x32, sidB.length, ...sidB, 0x3a, uriB.length, ...uriB]),
    ]);
    db.close();
  };
  const s1 = "11111111-aaaa-4000-8000-000000000001";
  const s2 = "11111111-aaaa-4000-8000-000000000002";
  await makeDb(cliDir, s1, "file:///tmp/my%20repo");
  await makeDb(agentDirPath, s2, "file:///tmp/agent-repo");

  const r1 = await ama(
    ["agent", "find-antigravity"],
    JSON.stringify({ session: s1, geminiDir: gemini }),
  );
  expect(r1.code).toBe(0);
  expect(JSON.parse(r1.stdout)).toEqual({
    found: { configDir: cliDir, cwd: "/tmp/my repo" },
  });

  const r2 = await ama(
    ["agent", "find-antigravity"],
    JSON.stringify({ session: s2, geminiDir: gemini }),
  );
  expect(r2.code).toBe(0);
  expect(JSON.parse(r2.stdout)).toEqual({
    found: { configDir: agentDirPath, cwd: "/tmp/agent-repo" },
  });

  const missing = await ama(
    ["agent", "find-antigravity"],
    JSON.stringify({ session: "missing", geminiDir: gemini }),
  );
  expect(missing.code).toBe(0);
  expect(JSON.parse(missing.stdout)).toEqual({ found: null });

  // Without geminiDir, resolves $HOME/.gemini on the machine.
  const fakeHome = join(root, "fake-home");
  const homeCli = join(fakeHome, ".gemini", "antigravity-cli");
  await makeDb(homeCli, s1, "file:///tmp/from-home");
  const fromHome = await ama(
    ["agent", "find-antigravity"],
    JSON.stringify({ session: s1, geminiDir: null }),
    { HOME: fakeHome },
  );
  expect(fromHome.code).toBe(0);
  expect(JSON.parse(fromHome.stdout)).toEqual({
    found: { configDir: homeCli, cwd: "/tmp/from-home" },
  });
});

test("ama agent start prints the target model's quota line to stderr while keeping stdout JSON", async () => {
  const dir = agentDir(sessionPaths(env.AMA_SESSION as string, env), "q1");
  await mkdir(dir, { recursive: true });
  const now = Date.now();
  await writeWhole(join(dir, RECORD), {
    proto: PROTO,
    rev: 1,
    id: "q1",
    session: env.AMA_SESSION,
    harness: "claude",
    profile: { name: "claude", command: "claude", args: [], env: {} },
    cwd: folder,
    name: "q1",
    workspace: { id: "w1", name: "w", folder },
    parent: null,
    createdAt: now,
    model: "claude-fable-5-2",
    effort: "medium",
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
    needsRestart: null,
    closed: null,
  });
  await mkdir(env.AMA_RUNTIME_DIR as string, { recursive: true });
  await writeFile(
    join(env.AMA_RUNTIME_DIR as string, "quota.json"),
    JSON.stringify({
      quota: {
        fetchedAt: now - 60_000,
        accounts: [
          {
            id: "c1",
            provider: "claude",
            label: "c1",
            plan: "max",
            disabled: false,
            coolingUntil: null,
            status: "active",
            message: "",
            observedAt: now - 60_000,
            error: null,
            windows: [
              {
                name: "7d",
                used: 0.42,
                resetAt: now + 3 * 86_400_000,
                status: "allowed",
                observedAt: now - 60_000,
              },
            ],
            credits: null,
            requests: { success: 1, failed: 0, recent: [] },
          },
        ],
        pools: [
          {
            provider: "claude",
            accounts: 1,
            usable: 1,
            windows: [
              {
                name: "7d",
                used: 0.42,
                resetAt: now + 3 * 86_400_000,
                known: 1,
              },
            ],
          },
        ],
        history: [],
      },
      error: null,
    }),
  );
  const res = await ama(["agent", "start", "--id", "q1"]);
  expect(res.code).toBe(0);
  expect(JSON.parse(res.stdout).id).toBe("q1");
  expect(res.stderr).toContain(
    "quota (1 min ago): Claude (1/1 usable) · 7d 42%",
  );
});

test("search finds an agent's and an outside session's matches as JSON", async () => {
  // rg and sh from this machine, next to the stand-ins.
  const tools = [Bun.which("rg"), Bun.which("sh")].map((p) => dirname(p ?? ""));
  const search = (...args: string[]) =>
    ama(["agent", "search", ...args], "", {
      PATH: [env.PATH, ...tools].join(":"),
    });
  const line = (text: string) =>
    JSON.stringify({
      type: "user",
      message: { role: "user", content: text },
      uuid: "u1",
      parentUuid: null,
      timestamp: "2026-11-01T09:00:00.000Z",
      cwd: "/work",
    });
  const claudeId = "0a0a0a0a-1111-4222-8333-444444444444";
  const otherId = "0b0b0b0b-1111-4222-8333-444444444444";
  const projects = join(root, ".claude/projects/-work");
  await mkdir(projects, { recursive: true });
  await writeFile(join(projects, `${claudeId}.jsonl`), `${line("-v zebra")}\n`);
  await writeFile(
    join(projects, `${otherId}.jsonl`),
    `${line("a zebra outside")}\n`,
  );
  const dir = agentDir(sessionPaths(env.AMA_SESSION as string, env), "s1");
  await mkdir(dir, { recursive: true });
  const record: AgentRecord = {
    proto: PROTO,
    rev: 1,
    id: "s1",
    session: env.AMA_SESSION as string,
    harness: "claude",
    profile: { name: "claude", command: "claude", args: [], env: {} },
    cwd: root,
    name: "searcher",
    workspace: { id: "w1", name: "one", folder: root },
    parent: null,
    createdAt: 1,
    model: null,
    effort: null,
    permissionMode: null,
    conversation: {
      source: "claude",
      agent: "claude",
      kind: "id",
      value: claudeId,
      configDir: join(root, ".claude"),
    },
    // Open in its record, but its runner died: it shows as closed.
    activity: "idle",
    requests: [],
    turns: 1,
    readTurns: 1,
    seq: 1,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: null,
    closed: null,
  };
  await writeWhole(join(dir, RECORD), record);

  // --query=TEXT takes a text that starts with "-".
  const res = await search("--query=-v zebra");
  expect(res.stderr).toBe("");
  expect(res.code).toBe(0);
  expect(res.json()).toMatchObject({
    partial: false,
    unchecked: 0,
    sessions: [{ id: "s1", origin: "ama", open: false, name: "searcher" }],
  });
  const ids = (res: { json: () => { sessions: { id: string }[] } }) =>
    res
      .json()
      .sessions.map((s) => s.id)
      .sort();
  expect(ids(await search("zebra", "--state", "open"))).toEqual([]);
  expect(ids(await search("zebra", "--state", "closed"))).toEqual(["s1"]);
  const all = await search("zebra", "--limit", "5");
  expect(
    all
      .json()
      .sessions.map((s: { id: string }) => s.id)
      .sort(),
  ).toEqual([otherId, "s1"].sort());
  const outside = await search("zebra", "--state", "outside");
  expect(outside.json().sessions.map((s: { id: string }) => s.id)).toEqual([
    otherId,
  ]);
  const excluded = await search(
    "zebra",
    "--exclude-agent",
    "s1",
    "--harness",
    "claude",
  );
  expect(excluded.json().sessions.map((s: { id: string }) => s.id)).toEqual([
    otherId,
  ]);

  for (const bad of [
    [],
    ["   "],
    ["--query", "zebra", "zebra"],
    ["zebra", "--case", "loud"],
    ["zebra", "--state", "gone"],
    ["zebra", "--harness", "herdr"],
    ["zebra", "--limit", "0"],
    ["zebra", "--limit", "101"],
    ["zebra", "--timeout", "-5"],
    ["--regex", "--query", "("],
  ]) {
    const res = await search(...bad);
    expect({ bad, code: res.code }).toEqual({ bad, code: 2 });
  }

  // --json: no text of the search passes a shell.
  const json = (body: unknown, ...args: string[]) =>
    ama(
      ["agent", "search", "--json", ...args],
      typeof body === "string" ? body : JSON.stringify(body),
      { PATH: [env.PATH, ...tools].join(":") },
    );
  await writeFile(
    join(projects, "0c0c0c0c-1111-4222-8333-444444444444.jsonl"),
    `${line("rm -rf build, not $(rm -rf ~)")}\n`,
  );
  const extra = join(root, "extra");
  const piSession = join(extra, "sessions/--w--/2026_p1.jsonl");
  await mkdir(dirname(piSession), { recursive: true });
  await writeFile(
    piSession,
    `${JSON.stringify({ type: "session", version: 3, id: "p", timestamp: "2026-11-01T09:00:00.000Z", cwd: "/w" })}
${JSON.stringify({ type: "message", id: "a1", parentId: null, timestamp: "2026-11-01T09:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "a zebra given" }] } })}
`,
  );
  expect(ids(await json({ q: "a zebra outside" }))).toEqual([otherId]);
  expect(ids(await json({ q: "-rf" }))).toEqual([
    "0c0c0c0c-1111-4222-8333-444444444444",
  ]);
  expect(ids(await json({ q: "$(rm -rf ~)", case: "sensitive" }))).toEqual([
    "0c0c0c0c-1111-4222-8333-444444444444",
  ]);
  expect((await stat(root)).isDirectory()).toBe(true);
  expect(
    ids(
      await json({
        q: "zebra",
        regex: false,
        word: true,
        state: "all",
        harness: "all",
        limit: 10,
        excludeAgent: "s1",
        timeout: 20000,
        folders: [extra],
      }),
    ),
  ).toEqual([otherId, piSession].sort());
  for (const bad of [
    "no JSON",
    "[1]",
    {},
    { q: " " },
    { q: "zebra", extra: 1 },
    { q: "zebra", regex: "yes" },
    { q: "zebra", case: "loud" },
    { q: "zebra", limit: "5" },
    { q: "zebra", limit: 1.5 },
    { q: "zebra", timeout: 0 },
    { q: "zebra", timeout: 1.5 },
    { q: "zebra", folders: "x" },
    { q: "zebra", folders: [1] },
    { q: "(", regex: true },
  ]) {
    const res = await json(bad);
    expect({ bad, code: res.code }).toEqual({ bad, code: 2 });
  }
  expect((await json({ q: "zebra" }, "zebra")).code).toBe(2);
  expect((await json({ q: "zebra" }, "--limit", "3")).code).toBe(2);

  // The PATH of the stand-ins alone holds no rg.
  const missing = await ama(["agent", "search", "zebra"]);
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("rg is not installed on this machine");
});

test("agent log supports backwards-compatible plain mode, --ansi, --lines, --before, --source, --json, and --follow", async () => {
  const id = "log-1";
  const dir = agentDir(sessionPaths(env.AMA_SESSION as string, env), id);
  await mkdir(dir, { recursive: true });
  const logFile = join(dir, LOG);
  const raw = [
    "2026-12-05T14:00:01.000Z line-1",
    "2026-12-05T14:00:02.000Z \x1b[33mWARN:\x1b[0m line-2",
    "2026-12-05T14:00:03.000Z line-3",
    "2026-12-05T14:00:04.000Z error: line-4",
    "2026-12-05T14:00:05.000Z \x1b[32mline-5\x1b[0m",
    "",
  ].join("\n");
  await writeFile(logFile, raw, "utf8");

  // Backwards-compatible default strips ANSI.
  const plain = await ama(["agent", "log", id]);
  expect(plain.code).toBe(0);
  expect(plain.stdout).toContain("WARN: line-2\n");
  expect(plain.stdout).not.toContain("\x1b[");

  // --ansi preserves ANSI in plain output, and --lines limits count.
  const colored = await ama(["agent", "log", id, "--lines", "2", "--ansi"]);
  expect(colored.code).toBe(0);
  expect(colored.stdout).toBe(
    "2026-12-05T14:00:04.000Z error: line-4\n2026-12-05T14:00:05.000Z \x1b[32mline-5\x1b[0m\n",
  );

  // --json returns a LogChunk with ANSI preserved and deterministic pagination.
  const page1Res = await ama(["agent", "log", id, "--json", "--lines", "2"]);
  expect(page1Res.code).toBe(0);
  const page1 = page1Res.json();
  expect(page1.hasMore).toBe(true);
  expect(page1.nextBefore).toMatch(/^\d+$/);
  expect(page1.tailCursor).toMatch(/^\d+$/);
  expect(page1.unitErrors).toBe(0);
  expect(page1.entries).toHaveLength(2);
  expect(page1.entries[0]).toMatchObject({
    level: "error",
    source: "runner",
    text: "error: line-4",
  });
  expect(page1.entries[1]).toMatchObject({
    level: "info",
    source: "runner",
    text: "\x1b[32mline-5\x1b[0m",
  });

  const page2Res = await ama([
    "agent",
    "log",
    id,
    "--json",
    "--lines",
    "2",
    "--before",
    page1.nextBefore,
  ]);
  expect(page2Res.code).toBe(0);
  const page2 = page2Res.json();
  expect(page2.entries.map((e: { text: string }) => e.text)).toEqual([
    "\x1b[33mWARN:\x1b[0m line-2",
    "line-3",
  ]);
  expect(page2.hasMore).toBe(true);

  // --source unit and --source merged work without systemd.
  const unitRes = await ama(["agent", "log", id, "--source", "unit", "--json"]);
  expect(unitRes.code).toBe(0);
  expect(Array.isArray(unitRes.json().entries)).toBe(true);

  const mergedRes = await ama([
    "agent",
    "log",
    id,
    "--source",
    "merged",
    "--lines",
    "2",
    "--json",
  ]);
  expect(mergedRes.code).toBe(0);
  expect(mergedRes.json().entries).toHaveLength(2);

  // --follow --json streams NDJSON entries and stops when stdin closes.
  const follower = Bun.spawn(
    [
      process.execPath,
      MAIN,
      "agent",
      "log",
      id,
      "--follow",
      "--json",
      "--after",
      page1.tailCursor,
    ],
    {
      env: env as Record<string, string>,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  await Bun.sleep(80);
  await appendFile(logFile, "2026-12-05T14:00:06.000Z live-line-6\n", "utf8");
  await Bun.sleep(120);
  follower.stdin.end();
  const [followOut, followCode] = await Promise.all([
    new Response(follower.stdout).text(),
    follower.exited,
  ]);
  expect(followCode).toBe(0);
  const streamed = followOut
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  expect(streamed).toEqual([
    {
      ts: Date.parse("2026-12-05T14:00:06.000Z"),
      level: "info",
      source: "runner",
      text: "live-line-6",
    },
  ]);

  // --follow with closed stdin still prints the initial tail before exiting 0.
  const closedFollow = await ama(
    ["agent", "log", id, "--follow", "--lines", "2"],
    "",
  );
  expect(closedFollow.code).toBe(0);
  expect(closedFollow.stdout).toContain("line-5\n");
  expect(closedFollow.stdout).toContain("live-line-6\n");

  // Invalid flags, raw cursors, and out-of-range --lines exit with code 2.
  expect(
    (await ama(["agent", "log", id, "--before", "0", "--follow"])).code,
  ).toBe(2);
  expect((await ama(["agent", "log", id, "--after", "0"])).code).toBe(2);
  expect((await ama(["agent", "log", id, "--source", "bogus"])).code).toBe(2);
  expect((await ama(["agent", "log", id, "--lines", "0"])).code).toBe(2);
  expect((await ama(["agent", "log", id, "--lines", "5001"])).code).toBe(2);
  expect(
    (
      await ama([
        "agent",
        "log",
        id,
        "--source",
        "unit",
        "--before",
        "s=abc;i=1",
      ])
    ).code,
  ).toBe(2);
});

test("agent machine-status, service-log, and service-restart accept --session and behave cleanly", async () => {
  const testUnit = `ama-test-${process.pid}.service`;
  const statusRes = await ama(["agent", "machine-status", "--unit", testUnit]);
  expect(statusRes.code).toBe(0);
  const probe = statusRes.json();
  expect(probe.platform).toBe(process.platform);
  expect(probe.diskFreeBytes).toBeGreaterThan(0);
  expect(probe.service).toBeNull();
  expect(probe.runnerUnitErrors).toEqual({});

  // Bad --unit values are rejected with exit code 2.
  expect((await ama(["agent", "machine-status", "--unit", "-bad"])).code).toBe(
    2,
  );
  expect((await ama(["agent", "service-log", "--unit", "a;id"])).code).toBe(2);

  const svcLogRes = await ama([
    "agent",
    "service-log",
    "--unit",
    testUnit,
    "--json",
    "--lines",
    "5",
  ]);
  expect(svcLogRes.code).toBe(0);
  const svcChunk = svcLogRes.json();
  expect(Array.isArray(svcChunk.entries)).toBe(true);
  expect(svcChunk.hasMore).toBe(false);

  // Without systemctl/launchctl, service-restart fails cleanly with code 1.
  const noMgr = await ama(["agent", "service-restart", "--unit", testUnit]);
  expect(noMgr.code).toBe(1);
  expect(noMgr.stderr).toContain("is not in the PATH");

  // With a fake service manager on PATH, service-restart returns JSON ok.
  const mgrName = process.platform === "darwin" ? "launchctl" : "systemctl";
  const recordFile = join(root, "restart-args.txt");
  const bin = join(root, "fake-svc-bin");
  await mkdir(bin, { recursive: true });
  const script = join(bin, mgrName);
  await writeFile(
    script,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(recordFile)}, process.argv.slice(2).join(" "));
`,
    "utf8",
  );
  await chmod(script, 0o755);

  const okRestart = await ama(
    ["agent", "service-restart", "--unit", testUnit],
    "",
    { PATH: bin },
  );
  expect(okRestart.code).toBe(0);
  expect(okRestart.json()).toEqual({ ok: true, unit: testUnit });
  expect(await readFile(recordFile, "utf8")).toContain(testUnit);

  // On Linux, --detach awaits systemd-run and reports failure when it exits non-zero.
  if (process.platform === "linux") {
    const srScript = join(bin, "systemd-run");
    await writeFile(
      srScript,
      `#!${process.execPath}
if (process.env.FAIL_SYSTEMD_RUN) {
  console.error("Failed to connect to user bus");
  process.exit(1);
}
`,
      "utf8",
    );
    await chmod(srScript, 0o755);

    const failDetach = await ama(
      ["agent", "service-restart", "--unit", testUnit, "--detach"],
      "",
      { PATH: bin, FAIL_SYSTEMD_RUN: "1" },
    );
    expect(failDetach.code).toBe(1);
    expect(failDetach.stderr).toContain("Failed to connect to user bus");

    const okDetach = await ama(
      ["agent", "service-restart", "--unit", testUnit, "--detach"],
      "",
      { PATH: bin },
    );
    expect(okDetach.code).toBe(0);
    expect(okDetach.json()).toEqual({
      ok: true,
      unit: testUnit,
      detached: true,
    });
  }

  // Fallback detached spawn without systemd-run catches async ENOENT cleanly.
  const badBin = join(root, "bad-sh-bin");
  await mkdir(badBin, { recursive: true });
  await writeFile(join(badBin, mgrName), `#!/bin/sh\nexit 0\n`, "utf8");
  await chmod(join(badBin, mgrName), 0o755);
  await writeFile(
    join(badBin, "sh"),
    "#!/nonexistent-interpreter-xyz\n",
    "utf8",
  );
  await chmod(join(badBin, "sh"), 0o755);
  const badDetach = await ama(
    ["agent", "service-restart", "--unit", testUnit, "--detach"],
    "",
    { PATH: badBin },
  );
  expect(badDetach.code).toBe(1);
  expect(badDetach.stderr).toContain("could not schedule restart");
});

test("ama agent query answers what the family and the conversation page read here, and an unknown query is a usage error", async () => {
  const agent = {
    conversation: {
      agent: "claude",
      kind: "path",
      value: join(
        import.meta.dir,
        "../conversation/fixtures/claude/edit.jsonl",
      ),
    },
  };
  // The reader runs its script in sh.
  const res = await ama(
    ["agent", "query", "turns"],
    JSON.stringify([
      { agent, rewind: null },
      { agent: { conversation: null }, rewind: null },
    ]),
    { PATH: process.env.PATH },
  );
  expect(res.stderr).toBe("");
  const here = await readTurns(
    (before) => chainPage(agent, null, before),
    null,
  );
  expect(here?.turns.length).toBeGreaterThan(0);
  expect(res.json()).toEqual({
    answer: [JSON.parse(JSON.stringify(here)), null],
  });
  // The conversation page's newest page, a line, and the outline, as the machine sends them.
  for (const [kind, input, read] of [
    ["page", { agent, before: null }, chainPage(agent, null, null)],
    ["line", { agent, at: 0 }, chainLine(agent, null, 0)],
    ["outline", { agent }, chainOutline(agent, null)],
  ] as const) {
    const answer = await ama(["agent", "query", kind], JSON.stringify(input), {
      PATH: process.env.PATH,
    });
    expect(answer.json()).toEqual({
      answer: JSON.parse(JSON.stringify(await read)),
    });
  }
  expect((await ama(["agent", "query", "nope"], "{}")).code).toBe(2);
  expect((await ama(["agent", "query", "turns"], "not json")).code).toBe(2);
});

test("ama agent query turns-since sends only the tail when earlier turns match, and whole lines otherwise", async () => {
  const userLine = (uuid: string, text: string, time: string) =>
    JSON.stringify({
      type: "user",
      uuid,
      timestamp: time,
      message: { role: "user", content: text },
    });
  const replyLine = (uuid: string, text: string, time: string) =>
    JSON.stringify({
      type: "assistant",
      uuid,
      timestamp: time,
      message: {
        role: "assistant",
        id: `msg_${uuid}`,
        content: [{ type: "text", text }],
      },
    });
  const pathA = join(root, "a.jsonl");
  const pathB = join(root, "b.jsonl");
  await writeFile(
    pathA,
    `${[
      userLine("u1", "one", "2026-12-16T10:00:00.000Z"),
      replyLine("r1", "first reply", "2026-12-16T10:00:01.000Z"),
      userLine("u2", "two", "2026-12-16T10:01:00.000Z"),
      replyLine("r2", "second reply", "2026-12-16T10:01:01.000Z"),
      userLine("u3", "three", "2026-12-16T10:02:00.000Z"),
      replyLine("r3a", "third reply", "2026-12-16T10:02:01.000Z"),
    ].join("\n")}\n`,
  );
  await writeFile(
    pathB,
    `${[
      userLine("b1", "beta one", "2026-12-16T10:00:00.000Z"),
      replyLine("br1", "beta reply", "2026-12-16T10:00:01.000Z"),
    ].join("\n")}\n`,
  );
  const agentA = {
    conversation: {
      agent: "claude" as const,
      kind: "path" as const,
      value: pathA,
    },
  };
  const agentB = {
    conversation: {
      agent: "claude" as const,
      kind: "path" as const,
      value: pathB,
    },
  };
  const query = async (
    members: {
      agent: { conversation: unknown };
      rewind: string | null;
      have: unknown;
    }[],
  ) => {
    const res = await ama(
      ["agent", "query", "turns-since"],
      JSON.stringify(members),
      { PATH: process.env.PATH },
    );
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    return (res.json() as { answer: (TurnsDelta | null)[] }).answer;
  };

  // First read: nothing held -> whole line for a, null for missing conversation.
  const [firstA, missing] = await query([
    { agent: agentA, rewind: null, have: null },
    { agent: { conversation: null }, rewind: null, have: null },
  ]);
  expect(missing).toBeNull();
  if (!firstA) throw new Error("expected first delta");
  expect(firstA.from).toBe(0);
  expect(firstA.turns).toHaveLength(3);
  let keptA = applyTurnsDelta(null, firstA);
  const wholeFirstA = await readTurns(
    (before) => chainPage(agentA, null, before),
    null,
  );
  expect(keptA.turns).toEqual(JSON.parse(JSON.stringify(wholeFirstA)));

  // Append a reply to turn 3 and a new turn 4; query a (with `have`) and b (without `have`) together.
  await appendFile(
    pathA,
    `${[
      replyLine("r3b", "more third reply", "2026-12-16T10:02:05.000Z"),
      userLine("u4", "four", "2026-12-16T10:03:00.000Z"),
      replyLine("r4", "fourth reply", "2026-12-16T10:03:01.000Z"),
    ].join("\n")}\n`,
  );
  const [grownA, firstB] = await query([
    { agent: agentA, rewind: null, have: keptA.have },
    { agent: agentB, rewind: null, have: null },
  ]);
  if (!grownA || !firstB) throw new Error("expected deltas");
  expect(grownA.from).toBe(2);
  expect(grownA.turns.map((t) => t.prompt.text)).toEqual(["three", "four"]);
  expect(grownA.merges).toBeUndefined();
  expect(grownA.late).toBeUndefined();
  expect(grownA.dropped).toBeUndefined();
  keptA = applyTurnsDelta(keptA, grownA);
  const wholeGrownA = await readTurns(
    (before) => chainPage(agentA, null, before),
    null,
  );
  expect(keptA.turns).toEqual(JSON.parse(JSON.stringify(wholeGrownA)));
  expect(firstB.from).toBe(0);
  const wholeB = await readTurns(
    (before) => chainPage(agentB, null, before),
    null,
  );
  expect(applyTurnsDelta(null, firstB).turns).toEqual(
    JSON.parse(JSON.stringify(wholeB)),
  );

  // Pending rewind to u2 drops turns 2..4 -> server holds more turns than machine has -> whole line.
  const [rewoundA] = await query([
    { agent: agentA, rewind: "u2", have: keptA.have },
  ]);
  if (!rewoundA) throw new Error("expected rewound delta");
  expect(rewoundA.from).toBe(0);
  expect(rewoundA.turns.map((t) => t.prompt.text)).toEqual(["one"]);
  expect(rewoundA.dropped).toHaveLength(1);
  const wholeRewoundA = await readTurns(
    (before) => chainPage(agentA, null, before),
    "u2",
  );
  expect(applyTurnsDelta(keptA, rewoundA).turns).toEqual(
    JSON.parse(JSON.stringify(wholeRewoundA)),
  );
});

test("ama agent query excerpt answers what readTranscript reads here", async () => {
  const conversation = {
    agent: "claude",
    kind: "path" as const,
    value: join(
      import.meta.dir,
      "../conversation/fixtures/claude/conversation.jsonl",
    ),
  };
  const res = await ama(
    ["agent", "query", "excerpt"],
    JSON.stringify({ conversation }),
    { PATH: process.env.PATH },
  );
  expect(res.stderr).toBe("");
  const here = await readTranscript({ id: "", status: "", conversation }, null);
  expect(here.excerpt).not.toBeNull();
  expect(res.json()).toEqual({ answer: here });
});

test("ama agent query words answers the distinct words and symbols of each conversation in one batch", async () => {
  const conversation = {
    agent: "claude",
    kind: "path" as const,
    value: join(
      import.meta.dir,
      "../conversation/fixtures/claude/conversation.jsonl",
    ),
  };
  const res = await ama(
    ["agent", "query", "words"],
    JSON.stringify({ conversations: [conversation, null], messages: 20 }),
    { PATH: process.env.PATH },
  );
  expect(res.stderr).toBe("");
  const page = await newestPage({ conversation }, null);
  const here = distinctWords(recentMessages(page?.entries ?? [], 20));
  expect(here.words.length).toBeGreaterThan(0);
  expect(res.json()).toEqual({ answer: [here, null] });
});

test("ama agent query prompt-history matches readPromptHistory and returns per-runner cache buckets", async () => {
  await mkdir(join(root, ".claude"), { recursive: true });
  await writeFile(
    join(root, ".claude/history.jsonl"),
    `${JSON.stringify({ display: "history prompt", timestamp: 1000, project: "/p/app" })}\n${JSON.stringify({ display: "other folder", timestamp: 2000, project: "/p/other" })}\n`,
  );
  const runnerPath = join(
    import.meta.dir,
    "../conversation/fixtures/claude/edit.jsonl",
  );
  const runners = [
    {
      conversation: {
        agent: "claude",
        kind: "path" as const,
        value: runnerPath,
      },
      cwd: "/p/app",
      cacheKey: "m1\0closed-1",
    },
  ];
  const res = await ama(
    ["agent", "query", "prompt-history"],
    JSON.stringify({ folder: "/p/app", runners }),
    { PATH: process.env.PATH },
  );
  expect(res.stderr).toBe("");
  const answer = res.json().answer as PromptHistoryAnswer;
  const queryCache = new Map<string, PastPrompt[]>();
  const merged = mergePromptHistory("/p/app", answer, [], queryCache);
  const hereCache = new Map<string, PastPrompt[]>();
  const here = await readPromptHistory(
    "/p/app",
    ["env", `HOME=${root}`],
    undefined,
    runners,
    hereCache,
  );
  expect(merged).toEqual(here);
  expect(queryCache.get("m1\0closed-1")).toEqual(hereCache.get("m1\0closed-1"));
  expect(merged.some((p) => p.text === "history prompt")).toBe(true);
});

test("ama agent query quota-seed sums calls by harness, model, and 5-minute interval", async () => {
  const claudeDir = join(root, ".claude/projects/-tmp-demo");
  await mkdir(claudeDir, { recursive: true });
  const bucket = Math.floor((Date.now() - 10 * 60_000) / 300_000) * 300_000;
  const t1 = new Date(bucket + 10_000).toISOString();
  const t2 = new Date(bucket + 40_000).toISOString();
  const rows = [
    JSON.stringify({
      type: "assistant",
      timestamp: t1,
      message: {
        id: "m1",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 50,
          output_tokens: 20,
        },
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: t2,
      message: {
        id: "m2",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 200,
          cache_read_input_tokens: 300,
          cache_creation_input_tokens: 10,
          output_tokens: 40,
        },
      },
    }),
  ];
  await writeFile(join(claudeDir, "s1.jsonl"), `${rows.join("\n")}\n`);
  const res = await ama(
    ["agent", "query", "quota-seed"],
    JSON.stringify({ days: 35 }),
    { PATH: process.env.PATH },
  );
  expect(res.stderr).toBe("");
  const here = sumCalls(
    await readCalls(
      ["env", `HOME=${root}`, `AMA_STATE_DIR=${env.AMA_STATE_DIR}`],
      35,
    ),
  );
  expect(here).toEqual([
    {
      harness: "claude",
      at: bucket,
      model: "claude-opus-5-5",
      input: 300,
      cacheRead: 800,
      cacheWrite: 60,
      output: 60,
    },
  ]);
  expect(res.json()).toEqual({ answer: here });
});

test("ama agent query subagents matches listSubagents", async () => {
  const configDir = join(
    import.meta.dir,
    "../conversation/fixtures/home/.claude",
  );
  const conversation = {
    agent: "claude",
    kind: "id" as const,
    value: "55555555-5555-4555-8555-555555555555",
    configDir,
  };
  const res = await ama(
    ["agent", "query", "subagents"],
    JSON.stringify({ conversation }),
    { PATH: process.env.PATH },
  );
  expect(res.stderr).toBe("");
  const here = await listSubagents({ conversation }, null);
  expect(here.length).toBeGreaterThan(0);
  expect(res.json()).toEqual({ answer: here });
});

test("ama agent query model matches readModel", async () => {
  const configDir = join(
    import.meta.dir,
    "../conversation/fixtures/home/.gemini/antigravity-cli",
  );
  const conversation = {
    agent: "antigravity",
    kind: "id" as const,
    value: "62b864ba-0e74-4077-899d-e460e46a54ed",
    configDir,
  };
  const res = await ama(
    ["agent", "query", "model"],
    JSON.stringify({ conversation }),
    { PATH: process.env.PATH },
  );
  expect(res.stderr).toBe("");
  const here = await readModel({ conversation }, null);
  expect(here.model).not.toBeNull();
  expect(res.json()).toEqual({ answer: here });
});

test("ama agent query task-output matches readTaskOutput", async () => {
  const dir = join(root, "claude-0/demo/tasks");
  await mkdir(dir, { recursive: true });
  const outputPath = join(dir, "bjchmya29.output");
  await writeFile(outputPath, "line 1\nline 2\n");
  const task = { id: "bjchmya29", output: outputPath };
  const res = await ama(
    ["agent", "query", "task-output"],
    JSON.stringify({ task }),
    { PATH: process.env.PATH },
  );
  expect(res.stderr).toBe("");
  const here = await readTaskOutput(task, null);
  expect(here).toBe("line 1\nline 2\n");
  expect(res.json()).toEqual({ answer: here });
});

test("ama agent query edit-copy writes an edited copy and reports EditRefused as JSON", async () => {
  const projDir = join(root, ".claude/projects/-tmp-edit");
  await mkdir(projDir, { recursive: true });
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const src = join(
    import.meta.dir,
    "../conversation/fixtures/claude/edit.jsonl",
  );
  await writeFile(join(projDir, `${id}.jsonl`), await readFile(src));
  const conversation = { agent: "claude", kind: "id" as const, value: id };
  const ok = await ama(
    ["agent", "query", "edit-copy"],
    JSON.stringify({
      conversation,
      edit: { at: 0, n: 0, text: "Edited prompt" },
    }),
    { PATH: process.env.PATH },
  );
  expect(ok.stderr).toBe("");
  const ans = ok.json().answer as { ok: true; session: string };
  expect(ans.ok).toBe(true);
  const copied = await readFile(join(projDir, `${ans.session}.jsonl`), "utf8");
  expect(copied).toContain("Edited prompt");

  const refused = await ama(
    ["agent", "query", "edit-copy"],
    JSON.stringify({ conversation, edit: { at: 0, n: 99, text: "nope" } }),
    { PATH: process.env.PATH },
  );
  expect(refused.code).toBe(0);
  expect(refused.json().answer).toMatchObject({ ok: false, refused: true });
});

test("ama agent query closed-transcripts checks a batch and matches missingTranscripts", async () => {
  const configDir = join(
    import.meta.dir,
    "../conversation/fixtures/home/.claude",
  );
  const checks = [
    {
      key: "kept",
      conversation: {
        agent: "claude",
        kind: "id" as const,
        value: "55555555-5555-4555-8555-555555555555",
        configDir,
      },
    },
    {
      key: "gone",
      conversation: {
        agent: "claude",
        kind: "id" as const,
        value: "00000000-0000-4000-8000-000000000000",
        configDir,
      },
    },
  ];
  const res = await ama(
    ["agent", "query", "closed-transcripts"],
    JSON.stringify({ checks }),
    { PATH: process.env.PATH },
  );
  expect(res.stderr).toBe("");
  const here = await missingTranscripts(checks, null);
  expect(here).toEqual(["gone"]);
  expect(res.json()).toEqual({ answer: here });
});

test("ama agent closed --groups sends only differing groups and ends with end", async () => {
  const paths = sessionPaths(env.AMA_SESSION as string, env);
  const base: AgentRecord = {
    proto: PROTO,
    rev: 2,
    id: "base",
    session: env.AMA_SESSION as string,
    harness: "fake",
    profile: {
      name: "fake",
      command: "fake",
      args: [],
      env: { KEY: "secret" },
    },
    cwd: folder,
    name: "base",
    workspace: { id: "w1", name: "w", folder },
    parent: null,
    createdAt: 1_000,
    model: null,
    effort: null,
    permissionMode: null,
    conversation: null,
    activity: "closed",
    requests: [],
    turns: 1,
    readTurns: 1,
    seq: 2,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: null,
    closed: {
      at: 2_000,
      by: "request",
      reason: "done",
      turn: false,
      call: null,
    },
  };
  const writeClosed = async (id: string, closedAt: number) => {
    const dir = agentDir(paths, id);
    await mkdir(dir, { recursive: true });
    await writeRecord(dir, {
      ...base,
      id,
      name: `agent ${id}`,
      closed: {
        at: closedAt,
        by: "request",
        reason: "done",
        turn: false,
        call: null,
      },
    });
  };
  // Pick three IDs in distinct groups so each change isolates one group.
  const pickDistinct = (count: number): string[] => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (let i = 1; ids.length < count; i++) {
      const id = `closed-${i}`;
      const g = groupOf(id);
      if (seen.has(g)) continue;
      seen.add(g);
      ids.push(id);
    }
    return ids;
  };
  const [a, b, c] = pickDistinct(3) as [string, string, string];
  await writeClosed(a, 2_000);
  await writeClosed(b, 3_000);

  const runGroups = async (groups: Record<string, string>) => {
    const res = await ama(
      ["agent", "closed", "--groups"],
      JSON.stringify({ groups }),
    );
    expect(res.code).toBe(0);
    return res.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  };

  // First call with no groups prints every group and ends with {"end": true}.
  const plain = (await ama(["agent", "closed"])).stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as AgentRecord);
  const first = await runGroups({});
  expect(first.at(-1)).toEqual({ end: true });
  const firstGroups = first.slice(0, -1) as {
    group: string;
    rows: AgentRecord[];
  }[];
  expect(firstGroups.map((g) => g.group)).toEqual(
    [groupOf(a), groupOf(b)].sort(),
  );
  const rows = firstGroups.flatMap((g) => g.rows);
  expect(rows.toSorted((x, y) => x.id.localeCompare(y.id))).toEqual(
    plain.toSorted((x, y) => x.id.localeCompare(y.id)),
  );
  // Secrets stay stripped, just like plain `ama agent closed`.
  expect(rows[0]?.profile.env).toEqual({ KEY: "" });

  // Second call with the printed rows' digests prints only {"end": true}.
  const digests = groupDigests(rows.map((r) => [r.id, rowTag(r)]));
  expect(await runGroups(digests)).toEqual([{ end: true }]);

  // Forgetting an agent prints only its group, now empty.
  expect((await ama(["agent", "forget", a])).code).toBe(0);
  expect(await runGroups(digests)).toEqual([
    { group: groupOf(a), rows: [] },
    { end: true },
  ]);

  // A new close prints only the new agent's group.
  const afterForget = groupDigests(
    rows.filter((r) => r.id !== a).map((r) => [r.id, rowTag(r)]),
  );
  await writeClosed(c, 4_000);
  const added = await runGroups(afterForget);
  expect(added).toHaveLength(2);
  expect(added[0]).toMatchObject({
    group: groupOf(c),
    rows: [expect.objectContaining({ id: c })],
  });
  expect(added[1]).toEqual({ end: true });

  // Bad input and conflicting flags are refused with usage error (exit 2).
  for (const stdin of [
    "",
    "{not json",
    "[]",
    "{}",
    JSON.stringify({ groups: {}, extra: 1 }),
    JSON.stringify({ groups: [] }),
    JSON.stringify({ groups: { "3G": "abc" } }),
    JSON.stringify({ groups: { "3": "abc" } }),
    '{"groups":{"__proto__":"abc"}}',
    JSON.stringify({ groups: { "0a": 123 } }),
  ]) {
    const bad = await ama(["agent", "closed", "--groups"], stdin);
    expect(bad.code).toBe(2);
  }
  const combined = await ama(
    ["agent", "closed", "--groups", "--since", "0"],
    JSON.stringify({ groups: {} }),
  );
  expect(combined.code).toBe(2);
  const positional = await ama(
    ["agent", "closed", "--groups", "extra"],
    JSON.stringify({ groups: {} }),
  );
  expect(positional.code).toBe(2);
});

test("ama agent follow streams hello, batches with checks, and ends cleanly with no child left when stdin closes", async () => {
  // Bad first lines and extra arguments are UsageError (exit 2).
  for (const stdin of [
    "",
    "{bad",
    "[]",
    "{}",
    JSON.stringify({ agent: "not-an-object", from: 0 }),
    JSON.stringify({ agent: {}, from: -1 }),
    JSON.stringify({ agent: {}, from: 1.5 }),
  ]) {
    const bad = await ama(["agent", "follow"], stdin);
    expect(bad.code).toBe(2);
  }
  const extra = await ama(
    ["agent", "follow", "extra"],
    `${JSON.stringify({ agent: {}, from: 0 })}\n`,
  );
  expect(extra.code).toBe(2);

  // Write a Pi transcript and follow it while keeping stdin open.
  const file = join(root, "follow-cmd.jsonl");
  const line1 = JSON.stringify({
    type: "message",
    id: "e0",
    parentId: null,
    timestamp: "2026-11-02T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "first" }] },
  });
  const line2 = JSON.stringify({
    type: "message",
    id: "e1",
    parentId: "e0",
    timestamp: "2026-11-02T10:00:01.000Z",
    message: { role: "user", content: [{ type: "text", text: "second" }] },
  });
  await writeFile(file, `${line1}\n`);
  const end1 = Buffer.byteLength(line1) + 1;

  const child = Bun.spawn([process.execPath, MAIN, "agent", "follow"], {
    env: { ...env, PATH: process.env.PATH } as Record<string, string>,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const received: Record<string, unknown>[] = [];
  const reading = (async () => {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of child.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line) received.push(JSON.parse(line) as Record<string, unknown>);
        nl = buf.indexOf("\n");
      }
    }
  })();

  const req = {
    agent: { conversation: { agent: "pi", kind: "path", value: file } },
    from: end1,
  };
  child.stdin.write(`${JSON.stringify(req)}\n`);
  await child.stdin.flush();

  const waitFor = async (cond: () => boolean) => {
    for (let i = 0; i < 100 && !cond(); i++) await Bun.sleep(20);
    expect(cond()).toBe(true);
  };
  await waitFor(() => received.length >= 2);
  expect(received[0]).toEqual({ type: "hello" });
  expect(received[1]).toMatchObject({
    type: "entries",
    entries: [],
    end: end1,
  });
  expect(received[1]?.check).toMatch(/^[0-9a-f]{16}$/);

  await appendFile(file, `${line2}\n`);
  await waitFor(() => received.length >= 3);
  expect(received[2]).toMatchObject({
    type: "entries",
    end: end1 + Buffer.byteLength(line2) + 1,
    entries: [{ kind: "prompt", text: "second", at: end1 }],
  });
  expect(received[2]?.check).toMatch(/^[0-9a-f]{16}$/);

  // Closing stdin stops the follower, exits 0, and leaves no tail/sh child behind.
  await child.stdin.end();
  await reading;
  expect(await child.exited).toBe(0);
  expect(received.at(-1)).toEqual({
    type: "end",
    reason: "stopped",
    fresh: false,
  });
  await waitFor(() => Bun.spawnSync(["pgrep", "-f", file]).exitCode === 1);
});

test("ama agent follow ends when the dashboard's heartbeat stops, with stdin still open", async () => {
  const file = join(root, "follow-silent.jsonl");
  await writeFile(
    file,
    `${JSON.stringify({ type: "message", id: "e0", parentId: null, timestamp: "2026-11-02T10:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "first" }] } })}\n`,
  );
  const child = Bun.spawn([process.execPath, MAIN, "agent", "follow"], {
    env: {
      ...env,
      PATH: process.env.PATH,
      AMA_FOLLOW_SILENCE_MS: "300",
    } as Record<string, string>,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const req = {
    agent: { conversation: { agent: "pi", kind: "path", value: file } },
    from: 0,
  };
  child.stdin.write(`${JSON.stringify(req)}\n`);
  await child.stdin.flush();
  // Heartbeats every 100 ms keep it going for over three silences.
  for (let i = 0; i < 10; i++) {
    await Bun.sleep(100);
    child.stdin.write("\n");
    await child.stdin.flush();
  }
  expect(child.exitCode).toBeNull();
  // Then the dashboard falls silent without closing stdin.
  const out = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  expect(JSON.parse(out.trimEnd().split("\n").at(-1) ?? "{}")).toEqual({
    type: "end",
    reason: "the dashboard's heartbeat stopped",
    fresh: false,
  });
  child.stdin.end();
});

test("agent/workspace labels, agent meta RPCs, and closed --groups carry metadata", async () => {
  const ws = (
    await ama([
      "workspace",
      "create",
      "--id",
      "w1",
      "--name",
      "Main",
      "--folder",
      folder,
      "--label",
      "infra",
    ])
  ).json();
  expect(ws.labels).toEqual(["infra"]);

  // Seed an open agent and a closed agent
  const paths = sessionPaths(env.AMA_SESSION as string, env);
  const makeRec = (id: string, closed: boolean): AgentRecord => ({
    proto: PROTO,
    rev: 0,
    id,
    session: env.AMA_SESSION as string,
    harness: "fake",
    profile: { name: "fake", command: "fake", args: [], env: {} },
    cwd: folder,
    name: id,
    workspace: { id: "w1", name: "Main", folder },
    parent: null,
    createdAt: 1000,
    model: null,
    effort: null,
    permissionMode: null,
    conversation: null,
    activity: closed ? "closed" : "idle",
    requests: [],
    turns: 1,
    readTurns: 1,
    seq: 2,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: null,
    closed: closed
      ? { at: 2000, by: "request", reason: "done", turn: false, call: null }
      : null,
  });
  for (const [id, closed] of [
    ["a1", false],
    ["a2", true],
  ] as const) {
    const dir = agentDir(paths, id);
    await mkdir(dir, { recursive: true });
    await writeRecord(dir, makeRec(id, closed));
  }

  // `ama agent label`
  const added = (
    await ama(["agent", "label", "a1", "--add", "Urgent", "--add", "ama"])
  ).json();
  expect(added.labels).toEqual(["ama", "urgent"]);

  // `ama workspace label` removes from workspace and open agents
  const wsRemoved = (
    await ama(["workspace", "label", "w1", "--remove", "infra"])
  ).json();
  expect(wsRemoved.labels).toEqual([]);

  // `ama agent meta set` + `get` on closed agent a2
  const pinned = (
    await ama(
      ["agent", "meta", "set", "a2"],
      JSON.stringify({
        action: "pins",
        change: { action: "pin", block: "10.0.abc1", title: "Note" },
      }),
    )
  ).json();
  expect(pinned.pins).toEqual([
    { block: "10.0.abc1", name: null, title: "Note" },
  ]);
  expect((await ama(["agent", "meta", "get", "a2"])).json()).toEqual(pinned);

  // `ama agent closed --groups` includes meta on closed agent rows
  const closedOut = await ama(
    ["agent", "closed", "--groups"],
    JSON.stringify({ groups: {} }),
  );
  const closedLines = closedOut.stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const rowA2 = closedLines
    .flatMap((l) => l.rows ?? [])
    .find((r: { id: string }) => r.id === "a2");
  expect(rowA2?.meta).toEqual(pinned);

  // `ama agent meta rename-label` updates open agent
  const renamed = (
    await ama(
      ["agent", "meta", "rename-label"],
      JSON.stringify({ from: "urgent", to: "p0" }),
    )
  ).json();
  expect(renamed).toEqual({ changed: 1 });
  expect((await ama(["agent", "label", "a1"])).json().labels).toEqual([
    "ama",
    "p0",
  ]);
});
