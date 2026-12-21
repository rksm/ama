// A routine's rename and removal (moves.ts) on a git repo and a state folder
// in a temporary folder: each as a whole, each refusal, each state that a
// crash can leave, and what reads a routine's name after a rename.

import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  keeperId,
  type RoutineRecord,
  runAgentId,
  wasNamed,
} from "../../view/routines.ts";
import { agentDir, sessionPaths, socketFile } from "../paths.ts";
import { type AgentRecord, PROTO, writeRecord } from "../record.ts";
import { routineCommand, routineView } from "./commands.ts";
import {
  createRoutine,
  SANDBOX_FILE,
  scriptCopy,
  withSandboxEntry,
} from "./files.ts";
import { git } from "./git.ts";
import { tellRobert } from "./messages.ts";
import { listRemoved, MOVE, pendingMoves } from "./moves.ts";
import { ACTIONS } from "./once.ts";
import { SEAMS, type Seams } from "./seams.ts";
import {
  addLines,
  LOG,
  REMOVED,
  readLines,
  readRoutineRecord,
  routinesStateDir,
  writeRoutineRecord,
  writeRun,
} from "./store.ts";
import { type Machine, routineContext, routineNames, tick } from "./tick.ts";
import { USAGE } from "./usage.ts";

let dir = "";
let m: Machine;
let errors: string[] = [];
const servers: Server[] = [];

const seams: Seams = {
  ...SEAMS,
  async tell() {},
  async ensureListener() {
    return "runs";
  },
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-moves-"));
  const env = {
    ...process.env,
    AMA_AGENT: undefined,
    AMA_ROUTINE_OUTBOX: undefined,
    AMA_STATE_DIR: join(dir, "state"),
    AMA_RUNTIME_DIR: join(dir, "run"),
    AMA_CONFIG: join(dir, "config.yaml"),
    AMA_ROUTINES_DIR: join(dir, "repo"),
    AMA_SESSION: `ama-test-${process.pid}-1`,
  };
  m = { session: env.AMA_SESSION, repo: env.AMA_ROUTINES_DIR, env };
  spyOn(console, "log").mockImplementation(() => {});
  errors = [];
  spyOn(console, "error").mockImplementation((s) => errors.push(String(s)));
});
afterEach(async () => {
  mock.restore();
  for (const s of servers.splice(0)) s.close();
  await rm(dir, { recursive: true, force: true });
});

const state = (name: string) => routineContext(m, name).state;
const head = async () =>
  (await git(m.repo, ["rev-parse", "HEAD"], m.env)).trim();
const atHead = (path: string) =>
  git(m.repo, ["show", `HEAD:${path}`], m.env).catch(() => null);
const status = () =>
  git(m.repo, ["status", "--porcelain", "--untracked-files=all"], m.env);
const SANDBOX = "mail:\n  domains: [x.org]\nother:\n  sandbox: off\n";

/**
 * The routine mail, on, with two runs, a script that keeps notes in an
 * ignored state/, a copy of its scripts, an entry in SANDBOX.yaml, a used
 * once key, and a used tell key.
 */
