// The Claude adapter against fixtures/claude/fake-claude.ts, which replays
// the lines that a real Claude Code 2.1.327 wrote in a live run, and 2.1.329
// in stream.jsonl. No test starts a real Claude.

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeProject } from "../conversation/claude-writer.ts";
import { markerText } from "../conversation/marker.ts";
import type {
  Adapter,
  AdapterEvent,
  AdapterOptions,
  History,
  Prompt,
} from "./adapter.ts";
import { keptFile, startClaude } from "./claude.ts";
import { fakeTools } from "./fixtures/tools.ts";
import { holderHere } from "./held.ts";
import type { HarnessSpec } from "./holder.ts";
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
function lines(ranges: [number, number][], ...extra: object[]) {
  return recorded("turns", ranges, ...extra);
}

/** The lines of a live run in fixtures/claude/<name>.jsonl, as for lines(). */
async function recorded(
  name: string,
  ranges: [number, number][],
  ...extra: object[]
): Promise<string> {
  const all = (await readFile(join(FIXTURES, `${name}.jsonl`), "utf8")).split(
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
  permissionMode = "bypassPermissions",
  holding: Partial<AdapterOptions> = {},
): Promise<Started> {
  const events: AdapterEvent[] = [];
  const adapter = await startClaude({
    spawn: holderHere().link().spawn,
    attach: null,
    ...holding,
    command: process.execPath,
    // The second stands for a profile's own argument.
    args: [FAKE_CLAUDE, "--profile-arg"],
    cwd: root,
    dir: root,
    env: { ...fakeEnv(file), ...holding.env },
    from,
    model: "claude-haiku-5-5",
    effort: "low",
    permissionMode,
    onEvent: (event) => events.push(event),
    log: () => {},
  });
  adapters.push(adapter);
  return { adapter, events };
}

/**
 * What the fake Claude got: its arguments first, then each line it read. The
 * fake may still be appending a line, so the text after the last newline is
 * left out.
 */
async function sent(): Promise<Record<string, unknown>[]> {
  const text = await readFile(join(root, "fake.log"), "utf8");
  return text
    .split("\n")
    .slice(0, -1)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function args(): Promise<string[]> {
  return (await sent())[0]?.args as string[];
}

/** The arguments of each start of Claude. */
const starts = async () =>
  (await sent()).filter((l) => l.args).map((l) => l.args as string[]);

const prompts = async () => (await sent()).filter((l) => l.type === "user");

/**
 * What the adapter asked Claude to do, in order: its requests without the
 * start's own and without the reads of Claude's state.
 */
const requested = async () =>
  (await sent())
    .filter((l) => l.type === "control_request")
    .map((l) => l.request)
    .filter(
      (r) =>
        ![
          "initialize",
          "get_context_usage",
          "get_settings",
          "mcp_status",
        ].includes((r as { subtype: string }).subtype),
    );

/** The adapter's answers to Claude's requests, in order. */
const answered = async () =>
  (await sent())
    .filter((l) => l.type === "control_response")
    .map((l) => (l.response as { response: unknown }).response);

/** The request that the events name last. */
function lastRequest(events: AdapterEvent[]) {
  const event = events.findLast((e) => e.type === "request");
  return event?.type === "request" ? event.request : undefined;
}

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
  // The read of the MCP servers at the start reports at its own time.
  expect(events.filter((e) => e.type !== "mcp-issues")).toEqual([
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

test("a routine's guard reaches Claude: its sandbox and settings over every settings file, and its limits", async () => {
  const guard = {
    sandbox: { enabled: true, network: { allowedDomains: ["a.com"] } },
    settings: { permissions: { deny: ["Edit(//x/watch)"] } },
    maxTurns: 3,
    maxBudgetUsd: 0.5,
  };
  const { adapter } = await start(await lines([[1, 7]]), null, "acceptEdits", {
    guard,
    env: {
      GEMINI_API_KEY: "k",
      ANTHROPIC_AUTH_TOKEN: "t",
      LC_TIME: "C",
      AMA_SESSION: "s",
      AMA_ROUTINE_OUTBOX: "/state/routines/r/runs/1/outbox",
      AMA_ROUTINE_FOLDER: "/repo/r",
      __HM_SESS_VARS_SOURCED: "1",
    },
  });
  const all = await args();
  // No settings file and no MCP server, so no hook, rule, or server of the
  // folder or of the profile's config folder.
  expect(all).toEqual(
    expect.arrayContaining([
      "--setting-sources=",
      "--strict-mcp-config",
      "--max-turns=3",
      "--max-budget-usd=0.5",
    ]),
  );
  const settings = JSON.parse(all[all.indexOf("--settings") + 1] as string);
  const { credentials, ...sandbox } = settings.sandbox;
  expect({ ...settings, sandbox }).toEqual({
    ...guard.settings,
    // The SDK adds failIfUnavailable to an enabled sandbox.
    sandbox: { ...guard.sandbox, failIfUnavailable: true },
  });
  // Commands see no key of the environment, but a shell's own variables,
  // ama's session, the run's outbox and folder, and the mark that keeps the shell from
  // setting another session.
  const hidden = credentials.envVars.map((v: { name: string }) => v.name);
  expect(hidden).toEqual(
    expect.arrayContaining(["GEMINI_API_KEY", "ANTHROPIC_AUTH_TOKEN"]),
  );
  for (const name of [
    "LC_TIME",
    "AMA_SESSION",
    "AMA_ROUTINE_OUTBOX",
    "AMA_ROUTINE_FOLDER",
    "__HM_SESS_VARS_SOURCED",
  ]) {
    expect(hidden).not.toContain(name);
  }
  await adapter.stop();
});

test("a guard outside the sandbox leaves the settings files and limits only the dollars", async () => {
  const guard = {
    sandbox: null,
    settings: null,
    maxTurns: null,
    maxBudgetUsd: 2,
  };
  const { adapter } = await start(await lines([[1, 7]]), null, "acceptEdits", {
    guard,
  });
  const all = await args();
  expect(all).toEqual(
    expect.arrayContaining([
      "--setting-sources=user,project,local",
      "--max-budget-usd=2",
    ]),
  );
  expect(all).not.toContain("--strict-mcp-config");
  expect(all.some((arg) => arg.startsWith("--max-turns"))).toBe(false);
  await adapter.stop();
});

test("a turn that a limit ended leaves a note", async () => {
  const all = (await readFile(join(FIXTURES, "turns.jsonl"), "utf8")).split(
    "\n",
  );
  for (const { subtype, note } of [
    {
      subtype: "error_max_turns",
      note: "Claude stopped the turn at its limit of turns",
    },
    {
      subtype: "error_max_budget_usd",
      note: "Claude stopped at its budget of dollars, and takes no more turns until it starts again",
    },
  ]) {
    const result = {
      ...JSON.parse(all[6] as string),
      subtype,
      is_error: true,
      errors: ["the limit"],
    };
    const { adapter, events } = await start(await lines([[1, 6]], result));
    await adapter.prompt(text("What color is this image? Answer in one word."));
    await until(() => count(events, "turn-end") === 1);
    expect(events).toContainEqual({ type: "note", text: note });
    await adapter.stop();
  }
});

test("a start in bypassPermissions keeps canUseTool, without the SDK's warning that it never runs", async () => {
  // Claude asks AskUserQuestion through canUseTool in that mode, and
  // permissions and ExitPlanMode after a switch of mode (E2).
  const emitWarning = spyOn(process, "emitWarning").mockImplementation(
    () => {},
  );
  try {
    const { adapter } = await start(await lines([[1, 7]]));
    expect(await args()).toEqual(
      expect.arrayContaining([
        "--permission-mode=bypassPermissions",
        "--permission-prompt-tool=stdio",
      ]),
    );
    expect(
      emitWarning.mock.calls.map(
        (call) => (call[1] as { code?: string })?.code,
      ),
    ).not.toContain("CLAUDE_SDK_CAN_USE_TOOL_SHADOWED");
    // The swap ended with the query's start.
    expect(process.emitWarning as unknown).toBe(emitWarning);
    await adapter.stop();
  } finally {
    emitWarning.mockRestore();
  }
});

test("a new agent names its model, its effort, and its context before the first prompt", async () => {
  // Recorded Claude SDK answers without a prompt, cut to the fields that
  // the adapter reads.
  const answer = (response: object) => ({
    type: "control_response",
    response: { subtype: "success", request_id: "recorded", response },
  });
  const events: AdapterEvent[] = [];
  const adapter = await startClaude({
    spawn: holderHere().link().spawn,
    attach: null,
    command: process.execPath,
    args: [FAKE_CLAUDE],
    cwd: root,
    dir: root,
    env: fakeEnv(
      await recorded(
        "turns",
        [[1, 1]],
        answer({ totalTokens: 13917, maxTokens: 1000000 }),
        answer({ applied: { model: "claude-haiku-5-5", effort: "medium" } }),
      ),
    ),
    from: null,
    // As a start that names no model: the profile's own.
    model: null,
    effort: null,
    permissionMode: "bypassPermissions",
    onEvent: (event) => events.push(event),
    log: () => {},
  });
  adapters.push(adapter);
  await until(
    () => count(events, "context") === 1 && count(events, "settings"),
  );
  expect(events).toContainEqual({
    type: "settings",
    settings: { model: "claude-haiku-5-5", effort: "medium" },
  });
  expect(events).toContainEqual({
    type: "context",
    tokens: 13917,
    window: 1000000,
  });
  expect(await prompts()).toEqual([]);
});

/** Puts an empty transcript of the conversation into the fake config folder. */
async function written(id: string) {
  const folder = join(root, "config", "projects", "-tmp-project");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${id}.jsonl`), "");
}

test("a conversation to continue keeps its ID", async () => {
  await written(RECORDED);
  const from = { conversation: claudeConversation(RECORDED), fork: false };
  const specs: HarnessSpec[] = [];
  const link = holderHere().link();
  const { events } = await start(await lines([[1, 7]]), from, undefined, {
    spawn: (spec) => {
      specs.push(spec);
      return link.spawn(spec);
    },
  });
  expect(specs[0]?.env).not.toHaveProperty("CLAUDE_CODE_EXTRA_METADATA");
  expect(specs[0]?.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe("1h");
  expect(await args()).toContain(`--resume=${RECORDED}`);
  expect((await args()).some((a) => a.startsWith("--session-id"))).toBe(false);
  expect(events[0]).toEqual({
    type: "conversation",
    conversation: claudeConversation(RECORDED),
  });
});

test("a start drops a compact window from a stint of another harness, since Claude starts on its own", async () => {
  const { events } = await start(await lines([[1, 7]]), null, undefined, {
    compactWindow: 300_000,
  });
  expect(events).toContainEqual({
    type: "settings",
    settings: { compactWindow: null },
  });
  // Nor does Claude get the window at its start, which would block /autocompact.
  expect((await args()).join(" ")).not.toContain("autoCompactWindow");
});

test("the prompt cache's lifetime is the profile's own, when it names one", async () => {
  const specs: HarnessSpec[] = [];
  const link = holderHere().link();
  await start(await lines([[1, 7]]), null, undefined, {
    env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" },
    spawn: (spec) => {
      specs.push(spec);
      return link.spawn(spec);
    },
  });
  expect(specs[0]?.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe("5m");
});

// Claude writes the transcript only with the first prompt, and refuses to
// resume a conversation without one (live check, 2026-11-18).
test("a conversation without a transcript yet starts again under its ID", async () => {
  const from = { conversation: claudeConversation(RECORDED), fork: false };
  const { events } = await start(await lines([[1, 7]]), from);
  expect(await args()).toContain(`--session-id=${RECORDED}`);
  expect((await args()).some((a) => a.startsWith("--resume"))).toBe(false);
  expect(events[0]).toEqual({
    type: "conversation",
    conversation: claudeConversation(RECORDED),
  });
});

test("a fork goes on in a copy of the whole conversation under a new ID, and names its parent's session to a proxy", async () => {
  const folder = join(root, "config", "projects", "-tmp-project");
  await mkdir(folder, { recursive: true });
  // The source's last line is still being written.
  const done = '{"type":"user","uuid":"u1"}\n';
  await writeFile(join(folder, `${RECORDED}.jsonl`), `${done}{"type":"assis`);
  const from = { conversation: claudeConversation(RECORDED), fork: true };
  const specs: HarnessSpec[] = [];
  const link = holderHere().link();
  const { events } = await start(await lines([[1, 7]]), from, undefined, {
    spawn: (spec) => {
      specs.push(spec);
      return link.spawn(spec);
    },
  });
  expect(specs[0]?.env.CLAUDE_CODE_EXTRA_METADATA).toBe(
    JSON.stringify({ parent_session_id: RECORDED }),
  );
  const all = await args();
  expect(all).not.toContain("--fork-session");
  const id = all
    .find((a) => a.startsWith("--resume="))
    ?.slice("--resume=".length);
  expect(id).not.toBe(RECORDED);
  // The copy is there before the first prompt, so the page shows it.
  expect(await readFile(join(folder, `${id}.jsonl`), "utf8")).toBe(done);
  expect(events[0]).toEqual({
    type: "conversation",
    conversation: claudeConversation(id as string),
  });
});

test("a resume that Claude refuses fails the start with Claude's reason", async () => {
  await written("11111111-2222-4333-8444-555555555555");
  const from = {
    conversation: claudeConversation("11111111-2222-4333-8444-555555555555"),
    fork: false,
  };
  expect(start(join(FIXTURES, "refused.jsonl"), from)).rejects.toThrow(
    "No conversation found with session ID: 11111111-2222-4333-8444-555555555555",
  );
});

test("a message that the adapter cannot read is logged and skipped", async () => {
  const all = (await readFile(join(FIXTURES, "turns.jsonl"), "utf8")).split(
    "\n",
  );
  // An assistant message without its content, after the turn's init.
  const odd = {
    type: "assistant",
    message: { role: "assistant" },
    parent_tool_use_id: null,
    session_id: RECORDED,
  };
  const file = join(root, "odd.jsonl");
  await writeFile(
    file,
    [...all.slice(0, 5), JSON.stringify(odd), ...all.slice(5, 7)].join("\n"),
  );
  const logs: string[] = [];
  const events: AdapterEvent[] = [];
  const adapter = await startClaude({
    spawn: holderHere().link().spawn,
    attach: null,
    command: process.execPath,
    args: [FAKE_CLAUDE],
    cwd: root,
    dir: root,
    env: fakeEnv(file),
    from: null,
    model: "claude-haiku-5-5",
    effort: "low",
    permissionMode: "bypassPermissions",
    onEvent: (event) => events.push(event),
    log: (line) => logs.push(line),
  });
  adapters.push(adapter);
  await adapter.prompt(text("What color is this image? Answer in one word."));
  await until(() => count(events, "turn-end") === 1);
  expect(count(events, "exit")).toBe(0);
  expect(logs.some((l) => l.startsWith("claude: cannot read"))).toBe(true);
});

test("each turn works from its init to its result, with the main thread's tool calls", async () => {
  const { adapter, events } = await start(await lines([[1, 22]]));
  await adapter.prompt(text("What color is this image? Answer in one word."));
  await until(() => count(events, "turn-end") === 1);
  await adapter.prompt(text("Run the shell command `sleep 8` …"));
  await until(() => count(events, "turn-end") === 2);
  // The read of the MCP servers at the start reports at its own time.
  const turns = events.filter((e) => e.type !== "mcp-issues");
  expect(turns.slice(2).map((e) => e.type)).toEqual([
    "activity",
    "cache",
    "turn-end",
    "activity",
    "cache",
    "call-start",
    "call-end",
    "cache",
    "turn-end",
  ]);
  // One per model call of the main thread, though Claude sends a message
  // per content block. The recorded calls asked for the 5-minute cache.
  expect(turns.filter((e) => e.type === "cache")).toEqual([
    { type: "cache", call: { prompt: 19169, read: 0, life: 300 } },
    { type: "cache", call: { prompt: 19230, read: 15866, life: 300 } },
    { type: "cache", call: { prompt: 19448, read: 19228, life: 300 } },
  ]);
  expect(turns[5]).toEqual({ type: "activity", activity: "working" });
  expect(turns[7]).toEqual({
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

/** The text of each streamed message, by its ID, from the text events. */
function streamed(events: AdapterEvent[]): Record<string, string> {
  const texts: Record<string, string> = {};
  for (const e of events) {
    if (e.type === "text") texts[e.id] = (texts[e.id] ?? "") + e.text;
  }
  return texts;
}

/** The text of each message of the main thread in a recording, by its ID. */
async function recordedTexts(name: string): Promise<Record<string, string>> {
  const texts: Record<string, string> = {};
  const all = await readFile(join(FIXTURES, `${name}.jsonl`), "utf8");
  for (const line of all.split("\n").filter(Boolean)) {
    const m = JSON.parse(line);
    if (m.type !== "assistant" || m.parent_tool_use_id) continue;
    for (const block of m.message.content) {
      if (block.type === "text") texts[m.message.id] = block.text;
    }
  }
  return texts;
}

test("the reply streams as its text grows, by message, and no sub-agent's", async () => {
  // A live run of Claude Code 2.1.329 with partial messages: text and a
  // sub-agent's call, a reply after it, and a turn that the sub-agent's
  // notification starts, with a Bash call and a reply.
  const specs: HarnessSpec[] = [];
  const link = holderHere().link();
  const { adapter, events } = await start(
    await recorded("stream", [[1, 140]]),
    null,
    "bypassPermissions",
    {
      spawn: (spec) => {
        specs.push(spec);
        return link.spawn(spec);
      },
    },
  );
  await adapter.prompt(text("First write one short sentence about the sea …"));
  await until(() => count(events, "turn-end") === 2);
  // The flag that streams counts as none of the profile's: an older Claude
  // without it works on.
  expect(specs[0]?.argv).toContain("--include-partial-messages");
  expect(specs[0]?.fixed).not.toContain("--include-partial-messages");
  // Each message's text is the text that its transcript line holds, under
  // the same ID. The sub-agent's message streams nothing.
  expect(streamed(events)).toEqual(await recordedTexts("stream"));
  expect(Object.keys(streamed(events))).toHaveLength(3);
  // Each text comes in a turn, before its end.
  const kinds = events.map((e) => e.type).filter((t) => t !== "settings");
  for (const [i, kind] of kinds.entries()) {
    if (kind !== "text") continue;
    const before = kinds.slice(0, i);
    expect(before.lastIndexOf("activity")).toBeGreaterThan(
      before.lastIndexOf("turn-end"),
    );
  }
});

test("a message whose start the adapter did not see streams nothing", async () => {
  // Line 7 starts the first message, as a new logic after an attach misses it.
  const { adapter, events } = await start(
    await recorded("stream", [
      [1, 6],
      [8, 140],
    ]),
  );
  await adapter.prompt(text("First write one short sentence about the sea …"));
  await until(() => count(events, "turn-end") === 2);
  const texts = await recordedTexts("stream");
  delete texts.msg_011ChEe1iFdkJCYgdacwFeLL;
  expect(streamed(events)).toEqual(texts);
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
  // Besides the reads of the context and the settings after each turn, and
  // of the MCP servers at the start.
  const requests = (await sent())
    .filter((l) => l.type === "control_request")
    .map((r) => (r.request as { subtype: string }).subtype)
    .filter(
      (s) =>
        s !== "get_context_usage" && s !== "get_settings" && s !== "mcp_status",
    );
  expect(requests).toEqual(["initialize", "interrupt"]);
  // The SDK passes on no message after the stop, so the turn's end goes
  // unseen: the runner has closed the agent by then.
  expect(events.at(-1)).toEqual({ type: "exit", code: 0, signal: null });
});

test("the MCP servers' status maps to the dashboard's, the start reports their issues, and reconnect and toggle reach Claude", async () => {
  // The shapes of the SDK's McpServerStatus, as Claude answers mcp_status.
  const mcpServers = [
    {
      name: "docs",
      status: "connected",
      scope: "project",
      serverInfo: { name: "docs-server", version: "1.2.0" },
      config: { type: "http", url: "https://docs.example/mcp" },
      tools: [
        {
          name: "search",
          description: "Search the docs",
          annotations: { readOnly: true, openWorld: false },
        },
      ],
    },
    { name: "linear", status: "needs-auth", scope: "user" },
    {
      name: "broken",
      status: "failed",
      scope: "local",
      error: "spawn nope ENOENT",
      config: { command: "nope" },
    },
    { name: "off", status: "disabled", scope: "user", source: "plugin" },
    { name: "corp", status: "reconnecting", scope: "enterprise" },
  ];
  const status = {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "recorded",
      response: { mcpServers },
    },
  };
  // Right after the answer to the start's initialize, which the reads take
  // from (fake-claude.ts).
  const { adapter, events } = await start(
    await recorded("turns", [[1, 1]], status, status),
  );
  await until(() => events.find((e) => e.type === "mcp-issues"));
  expect(events.filter((e) => e.type === "mcp-issues")).toEqual([
    {
      type: "mcp-issues",
      issues: [
        { name: "linear", status: "needs-auth" },
        { name: "broken", status: "failed", error: "spawn nope ENOENT" },
      ],
    },
  ]);
  await adapter.mcpReconnect?.("linear");
  await adapter.mcpToggle?.("off", true);
  expect(await requested()).toEqual([
    { subtype: "mcp_reconnect", serverName: "linear" },
    { subtype: "mcp_toggle", serverName: "off", enabled: true },
  ]);
  expect(await adapter.mcpStatus?.()).toEqual([
    {
      name: "docs",
      status: "connected",
      scope: "project",
      serverInfo: { name: "docs-server", version: "1.2.0" },
      tools: [
        {
          name: "search",
          description: "Search the docs",
          readOnly: true,
          openWorld: false,
        },
      ],
      url: "https://docs.example/mcp",
    },
    { name: "linear", status: "needs-auth", scope: "user" },
    {
      name: "broken",
      status: "failed",
      scope: "local",
      error: "spawn nope ENOENT",
    },
    { name: "off", status: "disabled", scope: "plugin" },
    // A status of a newer Claude, and a scope by another name.
    { name: "corp", status: "unknown", scope: "managed" },
  ]);
  // Claude reloads no config in a session: a change needs a restart.
  expect(adapter.mcpReload).toBeUndefined();
  expect(adapter.mcpOAuthLogin).toBeUndefined();
});

test("a task notification starts a turn without a prompt", async () => {
  const { adapter, events } = await start(
    await recorded("notification", [[1, 35]]),
  );
  await adapter.prompt(text("Remember the word ALPHA. Reply with ok only."));
  await until(() => count(events, "turn-end") === 1);
  await adapter.prompt(text("Run `sleep 3; echo hi` in the background …"));
  // The prompt's turn, and the turn of the task's notification.
  await until(() => count(events, "turn-end") === 3);
  expect(
    events
      .filter((e) => e.type === "activity" || e.type === "turn-end")
      .slice(-4),
  ).toEqual([
    { type: "activity", activity: "working" },
    { type: "turn-end" },
    { type: "activity", activity: "working" },
    { type: "turn-end" },
  ]);
  expect(await prompts()).toHaveLength(2);
  // The shell runs in the background from its turn until just before the
  // turn of its notification.
  expect(events.filter((e) => e.type === "background")).toEqual([
    { type: "background", tasks: ["Sleep 3 seconds then echo hi"] },
    { type: "background", tasks: [] },
  ]);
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

test("the runner keeps a Claude agent's conversation and turns in its record, and switches it", async () => {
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
  const call = (request: object) =>
    new Promise<unknown>((resolve, reject) => {
      let answer = "";
      const conn = createConnection(socketFile(paths, "c1"));
      conn.setEncoding("utf8");
      conn.on("connect", () =>
        conn.end(
          `${JSON.stringify({ id: crypto.randomUUID(), at: Date.now(), ...request })}\n`,
        ),
      );
      conn.on("data", (chunk) => {
        answer += chunk;
      });
      conn.on("end", () => resolve(JSON.parse(answer)));
      conn.on("error", reject);
    });
  expect(await call({ type: "prompt", text: "one" })).toEqual({ ok: true });
  await until(async () => {
    const record = await readRecord(dir);
    return record?.turns === 1 && record.activity === "idle";
  });

  // A switch stops Claude and starts it again on the other conversation.
  await written(RECORDED);
  const to = claudeConversation(RECORDED);
  expect(
    await call({
      type: "switch",
      conversation: idle.conversation?.value,
      to,
    }),
  ).toEqual({ ok: true });
  const switched = await until(async () => {
    const record = await readRecord(dir);
    return record?.activity === "idle" ? record : undefined;
  });
  expect(switched.conversation).toEqual(to);
  expect(switched.closed).toBeNull();
  expect((await starts()).at(-1)).toContain(`--resume=${RECORDED}`);
});

test("a permission is a request, and allow for the session keeps the rule for the process only", async () => {
  const { adapter, events } = await start(
    await recorded("permissions", [[1, 28]]),
  );
  await adapter.prompt(text("Run python3 -c 'print(6*7)'"));
  const request = await until(() => lastRequest(events));
  expect(request).toEqual({
    kind: "permission",
    harnessId: "toolu_01HGhzj86xFwkGFwsUW8VL1d",
    endsAt: null,
    endsWithPrompt: false,
    question: {
      agent: "claude",
      tool: "Bash",
      callId: "toolu_01HGhzj86xFwkGFwsUW8VL1d",
      questions: [
        {
          id: "Bash",
          header: "Bash",
          question: "Print 6 times 7 with Python\n\npython3 -c 'print(6*7)'",
          options: [
            { label: "Allow", description: "", preview: "" },
            {
              label: "Allow for this session",
              description: "Ask no more for such calls while the agent runs.",
              preview: "",
            },
            { label: "Deny", description: "A text says why.", preview: "" },
          ],
          multiSelect: false,
          // The text is the reason of a deny.
          other: true,
        },
      ],
    },
  });
  await adapter.answer(request.harnessId, [{ picks: [1], text: "" }]);
  await until(() => count(events, "turn-end") === 1);
  expect((await answered())[0]).toMatchObject({
    behavior: "allow",
    updatedInput: { command: "python3 -c 'print(6*7)'" },
    updatedPermissions: [
      {
        type: "addRules",
        rules: [{ toolName: "Bash", ruleContent: "python3 -c 'print(6*7)'" }],
        behavior: "allow",
        destination: "session",
      },
    ],
  });
  // The same command again asks nothing.
  await adapter.prompt(text("Run that exact command once more"));
  await until(() => count(events, "turn-end") === 2);
  expect(count(events, "request")).toBe(1);
});

test("allow for the session names the mode that Claude suggests to switch to", async () => {
  const file = await recorded("permissions", [[1, 28]]);
  // As Claude suggested live for "touch remember1.txt" (S7.4).
  const lines = (await readFile(file, "utf8")).split("\n").map((line) => {
    const message = JSON.parse(line);
    if (message.request?.subtype !== "can_use_tool") return line;
    message.request.permission_suggestions = [
      { type: "setMode", mode: "acceptEdits", destination: "session" },
    ];
    return JSON.stringify(message);
  });
  await writeFile(file, lines.join("\n"));
  const { adapter, events } = await start(file);
  await adapter.prompt(text("Run python3 -c 'print(6*7)'"));
  const request = await until(() => lastRequest(events));
  expect(request.question.questions[0]?.options[1]).toEqual({
    label: "Allow for this session",
    description: "Switch the agent to the mode acceptEdits.",
    preview: "",
  });
});

test("in bypassPermissions, a tool permission prompt auto-allows without asking, except under a sandboxed guard", async () => {
  const bypassFile = async () => {
    const file = await recorded("permissions", [[1, 28]]);
    const lines = (await readFile(file, "utf8")).split("\n").map((line) => {
      const message = JSON.parse(line);
      if (message.type === "system" && message.subtype === "init") {
        message.permissionMode = "bypassPermissions";
      }
      return JSON.stringify(message);
    });
    await writeFile(file, lines.join("\n"));
    return file;
  };

  // Without a sandboxed guard: Claude Code's built-in safety prompts (such as
  // compound `cd && rm -rf …/*`) auto-allow without raising a request.
  const free = await start(await bypassFile());
  await free.adapter.prompt(text("Run python3 -c 'print(6*7)'"));
  await until(() => count(free.events, "turn-end") === 1);
  expect(count(free.events, "request")).toBe(0);
  expect((await answered())[0]).toMatchObject({
    behavior: "allow",
    updatedInput: { command: "python3 -c 'print(6*7)'" },
  });
  await free.adapter.stop();

  // With a sandboxed guard, permission prompts still ask Robert.
  const guarded = await start(await bypassFile(), null, "bypassPermissions", {
    guard: {
      sandbox: { enabled: true },
      settings: null,
      maxTurns: null,
      maxBudgetUsd: null,
    },
  });
  await guarded.adapter.prompt(text("Run python3 -c 'print(6*7)'"));
  const request = await until(() => lastRequest(guarded.events));
  expect(request.kind).toBe("permission");
  await guarded.adapter.answer(request.harnessId, [{ picks: [0], text: "" }]);
  await until(() => count(guarded.events, "turn-end") === 1);
  await guarded.adapter.stop();
});

test("a deny with a reason stops the turn, and the reason goes on in the same turn", async () => {
  const { adapter, events } = await start(
    await recorded("permissions", [
      [1, 1],
      [29, 51],
    ]),
  );
  await adapter.prompt(text("Run python3 -c 'print(7*8)'"));
  const request = await until(() => lastRequest(events));
  const reason = "Do not run any command. Reply with the word ZEBRA only.";
  await adapter.answer(request.harnessId, [{ picks: [], text: reason }]);
  // The range has the result of the stopped turn and of the reason's.
  await until(async () => (await prompts()).length === 2);
  await until(() => count(events, "turn-end") === 1);
  expect((await answered())[0]).toMatchObject({
    behavior: "deny",
    interrupt: true,
  });
  expect((await prompts())[1]).toMatchObject({
    origin: { kind: "human" },
    message: { content: [{ type: "text", text: reason }] },
  });
  await Bun.sleep(100);
  expect(count(events, "turn-end")).toBe(1);
});

test("an MCP form asks one question per field, and the answers go back as its content", async () => {
  const { adapter, events } = await start(
    await recorded("mcp-form", [[1, 19]]),
  );
  await adapter.prompt(
    text("Call the tool order_cake of the MCP server cakes."),
  );
  const request = await until(() => lastRequest(events));
  expect(request).toMatchObject({
    kind: "form",
    question: { agent: "claude", tool: "cakes" },
  });
  expect(
    request.question.questions.map((q) => [q.id, q.field, q.options.length]),
  ).toEqual([
    ["name", { type: "text", required: true }, 0],
    ["count", { type: "number", required: true }, 0],
    ["candles", { type: "boolean", required: false }, 2],
    ["flavor", { type: "choice", required: false }, 2],
    ["toppings", { type: "choice", required: false }, 2],
  ]);
  const none = { picks: [], text: "" };
  await adapter.answer(request.harnessId, [
    { picks: [], text: "Robert" },
    { picks: [], text: "2" },
    { picks: [0], text: "" },
    { picks: [1], text: "" },
    none,
  ]);
  await until(() => count(events, "turn-end") === 1);
  expect(await answered()).toEqual([
    {
      action: "accept",
      content: { name: "Robert", count: 2, candles: true, flavor: "lemon" },
    },
  ]);
  expect(events.some((e) => e.type === "note")).toBe(false);
});

test("an MCP form that names a link shows it, and Accept goes on", async () => {
  const { adapter, events } = await start(await recorded("mcp-url", [[1, 19]]));
  await adapter.prompt(text("Call the tool sign_in of the MCP server cakes."));
  const request = await until(() => lastRequest(events));
  expect(request.question.questions).toMatchObject([
    {
      question: "Sign in to the cake shop.",
      url: "https://example.org/cake-login",
      options: [{ label: "Accept" }, { label: "Decline" }],
    },
  ]);
  await adapter.answer(request.harnessId, [{ picks: [0], text: "" }]);
  await until(() => count(events, "turn-end") === 1);
  expect(await answered()).toEqual([{ action: "accept" }]);
});

test("an MCP form that no question can show is declined with a note", async () => {
  const form = {
    type: "control_request",
    request_id: "form-1",
    request: {
      subtype: "elicitation",
      mcp_server_name: "tickets",
      message: "Which ticket?",
      mode: "form",
      requested_schema: {
        type: "object",
        properties: { where: { type: "object" } },
      },
    },
  };
  const { adapter, events } = await start(await lines([[1, 6]], form));
  await adapter.prompt(text("What color is this image? Answer in one word."));
  const note = await until(() => events.find((e) => e.type === "note"));
  expect(note).toEqual({
    type: "note",
    text: "declined a form of the MCP server tickets: no form shows its field where",
  });
  await until(async () => (await answered()).length > 0);
  expect((await answered()).at(-1)).toMatchObject({ action: "decline" });
});

test("a stop after a deny with a reason drops the reason", async () => {
  const { adapter, events } = await start(
    await recorded("permissions", [
      [1, 1],
      [29, 51],
    ]),
  );
  await adapter.prompt(text("Run python3 -c 'print(7*8)'"));
  const request = await until(() => lastRequest(events));
  await adapter.answer(request.harnessId, [{ picks: [], text: "Stop." }]);
  // Before the stopped turn's result comes.
  void adapter.interrupt();
  // The reason would have gone on in the turn, which then ended only after it.
  await until(() => count(events, "turn-end") === 1);
  expect(await prompts()).toHaveLength(1);
});

test("an interrupt takes a waiting request back, and a late answer finds it gone", async () => {
  const { adapter, events } = await start(
    await recorded("permissions", [
      [1, 1],
      [52, 68],
    ]),
  );
  await adapter.prompt(text("Run python3 -c 'print(8*9)'"));
  const request = await until(() => lastRequest(events));
  await adapter.interrupt();
  await until(() => count(events, "turn-end") === 1);
  expect(events).toContainEqual({
    type: "request-gone",
    harnessId: request.harnessId,
  });
  expect(
    adapter.answer(request.harnessId, [{ picks: [0], text: "" }]),
  ).rejects.toThrow("Claude no longer waits on");
});

test("AskUserQuestion keeps its questions, and the answers go back by the question's text", async () => {
  const { adapter, events } = await start(
    await recorded("questions", [[1, 16]]),
  );
  await adapter.prompt(text("Ask me two questions"));
  const request = await until(() => lastRequest(events));
  expect(request.kind).toBe("choice");
  // The shape of src/conversation/question.ts, so the page's form shows it.
  expect(request.question).toMatchObject({
    agent: "claude",
    tool: "AskUserQuestion",
    callId: "toolu_01GZMxXNJiEXprRYPnNhtjzs",
    questions: [
      {
        id: "Which fruits?",
        header: "Fruits",
        multiSelect: true,
        other: true,
        options: [
          { label: "Apple", description: "Apple", preview: "" },
          { label: "Banana" },
          { label: "Cherry" },
        ],
      },
      {
        id: "Which layout?",
        multiSelect: false,
        // Claude's preview layout has no "Other".
        other: false,
        options: [
          { label: "Wide", preview: expect.stringContaining("full width") },
          { label: "Narrow", preview: expect.stringContaining("narrow") },
        ],
      },
    ],
  });
  await adapter.answer(request.harnessId, [
    { picks: [0, 2], text: "" },
    { picks: [1], text: "" },
  ]);
  await until(() => count(events, "turn-end") === 1);
  expect((await answered())[0]).toMatchObject({
    behavior: "allow",
    updatedInput: {
      questions: [{ question: "Which fruits?" }, { question: "Which layout?" }],
      answers: { "Which fruits?": "Apple, Cherry", "Which layout?": "Narrow" },
    },
  });
});

test("Chat about this answers no question, so Claude asks in its reply", async () => {
  const { adapter, events } = await start(
    await recorded("questions", [
      [1, 1],
      [17, 31],
    ]),
  );
  await adapter.prompt(text("Ask me which color"));
  const request = await until(() => lastRequest(events));
  await adapter.answer(request.harnessId, "chat");
  await until(() => count(events, "turn-end") === 1);
  expect((await answered())[0]).toMatchObject({
    behavior: "allow",
    updatedInput: {
      answers: {},
      annotations: { "Which color?": { unanswered: "replied_in_chat" } },
    },
  });
});

test("a question that no form shows is declined with a note", async () => {
  const all = (await readFile(join(FIXTURES, "questions.jsonl"), "utf8")).split(
    "\n",
  );
  const asking = JSON.parse(all[7] as string);
  asking.request.input = { questions: "Which color?" };
  const file = join(root, "declined.jsonl");
  await writeFile(
    file,
    [...all.slice(0, 7), JSON.stringify(asking), ...all.slice(8, 16)].join(
      "\n",
    ),
  );
  const { adapter, events } = await start(file);
  await adapter.prompt(text("Ask me"));
  await until(() => count(events, "turn-end") === 1);
  expect(count(events, "request")).toBe(0);
  expect(events).toContainEqual({
    type: "note",
    text: "declined Claude's AskUserQuestion call, whose input no form shows",
  });
  expect((await answered())[0]).toMatchObject({ behavior: "deny" });
});

test("ExitPlanMode asks with the plan, and a yes names the mode to go on in", async () => {
  const { adapter, events } = await start(await recorded("plan", [[1, 30]]));
  await adapter.prompt(text("Make a plan"));
  const request = await until(() => lastRequest(events));
  expect(request.kind).toBe("plan");
  const [question] = request.question.questions;
  expect(question?.question).toStartWith("# Plan: create hello.txt\n");
  expect(question?.options.map((o) => o.label)).toEqual([
    "Yes",
    "Yes, and bypass permissions",
    "Yes, and auto-accept edits",
    "Yes, and approve each edit",
    "No, keep planning",
  ]);
  await adapter.answer(request.harnessId, [{ picks: [2], text: "" }]);
  await until(() => count(events, "turn-end") === 1);
  expect((await answered())[0]).toMatchObject({
    behavior: "allow",
    updatedPermissions: [
      { type: "setMode", mode: "acceptEdits", destination: "session" },
    ],
  });
});

test("set switches the model, the effort, and the mode, and refuses a mode that Claude lacks", async () => {
  const { adapter } = await start(await lines([[1, 7]]));
  expect(adapter.set({ permissionMode: "yolo" })).rejects.toThrow(
    "Claude has no permission mode yolo",
  );
  await adapter.set({
    model: "claude-sonnet-5-5",
    effort: "high",
    permissionMode: "default",
  });
  // A null goes back to Claude's default.
  await adapter.set({ model: null, effort: null });
  expect(await requested()).toEqual([
    { subtype: "set_model", model: "claude-sonnet-5-5" },
    { subtype: "apply_flag_settings", settings: { effortLevel: "high" } },
    { subtype: "set_permission_mode", mode: "default" },
    { subtype: "set_model" },
    { subtype: "apply_flag_settings", settings: { effortLevel: null } },
  ]);
});

test("the mode that Claude changes, the effort after a turn, and the context reach the events", async () => {
  const { adapter, events } = await start(
    await recorded("plan", [[1, 55]]),
    null,
    "plan",
  );
  await adapter.prompt(text("Make a plan"));
  const request = await until(() => lastRequest(events));
  await adapter.answer(request.harnessId, [{ picks: [2], text: "" }]);
  // The reads after the turn come before the switches, as in the live run.
  await until(() => count(events, "context") === 1);
  await adapter.set({
    model: "claude-sonnet-5-5",
    effort: "high",
    permissionMode: "default",
  });
  await adapter.prompt(text("Reply with the word ok."));
  await until(() => count(events, "context") === 2);
  await adapter.prompt(text("/effort medium"));
  await until(() => count(events, "context") === 3);
  await until(() => count(events, "settings") === 2);
  // The plan's yes changed the mode. A switch of the adapter's own, and
  // the init that names it, give no event: the runner keeps those itself.
  expect(events.filter((e) => e.type === "settings")).toEqual([
    { type: "settings", settings: { permissionMode: "acceptEdits" } },
    { type: "settings", settings: { effort: "medium" } },
  ]);
  expect(events.filter((e) => e.type === "context")).toEqual([
    { type: "context", tokens: 23058, window: 1000000 },
    { type: "context", tokens: 22928, window: 1000000 },
    { type: "context", tokens: 23097, window: 1000000 },
  ]);
});

/**
 * The first conversation of the rewind's live run, in
 * fixtures/claude/rewind-transcript.jsonl: three prompts, and the ends of the
 * turns of the first two, which are the parents of the next prompts.
 */
const REWOUND = "e0ccf290-7f36-44b5-90ec-6e96ee26431b";
const ALPHA = "77691987-16cc-4cfc-9219-9b10142dc2c8";
const BRAVO = "773bbf90-a88a-4515-b2c7-f53557d5036a";
const CHARLIE = "3c7e8fcd-1496-42b4-8795-d1047abb0746";
const ALPHA_END = "cec847ba-764f-434c-8b19-fea7127d8687";
const BRAVO_END = "7638613f-76ec-496b-a87d-bc690c2361c9";

/**
 * Puts the rewind's transcript into the fake config folder, up to its line
 * `to`: after the three turns at 42, and after one more prompt at 52.
 */
async function transcript(to: number) {
  const all = await readFile(join(FIXTURES, "rewind-transcript.jsonl"), "utf8");
  const folder = join(root, "config", "projects", "-tmp-project");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, `${REWOUND}.jsonl`),
    `${all.split("\n").slice(0, to).join("\n")}\n`,
  );
}

/** Continues the rewind's conversation, with one file of lines per start of Claude. */
function startRewound(...starts: string[]) {
  return start(starts.join(":"), {
    conversation: claudeConversation(REWOUND),
    fork: false,
  });
}

test("a rewind resumes at the prompt's parent, and names the prompt when its turn is the last", async () => {
  await transcript(42);
  const { adapter, events } = await startRewound(
    await recorded("rewind", [[1, 1]]),
    await recorded("rewind", [[1, 11]]),
  );
  await adapter.rewind(CHARLIE, false);
  const [, again] = await starts();
  expect(again).toEqual(
    expect.arrayContaining([
      `--resume=${REWOUND}`,
      `--resume-session-at=${BRAVO_END}`,
      `--resume-drops-turn=${CHARLIE}`,
      "--profile-arg",
    ]),
  );
  // The record keeps the rewind until the next turn, which the transcript
  // then shows hanging off the prompt's parent.
  const bytes = (
    await stat(join(root, "config/projects/-tmp-project", `${REWOUND}.jsonl`))
  ).size;
  expect(events.at(-1)).toEqual({
    type: "conversation",
    conversation: {
      ...claudeConversation(REWOUND),
      rewind: { prompt: CHARLIE, bytes },
    },
  });
  // The stopped Claude's exit does not close the agent, and the new one
  // takes the next prompt.
  await adapter.prompt(text("Which words did I ask you to remember?"));
  await until(() => count(events, "turn-end") === 1);
  expect(count(events, "exit")).toBe(0);
  expect(events.findLast((e) => e.type === "conversation")).toEqual({
    type: "conversation",
    conversation: claudeConversation(REWOUND),
  });
});

test("a resume after a rewind that no turn followed starts at the rewind", async () => {
  await transcript(42);
  const file = join(root, "config/projects/-tmp-project", `${REWOUND}.jsonl`);
  const rewind = { prompt: CHARLIE, bytes: (await stat(file)).size };
  // Claude writes its costs when a query ends, which is no turn.
  await appendFile(file, '{"type":"cost-state","costUSD":0}\n');
  const { events } = await start(await recorded("rewind", [[1, 1]]), {
    conversation: { ...claudeConversation(REWOUND), rewind },
    fork: false,
  });
  expect(await args()).toEqual(
    expect.arrayContaining([
      `--resume=${REWOUND}`,
      `--resume-session-at=${BRAVO_END}`,
      `--resume-drops-turn=${CHARLIE}`,
    ]),
  );
  expect(events[0]).toEqual({
    type: "conversation",
    conversation: { ...claudeConversation(REWOUND), rewind },
  });
});

test("a fork at a cut, or of a rewind that no turn followed, goes on in a copy that ends before that prompt", async () => {
  await transcript(52);
  const folder = join(root, "config/projects/-tmp-project");
  const source = await readFile(join(folder, `${REWOUND}.jsonl`), "utf8");
  /** The leaf that the fork's copy ends at, after the source's lines before `next`. */
  const forkAt = async (from: object, next: string) => {
    await start(await recorded("rewind", [[1, 1]]), {
      conversation: claudeConversation(REWOUND),
      fork: true,
      ...from,
    });
    const all = (await starts()).at(-1) ?? [];
    expect(all).not.toContain("--fork-session");
    expect(all.some((a) => a.startsWith("--resume-session-at"))).toBe(false);
    const copy = all
      .find((a) => a.startsWith("--resume="))
      ?.slice("--resume=".length);
    expect(copy).not.toBe(REWOUND);
    const lines = (await readFile(join(folder, `${copy}.jsonl`), "utf8")).split(
      "\n",
    );
    const kept = source.split("\n").findIndex((l) => l.includes(next));
    expect(lines.slice(0, kept)).toEqual(source.split("\n").slice(0, kept));
    expect(lines.slice(kept + 1)).toEqual([""]);
    return JSON.parse(lines[kept] ?? "").leafUuid;
  };
  expect(await forkAt({ cut: { last: ALPHA, next: BRAVO } }, BRAVO)).toBe(
    ALPHA_END,
  );
  const rewind = { prompt: CHARLIE, bytes: 1 };
  expect(
    await forkAt(
      { conversation: { ...claudeConversation(REWOUND), rewind } },
      CHARLIE,
    ),
  ).toBe(BRAVO_END);
});

test("a resume after a rewind resumes at the end once the conversation went on elsewhere", async () => {
  await transcript(42);
  const file = join(root, "config/projects/-tmp-project", `${REWOUND}.jsonl`);
  const bytes = (await stat(file)).size;
  // As after a hand-off to a terminal, which added a turn.
  await transcript(52);
  const { events } = await start(await recorded("rewind", [[1, 1]]), {
    conversation: {
      ...claudeConversation(REWOUND),
      rewind: { prompt: CHARLIE, bytes },
    },
    fork: false,
  });
  const started = await args();
  expect(started).toContain(`--resume=${REWOUND}`);
  expect(started.some((a) => a.startsWith("--resume-session-at"))).toBe(false);
  expect(events[0]).toEqual({
    type: "conversation",
    conversation: claudeConversation(REWOUND),
  });
});

test("a rewind over later turns resumes without naming the prompt", async () => {
  await transcript(52);
  const { adapter } = await startRewound(
    await recorded("rewind", [[1, 1]]),
    await recorded("rewind", [[1, 11]]),
  );
  await adapter.rewind(BRAVO, false);
  const [, again] = await starts();
  expect(again).toContain(`--resume-session-at=${ALPHA_END}`);
  expect(again?.some((a) => a.startsWith("--resume-drops-turn"))).toBe(false);
});

test("a rewind skips a transcript line that Claude cut short", async () => {
  await transcript(52);
  const file = join(root, "config/projects/-tmp-project", `${REWOUND}.jsonl`);
  // As in a real transcript: a user line cut short, with the next line on it.
  const cut =
    '{"type":"user","message":{"content":"<summary{"type":"assistant"}';
  await writeFile(file, `${cut}\n${await readFile(file, "utf8")}`);
  const { adapter } = await startRewound(
    await recorded("rewind", [[1, 1]]),
    await recorded("rewind", [[1, 11]]),
  );
  await adapter.rewind(BRAVO, false);
  const [, again] = await starts();
  expect(again).toContain(`--resume-session-at=${ALPHA_END}`);
});

test("a rewind to the first prompt starts a new conversation", async () => {
  await transcript(42);
  const { adapter, events } = await startRewound(
    await recorded("rewind", [[1, 1]]),
    await recorded("rewind", [[1, 11]]),
  );
  await adapter.rewind(ALPHA, false);
  const [, again] = await starts();
  const id = again
    ?.find((a) => a.startsWith("--session-id="))
    ?.slice("--session-id=".length) as string;
  expect(id).not.toBe(REWOUND);
  expect(again?.some((a) => a.startsWith("--resume"))).toBe(false);
  expect(events.at(-1)).toEqual({
    type: "conversation",
    conversation: claudeConversation(id),
  });
});

test("a rewind with the files restores them first, and stops before the resume when it cannot", async () => {
  await transcript(42);
  const { adapter } = await startRewound(
    await recorded("rewind", [
      [12, 12],
      [23, 23],
    ]),
    await recorded("rewind", [[12, 22]]),
  );
  await adapter.rewind(CHARLIE, true);
  expect((await requested())[0]).toEqual({
    subtype: "rewind_files",
    user_message_id: CHARLIE,
  });
  expect(await starts()).toHaveLength(2);

  const other = await startRewound(
    await recorded("rewind", [[12, 12]], {
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "",
        response: { canRewind: false, error: "File rewinding is not enabled." },
      },
    }),
  );
  await expect(other.adapter.rewind(CHARLIE, true)).rejects.toThrow(
    "Claude cannot restore the files: File rewinding is not enabled.",
  );
});

test("when Claude refuses the rewind, the agent goes on where it was", async () => {
  await transcript(42);
  const { adapter, events } = await startRewound(
    await recorded("rewind", [[1, 1]]),
    await recorded("rewind", [[24, 24]], { type: "fake_exit", code: 1 }),
    await recorded("rewind", [[25, 35]]),
  );
  await expect(adapter.rewind(CHARLIE, false)).rejects.toThrow(
    "Claude refused the rewind: Resume rejected by --resume-drops-turn: resuming at 867da17a-49a7-4f5a-b80e-ae472d4be489 would discard entries not attributable to turn",
  );
  await until(async () => (await starts()).length === 3);
  const [, , plain] = await starts();
  expect(plain).toContain(`--resume=${REWOUND}`);
  expect(plain?.some((a) => a.startsWith("--resume-session-at"))).toBe(false);
  // Neither the refusal's error result nor its exit reaches the agent.
  await adapter.prompt(text("Which word did I ask you to remember?"));
  await until(() => count(events, "turn-end") === 1);
  expect(count(events, "exit")).toBe(0);
});

test("a rewind to a prompt that the conversation lacks fails, and Claude runs on", async () => {
  await transcript(42);
  const { adapter } = await startRewound(await recorded("rewind", [[1, 1]]));
  await expect(adapter.rewind("no-such-prompt", false)).rejects.toThrow(
    `the conversation ${REWOUND} has no prompt no-such-prompt`,
  );
  expect(await starts()).toHaveLength(1);
});

test("a rewind to a prompt before a compaction resumes a copy that ends at the prompt's parent", async () => {
  await transcript(42);
  const folder = join(root, "config/projects/-tmp-project");
  const file = join(folder, `${REWOUND}.jsonl`);
  const before = await readFile(file, "utf8");
  await appendFile(
    file,
    '{"type":"user","isCompactSummary":true,"message":{"content":"This session is being continued"}}\n',
  );
  const { adapter, events } = await startRewound(
    await recorded("rewind", [[1, 1]]),
    await recorded("rewind", [[1, 11]]),
  );
  await adapter.rewind(CHARLIE, false);
  const event = events.at(-1);
  if (event?.type !== "conversation") throw new Error("no conversation event");
  const copy = event.conversation.value;
  expect(event.conversation).toEqual(claudeConversation(copy));
  const [, again] = await starts();
  expect(again).toContain(`--resume=${copy}`);
  expect(again?.some((a) => a.startsWith("--resume-session-at"))).toBe(false);
  // The lines before CHARLIE's, and the leaf that Claude resumes.
  const lines = (await readFile(join(folder, `${copy}.jsonl`), "utf8")).split(
    "\n",
  );
  const charlie = before.split("\n").findIndex((l) => l.includes(CHARLIE));
  expect(lines.slice(0, charlie)).toEqual(before.split("\n").slice(0, charlie));
  expect(JSON.parse(lines[charlie] ?? "")).toEqual({
    type: "last-prompt",
    lastPrompt: "",
    leafUuid: BRAVO_END,
    sessionId: copy,
  });
  expect(lines.slice(charlie + 1)).toEqual([""]);
});

test("an attach gets a pending permission back from Claude, and the new logic answers it", async () => {
  // The live run up to Claude's can_use_tool, then Claude's answer to the
  // next logic's initialize, which lists that request, as Claude Code
  // 2.1.268 and later do (sdk.d.ts, pending_permission_requests). Where
  // the answer names session_state is not checked: the adapter reads it
  // from the initialize's result.
  const all = (
    await readFile(join(FIXTURES, "permissions.jsonl"), "utf8")
  ).split("\n");
  const asked = JSON.parse(all[7] as string);
  const init = JSON.parse(all[0] as string);
  init.response.pending_permission_requests = [asked];
  init.response.response.session_state = "requires_action";
  const file = join(root, "attach.jsonl");
  await writeFile(
    file,
    [...all.slice(0, 8), JSON.stringify(init), ...all.slice(8, 16)].join("\n"),
  );
  const holder = holderHere();
  // A logic that passed its health check, and dies later.
  const passed = holder.link();
  passed.ready();
  const first = await startClaude({
    spawn: passed.spawn,
    attach: null,
    command: process.execPath,
    args: [FAKE_CLAUDE],
    cwd: root,
    dir: root,
    env: fakeEnv(file),
    from: null,
    model: "claude-haiku-5-5",
    effort: "low",
    permissionMode: "default",
    onEvent: () => {},
    log: () => {},
  });
  await first.prompt(text("Run python3 -c 'print(6*7)'"));
  await until(async () => (await sent()).some((l) => l.type === "user"));
  const id = (await args()).find((a) => a.startsWith("--session-id="));
  // The first logic dies with the request open.
  holder.detach();

  const link = holder.link();
  let held = link.held;
  const harnessId = asked.request.tool_use_id;
  const { adapter, events } = await start(
    file,
    {
      conversation: claudeConversation(String(id?.split("=")[1])),
      fork: false,
    },
    "default",
    {
      spawn: (spec) => {
        const taken = held?.process;
        held = null;
        return taken ?? link.spawn(spec);
      },
      attach: { requests: [], working: true },
    },
  );
  // No second Claude started.
  expect(await starts()).toHaveLength(1);
  expect(events.find((e) => e.type === "state")).toEqual({
    type: "state",
    working: true,
    requests: [harnessId],
  });
  expect(lastRequest(events)?.harnessId).toBe(harnessId);
  await adapter.answer(harnessId, [{ picks: [0], text: "" }]);
  await until(() => count(events, "turn-end") === 1);
  expect((await answered()).at(-1)).toMatchObject({ behavior: "allow" });
});

test("a Claude attach that fails leaves the agent and its Claude to the next logic", async () => {
  // Claude refuses the second logic's initialize, as a newer SDK's might.
  const refused = {
    type: "control_response",
    response: { subtype: "error", request_id: "recorded", error: "refused" },
  };
  const session = `ama-test-${process.pid}-1`;
  const env = {
    PATH: await fakeTools(root, {}),
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
    HOME: root,
  };
  const dir = agentDir(sessionPaths(session, env), "c1");
  await mkdir(dir, { recursive: true });
  const params: StartParams = {
    harness: "claude",
    profile: {
      name: "claude",
      command: process.execPath,
      args: [FAKE_CLAUDE],
      env: fakeEnv(await lines([[1, 1]], refused)),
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
  const holder = holderHere();
  const first = await startRunner("c1", session, env, holder.link());
  await until(async () => (await readRecord(dir))?.activity === "idle");
  const reload = { type: "reload", id: "r1", at: Date.now() };
  await new Promise((resolve) => {
    const conn = createConnection(socketFile(sessionPaths(session, env), "c1"));
    conn.on("connect", () => conn.end(`${JSON.stringify(reload)}\n`));
    // A socket ends only once its answer was read.
    conn.resume();
    conn.on("close", resolve);
  });
  await first.detached;

  const second = holder.link();
  await expect(startRunner("c1", session, env, second)).rejects.toThrow();
  // The agent stays open, and its Claude runs on for the next logic.
  await Bun.sleep(300);
  expect((await readRecord(dir))?.closed).toBeNull();
  // No close, which would tell its holder done, and so end Claude.
  expect(await readFile(join(dir, "runner.log"), "utf8")).not.toContain(
    "closed by",
  );
  const next = holder.link();
  expect(next.held?.process.pid).toBe(second.held?.process.pid as number);
  expect(next.held?.exit).toBeNull();
  expect((await sent()).filter((l) => l.args)).toHaveLength(1);
  await holder.end();
});

test("a side question asks Claude's /btw with the history, and no answer fails", async () => {
  const { adapter, events } = await start(
    join(FIXTURES, "side-question.jsonl"),
  );
  await adapter.prompt({
    text: "My favourite colour is teal. Reply with the word OK only.",
    images: [],
  });
  await until(() => count(events, "turn-end") === 1);
  const question = "What is my favourite colour? One word.";
  expect(await adapter.side(question, [])).toBe("Teal");
  const history = [{ question, response: "Teal" }];
  expect(
    await adapter.side("What did I ask in my previous side question?", history),
  ).toBe(
    'Your previous side question was: "What is my favourite colour? One word."',
  );
  expect(await requested()).toEqual([
    { subtype: "side_question", question },
    {
      subtype: "side_question",
      question: "What did I ask in my previous side question?",
      history,
    },
  ]);
  // The recording holds no more answers, so the fake answers with nothing.
  await expect(adapter.side("And now?", [])).rejects.toThrow(
    "Claude gave no answer",
  );
});

/** A history of a Codex stint, and its marker, for a start from it. */
const switched: History = {
  items: [
    {
      harness: "codex",
      model: "gpt-6.2-sol",
      time: "2026-11-25T10:00:00.000Z",
      kind: "prompt",
      text: "The release codename is TIDEWALKER. Read notes.txt.",
      images: [],
    },
    {
      harness: "codex",
      model: "gpt-6.2-sol",
      time: "2026-11-25T10:00:01.000Z",
      kind: "call",
      id: "call_Xq81aa",
      tool: "exec_command",
      arguments: { cmd: "cat notes.txt" },
      output: "notes: the build server is named HOLLOWPINE",
      error: false,
      images: [],
    },
    {
      harness: "codex",
      model: "gpt-6.2-sol",
      time: "2026-11-25T10:00:02.000Z",
      kind: "reply",
      text: "The build server is HOLLOWPINE.",
      final: true,
    },
  ],
  marker: {
    id: "hs-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10",
    text: markerText(
      "hs-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10",
      { harness: "codex", model: "gpt-6.2-sol" },
      { harness: "claude", model: "claude-haiku-5-5" },
    ),
  },
};

/** The records of the transcript that a start from a history wrote. */
async function historyLines(id: string): Promise<Record<string, unknown>[]> {
  const project = claudeProject(await realpath(root)) as string;
  const file = join(root, "config", "projects", project, `${id}.jsonl`);
  return (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

// The lines of fixtures/claude/history.jsonl are the SDK's messages of the
// resume of a written transcript, after Claude's answer to the initialize.
test("a start from a history writes the transcript, and resumes it at the marker", async () => {
  const { adapter, events } = await start(join(FIXTURES, "history.jsonl"), {
    history: switched,
  });
  const all = await args();
  const id = all
    .find((a) => a.startsWith("--resume="))
    ?.slice("--resume=".length) as string;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(events[0]).toEqual({
    type: "conversation",
    conversation: claudeConversation(id),
  });
  // A broken chain resumes without an error, and the model then knows
  // nothing (E-claude.org, finding 1).
  const records = await historyLines(id);
  for (const [i, record] of records.entries()) {
    expect(record.parentUuid).toBe(i === 0 ? null : records[i - 1]?.uuid);
    expect(record.sessionId).toBe(id);
  }
  const marker = records.at(-1);
  expect(marker).toMatchObject({
    isMeta: true,
    message: { content: switched.marker.text },
  });
  expect(all).toContain(`--resume-session-at=${marker?.uuid}`);
  expect(all.some((a) => a.startsWith("--session-id"))).toBe(false);
  // No part file stays behind.
  const project = claudeProject(await realpath(root)) as string;
  expect(await readdir(join(root, "config", "projects", project))).toEqual([
    `${id}.jsonl`,
  ]);
  // The resumed Claude takes the first prompt.
  await adapter.prompt(text("What is the build server?"));
  await until(() => count(events, "turn-end") === 1);
});

/**
 * Starts from the history, stops, and goes on with its conversation after
 * `more`, the lines that `lines` makes of the marker's uuid. Each start of
 * Claude after it replays the rewind's run.
 */
async function afterSwitch(more: (marker: string) => object[]) {
  await start(join(FIXTURES, "history.jsonl"), { history: switched });
  const id = (await args())
    .find((a) => a.startsWith("--resume="))
    ?.slice("--resume=".length) as string;
  for (const adapter of adapters.splice(0)) await adapter.stop();
  const marker = (await historyLines(id)).at(-1)?.uuid as string;
  const project = claudeProject(await realpath(root)) as string;
  await appendFile(
    join(root, "config", "projects", project, `${id}.jsonl`),
    more(marker)
      .map((line) => `${JSON.stringify(line)}\n`)
      .join(""),
  );
  await rm(join(root, "fake.log"));
  const { adapter } = await start(
    [
      await recorded("rewind", [[1, 1]]),
      await recorded("rewind", [[1, 11]]),
    ].join(":"),
    { conversation: claudeConversation(id), fork: false },
  );
  return { adapter, marker };
}

const synthetic = (uuid: string, parentUuid: string) => ({
  type: "assistant",
  uuid,
  parentUuid,
  message: {
    role: "assistant",
    model: "<synthetic>",
    content: [{ type: "text", text: "No response requested." }],
  },
});
const ownPrompt = (uuid: string, parentUuid: string) => ({
  type: "user",
  uuid,
  parentUuid,
  origin: { kind: "human" },
  message: { role: "user", content: "What is the build server?" },
});

test("a rewind to the first prompt after a switch resumes at the marker, past Claude's synthetic line, and unguarded", async () => {
  // As after a plain resume, such as a Restart, before the first prompt.
  const { adapter, marker } = await afterSwitch((marker) => [
    synthetic("5a1e0000-0000-4000-8000-000000000001", marker),
    ownPrompt(
      "5a1e0000-0000-4000-8000-000000000002",
      "5a1e0000-0000-4000-8000-000000000001",
    ),
  ]);
  await adapter.rewind("5a1e0000-0000-4000-8000-000000000002", false);
  const [, again] = await starts();
  expect(again).toContain(`--resume-session-at=${marker}`);
  // No run showed whether the guard takes the synthetic line.
  expect(again?.some((a) => a.startsWith("--resume-drops-turn"))).toBe(false);
});

test("a synthetic line whose parent is no marker stays the point of a rewind", async () => {
  // As after an API error in the first turn.
  const { adapter } = await afterSwitch((marker) => [
    ownPrompt("5a1e0000-0000-4000-8000-000000000001", marker),
    synthetic(
      "5a1e0000-0000-4000-8000-000000000002",
      "5a1e0000-0000-4000-8000-000000000001",
    ),
    ownPrompt(
      "5a1e0000-0000-4000-8000-000000000003",
      "5a1e0000-0000-4000-8000-000000000002",
    ),
  ]);
  await adapter.rewind("5a1e0000-0000-4000-8000-000000000003", false);
  const [, again] = await starts();
  expect(again).toContain(
    "--resume-session-at=5a1e0000-0000-4000-8000-000000000002",
  );
  expect(again).toContain(
    "--resume-drops-turn=5a1e0000-0000-4000-8000-000000000003",
  );
});

test("stopping Claude right on turn-end logs no state or MCP close race", async () => {
  const file = await lines([
    [1, 1],
    [3, 8],
  ]);
  const logs: string[] = [];
  let stopPromise: Promise<void> | null = null;
  let adapter: Adapter | null = null;
  adapter = await startClaude({
    spawn: holderHere().link().spawn,
    attach: null,
    command: process.execPath,
    args: [FAKE_CLAUDE, "--profile-arg"],
    cwd: root,
    dir: root,
    env: fakeEnv(file),
    from: null,
    model: "claude-haiku-5-5",
    effort: "low",
    permissionMode: "bypassPermissions",
    onEvent: (event) => {
      // Mirrors a self-closing agent whose runner calls adapter.stop() on turn-end.
      if (event.type === "turn-end" && adapter && !stopPromise) {
        stopPromise = adapter.stop();
      }
    },
    log: (line) => logs.push(line),
  });
  await adapter.prompt({ text: "bye", images: [] });
  await until(() => stopPromise !== null);
  await stopPromise;
  expect(logs.filter((l) => l.includes("cannot read Claude's"))).toEqual([]);
});

test("a kept settings file goes back as it was, through its symlink, or away when it was none", async () => {
  const real = join(root, "real.json");
  const file = join(root, "settings.json");
  await writeFile(real, '{ "model": "opus" }\n');
  await symlink(real, file);
  const restore = keptFile(file, () => {});
  // As Claude's /autocompact saves the window.
  await writeFile(file, '{"modelSettings": {"opus": 300000}}');
  restore();
  expect(await readFile(real, "utf8")).toBe('{ "model": "opus" }\n');
  expect((await realpath(file)) === (await realpath(real))).toBe(true);

  const none = join(root, "none.json");
  const removing = keptFile(none, () => {});
  await writeFile(none, "{}");
  removing();
  expect(await readdir(root)).not.toContain("none.json");
});
