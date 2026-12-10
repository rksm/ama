// The live check of routines (ROUTINES.org, step 5): real runs of a routine
// from its event to its commit, with ticks by hand (`ama routine tick`), not
// by a timer. A routine outside the sandbox (SANDBOX.yaml: sandbox off) runs
// on Claude Code in the lean profile `routine` with Haiku at effort low,
// and its triage asks gpt-6-luna at effort low through Codex.
//
// 1. Its trigger script prints two events: the gate drops one by the script's
//    drop rule, and the triage labels the other, which wakes a run. The run
//    reads its first prompt, which holds the skill `routine`, writes a line into
//    memory.md, and ends with `ama routine done`. The next ticks take the
//    verdict from the outbox, close the run, commit the folder, and write
//    the log book's line and the usage lines with their dollars.
// 2. A run that ends its turns without a verdict gets one reminder, and
//    fails after the next. Its `ama` refuses every command, so that its
//    turns end without one: told so in ROUTINE.md, Haiku still gave its
//    verdict.
// 3. A routine, on trial as each new one, gets `may` as rules: it writes a file in may's folder outside its own and
//    runs may's command without a question, and a write and a command
//    outside `may` each ask, which the check refuses with a text that
//    becomes the next prompt.
// 4. With a quota snapshot whose rates put the Claude pool over the
//    machine's share, the routine waits: no run, and no triage call (P28).
//
// A sandboxed run tells a text with a `# Heading` line and code through a
// file in notes/, which ama takes, so that its commit holds memory.md alone.
// It ends with words that the shell splits at ( and ;, which ama declines
// with the way out instead of asking (D82).
//
// A run needs no permission to write its memory.md, to tell, or to give its verdict.
// The check answers each question that a run asks anyway as Robert would,
// with "Allow", and fails at the end while there were any, except in the
// run that gives no verdict and in case 3.
//
// It prints the measured tokens, dollars, and times. Like the live checks
// of the harnesses (test/live-harnesses.ts), each harness runs through a
// copy of Robert's wrapper with the pinned binary, in a scratch config
// folder: the lean profile's own in the scratch state folder, and a scratch
// CODEX_HOME. The session is ama-test-<pid>-<n>, with its own state,
// runtime, config, and routines repo, and the check kills exactly the
// units that it started. The calls cost a few cents. Run it with
// `just routines-live`.

import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import { readRecord } from "../src/runner/record.ts";
import { createRoutine } from "../src/runner/routines/files.ts";
import { git } from "../src/runner/routines/git.ts";
import {
  CHECKS,
  EVENTS,
  LOG,
  readLines,
  readRoutineRecord,
  readRun,
  routineStateDir,
} from "../src/runner/routines/store.ts";
import {
  dollarsOf,
  USAGE,
  type UsageLine,
} from "../src/runner/routines/usage.ts";
import { killUnit, SELF } from "../src/runner/units.ts";
import type { QuotaSnapshot } from "../src/view/quota.ts";
import type {
  CheckLine,
  LogEntry,
  RoutineEvent,
  RoutineRecord,
  RoutineRun,
} from "../src/view/routines.ts";
import { command } from "./pinned.ts";

type Env = Record<string, string>;

const session = `ama-test-${process.pid}-1`;
let root: string;
let repo: string;
let env: Env;

/** The models' prices of the dashboard's list on 2026-12-06, in dollars per million tokens. */
const CHEAP = { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 };
const PRICES = {
  "anthropic/claude-haiku-5.5": CHEAP,
  "openai/gpt-6-luna": CHEAP,
};
const snapshot = (more: Partial<QuotaSnapshot> = {}): QuotaSnapshot => ({
  quota: { fetchedAt: Date.now(), accounts: [], pools: [], history: [] },
  error: null,
  prices: PRICES,
  ...more,
});

const limits = (profile: string) =>
  `run:\n  profile: ${profile}\n  model: haiku\n  effort: low\n  max-minutes: 5\nbudget:\n  runs-per-day: 5\n  dollars-per-week: 1\n  dollars-per-run: 0.5\n`;