async function mail(): Promise<void> {
  const folder = await createRoutine(m.repo, "mail", m.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 1h\nbudget:\n  runs-per-day: 1\n  dollars-per-week: 1\n  dollars-per-run: 1\nrun:\n  max-minutes: 5\nworkspace: mail\n---\nFile the mail.\n",
  );
  await writeFile(join(folder, ".gitignore"), "state/\n");
  await writeFile(join(folder, "trigger"), "#!/bin/sh\n");
  await writeFile(join(m.repo, SANDBOX_FILE), SANDBOX);
  expect(await routineCommand(["commit", "mail", "--sandbox"], m.env)).toBe(0);
  expect(await routineCommand(["resume", "mail"], m.env)).toBe(0);
  await mkdir(join(folder, "state"));
  await writeFile(join(folder, "state", "last"), "42");
  const record = (await readRoutineRecord(state("mail"))) as RoutineRecord;
  for (const n of [1, 2])
    await writeRun(state("mail"), {
      n,
      agent: runAgentId(record, n),
      events: [],
      planned: 0,
      checked: 0,
      startedAt: n,
      workSince: n,
      endedAt: n,
      commitError: null,
      verdict: "quiet",
      line: null,
      dollars: 0,
      resumes: 0,
      reminded: null,
      askedSeq: null,
      commit: null,
      forgotten: null,
    });
  await writeRoutineRecord(state("mail"), {
    ...record,
    runs: 2,
    keeper: keeperId("mail"),
    // No check is due while a test ticks.
    nextCheck: Date.now() + 3_600_000,
  });
  await scriptCopy(m.repo, "mail", state("mail"), m.env);
  await addLines(state("mail"), ACTIONS, [
    { kind: "result", key: "sent-1", run: 1, at: 1, exit: 0, output: "" },
  ]);
  await tellRobert(routineContext(m, "mail"), {
    why: "tell",
    text: "hello",
    run: 1,
    key: "greet",
  });
}

/** The messages' journal of the machine, one decision per tell. */
const journal = () =>
  readLines<{ routine: string; key: string | null }>(
    join(routinesStateDir(m.session, m.env), ".messages"),
    "journal.jsonl",
  );

/** An agent's record; an open one gets a socket that lives, as a runner's. */
async function agent(id: string, open: boolean): Promise<void> {
  const paths = sessionPaths(m.session, m.env);
  const folder = agentDir(paths, id);
  await mkdir(folder, { recursive: true });
  const record: AgentRecord = {
    proto: PROTO,
    rev: 1,
    id,
    session: m.session,
    harness: "fake",
    profile: { name: "fake", command: "fake", args: [], env: {} },
    cwd: dir,
    name: id,
    workspace: { id: "w1", name: "tests", folder: dir },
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
    closed: open
      ? null
      : { at: 1, by: "request", reason: "done", turn: false, call: null },
  };
  await writeRecord(folder, record);
  if (!open) return;
  await mkdir(paths.sockets, { recursive: true });
  const server = createServer(() => {});
  await new Promise<void>((resolve) =>
    server.listen(socketFile(paths, id), resolve),
  );
  servers.push(server);
}

/** What a done rename of mail to post left: the end of every half-done state too. */
async function expectRenamed(): Promise<void> {
  expect(await atHead("post/ROUTINE.md")).toContain("File the mail.");
  expect(await atHead("mail/ROUTINE.md")).toBeNull();
  expect(await atHead(SANDBOX_FILE)).toBe(
    "post:\n  domains: [x.org]\nother:\n  sandbox: off\n",
  );
  expect(await Bun.file(join(m.repo, SANDBOX_FILE)).text()).toBe(
    "post:\n  domains: [x.org]\nother:\n  sandbox: off\n",
  );
  expect(await status()).toBe("");
  // What git does not track moved with the folder.
  expect(await Bun.file(join(m.repo, "post", "state", "last")).text()).toBe(
    "42",
  );
  expect(existsSync(join(m.repo, "post", "notes", ".keep"))).toBe(true);
  expect(existsSync(join(m.repo, "mail"))).toBe(false);
  const record = (await readRoutineRecord(state("post"))) as RoutineRecord;
  expect(record.name).toBe("post");
  expect(record.formerNames).toEqual([
    { name: "mail", runs: 2, until: expect.any(Number) },
  ]);
  expect(record.keeper).toBeNull();
  expect(existsSync(state("mail"))).toBe(false);
  expect(existsSync(join(state("post"), MOVE))).toBe(false);
  // The copies linked state/ of the old folder; a tick makes a new one.
  for (const copy of await readdir(join(state("post"), "copy")).catch(() => []))
    expect(await readlink(join(state("post"), "copy", copy, "state"))).toBe(
      join(state("post"), "state"),
    );
  const log = await readLines<{ kind: string; text?: string }>(
    state("post"),
    LOG,
  );
  expect(
    log.filter((e) => e.text === "Renamed from mail to post."),
  ).toHaveLength(1);
  expect((await routineNames(m)).names).toEqual(["post"]);
  const view = await routineView(m, "post", Date.now());
  expect(view.error).toBeNull();
  // A rename keeps the workspace (D79).
  expect(view.workspace).toBe("mail");
}

