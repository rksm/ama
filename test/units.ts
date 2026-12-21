// The machine commands with real units and the fake harness: systemd user
// units on Linux, and launchd jobs on macOS (src/runner/units.ts). Run it
// with `just units`. Its name keeps it out of `just test`, since `nix flake
// check` runs without either.
//
// Each test has its own session, state folder, and runtime folder. Each
// agent's ID is ama-test-<pid>-<n>, so its unit's name is unique to this run,
// and the test kills exactly the units that it started, also when it fails.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mergeEndText,
  mergeMarkerText,
  newMergeId,
} from "../src/conversation/marker.ts";
import { newestPage } from "../src/conversation/read.ts";
import { NOTES_FILE, notesJson } from "../src/notes/machine.ts";
import { projectPath } from "../src/notes/project.ts";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import { claudeFake, claudeTranscript } from "../src/runner/fixtures/switch.ts";
import { fakeTools } from "../src/runner/fixtures/tools.ts";
import { agentDir, sessionPaths, socketFile } from "../src/runner/paths.ts";
import { type AgentRecord, readRecord } from "../src/runner/record.ts";
import {
  INBOX,
  routineStateDir,
  withLock,
} from "../src/runner/routines/store.ts";
import { START, startRunner } from "../src/runner/runner.ts";
import {
  ensureListener,
  killUnit,
  type Listener,
  stopListener,
  unitState,
} from "../src/runner/units.ts";
import { DEFAULT_TODO } from "../src/shared/org.ts";

const MAIN = new URL("../src/main.ts", import.meta.url).pathname;

type Env = Record<string, string>;

let root: string;
let folder: string;
let env: Env;
let count = 0;
/** The IDs of the agents that this run started, whose units it kills. */
const started: string[] = [];

beforeEach(async () => {
  // On macOS /tmp is a link to /private/tmp, and an agent sees its folder
  // by the resolved path.
  root = await realpath(await mkdtemp(join(tmpdir(), "ama-units-")));
  folder = join(root, "folder");
  await mkdir(folder);
  // The caller's own agent variables would make a parent or pick a session.
  const own = Object.entries(process.env).filter(
    ([key]) => !/^(AMA_|HERDR_)/.test(key),
  );
  env = {
    ...(Object.fromEntries(own) as Env),
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
    AMA_SESSION: name(),
    // The default profiles, never Robert's config.
    AMA_CONFIG: join(root, "config.yaml"),
    // A wait's settle: no check here waits for a background task's turn.
    AMA_SETTLE_MS: "200",
  };
  // No hold: a check that prompts an agent from another waits for its turn.
  await writeFile(env.AMA_CONFIG as string, "message-hold: 0\n");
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
});
afterEach(async () => {
  for (const id of started.splice(0)) await kill(id);
  await rm(root, { recursive: true });
});

const name = () => `ama-test-${process.pid}-${++count}`;
const state = (id: string) => unitState(env.AMA_SESSION as string, id, env);
/** Kills the agent's unit with its processes, as a crash of all would. */
const kill = (id: string) => killUnit(env.AMA_SESSION as string, id, env);

async function ama(args: string[], stdin = "", extra: Env = {}) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    env: { ...env, ...extra },
    stdin: new TextEncoder().encode(stdin),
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

const fake = (vars: Env = {}) => ({
  harness: "fake",
  name: "fake",
  command: process.execPath,
  args: [FAKE_HARNESS],
  env: vars,
});

/**
 * A fake that leaves a process behind which ignores SIGTERM, so that its
 * unit stops for 90 s after the runner ends (E5), and writes its PID to the
 * file. On macOS it outlives its job (E11).
 */
const leaving = (file: string) => ({
  ...fake(),
  command: "sh",
  args: [
    "-c",
    `(trap "" TERM; exec sh -c 'echo $$ > "$1"; exec sleep 600' sh ${file} </dev/null >/dev/null 2>&1) & exec "$0" "$@"`,
    process.execPath,
    FAKE_HARNESS,
  ],
});

/** Whether a process lives. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Starts a fake agent as a unit and returns its record. */
async function start(
  options: { profile?: object; args?: string[]; extra?: Env } = {},
): Promise<AgentRecord> {
  const id = name();
  started.push(id);
  const result = await ama(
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
      ...(options.args ?? []),
    ],
    JSON.stringify(options.profile ?? fake()),
    options.extra,
  );
  if (result.code !== 0) throw new Error(`start failed: ${result.stderr}`);
  return result.json();
}

const recordOf = async (id: string) =>
  readRecord(agentDir(sessionPaths(env.AMA_SESSION as string, env), id));

