import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRecord,
  PROTO,
  readRecord,
  restartReason,
  shareable,
  writeRecord,
  writeWhole,
} from "./record.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-record-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true });
});

function newRecord(): AgentRecord {
  return {
    proto: PROTO,
    rev: 0,
    id: "a1",
    session: "ama-test-1-1",
    harness: "fake",
    profile: { name: "fake", command: "fake", args: ["-v"], env: { K: "v" } },
    cwd: "/tmp",
    name: "a test",
    workspace: { id: "w1", name: "tests", folder: "/tmp" },
    parent: null,
    createdAt: 1795000000000,
    model: null,
    effort: null,
    permissionMode: "default",
    conversation: null,
    activity: "starting",
    requests: [],
    turns: 0,
    readTurns: 0,
    seq: 0,
    queue: [{ id: "p1", text: "hi", images: [], held: false }],
    handled: [],
    context: null,
    notes: [],
    run: null,
    closed: null,
  };
}

test("a written record reads back, with the next rev", async () => {
  const record = newRecord();
  await writeRecord(dir, record);
  await writeRecord(dir, record);
  expect(record.rev).toBe(2);
  expect(await readRecord(dir)).toEqual(record);
  expect(await readdir(dir)).toEqual(["agent.json"]);
});

test("a folder without a record is an agent that still starts", async () => {
  expect(await readRecord(dir)).toBeNull();
});

test("a record from a newer version reads, and its new fields stay unread", async () => {
  const record = await readRecord(
    join(import.meta.dir, "fixtures/record-newer"),
  );
  expect(record?.proto).toBe(2);
  expect(record?.conversation?.value).toBe(
    "0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10",
  );
  expect(record?.turns).toBe(3);
});

test("a record that a reader cannot use says why", async () => {
  const file = join(dir, "agent.json");
  await writeFile(file, '{"proto": 1,');
  await expect(readRecord(dir)).rejects.toThrow("is no JSON");
  await writeFile(file, "[]");
  await expect(readRecord(dir)).rejects.toThrow("holds no object");
  await writeFile(
    file,
    JSON.stringify({
      ...newRecord(),
      activity: "asleep",
      profile: { name: "fake", command: "fake", args: [1], env: {} },
      closed: undefined,
    }),
  );
  await expect(readRecord(dir)).rejects.toThrow(
    "has bad fields: profile, activity, closed",
  );
});

test("a record reads with and without its MCP issues, and a malformed issue says so", async () => {
  const file = join(dir, "agent.json");
  // A record of an older runner has none.
  await writeFile(file, JSON.stringify(newRecord()));
  expect((await readRecord(dir))?.mcpIssues).toBeUndefined();
  const mcpIssues = [
    { name: "linear", status: "needs-auth" },
    { name: "docs", status: "failed", error: "ECONNREFUSED" },
  ] as const;
  const record = { ...newRecord(), mcpIssues: [...mcpIssues] };
  await writeRecord(dir, record);
  expect(await readRecord(dir)).toEqual(record);
  expect(shareable(record).mcpIssues).toEqual([...mcpIssues]);
  for (const bad of [
    {},
    [{ name: "x", status: "connected" }],
    [{ name: "x", status: "failed", error: 1 }],
    [{ status: "failed" }],
  ]) {
    await writeFile(file, JSON.stringify({ ...newRecord(), mcpIssues: bad }));
    await expect(readRecord(dir)).rejects.toThrow("has bad fields: mcpIssues");
  }
});

test("writes of one file at the same time each land whole", async () => {
  const file = join(dir, "w1.json");
  const texts = Array.from({ length: 20 }, (_, i) => "x".repeat(i * 1000));
  await Promise.all(texts.map((text) => writeWhole(file, { text })));
  const { text } = JSON.parse(await readFile(file, "utf8"));
  expect(texts).toContain(text);
  expect(await readdir(dir)).toEqual(["w1.json"]);
});

test("an open agent needs a Restart when its runner has no holder, or says why", () => {
  const run = { pid: 1, version: "v", startedAt: 0, bootId: "b" };
  const holder = { pid: 2, proto: 1, version: "v", startedAt: 0 };
  const open = { ...newRecord(), activity: "idle" as const };
  expect(restartReason({ ...open, run })).toBe(
    "its runner has no holder, so no code change reaches it",
  );
  expect(restartReason({ ...open, run: { ...run, holder } })).toBeNull();
  expect(
    restartReason({ ...open, run: { ...run, holder }, needsRestart: "why" }),
  ).toBe("why");
  const closed = {
    at: 1,
    by: "request" as const,
    reason: "",
    turn: false,
    call: null,
  };
  expect(restartReason({ ...open, run, closed })).toBeNull();
});

