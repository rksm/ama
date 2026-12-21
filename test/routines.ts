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
import { readMove } from "../src/runner/routines/moves.ts";
import {
  readRoutineRecord,
  readRun,
  routineStateDir,
} from "../src/runner/routines/store.ts";
import {
  killUnit,
  LAUNCHD,
  listenerName,
  serviceRuns,
  stopListener,
} from "../src/runner/units.ts";
import { CommandFailed, type Target } from "../src/server/machine.ts";
import { moveRoutine } from "../src/server/routines.ts";
import {
  type RoutineRecord,
  type RoutineRun,
  runMachine,
} from "../src/view/routines.ts";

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
  // The second session's units are a move's runs on "another machine".
  for (const ownEnv of [env, { ...env, ...two }]) {
    const own = ownEnv.AMA_SESSION as string;
    let ids: string[] = [];
    try {
      ids = await readdir(sessionPaths(own, ownEnv).agents);
    } catch {}
    for (const id of ids) await killUnit(own, id, ownEnv);
  }
  await rm(root, { recursive: true });
});

/**
 * Two more machines for a routine's move, each a session with folders of
 * its own: "two" can run the routine, and "three" has no bot for messages,
 * so it refuses one. A test's session never reaches Telegram, so the
 * token file is a stand-in.
 */
