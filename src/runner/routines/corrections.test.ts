// What create, undo, and correct refuse, the undo of a commit with
// SANDBOX.yaml, and the diff of a commit that the log book shows. No test here starts an agent: test/routines.ts starts the
// keeper and the corrections' agents on the fake harness.

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIFF_MOST, type LogEntry } from "../../view/routines.ts";
import { routineCommand, routineView } from "./commands.ts";
import { createRoutine, SANDBOX_FILE } from "./files.ts";
import { commitStaged, git } from "./git.ts";
import {
  LOG,
  readLines,
  readRoutineRecord,
  writeRoutineRecord,
  writeRun,
} from "./store.ts";
import { type Machine, routineContext } from "./tick.ts";

let dir = "";
let m: Machine;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-corrections-"));
  const env = {
    ...process.env,
    // Robert's own commands: an agent may not undo a sandbox change.
    AMA_AGENT: undefined,
    AMA_STATE_DIR: join(dir, "state"),
    // Without the file, the defaults hold, and never Robert's own config.
    AMA_CONFIG: join(dir, "config.yaml"),
    AMA_ROUTINES_DIR: join(dir, "repo"),
    AMA_SESSION: `ama-test-${process.pid}-1`,
  };
  m = { session: env.AMA_SESSION, repo: env.AMA_ROUTINES_DIR, env };
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const head = () => git(m.repo, ["rev-parse", "HEAD"], m.env);
const sandbox = () => Bun.file(join(m.repo, SANDBOX_FILE)).text();

/** A new routine whose ROUTINE.md names its limits, which a commit requires. */
async function limitedRoutine(name: string): Promise<string> {
  const folder = await createRoutine(m.repo, name, m.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 1h\nbudget:\n  runs-per-day: 1\n  dollars-per-week: 1\n  dollars-per-run: 1\nrun:\n  max-minutes: 5\n---\nGuard.\n",
  );
  expect(await routineCommand(["commit", name], m.env)).toBe(0);
  return folder;
}

test("create refuses an existing name, an old entry, and SANDBOX.yaml changes, before it writes", async () => {
  await createRoutine(m.repo, "guard", m.env);
  const before = await head();
  expect(await routineCommand(["create", "guard", "--no-sandbox"], m.env)).toBe(
    1,
  );
  expect(await head()).toBe(before);
  expect(await Bun.file(join(m.repo, SANDBOX_FILE)).exists()).toBe(false);

  // An entry that a removed routine of the same name left.
  await writeFile(join(m.repo, SANDBOX_FILE), "mail:\n  sandbox: off\n");
  expect(await routineCommand(["create", "mail"], m.env)).toBe(1);
  // Another routine's line that is not committed.
  await writeFile(join(m.repo, SANDBOX_FILE), "guard:\n  domains: [x.org]\n");
  expect(await routineCommand(["create", "new", "--no-sandbox"], m.env)).toBe(
    1,
  );
  expect(await head()).toBe(before);
  expect(await sandbox()).toBe("guard:\n  domains: [x.org]\n");

  // A link in SANDBOX.yaml's place, whose target the entry would change.
  const target = join(dir, "elsewhere.yaml");
  await writeFile(target, "");
  await rm(join(m.repo, SANDBOX_FILE));
  await symlink(target, join(m.repo, SANDBOX_FILE));
  expect(await routineCommand(["create", "new", "--no-sandbox"], m.env)).toBe(
    1,
  );
  expect(await Bun.file(target).text()).toBe("");
});

