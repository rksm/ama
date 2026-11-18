// The Claude adapter against fixtures/claude/fake-claude.ts, which replays
// the lines that a real Claude Code 2.1.327 wrote in a live run. No test
// starts a real Claude.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Adapter,
  AdapterEvent,
  AdapterOptions,
  Prompt,
} from "./adapter.ts";
import { startClaude } from "./claude.ts";
import { fakeTools } from "./fixtures/tools.ts";
import { agentDir, sessionPaths, socketFile } from "./paths.ts";
import { type Conversation, readRecord } from "./record.ts";
import { type Runner, type StartParams, startRunner } from "./runner.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "claude");
const FAKE_CLAUDE = join(FIXTURES, "fake-claude.ts");
/** The conversation of the live run, and the one that its /clear started. */
const RECORDED = "2c69ba43-53f1-4683-a2dc-0dcdfbc68fd5";
const CLEARED = "37a0606e-3b34-4bde-ba0a-102d4bbc9ec0";

let root: string;
const adapters: Adapter[] = [];
const runners: Runner[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-claude-"));
});
afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.stop();
  for (const runner of runners.splice(0)) {
    runner.terminate();
    await runner.done;
  }
  await rm(root, { recursive: true });
});

/**
 * The lines of the live run in fixtures/claude/turns.jsonl, by their line
 * numbers from 1, and any extra lines.
 */
async function lines(
  ranges: [number, number][],
  ...extra: object[]
): Promise<string> {
  const all = (await readFile(join(FIXTURES, "turns.jsonl"), "utf8")).split(
    "\n",
  );
  const picked = ranges.flatMap(([from, to]) => all.slice(from - 1, to));
  const file = join(root, `lines-${crypto.randomUUID()}.jsonl`);
  await writeFile(
    file,
    [...picked, ...extra.map((line) => JSON.stringify(line))].join("\n"),
  );
  return file;
}

/** The environment of the fake Claude, which replays the lines in `file`. */
function fakeEnv(file: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: root,
    CLAUDE_CONFIG_DIR: join(root, "config"),
    FAKE_CLAUDE_LINES: file,
    FAKE_CLAUDE_LOG: join(root, "fake.log"),
  };
}

interface Started {
  adapter: Adapter;
  events: AdapterEvent[];
}

async function start(
  file: string,
  from: AdapterOptions["from"] = null,
): Promise<Started> {
  const events: AdapterEvent[] = [];
  const adapter = await startClaude({
    command: process.execPath,
    // The second stands for a profile's own argument.
    args: [FAKE_CLAUDE, "--profile-arg"],
    cwd: root,
    dir: root,
    env: fakeEnv(file),
    from,
    model: "claude-haiku-5-5",
    effort: "low",
    permissionMode: "bypassPermissions",
    onEvent: (event) => events.push(event),
    log: () => {},
  });
  adapters.push(adapter);
  return { adapter, events };
}

