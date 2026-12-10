import { afterEach, beforeEach, expect, test } from "bun:test";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  outboxDir,
  ownOutbox,
  parseRequest,
  readOutbox,
  runOfAgent,
  writeRequest,
} from "./outbox.ts";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-outbox-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("a run finds its outbox in AMA_ROUTINE_OUTBOX alone, whatever the session", () => {
  expect(runOfAgent("bike-watch-r7")).toEqual({ name: "bike-watch", run: 7 });
  expect(runOfAgent("quiet-otter-k7m2x")).toBeNull();
  const outbox = outboxDir(join(dir, "bike-watch"), 7);
  expect(
    ownOutbox({
      AMA_AGENT: "bike-watch-r7",
      AMA_SESSION: "another-session",
      AMA_ROUTINE_OUTBOX: outbox,
    }),
  ).toBe(outbox);
  for (const env of [
    { AMA_AGENT: "bike-watch-r7", AMA_STATE_DIR: dir },
    { AMA_ROUTINE_OUTBOX: "runs/7/outbox" },
  ])
    expect(() => ownOutbox(env)).toThrow("$AMA_ROUTINE_OUTBOX names none");
});

test("the requests come back oldest first, and a file that breaks the rules goes", async () => {
  const box = outboxDir(dir, 3);
  await writeRequest(box, { kind: "tell", at: 2, key: "k", text: "second" });
  await writeRequest(box, {
    kind: "done",
    at: 1,
    verdict: "done",
    line: "first",
  });
  await writeFile(
    join(box, "000000000000003-abcdef01.json"),
    '{"kind":"done","at":3,"verdict":"done","line":"x","sudo":true}',
  );
  await writeFile(join(box, "notes.txt"), "not a request");
  const { requests, problems } = await readOutbox(box);
  expect(requests.map((r) => r.request.kind)).toEqual(["done", "tell"]);
  expect(problems).toEqual([
    "000000000000003-abcdef01.json: a done request has no field sudo",
  ]);
  for (const r of requests) await r.done();
  expect(await readdir(box)).toEqual(["notes.txt"]);
  // A request that the tick would not read is not written.
  await expect(
    writeRequest(box, {
      kind: "change",
      at: 4,
      file: "trigger",
      text: "x".repeat(64_000),
      reason: "r",
    }),
  ).rejects.toThrow("larger than the 64 kB");
});

test("a link, a FIFO, a socket, or a folder in place of a request is refused, without a wait or its text", async () => {
  const box = outboxDir(dir, 4);
  await mkdir(box, { recursive: true });
  const secret = join(dir, "secret.json");
  await writeFile(secret, '{"kind":"tell","at":1,"key":"k","text":"secret"}');
  await symlink(secret, join(box, "000000000000001-abcdef01.json"));
  const fifo = Bun.spawnSync([
    "mkfifo",
    join(box, "000000000000002-abcdef02.json"),
  ]);
  expect(fifo.exitCode).toBe(0);
  await mkdir(join(box, "000000000000003-abcdef03.json", "x"), {
    recursive: true,
  });
  const socket = createServer().listen(
    join(box, "000000000000004-abcdef04.json"),
  );
  await once(socket, "listening");
  try {
    const { requests, problems } = await readOutbox(box);
    expect(requests).toEqual([]);
    expect(problems).toEqual([
      "000000000000001-abcdef01.json: no plain file",
      "000000000000002-abcdef02.json: no plain file",
      "000000000000003-abcdef03.json: no plain file",
      "000000000000004-abcdef04.json: no plain file",
    ]);
  } finally {
    socket.close();
  }
  expect(await readdir(box)).toEqual([]);
  expect(await Bun.file(secret).exists()).toBe(true);

  // An outbox without rights holds no run: its requests are lost.
  await writeRequest(box, { kind: "tell", at: 1, key: "k", text: "hidden" });
  await chmod(box, 0);
  try {
    expect(await readOutbox(box)).toEqual({
      requests: [],
      problems: ["ama cannot read the outbox"],
    });
  } finally {
    await chmod(box, 0o700);
  }

  // A link in the outbox's place goes, and what it points to stays.
  const elsewhere = join(dir, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, "000000000000004-abcdef04.json"), "x");
  await rm(box, { recursive: true });
  await symlink(elsewhere, box);
  expect(await readOutbox(box)).toEqual({
    requests: [],
    problems: ["a link or a file stood in the outbox's place"],
  });
  expect(await readdir(elsewhere)).toEqual(["000000000000004-abcdef04.json"]);
  expect(await readOutbox(box)).toEqual({ requests: [], problems: [] });
});

test("each kind parses strictly, and paths stay in the routine's folder", () => {
  const error = (value: unknown) => {
    try {
      parseRequest(value);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };
  expect(
    error({ kind: "done", at: 1, verdict: "unknown", line: null }),
  ).toContain("verdict");
  expect(
    error({ kind: "done", at: 1, verdict: "quiet", line: null }),
  ).toBeNull();
  expect(error({ kind: "shell", at: 1 })).toContain("kind");
  expect(error({ kind: "tell", at: 1, key: "a b", text: "x" })).toContain(
    "key",
  );
  // A tell is one Telegram message; a verdict's line stays short.
  const tell = (text: string) => error({ kind: "tell", at: 1, key: "k", text });
  expect(tell("x".repeat(3_500))).toBeNull();
  expect(tell("x".repeat(3_501))).toBe(
    "text must be a text of at most 3500 characters",
  );
  expect(
    error({ kind: "done", at: 1, verdict: "done", line: "x".repeat(2_001) }),
  ).toBe("line must be a text of at most 2000 characters");
  expect(error({ kind: "intent", at: 1, key: "k", command: [] })).toContain(
    "command",
  );
  expect(
    error({ kind: "result", at: 1, key: "k", exit: 0, output: "ok" }),
  ).toBeNull();
  const change = (file: string, text: unknown = "#!/bin/sh\n") =>
    error({ kind: "change", at: 1, file, text, reason: "faster" });
  expect(change("trigger")).toBeNull();
  expect(change("../SANDBOX.yaml")).toContain("file");
  expect(change("/etc/passwd")).toContain("file");
  expect(change("notes/../../x")).toContain("file");
  expect(change("trigger", null)).toContain("change needs text");
});