/** The PID of the agent's fake harness: the child of its holder that runs it. */
async function harnessPid(id: string): Promise<string> {
  const holder = String((await recordOf(id))?.run?.holder?.pid);
  const ps = Bun.spawn(["ps", "-A", "-o", "pid=,ppid=,command="], {
    stdout: "pipe",
  });
  for (const line of (await new Response(ps.stdout).text()).split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/);
    if (ppid === holder && line.includes(FAKE_HARNESS)) return pid as string;
  }
  throw new Error(`no fake harness under the holder ${holder}`);
}

/**
 * A fake that writes its variables to the file, as `env` prints them, so
 * that a check reads them on every system.
 */
const telling = (file: string) => ({
  ...fake(),
  command: "sh",
  args: ["-c", `env > ${file}; exec "$0" "$@"`, process.execPath, FAKE_HARNESS],
});

/** The variables that a telling fake wrote. */
async function harnessEnv(file: string): Promise<Env> {
  const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
  return Object.fromEntries(
    lines.map((line) => {
      const i = line.indexOf("=");
      return [line.slice(0, i), line.slice(i + 1)];
    }),
  );
}

/** Waits until the agent's record fits. */
async function until(
  id: string,
  fits: (record: AgentRecord) => boolean,
): Promise<AgentRecord> {
  for (let i = 0; i < 500; i++) {
    const record = await recordOf(id);
    if (record && fits(record)) return record;
    await Bun.sleep(20);
  }
  throw new Error(
    `the record never fit: ${JSON.stringify(await recordOf(id))}`,
  );
}

test("an agent runs in its own unit, with its variables and its parent", async () => {
  const told = join(root, "harness.env");
  const first = await start({ profile: telling(told) });
  expect(first).toMatchObject({ activity: "idle", parent: null, closed: null });
  expect(await state(first.id)).toBe("active");
  expect(await harnessEnv(told)).toMatchObject({
    AMA_AGENT: first.id,
    AMA_SESSION: env.AMA_SESSION,
    AMA_WORKSPACE: "w1",
  });

  // A start that is tried again finds the agent and starts no second runner.
  const again = await ama([
    "agent",
    "start",
    "--id",
    first.id,
    "--profile",
    "claude",
    "--folder",
    folder,
  ]);
  expect(again.json().run.pid).toBe(first.run?.pid);

  // An agent's own start, as its variables give it, names it as the parent.
  const child = await start({
    args: ["--workspace", ""],
    extra: { AMA_AGENT: first.id, AMA_WORKSPACE: "w1" },
  });
  expect(child.parent).toBe(first.id);

  // Another agent that prompts the worker hears whose worker it is. Its
  // starter hears nothing, and neither does the worker that reports to it.
  const other = await start();
  const promptAs = (agent: string, to: string) =>
    ama(["agent", "prompt", to, "hi"], "", { AMA_AGENT: agent });
  const foreign = await promptAs(other.id, child.id);
  expect(foreign.code).toBe(0);
  expect(foreign.stderr).toContain(
    `warning: ${child.id} is a worker of ${first.id}, not of you (${other.id})`,
  );
  expect((await promptAs(first.id, child.id)).stderr).toBe("");
  expect((await promptAs(child.id, first.id)).stderr).toBe("");
  expect((await ama(["agent", "wait", first.id])).json().turns).toBe(1);

  expect((await ama(["agent", "prompt", first.id, "work 300"])).code).toBe(0);
  expect((await ama(["agent", "wait", first.id])).json().turns).toBe(2);
  expect((await ama(["agent", "close", first.id])).code).toBe(0);
  expect((await ama(["agent", "wait", first.id])).json().closed.by).toBe(
    "request",
  );
  // The unit goes with its runner, so its name is free again.
  for (let i = 0; (await state(first.id)) !== "inactive"; i++) {
    if (i > 100) throw new Error("the unit stayed after the close");
    await Bun.sleep(20);
  }
});

test("an agent adds a note with ama notes add --here into its project's file in the notes folder", async () => {
  // As a dashboard names the notes folder to the machine at its connect.
  const notes = join(root, "notes");
  await mkdir(notes);
  await mkdir(env.AMA_RUNTIME_DIR as string, { recursive: true });
  await writeFile(
    join(env.AMA_RUNTIME_DIR as string, NOTES_FILE),
    notesJson(notes, "unit-machine", DEFAULT_TODO),
  );
  const agent = await start();
  const command = `${process.execPath} ${MAIN} notes add --title "Unit note" --here --body "- [ ] check it"`;
  expect(
    (await ama(["agent", "prompt", agent.id, `run ${command}`])).code,
  ).toBe(0);
  expect((await ama(["agent", "wait", agent.id])).json().turns).toBe(1);
  const text = await readFile(join(notes, projectPath(folder)), "utf8");
  expect(text).toStartWith(`#+ama_project: ${folder}\n* Unit note\n`);
  expect(text).toContain(`:AMA_SOURCE: ama:unit-machine:${agent.id}\n`);
  expect(text).toEndWith(":END:\n- [ ] check it\n");
});