test("create with a schedule makes the routine from its task without a keeper, and turns it on", async () => {
  const create = (...args: string[]) =>
    routineCommand(["create", "brief", "--task", "Sum up HN.", ...args], m.env);
  // What it refuses, before it writes: no task, a host that is none, hosts
  // outside the sandbox, a schedule's flag without the schedule, and a
  // schedule that is due more often than routines.new's runs per day.
  expect(
    await routineCommand(["create", "brief", "--every", "1d"], m.env),
  ).toBe(2);
  expect(await create("--every", "1d", "--domains", "*.example.com")).toBe(2);
  expect(
    await create("--every", "1d", "--domains", "x.org", "--no-sandbox"),
  ).toBe(2);
  expect(await create("--no-trial")).toBe(2);
  expect(await create("--late", "2h")).toBe(2);
  expect(await create("--every", "30m")).toBe(1);
  expect(await create("--every", "1d", "--runs-per-day", "many")).toBe(2);
  expect(await create("--runs-per-day", "24")).toBe(2);
  // A profile that config.yaml lacks, and one of another harness than
  // Claude Code in the sandbox, which only --no-sandbox allows.
  expect(await create("--every", "1d", "--profile", "nope")).toBe(2);
  expect(await create("--every", "1d", "--profile", "codex")).toBe(2);
  expect(await create("--every", "1d", "--cron", "0 7 * * *")).toBe(1);
  expect(await create("--by", "2020-01-01 08:00")).toBe(1);
  expect(await Bun.file(join(m.repo, "brief", "ROUTINE.md")).exists()).toBe(
    false,
  );

  expect(
    await create(
      "--every",
      "1d",
      "--domains",
      "news.ycombinator.com,hn.algolia.com",
      "--model",
      "haiku",
      "--no-trial",
      "--dollars-per-week",
      "20",
    ),
  ).toBe(0);
  expect(await sandbox()).toBe(
    "brief:\n  domains: [news.ycombinator.com, hn.algolia.com]\n",
  );
  const file = await Bun.file(join(m.repo, "brief", "ROUTINE.md")).text();
  expect(file).toContain("every: 1d\nrun:\n  model: haiku\n  effort: low\n");
  // A limit's flag wins over routines.new, which has the others.
  expect(file).toContain(
    "budget:\n  runs-per-day: 12\n  dollars-per-week: 20\n  dollars-per-run: 0.25\n",
  );
  expect(file).toContain("\n---\n\nSum up HN.\n");
  expect(await git(m.repo, ["status", "--porcelain"], m.env)).toBe("");
  expect(await git(m.repo, ["log", "--format=%s", "-2"], m.env)).toBe(
    "New routine brief\nLet brief reach news.ycombinator.com, hn.algolia.com\n",
  );
  // It is on, off trial, without a keeper, and its first time is due.
  const record = await readRoutineRecord(routineContext(m, "brief").state);
  expect(record).toMatchObject({ trial: null, keeper: null, paused: null });
  expect(record?.nextCheck).toBeLessThanOrEqual(Date.now());

  // Cron lines, on trial by default, in the default sandbox, which needs
  // no entry: its first check is the next cron time.
  expect(
    await routineCommand(
      [
        "create",
        "plain",
        "--task",
        "Look.",
        "--cron",
        "0 7 * * 1-5",
        "--cron",
        "0 9 * * 0,6",
        "--late",
        "2h",
      ],
      m.env,
    ),
  ).toBe(0);
  const plain = await readRoutineRecord(routineContext(m, "plain").state);
  expect(plain?.trial).not.toBeNull();
  expect(plain?.nextCheck).toBeGreaterThan(Date.now());
  expect(await sandbox()).not.toContain("plain");
  expect(await Bun.file(join(m.repo, "plain", "ROUTINE.md")).text()).toContain(
    'cron:\n  - "0 7 * * 1-5"\n  - "0 9 * * 0,6"\nlate: 2h\n',
  );
});