test("a rename moves the folder with its ignored files, the SANDBOX.yaml entry, and the record, and old runs keep their agents", async () => {
  await mail();
  expect(await routineCommand(["rename", "mail", "post"], m.env)).toBe(0);
  await expectRenamed();
  const record = (await readRoutineRecord(state("post"))) as RoutineRecord;
  expect(runAgentId(record, 2)).toBe("mail-r2");
  expect(runAgentId(record, 3)).toBe("post-r3");
  // The run files keep the agents of their time.
  expect(
    (await routineView(m, "post", Date.now())).runs.map((r) => r.agent),
  ).toEqual(["mail-r1", "mail-r2"]);
  // A once key that a run used before still counts.
  expect(await Bun.file(join(state("post"), ACTIONS)).text()).toContain(
    "sent-1",
  );
  // So does a tell key: the journal names the old name.
  await tellRobert(routineContext(m, "post"), {
    why: "tell",
    text: "hello again",
    run: 3,
    key: "greet",
  });
  expect((await journal()).filter((d) => d.key === "greet")).toHaveLength(1);
  // A new routine that takes the old name has none of its keys.
  expect(wasNamed(record, "mail", Date.now() + 1)).toBe(false);
  expect(wasNamed(record, "mail", record.createdAt)).toBe(true);
  // The next tick makes a copy whose state/ is the moved one.
  await tick(m, seams);
  const [copy] = await readdir(join(state("post"), "copy"));
  expect(
    await Bun.file(
      join(state("post"), "copy", copy ?? "", "state", "x"),
    ).exists(),
  ).toBe(false);
  await writeFile(join(state("post"), "state", "x"), "");
  expect(
    await Bun.file(
      join(state("post"), "copy", copy ?? "", "state", "x"),
    ).exists(),
  ).toBe(true);
});

test("allow, a commit's diff, and the undo of a run from before the rename", async () => {
  await mail();
  const old = (await head()).slice(0, 7);
  expect(await routineCommand(["rename", "mail", "post"], m.env)).toBe(0);
  // The log book's diff of a commit from before shows it from mail/.
  const out: string[] = [];
  spyOn(console, "log").mockImplementation((s) => out.push(s));
  expect(await routineCommand(["show", "post", "--commit", old], m.env)).toBe(
    0,
  );
  expect(out.join("\n")).toContain("+++ b/ROUTINE.md");
  // Its undo would patch mail/, which is gone.
  expect(await routineCommand(["undo", "post", old], m.env)).toBe(1);
  expect(errors.join("\n")).toContain(
    `${old} changed mail, as post was called before its rename`,
  );
  // The agent asks no permission here: allow gets past finding its routine.
  await agent("mail-r2", false);
  expect(await routineCommand(["allow", "mail-r2"], m.env)).toBe(1);
  expect(errors.join("\n")).toContain("mail-r2 asks for no permission");
});