test("ama agent harness switches an agent between two fake profiles, and back", async () => {
  const conversation = crypto.randomUUID();
  await claudeTranscript(root, "fake-a", conversation);
  const profile = (name: string) =>
    JSON.stringify({ harness: "fake", ...claudeFake(root, name) });
  const agent = await start({
    profile: JSON.parse(profile("fake-a")),
    args: ["--continue", conversation],
  });
  const harness = (name: string, ...flags: string[]) =>
    ama(
      ["agent", "harness", agent.id, "--profile", "-", ...flags],
      profile(name),
    );

  const preview = await harness("fake-b", "--preview");
  expect(preview.json()).toMatchObject({
    ok: true,
    counts: { prompts: 1, replies: 1 },
  });
  const switched = await harness("fake-b", "--model", "m2", "--effort", "high");
  expect(switched.json()).toEqual({ ok: true });
  const after = await recordOf(agent.id);
  expect(after).toMatchObject({
    id: agent.id,
    profile: { name: "fake-b" },
    model: "m2",
    effort: "high",
    activity: "idle",
  });
  expect(
    after?.conversation?.earlier?.map((s) => s.conversation.value),
  ).toEqual([conversation]);
  expect((await ama(["agent", "prompt", agent.id, "hi"])).code).toBe(0);
  expect((await ama(["agent", "wait", agent.id])).json().turns).toBe(1);

  // Back, with the turn of the second stint.
  expect((await harness("fake-a")).json()).toEqual({ ok: true });
  const back = await recordOf(agent.id);
  expect(back?.profile.name).toBe("fake-a");
  expect(back?.conversation?.earlier?.map((s) => s.profile)).toEqual([
    "fake-a",
    "fake-b",
  ]);
  expect(back?.turns).toBe(1);
  // Its own profile is no switch.
  expect((await harness("fake-a")).json()).toMatchObject({
    error: "bad_request",
  });
});

test("ama agent start --branch-of starts a branch that runs as its parent, kept up to the block's turn", async () => {
  const conversation = crypto.randomUUID();
  await claudeTranscript(root, "fake-a", conversation, [
    ["First?", "One."],
    ["Second?", "Two."],
  ]);
  const parent = await start({
    profile: { harness: "fake", ...claudeFake(root, "fake-a") },
    args: ["--continue", conversation, "--model", "m1", "--effort", "high"],
  });
  const read = await until(
    parent.id,
    (r) => r.conversation?.configDir === join(root, "fake-a"),
  );
  const page = await newestPage(read, null);
  const reply = page?.entries.find((e) => e.kind === "reply");
  expect(reply).toBeDefined();

  const id = name();
  started.push(id);
  const branch = await ama([
    "agent",
    "start",
    "--id",
    id,
    "--workspace",
    "w1",
    "--branch-of",
    parent.id,
    "--at",
    String(reply?.at),
  ]);
  expect(branch.stderr).toBe("");
  expect(branch.json()).toMatchObject({
    branch: { parent: parent.id, turns: 1 },
    profile: { name: "fake-a" },
    cwd: parent.cwd,
    model: "m1",
    effort: "high",
  });
  // A command for the harness goes as it is. The first plain prompt
  // carries the marker of the branch's start, and the next one none.
  const got = async () =>
    (await ama(["agent", "log", id])).stdout
      .split("\n")
      .filter((line) => line.includes("got: "))
      .map((line) => line.slice(line.indexOf("got: ") + 5));
  for (const text of ["/compact", "First to you.", "Second."]) {
    expect((await ama(["agent", "prompt", id, text])).code).toBe(0);
    expect((await ama(["agent", "wait", id])).code).toBe(0);
  }
  const [command, first, second] = await got();
  expect(command).toBe("/compact");
  expect(first).toStartWith(
    `<branch-start agent="${id}" name="${branch.json().name}" parent="${parent.id}" parent-name="${parent.name}">`,
  );
  expect(second).toBe("Second.");
  const log = (await ama(["agent", "log", id])).stdout;
  expect(log).toContain(`You are a new agent from here on`);
  expect(log).toContain("</branch-start>");
  expect(log).toContain("First to you.");
  expect((await recordOf(id))?.branch).toEqual({
    parent: parent.id,
    turns: 1,
    told: true,
  });

  // An offset that names no entry starts nothing.
  const bad = await ama([
    "agent",
    "start",
    "--id",
    name(),
    "--workspace",
    "w1",
    "--branch-of",
    parent.id,
    "--at",
    "1",
  ]);
  expect(bad.code).not.toBe(0);
  expect(bad.stderr).toContain("no turn");
  const branchAt = (at: string) =>
    ama([
      "agent",
      "start",
      "--id",
      name(),
      "--workspace",
      "w1",
      "--branch-of",
      parent.id,
      "--at",
      at,
    ]);
  expect((await branchAt("0x10")).stderr).toContain("must be a byte offset");

  // After a harness switch, the next harness knows none of the earlier
  // stint's prompts, so a branch cannot end in it.
  const switched = await ama(
    ["agent", "harness", parent.id, "--profile", "-"],
    JSON.stringify({ harness: "fake", ...claudeFake(root, "fake-b") }),
  );
  expect(switched.json()).toEqual({ ok: true });
  expect((await branchAt(String(reply?.at))).stderr).toContain(
    "after the agent's last harness switch",
  );
});

