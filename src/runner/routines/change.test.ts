import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogEntry } from "../../view/routines.ts";
import { type Approver, applyChange, takeChange } from "./change.ts";
import { routineCommand } from "./commands.ts";
import { createRoutine } from "./files.ts";
import { git } from "./git.ts";
import { LOG, readChanges, readLines } from "./store.ts";
import { type Machine, routineContext } from "./tick.ts";

let dir = "";
let m: Machine;
const told: string[] = [];
const tell = async (_ctx: unknown, message: { text: string; key?: string }) => {
  told.push(`${message.key}: ${message.text}`);
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-change-"));
  const env = {
    ...process.env,
    AMA_STATE_DIR: join(dir, "state"),
    AMA_SESSION: `ama-test-${process.pid}-1`,
    AMA_ROUTINES_DIR: join(dir, "repo"),
  };
  m = { session: env.AMA_SESSION, repo: join(dir, "repo"), env };
  told.length = 0;
  const folder = await createRoutine(m.repo, "bike-watch", m.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\nrun:\n  max-minutes: 5\nbudget:\n  runs-per-day: 3\n  dollars-per-week: 2\n  dollars-per-run: 0.5\n---\nWatch for the bike.\n",
  );
  await writeFile(join(folder, "watch"), "#!/bin/sh\necho old\n");
  await chmod(join(folder, "watch"), 0o755);
  await git(m.repo, ["add", "-A"], m.env);
  await git(m.repo, ["commit", "-qm", "watch"], m.env);
  await writeFile(join(folder, "notes", "watch.new"), "#!/bin/sh\necho new\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ctx = () => routineContext(m, "bike-watch");
const request = (at = 7, from = "notes/watch.new") =>
  ({ kind: "change", at, file: "watch", from, reason: "a new site" }) as const;
/** A stand-in approver that answers as given, and keeps the prompt. */
function approver(answer: unknown): Approver & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    model: "opus",
    prompts,
    ask: async (prompt) => {
      prompts.push(prompt);
      if (answer instanceof Error) throw answer;
      return { answer, use: null };
    },
  };
}
const watch = () => Bun.file(join(m.repo, "bike-watch", "watch")).text();
const log = () => readLines<LogEntry>(ctx().state, LOG);

test("the approver's yes puts the change in place and commits it, and an undo takes it back", async () => {
  const yes = approver({ yes: true, reason: "It only changes the site." });
  await takeChange(ctx(), 1, request(), yes, tell);
  expect(yes.prompts[0]).toContain("Watch for the bike.");
  expect(yes.prompts[0]).toContain("echo old");
  expect(yes.prompts[0]).toContain("+echo new");
  expect(yes.prompts[0]).not.toContain("a new site");
  expect(await watch()).toBe("#!/bin/sh\necho new\n");
  expect((await stat(join(m.repo, "bike-watch", "watch"))).mode & 0o777).toBe(
    0o755,
  );
  const [change] = await readChanges(ctx().state);
  expect(change).toMatchObject({
    id: "r1-7",
    state: "applied",
    approver: { model: "opus", yes: true, reason: "It only changes the site." },
  });
  expect(await git(m.repo, ["log", "-1", "--format=%h"], m.env)).toBe(
    `${change?.commit}\n`,
  );
  expect((await log()).at(-1)).toMatchObject({
    kind: "change",
    by: "approver",
    files: ["watch"],
    text: "It only changes the site.",
  });
  expect(told).toEqual([]);
  // The same request again, as after a crash, changes nothing.
  await takeChange(ctx(), 1, request(), yes, tell);
  expect(yes.prompts).toHaveLength(1);
  // The run's new version in notes/ waits for the run's own commit.
  expect(await git(m.repo, ["status", "--porcelain"], m.env)).toBe(
    "?? bike-watch/notes/watch.new\n",
  );
  // ama routine undo takes the approver's commit back.
  await rm(join(m.repo, "bike-watch", "notes", "watch.new"));
  expect(
    await routineCommand(
      ["undo", "bike-watch", change?.commit as string],
      m.env,
    ),
  ).toBe(0);
  expect(await watch()).toBe("#!/bin/sh\necho old\n");
});

test("a no, a failed call, and no approver leave the change to Robert, who applies it", async () => {
  const no = approver({ yes: false, reason: "It sends data elsewhere." });
  await takeChange(ctx(), 1, request(1), no, tell);
  await takeChange(ctx(), 1, request(2), approver(new Error("quota")), tell);
  await takeChange(ctx(), 1, request(3), approver({ yes: "sure" }), tell);
  await takeChange(ctx(), 1, request(4), null, tell);
  expect(await watch()).toBe("#!/bin/sh\necho old\n");
  const changes = await readChanges(ctx().state);
  expect(changes.map((c) => [c.id, c.state, c.approver?.yes ?? null])).toEqual([
    ["r1-1", "asks", false],
    ["r1-2", "asks", null],
    ["r1-3", "asks", null],
    ["r1-4", "asks", null],
  ]);
  expect(told.map((t) => t.split(": ")[0])).toEqual([
    "change r1 1",
    "change r1 2",
    "change r1 3",
    "change r1 4",
  ]);
  expect(told[0]).toContain(
    "the approver opus said no: It sends data elsewhere.",
  );
  expect(told[1]).toContain("could not answer: quota");
  expect(told[2]).toContain("its answer does not fit");
  expect(told[3]).toContain("no approver is named");
  expect(told[3]).toContain("ama routine apply bike-watch r1-4");
  expect(await routineCommand(["apply", "bike-watch", "r1-4"], m.env)).toBe(0);
  expect(await watch()).toBe("#!/bin/sh\necho new\n");
  expect(await routineCommand(["reject", "bike-watch", "r1-3"], m.env)).toBe(0);
  expect(await routineCommand(["apply", "bike-watch", "r1-3"], m.env)).toBe(1);
  expect((await readChanges(ctx().state)).map((c) => c.state)).toEqual([
    "asks",
    "asks",
    "rejected",
    "applied",
  ]);
  // The others now meet a changed file.
  await expect(
    applyChange(ctx(), changes[0] as never, { by: "you", text: "" }),
  ).rejects.toThrow("the change does not apply");
});

test("a new version outside notes/ goes with a problem, and asks no approver", async () => {
  const outside = join(dir, "secret");
  await writeFile(outside, "token\n");
  await symlink(outside, join(m.repo, "bike-watch", "notes", "link"));
  const yes = approver({ yes: true, reason: "ok" });
  const c = ctx();
  await takeChange(c, 1, request(1, "notes/link"), yes, tell);
  await takeChange(c, 1, request(2, "notes/gone"), yes, tell);
  expect(yes.prompts).toEqual([]);
  expect(await readChanges(c.state)).toEqual([]);
  expect(c.problems).toEqual([
    "run 1: its change of watch: notes/link is no file of the routine's notes/",
    "run 1: its change of watch: notes/gone is no file of the routine's notes/",
  ]);
});