/** What the fake Claude got: its arguments first, then each line it read. */
async function sent(): Promise<Record<string, unknown>[]> {
  const text = await readFile(join(root, "fake.log"), "utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function args(): Promise<string[]> {
  return (await sent())[0]?.args as string[];
}

const prompts = async () => (await sent()).filter((l) => l.type === "user");

async function until<T>(
  get: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  for (let i = 0; i < 500; i++) {
    const value = await get();
    if (value !== undefined && value !== false) return value;
    await Bun.sleep(10);
  }
  throw new Error("timed out");
}

const count = (events: AdapterEvent[], type: AdapterEvent["type"]) =>
  events.filter((e) => e.type === type).length;

const text = (t: string): Prompt => ({ text: t, images: [] });

const claudeConversation = (value: string): Conversation => ({
  source: "ama:claude",
  agent: "claude",
  kind: "id",
  value,
  configDir: join(root, "config"),
});

test("a new conversation gets its ID from the adapter, before the first prompt", async () => {
  const { adapter, events } = await start(await lines([[1, 7]]));
  const id = (await args()).find((a) => a.startsWith("--session-id="));
  const value = id?.slice("--session-id=".length) as string;
  expect(value).toMatch(/^[0-9a-f-]{36}$/);
  expect(events).toEqual([
    { type: "conversation", conversation: claudeConversation(value) },
    { type: "activity", activity: "idle" },
  ]);
  // The profile's arguments come first, then the SDK's, with the record's
  // settings and a terminal's setting sources.
  const all = await args();
  expect(all[0]).toBe("--profile-arg");
  expect(all).toEqual(
    expect.arrayContaining([
      "--model=claude-haiku-5-5",
      "--effort=low",
      "--permission-mode=bypassPermissions",
      "--allow-dangerously-skip-permissions",
      "--setting-sources=user,project,local",
      "--permission-prompt-tool=stdio",
    ]),
  );
  await adapter.stop();
  expect(events.at(-1)).toEqual({ type: "exit", code: 0, signal: null });
});

test("a conversation to continue keeps its ID", async () => {
  const from = { conversation: claudeConversation(RECORDED), fork: false };
  const { events } = await start(await lines([[1, 7]]), from);
  expect(await args()).toContain(`--resume=${RECORDED}`);
  expect((await args()).some((a) => a.startsWith("--session-id"))).toBe(false);
  expect(events[0]).toEqual({
    type: "conversation",
    conversation: claudeConversation(RECORDED),
  });
});

test("a fork gets a new ID from the adapter", async () => {
  const from = { conversation: claudeConversation(RECORDED), fork: true };
  const { events } = await start(await lines([[1, 7]]), from);
  const all = await args();
  expect(all).toContain(`--resume=${RECORDED}`);
  expect(all).toContain("--fork-session");
  const id = all
    .find((a) => a.startsWith("--session-id="))
    ?.slice("--session-id=".length);
  expect(id).not.toBe(RECORDED);
  expect(events[0]).toEqual({
    type: "conversation",
    conversation: claudeConversation(id as string),
  });
});

test("a resume that Claude refuses fails the start with Claude's reason", async () => {
  const from = {
    conversation: claudeConversation("11111111-2222-4333-8444-555555555555"),
    fork: false,
  };
  expect(start(join(FIXTURES, "refused.jsonl"), from)).rejects.toThrow(
    "No conversation found with session ID: 11111111-2222-4333-8444-555555555555",
  );
});

test("each turn works from its init to its result, with the main thread's tool calls", async () => {
  const { adapter, events } = await start(await lines([[1, 22]]));
  await adapter.prompt(text("What color is this image? Answer in one word."));
  await until(() => count(events, "turn-end") === 1);
  await adapter.prompt(text("Run the shell command `sleep 8` …"));
  await until(() => count(events, "turn-end") === 2);
  expect(events.slice(2).map((e) => e.type)).toEqual([
    "activity",
    "turn-end",
    "activity",
    "call-start",
    "call-end",
    "turn-end",
  ]);
  expect(events[4]).toEqual({ type: "activity", activity: "working" });
  expect(events[5]).toEqual({
    type: "call-start",
    call: {
      tool: "Bash",
      title: "Sleep for 8 seconds in foreground",
      harnessId: "toolu_01LStWQ5SFYztyE3LAwNqNrE",
    },
  });
  // Each prompt counts as Robert's, under an ID that a rewind can name.
  for (const prompt of await prompts()) {
    expect(prompt.origin).toEqual({ kind: "human" });
    expect(prompt.uuid).toMatch(/^[0-9a-f-]{36}$/);
  }
});

test("after /clear the conversation has the new session ID", async () => {
  const from = { conversation: claudeConversation(RECORDED), fork: false };
  const { adapter, events } = await start(
    await lines([
      [1, 1],
      [56, 72],
    ]),
    from,
  );
  await adapter.prompt(text("/clear"));
  await until(() => count(events, "turn-end") === 1);
  expect(events.filter((e) => e.type === "conversation")).toEqual([
    { type: "conversation", conversation: claudeConversation(RECORDED) },
    { type: "conversation", conversation: claudeConversation(CLEARED) },
  ]);
  await adapter.prompt(text("Reply with the word ok."));
  await until(() => count(events, "turn-end") === 2);
  expect(count(events, "conversation")).toBe(2);
});

test("a prompt carries its images as base64 blocks before its text", async () => {
  const { adapter, events } = await start(await lines([[1, 7]]));
  const image = join(root, "red.png");
  await writeFile(image, new Uint8Array([1, 2, 3]));
  await adapter.prompt({ text: "What color?", images: [image] });
  await until(() => count(events, "turn-end") === 1);
  const [prompt] = await prompts();
  expect(prompt?.message).toEqual({
    role: "user",
    content: [
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "AQID" },
      },
      { type: "text", text: "What color?" },
    ],
  });
  // An image that Claude cannot take fails the prompt, and sends nothing.
  const other = join(root, "red.bmp");
  await writeFile(other, new Uint8Array([1]));
  expect(
    adapter.prompt({ text: "And this?", images: [other] }),
  ).rejects.toThrow("Claude takes no image of the type .bmp");
  expect(await prompts()).toHaveLength(1);
});

