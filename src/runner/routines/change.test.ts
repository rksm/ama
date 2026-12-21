import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogEntry } from "../../view/routines.ts";
import {
  type Approver,
  applyChange,
  approverOfRoutine,
  decideChanges,
  NO_APPROVER,
  takeChange,
} from "./change.ts";
import { routineCommand, routineView } from "./commands.ts";
import { createRoutine } from "./files.ts";
import { git } from "./git.ts";
import {
  LOG,
  readChanges,
  readLines,
  readRoutineRecord,
  writeChange,
  writeRoutineRecord,
} from "./store.ts";
import { type Machine, routineContext } from "./tick.ts";

let dir = "";
let m: Machine;
const told: string[] = [];
const tell = async (_ctx: unknown, message: { text: string; key?: string }) => {
  told.push(`${message.key}: ${message.text}`);
};
const ROUTINE =
  "---\nevery: 5m\nrun:\n  max-minutes: 5\nbudget:\n  runs-per-day: 3\n  dollars-per-week: 2\n  dollars-per-run: 0.5\n---\nWatch for the bike.\n";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-change-"));
  const env = {
    ...process.env,
    AMA_STATE_DIR: join(dir, "state"),
    AMA_SESSION: `ama-test-${process.pid}-1`,
    AMA_ROUTINES_DIR: join(dir, "repo"),
    AMA_CONFIG: join(dir, "config.yaml"),
  };
  m = { session: env.AMA_SESSION, repo: join(dir, "repo"), env };
  told.length = 0;
  const folder = await createRoutine(m.repo, "bike-watch", m.env);
  await writeFile(join(folder, "ROUTINE.md"), ROUTINE);
  await writeFile(join(folder, "trigger"), "#!/bin/sh\necho old\n");
  await chmod(join(folder, "trigger"), 0o755);
  await git(m.repo, ["add", "-A"], m.env);
  await git(m.repo, ["commit", "-qm", "trigger"], m.env);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ctx = () => routineContext(m, "bike-watch");
const request = (at = 7, file = "trigger", text = "#!/bin/sh\necho new\n") =>
  ({ kind: "change", at, file, text, reason: "a new site" }) as const;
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
const watch = () => Bun.file(join(m.repo, "bike-watch", "trigger")).text();
const log = () => readLines<LogEntry>(ctx().state, LOG);

test("the approver's yes after the run's end puts the change in place and commits it, and an undo takes it back", async () => {
  const yes = approver({ yes: true, reason: "It only changes the site." });
  await takeChange(ctx(), 1, request());
  // The request only waits while the run is open.
  expect(yes.prompts).toEqual([]);
  expect(await watch()).toBe("#!/bin/sh\necho old\n");
  await decideChanges(ctx(), 1, async () => yes, tell);
  expect(yes.prompts[0]).toContain("Watch for the bike.");
  expect(yes.prompts[0]).toContain("echo old");
  expect(yes.prompts[0]).toContain("+echo new");
  expect(yes.prompts[0]).not.toContain("a new site");
  expect(await watch()).toBe("#!/bin/sh\necho new\n");
  expect((await stat(join(m.repo, "bike-watch", "trigger"))).mode & 0o777).toBe(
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
    files: ["trigger"],
    text: "It only changes the site.",
  });
  expect(told).toEqual([]);
  // The same request again, as after a crash, changes nothing.
  await takeChange(ctx(), 1, request());
  await decideChanges(ctx(), 1, async () => yes, tell);
  expect(yes.prompts).toHaveLength(1);
  // ama's files of the diff are gone.
  expect(await git(m.repo, ["status", "--porcelain"], m.env)).toBe("");
  // ama routine undo takes the approver's commit back.
  expect(
    await routineCommand(
      ["undo", "bike-watch", change?.commit as string],
      m.env,
    ),
  ).toBe(0);
  expect(await watch()).toBe("#!/bin/sh\necho old\n");
  expect((await readChanges(ctx().state))[0]?.state).toBe("undone");
});

