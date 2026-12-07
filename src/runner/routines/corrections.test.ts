// What create, undo, and correct refuse, and the undo of a commit with
// SANDBOX.yaml. No test here starts an agent: test/routines.ts starts the
// keeper and the corrections' agents on the fake harness.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routineCommand } from "./commands.ts";
import { createRoutine, SANDBOX_FILE } from "./files.ts";
import { git } from "./git.ts";
import { readRoutineRecord, writeRoutineRecord, writeRun } from "./store.ts";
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
  await mkdir(routineContext(m, "mail").state, { recursive: true });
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