const machineEnv = (n: number, config: string): Record<string, string> => ({
  AMA_STATE_DIR: join(root, `state${n}`),
  AMA_RUNTIME_DIR: join(root, `run${n}`),
  AMA_CONFIG: config,
  AMA_ROUTINES_DIR: join(root, `repo${n}`),
  AMA_SESSION: `ama-test-${process.pid}-${n}`,
});
const configTwo = join(root, "config-two.yaml");
await writeFile(join(root, "bot-token"), "1:stand-in\n");
await writeFile(
  configTwo,
  `profiles:\n  routine-fake:\n    harness: fake\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(FAKE_HARNESS)}]\nroutines:\n  telegram:\n    token-file: ${join(root, "bot-token")}\n    chat: 1\n`,
);
const two = machineEnv(2, configTwo);
const three = machineEnv(3, config);
for (const m of [two, three]) {
  await mkdir(m.AMA_RUNTIME_DIR as string, { recursive: true });
  await writeFile(
    join(m.AMA_RUNTIME_DIR as string, "quota.json"),
    JSON.stringify({
      quota: { fetchedAt: 1, accounts: [], pools: [], history: [] },
      error: null,
    }),
  );
}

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
 * A routine that runs on the fake harness, with a trigger script that prints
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
    join(folder, "trigger"),
    `#!/bin/sh\necho '{"id":"e1","title":"a thing"}'\n`,
  );
  await chmod(join(folder, "trigger"), 0o755);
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

  // The run learns a rule, changes a script, and ends with its verdict,
  // from a shell whose login profile names another session, as agent-1's.
  await ok([
    "agent",
    "prompt",
    "filer-r1",
    `run echo learned >> memory.md\nrun echo 'exit 1' >> trigger\nrun AMA_SESSION=agent-1 ${process.execPath} ${MAIN} routine done done filed the thing`,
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
  expect(await Bun.file(join(repo, "filer", "trigger")).text()).not.toContain(
    "exit 1",
  );
  const log = await ok(["routine", "log", "filer"]);
  expect(log).toContain("run 1 done: filed the thing");
  expect(log).toContain("undid run 1's change of trigger");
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
  // The tick sees the question, and the run keeps when it asked.
  await ok(["routine", "tick"]);
  const asked = await run(name);
  expect(asked.verdict).toBe("needs-you");
  expect(asked.askedAt).toBeNumber();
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
  expect(allowed.holds).toStartWith("It holds from");
  const head = await git(repo, ["show", `HEAD:${name}/ROUTINE.md`], env);
  expect(head).toContain(`run:\n    - "git log *"  # allowed ${day}\n`);
  expect(head).not.toContain("A run's note.");
  // The repo's index holds the commit, and the run's note waits unstaged.
  expect(await git(repo, ["diff", "--cached", "--name-only"], env)).toBe("");
  expect(await Bun.file(file).text()).toContain("A run's note.");
  expect(await Bun.file(file).text()).toContain('- "git log *"');
  expect((await idle(id)).requests).toEqual([]);
  // The run ends before a tick saw the answer: that tick still sums how
  // long the run waited for it.
  await ok([
    "agent",
    "prompt",
    id,
    `run ${process.execPath} ${MAIN} routine done done allowed`,
  ]);
  await idle(id);
  await ok(["routine", "tick"]);
  const answered = await run(name);
  expect(answered.verdict).toBe("done");
  expect(answered.askedAt).toBeUndefined();
  expect(answered.waited).toBeGreaterThan(0);
  // The wait keeps its span, for the timeline.
  expect(answered.waits).toEqual([
    [asked.askedAt as number, answered.endedAt as number],
  ]);
  expect(await ok(["routine", "log", name])).toContain(
    "you changed ROUTINE.md in",
  );
  expect(await ok(["routine", "may", name])).toBe(
    `git log *  (allowed ${day})\n`,
  );
  // The dashboard sends the rule on stdin, as "-".
  expect(
    (await ama(["routine", "disallow", name, "-"], {}, "git log *\n")).code,
  ).toBe(0);
  expect(JSON.parse(await ok(["routine", "may", name, "--json"]))).toEqual({
    routine: name,
    may: [],
  });
  // Without a question, Robert names the routine and the rule.
  expect(await ok(["routine", "may", name, "date"])).toContain(
    `${name}: allowed "date" in `,
  );
  expect(await ok(["routine", "may", name])).toBe(`date  (allowed ${day})\n`);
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

test("trial switches, read marks the log book, and show prints the memory and the script changes", async () => {
  await routine("pages");
  await ok(["routine", "trial", "pages", "off"]);
  expect((await record("pages")).trial).toBeNull();
  await ok(["routine", "trial", "pages", "on"]);
  expect((await record("pages")).trial).not.toBeNull();
  await ok(["routine", "read", "pages", "--until", "2000000000000"]);
  expect((await record("pages")).readUntil).toBe(2_000_000_000_000);
  const view = JSON.parse(await ok(["routine", "show", "pages"]));
  expect(view.memory).toBe("");
  expect(view.changes).toEqual([]);
  // Robert's own entries, among those that the turn-on writes too.
  const yours = view.log.filter((e: { kind: string }) => e.kind === "you");
  expect(yours.map((e: { action: string }) => e.action)).toEqual([
    "on",
    "trial-off",
    "trial-on",
  ]);
});

test("a soft routine past its runs of the day starts its run, and tells once", async () => {
  await routine("soft");
  await ok(["routine", "limits", "soft", "soft"]);
  expect((await ok(["routine", "list"])).split("\n")).toContainEqual(
    expect.stringMatching(/^soft +on +trial {2}soft {2}/),
  );
  const before = await record("soft");
  await writeFile(
    join(state("soft"), "routine.json"),
    JSON.stringify({ ...before, use: { ...before.use, runs: 6 } }),
  );
  await ok(["routine", "tick"]);
  const after = await record("soft");
  expect(after.openRun).toBe(1);
  expect(after.limit).toBeNull();
  // The run's start counted a 7th run, which the next tick names.
  await ok(["routine", "tick"]);
  expect((await record("soft")).over).toEqual([
    expect.objectContaining({ text: "7 of 5 runs today" }),
  ]);
  await ok(["routine", "tick"]);
  const log = await ok(["routine", "log", "soft"]);
  expect(log.match(/told Robert \(over\)/g)).toHaveLength(1);
  expect(log).toContain(
    "soft passed a limit: 6 of 5 runs today. Its limits are soft, so its runs go on.",
  );
}, 60_000);

/** The prompts that the fake agent got, from its runner's log. */
const prompts = async (id: string) =>
  Bun.file(join(agentDir(paths, id), "runner.log"))
    .text()
    .catch(() => "");

/** Ends the run with its verdict, and ticks until ama closed and committed it. */
async function finish(name: string, n: number, script: string) {
  const id = `${name}-r${n}`;
  await ok([
    "agent",
    "prompt",
    id,
    `${script}\nrun ${AMA} routine done done ${name} did it`,
  ]);
  await idle(id);
  await ok(["routine", "tick"]);
  for (let i = 0; i < 50 && !(await agent(id)).closed; i++)
    await Bun.sleep(100);
  await ok(["routine", "tick"]);
  expect((await record(name)).openRun).toBeNull();
}
const AMA = `${process.execPath} ${MAIN}`;

test("a new routine's keeper, its commit, a correction to each target, and an undo", async () => {
  const name = "fixer";
  const made = JSON.parse(
    await ok([
      "routine",
      "create",
      name,
      "--no-sandbox",
      "--task",
      "Fix the thing when it breaks.",
      "--profile",
      "routine-fake",
      "--workspace",
      "Haus & Garten: 2",
      "--format",
      "json",
    ]),
  );
  expect(made).toEqual({
    name,
    folder: join(repo, name),
    sandbox: false,
    keeper: "fixer-keeper",
  });
  // The other routines of this check are outside the sandbox too.
  expect(await git(repo, ["show", "HEAD~1:SANDBOX.yaml"], env)).toEndWith(
    "\nfixer:\n  sandbox: off\n",
  );
  const keeper = await idle("fixer-keeper");
  expect(keeper).toMatchObject({ cwd: join(repo, name), turns: 1 });
  expect(await prompts("fixer-keeper")).toContain("ama skill keeper");
  // Robert's task for the routine comes with the first prompt.
  expect(await prompts("fixer-keeper")).toContain(
    "Fix the thing when it breaks.",
  );
  // The folder that the keeper starts in names the workspace (D79).
  expect(await git(repo, ["show", "HEAD:fixer/ROUTINE.md"], env)).toContain(
    '\nworkspace: "Haus & Garten: 2"\n---\n',
  );

  // The keeper writes the routine and commits it, which the log book shows
  // as its own; the routine then turns on with its keeper.
  const folder = join(repo, name);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\nrun:\n  profile: routine-fake\n  max-minutes: 10\nbudget:\n  runs-per-day: 5\n  dollars-per-week: 1\n  dollars-per-run: 0.5\n---\nFix the thing.\n",
  );
  await writeFile(
    join(folder, "trigger"),
    `#!/bin/sh\necho '{"id":"e1","title":"a thing"}'\n`,
  );
  await chmod(join(folder, "trigger"), 0o755);
  await ok([
    "agent",
    "prompt",
    "fixer-keeper",
    `run ${AMA} routine commit ${name} -m first`,
  ]);
  await idle("fixer-keeper");
  expect(await ok(["routine", "log", name])).toContain(
    "keeper changed ROUTINE.md, trigger",
  );
  await ok(["routine", "resume", name]);
  expect((await record(name)).keeper).toBe("fixer-keeper");

  // No run starts while the folder has changes that are not committed,
  // such as the keeper's half-done work. Robert hears of it once per wait,
  // also when more events come.
  await writeFile(join(folder, "draft.md"), "half done\n");
  await ok(["routine", "tick"]);
  expect(
    (await ama(["routine", "event", name], {}, '{"id":"e2","title":"Two"}\n'))
      .code,
  ).toBe(0);
  await ok(["routine", "tick"]);
  expect((await record(name)).openRun).toBeNull();
  expect((await record(name)).waiting.map((e) => e.id)).toEqual(["e1", "e2"]);
  expect(
    (await ok(["routine", "log", name])).split(
      "(fixer/draft.md): no run starts until they are committed",
    ).length,
  ).toBe(2);
  // "Talk to it" without a line only resumes the closed keeper.
  await ok(["agent", "close", "fixer-keeper"]);
  await ok(["routine", "keeper", name]);
  const resumed = await idle("fixer-keeper");
  expect(resumed).toMatchObject({ closed: null, turns: 2 });

  // An open keeper whose work is committed holds nothing.
  await rm(join(folder, "draft.md"));
  await ok(["routine", "tick"]);
  await idle("fixer-r1");
  await finish(name, 1, "");
  await ok(["agent", "close", "fixer-keeper"]);

  // To the run: it opens again, and what it changes is "Learned".
  await ok(["routine", "correct", name, "1", "the", "thing", "was", "fine"]);
  expect((await record(name)).openRun).toBe(1);
  await idle("fixer-r1");
  expect(await prompts("fixer-r1")).toContain(
    'Robert corrects this run: "the thing was fine"',
  );
  await finish(name, 1, "run echo 'things are fine' >> memory.md");
  const learned = (await ok(["routine", "log", name]))
    .split("\n")
    .find((l) => l.includes("correction changed memory.md"));
  expect(learned).toContain("the thing was fine");
  const commit = /in ([0-9a-f]+)/.exec(learned ?? "")?.[1] ?? "";

  // The undo takes that commit back in the routine's folder.
  const undone = JSON.parse(
    await ok(["routine", "undo", name, commit, "--format", "json"]),
  );
  expect(undone).toMatchObject({ name, undone: commit, files: ["memory.md"] });
  expect(await Bun.file(join(folder, "memory.md")).text()).toBe("");

  // To the keeper and to a new agent: the summary with the run's link.
  // The dashboard sends the line on stdin, as "-".
  const toKeeper = await ama(
    ["routine", "correct", name, "1", "--to", "keeper", "-"],
    {},
    "wrong again\n",
  );
  expect(toKeeper.code).toBe(0);
  await idle("fixer-keeper");
  expect(await prompts("fixer-keeper")).toContain("[run 1](ama:fixer-r1)");
  expect(await prompts("fixer-keeper")).toContain("wrong again");
  const fresh = JSON.parse(
    await ok([
      "routine",
      "correct",
      name,
      "1",
      "--to",
      "new",
      "--profile",
      "routine-fake",
      "--format",
      "json",
      "still",
      "wrong",
    ]),
  );
  expect(fresh).toMatchObject({ name, run: 1, to: "new" });
  await idle(fresh.agent);
  expect(await prompts(fresh.agent)).toContain('"still wrong"');
  expect(await ok(["routine", "log", name])).toContain(
    `Corrected run 1 through ${fresh.agent}: still wrong`,
  );
}, 180_000);

test("a routine from a schedule and a task runs without a keeper, and gets one later", async () => {
  const name = "brief";
  expect(
    await ok([
      "routine",
      "create",
      name,
      "--every",
      "1d",
      "--task",
      "Sum up the news.",
      "--no-sandbox",
      "--profile",
      "routine-fake",
    ]),
  ).toContain("without a keeper. Turned brief on, on trial.");
  expect((await record(name)).keeper).toBeNull();
  // Its first due time wakes a run, with the schedule as the event.
  await ok(["routine", "tick"]);
  expect((await record(name)).openRun).toBe(1);
  expect((await run(name)).events.map((e) => e.id)).toEqual([
    expect.stringMatching(/^schedule-/),
  ]);
  await idle(`${name}-r1`);
  await finish(name, 1, "");
  expect(await ok(["routine", "log", name])).toContain(
    "run 1 done: brief did it",
  );

  // "Talk to it" starts the keeper that it never had, who learns that the
  // routine runs already, and the routine names it from then on.
  await ok(["routine", "keeper", name, "--profile", "routine-fake"]);
  await idle("brief-keeper");
  expect(await prompts("brief-keeper")).toContain("If it runs already");
  expect((await record(name)).keeper).toBe("brief-keeper");
  await ok(["agent", "close", "brief-keeper"]);

  // The dashboard sends the flags' values on stdin: a cron line and a
  // deadline are no words for a machine's shell. A deadline alone is a
  // reminder, a once routine whose first check is its deadline.
  const by = `${new Date().getFullYear() + 1}-12-12 18:00`;
  const made = await ama(
    ["routine", "create", "dentist", "--stdin"],
    {},
    JSON.stringify({
      task: "Remind me of the dentist.",
      by,
      "no-trial": true,
      workspace: "health",
    }),
  );
  expect(made).toMatchObject({ code: 0, stderr: "" });
  const dentist = await Bun.file(join(repo, "dentist", "ROUTINE.md")).text();
  expect(dentist).toContain(`once: true\nby: "${by}"\n`);
  expect(dentist).toContain("\nworkspace: health\n---\n");
  expect(await record("dentist")).toMatchObject({ trial: null, keeper: null });
  const refused = await ama(
    ["routine", "create", "bad", "--stdin"],
    {},
    JSON.stringify({ task: "x", every: "1d", session: "other" }),
  );
  expect(refused.code).toBe(2);
  expect(refused.stderr).toContain("no flag's value: session");
}, 120_000);

test("create with --trigger and a schedule leaves the routine off for its keeper, and --add-trigger turns the trigger off while the keeper builds it (D83)", async () => {
  // The schedule says how often the trigger that the keeper builds looks.
  const made = await ama(
    ["routine", "create", "rain", "--stdin"],
    {},
    JSON.stringify({
      task: "Tell me to take an umbrella.",
      trigger: "Rain in the forecast of the next hours.",
      every: "2h",
      profile: "routine-fake",
      "no-sandbox": true,
    }),
  );
  expect(made).toMatchObject({ code: 0, stderr: "" });
  expect(await Bun.file(join(repo, "rain", "ROUTINE.md")).text()).toContain(
    "\nevery: 2h\n",
  );
  expect(await readRoutineRecord(state("rain"))).toBeNull();
  await idle("rain-keeper");
  const first = await prompts("rain-keeper");
  expect(first).toContain("Tell me to take an umbrella.");
  expect(first).toContain("Rain in the forecast of the next hours.");
  expect(first).toContain("as how often the trigger looks:");
  expect(first).toContain("fake: every: 2h\n");
  await ok(["agent", "close", "rain-keeper"]);
  // The keeper proposes the limits.
  const limits = await ama([
    "routine",
    "create",
    "hail",
    "--task",
    "x",
    "--trigger",
    "y",
    "--every",
    "1h",
    "--runs-per-day",
    "3",
  ]);
  expect(limits.code).toBe(2);
  expect(limits.stderr).toContain(
    "--runs-per-day is for a routine that ama makes without a keeper: with --trigger, the keeper proposes it",
  );

  // A routine that runs on its schedule gets a trigger: it rests until
  // Robert's word, and the keeper learns the order of the switch.
  await ok([
    "routine",
    "create",
    "news",
    "--every",
    "1d",
    "--task",
    "Sum up the news.",
    "--no-sandbox",
    "--profile",
    "routine-fake",
  ]);
  const added = await ama(
    ["routine", "keeper", "news", "--add-trigger", "--profile", "routine-fake"],
    {},
    "A new story on the front page.\n",
  );
  expect(added).toMatchObject({ code: 0, stderr: "" });
  expect((await record("news")).triggerOff).not.toBeNull();
  await idle("news-keeper");
  const asked = await prompts("news-keeper");
  expect(asked).toContain("A new story on the front page.");
  expect(asked).toContain("ama routine trigger news on");
  await ok(["agent", "close", "news-keeper"]);
  const empty = await ama(["routine", "keeper", "news", "--add-trigger"]);
  expect(empty.code).toBe(2);
  expect(empty.stderr).toContain(
    "--add-trigger reads what the trigger should watch from stdin, and takes no LINE",
  );
  await writeFile(join(repo, "news", "trigger"), "#!/bin/sh\n");
  await chmod(join(repo, "news", "trigger"), 0o755);
  await ok(["routine", "commit", "news", "-m", "a trigger"]);
  const again = await ama(
    ["routine", "keeper", "news", "--add-trigger"],
    {},
    "More.\n",
  );
  expect(again.code).toBe(1);
  expect(again.stderr).toContain(
    "news has a trigger: talk to its keeper to change it, or remove it first with ama routine trigger news remove",
  );
  // Later ticks of this file start no run of them.
  await ok(["routine", "remove", "news"]);
  await ok(["routine", "remove", "rain"]);
}, 120_000);

test("a rename stops the listener's unit of the old name, the next tick starts the new one's, and a removal stops it", async () => {
  const folder = await createRoutine(repo, "pings", env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nrun:\n  profile: routine-fake\n  max-minutes: 10\nbudget:\n  runs-per-day: 5\n  dollars-per-week: 1\n  dollars-per-run: 0.5\n---\nAnswer the ping.\n",
  );
  await writeFile(join(folder, "listen"), "#!/bin/sh\nexec sleep 600\n");
  await chmod(join(folder, "listen"), 0o755);
  await ok(["routine", "resume", "pings"]);
  await appendFile(join(repo, "SANDBOX.yaml"), "pings:\n  sandbox: off\n");
  await ok(["routine", "commit", "pings", "--sandbox"]);
  const runs = (name: string) => serviceRuns(listenerName(session, name), env);
  try {
    await ok(["routine", "tick"]);
    expect(await runs("pings")).toBe(true);
    expect(await ok(["routine", "rename", "pings", "pongs"])).toContain(
      "pongs: renamed from pings",
    );
    expect(await runs("pings")).toBe(false);
    expect(await runs("pongs")).toBe(false);
    await ok(["routine", "tick"]);
    expect(await runs("pongs")).toBe(true);
    expect((await record("pongs")).formerNames?.map((f) => f.name)).toEqual([
      "pings",
    ]);
    // A removal stops it too, and the next tick starts none.
    await ok(["routine", "remove", "pongs"]);
    expect(await runs("pongs")).toBe(false);
    await ok(["routine", "tick"]);
    expect(await runs("pongs")).toBe(false);
  } finally {
    // The units of this test, by their exact names, also when a removal
    // took the record's folder that stopListener looks at.
    await stopListener(session, "pings", state("pings"), env);
    await stopListener(session, "pongs", state("pongs"), env);
    if (!LAUNCHD)
      await Bun.$`systemctl --user stop ${listenerName(session, "pings")} ${listenerName(session, "pongs")}`
        .quiet()
        .nothrow();
  }
}, 60_000);

/**
 * The dashboard's move (moveRoutine) between this check's machines, which
 * runs `ama routine` in each machine's session as the machine client runs
 * it, with its exit code in a failure.
 */
const machines: Record<string, Record<string, string>> = {
  one: {},
  two,
  three,
};
const target = (label: string): Target => ({ id: label, label, ssh: null });
async function machineRun(t: Target, args: string[], stdin = "") {
  const r = await ama(["routine", ...args], machines[t.label], stdin);
  if (r.code !== 0) throw new CommandFailed(r.stderr.trim(), r.stdout, r.code);
  return r.stdout;
}
const move = (name: string, to: string) =>
  moveRoutine(machineRun, target("one"), name, target(to));
/** Makes the routine's next check due, in the record folder `dir`. */
async function due(dir: string): Promise<void> {
  const r = (await readRoutineRecord(dir)) as RoutineRecord;
  await writeFile(
    join(dir, "routine.json"),
    JSON.stringify({ ...r, nextCheck: Date.now() - 1000 }),
  );
}

test("a move to a machine that refuses keeps the routine, and a move cut after each step finishes, with each event once", async () => {
  const name = "mover";
  const events = join(root, "mover-events");
  const event = (id: string) =>
    appendFile(events, `${JSON.stringify({ id, title: `thing ${id}` })}\n`);
  await event("e1");
  const folder = await createRoutine(repo, name, env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\nrun:\n  profile: routine-fake\n  max-minutes: 10\nbudget:\n  runs-per-day: 5\n  dollars-per-week: 1\n  dollars-per-run: 0.5\n---\nFile the thing.\n",
  );
  await writeFile(join(folder, "trigger"), `#!/bin/sh\ncat ${events}\n`);
  await chmod(join(folder, "trigger"), 0o755);
  await ok(["routine", "resume", name]);
  await appendFile(join(repo, "SANDBOX.yaml"), `${name}:\n  sandbox: off\n`);
  await ok(["routine", "commit", name, "--sandbox"]);
  await ok(["routine", "tick"]);
  await finish(name, 1, "");

  // "three" has no bot: it refuses before it writes, and the routine runs here again.
  const refused = await move(name, "three").catch((err) => String(err));
  expect(refused).toContain(`three refused ${name}, which stays on one`);
  expect(refused).toContain("no way to send a message");
  expect(await readMove(state(name))).toBeNull();
  expect(
    await Bun.file(join(three.AMA_ROUTINES_DIR as string, name)).exists(),
  ).toBe(false);
  await event("e2");
  await due(state(name));
  await ok(["routine", "tick"]);
  expect((await run(name, 2)).events.map((e) => e.id)).toEqual(["e2"]);
  await finish(name, 2, "");

  // Cut after move-out: the routine is held, and no check runs. An event
  // that comes meanwhile waits for the target.
  const bundle = await ok(["routine", "move-out", name, "--to", "two"]);
  await event("e3");
  await due(state(name));
  await ok(["routine", "tick"]);
  expect((await record(name)).openRun).toBeNull();
  expect((await ama(["routine", "pause", name])).stderr).toContain(
    "is held, moving to two",
  );
  // Cut after move-in: the source still holds it under its mark, and the
  // dashboard's move again finishes it.
  const taken = await ama(
    ["routine", "move-in", name, "--from", "one"],
    two,
    bundle,
  );
  expect(taken.code).toBe(0);
  await move(name, "two");

  // The target runs the routine on the event that came while it moved,
  // and on none that the source saw.
  const stateTwo = routineStateDir(two.AMA_SESSION as string, name, {
    ...env,
    ...two,
  });
  await due(stateTwo);
  await ok(["routine", "tick"], two);
  const there = await ama(["routine", "list", "--json"], two);
  expect(there.stdout).toContain(`"name":"${name}"`);
  const moved = (await readRoutineRecord(stateTwo)) as RoutineRecord;
  expect(moved.openRun).toBe(3);
  expect(runMachine(moved, 2)).toBe("one");
  expect(
    ((await readRun(stateTwo, 3)) as RoutineRun).events.map((e) => e.id),
  ).toEqual(["e3"]);

  // The source let go: no folder, the record aside names the target, and
  // its tick runs nothing.
  expect(await Bun.file(join(repo, name, "ROUTINE.md")).exists()).toBe(false);
  const removed = await ok(["routine", "list", "--json", "--removed"]);
  expect(removed).toContain(`"to":"two"`);
  await ok(["routine", "tick"]);
  expect(await Bun.file(join(state(name), "routine.json")).exists()).toBe(
    false,
  );
}, 120_000);

test("silent lets an open run finish and restarts listen with AMA_ROUTINE_SILENT=1; pause stops both immediately", async () => {
  const name = "quietable";
  const marker = join(root, "quietable-listen-env");
  const folder = await createRoutine(repo, name, env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\nrun:\n  profile: routine-fake\n  max-minutes: 10\nbudget:\n  runs-per-day: 5\n  dollars-per-week: 1\n  dollars-per-run: 0.5\n---\nHandle it.\n",
  );
  await writeFile(
    join(folder, "listen"),
    `#!/bin/sh\necho "SILENT=\${AMA_ROUTINE_SILENT:-0}" >> ${JSON.stringify(marker)}\nexec sleep 600\n`,
  );
  await chmod(join(folder, "listen"), 0o755);
  await ok(["routine", "resume", name]);
  await appendFile(join(repo, "SANDBOX.yaml"), `${name}:\n  sandbox: off\n`);
  await ok(["routine", "commit", name, "--sandbox"]);
  const runs = () => serviceRuns(listenerName(session, name), env);
  const wait = async (check: () => Promise<boolean>, label: string) => {
    const end = Date.now() + 15_000;
    while (Date.now() < end) {
      if (await check()) return;
      await Bun.sleep(100);
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  try {
    await ok(["routine", "tick"]);
    expect(await runs()).toBe(true);
    await wait(
      async () =>
        (
          await Bun.file(marker)
            .text()
            .catch(() => "")
        ).includes("SILENT=0"),
      "listener records active env",
    );

    // Start run 1, then silence: run 1 stays open and finishes, while listener restarts with AMA_ROUTINE_SILENT=1.
    await ok(["routine", "run", name]);
    await idle(`${name}-r1`);
    const silentOut = await ok(["routine", "silent", name]);
    expect(silentOut).toContain("run 1 is still running and will finish");
    expect((await record(name)).openRun).toBe(1);
    await ok(["routine", "tick"]);
    expect(await runs()).toBe(true);
    await wait(
      async () =>
        (
          await Bun.file(marker)
            .text()
            .catch(() => "")
        ).includes("SILENT=1"),
      "listener restarts with AMA_ROUTINE_SILENT=1",
    );
    await finish(name, 1, "");
    expect((await record(name)).openRun).toBeNull();

    // Resume, start run 2, then pause: run 2 and the listener both stop immediately.
    await ok(["routine", "resume", name]);
    await ok(["routine", "run", name]);
    await idle(`${name}-r2`);
    const pauseOut = await ok(["routine", "pause", name]);
    expect(pauseOut).toContain("stopped run 2");
    expect(await runs()).toBe(false);
    await wait(
      async () =>
        Boolean(JSON.parse(await ok(["agent", "get", `${name}-r2`])).closed),
      "run 2 agent closes immediately on pause",
    );
    expect((await run(name, 2)).verdict).toBe("failed");
    // Next tick finishes closing openRun and leaves the listener stopped.
    await ok(["routine", "tick"]);
    expect((await record(name)).openRun).toBeNull();
    expect(await runs()).toBe(false);
  } finally {
    await stopListener(session, name, state(name), env);
    if (!LAUNCHD)
      await Bun.$`systemctl --user stop ${listenerName(session, name)}`
        .quiet()
        .nothrow();
  }
}, 90_000);