test("a conversation's marker and earlier stints read back, and malformed ones say so", async () => {
  const conversation = {
    source: "claude",
    agent: "claude",
    kind: "id" as const,
    value: "0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10",
    configDir: "/home/u/.claude",
  };
  const stint = {
    conversation: { ...conversation, agent: "codex", source: "codex" },
    marker: null,
    start: 0,
    end: 4096,
    profile: "codex",
    model: "gpt-6.2-sol",
    switchedAt: 1795000000000,
  };
  const record = {
    ...newRecord(),
    conversation: {
      ...conversation,
      marker: "hs-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10",
      earlier: [stint],
    },
  };
  await writeRecord(dir, record);
  expect(await readRecord(dir)).toEqual(record);

  const bad = [
    { marker: 7 },
    { marker: "" },
    { marker: "hs" },
    { earlier: [{ ...stint, marker: "hs-1" }] },
    { earlier: {} },
    { earlier: [{ ...stint, end: -1 }] },
    { earlier: [{ ...stint, start: 5000 }] },
    { earlier: [{ ...stint, marker: undefined }] },
    // A stint has no chain of its own.
    { earlier: [{ ...stint, conversation: { ...conversation, earlier: [] } }] },
  ];
  for (const fields of bad) {
    await writeFile(
      join(dir, "agent.json"),
      JSON.stringify({
        ...newRecord(),
        conversation: { ...conversation, ...fields },
      }),
    );
    await expect(readRecord(dir)).rejects.toThrow(
      "has bad fields: conversation",
    );
  }
  // Malformed pending rewind is rejected too.
  for (const rewind of [
    { prompt: 2, bytes: 10 },
    { prompt: "2", bytes: "bad" },
    { prompt: "2", bytes: -1 },
  ]) {
    await writeFile(
      join(dir, "agent.json"),
      JSON.stringify({
        ...newRecord(),
        conversation: { ...conversation, rewind },
      }),
    );
    await expect(readRecord(dir)).rejects.toThrow(
      "has bad fields: conversation",
    );
  }
});

test("a record reads with and without its session cost, and a malformed cost says so", async () => {
  const withCost = {
    ...newRecord(),
    cost: {
      usd: 0.042,
      input: 1200,
      cacheRead: 800,
      cacheWrite: 0,
      output: 150,
    },
  };
  await writeRecord(dir, withCost);
  expect(await readRecord(dir)).toEqual(withCost);

  for (const bad of [
    { usd: -1, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    { usd: 0.1, input: 1.5, cacheRead: 0, cacheWrite: 0, output: 0 },
    { usd: "0.1", input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    null,
  ]) {
    await writeFile(
      join(dir, "agent.json"),
      JSON.stringify({ ...newRecord(), cost: bad }),
    );
    await expect(readRecord(dir)).rejects.toThrow("has bad fields: cost");
  }
});

test("a record reads with and without its last model call, and a malformed one says so", async () => {
  for (const life of [3600, null]) {
    const withCache = {
      ...newRecord(),
      cache: { at: 1_795_000_000_000, prompt: 243_000, read: 241_000, life },
    };
    await writeRecord(dir, withCache);
    expect(await readRecord(dir)).toEqual(withCache);
  }

  for (const bad of [
    { at: 1, prompt: 10, read: 5 },
    { at: 1, prompt: -1, read: 0, life: null },
    { at: 1, prompt: 10, read: 5, life: "1h" },
    null,
  ]) {
    await writeFile(
      join(dir, "agent.json"),
      JSON.stringify({ ...newRecord(), cache: bad }),
    );
    await expect(readRecord(dir)).rejects.toThrow("has bad fields: cache");
  }
});

test("a record reads with and without keepWarm, and rejects malformed values", async () => {
  for (const keepWarm of [
    { until: 1_795_003_600_000, pings: 0 },
    { until: 1_795_003_600_000, pings: 2, lastAt: 1_795_003_300_000 },
  ]) {
    const withKeepWarm = { ...newRecord(), keepWarm };
    await writeRecord(dir, withKeepWarm);
    expect(await readRecord(dir)).toEqual(withKeepWarm);
  }

  for (const bad of [
    { until: 1 },
    { until: 1, pings: -1 },
    { until: "2h", pings: 0 },
    { until: 1, pings: 0, lastAt: "now" },
    null,
  ]) {
    await writeFile(
      join(dir, "agent.json"),
      JSON.stringify({ ...newRecord(), keepWarm: bad }),
    );
    await expect(readRecord(dir)).rejects.toThrow("has bad fields: keepWarm");
  }
});