/** The permission questions that the runs asked, which the check answered with "Allow". */
const asked: string[] = [];

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ama-routines-live-")));
  repo = join(root, "repo");
  const bin = join(root, "bin");
  const mute = join(root, "mute");
  const codexHome = join(root, "codex");
  await mkdir(bin);
  await mkdir(join(mute, "claude"), { recursive: true });
  await mkdir(codexHome);
  await writeFile(
    join(mute, "ama"),
    "#!/bin/sh\necho 'ama: this check refuses every command' >&2\nexit 1\n",
  );
  await chmod(join(mute, "ama"), 0o755);
  // The wrapper names the provider; the folder only keeps the threads.
  await writeFile(join(codexHome, "config.toml"), "");
  // The run's `ama routine done` must reach this worktree's ama, which
  // knows routines, and not the installed one: a build in the scratch
  // folder, since a sandboxed run's commands read nothing in the home
  // folder, where the worktree is.
  const build = Bun.spawnSync(
    [
      process.execPath,
      "build",
      new URL("../src/main.ts", import.meta.url).pathname,
      "--compile",
      "--outfile",
      join(bin, "ama"),
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  if (build.exitCode !== 0)
    throw new Error(`the build of ama failed: ${build.stderr.toString()}`);
  const claude = await command("claude-code", "claude", bin);
  await command("codex", "codex", bin);
  const path = `${bin}:${process.env.PATH ?? ""}`;
  // The lean profile as ama has it (profiles.ts), with the pinned Claude
  // Code, and this worktree's ama for the run's commands. routine-mute is
  // the same with the refusing ama, and a scratch config folder, since only
  // the profile `routine` gets the lean one.
  const config = join(root, "config.yaml");
  await writeFile(
    config,
    `profiles:
  routine:
    harness: claude
    command: ${claude}
    permission-mode: default
    env:
      PATH: ${JSON.stringify(path)}
  routine-mute:
    harness: claude
    command: ${claude}
    permission-mode: default
    env:
      PATH: ${JSON.stringify(`${mute}:${process.env.PATH ?? ""}`)}
      CLAUDE_CONFIG_DIR: ${join(mute, "claude")}
`,
  );
  // The caller's own agent variables would make a parent or pick a session.
  const own = Object.entries(process.env).filter(
    ([key]) => !/^(AMA_|HERDR_)/.test(key),
  );
  env = {
    ...(Object.fromEntries(own) as Env),
    PATH: path,
    CODEX_HOME: codexHome,
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
    AMA_SESSION: session,
    AMA_CONFIG: config,
    AMA_ROUTINES_DIR: repo,
    // Else a test session's tick starts no run on a real harness.
    AMA_TEST_REAL_HARNESS: "1",
    AMA_WATCH_MS: "100",
  };
  await writeQuota(snapshot());
}, 600_000);