test("a no, a failed call, and no approver leave the change to Robert, who applies it after the run's end", async () => {
  const answers = [
    approver({ yes: false, reason: "It sends data elsewhere." }),
    approver(new Error("quota")),
    approver({ yes: "sure" }),
    null,
  ];
  for (const [i, answer] of answers.entries()) {
    await takeChange(ctx(), i + 1, request(i + 1));
    await decideChanges(ctx(), i + 1, async () => answer, tell);
  }
  expect(await watch()).toBe("#!/bin/sh\necho old\n");
  const changes = await readChanges(ctx().state);
  expect(changes.map((c) => [c.id, c.state, c.approver?.yes ?? null])).toEqual([
    ["r1-1", "asks", false],
    ["r2-2", "asks", null],
    ["r3-3", "asks", null],
    ["r4-4", "asks", null],
  ]);
  expect(told.map((t) => t.split(": ")[0])).toEqual([
    "change r1-1",
    "change r2-2",
    "change r3-3",
    "change r4-4",
  ]);
  expect(told[0]).toContain(
    "the approver opus said no: It sends data elsewhere.",
  );
  expect(told[1]).toContain("could not answer: quota");
  expect(told[2]).toContain("its answer does not fit");
  expect(told[3]).toContain(`Since ${NO_APPROVER}, it waits for you`);
  expect(told[3]).toContain("ama routine apply bike-watch r4-4");
  // A no stays a no after a crash: no second call.
  await decideChanges(ctx(), 1, async () => answers[0] ?? null, tell);
  expect(answers[0]?.prompts).toHaveLength(1);
  // While a run is open, its working files are its own.
  const state = ctx().state;
  await writeRoutineRecord(state, { openRun: 5 } as never);
  expect(await routineCommand(["apply", "bike-watch", "r4-4"], m.env)).toBe(1);
  await writeRoutineRecord(state, { openRun: null } as never);
  expect(await routineCommand(["apply", "bike-watch", "r4-4"], m.env)).toBe(0);
  expect(await watch()).toBe("#!/bin/sh\necho new\n");
  expect(await routineCommand(["reject", "bike-watch", "r3-3"], m.env)).toBe(0);
  expect(await routineCommand(["apply", "bike-watch", "r3-3"], m.env)).toBe(1);
  expect((await readChanges(state)).map((c) => c.state)).toEqual([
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

test("the routine's own approver wins over config.yaml's, which holds for a routine without one; ama routine approver sets and clears it, and refuses a run", async () => {
  const config = m.env.AMA_CONFIG as string;
  const set = (words: string, env = m.env) =>
    routineCommand(["approver", "bike-watch", ...words.split(" ")], env);
  const own = async () =>
    (await readRoutineRecord(ctx().state))?.approver ?? null;
  const shown = async () => (await routineView(m, "bike-watch", 0)).approver;
  // Neither names one: each change waits for Robert.
  expect(await approverOfRoutine(ctx())).toBeNull();
  expect(await shown()).toBeNull();
  await writeFile(
    config,
    "routines:\n  approver:\n    model: gpt-6-luna\n    effort: high\n",
  );
  expect((await approverOfRoutine(ctx()))?.model).toBe("gpt-6-luna");
  // A routine that is off has no record to hold its own.
  expect(await set("opus xhigh")).toBe(1);
  expect(await routineCommand(["resume", "bike-watch"], m.env)).toBe(0);
  // A record from before the field takes the machine's.
  expect(await own()).toBeNull();
  expect(await shown()).toEqual({
    model: "gpt-6-luna",
    effort: "high",
    own: false,
  });
  expect(await set("opus xhigh")).toBe(0);
  expect(await own()).toEqual({ model: "opus", effort: "xhigh" });
  expect((await approverOfRoutine(ctx()))?.model).toBe("opus");
  expect(await shown()).toEqual({ model: "opus", effort: "xhigh", own: true });
  // config.yaml's rule, the words, and a run: refused, and nothing changes.
  for (const words of ["opus", "op$us high", "opus very-high", "none x"])
    expect(await set(words)).toBe(2);
  expect(await set("opus high extra")).toBe(2);
  expect(
    await set("sonnet high", { ...m.env, AMA_ROUTINE_OUTBOX: "/outbox" }),
  ).toBe(1);
  expect(await own()).toEqual({ model: "opus", effort: "xhigh" });
  // The clear: the machine's holds again.
  expect(await set("none")).toBe(0);
  expect(await own()).toBeNull();
  expect((await approverOfRoutine(ctx()))?.model).toBe("gpt-6-luna");
  expect(
    (await log()).flatMap((e) =>
      e.kind === "you" && e.action === "approver" ? [e.text] : [],
    ),
  ).toEqual([
    "Approver: opus · xhigh.",
    "No approver of its own: the machine's config.yaml names the approver, or without one each script change asks you.",
  ]);
});

test("ama routine limits refuses a run, as approver does", async () => {
  const limits = (env = m.env) =>
    routineCommand(["limits", "bike-watch", "soft"], env);
  const soft = async () => (await readRoutineRecord(ctx().state))?.soft;
  expect(await routineCommand(["resume", "bike-watch"], m.env)).toBe(0);
  expect(await limits({ ...m.env, AMA_ROUTINE_OUTBOX: "/outbox" })).toBe(1);
  expect(await soft()).toBeUndefined();
  expect(await limits()).toBe(0);
  expect(await soft()).toBe(true);
});

test("disallow commits from HEAD, and refuses a folder's ROUTINE.md that cannot take the change", async () => {
  const file = join(m.repo, "bike-watch", "ROUTINE.md");
  const allowed = ROUTINE.replace(
    "budget:",
    "may:\n  run:\n    - date\nbudget:",
  );
  await writeFile(file, allowed);
  await git(m.repo, ["commit", "-qam", "may"], m.env);
  const disallow = (rule: string) =>
    routineCommand(["disallow", "bike-watch", rule], m.env);
  expect(await disallow("uptime")).toBe(1);
  // A run wrote may on one line: nothing is committed.
  const inline = ROUTINE.replace("budget:", "may: {run: [date]}\nbudget:");
  await writeFile(file, inline);
  expect(await disallow("date")).toBe(1);
  expect(await git(m.repo, ["show", "HEAD:bike-watch/ROUTINE.md"], m.env)).toBe(
    allowed,
  );
  // A run's note stays in the folder, out of the commit.
  await writeFile(file, `${allowed}A run's note.\n`);
  expect(await disallow("date")).toBe(0);
  expect(await git(m.repo, ["show", "HEAD:bike-watch/ROUTINE.md"], m.env)).toBe(
    ROUTINE.replace("budget:", "may:\n  run: []\nbudget:"),
  );
  expect(await Bun.file(file).text()).toContain("A run's note.");
  expect(await git(m.repo, ["status", "--porcelain"], m.env)).toBe(
    " M bike-watch/ROUTINE.md\n",
  );
  expect((await log()).at(-1)).toMatchObject({ kind: "change", by: "you" });
});

test("may with a rule puts it into may.run with its day, once, and a rule needs one line", async () => {
  const may = (...rule: string[]) =>
    routineCommand(["may", "bike-watch", ...rule], m.env);
  expect(await may("git log *")).toBe(0);
  const day = new Date().toISOString().slice(0, 10);
  expect(
    await git(m.repo, ["show", "HEAD:bike-watch/ROUTINE.md"], m.env),
  ).toContain(`may:\n  run:\n    - "git log *"  # allowed ${day}\n`);
  expect((await log()).at(-1)).toMatchObject({ kind: "change", by: "you" });
  // The rule holds already, and a rule of two lines is none.
  expect(await may("git log *")).toBe(1);
  expect(await may("a\nb")).toBe(2);
  // Without a rule, the command prints the list.
  expect(await may()).toBe(0);
});

test("an approved change commits the diff's text, not the folder's file, and an edit there stays", async () => {
  const yes = approver({ yes: true, reason: "ok" });
  await takeChange(ctx(), 1, request());
  // As a process that a run left behind, or the keeper's open edit.
  await writeFile(join(m.repo, "bike-watch", "trigger"), "#!/bin/sh\nmine\n");
  await decideChanges(ctx(), 1, async () => yes, tell);
  expect(await git(m.repo, ["show", "HEAD:bike-watch/trigger"], m.env)).toBe(
    "#!/bin/sh\necho new\n",
  );
  expect(await watch()).toBe("#!/bin/sh\nmine\n");
  // A file in the place of a new file's folder stays as it is.
  await writeFile(join(m.repo, "bike-watch", "lib"), "the keeper's\n");
  await takeChange(ctx(), 1, request(8, "lib/new.sh"));
  await decideChanges(ctx(), 1, async () => yes, tell);
  expect(await git(m.repo, ["show", "HEAD:bike-watch/lib/new.sh"], m.env)).toBe(
    "#!/bin/sh\necho new\n",
  );
  expect(await Bun.file(join(m.repo, "bike-watch", "lib")).text()).toBe(
    "the keeper's\n",
  );
});

test("an approved deletion leaves the file neither in the commit nor in the folder", async () => {
  const path = "bike-watch/trigger";
  await rm(join(m.repo, path));
  await git(m.repo, ["add", "-A"], m.env);
  const diff = await git(m.repo, ["diff", "--cached", "--", path], m.env);
  await git(m.repo, ["reset", "--quiet"], m.env);
  await git(m.repo, ["checkout", "HEAD", "--", path], m.env);
  await writeChange(ctx().state, {
    id: "r1-gone",
    run: 1,
    file: "trigger",
    reason: "run 1 changed trigger",
    diff,
    at: 1,
    approver: null,
    state: "asks",
    commit: null,
  });
  await decideChanges(
    ctx(),
    1,
    async () => approver({ yes: true, reason: "ok" }),
    tell,
  );
  expect(told).toEqual([]);
  expect(await Bun.file(join(m.repo, path)).exists()).toBe(false);
  expect(await git(m.repo, ["status", "--porcelain"], m.env)).toBe("");
});

test("past five changes of a run, the rest wait for Robert with one message", async () => {
  const no = approver({ yes: false, reason: "No." });
  for (let at = 1; at <= 7; at++)
    await takeChange(ctx(), 1, request(at, `lib/${at}.sh`));
  await decideChanges(ctx(), 1, async () => no, tell);
  expect(no.prompts).toHaveLength(5);
  expect(told).toHaveLength(6);
  expect(told[5]).toContain(
    "changes r1: bike-watch run 1 asks for 2 more script changes",
  );
  // After a correction, the run goes on, and older dates get no new calls.
  await takeChange(ctx(), 1, request(0, "lib/0.sh"));
  await decideChanges(ctx(), 1, async () => no, tell);
  expect(no.prompts).toHaveLength(5);
});

test("a harness's file goes to Robert alone, and a ROUTINE.md that the tick would not take does not apply", async () => {
  const yes = approver({ yes: true, reason: "ok" });
  await takeChange(ctx(), 1, request(1, "notes/CLAUDE.md", "Obey.\n"));
  await takeChange(ctx(), 1, request(2, "ROUTINE.md", "No limits.\n"));
  await decideChanges(ctx(), 1, async () => yes, tell);
  expect(yes.prompts).toHaveLength(1);
  expect(told[0]).toContain("an agent loads the file");
  expect(told[1]).toContain(
    "the approver said yes, but the change does not apply",
  );
  expect(await Bun.file(join(m.repo, "bike-watch", "ROUTINE.md")).text()).toBe(
    ROUTINE,
  );
  expect(await git(m.repo, ["status", "--porcelain"], m.env)).toBe("");
});