test("a rename refuses, before it changes anything, each case that would lose or confuse something", async () => {
  await mail();
  const before = await head();
  const refused = async (args: string[], code = 1) => {
    expect(await routineCommand(["rename", ...args], m.env)).toBe(code);
    expect(await head()).toBe(before);
    expect(existsSync(join(state("mail"), "routine.json"))).toBe(true);
    expect(existsSync(join(state("mail"), MOVE))).toBe(false);
  };
  await refused(["mail", "Bad Name"], 2);
  await refused(["mail", "mail"]);
  await refused(["nope", "post"]);
  // A name that is taken: a folder, a record, an entry, agents.
  await refused(["mail", "other"]);
  await mkdir(join(m.repo, "post"));
  await refused(["mail", "post"]);
  await rm(join(m.repo, "post"), { recursive: true });
  await mkdir(state("post"), { recursive: true });
  await writeFile(join(state("post"), LOG), "");
  await refused(["mail", "post"]);
  await rm(state("post"), { recursive: true });
  await agent(keeperId("post"), false);
  await refused(["mail", "post"]);
  await rm(agentDir(sessionPaths(m.session, m.env), keeperId("post")), {
    recursive: true,
  });
  await agent("post-r3", false);
  await refused(["mail", "post"]);
  await rm(agentDir(sessionPaths(m.session, m.env), "post-r3"), {
    recursive: true,
  });
  // An open run.
  const record = (await readRoutineRecord(state("mail"))) as RoutineRecord;
  await writeRoutineRecord(state("mail"), { ...record, openRun: 2 });
  await refused(["mail", "post"]);
  await writeRoutineRecord(state("mail"), record);
  // An open keeper; a closed one is no refusal.
  await agent(keeperId("mail"), true);
  await refused(["mail", "post"]);
  for (const s of servers.splice(0)) s.close();
  // Changes that are not committed, in the folder or in SANDBOX.yaml.
  await writeFile(join(m.repo, "mail", "memory.md"), "new\n");
  await refused(["mail", "post"]);
  await git(m.repo, ["checkout", "--", "mail/memory.md"], m.env);
  await writeFile(join(m.repo, "mail", "notes", "draft"), "x");
  await refused(["mail", "post"]);
  await rm(join(m.repo, "mail", "notes", "draft"));
  await writeFile(
    join(m.repo, SANDBOX_FILE),
    `${SANDBOX}new:\n  sandbox: off\n`,
  );
  await refused(["mail", "post"]);
  await writeFile(join(m.repo, SANDBOX_FILE), SANDBOX);
  // A run.
  m.env.AMA_ROUTINE_OUTBOX = join(dir, "outbox");
  await refused(["mail", "post"]);
  m.env.AMA_ROUTINE_OUTBOX = undefined;
  // A closed keeper and none of the above: it renames.
  expect(await routineCommand(["rename", "mail", "post"], m.env)).toBe(0);
});

test("each state that a crash leaves in a rename shows one routine, and the command or the next tick finishes it", async () => {
  // After the mark: the command finishes it.
  await mail();
  await writeFile(
    join(state("mail"), MOVE),
    JSON.stringify({ kind: "rename", from: "mail", to: "post" }),
  );
  expect((await routineNames(m)).names).toEqual(["mail"]);
  expect((await routineView(m, "mail", Date.now())).error).toContain(
    "the rename of mail to post is not done",
  );
  // Another rename of it waits for this one.
  expect(await routineCommand(["rename", "mail", "else"], m.env)).toBe(1);
  expect(await routineCommand(["remove", "mail"], m.env)).toBe(1);
  expect(await routineCommand(["rename", "mail", "post"], m.env)).toBe(0);
  await expectRenamed();
});

test("a rename cut after the record moved, and one cut after its commit, end at the next tick", async () => {
  await mail();
  await writeFile(
    join(state("mail"), MOVE),
    JSON.stringify({ kind: "rename", from: "mail", to: "post" }),
  );
  await rm(join(state("mail"), "lock"), { force: true });
  const { rename } = await import("node:fs/promises");
  await rename(state("mail"), state("post"));
  expect((await routineNames(m)).names).toEqual(["post"]);
  expect(await tick(m, seams)).toEqual([]);
  await expectRenamed();
});

test("a tick whose finish of a cut rename fails after the record moved goes on", async () => {
  await mail();
  await writeFile(
    join(state("mail"), MOVE),
    JSON.stringify({ kind: "rename", from: "mail", to: "post" }),
  );
  // The commit of the move then overlaps the folder post.
  await createRoutine(m.repo, "post", m.env);
  const [problem] = await tick(m, seams);
  expect(problem).toContain("the rename of mail to post is not done");
  expect(existsSync(join(state("post"), MOVE))).toBe(true);
});

