import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScriptChange } from "../../view/routines.ts";
import {
  addLines,
  addSeen,
  readChanges,
  readLines,
  readSeen,
  routineFiles,
  withLock,
} from "./store.ts";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-store-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("a routine's files for \"o\": its folder's top level, SANDBOX.yaml, and the record's named files, only what exists", async () => {
  const folder = join(dir, "repo", "mail");
  const state = join(dir, "state");
  await mkdir(join(folder, "notes", "deep"), { recursive: true });
  await writeFile(join(folder, "ROUTINE.md"), "");
  await writeFile(join(folder, "notes", "deep", "x.md"), "");
  await mkdir(join(state, "runs"), { recursive: true });
  await mkdir(join(state, "copy"));
  await writeFile(join(state, "log.jsonl"), "");
  await writeFile(join(state, "seen"), "");
  const sandbox = join(dir, "repo", "SANDBOX.yaml");
  const files = await routineFiles(folder, sandbox, state);
  expect(files.sort()).toEqual(
    [
      join(folder, "ROUTINE.md"),
      `${join(folder, "notes")}/`,
      `${state}/`,
      join(state, "log.jsonl"),
      `${join(state, "runs")}/`,
    ].sort(),
  );
  await writeFile(sandbox, "");
  expect(await routineFiles(folder, sandbox, state)).toContain(sandbox);
  // A routine that is off has no record yet.
  expect(
    (await routineFiles(folder, sandbox, join(dir, "none"))).sort(),
  ).toEqual(
    [join(folder, "ROUTINE.md"), `${join(folder, "notes")}/`, sandbox].sort(),
  );
});

test("the lock lets one writer in at a time", async () => {
  const steps: string[] = [];
  const work = (name: string) =>
    withLock(dir, async () => {
      steps.push(`${name} in`);
      await Bun.sleep(50);
      steps.push(`${name} out`);
    });
  await Promise.all([work("a"), work("b")]);
  expect(steps.map((s) => s.split(" ")[1])).toEqual(["in", "out", "in", "out"]);
});

test("a writer that waited while a rename moved the folder with its lock refuses", async () => {
  const folder = join(dir, "mail");
  const inside = Promise.withResolvers<void>();
  const move = Promise.withResolvers<void>();
  const held = withLock(folder, async () => {
    inside.resolve();
    await move.promise;
    await rename(folder, join(dir, "post"));
  });
  await inside.promise;
  const waiter = withLock(folder, async () => "wrote");
  // The waiter's flock opened the lock file before the move.
  await Bun.sleep(100);
  move.resolve();
  await held;
  await expect(waiter).rejects.toThrow("moved while this waited for its lock");
});

test("lines that a crash cut short are skipped, and the seen-list reads back", async () => {
  await addLines(dir, "x.jsonl", [{ n: 1 }, { n: 2 }]);
  await appendFile(join(dir, "x.jsonl"), '{"n": 3');
  expect(await readLines(dir, "x.jsonl")).toEqual([{ n: 1 }, { n: 2 }]);
  expect(await readLines(dir, "x.jsonl", 1)).toEqual([{ n: 2 }]);
  // The next line starts on a line of its own, so the cut line takes none with it.
  await addLines(dir, "x.jsonl", [{ n: 4 }]);
  expect(await readLines(dir, "x.jsonl")).toEqual([
    { n: 1 },
    { n: 2 },
    { n: 4 },
  ]);
  await addSeen(dir, ["a", "b"]);
  await appendFile(join(dir, "seen"), "c-cut");
  await addSeen(dir, ["d"]);
  expect([...(await readSeen(dir))]).toEqual(["a", "b", "c-cut", "d"]);
});

test("readChanges gives all changes, or those that wait and the newest others, oldest first", async () => {
  await mkdir(join(dir, "changes"));
  const states: ScriptChange["state"][] = [
    "asks",
    "applied",
    "rejected",
    "applied",
    "undone",
  ];
  for (const [i, state] of states.entries()) {
    const change: ScriptChange = {
      id: `c-${i}`,
      run: i,
      file: "trigger",
      reason: "",
      diff: "",
      at: 1000 + i,
      approver: null,
      state,
      commit: null,
    };
    await writeFile(
      join(dir, "changes", `c-${i}.json`),
      JSON.stringify(change),
    );
  }
  const ids = (await readChanges(dir, 2)).map((c) => c.id);
  expect(ids).toEqual(["c-0", "c-3", "c-4"]);
  // Without others, as undo and the approver read them, all of them.
  expect((await readChanges(dir)).length).toBe(5);
});
