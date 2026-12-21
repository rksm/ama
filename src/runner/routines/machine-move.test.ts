// A routine's move to another machine (machine-move.ts) between two
// machines in a temporary folder, each with its own session, state folder,
// repo, and config: the whole move, the bundle's checks, the target's
// refusals, and each place that a crash can cut, which the same step
// finishes.

import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type RoutineRecord,
  runAgentId,
  runMachine,
} from "../../view/routines.ts";
import { FAKE_HARNESS } from "../fake.ts";
import { sessionPaths } from "../paths.ts";
import { writeWhole } from "../record.ts";
import { routineCommand, routineView } from "./commands.ts";
import { createRoutine, SANDBOX_FILE } from "./files.ts";
import { git } from "./git.ts";
import {
  type Bundle,
  moveIn,
  moveOut,
  moveOutDone,
  moveOutUndo,
  RefusedMove,
  readBundle,
  recordPathError,
} from "./machine-move.ts";
import { tellRobert } from "./messages.ts";
import { listRemoved, MOVE, readMove } from "./moves.ts";
import { SEAMS } from "./seams.ts";
import {
  LOG,
  RECORD,
  readLines,
  readRoutineRecord,
  routinesStateDir,
  writeRoutineRecord,
  writeRun,
} from "./store.ts";
import {
  type Machine,
  routineContext,
  routineNames,
  tickRoutine,
} from "./tick.ts";

let dir = "";
let a: Machine;
let b: Machine;

/** A machine of the test: its own session, state, runtime, config, and repo. */
async function machine(n: number, bot = true): Promise<Machine> {
  const own = join(dir, `m${n}`);
  await mkdir(join(own, "run"), { recursive: true });
  // Without a quota snapshot no run starts (limits.ts).
  await writeFile(
    join(own, "run", "quota.json"),
    JSON.stringify({
      quota: { fetchedAt: 1, accounts: [], pools: [], history: [] },
      error: null,
    }),
  );
  await writeFile(join(own, "token"), "1:x\n");
  await writeFile(
    join(own, "config.yaml"),
    `profiles:\n  routine-fake:\n    harness: fake\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(FAKE_HARNESS)}]\n${bot ? `routines:\n  telegram:\n    token-file: ${join(own, "token")}\n    chat: 1\n` : ""}`,
  );
  const env = {
    ...process.env,
    AMA_AGENT: undefined,
    AMA_ROUTINE_OUTBOX: undefined,
    HOME: dir,
    AMA_STATE_DIR: join(own, "state"),
    AMA_RUNTIME_DIR: join(own, "run"),
    AMA_CONFIG: join(own, "config.yaml"),
    AMA_ROUTINES_DIR: join(own, "repo"),
    AMA_SESSION: `ama-test-${process.pid}-${n}`,
  };
  return { session: env.AMA_SESSION, repo: env.AMA_ROUTINES_DIR, env };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-machine-move-"));
  a = await machine(1);
  b = await machine(2);
  spyOn(console, "log").mockImplementation(() => {});
  spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  mock.restore();
  await rm(dir, { recursive: true, force: true });
});

const state = (m: Machine, name = "mail") => routineContext(m, name).state;
const atHead = (m: Machine, path: string) =>
  git(m.repo, ["show", `HEAD:${path}`], m.env).catch(() => null);

/**
 * The routine mail on `a`, on, with two closed runs, a trigger script that
 * counts its checks in state/, an entry in SANDBOX.yaml, and a told key.
 * `script` replaces the script.
 */