test("a branch leaves before or after a merge as a prompt, which is a turn, and keeps a merge of turns with the turn before it", async () => {
  const source = {
    agent: "other",
    name: "other",
    harness: "claude",
    model: null,
  };
  const asPrompt = newMergeId();
  const asHistory = newMergeId();
  const conversation = crypto.randomUUID();
  await claudeTranscript(root, "fake-a", conversation, [
    ["First?", "One."],
    [
      `${mergeMarkerText({ id: asPrompt, way: "message", source, upto: 10 })}\n\nThe other branch found teal.`,
      "Noted.",
    ],
    [mergeMarkerText({ id: asHistory, way: "turns", source, upto: 20 })],
    ["Theirs?", "Yes."],
    [mergeEndText(asHistory, "other")],
    ["Last?", "Done."],
  ]);
  const parent = await start({
    profile: { harness: "fake", ...claudeFake(root, "fake-a") },
    args: ["--continue", conversation],
  });
  const read = await until(
    parent.id,
    (r) => r.conversation?.configDir === join(root, "fake-a"),
  );
  const entries = (await newestPage(read, null))?.entries ?? [];
  const at = (text: string) => {
    const found = entries.find((e) => "text" in e && e.text === text);
    if (!found) throw new Error(`no entry ${text}`);
    return found as typeof found & { id?: string };
  };
  const merge = entries.find(
    (e) => e.kind === "divider" && e.merge?.id === asPrompt,
  ) as { id?: string } | undefined;
  expect(merge?.id).toBeTruthy();

  const branchAt = async (entry: string) => {
    const id = name();
    started.push(id);
    const result = await ama([
      "agent",
      "start",
      "--id",
      id,
      "--workspace",
      "w1",
      "--branch-of",
      parent.id,
      "--at",
      String(at(entry).at),
    ]);
    expect(result.stderr).toBe("");
    const dir = agentDir(sessionPaths(env.AMA_SESSION as string, env), id);
    return JSON.parse(await readFile(join(dir, START), "utf8"));
  };
  // Before the merge as a prompt: the cut ends before its prompt.
  expect(await branchAt("One.")).toMatchObject({
    branch: { parent: parent.id, turns: 1 },
    from: { cut: { last: at("First?").id, next: merge?.id } },
  });
  // After it: the merge's reply ends turn 2, and the merge of turns that
  // follows stays with it, as the cut before the next prompt keeps it.
  for (const entry of ["Noted.", "Yes."]) {
    expect(await branchAt(entry)).toMatchObject({
      branch: { parent: parent.id, turns: 2 },
      from: { cut: { last: merge?.id, next: at("Last?").id } },
    });
  }
});