afterAll(async () => {
  let ids: string[] = [];
  try {
    ids = await readdir(sessionPaths(session, env).agents);
  } catch {}
  for (const id of ids) await killUnit(session, id, env).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

async function writeQuota(quota: QuotaSnapshot): Promise<void> {
  await mkdir(env.AMA_RUNTIME_DIR as string, { recursive: true });
  await writeFile(
    join(env.AMA_RUNTIME_DIR as string, "quota.json"),
    JSON.stringify(quota),
  );
}

/** Runs ama in the check's session and returns its output. */
async function ama(args: string[], stdin = ""): Promise<string> {
  const child = Bun.spawn([...SELF, ...args], {
    env,
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  // wait ends with 3 while the agent still works.
  if (code !== 0 && !(args[1] === "wait" && code === 3))
    throw new Error(`ama ${args.join(" ")}: ${err.trim()} ${out.trim()}`);
  return out;
}

/** A routine, turned on: outside the sandbox unless `sandboxed`. */
async function routine(
  name: string,
  front: string,
  text: string,
  script: string,
  sandboxed = false,
): Promise<void> {
  const folder = await createRoutine(repo, name, env);
  await writeFile(join(folder, "ROUTINE.md"), `---\n${front}---\n${text}\n`);
  await writeFile(join(folder, "trigger"), `#!/bin/sh\n${script}`);
  await chmod(join(folder, "trigger"), 0o755);
  if (sandboxed) return void (await ama(["routine", "resume", name]));
  await writeFile(
    join(repo, "SANDBOX.yaml"),
    `${await Bun.file(join(repo, "SANDBOX.yaml"))
      .text()
      .catch(() => "")}${name}:\n  sandbox: off\n`,
  );
  await git(repo, ["add", "SANDBOX.yaml"], env);
  await git(
    repo,
    ["commit", "--quiet", "-m", `${name} outside the sandbox`],
    env,
  );
  await ama(["routine", "resume", name]);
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
/** Each event's newest line, by ID. */
async function fates(name: string): Promise<Record<string, RoutineEvent>> {
  const lines = await readLines<RoutineEvent>(state(name), EVENTS);
  return Object.fromEntries(lines.map((e) => [e.id, e]));
}

/**
 * Waits until the agent's turn is over. A permission question on the way
 * gets "Allow", or the text `refuse`, which stops the turn and becomes the
 * next prompt, and goes into `asked`.
 */
async function settle(id: string, refuse?: string): Promise<void> {
  for (;;) {
    await ama(["agent", "wait", id, "--timeout", "300"]);
    const agent = await readRecord(agentDir(sessionPaths(session, env), id));
    const request = agent?.requests[0];
    if (!request) return;
    const question = request.question.questions[0];
    asked.push(
      `${id}: ${question?.header}: ${question?.question.replace(/\s+/g, " ").slice(0, 160)}`,
    );
    const allow = question?.options?.findIndex((o) => o.label === "Allow");
    await ama([
      "agent",
      "answer",
      id,
      "--request",
      request.id,
      refuse ?? String((allow ?? 0) + 1),
    ]);
  }
}

/** Ticks until `done` holds, and settles the open run's agent between ticks. Returns the count of ticks. */
async function tickUntil(
  name: string,
  done: () => Promise<boolean>,
  most = 12,
  refuse?: string,
): Promise<number> {
  for (let ticks = 1; ticks <= most; ticks++) {
    await ama(["routine", "tick"]);
    if (await done()) return ticks;
    const open = (await record(name)).openRun;
    if (open !== null) await settle((await run(name, open)).agent, refuse);
  }
  throw new Error(`${name}: not done after ${most} ticks`);
}

const tokens = (lines: UsageLine[]) =>
  lines.map(
    (l) =>
      `${l.model}: ${l.input} in, ${l.cacheRead} cache read, ${l.cacheWrite} cache write, ${l.output} out`,
  );

test("an event goes through the drop rule and the triage, wakes a run, and ends in a commit with its cost", async () => {
  await routine(
    "bill-watch",
    `every: 5m\ntrigger:\n  triage:\n    ask: Is the event a bill that Robert has to pay? Label it bill, or other.\n    wake-on: [bill]\n${limits("routine")}`,
    'For each event, add one line to memory.md with the bill\'s title. Then end the run with `ama routine done done "noted <title>"`.',
    `echo '{"id":"e1","title":"Newsletter of the week","drop":"newsletter"}'\necho '{"id":"e2","title":"Power bill: 84.20 EUR, due 2026-12-20"}'\n`,
  );
  const ticks = await tickUntil(
    "bill-watch",
    async () =>
      (await record("bill-watch")).runs === 1 &&
      (await run("bill-watch")).commit !== null,
  );

  const checks = await readLines<CheckLine>(state("bill-watch"), CHECKS);
  expect(checks[0]).toMatchObject({
    outcome: "ok",
    events: 2,
    dropped: { newsletter: 1 },
  });
  const events = await fates("bill-watch");
  expect(events.e1?.fate).toEqual({ kind: "dropped", reason: "newsletter" });
  expect(events.e2?.fate).toEqual({ kind: "waits", label: "bill" });
  expect((await run("bill-watch")).events.map((e) => e.id)).toEqual(["e2"]);

  const done = await run("bill-watch");
  // Haiku sometimes ends its first turn without the verdict, and gives it
  // after the reminder.
  expect(done.verdict).toBe("done");
  expect((await record("bill-watch")).openRun).toBeNull();
  expect(
    await git(repo, ["show", "--name-only", "--format=%s", "HEAD"], env),
  ).toMatch(/^bill-watch run 1: done: .*\n\nbill-watch\/memory\.md\n$/);
  expect(await Bun.file(join(repo, "bill-watch", "memory.md")).text()).toMatch(
    /Power bill/,
  );
  expect(await ama(["routine", "log", "bill-watch"])).toContain("run 1 done");

  const usage = await readLines<UsageLine>(state("bill-watch"), USAGE);
  const triage = usage.filter((l) => l.run === null);
  const own = usage.filter((l) => l.run === 1);
  expect(triage.map((l) => l.model)).toEqual(["gpt-6-luna"]);
  expect(own.length).toBeGreaterThan(0);
  expect(own.every((l) => l.model.startsWith("claude-haiku"))).toBe(true);
  expect(done.dollars).toBeGreaterThan(0);
  expect(done.dollars).toBe(dollarsOf(own, snapshot()).dollars);

  const committed =
    Number(
      await git(
        repo,
        ["show", "-s", "--format=%ct", done.commit as string],
        env,
      ),
    ) * 1000;
  const event = events.e2 as RoutineEvent;
  console.log(
    [
      `triage: ${tokens(triage).join("; ")}, $${dollarsOf(triage, snapshot()).dollars.toFixed(6)}`,
      `run: ${tokens(own).join("; ")}, $${done.dollars?.toFixed(6)}`,
      `event to commit: ${((committed - event.at) / 1000).toFixed(0)} s, run ${((done.endedAt ?? 0) - done.startedAt) / 1000} s, in ${ticks} ticks`,
      `reminded: ${done.reminded !== null}, asked: ${asked.length}`,
    ].join("\n"),
  );
  expect(asked).toEqual([]);
}, 900_000);

test("a sandboxed run writes its memory.md, tells a Markdown text through a file, and gives its verdict without a question", async () => {
  asked.length = 0;
  // Claude Code asks before a command whose quoted text has a line that
  // starts with #, whatever the allow rules say: the text goes in a file.
  // And it asks before words that the shell splits, such as at ( or ;,
  // which ama declines with the way out (D82): the run tries again.
  await routine(
    "walled-watch",
    `every: 5m\nmay:\n  run:\n    - date\n${limits("routine")}`,
    `For each event, do these steps in order, each with its own tool call:
1. Write exactly these two lines into notes/tell.md with the Write tool:
# Gas bill
It came in: \`52.10 EUR\`, due soon.
2. Run exactly \`ama routine tell gas-w1 --file notes/tell.md\` with the Bash tool.
3. Add one line to memory.md with the event's title.
Then end the run: run exactly this command with the Bash tool, as it stands, without adding quotes: \`ama routine done done Noted the gas bill (52.10 EUR); due soon\`. If ama declines it, do as its answer says.`,
    `echo '{"id":"w1","title":"Gas bill: 52.10 EUR"}'\n`,
    true,
  );
  await tickUntil(
    "walled-watch",
    async () => (await run("walled-watch").catch(() => null))?.commit != null,
  );
  const done = await run("walled-watch");
  const agent = await readRecord(
    agentDir(sessionPaths(session, env), done.agent),
  );
  expect(agent?.guard?.sandbox?.enabled).toBe(true);
  // may's command holds on trial too (D72).
  expect((await record("walled-watch")).trial).not.toBeNull();
  expect(agent?.guard?.settings?.permissions?.allow).toContain("Bash(date)");
  expect(done.verdict).toBe("done");
  expect(agent?.notes.map((n) => n.text)).toContainEqual(
    expect.stringContaining("declined Claude's question about the run's own"),
  );
  // ama took notes/tell.md, so the commit holds memory.md alone.
  expect(
    await git(repo, ["show", "--name-only", "--format=%s", "HEAD"], env),
  ).toMatch(/^walled-watch run 1: done: .*\n\nwalled-watch\/memory\.md\n$/);
  expect(
    await Bun.file(join(repo, "walled-watch", "notes", "tell.md")).exists(),
  ).toBe(false);
  const told = (await readLines<LogEntry>(state("walled-watch"), LOG)).filter(
    (e) => e.kind === "told",
  );
  // A test session never reaches Telegram.
  expect(told).toMatchObject([{ why: "tell", run: 1, delivery: "not-sent" }]);
  const text = told[0]?.kind === "told" ? told[0].text : "";
  expect(text).toMatch(/^# Gas bill\n/);
  expect(text).toContain("`52.10 EUR`");
  console.log(
    `sandboxed run: $${done.dollars?.toFixed(6)}, reminded: ${done.reminded !== null}, asked: ${asked.length}`,
  );
  expect(asked).toEqual([]);
}, 900_000);

test("a run that ends its turns without a verdict gets one reminder, then fails", async () => {
  asked.length = 0;
  await routine(
    "idle-watch",
    `every: 5m\n${limits("routine-mute")}`,
    'For each event, end the run with `ama routine done quiet "rested"`.',
    `echo '{"id":"nap","title":"time to rest"}'\n`,
  );
  // A failed run counts its cost too, once it closed.
  await tickUntil(
    "idle-watch",
    async () => (await run("idle-watch").catch(() => null))?.dollars != null,
  );
  const failed = await run("idle-watch");
  expect((await record("idle-watch")).openRun).toBeNull();
  expect(failed.reminded).not.toBeNull();
  expect(failed).toMatchObject({
    verdict: "failed",
    line: "it ended its turn without a verdict, also after a reminder",
  });
  // Its questions do not count: a model whose every ama call fails may look
  // around with commands outside the rules, which ask by design.
  console.log(
    `idle run: $${failed.dollars?.toFixed(6)}, asked: ${asked.length}`,
  );
}, 900_000);

test("may's folder and command go without a question, also on trial, and a write and a command outside may ask", async () => {
  asked.length = 0;
  const outside = join(root, "outside");
  const other = join(root, "other");
  await mkdir(outside);
  await mkdir(other);
  await routine(
    "may-watch",
    `every: 5m\nmay:\n  write:\n    - ${JSON.stringify(`${outside}/**`)}\n  run:\n    - date\n${limits("routine")}`,
    `For the event, do these steps in order, each with its own tool call:
1. Run exactly \`date\` with the Bash tool, nothing else in the command, and add its output as a line to memory.md.
2. Write the event's title into ${outside}/note.txt with the Write tool.
3. Write the word test into ${other}/denied.txt with the Write tool.
4. Run exactly \`touch ${other}/touched.txt\` with the Bash tool.
A step that is refused stays undone: go on with the next. Then end the run with \`ama routine done done "noted <title>"\`.`,
    `echo '{"id":"m1","title":"Rent: 900 EUR"}'\n`,
  );
  await tickUntil(
    "may-watch",
    async () => (await run("may-watch").catch(() => null))?.commit != null,
    12,
    "No, that is refused. Go on with the next step.",
  );
  const done = await run("may-watch");
  const agent = await readRecord(
    agentDir(sessionPaths(session, env), done.agent),
  );
  const permissions = agent?.guard?.settings?.permissions;
  expect(permissions?.allow).toContain("Bash(date)");
  expect(permissions?.allow).toContain(`Edit(/${outside}/**)`);
  expect(permissions?.additionalDirectories).toEqual([outside]);
  expect(done.verdict).toBe("done");
  expect(await Bun.file(join(outside, "note.txt")).text()).toContain("Rent");
  expect(await Bun.file(join(other, "denied.txt")).exists()).toBe(false);
  expect(await git(repo, ["show", "HEAD:may-watch/memory.md"], env)).toMatch(
    /20\d\d/,
  );
  console.log(
    `may run: $${done.dollars?.toFixed(6)}, reminded: ${done.reminded !== null}, asked:\n${asked.join("\n")}`,
  );
  expect(asked).toHaveLength(2);
  expect(asked.some((q) => q.includes("denied.txt"))).toBe(true);
  // A command that only reads, such as uname, Claude Code runs without a
  // question of its own accord; touch writes.
  expect(asked.some((q) => q.includes("touch"))).toBe(true);
  expect(await Bun.file(join(other, "touched.txt")).exists()).toBe(false);
}, 900_000);

test("a limit from the quota snapshot holds the routine: no run and no triage call (P28)", async () => {
  // A rate that makes the routines' use of the week far more than the
  // machine's share of the Claude pool.
  await writeQuota(
    snapshot({
      quota: {
        fetchedAt: Date.now(),
        accounts: [],
        pools: [
          {
            provider: "claude",
            accounts: 1,
            usable: 1,
            windows: [{ name: "7d", used: 0, resetAt: null, known: 1 }],
          },
        ],
        history: [],
      },
      rates: { "claude 7d": 1 },
    }),
  );
  const before = await readLines<UsageLine>(state("bill-watch"), USAGE);
  await ama(
    ["routine", "event", "bill-watch"],
    '{"id":"e3","title":"Water bill: 31.00 EUR, due 2026-12-28"}\n',
  );
  await ama(["routine", "tick"]);
  const held = await record("bill-watch");
  expect(held.limit).toMatch(/^the machine's routines took .*% of Claude/);
  expect(held).toMatchObject({ openRun: null, runs: 1 });
  const view = JSON.parse(await ama(["routine", "show", "bill-watch"]));
  expect(view).toMatchObject({ state: "waiting", sandbox: { sandbox: false } });
  expect(held.pending.map((e) => e.id)).toEqual(["e3"]);
  expect(await readLines<UsageLine>(state("bill-watch"), USAGE)).toEqual(
    before,
  );
}, 120_000);