test("set changes the settings' lines in one commit, and refuses what the routine could not run with", async () => {
  expect(
    await routineCommand(
      [
        "create",
        "brief",
        "--task",
        "Sum up HN.",
        "--every",
        "1d",
        "--domains",
        "x.org",
      ],
      m.env,
    ),
  ).toBe(0);
  const file = join(m.repo, "brief", "ROUTINE.md");
  const stdin = spyOn(Bun.stdin, "text");
  const set = (change: unknown) => {
    stdin.mockResolvedValueOnce(JSON.stringify(change));
    return routineCommand(["set", "brief"], m.env);
  };
  const subject = () => git(m.repo, ["log", "--format=%s", "-1"], m.env);
  try {
    // What it refuses, before it writes: a setting that is none, a
    // schedule above the runs a day, another harness in the sandbox, a
    // profile that config.yaml lacks, and a deadline that has passed.
    const before = await head();
    expect(await set({ color: "red" })).toBe(2);
    expect(await set({ every: "1h" })).toBe(2);
    expect(await set({ every: "1h", cron: [] })).toBe(1);
    expect(await set({ profile: "codex" })).toBe(1);
    expect(await set({ profile: "nope" })).toBe(1);
    expect(await set({ by: "2020-01-01 08:00" })).toBe(1);
    // Nothing that differs is no commit.
    expect(await set({ every: "1d", cron: [], sandbox: true })).toBe(0);
    expect(await head()).toBe(before);

    // A run's edit of its folder's file stays out of the commit, and in the file.
    await writeFile(file, `${await Bun.file(file).text()}\nA run's note.\n`);
    expect(
      await set({
        every: "1h",
        cron: [],
        model: "opus",
        limits: { "runs-per-day": 24 },
      }),
    ).toBe(0);
    expect(await subject()).toBe(
      "Change brief: schedule 1d → 1h, model sonnet → opus, runs-per-day 12 → 24\n",
    );
    const committed = await git(
      m.repo,
      ["show", "HEAD:brief/ROUTINE.md"],
      m.env,
    );
    expect(committed).toContain("every: 1h\nrun:\n  model: opus\n");
    expect(committed).toContain("  runs-per-day: 24\n");
    expect(committed).not.toContain("A run's note.");
    const working = await Bun.file(file).text();
    expect(working).toBe(`${committed}\nA run's note.\n`);
    expect(await git(m.repo, ["status", "--porcelain"], m.env)).toBe(
      " M brief/ROUTINE.md\n",
    );
    // The log book has the change, with its commit for the diff.
    const log = await readLines<LogEntry>(
      routineContext(m, "brief").state,
      LOG,
    );
    expect(log.at(-1)).toMatchObject({
      kind: "change",
      by: "you",
      files: ["ROUTINE.md"],
      text: "schedule 1d → 1h, model sonnet → opus, runs-per-day 12 → 24",
    });

    // Out of the sandbox, onto another harness: both files in one commit.
    expect(await set({ sandbox: false, profile: "codex", model: null })).toBe(
      0,
    );
    expect(await sandbox()).toBe(
      "brief:\n  domains: [x.org]\n  sandbox: off\n",
    );
    expect(
      await git(m.repo, ["show", "--format=%s", "--name-only", "HEAD"], m.env),
    ).toBe(
      "Change brief: profile routine → codex, model opus → none, sandbox on → off\n\nSANDBOX.yaml\nbrief/ROUTINE.md\n",
    );
    // Back in, it stays on codex, which the sandbox does not run.
    expect(await set({ sandbox: true })).toBe(1);
    expect(await set({ sandbox: true, profile: null, domains: [] })).toBe(0);
    expect(await sandbox()).toBe("");
  } finally {
    stdin.mockRestore();
  }
});