test("a logic that dies comes back to the harness: idle, in a turn, and with a request", async () => {
  const agent = await start();
  const harness = await harnessPid(agent.id);
  const holder = agent.run?.holder?.pid;
  expect(holder).toBeNumber();
  /** Kills the logic, as a crash would, and waits for the next one. */
  async function killLogic(): Promise<AgentRecord> {
    const logic = (await recordOf(agent.id))?.run?.pid as number;
    process.kill(logic, "SIGKILL");
    return until(agent.id, (r) => r.run?.pid !== logic);
  }

  expect(await killLogic()).toMatchObject({
    activity: "idle",
    closed: null,
    run: { holder: { pid: holder } },
  });

  await ama(["agent", "prompt", agent.id, "work 1500"]);
  await until(agent.id, (r) => r.activity === "working");
  await killLogic();
  expect((await ama(["agent", "wait", agent.id])).json()).toMatchObject({
    activity: "idle",
    turns: 1,
  });

  await ama(["agent", "prompt", agent.id, "ask choice"]);
  const asked = await until(agent.id, (r) => r.requests.length === 1);
  expect((await killLogic()).requests).toEqual(asked.requests);
  expect((await ama(["agent", "answer", agent.id, "1"])).code).toBe(0);
  expect((await ama(["agent", "wait", agent.id])).json()).toMatchObject({
    activity: "idle",
    turns: 2,
    requests: [],
  });

  // A reload ends the logic on request, in the same way.
  const logic = (await recordOf(agent.id))?.run?.pid;
  expect((await ama(["agent", "reload", agent.id])).json()).toEqual({
    ok: true,
  });
  await until(agent.id, (r) => r.run?.pid !== logic);
  expect((await ama(["agent", "prompt", agent.id, "hi"])).code).toBe(0);
  expect((await ama(["agent", "wait", agent.id])).json().turns).toBe(3);

  // The fake harness never ended.
  expect(await harnessPid(agent.id)).toBe(harness);
  expect((await ama(["agent", "log", agent.id])).stdout).not.toContain(
    "closed",
  );
}, 30_000);

