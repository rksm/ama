import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ActionLine,
  foldActions,
  markAction,
  once,
  takeAction,
  unknownOfRun,
  writeActionsView,
} from "./once.ts";
import { outboxDir, readOutbox } from "./outbox.ts";
import { routineStateDir } from "./store.ts";

let dir = "";
let env: Record<string, string> = {};
let state = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-once-"));
  env = {
    PATH: process.env.PATH ?? "",
    AMA_STATE_DIR: dir,
    AMA_SESSION: `ama-test-${process.pid}-1`,
    AMA_AGENT: "mailer-r1",
  };
  state = routineStateDir(env.AMA_SESSION as string, "mailer", env);
  env.AMA_ROUTINE_OUTBOX = outboxDir(state, 1);
  await mkdir(outboxDir(state, 1), { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** What the tick does with the outbox: takes each intent and result, and removes its file. */
async function tick(run = 1): Promise<void> {
  const { requests } = await readOutbox(outboxDir(state, run));
  for (const { request, done } of requests) {
    if (request.kind === "intent" || request.kind === "result")
      await takeAction(state, run, request);
    await done();
  }
}

test("the actions by key: the first intent holds, a result ends it, and not-done frees the key", () => {
  const intent = (key: string, run: number): ActionLine => ({
    kind: "intent",
    at: run,
    key,
    command: ["send"],
    run,
  });
  const actions = foldActions([
    intent("a", 1),
    { kind: "result", at: 2, key: "a", exit: 0, output: "sent", run: 1 },
    intent("a", 2),
    intent("b", 2),
    intent("c", 3),
    { kind: "mark", at: 4, key: "b", marked: "done" },
    { kind: "mark", at: 5, key: "c", marked: "not-done" },
  ]);
  expect(actions.a).toMatchObject({
    run: 1,
    result: { endedAt: 2, exit: 0, output: "sent" },
  });
  expect(actions.b).toMatchObject({ run: 2, result: null, marked: "done" });
  expect(actions.c).toBeUndefined();
});

test("once runs a key's command once, also across the tick and later runs", async () => {
  const count = join(dir, "count");
  const send = ["sh", "-c", `echo sent >> ${count}; echo out; exit 4`];
  expect(await once("mail-1", send, env)).toBe(4);
  // Before the tick took the files, and after.
  expect(await once("mail-1", send, env)).toBe(4);
  await tick();
  expect(await once("mail-1", send, env)).toBe(4);
  // A later run reads the routine's actions from its own outbox.
  await mkdir(outboxDir(state, 2), { recursive: true });
  await writeActionsView(state, 2);
  const later = {
    ...env,
    AMA_AGENT: "mailer-r2",
    AMA_ROUTINE_OUTBOX: outboxDir(state, 2),
  };
  expect(await once("mail-1", send, later)).toBe(4);
  expect(await Bun.file(count).text()).toBe("sent\n");
  expect(await unknownOfRun(state, 1)).toEqual([]);
  // A key that names a property of every object is a key as any other.
  expect(await once("constructor", ["true"], env)).toBe(0);
});

test("a key with an intent and no result runs nothing, and its run is unknown until Robert marks it", async () => {
  const count = join(dir, "count");
  const send = ["sh", "-c", `echo sent >> ${count}`];
  // A crash cut run 1's action after its intent.
  await takeAction(state, 1, {
    kind: "intent",
    at: 1,
    key: "mail-2",
    command: send,
  });
  await mkdir(outboxDir(state, 2), { recursive: true });
  await writeActionsView(state, 2);
  const run2 = {
    ...env,
    AMA_AGENT: "mailer-r2",
    AMA_ROUTINE_OUTBOX: outboxDir(state, 2),
  };
  expect(await once("mail-2", send, run2)).toBe(3);
  await tick(2);
  expect(await Bun.file(count).exists()).toBe(false);
  expect((await unknownOfRun(state, 2)).map((a) => a.key)).toEqual(["mail-2"]);
  await markAction(state, "mail-2", "not-done");
  expect(await unknownOfRun(state, 2)).toEqual([]);
  await writeActionsView(state, 2);
  expect(await once("mail-2", send, run2)).toBe(0);
  expect(await Bun.file(count).text()).toBe("sent\n");
  await expect(markAction(state, "mail-2", "done")).rejects.toThrow(
    "no action mail-2 waits",
  );
  expect(await readdir(outboxDir(state, 2))).toContain("actions.json");
});