async function mail(script?: string): Promise<void> {
  const folder = await createRoutine(a.repo, "mail", a.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    // Its workspace (D79) moves with ROUTINE.md, as any setting.
    '---\nevery: 1h\nrun:\n  profile: routine-fake\n  max-minutes: 5\nbudget:\n  runs-per-day: 1\n  dollars-per-week: 1\n  dollars-per-run: 1\nworkspace: "Haus & Garten: 2"\n---\nFile the mail.\n',
  );
  await writeFile(
    join(folder, "trigger"),
    script ??
      '#!/bin/sh\nn=$(cat state/n 2>/dev/null || echo 0)\necho $((n + 1)) > state/n\necho \'{"id": "m1", "title": "a mail"}\'\n',
    { mode: 0o755 },
  );
  await writeFile(
    join(a.repo, SANDBOX_FILE),
    "# Robert's sandbox\nother:\n  sandbox: off\nmail:\n  sandbox: off\n  domains: [x.org]\n",
  );
  expect(await routineCommand(["commit", "mail", "--sandbox"], a.env)).toBe(0);
  expect(await routineCommand(["resume", "mail"], a.env)).toBe(0);
  const record = (await readRoutineRecord(state(a))) as RoutineRecord;
  for (const n of [1, 2])
    await writeRun(state(a), {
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
  await writeRoutineRecord(state(a), {
    ...record,
    runs: 2,
    soft: true,
    nextCheck: Date.now() + 3_600_000,
  });
  await mkdir(join(state(a), "state"), { recursive: true });
  await writeFile(join(state(a), "state", "n"), "7\n");
  await tellRobert(routineContext(a, "mail"), {
    why: "tell",
    text: "hello",
    run: 1,
    key: "greet",
  });
}

/** The whole move of mail from a to b, as the dashboard drives it. */
async function move(): Promise<void> {
  const bundle = await moveOut(a, "mail", "bee");
  expect(bundle).not.toBeNull();
  await moveIn(b, "ay", readBundle(bundle as string, "mail"));
  await moveOutDone(a, "mail", "bee");
}

test("a move takes the folder, its entry, the record, the history, and the journal, and the source lets go", async () => {
  await mail();
  const before = await atHead(a, "mail/ROUTINE.md");
  await move();

  // The target: one commit with the folder and the entry, and the history.
  expect(await atHead(b, "mail/ROUTINE.md")).toBe(before);
  expect((await routineView(b, "mail", Date.now())).workspace).toBe(
    "Haus & Garten: 2",
  );
  expect(await atHead(b, SANDBOX_FILE)).toBe(
    "mail:\n  sandbox: off\n  domains: [x.org]\n",
  );
  expect((await git(b.repo, ["log", "-1", "--format=%s"], b.env)).trim()).toBe(
    "Move the routine mail in from ay",
  );
  expect(existsSync(join(b.repo, "mail", "trigger"))).toBe(true);
  expect((await git(b.repo, ["status", "--porcelain"], b.env)).trim()).toBe("");
  const aHead = (await git(a.repo, ["rev-parse", "HEAD~1"], a.env)).trim();
  // The source's old commits open on the target, for the log book's diffs.
  expect(
    await git(b.repo, ["cat-file", "-t", aHead], b.env).then((t) => t.trim()),
  ).toBe("commit");

  // The record: its counters and switches, its runs on the old machine.
  const record = (await readRoutineRecord(state(b))) as RoutineRecord;
  expect(record.runs).toBe(2);
  expect(record.soft).toBe(true);
  expect(record.trial).not.toBeNull();
  expect(record.keeper).toBeNull();
  expect(runMachine(record, 2)).toBe("ay");
  expect(runMachine(record, 3)).toBeNull();
  expect(runAgentId(record, 2)).toBe("mail-r2");
  expect(await readFile(join(state(b), "state", "n"), "utf8")).toBe("7\n");
  expect(existsSync(join(state(b), "runs", "2.json"))).toBe(true);
  expect(existsSync(join(state(b), MOVE))).toBe(false);
  const log = await readLines<{ text?: string }>(state(b), LOG);
  expect(log.at(-1)?.text).toMatch(/^Moved in from ay in [0-9a-f]+\.$/);
  // The told key tells nothing twice on the target.
  const journal = () =>
    readLines<{ key: string | null }>(
      join(routinesStateDir(b.session, b.env), ".messages"),
      "journal.jsonl",
    );
  expect((await journal()).map((l) => l.key)).toEqual(["greet"]);
  await tellRobert(routineContext(b, "mail"), {
    why: "tell",
    text: "hello",
    run: 3,
    key: "greet",
  });
  expect((await journal()).length).toBe(1);

  // The source: no folder, no entry, the record aside with the target.
  expect(existsSync(join(a.repo, "mail"))).toBe(false);
  expect(await atHead(a, SANDBOX_FILE)).toBe(
    "# Robert's sandbox\nother:\n  sandbox: off\n",
  );
  expect((await git(a.repo, ["log", "-1", "--format=%s"], a.env)).trim()).toBe(
    "Move the routine mail to bee",
  );
  const [aside] = await listRemoved(a.session, a.env);
  expect(aside?.record?.removed?.to).toBe("bee");
  expect((await routineNames(a)).names).toEqual([]);
});

test("each step of a move that a crash cut finishes when it runs again", async () => {
  await mail();
  // Cut after move-out: the routine is held, and the same step prints the same bundle.
  const first = (await moveOut(a, "mail", "bee")) as string;
  expect(await tickRoutine(a, "mail", SEAMS)).toEqual([]);
  expect(await routineCommand(["pause", "mail"], a.env)).toBe(1);
  expect(await routineCommand(["event", "mail"], a.env)).toBe(1);
  expect(await moveOut(a, "mail", "bee")).toBe(first);
  await expect(moveOut(a, "mail", "sea")).rejects.toThrow(
    "is held, moving to bee",
  );
  const bundle = readBundle(first, "mail");

  // Cut in move-in, after its commit, before the record: its mark holds it.
  await moveIn(b, "ay", bundle);
  await rm(join(state(b), RECORD));
  await writeWhole(join(state(b), MOVE), {
    kind: "in",
    name: "mail",
    from: "ay",
    at: bundle.at,
  });
  expect(await tickRoutine(b, "mail", SEAMS)).toEqual([]);
  await expect(moveIn(b, "sea", bundle)).rejects.toThrow(
    "is held, moving in from ay",
  );
  expect((await moveIn(b, "ay", bundle)).already).toBe(false);
  expect((await readRoutineRecord(state(b)))?.runs).toBe(2);
  expect(await readMove(state(b))).toBeNull();
  // A move-in that is done says so.
  expect((await moveIn(b, "ay", bundle)).already).toBe(true);

  // Cut in move-out --done, after its mark became done: move-out finishes it.
  const mark = await readMove(state(a));
  await writeWhole(join(state(a), MOVE), { ...mark, done: true });
  expect(await moveOut(a, "mail", "bee")).toBeNull();
  expect(existsSync(join(a.repo, "mail"))).toBe(false);
  // And a done move is done for each step.
  expect(await moveOut(a, "mail", "bee")).toBeNull();
  await moveOutDone(a, "mail", "bee");
  expect((await listRemoved(a.session, a.env)).length).toBe(1);
});

test("the target refuses a routine whose trigger script fails there, before it writes, and the source keeps it", async () => {
  await mail(
    "#!/bin/sh\necho 'slackcli: not logged in' >&2\necho 'more' >&2\nexit 3\n",
  );
  const bundle = readBundle(
    (await moveOut(a, "mail", "bee")) as string,
    "mail",
  );
  const refused = await moveIn(b, "ay", bundle).catch((err) => err);
  expect(refused).toBeInstanceOf(Error);
  expect(refused).toBeInstanceOf(RefusedMove);
  expect(String(refused)).toContain("trigger script fails on this machine");
  expect(String(refused)).toContain("slackcli: not logged in");
  expect(existsSync(join(b.repo, ".git"))).toBe(false);
  expect(await readRoutineRecord(state(b))).toBeNull();

  await moveOutUndo(a, "mail", "bee", "its trigger script fails");
  expect(await readMove(state(a))).toBeNull();
  const log = await readLines<{ text?: string }>(state(a), LOG);
  expect(log.at(-1)?.text).toBe(
    "Stays here: the move to bee did not happen: its trigger script fails.",
  );
  expect(existsSync(join(a.repo, "mail"))).toBe(true);
});

test("the trigger check runs on a copy: no cursor in state/ moves on either machine", async () => {
  await mail();
  await move();
  expect(await readFile(join(state(b), "state", "n"), "utf8")).toBe("7\n");
});

test("the target refuses for what it lacks to run the routine, and a name that it has", async () => {
  await mail();
  const bundle = readBundle(
    (await moveOut(a, "mail", "bee")) as string,
    "mail",
  );
  const lame = await machine(3, false);
  await expect(moveIn(lame, "ay", bundle)).rejects.toThrow(
    "no way to send a message",
  );
  // An old keeper of the name would resume with what it knew of another
  // routine, and a run past the bundle's runs would take a new run's ID.
  // Agents up to its runs are its own runs from before a move.
  const agents = sessionPaths(b.session, b.env).agents;
  await mkdir(join(agents, "mail-r2"), { recursive: true });
  for (const [id, error] of [
    ["mail-keeper", "mail-keeper exist"],
    ["mail-r3", "mail-r3 exist"],
  ] as const) {
    await mkdir(join(agents, id));
    await expect(moveIn(b, "ay", bundle)).rejects.toThrow(error);
    await rm(join(agents, id), { recursive: true });
  }
  await createRoutine(b.repo, "mail", b.env);
  await expect(moveIn(b, "ay", bundle)).rejects.toThrow(
    "the repo has a folder mail",
  );
});

test("readBundle refuses what does not belong to the routine's record", () => {
  const good: Bundle = {
    name: "mail",
    at: 1,
    head: "a".repeat(40),
    history: "AAAA",
    sandbox: "mail:\n  sandbox: off\n",
    record: { "state/n": "Nw==", "runs/1.json": "e30=" },
    journal: [],
  };
  const text = (change: Partial<Bundle>) =>
    JSON.stringify({ ...good, ...change });
  expect(readBundle(text({}), "mail").name).toBe("mail");
  expect(() => readBundle(text({}), "other")).toThrow("not other");
  for (const path of [
    "../x",
    "state/../../x",
    "/etc/passwd",
    "copy/1/trigger",
    "lock",
    "move.json",
    "state//n",
  ])
    expect(() => readBundle(text({ record: { [path]: "" } }), "mail")).toThrow(
      "is no file of a routine's record",
    );
  expect(() =>
    readBundle(text({ sandbox: "other:\n  sandbox: off\n" }), "mail"),
  ).toThrow("not mail's alone");
  expect(() =>
    readBundle(
      text({
        record: {
          [RECORD]: Buffer.from(
            JSON.stringify({ name: "mail", openRun: 3 }),
          ).toString("base64"),
        },
      }),
      "mail",
    ),
  ).toThrow("without an open run");
  expect(() => readBundle(text({ journal: [{ id: 1 }] }), "mail")).toThrow(
    "journal",
  );
  expect(() => readBundle("x".repeat(33 * 1024 * 1024), "mail")).toThrow(
    "larger than",
  );
  expect(recordPathError("state/a/b")).toBeNull();
  expect(recordPathError("webhook-secret")).toBeNull();
  expect(recordPathError("listen.log")).not.toBeNull();
});