test("ama agent stream goes on across a reload, without the reply from before, and ends with the agent", async () => {
  const agent = await start();
  const child = Bun.spawn(
    [process.execPath, MAIN, "agent", "stream", agent.id],
    {
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const lines: { reply: { id: string; at: number; text: string } | null }[] =
    [];
  void (async () => {
    let text = "";
    for await (const chunk of child.stdout.pipeThrough(
      new TextDecoderStream(),
    )) {
      const parts = (text + chunk).split("\n");
      text = parts.pop() ?? "";
      for (const part of parts) lines.push(JSON.parse(part));
    }
  })();
  const seen = async (fits: (line: (typeof lines)[number]) => boolean) => {
    for (let i = 0; i < 500 && !lines.some(fits); i++) await Bun.sleep(20);
    expect(lines.some(fits)).toBe(true);
  };
  await seen(() => true);
  await ama([
    "agent",
    "prompt",
    agent.id,
    "say m1 3000 one two three four five six seven eight nine ten; work 1000",
  ]);
  await seen((line) => (line.reply?.text ?? "").includes("two"));
  const before = lines.length;
  const logic = (await recordOf(agent.id))?.run?.pid;
  expect((await ama(["agent", "reload", agent.id])).json()).toEqual({
    ok: true,
  });
  await until(agent.id, (r) => r.run?.pid !== logic);
  // The next logic answers the stream again, and saw no start of m1.
  await seen((line) => lines.indexOf(line) >= before && line.reply === null);
  expect((await ama(["agent", "wait", agent.id])).json().turns).toBe(1);
  expect(lines.slice(before).every((line) => line.reply === null)).toBe(true);
  // A close ends the agent's socket, and so the stream.
  await ama(["agent", "close", agent.id]);
  expect(await child.exited).toBe(0);
}, 30_000);

test("ama live eval runner/ID runs a module in the agent's logic", async () => {
  const agent = await start();
  const file = join(root, "probe.ts");
  await writeFile(
    file,
    "export default ({ record }) => ({ id: record.id, pid: process.pid });\n",
  );
  const result = await ama(["live", "eval", `runner/${agent.id}`, file]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.json()).toEqual({ id: agent.id, pid: agent.run?.pid });
  // As ama live status names it, and the log too.
  const named = `runner/${env.AMA_SESSION}/${agent.id}`;
  expect((await ama(["live", "eval", named, file])).json().id).toBe(agent.id);
  expect((await ama(["live", "log"])).stdout).toContain(`eval  ${named}`);
});

test("a resume ends an old unit that still stops, and takes a new profile", async () => {
  const leftover = join(root, "leftover.pid");
  const agent = await start({ profile: leaving(leftover) });
  await ama(["agent", "close", agent.id]);
  // launchd keeps no job to stop the leftover (E11).
  for (
    let i = 0;
    process.platform === "linux" && (await state(agent.id)) !== "deactivating";
    i++
  ) {
    if (i > 100) throw new Error("the unit did not stay to stop its leftover");
    await Bun.sleep(20);
  }

  const before = Date.now();
  const resumed = await ama(
    ["agent", "resume", agent.id, "--profile", "-"],
    JSON.stringify(fake({ NEW: "1" })),
  );
  expect(resumed.code).toBe(0);
  expect(Date.now() - before).toBeLessThan(20_000);
  expect(resumed.json()).toMatchObject({
    activity: "idle",
    closed: null,
    profile: { env: { NEW: "" } },
  });
  expect(resumed.json().run.pid).not.toBe(agent.run?.pid);
  expect((await recordOf(agent.id))?.profile.env).toEqual({ NEW: "1" });

  // An open agent resumes no second time.
  expect((await ama(["agent", "resume", agent.id])).stderr).toContain("runs");
  // A profile of another harness cannot resume it.
  await ama(["agent", "close", agent.id]);
  expect(
    (await ama(["agent", "resume", agent.id, "--profile", "claude"])).code,
  ).toBe(2);
  expect((await ama(["agent", "forget", agent.id])).code).toBe(0);
  expect(await recordOf(agent.id)).toBeNull();
  // systemd ended the leftover with its unit, and launchd leaves it.
  const pid = Number(await readFile(leftover, "utf8"));
  if (alive(pid)) process.kill(pid, "SIGKILL");
});

test("a close with --forget leaves no closed agent", async () => {
  const agent = await start();
  const closed = await ama(["agent", "close", "--forget", agent.id]);
  expect(closed.code, closed.stderr).toBe(0);
  expect(await recordOf(agent.id)).toBeNull();
});

test("a resume with --folder moves the agent into that folder", async () => {
  const agent = await start();
  await ama(["agent", "close", agent.id]);
  const other = join(root, "other");
  const refused = await ama(["agent", "resume", agent.id, "--folder", other]);
  expect(refused.stderr).toContain(`no folder ${other}`);
  await mkdir(other);
  const resumed = await ama(["agent", "resume", agent.id, "--folder", other]);
  expect(resumed.code, resumed.stderr).toBe(0);
  expect(resumed.json()).toMatchObject({ cwd: other, closed: null });
  expect((await recordOf(agent.id))?.cwd).toBe(other);
});

test("of two resumes at once, the second kills no runner of the first", async () => {
  const agent = await start();
  await ama(["agent", "close", agent.id]);
  const both = await Promise.all([
    ama(["agent", "resume", agent.id]),
    ama(["agent", "resume", agent.id]),
  ]);
  const pids = both.flatMap((r) => (r.code === 0 ? [r.json().run.pid] : []));
  expect(pids.length).toBeGreaterThan(0);
  // One runner started, and both resumes that succeeded name it.
  const log = (await ama(["agent", "log", agent.id])).stdout;
  expect(log.match(/resumes the agent/g)?.length).toBe(1);
  expect(new Set(pids).size).toBe(1);
});

test("a restart moves a running agent and one whose runner hangs", async () => {
  const agent = await start();
  const restarted = await ama(["agent", "restart", agent.id]);
  expect(restarted.json()).toMatchObject({ activity: "idle", closed: null });
  const pid = restarted.json().run.pid;
  expect(pid).not.toBe(agent.run?.pid);
  // launchd's SIGTERM counts as a shutdown (terminatedBy in units.ts).
  expect((await ama(["agent", "log", agent.id])).stdout).toContain(
    process.platform === "darwin" ? "closed by shutdown" : "closed by signal",
  );

  process.kill(pid, "SIGSTOP");
  const hung = await ama(["agent", "restart", agent.id]);
  expect(hung.json()).toMatchObject({ activity: "idle", closed: null });
  expect(hung.json().run.pid).not.toBe(pid);
  // The kill took the logic that hung, not only its holder.
  for (let i = 0; alive(pid); i++) {
    if (i > 100) throw new Error("the logic that hung outlived the restart");
    await Bun.sleep(20);
  }
}, 30_000);

test("a cd waits for the turn's end and restarts the agent in the folder", async () => {
  const agent = await start();
  const other = join(root, "other");
  await mkdir(other);
  await ama(["agent", "prompt", agent.id, "work 1500"]);
  await until(agent.id, (r) => r.activity === "working");
  const moved = await ama(["agent", "cd", agent.id, other]);
  expect(moved.json()).toMatchObject({
    activity: "idle",
    closed: null,
    cwd: other,
    turns: 1,
    workspace: { id: "w1" },
  });
  expect(moved.json().run.pid).not.toBe(agent.run?.pid);
  const missing = await ama(["agent", "cd", agent.id, join(root, "gone")]);
  expect(missing.code).not.toBe(0);
}, 30_000);

test("a conversation stays held while the holder's unit runs, also without its socket", async () => {
  const holder = await start();
  const conversation = holder.conversation?.value as string;
  // A busy runner with a full backlog refuses connections as a missing socket does.
  await rm(socketFile(sessionPaths(env.AMA_SESSION as string, env), holder.id));
  const other = name();
  started.push(other);
  const result = await ama(
    [
      "agent",
      "start",
      "--id",
      other,
      "--profile",
      "-",
      "--folder",
      folder,
      "--workspace",
      "w1",
      "--continue",
      conversation,
    ],
    JSON.stringify(fake()),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`holds the conversation ${conversation}`);
});

test("resume-after-boot resumes the agents that the last reboot closed, once per boot", async () => {
  const boot = (n: number) => ({
    AMA_BOOT_ID: `ama-test-${process.pid}-boot${n}`,
  });
  // In boot 1: a runner that the shutdown stops in order. It runs here,
  // with a systemctl that says the user's systemd stops.
  const orderly = name();
  started.push(orderly);
  const tools = {
    ...env,
    PATH: await fakeTools(root, { systemState: "stopping" }),
    ...boot(1),
  };
  const written = await ama(
    [
      "agent",
      "start",
      "--id",
      orderly,
      "--profile",
      "-",
      "--folder",
      folder,
      "--workspace",
      "w1",
    ],
    JSON.stringify(fake()),
    { PATH: tools.PATH },
  );
  expect(written.stderr).toMatch(/(systemd-run|launchctl) is not in the PATH/);
  const runner = await startRunner(orderly, env.AMA_SESSION as string, tools);
  // One whose runner the shutdown kills, and one closed on request.
  const killed = await start({ extra: boot(1) });
  const closed = await start({ extra: boot(1) });
  await ama(["agent", "close", closed.id]);
  for (let i = 0; (await recordOf(orderly))?.activity !== "idle"; i++) {
    if (i > 100) throw new Error("the orderly agent did not start");
    await Bun.sleep(50);
  }
  runner.terminate();
  expect((await runner.done).by).toBe("shutdown");
  await kill(killed.id);

  // Boot 2. Both closes show as the reboot's.
  const shown = (await ama(["agent", "closed"], "", boot(2))).stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as AgentRecord);
  expect(Object.fromEntries(shown.map((r) => [r.id, r.closed?.by]))).toEqual({
    [orderly]: "shutdown",
    [killed.id]: "shutdown",
    [closed.id]: "request",
  });

  // Two automatic runs at once: one resumes, and the other finds the marker.
  const both = await Promise.all([
    ama(["agent", "resume-after-boot"], "", boot(2)),
    ama(["agent", "resume-after-boot"], "", boot(2)),
  ]);
  expect(both.map((r) => r.code)).toEqual([0, 0]);
  const resumed = both
    .flatMap((r) => r.stdout.trim().split("\n"))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AgentRecord);
  expect(resumed.map((r) => r.id).sort()).toEqual([orderly, killed.id].sort());
  expect(both.some((r) => r.stderr.includes("ran already"))).toBe(true);
  for (const id of [orderly, killed.id]) {
    expect(await recordOf(id)).toMatchObject({
      activity: "idle",
      closed: null,
      run: { bootId: boot(2).AMA_BOOT_ID },
    });
    expect(await state(id)).toBe("active");
    const log = (await ama(["agent", "log", id])).stdout;
    expect(log.match(/resumes the agent/g)?.length).toBe(1);
  }
  expect((await recordOf(closed.id))?.closed?.by).toBe("request");
}, 60_000);