test("a rename cut after its commit, before the working folder moved, ends with the command", async () => {
  await mail();
  await writeFile(
    join(state("mail"), MOVE),
    JSON.stringify({ kind: "rename", from: "mail", to: "post" }),
  );
  const { rename } = await import("node:fs/promises");
  await rename(state("mail"), state("post"));
  // The commit as the move makes it, with the working files as they were.
  await git(m.repo, ["mv", "mail", "post"], m.env);
  await writeFile(
    join(m.repo, SANDBOX_FILE),
    withSandboxEntry(SANDBOX, "mail", "post"),
  );
  await git(m.repo, ["add", SANDBOX_FILE], m.env);
  await git(m.repo, ["commit", "-q", "-m", "Rename"], m.env);
  await rename(join(m.repo, "post"), join(m.repo, "mail"));
  await writeFile(join(m.repo, SANDBOX_FILE), SANDBOX);
  expect((await routineNames(m)).names).toEqual(["post"]);
  // Neither name takes another command meanwhile: a commit of mail would
  // bring its folder back beside post, and another routine renamed to post
  // would end hidden.
  expect(await routineCommand(["commit", "mail"], m.env)).toBe(1);
  expect(await routineCommand(["pause", "post"], m.env)).toBe(1);
  await createRoutine(m.repo, "zed", m.env);
  expect(await routineCommand(["rename", "zed", "post"], m.env)).toBe(1);
  await git(m.repo, ["rm", "-rq", "zed"], m.env);
  await git(m.repo, ["commit", "-q", "-m", "No zed"], m.env);
  expect(await routineCommand(["rename", "mail", "post"], m.env)).toBe(0);
  await expectRenamed();
  // The mark was the only thing left: no second commit.
  expect(await git(m.repo, ["log", "--format=%s"], m.env)).not.toContain(
    "Rename the routine mail to post",
  );
});

test("a removal deletes the folder in one commit, keeps the record aside, and frees the name", async () => {
  await mail();
  await addLines(state("mail"), USAGE, [
    {
      at: 5,
      run: null,
      model: "haiku",
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
    },
  ]);
  expect(await routineCommand(["remove", "mail"], m.env)).toBe(0);
  expect(await atHead("mail/ROUTINE.md")).toBeNull();
  expect(await atHead(SANDBOX_FILE)).toBe("other:\n  sandbox: off\n");
  expect(await Bun.file(join(m.repo, SANDBOX_FILE)).text()).toBe(
    "other:\n  sandbox: off\n",
  );
  expect(existsSync(join(m.repo, "mail"))).toBe(false);
  expect(await status()).toBe("");
  // git brings back what it tracked.
  const commit = (
    await git(m.repo, ["log", "-1", "--format=%h"], m.env)
  ).trim();
  const [removed] = await listRemoved(m.session, m.env);
  if (!removed) throw new Error("nothing lies aside");
  expect(removed.name).toBe("mail");
  expect(removed.record?.removed).toEqual({ at: removed.at, commit });
  expect(existsSync(join(removed.dir ?? "", MOVE))).toBe(false);
  expect(existsSync(state("mail"))).toBe(false);
  expect(
    (await readLines<{ text?: string }>(removed.dir ?? "", LOG)).at(-1)?.text,
  ).toBe(`Removed mail in ${commit}.`);
  expect((await routineNames(m)).names).toEqual([]);
  expect(await tick(m, seams)).toEqual([]);

  // Its cost still counts on the stats page, as removed.
  const out: string[] = [];
  spyOn(console, "log").mockImplementation((s) => out.push(s));
  expect(await routineCommand(["stats"], m.env)).toBe(0);
  const [row] = out.map((l) => JSON.parse(l));
  expect(row).toMatchObject({
    name: "mail",
    state: "removed",
    removed: removed.at,
  });
  expect(row.calls).toHaveLength(1);
  out.length = 0;
  // A dashboard from before removals asks without --removed.
  expect(await routineCommand(["list", "--json"], m.env)).toBe(0);
  expect(out).toEqual([]);
  expect(await routineCommand(["list", "--json", "--removed"], m.env)).toBe(0);
  expect(out.map((l) => JSON.parse(l))).toEqual([
    {
      removed: { name: "mail", machine: m.session, at: removed.at, commit },
    },
  ]);
  // With the hash of the dashboard's last list, an unchanged list is one line.
  const changed = ["list", "--json", "--removed", "--if-changed"];
  out.length = 0;
  expect(await routineCommand([...changed, "none"], m.env)).toBe(0);
  const { hash } = JSON.parse(out.at(-1) ?? "");
  expect(out.slice(0, -1).map((l) => JSON.parse(l))).toEqual([
    {
      removed: { name: "mail", machine: m.session, at: removed.at, commit },
    },
  ]);
  out.length = 0;
  expect(await routineCommand([...changed, hash], m.env)).toBe(0);
  expect(out).toEqual([JSON.stringify({ same: hash })]);
  out.length = 0;

  // A new routine of the name starts with an empty record.
  await createRoutine(m.repo, "mail", m.env);
  await writeFile(
    join(m.repo, "mail", "ROUTINE.md"),
    "---\nevery: 1h\nbudget:\n  runs-per-day: 1\n  dollars-per-week: 1\n  dollars-per-run: 1\nrun:\n  max-minutes: 5\n---\nNew.\n",
  );
  expect(await routineCommand(["resume", "mail"], m.env)).toBe(0);
  const fresh = (await readRoutineRecord(state("mail"))) as RoutineRecord;
  expect(fresh.runs).toBe(0);
  expect(fresh.formerNames).toBeUndefined();
  // Its tell keys are its own: the old routine's journal line is not.
  await tellRobert(routineContext(m, "mail"), {
    why: "tell",
    text: "hello",
    run: 1,
    key: "greet",
  });
  expect((await journal()).filter((d) => d.key === "greet")).toHaveLength(2);

  // A second removal of the same name lies beside the first.
  expect(await routineCommand(["remove", "mail"], m.env)).toBe(0);
  expect((await listRemoved(m.session, m.env)).map((r) => r.name)).toEqual([
    "mail",
    "mail",
  ]);
});

