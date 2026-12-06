import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLines, addSeen, readLines, readSeen, withLock } from "./store.ts";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-store-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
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

test("lines that a crash cut short are skipped, and the seen-list reads back", async () => {
  await addLines(dir, "x.jsonl", [{ n: 1 }, { n: 2 }]);
  await appendFile(join(dir, "x.jsonl"), '{"n": 3');
  expect(await readLines(dir, "x.jsonl")).toEqual([{ n: 1 }, { n: 2 }]);
  expect(await readLines(dir, "x.jsonl", 1)).toEqual([{ n: 2 }]);
  await addSeen(dir, ["a", "b"]);
  expect([...(await readSeen(dir))]).toEqual(["a", "b"]);
});