test("resume-after-boot resumes only the last reboot's agents, also with --force", async () => {
  const boot = (n: number) => ({
    AMA_BOOT_ID: `ama-test-${process.pid}-boot${n}`,
  });
  const resumedBy = async (args: string[], n: number) => {
    const run = await ama(["agent", "resume-after-boot", ...args], "", boot(n));
    expect(run.code).toBe(0);
    return run.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as AgentRecord).id)
      .sort();
  };
  // Boot 1 ends with two agents.
  const kept = await start({ extra: boot(1) });
  const left = await start({ extra: boot(1) });
  await kill(kept.id);
  await kill(left.id);

  // In boot 2, Robert resumes one by hand and leaves the other closed, and
  // starts a new one. No run of resume-after-boot comes.
  expect((await ama(["agent", "resume", kept.id], "", boot(2))).code).toBe(0);
  const fresh = await start({ extra: boot(2) });
  await kill(kept.id);
  await kill(fresh.id);

  // Boot 3: the automatic run and the palette's take boot 2's agents only.
  expect(await resumedBy([], 3)).toEqual([kept.id, fresh.id].sort());
  expect(await resumedBy(["--force"], 3)).toEqual([]);
  expect(
    (await ama(["agent", "get", left.id], "", boot(3))).json().closed.by,
  ).toBe("shutdown");

  // Boot 4: a run with --force that finds no marker makes it the same way.
  await kill(kept.id);
  expect(await resumedBy(["--force"], 4)).toEqual([kept.id]);
  const automatic = await ama(["agent", "resume-after-boot"], "", boot(4));
  expect(automatic.stderr).toContain("ran already");
  expect((await recordOf(left.id))?.run?.bootId).toBe(boot(1).AMA_BOOT_ID);
}, 60_000);

