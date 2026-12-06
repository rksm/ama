// The crash check of routines (ROUTINES.org, step 2): `ama routine tick`
// runs routines whose runs are fake agents as real units, as
// test/smoke-machine.ts runs agents. It cuts the tick at each step
// (AMA_TICK_CRASH), kills a run's runner, and fakes a reboot between two
// ticks (AMA_BOOT_ID), and checks that each ends in one run with one agent,
// one first prompt, and its verdict. Run it with `just routines`.
//
// The session is ama-test-<pid>-<n>, with folders of its own, and the check
// kills exactly the units that it started, also when it fails.

import { afterAll, expect, test } from "bun:test";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import { type AgentRecord, readRecord } from "../src/runner/record.ts";
import { createRoutine } from "../src/runner/routines/files.ts";
import { git } from "../src/runner/routines/git.ts";
import {
  readRoutineRecord,
  readRun,
  routineStateDir,
} from "../src/runner/routines/store.ts";
import { killUnit } from "../src/runner/units.ts";
import type { RoutineRecord, RoutineRun } from "../src/view/routines.ts";

const MAIN = new URL("../src/main.ts", import.meta.url).pathname;
const root = await mkdtemp(join(tmpdir(), "ama-routines-"));
const session = `ama-test-${process.pid}-1`;
const repo = join(root, "repo");
const config = join(root, "config.yaml");
await writeFile(
  config,
  `profiles:\n  routine-fake:\n    harness: fake\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(FAKE_HARNESS)}]\n`,
);
// The caller's own agent variables would make a parent or pick a session.
const env: Record<string, string> = {
  ...(Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(AMA_|HERDR_)/.test(key)),
  ) as Record<string, string>),
  HOME: root,
  AMA_STATE_DIR: join(root, "state"),
  AMA_RUNTIME_DIR: join(root, "run"),
  AMA_CONFIG: config,
  AMA_ROUTINES_DIR: repo,
  AMA_SESSION: session,
};
const paths = sessionPaths(session, env);
// Without a quota snapshot from a dashboard, no run starts (limits.ts).
await mkdir(env.AMA_RUNTIME_DIR as string, { recursive: true });
await writeFile(
  join(env.AMA_RUNTIME_DIR as string, "quota.json"),
  JSON.stringify({
    quota: { fetchedAt: 1, accounts: [], pools: [], history: [] },
    error: null,
  }),
);

afterAll(async () => {
  let ids: string[] = [];
  try {
    ids = await readdir(paths.agents);
  } catch {}
  for (const id of ids) await killUnit(session, id, env);
  await rm(root, { recursive: true });
});

async function ama(
  args: string[],
  extra: Record<string, string> = {},
  stdin = "",
) {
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
  return { stdout, stderr, code };
}

async function ok(args: string[], extra: Record<string, string> = {}) {
  const r = await ama(args, extra);
  if (r.code !== 0)
    throw new Error(`ama ${args.join(" ")} failed (${r.code}): ${r.stderr}`);
  return r.stdout;
}

/**
 * A routine that runs on the fake harness, with a watch script that prints
 * one event, turned on. Only Claude Code keeps a sandbox (P19), so it runs
 * outside it unless `sandboxed`.
 */
async function routine(name: string, sandboxed = false): Promise<void> {
  const folder = await createRoutine(repo, name, env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\nrun:\n  profile: routine-fake\n  max-minutes: 10\nbudget:\n  runs-per-day: 5\n  dollars-per-week: 1\n  dollars-per-run: 0.5\n---\nFile the thing.\n",
  );
  await writeFile(
    join(folder, "watch"),
    `#!/bin/sh\necho '{"id":"e1","title":"a thing"}'\n`,
  );
  await chmod(join(folder, "watch"), 0o755);
  await ok(["routine", "resume", name]);
  if (!sandboxed) {
    await appendFile(join(repo, "SANDBOX.yaml"), `${name}:\n  sandbox: off\n`);
    await ok(["routine", "commit", name, "--sandbox"]);
  }
}

