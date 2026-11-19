// The holder: its relay of the harness's lines, and how it starts the logic
// again. The logic here is a stand-in (fixtures/holder-logic.ts), and the
// harness is cat or sleep.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHolder, HOLDER_PROTO, hold, type ToLogic } from "./holder.ts";
import { agentDir, sessionPaths } from "./paths.ts";

const LOGIC = new URL("fixtures/holder-logic.ts", import.meta.url).pathname;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-holder-"));
});
afterEach(async () => {
  await rm(root, { recursive: true });
});

const info = {
  pid: process.pid,
  proto: HOLDER_PROTO,
  version: "test",
  startedAt: 0,
};

/** Waits until the list holds a message that fits. */
async function until(
  got: ToLogic[],
  fits: (m: ToLogic) => boolean,
): Promise<ToLogic> {
  for (let i = 0; i < 300; i++) {
    const found = got.find(fits);
    if (found) return found;
    await Bun.sleep(10);
  }
  throw new Error(`no such message in ${JSON.stringify(got)}`);
}

test("the holder keeps the harness's lines while no logic is attached", async () => {
  const holder = createHolder(info);
  const first: ToLogic[] = [];
  holder.attach((m) => first.push(m), null);
  expect(first).toEqual([
    { type: "hello", holder: info, harness: null, fallback: null },
  ]);
  const cat = Bun.which("cat") as string;
  const spec = { argv: [cat], cwd: root, env: {}, fixed: [cat] };
  holder.receive({ type: "spawn", spec });
  holder.receive({ type: "in", line: "one" });
  await until(first, (m) => m.type === "out" && m.line === "one");

  // The logic leaves: cat's answer waits, with the time it came.
  holder.receive({ type: "detach" });
  expect(first.at(-1)).toEqual({ type: "detached" });
  holder.receive({ type: "in", line: "two" });
  await Bun.sleep(100);
  const second: ToLogic[] = [];
  const attached = Date.now();
  holder.attach((m) => second.push(m), "a reason");
  const [hello, waited] = second;
  expect(hello).toMatchObject({
    type: "hello",
    harness: { spec, exit: null },
    fallback: "a reason",
  });
  expect(waited).toMatchObject({ type: "out", line: "two" });
  expect((waited as { at: number }).at).toBeLessThan(attached - 50);

  // An end of its stdin ends cat, and the exit reaches the logic.
  holder.receive({ type: "end" });
  expect(await until(second, (m) => m.type === "exit")).toEqual({
    type: "exit",
    code: 0,
    signal: null,
  });
});

test("the lines of a logic that never said ready go to the next one", async () => {
  const holder = createHolder(info);
  const cat = Bun.which("cat") as string;
  holder.attach(() => {}, null);
  holder.receive({
    type: "spawn",
    spec: { argv: [cat], cwd: root, env: {}, fixed: [] },
  });
  holder.receive({ type: "ready" });
  holder.detach();
  holder.receive({ type: "in", line: "one" });
  await Bun.sleep(100);
  // This logic gets the line, and dies before it says ready.
  const failed: ToLogic[] = [];
  holder.attach((m) => failed.push(m), null);
  holder.receive({ type: "in", line: "two" });
  await until(failed, (m) => m.type === "out" && m.line === "two");
  holder.detach();
  const next: ToLogic[] = [];
  holder.attach((m) => next.push(m), "it failed");
  expect(next.slice(1).map((m) => m.type === "out" && m.line)).toEqual([
    "one",
    "two",
  ]);
  await holder.end();
});

/** Runs a holder whose logic is the stand-in, under the names that `next` gives in turn. */
async function holdWith(next: string[][]): Promise<number> {
  const env = {
    PATH: process.env.PATH ?? "",
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
  };
  const session = `ama-test-${process.pid}-1`;
  await mkdir(agentDir(sessionPaths(session, env), "a1"), { recursive: true });
  let call = 0;
  return hold("a1", session, env, () => {
    const words = next[Math.min(call++, next.length - 1)] as string[];
    return [process.execPath, LOGIC, root, ...words];
  });
}

const helloOf = async (file: string) =>
  JSON.parse(await readFile(join(root, `${file}.json`), "utf8"));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a logic that does not start gives way to the code that ran before", async () => {
  // a starts the harness and ends, b breaks, and the holder goes back to a.
  // Then c, the code of the next start, closes the agent.
  const ended = holdWith([["a"], ["b", "broken"], ["c"]]);
  for (
    let i = 0;
    i < 300 && !(await Bun.file(join(root, "a-2.json")).exists());
    i++
  ) {
    await Bun.sleep(20);
  }
  await writeFile(join(root, "stop"), "");
  expect(await ended).toBe(0);
  expect((await helloOf("a-1")).harness).toBeNull();
  const back = await helloOf("a-2");
  expect(back.fallback).toBe(
    "the new logic did not start: it exited with code 1",
  );
  const harness = back.harness.pid;
  expect((await helloOf("c-1")).harness.pid).toBe(harness);
  expect((await helloOf("c-1")).fallback).toBeNull();
  // The agent closed, so the holder ended the harness.
  expect(alive(harness)).toBe(false);
}, 20_000);

test("a holder whose logic and the code before both fail ends the agent", async () => {
  // As with the package's build: the code that ran before is the same code.
  expect(await holdWith([["a", "once"]])).toBe(1);
  const harness = (await helloOf("a-2")).harness.pid;
  expect((await helloOf("a-3")).fallback).toBe(
    "the new logic did not start: it exited with code 1",
  );
  expect(alive(harness)).toBe(false);
}, 20_000);