test("a routine's listener puts its lines into the inbox, and the next look after an end of either side finds the end once", async () => {
  const session = env.AMA_SESSION as string;
  env.AMA_ROUTINES_DIR = join(root, "repo");
  const routine = "pusher";
  const dir = join(env.AMA_ROUTINES_DIR, routine);
  const record = routineStateDir(session, routine, env);
  await mkdir(dir, { recursive: true });
  await mkdir(record, { recursive: true });
  // It names its parent's process group, which holds the event command (its
  // own group holds only it), prints one event, and waits for the file stop.
  await writeFile(
    join(dir, "listen"),
    '#!/bin/sh\nps -o pgid= -p $PPID > group\necho "$AMA_ROUTINE_DIR" > seen\necho \'{"id":"e1","title":"first"}\'\nwhile [ ! -e stop ]; do sleep 0.1; done\n',
    { mode: 0o755 },
  );
  const look = () => ensureListener(session, routine, dir, record, env);
  const ending = async () => {
    let seen: Listener = "runs";
    for (let i = 0; i < 250 && seen === "runs"; i++) {
      await Bun.sleep(20);
      seen = await look();
    }
    return seen;
  };
  const inbox = () => readFile(join(record, INBOX), "utf8").catch(() => "");
  try {
    expect(await look()).toBe("started");
    for (let i = 0; i < 250 && !(await inbox()).includes('"e1"'); i++) {
      await Bun.sleep(20);
    }
    expect(await inbox()).toContain('"id":"e1"');
    expect(await look()).toBe("runs");
    expect((await readFile(join(dir, "seen"), "utf8")).trim()).toBe(record);

    await writeFile(join(dir, "stop"), "");
    expect(await ending()).toEqual({
      ended: expect.stringContaining("the listener ended with exit code 0"),
    });

    // The end freed the name, and the tick starts it again. An event
    // command that dies ends the listener too, which would lose each line.
    await rm(join(dir, "stop"));
    expect(await look()).toBe("started");
    // The second e1 in the inbox shows that the new event command runs.
    const twice = async () => (await inbox()).split('"e1"').length === 3;
    for (let i = 0; i < 250 && !(await twice()); i++) await Bun.sleep(20);
    const group = (await readFile(join(dir, "group"), "utf8")).trim();
    // Its command line, unlike the shell's, starts with Bun.
    const found = Bun.spawnSync([
      "pgrep",
      "-g",
      group,
      "-f",
      `^${process.execPath} .*routine event`,
    ]);
    const pid = Number(found.stdout.toString().trim().split("\n")[0]);
    expect(pid).toBeGreaterThan(0);
    process.kill(pid, "SIGTERM");
    expect(await ending()).toEqual({
      ended: expect.stringContaining("ama routine event ended with exit code"),
    });

    expect(await look()).toBe("started");
    await stopListener(session, routine, record, env);
    expect(await look()).toBe("started");

    // A change of a script moves the routine's copy (P27): the listener
    // starts again from the new folder, which is no end. The last line that
    // the old listener prints at its SIGTERM still reaches the inbox, also
    // while the stop's caller holds the routine's lock, as the tick does.
    // The copy's listen knows the working folder.
    const moved = join(root, "copy-2");
    await mkdir(moved);
    await writeFile(
      join(moved, "listen"),
      '#!/bin/sh\necho "$AMA_ROUTINE_FOLDER" > folder\ntrap \'echo "{\\"id\\":\\"bye\\"}"; exit 0\' TERM\necho \'{"id":"e2"}\'\nwhile :; do sleep 0.1; done\n',
      { mode: 0o755 },
    );
    const lookMoved = () =>
      ensureListener(session, routine, moved, record, {
        ...env,
        AMA_ROUTINE_FOLDER: dir,
      });
    expect(await lookMoved()).toBe("started");
    for (let i = 0; i < 250 && !(await inbox()).includes('"e2"'); i++) {
      await Bun.sleep(20);
    }
    expect(await inbox()).toContain('"id":"e2"');
    expect((await readFile(join(moved, "folder"), "utf8")).trim()).toBe(dir);
    expect(await lookMoved()).toBe("runs");
    await withLock(record, () => stopListener(session, routine, record, env));
    expect(await inbox()).toContain('"id":"bye"');
    // The stop left no listen.folder, so the next stop looks at no unit.
    expect(await Bun.file(join(record, "listen.folder")).exists()).toBe(false);
  } finally {
    await stopListener(session, routine, record, env);
  }
}, 30_000);