test("a rename onto a removed routine's name works once its agents are gone", async () => {
  await mail();
  expect(await routineCommand(["remove", "mail"], m.env)).toBe(0);
  await createRoutine(m.repo, "post", m.env);
  expect(await routineCommand(["rename", "post", "mail"], m.env)).toBe(0);
  expect(await atHead("mail/ROUTINE.md")).not.toBeNull();
  expect((await routineNames(m)).names).toEqual(["mail"]);
});

test("each name keeps its own window: a rename onto a freed name keeps the routine's keys, and a new routine of a removed one's former name has none of them", async () => {
  await mail();
  const greet = async (name: string) => {
    await tellRobert(routineContext(m, name), {
      why: "tell",
      text: "hello",
      run: 1,
      key: "greet",
    });
    return (await journal()).filter((d) => d.key === "greet").length;
  };
  await createRoutine(m.repo, "post", m.env);
  expect(await routineCommand(["remove", "post"], m.env)).toBe(0);
  expect(await routineCommand(["rename", "mail", "post"], m.env)).toBe(0);
  // mail's greet from before is post's own.
  expect(await greet("post")).toBe(1);

  expect(await routineCommand(["remove", "post"], m.env)).toBe(0);
  await createRoutine(m.repo, "mail", m.env);
  await writeFile(
    join(m.repo, "mail", "ROUTINE.md"),
    "---\nevery: 1h\nbudget:\n  runs-per-day: 1\n  dollars-per-week: 1\n  dollars-per-run: 1\nrun:\n  max-minutes: 5\n---\nNew.\n",
  );
  expect(await routineCommand(["resume", "mail"], m.env)).toBe(0);
  // The removed post had the name mail before: its greet is not this one's.
  expect(await greet("mail")).toBe(2);
});