test("a steer goes into the running turn, and an interrupt ends the turn", async () => {
  const { adapter, events } = await start(await lines([[1, 35]]));
  await adapter.prompt(text("one"));
  await until(() => count(events, "turn-end") === 1);
  await adapter.prompt(text("Run the shell command `sleep 8` …"));
  await adapter.steer(text("Also say the word kiwi."));
  await until(() => count(events, "turn-end") === 2);
  await adapter.prompt(text("Run the shell command `sleep 8` …"));
  await until(() => count(events, "call-start") === 2);
  await adapter.interrupt();
  await until(() => count(events, "turn-end") === 3);
  const all = await sent();
  const steer = all.find((line) => line.priority);
  expect(steer).toMatchObject({
    priority: "next",
    origin: { kind: "human" },
    message: { content: [{ type: "text", text: "Also say the word kiwi." }] },
  });
  expect(
    all.some(
      (line) =>
        line.type === "control_request" &&
        (line.request as { subtype: string }).subtype === "interrupt",
    ),
  ).toBe(true);
});

test("a command and a skill go in as the prompt's text", async () => {
  const { adapter, events } = await start(
    await lines([
      [1, 1],
      [36, 55],
    ]),
  );
  await adapter.prompt(text("/say-ok"));
  await until(() => count(events, "turn-end") === 1);
  await adapter.prompt(text("/compact"));
  await until(() => count(events, "turn-end") === 2);
  expect((await prompts()).map((p) => p.message)).toEqual([
    { role: "user", content: [{ type: "text", text: "/say-ok" }] },
    { role: "user", content: [{ type: "text", text: "/compact" }] },
  ]);
});

test("a stop during a turn interrupts the turn, then ends Claude's input", async () => {
  const { adapter, events } = await start(await lines([[1, 35]]));
  await adapter.prompt(text("one"));
  await adapter.prompt(text("two"));
  await until(() => count(events, "turn-end") === 2);
  await adapter.prompt(text("three"));
  await until(() => count(events, "call-start") === 2);
  await adapter.stop();
  const requests = (await sent()).filter((l) => l.type === "control_request");
  expect(
    requests.map((r) => (r.request as { subtype: string }).subtype),
  ).toEqual(["initialize", "interrupt"]);
  // The SDK passes on no message after the stop, so the turn's end goes
  // unseen: the runner has closed the agent by then.
  expect(events.at(-1)).toEqual({ type: "exit", code: 0, signal: null });
});

test("a Claude that dies reports its signal after its last message, and takes no prompt", async () => {
  const { adapter, events } = await start(
    await lines([[1, 7]], { type: "fake_exit", signal: "SIGKILL" }),
  );
  await adapter.prompt(text("one"));
  await until(() => events.some((e) => e.type === "exit"));
  expect(events.slice(-2)).toEqual([
    { type: "turn-end" },
    { type: "exit", code: null, signal: "SIGKILL" },
  ]);
  // The runner then keeps the prompt in the queue.
  expect(adapter.prompt(text("two"))).rejects.toThrow("Claude has ended");
});

test("the runner keeps a Claude agent's conversation and turns in its record", async () => {
  const session = `ama-test-${process.pid}-1`;
  const env = {
    PATH: await fakeTools(root, {}),
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
    HOME: root,
  };
  const paths = sessionPaths(session, env);
  const dir = agentDir(paths, "c1");
  await mkdir(dir, { recursive: true });
  const params: StartParams = {
    harness: "claude",
    profile: {
      name: "claude",
      command: process.execPath,
      args: [FAKE_CLAUDE],
      env: fakeEnv(await lines([[1, 7]])),
    },
    cwd: root,
    name: "claude agent",
    workspace: { id: "w1", name: "tests", folder: root },
    parent: null,
    model: "claude-haiku-5-5",
    effort: "low",
    permissionMode: "bypassPermissions",
    from: null,
  };
  await writeFile(join(dir, "start.json"), JSON.stringify(params));
  runners.push(await startRunner("c1", session, env));
  const idle = await until(async () => {
    const record = await readRecord(dir);
    return record?.activity === "idle" ? record : undefined;
  });
  expect(idle.conversation).toMatchObject({
    agent: "claude",
    configDir: join(root, "config"),
  });
  const reply = await new Promise<string>((resolve, reject) => {
    let answer = "";
    const conn = createConnection(socketFile(paths, "c1"));
    conn.setEncoding("utf8");
    conn.on("connect", () =>
      conn.end(
        `${JSON.stringify({ type: "prompt", id: "p1", at: Date.now(), text: "one" })}\n`,
      ),
    );
    conn.on("data", (chunk) => {
      answer += chunk;
    });
    conn.on("end", () => resolve(answer));
    conn.on("error", reject);
  });
  expect(JSON.parse(reply)).toEqual({ ok: true });
  await until(async () => {
    const record = await readRecord(dir);
    return record?.turns === 1 && record.activity === "idle";
  });
});