test("a routine's workspace: create writes its line, set adds, replaces, and takes it out, and the view names it also when the file is broken", async () => {
  const create = (name: string, ...args: string[]) =>
    routineCommand(
      ["create", name, "--task", "Sum up HN.", "--every", "1d", ...args],
      m.env,
    );
  expect(await create("brief", "--workspace", "No workspace")).toBe(2);
  expect(await create("brief", "--workspace", " ")).toBe(2);
  expect(await create("brief", "--workspace", " Haus & Garten: 2 ")).toBe(0);
  const file = join(m.repo, "brief", "ROUTINE.md");
  expect(await Bun.file(file).text()).toContain(
    '\nworkspace: "Haus & Garten: 2"\n---\n',
  );
  const view = () => routineView(m, "brief", Date.now());
  expect((await view()).workspace).toBe("Haus & Garten: 2");
  expect((await view()).form?.workspace).toBe("Haus & Garten: 2");

  const stdin = spyOn(Bun.stdin, "text");
  const set = (change: unknown) => {
    stdin.mockResolvedValueOnce(JSON.stringify(change));
    return routineCommand(["set", "brief"], m.env);
  };
  const subject = () => git(m.repo, ["log", "--format=%s", "-1"], m.env);
  try {
    expect(await set({ workspace: "No workspace" })).toBe(2);
    expect(await set({ workspace: "news" })).toBe(0);
    expect(await subject()).toBe(
      "Change brief: workspace Haus & Garten: 2 → news\n",
    );
    expect((await view()).workspace).toBe("news");
    const log = await readLines<LogEntry>(
      routineContext(m, "brief").state,
      LOG,
    );
    expect(log.at(-1)).toMatchObject({ kind: "change", by: "you" });
    expect(await set({ workspace: null })).toBe(0);
    expect(await subject()).toBe(
      "Change brief: workspace news → No workspace\n",
    );
    expect(await Bun.file(file).text()).not.toContain("workspace");
    expect((await view()).workspace).toBeNull();
    expect(await set({ workspace: "news" })).toBe(0);
  } finally {
    stdin.mockRestore();
  }

  // A routine whose other setting is wrong stays in its workspace.
  const text = await Bun.file(file).text();
  await writeFile(file, text.replace("every: 1d", "every: often"));
  await git(m.repo, ["commit", "-am", "Break brief"], m.env);
  const broken = await view();
  expect(broken.error).toContain("every must be a duration");
  expect(broken.settings).toBeNull();
  expect(broken.form).toBeNull();
  expect(broken.workspace).toBe("news");
});

test("undo takes a commit back in the routine's folder and in SANDBOX.yaml", async () => {
  const folder = await limitedRoutine("guard");
  const limits = (
    await git(m.repo, ["rev-parse", "--short", "HEAD"], m.env)
  ).trim();
  await writeFile(join(folder, "memory.md"), "a rule\n");
  await writeFile(join(m.repo, SANDBOX_FILE), "guard:\n  domains: [x.org]\n");
  expect(await routineCommand(["commit", "guard", "--sandbox"], m.env)).toBe(0);
  const commit = (
    await git(m.repo, ["rev-parse", "--short", "HEAD"], m.env)
  ).trim();

  // An agent, such as the keeper, may not take back a sandbox change.
  expect(
    await routineCommand(["undo", "guard", commit], {
      ...m.env,
      AMA_AGENT: "guard-keeper",
    }),
  ).toBe(1);
  expect(await routineCommand(["undo", "guard", commit], m.env)).toBe(0);
  expect(await Bun.file(join(folder, "memory.md")).text()).toBe("");
  expect(await Bun.file(join(m.repo, SANDBOX_FILE)).exists()).toBe(false);
  expect(await git(m.repo, ["status", "--porcelain"], m.env)).toBe("");
  // A second undo of the same commit finds its lines gone.
  expect(await routineCommand(["undo", "guard", commit], m.env)).toBe(1);
  // An undo that would leave a ROUTINE.md without limits, as commit refuses it.
  const before = await head();
  expect(await routineCommand(["undo", "guard", limits], m.env)).toBe(1);
  expect(await head()).toBe(before);
  expect(await git(m.repo, ["status", "--porcelain"], m.env)).toBe("");
});

test("a correction waits for the end of an open run, whatever its target", async () => {
  const folder = await createRoutine(m.repo, "guard", m.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 1h\nbudget:\n  runs-per-day: 1\n  dollars-per-week: 1\n  dollars-per-run: 1\nrun:\n  max-minutes: 5\n---\nGuard.\n",
  );
  expect(await routineCommand(["resume", "guard"], m.env)).toBe(0);
  const ctx = routineContext(m, "guard");
  const record = await readRoutineRecord(ctx.state);
  if (!record) throw new Error("no record");
  await writeRun(ctx.state, {
    n: 1,
    agent: "guard-r1",
    events: [],
    planned: 0,
    checked: 0,
    startedAt: 0,
    workSince: 0,
    endedAt: null,
    commitError: null,
    verdict: null,
    line: null,
    dollars: null,
    resumes: 0,
    reminded: null,
    askedSeq: null,
    commit: null,
    forgotten: null,
  });
  await writeRoutineRecord(ctx.state, { ...record, runs: 1, openRun: 1 });
  for (const to of ["run", "keeper", "new"])
    expect(
      await routineCommand(
        ["correct", "guard", "1", "--to", to, "wrong"],
        m.env,
      ),
    ).toBe(1);
});