const state = (name: string) => routineStateDir(session, name, env);
async function record(name: string): Promise<RoutineRecord> {
  const r = await readRoutineRecord(state(name));
  if (!r) throw new Error(`no record of ${name}`);
  return r;
}
async function run(name: string, n = 1): Promise<RoutineRun> {
  const r = await readRun(state(name), n);
  if (!r) throw new Error(`no run ${n} of ${name}`);
  return r;
}
async function agent(id: string): Promise<AgentRecord> {
  const r = await readRecord(agentDir(paths, id));
  if (!r) throw new Error(`no agent ${id}`);
  return r;
}
/** Waits until the agent is idle with an empty queue, and returns its record. */
async function idle(id: string): Promise<AgentRecord> {
  await ok(["agent", "wait", id, "--timeout", "30"]);
  return agent(id);
}
const runFiles = async (name: string) =>
  (await readdir(join(state(name), "runs"))).filter((f) => f.endsWith(".json"));

test("a run from its check to its commit, with a reminder and the verdict through the outbox", async () => {
  await routine("filer");
  await ok(["routine", "tick"]);
  expect((await record("filer")).openRun).toBe(1);
  const first = await idle("filer-r1");
  expect(first).toMatchObject({
    routine: { name: "filer", run: 1 },
    turns: 1,
    parent: null,
  });
  expect(first.cwd).toBe(join(repo, "filer"));

  // An idle run without a verdict gets one reminder.
  await ok(["routine", "tick"]);
  expect((await run("filer")).reminded).not.toBeNull();
  await idle("filer-r1");

  // The run learns a rule, changes a script, and ends with its verdict.
  await ok([
    "agent",
    "prompt",
    "filer-r1",
    `run echo learned >> memory.md\nrun echo 'exit 1' >> watch\nrun ${process.execPath} ${MAIN} routine done done filed the thing`,
  ]);
  await idle("filer-r1");
  await ok(["routine", "tick"]);
  expect(await run("filer")).toMatchObject({
    verdict: "done",
    line: "filed the thing",
  });
  for (let i = 0; i < 50 && !(await agent("filer-r1")).closed; i++)
    await Bun.sleep(100);
  await ok(["routine", "tick"]);
  const done = await run("filer");
  expect((await record("filer")).openRun).toBeNull();
  expect(done.commit).not.toBeNull();
  expect(
    await git(repo, ["show", "--name-only", "--format=%s", "HEAD"], env),
  ).toBe("filer run 1: done: filed the thing\n\nfiler/memory.md\n");
  expect(await Bun.file(join(repo, "filer", "watch")).text()).not.toContain(
    "exit 1",
  );
  const log = await ok(["routine", "log", "filer"]);
  expect(log).toContain("run 1 done: filed the thing");
  expect(log).toContain("undid run 1's change of watch");
  // The seen-list keeps the event from waking a second run.
  await ok(["routine", "run", "filer"]);
  expect((await run("filer", 2)).events.map((e) => e.id)).toEqual([
    expect.stringMatching(/^run-/),
  ]);
}, 120_000);

for (const point of ["triage", "record", "run-file", "start"]) {
  test(`a tick that crashes at ${point} ends in one run with one first prompt`, async () => {
    const name = `cut-${point}`;
    await routine(name);
    const crashed = await ama(["routine", "tick"], { AMA_TICK_CRASH: point });
    expect(crashed.code).toBe(137);
    await ok(["routine", "tick"]);
    await ok(["routine", "tick"]);
    expect(await runFiles(name)).toEqual(["1.json"]);
    expect((await record(name)).openRun).toBe(1);
    expect((await record(name)).waiting).toEqual([]);
    const a = await idle(`${name}-r1`);
    // The first prompt and, a tick later, the one reminder.
    expect(a.turns).toBeLessThanOrEqual(2);
    expect((await run(name)).events.map((e) => e.id)).toEqual(["e1"]);
    // The next check prints the same event, which the seen-list drops.
    await writeFile(
      join(state(name), "routine.json"),
      JSON.stringify({ ...(await record(name)), nextCheck: Date.now() - 1 }),
    );
    await ok(["routine", "tick"]);
    const after = await record(name);
    expect([...after.pending, ...after.waiting]).toEqual([]);
  }, 60_000);
}

test("a run over its minutes fails, and its agent closes", async () => {
  const name = "slow";
  await routine(name);
  await ok(["routine", "tick"]);
  await idle(`${name}-r1`);
  const r = await run(name);
  await writeFile(
    join(state(name), "runs", "1.json"),
    JSON.stringify({ ...r, workSince: r.workSince - 11 * 60_000 }),
  );
  await ok(["routine", "tick"]);
  expect(await run(name)).toMatchObject({
    verdict: "failed",
    line: "it ran longer than its 10 minutes",
  });
}, 60_000);