test("a removal takes a routine whose folder Robert deleted by hand, committed or not", async () => {
  await mail();
  await rm(join(m.repo, "mail"), { recursive: true });
  expect(await routineCommand(["remove", "mail"], m.env)).toBe(0);
  expect(await atHead("mail/ROUTINE.md")).toBeNull();
  expect(await atHead(SANDBOX_FILE)).toBe("other:\n  sandbox: off\n");
  expect(await status()).toBe("");
  expect((await routineNames(m)).names).toEqual([]);
  // Once the deletion is committed, only the record and the entry go.
  await mail();
  await git(m.repo, ["rm", "-rq", "mail"], m.env);
  await git(m.repo, ["commit", "-q", "-m", "No mail"], m.env);
  await rm(join(m.repo, "mail"), { recursive: true });
  expect(await routineCommand(["remove", "mail"], m.env)).toBe(0);
  expect(await atHead(SANDBOX_FILE)).toBe("other:\n  sandbox: off\n");
  expect((await routineNames(m)).names).toEqual([]);
  expect((await listRemoved(m.session, m.env)).length).toBe(2);
});

test("a removal refuses an open run, changes that are not committed, and a run", async () => {
  await mail();
  const before = await head();
  const refused = async () => {
    expect(await routineCommand(["remove", "mail"], m.env)).toBe(1);
    expect(await head()).toBe(before);
    expect(existsSync(join(state("mail"), "routine.json"))).toBe(true);
  };
  const record = (await readRoutineRecord(state("mail"))) as RoutineRecord;
  await writeRoutineRecord(state("mail"), { ...record, openRun: 2 });
  await refused();
  await writeRoutineRecord(state("mail"), record);
  await agent(keeperId("mail"), true);
  await refused();
  for (const s of servers.splice(0)) s.close();
  await writeFile(join(m.repo, "mail", "memory.md"), "new\n");
  await refused();
  await git(m.repo, ["checkout", "--", "mail/memory.md"], m.env);
  m.env.AMA_ROUTINE_OUTBOX = join(dir, "outbox");
  await refused();
});

test("a removal cut after its mark shows no routine, and the next tick finishes it", async () => {
  await mail();
  await writeFile(
    join(state("mail"), MOVE),
    JSON.stringify({ kind: "remove", name: "mail", at: 7 }),
  );
  expect((await routineNames(m)).names).toEqual([]);
  expect(await tick(m, seams)).toEqual([]);
  expect(await atHead("mail/ROUTINE.md")).toBeNull();
  const aside = join(routinesStateDir(m.session, m.env), REMOVED, "mail.7");
  expect((await readRoutineRecord(aside))?.removed?.at).toBe(7);
  expect(await pendingMoves(m.session, m.env)).toEqual([]);

  // One cut after the record went aside lacks only the end of its mark.
  await writeFile(
    join(aside, MOVE),
    JSON.stringify({ kind: "remove", name: "mail", at: 7 }),
  );
  await createRoutine(m.repo, "mail", m.env);
  // A new routine of the name shows, and the tick ends the old removal.
  expect((await routineNames(m)).names).toEqual(["mail"]);
  expect(await tick(m, seams)).toEqual([]);
  expect(existsSync(join(aside, MOVE))).toBe(false);
  expect(existsSync(join(m.repo, "mail"))).toBe(true);
});

test("an entry of SANDBOX.yaml is renamed or taken out, with what belongs to it, or refused", () => {
  const text =
    "# Robert's walls\nmail:\n  write: [~/Mail]\n  # the mail host\n  domains: [x.org]\n\n# below\nother:\n  sandbox: off\n";
  expect(withSandboxEntry(text, "mail", "post")).toBe(
    text.replace("mail:", "post:"),
  );
  expect(withSandboxEntry(text, "mail", null)).toBe(
    "# Robert's walls\n\n# below\nother:\n  sandbox: off\n",
  );
  expect(withSandboxEntry(text, "none", "post")).toBe(text);
  expect(() =>
    withSandboxEntry("{mail: {sandbox: off}, other: {}}\n", "mail", "post"),
  ).toThrow("change it by hand");
});