test("create refuses a name whose old record ama keeps", async () => {
  const state = routineContext(m, "mail").state;
  await mkdir(state, { recursive: true });
  await writeFile(join(state, "log.jsonl"), "");
  expect(await routineCommand(["create", "mail"], m.env)).toBe(1);
  expect(await Bun.file(join(m.repo, "mail")).exists()).toBe(false);
});

test("undo refuses a commit that changed another routine's sandbox", async () => {
  await createRoutine(m.repo, "guard", m.env);
  await limitedRoutine("mail");
  await writeFile(
    join(m.repo, SANDBOX_FILE),
    "guard:\n  domains: [x.org]\nmail:\n  sandbox: off\n",
  );
  expect(await routineCommand(["commit", "mail", "--sandbox"], m.env)).toBe(0);
  const commit = (
    await git(m.repo, ["rev-parse", "--short", "HEAD"], m.env)
  ).trim();
  expect(await routineCommand(["undo", "mail", commit], m.env)).toBe(1);
  expect(await sandbox()).toBe(
    "guard:\n  domains: [x.org]\nmail:\n  sandbox: off\n",
  );
});

test("show --commit prints a commit's diff in the routine's folder only, with its paths, and cuts a long one", async () => {
  await createRoutine(m.repo, "guard", m.env);
  // A name that guard's is the start of, which a prefix would let through.
  await createRoutine(m.repo, "guard-b", m.env);
  const commitFile = async (path: string, text: string) => {
    await writeFile(join(m.repo, path), text);
    await git(m.repo, ["add", "--", path], m.env);
    return (await commitStaged(m.repo, [path], `Change ${path}`, m.env)).commit;
  };
  const show = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const log = spyOn(console, "log").mockImplementation((s) => out.push(s));
    const error = spyOn(console, "error").mockImplementation((s) =>
      err.push(s),
    );
    try {
      const code = await routineCommand(["show", ...args], m.env);
      return { code, out: out.join("\n"), err: err.join("\n") };
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  };

  const mine = await commitFile("guard/notes/recurring.md", "every Monday\n");
  const theirs = await commitFile("guard-b/memory.md", "a rule\n");
  const shown = await show(["guard", "--commit", mine ?? ""]);
  expect(shown.code).toBe(0);
  expect(shown.out).toContain("+++ b/notes/recurring.md\n");
  expect(shown.out).toContain("+every Monday");
  expect(shown.out).not.toContain("guard/");

  const other = await show(["guard", "--commit", theirs ?? ""]);
  expect(other.code).toBe(1);
  expect(other.err).toContain(`commit ${theirs} changes nothing in guard`);
  expect((await show(["guard", "--commit", "deadbeef1"])).err).toContain(
    "no commit deadbeef1",
  );
  // An ID that is no hex of 7 to 40, such as an option of git's, is refused before git.
  for (const bad of ["--all", "HEAD", "abc12", "DEADBEEF", "a".repeat(41)])
    expect((await show(["guard", "--commit", bad])).code).toBe(2);

  const long = await commitFile(
    "guard/notes/long.md",
    Array.from({ length: 4000 }, (_, i) => `line ${i} of the long note`).join(
      "\n",
    ),
  );
  const cut = await show(["guard", "--commit", long ?? ""]);
  expect(cut.code).toBe(0);
  expect(cut.out.length).toBeLessThan(DIFF_MOST + 200);
  expect(cut.out).toMatch(
    /\n\+line \d+ of the long note\n… ama cut the diff here, at 64 of its 1\d\d kB: git show \w+ -- guard shows all of it\.$/,
  );
});