test("a sandboxed routine whose profile names another harness than Claude Code fails its run (P19)", async () => {
  const name = "walled";
  await routine(name, true);
  await ok(["routine", "tick"]);
  expect(await run(name)).toMatchObject({
    verdict: "failed",
    line: "its agent did not start: a sandboxed routine runs on Claude Code, but its profile names fake",
  });
  expect((await record(name)).openRun).toBeNull();
}, 60_000);

test("allow for this routine commits its rule into may.run and answers the question, and disallow takes it out (P10)", async () => {
  const name = "allower";
  const id = `${name}-r1`;
  await routine(name);
  await ok(["routine", "tick"]);
  await idle(id);
  await ok(["agent", "prompt", id, "ask permission"]);
  expect((await idle(id)).requests).toHaveLength(1);
  // The run's own change of ROUTINE.md stays in the folder, for its own commit.
  const file = join(repo, name, "ROUTINE.md");
  await appendFile(file, "A run's note.\n");
  const day = new Date().toISOString().slice(0, 10);
  const allowed = JSON.parse(
    await ok(["routine", "allow", id, "git log *", "--json"]),
  );
  expect(allowed).toMatchObject({
    routine: name,
    rule: "git log *",
    may: [{ rule: "git log *", date: day }],
    answer: { ok: true },
  });
  expect(allowed.holds).toContain("once its trial ends");
  const head = await git(repo, ["show", `HEAD:${name}/ROUTINE.md`], env);
  expect(head).toContain(`run:\n    - "git log *"  # allowed ${day}\n`);
  expect(head).not.toContain("A run's note.");
  expect(await Bun.file(file).text()).toContain("A run's note.");
  expect(await Bun.file(file).text()).toContain('- "git log *"');
  expect((await idle(id)).requests).toEqual([]);
  expect(await ok(["routine", "log", name])).toContain(
    "you changed ROUTINE.md in",
  );
  expect(await ok(["routine", "may", name])).toBe(
    `git log *  (allowed ${day})\n`,
  );
  await ok(["routine", "disallow", name, "git log *"]);
  expect(JSON.parse(await ok(["routine", "may", name, "--json"]))).toEqual({
    routine: name,
    may: [],
  });
  // No question waits now.
  expect((await ama(["routine", "allow", id, "date"])).stderr).toContain(
    "asks for no permission",
  );
}, 60_000);

/** Kills the agent's holder, as a crash of the runner would. */
async function crash(id: string): Promise<void> {
  const pid = (await agent(id)).run?.holder?.pid;
  if (!pid) throw new Error(`${id} has no holder`);
  process.kill(pid, "SIGKILL");
  for (let i = 0; i < 100; i++) {
    const r = await ama(["agent", "get", id]);
    if (JSON.parse(r.stdout).closed) return;
    await Bun.sleep(100);
  }
  throw new Error(`${id} did not show as closed`);
}

test("a run whose runner crashes resumes once, and fails at the second crash", async () => {
  await routine("crashy");
  await ok(["routine", "tick"]);
  await idle("crashy-r1");
  await crash("crashy-r1");
  await ok(["routine", "tick"]);
  expect((await run("crashy")).resumes).toBe(1);
  const resumed = await idle("crashy-r1");
  expect(resumed.closed).toBeNull();
  await crash("crashy-r1");
  await ok(["routine", "tick"]);
  expect(await run("crashy")).toMatchObject({ verdict: "failed" });
  await ok(["routine", "tick"]);
  expect((await record("crashy")).openRun).toBeNull();
}, 120_000);

test("a reboot between two ticks resumes the run's agent", async () => {
  await routine("rebooted");
  await ok(["routine", "tick"]);
  await idle("rebooted-r1");
  await crash("rebooted-r1");
  const boot = { AMA_BOOT_ID: "a-later-boot" };
  const shown = JSON.parse(
    (await ama(["agent", "get", "rebooted-r1"], boot)).stdout,
  );
  expect(shown.closed.by).toBe("shutdown");
  await ok(["routine", "tick"], boot);
  expect((await run("rebooted")).resumes).toBe(1);
  expect((await idle("rebooted-r1")).closed).toBeNull();
}, 120_000);
