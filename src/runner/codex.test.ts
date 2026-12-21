// The Codex adapter against recorded connections of a real `codex app-server`
// (Codex 0.169.1), which codex-replay.ts plays back. No test runs Codex.

import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexItems } from "../conversation/codex-writer.ts";
import type { McpIssue } from "../shared/mcp.ts";
import type { AdapterEvent, AdapterOptions, History } from "./adapter.ts";
import { codexMcpServer, rolloutHolds, startCodex } from "./codex.ts";
import { notify, rpc } from "./fixtures/codex.ts";
import { holderHere } from "./held.ts";

const REPLAY = new URL("codex-replay.ts", import.meta.url).pathname;
/** The thread of new-thread.jsonl, which resume-thread and fork-thread continue. */
const THREAD = "01a1eefd-94cb-74a2-aa66-9ab4023ca743";

/** Starts the adapter on a recording of fixtures/codex/. */
async function replay(
  recording: string,
  options: Partial<AdapterOptions> = {},
  turnEndWait?: number,
) {
  const events: AdapterEvent[] = [];
  /**
   * The MCP servers' issues that the adapter reported, which come at their
   * own time, apart from the other events.
   */
  const mcpIssues: McpIssue[][] = [];
  const logs: string[] = [];
  const adapter = await startCodex(
    {
      command: process.execPath,
      dir: tmpdir(),
      args: [
        REPLAY,
        recording.startsWith("/")
          ? recording
          : new URL(`fixtures/codex/${recording}.jsonl`, import.meta.url)
              .pathname,
      ],
      cwd: tmpdir(),
      env: { HOME: tmpdir(), CODEX_HOME: "/codex-home" },
      from: null,
      model: null,
      effort: null,
      permissionMode: null,
      onEvent: (event) => {
        if (event.type === "mcp-issues") mcpIssues.push(event.issues);
        else events.push(event);
      },
      log: (line) => logs.push(line),
      spawn: holderHere().link().spawn,
      attach: null,
      ...options,
    },
    turnEndWait,
  );
  /** The lines that the adapter sent, as the replay saw them. */
  const sent = () =>
    logs
      .filter((line) => line.startsWith("codex: in "))
      .map((line) => JSON.parse(line.slice("codex: in ".length)));
  /** Waits for the count-th event that fits, and returns it. */
  async function until(fits: (event: AdapterEvent) => boolean, count = 1) {
    for (let i = 0; i < 200; i++) {
      const event = events.filter(fits)[count - 1];
      if (event) return event;
      await Bun.sleep(10);
    }
    throw new Error(`no such event in ${JSON.stringify(events)}`);
  }
  /** Waits until the replay got count lines more than before, and returns the new ones. */
  async function sentAfter(before: number, count = 1) {
    for (let i = 0; i < 200 && sent().length < before + count; i++) {
      await Bun.sleep(10);
    }
    return sent().slice(before);
  }
  return { adapter, events, mcpIssues, logs, sent, sentAfter, until };
}

const from = (fork: boolean, value = THREAD) => ({
  conversation: {
    source: "ama:codex",
    agent: "codex",
    kind: "id" as const,
    value,
    configDir: "/codex-home",
  },
  fork,
});

/**
 * The thread that attach-no-rollout.jsonl and resume-no-rollout.jsonl start
 * without a turn, and the new threads that take its place in each.
 */
const UNWRITTEN = "01a21955-c89f-79c0-9705-e448d72b613f";
const AFTER_ATTACH = "01a21955-d08a-7713-8f82-532074511a1e";
const AFTER_RESUME = "01a21955-d6a0-7bb1-9a73-65b6c93c2284";

test("a new thread is named before the first prompt, and a turn ends", async () => {
  const { adapter, events, sent, until } = await replay("new-thread");
  expect(events).toEqual([
    {
      type: "conversation",
      conversation: {
        source: "ama:codex",
        agent: "codex",
        kind: "id",
        value: THREAD,
        configDir: "/codex-home",
      },
    },
    // Codex's own, since the start named neither.
    { type: "settings", settings: { model: "gpt-6-luna", effort: "low" } },
    { type: "activity", activity: "idle" },
  ]);
  expect(sent().map((m) => m.method)).toEqual([
    "initialize",
    "initialized",
    "thread/start",
  ]);
  expect(sent()[0].params.capabilities).toEqual({ experimentalApi: true });

  await adapter.prompt({ text: "Reply with the word one.", images: [] });
  await until((e) => e.type === "turn-end");
  expect(events.slice(3).map((e) => e.type)).toEqual([
    "activity",
    "activity",
    "text",
    "context",
    "cache",
    "turn-end",
  ]);
  expect(events[3]).toEqual({ type: "activity", activity: "working" });
  expect(events[5]).toMatchObject({ type: "text", text: "one" });
  // Codex's input tokens hold the cached ones.
  expect(events[7]).toEqual({
    type: "cache",
    call: { prompt: 13660, read: 8192, life: 1800, estimated: true },
  });

  await adapter.stop();
  await until((e) => e.type === "exit");
  expect(events.at(-1)).toEqual({ type: "exit", code: 0, signal: null });
});

// odd-message.jsonl is new-thread.jsonl with a turn/started that lacks its
// turn, as a newer Codex might send.
test("a message that the adapter cannot read is logged and skipped", async () => {
  const { adapter, until } = await replay("odd-message");
  await adapter.prompt({ text: "Reply with the word one.", images: [] });
  await until((e) => e.type === "turn-end");
  await adapter.stop();
});

test("a new thread from /clear reports its first call, though it bills less than the old thread", async () => {
  // new-thread.jsonl, then Codex's /new and a turn of 5,000 input tokens in
  // the new thread.
  const lines = (
    await readFile(
      new URL("fixtures/codex/new-thread.jsonl", import.meta.url),
      "utf8",
    )
  )
    .trim()
    .split("\n");
  const renamed = (line: string) =>
    line
      .replaceAll(THREAD, "01a1eefd-0000-7000-8000-000000000002")
      .replaceAll(
        "01a1eefd-94dd-7ea0-90d4-ee9c07500f57",
        "01a1eefd-0000-7000-8000-000000000003",
      );
  const turn = lines.slice(8).map((line) => {
    const entry = JSON.parse(renamed(line));
    const usage = entry.msg.params?.tokenUsage;
    for (const part of usage ? [usage.total, usage.last] : []) {
      part.inputTokens = 5000;
      part.cachedInputTokens = 0;
    }
    return JSON.stringify(entry);
  });
  const dir = await mkdtemp(join(tmpdir(), "codex-clear-"));
  const file = join(dir, "clear.jsonl");
  await writeFile(
    file,
    [
      ...lines,
      JSON.stringify({ dir: "in", msg: { id: 2, method: "thread/start" } }),
      ...lines.slice(6, 8).map(renamed),
      JSON.stringify({
        dir: "in",
        msg: { id: 90, method: "thread/unsubscribe" },
      }),
      JSON.stringify({ dir: "out", msg: { id: 90, result: {} } }),
      ...turn,
    ].join("\n"),
  );
  try {
    const { adapter, events, until } = await replay(file, { model: "unknown" });
    await adapter.prompt({ text: "Reply with the word one.", images: [] });
    await until((e) => e.type === "turn-end");
    await adapter.clear();
    await adapter.prompt({ text: "Reply with the word one.", images: [] });
    await until((e) => e.type === "turn-end", 2);
    expect(events.filter((e) => e.type === "cache")).toStrictEqual([
      { type: "cache", call: { prompt: 13660, read: 8192, life: null } },
      { type: "cache", call: { prompt: 5000, read: 0, life: null } },
    ]);
    await adapter.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a window goes in at the start, and /autocompact resumes the thread without a subscriber, with no turn", async () => {
  // new-thread.jsonl up to the thread's start, then the unsubscribe and a
  // resume, which answers as the start did.
  const lines = (
    await readFile(
      new URL("fixtures/codex/new-thread.jsonl", import.meta.url),
      "utf8",
    )
  )
    .trim()
    .split("\n");
  const started = JSON.parse(lines[6] as string);
  const dir = await mkdtemp(join(tmpdir(), "codex-window-"));
  const file = join(dir, "window.jsonl");
  await writeFile(
    file,
    [
      ...lines.slice(0, 8),
      { dir: "in", msg: { id: 90, method: "thread/unsubscribe" } },
      { dir: "out", msg: { id: 90, result: { status: "unsubscribed" } } },
      { dir: "in", msg: { id: 91, method: "thread/resume" } },
      { dir: "out", msg: { ...started.msg, id: 91 } },
    ]
      .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
      .join("\n"),
  );
  try {
    const { adapter, events, sent, sentAfter } = await replay(file, {
      compactWindow: 300_000,
    });
    expect(sent()[2].params.config).toEqual({
      model_auto_compact_token_limit: 300_000,
    });
    const before = events.length;
    await adapter.prompt({ text: "/autocompact auto", images: [] });
    const [unsubscribe, resume] = await sentAfter(3, 2);
    expect(unsubscribe).toMatchObject({
      method: "thread/unsubscribe",
      params: { threadId: THREAD },
    });
    expect(resume.method).toBe("thread/resume");
    expect(resume.params).toMatchObject({
      threadId: THREAD,
      excludeTurns: true,
    });
    expect(resume.params.config).toBeUndefined();
    expect(events.slice(before)).toEqual([
      { type: "settings", settings: { compactWindow: null } },
      { type: "activity", activity: "idle" },
    ]);
    await expect(
      adapter.prompt({ text: "/autocompact 5", images: [] }),
    ).rejects.toThrow("at least 100k");
    await adapter.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a resume continues the thread without loading its turns", async () => {
  const { adapter, events, sent, until } = await replay("resume-thread", {
    from: from(false),
  });
  const resume = sent()[2];
  expect(resume.method).toBe("thread/resume");
  expect(resume.params).toMatchObject({ threadId: THREAD, excludeTurns: true });
  expect(events[0]).toMatchObject({ conversation: { value: THREAD } });
  // The usage that the resume repeats is no new model call.
  await until((e) => e.type === "context");
  expect(events.some((e) => e.type === "cache")).toBe(false);
  await adapter.stop();
});

test("a fork names the new thread", async () => {
  const { adapter, events, sent } = await replay("fork-thread", {
    from: from(true),
  });
  const fork = sent()[2];
  expect(fork.method).toBe("thread/fork");
  expect(fork.params).toMatchObject({ threadId: THREAD, excludeTurns: true });
  expect(events[0]).toMatchObject({
    conversation: { value: "01a1eefd-bf48-7402-bbce-b975cd5134e3" },
  });
  await adapter.stop();
});

// resume-no-rollout.jsonl: Codex 0.172.0 resumes a thread that an earlier
// app-server started and that never got a turn, as after a close.
test("a resume of a thread that Codex never wrote starts a new thread", async () => {
  const { adapter, events, sent } = await replay("resume-no-rollout", {
    from: from(false, UNWRITTEN),
  });
  expect(sent().map((m) => m.method)).toEqual([
    "initialize",
    "initialized",
    "thread/resume",
    "thread/start",
  ]);
  expect(events[0]).toMatchObject({
    type: "conversation",
    conversation: { value: AFTER_RESUME },
  });
  await adapter.stop();
});

test("stop interrupts the running turn first", async () => {
  const { adapter, events, sent, until } = await replay("stop-in-call");
  await adapter.prompt({ text: "Run `sleep 20`.", images: [] });
  const start = await until((e) => e.type === "call-start");
  expect(start).toEqual({
    type: "call-start",
    call: {
      tool: "commandExecution",
      title: "/run/current-system/sw/bin/bash -lc 'sleep 20'",
      harnessId: "exec-a161eb83-9273-45c8-87ce-0607ae1342f8",
    },
  });
  await adapter.stop();
  const turn = sent().find((m) => m.method === "turn/start");
  const interrupt = sent().find((m) => m.method === "turn/interrupt");
  expect(interrupt.params).toEqual({
    threadId: turn.params.threadId,
    turnId: "01a1eefd-dfd5-70b0-a481-4d660a0bac70",
  });
  // The exit comes after the last line, which the holder relays.
  await until((e) => e.type === "exit");
  expect(events.map((e) => e.type).slice(-2)).toEqual(["turn-end", "exit"]);
});

// hung-interrupt.jsonl is stop-in-call.jsonl up to the interrupt, which
// gets no answer then, as from an app-server that hangs.
test("an interrupt and a stop end also when Codex answers no interrupt", async () => {
  for (const call of ["interrupt", "stop"] as const) {
    const { adapter, until } = await replay("hung-interrupt", {}, 200);
    await adapter.prompt({ text: "Run `sleep 20`.", images: [] });
    await until((e) => e.type === "call-start");
    const before = Date.now();
    await adapter[call]();
    // The wait for the turn's end gives up after 200 ms here, 2 s in use.
    expect(Date.now() - before).toBeLessThan(1200);
    if (call === "interrupt") await adapter.stop();
  }
});

test("a death in a turn reports the signal", async () => {
  const { adapter, until } = await replay("dies-in-call");
  await adapter.prompt({ text: "Run `sleep 20`.", images: [] });
  await until((e) => e.type === "call-start");
  expect(await until((e) => e.type === "exit")).toEqual({
    type: "exit",
    code: null,
    signal: "SIGKILL",
  });
  await expect(adapter.prompt({ text: "x", images: [] })).rejects.toThrow(
    "ended by the signal SIGKILL",
  );
});

// unknown-request.jsonl is a recorded approval, renamed by hand, and
// subagent-request.jsonl the same approval from another thread.
for (const [recording, method] of [
  ["unknown-request", "item/tool/call"],
  ["subagent-request", "item/commandExecution/requestApproval"],
]) {
  test(`${recording}: the request is declined with a note`, async () => {
    const { adapter, events, sent, until } = await replay(recording as string);
    await adapter.prompt({ text: "Run `touch x.txt`.", images: [] });
    await until((e) => e.type === "turn-end");
    expect(events).toContainEqual({
      type: "note",
      text: `declined the Codex request ${method}, which the runner does not answer`,
    });
    expect(sent().find((m) => m.method === undefined)).toMatchObject({
      id: 0,
      error: { message: "all-my-agents declines this request" },
    });
    expect(events.map((e) => e.type)).not.toContain("request");
    await adapter.stop();
  });
}

test("an MCP tool's approval and its form come as requests, and the answers go back as its content", async () => {
  const { adapter, sent, until } = await replay("mcp-form", {
    permissionMode: "auto",
  });
  await adapter.prompt({ text: "Call order_cake.", images: [] });
  // Codex asks before an MCP tool runs, through a form without fields.
  const approval = await until((e) => e.type === "request");
  if (approval.type !== "request") throw new Error("no request");
  expect(approval.request.question.questions).toMatchObject([
    {
      question: 'Allow the cakes MCP server to run tool "order_cake"?',
      options: [{ label: "Accept" }, { label: "Decline" }],
    },
  ]);
  await adapter.answer("0", [{ picks: [0], text: "" }]);
  const form = await until((e) => e.type === "request", 2);
  if (form.type !== "request") throw new Error("no request");
  // Codex sorts the fields by name.
  expect(form.request).toMatchObject({ kind: "form", harnessId: "1" });
  expect(form.request.question.questions.map((q) => q.id)).toEqual([
    "candles",
    "count",
    "flavor",
    "name",
    "toppings",
  ]);
  await adapter.answer("1", [
    { picks: [0], text: "" },
    { picks: [], text: "2" },
    { picks: [1], text: "" },
    { picks: [], text: "Robert" },
    { picks: [0, 1], text: "" },
  ]);
  await until((e) => e.type === "turn-end");
  expect(sent().filter((m) => m.method === undefined && m.id < 2)).toEqual([
    { id: 0, result: { content: {}, action: "accept" } },
    {
      id: 1,
      result: {
        action: "accept",
        content: {
          candles: true,
          count: 2,
          flavor: "lemon",
          name: "Robert",
          toppings: ["nuts", "cream"],
        },
      },
    },
  ]);
  await adapter.stop();
});

test("an MCP form that names a link shows it, and Accept goes on", async () => {
  const { adapter, events, sent, until } = await replay("mcp-url", {
    permissionMode: "auto",
  });
  await adapter.prompt({ text: "Call sign_in.", images: [] });
  await until((e) => e.type === "request");
  await adapter.answer("0", [{ picks: [0], text: "" }]);
  const link = await until((e) => e.type === "request", 2);
  if (link.type !== "request") throw new Error("no request");
  expect(link.request.question.questions[0]).toMatchObject({
    url: "https://example.org/cake-login",
  });
  await adapter.answer("1", [{ picks: [0], text: "" }]);
  await until((e) => e.type === "turn-end");
  expect(sent().find((m) => m.method === undefined && m.id === 1)).toEqual({
    id: 1,
    result: { content: null, action: "accept" },
  });
  expect(events.some((e) => e.type === "note")).toBe(false);
  await adapter.stop();
});

/** The requests that the adapter put into the record, oldest first. */
const requestsOf = (events: AdapterEvent[]) =>
  events.flatMap((e) => (e.type === "request" ? [e.request] : []));

test("a command approval offers Codex's decisions, and a reason follows a denial", async () => {
  const { adapter, events, sent, sentAfter, until } = await replay(
    "command-approval",
    {
      permissionMode: "read-only",
    },
  );
  await adapter.prompt({ text: "Run `touch a.txt`.", images: [] });
  const turn = sent().at(-1);
  expect(turn.params).toMatchObject({
    approvalPolicy: "on-request",
    sandboxPolicy: { type: "readOnly" },
    collaborationMode: { mode: "default", settings: { model: "gpt-6-luna" } },
  });
  await until((e) => e.type === "request");
  const [request] = requestsOf(events);
  expect(request).toMatchObject({
    kind: "permission",
    harnessId: "0",
    question: {
      agent: "codex",
      tool: "Command",
      callId: "exec-bd714a96-8875-4806-9b02-c86ed6f09b07",
      questions: [
        {
          header: "Command",
          question:
            "Run `/run/current-system/sw/bin/bash -lc 'touch a.txt'`?\n\nMay I create a.txt by running touch outside the read only sandbox?",
          other: true,
        },
      ],
    },
  });
  expect(request?.question.questions[0]?.options.map((o) => o.label)).toEqual([
    "Allow",
    "Allow, and always allow commands that start with `touch a.txt`",
    "Deny and stop the turn",
  ]);
  let before = sent().length;
  await adapter.answer("0", [{ picks: [0], text: "" }]);
  expect(await sentAfter(before)).toEqual([
    { id: 0, result: { decision: "accept" } },
  ]);
  await until((e) => e.type === "turn-end");

  // This approval offers no decline, so the reason follows the cancel's
  // end of the turn as a new turn.
  await adapter.prompt({ text: "Run `touch b.txt`.", images: [] });
  await until((e) => e.type === "request", 2);
  before = sent().length;
  await adapter.answer("1", [{ picks: [], text: "Reply with skipped." }]);
  expect(await sentAfter(before, 2)).toMatchObject([
    { id: 1, result: { decision: "cancel" } },
    {
      method: "turn/start",
      params: { input: [{ type: "text", text: "Reply with skipped." }] },
    },
  ]);
  await until((e) => e.type === "turn-end", 3);
  await adapter.stop();
});

test("a file approval shows the change, and a reason steers after a decline", async () => {
  const { adapter, events, sent, sentAfter, until } = await replay(
    "file-approval",
    {
      permissionMode: "read-only",
    },
  );
  await adapter.prompt({ text: "Create note.txt.", images: [] });
  await until((e) => e.type === "request");
  const [question] = requestsOf(events)[0]?.question.questions ?? [];
  expect(question?.question).toBe(
    "Make these changes?\n\n/tmp/ama-exp/codex/proj/note.txt\n\n```diff\nhi\n```",
  );
  expect(question?.options.map((o) => o.label)).toEqual([
    "Allow",
    "Allow for this session",
    "Deny",
    "Deny and stop the turn",
  ]);
  let before = sent().length;
  await adapter.answer("0", [{ picks: [], text: "Name it memo.txt." }]);
  expect(await sentAfter(before, 2)).toMatchObject([
    { id: 0, result: { decision: "decline" } },
    {
      method: "turn/steer",
      params: { input: [{ type: "text", text: "Name it memo.txt." }] },
    },
  ]);
  await until((e) => e.type === "request", 2);
  before = sent().length;
  await adapter.answer("1", [{ picks: [1], text: "" }]);
  expect(await sentAfter(before)).toEqual([
    { id: 1, result: { decision: "acceptForSession" } },
  ]);
  await until((e) => e.type === "turn-end");
  await adapter.stop();
});

test("a permissions request grants what it asks for, for the turn or the session", async () => {
  const { adapter, events, sent, sentAfter, until } = await replay(
    "permissions",
    {
      permissionMode: "read-only",
    },
  );
  await adapter.prompt({ text: "Ask for write access.", images: [] });
  await until((e) => e.type === "request");
  const [question] = requestsOf(events)[0]?.question.questions ?? [];
  expect(question?.options.map((o) => o.label)).toEqual([
    "Allow for this turn",
    "Allow for this session",
    "Deny",
  ]);
  const before = sent().length;
  await adapter.answer("0", [{ picks: [0], text: "" }]);
  expect(await sentAfter(before)).toMatchObject([
    {
      id: 0,
      result: {
        permissions: { fileSystem: { write: ["/tmp/ama-exp/codex/proj"] } },
        scope: "turn",
      },
    },
  ]);
  await until((e) => e.type === "turn-end");
  await adapter.stop();
});

test("requestUserInput keeps its questions, and its answer names the option", async () => {
  const { adapter, events, sent, sentAfter, until } =
    await replay("request-user-input");
  await adapter.prompt({ text: "Ask me for a color.", images: [] });
  await until((e) => e.type === "request");
  expect(requestsOf(events)[0]).toEqual({
    kind: "choice",
    harnessId: "0",
    question: {
      agent: "codex",
      tool: "request_user_input",
      callId: "call_705666cccf534e77bfa0841c65888ad4",
      questions: [
        {
          id: "color",
          header: "Color",
          question: "Which color do you like?",
          options: [
            { label: "Red", description: "Choose red.", preview: "" },
            { label: "Green", description: "Choose green.", preview: "" },
          ],
          multiSelect: false,
          other: true,
          secret: false,
        },
      ],
    },
    endsAt: null,
    endsWithPrompt: false,
  });
  const before = sent().length;
  await adapter.answer("0", [{ picks: [1], text: "" }]);
  expect(await sentAfter(before)).toEqual([
    { id: 0, result: { answers: { color: { answers: ["Green"] } } } },
  ]);
  await until((e) => e.type === "turn-end");
  await adapter.stop();
});

// secret-question.jsonl is request-user-input.jsonl with isSecret set by
// hand: Codex's model would not mark a question as secret.
test("a secret question says so, and a text answers it", async () => {
  const { adapter, events, sent, sentAfter, until } =
    await replay("secret-question");
  await adapter.prompt({ text: "Ask me for a color.", images: [] });
  await until((e) => e.type === "request");
  expect(requestsOf(events)[0]?.question.questions[0]?.secret).toBe(true);
  const before = sent().length;
  await adapter.answer("0", [{ picks: [], text: "teal" }]);
  expect(await sentAfter(before)).toEqual([
    { id: 0, result: { answers: { color: { answers: ["teal"] } } } },
  ]);
  await until((e) => e.type === "turn-end");
  await adapter.stop();
});

// request-resolved.jsonl is request-user-input.jsonl, cut after the request,
// with Codex's serverRequest/resolved moved up to it by hand.
test("a request that Codex ends goes away", async () => {
  const { adapter, sent, until } = await replay("request-resolved");
  await adapter.prompt({ text: "Ask me for a color.", images: [] });
  expect(await until((e) => e.type === "request-gone")).toEqual({
    type: "request-gone",
    harnessId: "0",
  });
  const before = sent().length;
  await adapter.answer("0", [{ picks: [1], text: "" }]);
  expect(sent().length).toBe(before);
  await adapter.stop();
});

test("an async question's answer steers the running turn", async () => {
  const { adapter, events, sent, sentAfter, until } =
    await replay("async-question");
  await adapter.prompt({ text: "Ask me for a fruit.", images: [] });
  await until((e) => e.type === "request");
  const id = "call_01859b3cf58e44509ee960b8280b4241";
  expect(requestsOf(events)[0]).toMatchObject({
    kind: "choice",
    harnessId: id,
    question: {
      tool: "request_user_input_async",
      callId: id,
      questions: [
        {
          id: "Which fruit do you like?",
          question: "Which fruit do you like?",
          options: [{ label: "Apple" }, { label: "Pear" }],
          other: true,
        },
      ],
    },
  });
  await until((e) => e.type === "call-start");
  const before = sent().length;
  await adapter.answer(id, [{ picks: [1], text: "" }]);
  const reply = JSON.stringify([
    {
      answer: "Pear",
      question: "Which fruit do you like?",
      questionItemId: JSON.stringify(["request_user_input_async", id, 0]),
    },
  ]);
  expect(await sentAfter(before)).toMatchObject([
    {
      method: "turn/steer",
      params: {
        input: [
          {
            type: "text",
            text: `<send_user_message_question_reply>\n${reply}\n</send_user_message_question_reply>`,
          },
        ],
      },
    },
  ]);
  await until((e) => e.type === "turn-end");
  expect(events.map((e) => e.type)).not.toContain("request-gone");
  await adapter.stop();
});

test("a prompt that is no answer ends the async question", async () => {
  const { adapter, until } = await replay("async-question");
  await adapter.prompt({ text: "Ask me for a fruit.", images: [] });
  await until((e) => e.type === "call-start");
  await adapter.steer({ text: "Never mind.", images: [] });
  expect(await until((e) => e.type === "request-gone")).toEqual({
    type: "request-gone",
    harnessId: "call_01859b3cf58e44509ee960b8280b4241",
  });
  await adapter.stop();
});

test("a plan asks at the turn's end, and its Yes goes back to the mode before", async () => {
  const { adapter, events, sent, until } = await replay("plan-mode", {
    permissionMode: "auto",
  });
  await adapter.set({ permissionMode: "plan" });
  await adapter.prompt({ text: "Plan plan.txt.", images: [] });
  expect(sent().at(-1).params).toMatchObject({
    approvalPolicy: "on-request",
    sandboxPolicy: { type: "readOnly" },
    collaborationMode: { mode: "plan" },
  });
  await until((e) => e.type === "turn-end");
  const ask = events.findIndex((e) => e.type === "request");
  // Before the turn's end, so that the runner sends no queued prompt.
  expect(ask).toBe(events.findIndex((e) => e.type === "turn-end") - 1);
  const [request] = requestsOf(events);
  expect(request).toMatchObject({
    kind: "plan",
    harnessId: "01a1ef18-4845-75a3-8b8d-d67803b3d83a-plan",
    endsWithPrompt: true,
    question: { tool: "plan" },
  });
  const [question] = request?.question.questions ?? [];
  expect(question?.question).toStartWith("# Create `plan.txt`");
  expect(question?.options.map((o) => o.label)).toEqual([
    "Yes, implement this plan",
    "No, stay in Plan mode",
  ]);

  await adapter.answer(request?.harnessId as string, [
    { picks: [0], text: "" },
  ]);
  expect(events).toContainEqual({
    type: "settings",
    settings: { permissionMode: "auto" },
  });
  expect(sent().at(-1).params).toMatchObject({
    input: [{ type: "text", text: "Implement the plan." }],
    sandboxPolicy: { type: "workspaceWrite" },
    collaborationMode: { mode: "default" },
  });
  await until((e) => e.type === "turn-end", 2);
  await adapter.stop();
});

test("a text to a plan goes in as a prompt in plan mode, and No sends nothing", async () => {
  const { adapter, events, sent, sentAfter, until } = await replay(
    "plan-text",
    { permissionMode: "plan" },
  );
  await adapter.prompt({ text: "Plan plan.txt.", images: [] });
  await until((e) => e.type === "request");
  let before = sent().length;
  const first = requestsOf(events)[0]?.harnessId as string;
  await adapter.answer(first, [{ picks: [], text: "Make it farewell." }]);
  expect(await sentAfter(before)).toMatchObject([
    {
      method: "turn/start",
      params: {
        input: [{ type: "text", text: "Make it farewell." }],
        collaborationMode: { mode: "plan" },
      },
    },
  ]);
  await until((e) => e.type === "request", 2);
  before = sent().length;
  await adapter.answer(requestsOf(events)[1]?.harnessId as string, [
    { picks: [1], text: "" },
  ]);
  await Bun.sleep(50);
  expect(sent().length).toBe(before);
  // Only the start's, which names no mode.
  expect(events.filter((e) => e.type === "settings")).toHaveLength(1);
  await adapter.stop();
});

// failed-turn.jsonl is a live turn with a model that the proxy does not know.
test("a failed turn leaves a note with Codex's reason", async () => {
  const { adapter, events, until } = await replay("failed-turn");
  await adapter.prompt({ text: "Reply with the word three.", images: [] });
  await until((e) => e.type === "turn-end");
  expect(events).toContainEqual({
    type: "note",
    text: "the turn failed: unknown provider for model gpt-6-nonexistent",
  });
  await adapter.stop();
});

test("a mode that Codex does not have is refused", async () => {
  await expect(
    replay("new-thread", { permissionMode: "yolo" }),
  ).rejects.toThrow("Codex has no permission mode yolo");
  const { adapter } = await replay("new-thread");
  await expect(adapter.set({ permissionMode: "yolo" })).rejects.toThrow(
    "Codex has no permission mode yolo",
  );
  await adapter.stop();
});

test("a turn takes the images, the model, and the effort, and the context follows", async () => {
  const { adapter, events, sent, until } = await replay("turn-inputs", {
    model: "gpt-6-luna",
    effort: "low",
  });
  expect(sent()[2].params).toMatchObject({ model: "gpt-6-luna" });
  await adapter.prompt({ text: "What color?", images: ["blue.png"] });
  await until((e) => e.type === "turn-end");
  expect(sent()[3].params).toMatchObject({
    input: [
      { type: "text", text: "What color?" },
      { type: "localImage", path: join(tmpdir(), "blue.png") },
    ],
    model: "gpt-6-luna",
    effort: "low",
  });
  expect(events).toContainEqual({
    type: "context",
    tokens: 13700,
    window: 258400,
  });

  // A changed setting goes with the next turn.
  await adapter.set({ effort: "medium" });
  await adapter.prompt({ text: "$say-word", images: [] });
  await until((e) => e.type === "turn-end", 2);
  expect(sent()[4].method).toBe("skills/list");
  expect(sent()[5].params).toMatchObject({
    input: [
      { type: "text", text: "$say-word" },
      {
        type: "skill",
        name: "say-word",
        path: "/tmp/ama-exp/codex/codex-home/skills/say-word/SKILL.md",
      },
    ],
    effort: "medium",
  });
});

test("/compact compacts, and its turn is no turn of the agent", async () => {
  const { adapter, events, sent, until } = await replay("turn-inputs");
  await adapter.prompt({ text: "What color?", images: [] });
  await until((e) => e.type === "turn-end");
  await adapter.prompt({ text: "$say-word", images: [] });
  await until((e) => e.type === "turn-end", 2);
  const before = events.length;
  await adapter.prompt({ text: "/compact", images: [] });
  // The first idle is the start's.
  await until((e) => e.type === "activity" && e.activity === "idle", 2);
  expect(sent().at(-1).method).toBe("thread/compact/start");
  expect(events.slice(before).map((e) => e.type)).not.toContain("turn-end");
  // One event per billed call: a turn's start repeats the usage before it,
  // and the compaction's last update bills nothing.
  await until((e) => e.type === "context", 5);
  expect(events.filter((e) => e.type === "cache")).toEqual([
    {
      type: "cache",
      call: { prompt: 13695, read: 0, life: 1800, estimated: true },
    },
    {
      type: "cache",
      call: { prompt: 13795, read: 0, life: 1800, estimated: true },
    },
    {
      type: "cache",
      call: { prompt: 13896, read: 13568, life: 1800, estimated: true },
    },
  ]);
  await adapter.stop();
});

test("a steer goes into the running turn, and an interrupt ends it", async () => {
  const { adapter, events, sent, until } = await replay("steer-interrupt", {
    model: "gpt-6.3-astra",
  });
  await adapter.set({ fast: true });
  await adapter.prompt({ text: "Run `sleep 6`.", images: [] });
  await until((e) => e.type === "call-start");
  await adapter.set({ model: "gpt-6-luna", fast: false });
  await adapter.steer({ text: "Also add the word beta.", images: [] });
  const turn = sent().find((m) => m.method === "turn/start");
  expect(sent().at(-1)).toMatchObject({
    method: "turn/steer",
    params: {
      threadId: turn.params.threadId,
      expectedTurnId: "01a1ef03-06a0-7d01-83e6-0b7eaf20dce1",
    },
  });
  await until((e) => e.type === "turn-end");
  // The running turn's calls cannot warm the next model's cache.
  expect(events.some((e) => e.type === "cache")).toBe(false);

  await adapter.prompt({ text: "Run `sleep 30`.", images: [] });
  await until((e) => e.type === "call-start", 2);
  expect(
    sent()
      .filter((m) => m.method === "turn/start")
      .map((m) => m.params.serviceTierForTurn),
  ).toEqual(["priority", "default"]);
  await adapter.interrupt();
  expect(sent().at(-1).method).toBe("turn/interrupt");
  await until((e) => e.type === "turn-end", 2);
  expect(await until((e) => e.type === "cache")).toMatchObject({
    call: { life: 1800, estimated: true },
  });
  await adapter.stop();
});

/** The text of each streamed reply, by its item's ID. */
function streamed(events: AdapterEvent[]): Record<string, string> {
  const texts: Record<string, string> = {};
  for (const e of events) {
    if (e.type === "text") texts[e.id] = (texts[e.id] ?? "") + e.text;
  }
  return texts;
}

/** The text of each reply that Codex completed in a recording, by its item's ID. */
async function completedReplies(file: string): Promise<Record<string, string>> {
  const texts: Record<string, string> = {};
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    const item = line && JSON.parse(line).msg?.params?.item;
    if (
      JSON.parse(line || "{}").msg?.method === "item/completed" &&
      item?.type === "agentMessage" &&
      item.delivery !== "async"
    ) {
      texts[item.id] = item.text;
    }
  }
  return texts;
}

/** Steers the turn of steer-interrupt.jsonl, and interrupts the next one. */
async function steerAndInterrupt(run: Awaited<ReturnType<typeof replay>>) {
  const { adapter, until } = run;
  await adapter.prompt({ text: "Run `sleep 6`.", images: [] });
  await until((e) => e.type === "call-start");
  await adapter.steer({ text: "Also add the word beta.", images: [] });
  await until((e) => e.type === "turn-end");
  await adapter.prompt({ text: "Run `sleep 30`.", images: [] });
  await until((e) => e.type === "call-start", 2);
  await adapter.interrupt();
  await until((e) => e.type === "turn-end", 2);
  await adapter.stop();
}

test("a reply streams under its item's ID, as the rollout names it", async () => {
  const file = new URL("fixtures/codex/steer-interrupt.jsonl", import.meta.url)
    .pathname;
  const run = await replay(file);
  await steerAndInterrupt(run);
  const texts = await completedReplies(file);
  expect(Object.keys(texts)).toHaveLength(2);
  expect(streamed(run.events)).toEqual(texts);
});

test("a legacy thread's reply streams nothing, since its rollout names no item", async () => {
  // The same lines, from an app-server that opened a thread of Codex 0.140.
  const file = join(
    await mkdtemp(join(tmpdir(), "ama-codex-")),
    "legacy.jsonl",
  );
  const lines = await readFile(
    new URL("fixtures/codex/steer-interrupt.jsonl", import.meta.url),
    "utf8",
  );
  await writeFile(
    file,
    lines.replaceAll('"historyMode":"paginated"', '"historyMode":"legacy"'),
  );
  const run = await replay(file);
  await steerAndInterrupt(run);
  expect(streamed(run.events)).toEqual({});
  await rm(join(file, ".."), { recursive: true });
});

test("an async question's text streams nothing: it shows as its question", async () => {
  const { adapter, events, until } = await replay("async-question");
  await adapter.prompt({ text: "Ask me for a fruit.", images: [] });
  await until((e) => e.type === "call-start");
  await adapter.answer("call_01859b3cf58e44509ee960b8280b4241", [
    { picks: [1], text: "" },
  ]);
  await until((e) => e.type === "turn-end");
  await adapter.stop();
  // Only the reply after the answer streams.
  expect(Object.keys(streamed(events))).toEqual([
    "msg_0669fe0824e64303016afdb87d5b6087d2896249d1b8af1945",
  ]);
});

test("an async message without questions asks nothing", async () => {
  // The question's item of async-question.jsonl, as Codex's
  // send_message_to_user_async sends one: a message without questions.
  const file = join(await mkdtemp(join(tmpdir(), "ama-codex-")), "tell.jsonl");
  const lines = await readFile(
    new URL("fixtures/codex/async-question.jsonl", import.meta.url),
    "utf8",
  );
  const questions =
    '"questions":[{"title":"Which fruit do you like?","options":["Apple","Pear"]}]';
  expect(lines).toContain(questions);
  await writeFile(file, lines.replaceAll(questions, '"questions":null'));
  const { adapter, events, until } = await replay(file);
  await adapter.prompt({ text: "Ask me for a fruit.", images: [] });
  await until((e) => e.type === "call-start");
  expect(events.filter((e) => e.type === "request")).toEqual([]);
  await adapter.stop();
  await rm(join(file, ".."), { recursive: true });
});

// steer-after-end.jsonl joins two recorded turns with the refusal that Codex
// gave a late steer in a live run: the turn ended just
// before the steer came.
test("a steer that finds no running turn starts one", async () => {
  const { adapter, events, sent, until } = await replay("steer-after-end");
  await adapter.prompt({ text: "Reply with the word one.", images: [] });
  await until((e) => e.type === "context");
  await adapter.steer({ text: "Reply with the word two.", images: [] });
  expect(
    sent()
      .map((m) => m.method)
      .slice(-2),
  ).toEqual(["turn/steer", "turn/start"]);
  const end = events.findIndex((e) => e.type === "turn-end");
  expect(events[end + 1]).toEqual({ type: "activity", activity: "working" });
  await until((e) => e.type === "turn-end", 2);
  await adapter.stop();
});

test("a rewind reverts the thread before the prompt's turn", async () => {
  const { adapter, sent, sentAfter, until } = await replay("revert");
  await adapter.prompt({ text: "Reply with the word one.", images: [] });
  await until((e) => e.type === "turn-end");
  await adapter.prompt({ text: "Reply with the word two.", images: [] });
  await until((e) => e.type === "turn-end", 2);
  const turn = "01a1ef1c-c01b-7480-aa21-78e18fe17997";
  await expect(adapter.rewind(turn, true)).rejects.toThrow(
    "Codex cannot put the files back",
  );
  const before = sent().length;
  await adapter.rewind(turn, false);
  expect(await sentAfter(before)).toEqual([
    {
      // This logic's tag and its count, which the reads of the MCP
      // servers also raise.
      id: expect.stringMatching(/^[0-9a-f]{8}-\d+$/),
      method: "thread/revert",
      params: {
        threadId: "01a1ef1c-b81d-7a11-9212-78cbd8fd88b9",
        beforeTurnId: turn,
      },
    },
  ]);
  await adapter.prompt({ text: "Did you reply with two?", images: [] });
  await until((e) => e.type === "turn-end", 3);
  await adapter.stop();
});

// legacy-revert.jsonl resumes a copy of a rollout of Codex 0.140, with its
// preview taken out by hand.
test("a rewind of a thread from before Codex 0.147 is refused with a note", async () => {
  const { adapter, events, sent } = await replay("legacy-revert", {
    from: from(false),
  });
  const text =
    "cannot rewind: Codex rewinds only threads that Codex 0.147 or later wrote";
  await expect(adapter.rewind("any-turn", false)).rejects.toThrow(text);
  expect(events).toContainEqual({ type: "note", text });
  expect(sent().map((m) => m.method)).not.toContain("thread/revert");
  await adapter.stop();
});

/** The folders of skills that the adapter named to Codex. */
const named = (logs: string[]) =>
  logs
    .filter((line) => line.startsWith("codex: skills "))
    .map((line) => JSON.parse(line.slice("codex: skills ".length)).params);

test("a start names the folder of the app's skills to Codex", async () => {
  const started = await replay("new-thread");
  expect(named(started.logs)).toEqual([
    { extraRoots: [join(tmpdir(), "plugin", "skills")] },
  ]);
  await started.adapter.stop();
});

test("an attach skips initialize, and answers an approval that thread/resume sends again", async () => {
  // command-approval up to its first approval. Then the next logic's
  // resume, whose answer is the thread's start answer with the status of a
  // thread that waits on an approval, the approval again under its ID, as
  // Codex 0.170.0 sent it (E-codex, F5), and the rest of the turn.
  const fixture = new URL(
    "fixtures/codex/command-approval.jsonl",
    import.meta.url,
  );
  const all = (await readFile(fixture, "utf8")).trim().split("\n");
  const line = (n: number) => JSON.parse(all[n - 1] as string);
  const started = line(6).msg.result;
  const thread = started.thread.id;
  const turn = line(11).msg.result.turn.id;
  const waiting = { type: "active", activeFlags: ["waitingOnApproval"] };
  const attach = [
    { dir: "in", msg: { id: "r", method: "thread/resume" } },
    {
      dir: "out",
      msg: {
        id: "r",
        result: { ...started, thread: { ...started.thread, status: waiting } },
      },
    },
    line(37),
    { dir: "in", msg: { id: "t", method: "thread/turns/list" } },
    {
      dir: "out",
      msg: { id: "t", result: { data: [{ id: turn, status: "inProgress" }] } },
    },
  ].map((l) => JSON.stringify(l));
  const dir = await mkdtemp(join(tmpdir(), "ama-codex-"));
  const file = join(dir, "attach.jsonl");
  await writeFile(
    file,
    [...all.slice(0, 37), ...attach, ...all.slice(37, 51)].join("\n"),
  );

  const holder = holderHere();
  // A logic that passed its health check, and dies later.
  const passed = holder.link();
  passed.ready();
  const first = await replay(file, {
    spawn: passed.spawn,
    permissionMode: "read-only",
  });
  await first.adapter.prompt({ text: "Run `touch a.txt`.", images: [] });
  const [asked] = requestsOf(
    await first.until((e) => e.type === "request").then(() => first.events),
  );
  // The first logic dies with the approval open.
  holder.detach();

  const link = holder.link();
  let held = link.held;
  const second = await replay(file, {
    spawn: (spec) => {
      const taken = held?.process;
      held = null;
      return taken ?? link.spawn(spec);
    },
    attach: {
      // An empty async question of an earlier logic drops out.
      requests: [
        ...(asked ? [asked] : []),
        {
          kind: "choice",
          harnessId: "call_empty",
          question: {
            agent: "codex",
            tool: "request_user_input_async",
            callId: "call_empty",
            questions: [],
          },
          endsAt: null,
          endsWithPrompt: true,
        },
      ],
      working: true,
    },
    from: {
      conversation: {
        source: "ama:codex",
        agent: "codex",
        kind: "id",
        value: thread,
        configDir: "/codex-home",
      },
      fork: false,
    },
    permissionMode: "read-only",
  });
  const [resume, list] = second.sent().slice(-2);
  expect(resume).toMatchObject({
    method: "thread/resume",
    params: { threadId: thread, excludeTurns: true },
  });
  // The IDs of the two logics differ.
  expect(resume.id.split("-")[0]).not.toBe(first.sent()[0].id.split("-")[0]);
  // The next logic names the app's skills again, for an agent from before them.
  expect(named(second.logs)).toEqual([
    { extraRoots: [join(tmpdir(), "plugin", "skills")] },
  ]);
  expect(list).toMatchObject({
    method: "thread/turns/list",
    params: { threadId: thread, limit: 1 },
  });
  expect(second.events.find((e) => e.type === "state")).toEqual({
    type: "state",
    working: true,
    requests: ["0"],
  });
  expect(requestsOf(second.events).map((r) => r.harnessId)).toEqual(["0"]);
  await second.adapter.answer("0", [{ picks: [0], text: "" }]);
  await second.until((e) => e.type === "turn-end");
  await rm(dir, { recursive: true });
  expect(second.sent().at(-1)).toEqual({
    id: 0,
    result: { decision: "accept" },
  });
});

// attach-no-rollout.jsonl: Codex 0.172.0 starts a thread for one logic, and
// the next logic attaches before the thread's first turn, as at a reload.
test("an attach to a thread that Codex has not written yet starts a new thread in its place", async () => {
  const holder = holderHere();
  const passed = holder.link();
  passed.ready();
  const first = await replay("attach-no-rollout", { spawn: passed.spawn });
  expect(first.events[0]).toMatchObject({
    conversation: { value: UNWRITTEN },
  });
  holder.detach();

  const link = holder.link();
  let held = link.held;
  const second = await replay("attach-no-rollout", {
    spawn: (spec) => {
      const taken = held?.process;
      held = null;
      return taken ?? link.spawn(spec);
    },
    attach: { requests: [], working: false },
    from: from(false, UNWRITTEN),
  });
  expect(
    second
      .sent()
      .slice(-3)
      .map((m) => [m.method, m.params.threadId]),
  ).toEqual([
    ["thread/resume", UNWRITTEN],
    ["thread/unsubscribe", UNWRITTEN],
    ["thread/start", undefined],
  ]);
  expect(second.events).toEqual([
    { type: "state", working: false, requests: [] },
    {
      type: "conversation",
      conversation: {
        source: "ama:codex",
        agent: "codex",
        kind: "id",
        value: AFTER_ATTACH,
        configDir: "/codex-home",
      },
    },
    { type: "settings", settings: { model: "gpt-6-luna" } },
  ]);
  await second.adapter.stop();
});

test("an active attach reports cache usage only if the next turn keeps the running model", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-codex-"));
  const file = join(dir, "active.jsonl");
  const running = "gpt-6.3-astra";
  const thread = { id: THREAD, status: { type: "active" } };
  const turn = { id: "busy", status: "inProgress" };
  const last = { inputTokens: 120_000, cachedInputTokens: 119_000 };
  try {
    await writeFile(
      file,
      [
        ...rpc("thread/resume", { thread, model: running }),
        ...rpc("thread/turns/list", { data: [turn] }),
        // The adapter probes MCP after it has restored the running turn.
        ...rpc("mcpServerStatus/list", { data: [] }),
        notify("thread/tokenUsage/updated", {
          turnId: turn.id,
          tokenUsage: { total: last, last },
        }),
        notify("turn/completed", { turn: { ...turn, status: "completed" } }),
      ].join("\n"),
    );
    for (const model of [null, running, "gpt-6-luna"]) {
      const { adapter, events, until } = await replay(file, {
        from: from(false),
        attach: { requests: [], working: true },
        model,
      });
      await until((e) => e.type === "turn-end");
      const settings: AdapterEvent = {
        type: "settings",
        settings: { model: running },
      };
      expect(events.filter((e) => e.type === "settings")).toEqual(
        model === null ? [settings] : [],
      );
      const cache = events.find((e) => e.type === "cache");
      if (model === "gpt-6-luna") expect(cache).toBeUndefined();
      else
        expect(cache?.call).toEqual({
          prompt: 120_000,
          read: 119_000,
          life: 7200,
          estimated: true,
        });
      await adapter.set({ model: null });
      expect(events.at(-1)).toEqual(settings);
      await adapter.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("warmCache samples the last finished turn with inherited settings and reports only complete usage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-codex-"));
  const file = join(dir, "warm.jsonl");
  const thread = await readFile(
    new URL("fixtures/codex/new-thread.jsonl", import.meta.url),
    "utf8",
  );
  const list = (data: object[]) => rpc("thread/turns/list", { data });
  const finished = list([{ id: "last", status: "completed" }]);
  const invalid = [
    { inputTokens: 120_000, cachedInputTokens: null },
    { cachedInputTokens: 119_000 },
    { inputTokens: 100.5, cachedInputTokens: 100 },
    { inputTokens: 100, cachedInputTokens: -1 },
    { inputTokens: 100, cachedInputTokens: 99.5 },
    { inputTokens: 100, cachedInputTokens: 101 },
  ];
  await writeFile(
    file,
    [
      thread.trim(),
      ...list([]),
      ...list([{ id: "busy", status: "inProgress" }]),
      ...finished,
      ...rpc("thread/sample", {
        inputTokens: 120_000,
        cachedInputTokens: 119_000,
        outputTokens: 5,
      }),
      ...invalid.flatMap((usage) => [
        ...finished,
        ...rpc("thread/sample", usage),
      ]),
      finished[0],
      notify("turn/started", { turn: { id: "new" } }),
      finished[1],
      ...rpc("mcpServerStatus/list", { data: [] }),
      notify("turn/completed", { turn: { id: "new", status: "completed" } }),
    ].join("\n"),
  );
  try {
    const { adapter, sent, until } = await replay(file, {
      model: "gpt-6.3-astra",
      effort: "high",
    });
    await adapter.prompt({ text: "hi", images: [] });
    await until((e) => e.type === "turn-end");
    const prompt = "Refresh the cache";
    if (!adapter.warmCache) throw new Error("missing Codex warmCache");
    await expect(adapter.warmCache(prompt)).rejects.toThrow(
      "Codex thread has no finished turn yet",
    );
    await expect(adapter.warmCache(prompt)).rejects.toThrow(
      "Codex works on a turn",
    );
    expect(await adapter.warmCache(prompt)).toEqual({
      prompt: 120_000,
      read: 119_000,
    });
    for (const _ of invalid) expect(await adapter.warmCache(prompt)).toBeNull();
    expect(
      sent()
        .slice(-2)
        .map(({ method, params }) => ({ method, params })),
    ).toStrictEqual([
      { method: "thread/turns/list", params: { threadId: THREAD, limit: 1 } },
      {
        method: "thread/sample",
        params: { threadId: THREAD, expectedTurnId: "last", prompt },
      },
    ]);
    // A real turn started while the list of turns was in flight.
    await expect(adapter.warmCache(prompt)).rejects.toThrow(
      "Codex works on a turn",
    );
    await adapter.mcpStatus?.();
    await until((e) => e.type === "turn-end", 2);
    await adapter.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a side question runs in an ephemeral fork, read-only, and leaves the thread's turn alone", async () => {
  const { adapter, events, sent, until } = await replay("side-question");
  await adapter.prompt({
    text: "My favourite colour is teal. Reply with the word OK only.",
    images: [],
  });
  await until((e) => e.type === "turn-end");
  const question = "What is my favourite colour? One word.";
  expect(await adapter.side(question, [])).toBe("Teal");
  const history = [{ question, response: "Teal" }];
  expect(
    await adapter.side("What did I ask in my previous side question?", history),
  ).toBe("What is my favourite colour?");
  const forks = sent().filter((m) => m.method === "thread/fork");
  expect(forks[0].params).toMatchObject({
    ephemeral: true,
    excludeTurns: true,
  });
  expect(forks[0].params.developerInstructions).toContain(
    "Side conversation boundary",
  );
  const [main, ...sides] = sent().filter((m) => m.method === "turn/start");
  expect(sides.map((m) => m.params.threadId)).not.toContain(
    main.params.threadId,
  );
  expect(sides[0].params).toMatchObject({
    input: [{ type: "text", text: question }],
    approvalPolicy: "never",
    sandboxPolicy: { type: "readOnly" },
  });
  expect(sides[1].params.input[0].text).toContain("Your answer: Teal");
  // Each fork's thread is let go, the last one without waiting.
  const unsubscribed = () =>
    sent()
      .filter((m) => m.method === "thread/unsubscribe")
      .map((m) => m.params.threadId);
  for (let i = 0; i < 200 && unsubscribed().length < 2; i++)
    await Bun.sleep(10);
  expect(unsubscribed()).toEqual(sides.map((m) => m.params.threadId));
  // The fork's turns neither end the agent's turn nor show its text.
  expect(events.filter((e) => e.type === "turn-end")).toHaveLength(1);
  expect(
    events
      .filter((e) => e.type === "text")
      .map((e) => e.type === "text" && e.text)
      .join(""),
  ).toBe("OK");
  await adapter.stop();
});

// inject-history.jsonl is a recorded start, injection, and first turn
// (cf. src/conversation/fixtures/codex/inject-and-turn.jsonl), with the rollout's
// path that thread/start names. The test puts a file of its own there.
const ROLLOUT =
  "/scratch/codex-home/sessions/2026/11/25/rollout-2026-11-25T17-45-55-01a21399-7c88-7202-be87-263e08838d4f.jsonl";
const HISTORY: History = {
  items: [
    {
      harness: "claude",
      model: "claude-haiku-5-5",
      time: null,
      kind: "prompt",
      text: "Our codename is marmalade.",
      images: [],
    },
    {
      harness: "claude",
      model: "claude-haiku-5-5",
      time: null,
      kind: "reply",
      text: "Noted.",
      final: true,
    },
  ],
  marker: {
    id: "hs-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10",
    text: '<harness-switch id="hs-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10" from="claude claude-haiku-5-5" to="codex gpt-6-luna">\nThe note.\n</harness-switch>',
  },
};

/** A copy of a recording whose thread/start names `rollout` as its rollout. */
async function withRollout(dir: string, recording: string, rollout: string) {
  const url = new URL(`fixtures/codex/${recording}.jsonl`, import.meta.url);
  const copy = join(dir, `${recording}.jsonl`);
  await writeFile(
    copy,
    (await readFile(url, "utf8")).replaceAll(ROLLOUT, rollout),
  );
  return copy;
}

test("a start from a history injects it, waits for the rollout, and then names the thread", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-codex-"));
  const rollout = join(dir, "rollout.jsonl");
  const recording = await withRollout(dir, "inject-history", rollout);
  const events: AdapterEvent[] = [];
  const started = replay(recording, {
    from: { history: HISTORY },
    onEvent: (event) => events.push(event),
  });
  // The test writes the marker's line after the answer.
  await Bun.sleep(200);
  expect(events).toEqual([]);
  await writeFile(
    rollout,
    `{"type":"session_meta"}\n{"text":"${HISTORY.marker.id}"}\n`,
  );
  const { adapter, sent } = await started;
  expect(sent().map((m) => m.method)).toEqual([
    "initialize",
    "initialized",
    "thread/start",
    "thread/inject_items",
  ]);
  expect(sent()[3].params).toEqual({
    threadId: "01a21399-7c88-7202-be87-263e08838d4f",
    items: codexItems(HISTORY.items, HISTORY.marker.text),
  });
  expect(events[0]).toMatchObject({
    type: "conversation",
    conversation: { value: "01a21399-7c88-7202-be87-263e08838d4f" },
  });
  await adapter.prompt({ text: "What is the codename?", images: [] });
  for (let i = 0; i < 200 && !events.some((e) => e.type === "turn-end"); i++) {
    await Bun.sleep(10);
  }
  expect(events.at(-1)).toEqual({ type: "turn-end" });
  await adapter.stop();
  await rm(dir, { recursive: true });
});

// inject-refused.jsonl is inject-history.jsonl up to the injection, with a
// made-up refusal as its answer.
test("a start whose history Codex refuses fails with Codex's reason, and reports no exit", async () => {
  const events: AdapterEvent[] = [];
  await expect(
    replay("inject-refused", {
      from: { history: HISTORY },
      onEvent: (event) => events.push(event),
    }),
  ).rejects.toThrow("codex: Invalid request: made-up refusal of the items");
  await Bun.sleep(50);
  expect(events).toEqual([]);
});

test("the wait for the rollout gives up with the reason", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-codex-"));
  const rollout = join(dir, "rollout.jsonl");
  await writeFile(rollout, `{"type":"session_meta"}\n`);
  await expect(rolloutHolds(rollout, HISTORY.marker.id, 100)).rejects.toThrow(
    `Codex did not write the history into its rollout ${rollout} within 0.1 s: the rollout holds no marker`,
  );
  await expect(
    rolloutHolds(join(dir, "none.jsonl"), HISTORY.marker.id, 100),
  ).rejects.toThrow("ENOENT");
  await expect(rolloutHolds(null, HISTORY.marker.id)).rejects.toThrow(
    "Codex names no rollout for the new thread",
  );
  await rm(dir, { recursive: true });
});

/** An McpServerStatus of Codex 0.172.0's `mcpServerStatus/list`, with its fields. */
const codexServer = (fields: Record<string, unknown>) => ({
  environmentId: null,
  runtimeStatus: null,
  pluginId: null,
  httpOrigin: null,
  serverInfo: null,
  serverCapabilities: null,
  toolListMeta: null,
  tools: {},
  toolsError: null,
  resources: [],
  resourceTemplates: [],
  authStatus: "unsupported",
  ...fields,
});

test("Codex's MCP servers map to the dashboard's, a missing sign-in counts as needs-auth", () => {
  expect(
    codexMcpServer(
      codexServer({
        name: "docs",
        runtimeStatus: "connected",
        authStatus: "oAuth",
        httpOrigin: "https://docs.example",
        serverInfo: {
          name: "docs-server",
          title: null,
          version: "1.2.0",
          description: null,
          icons: null,
          websiteUrl: null,
        },
        tools: {
          search: {
            name: "search",
            description: "Search the docs",
            inputSchema: {},
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
        },
      }),
    ),
  ).toEqual({
    name: "docs",
    status: "connected",
    authStatus: "oauth",
    serverInfo: { name: "docs-server", version: "1.2.0" },
    tools: [
      {
        name: "search",
        description: "Search the docs",
        readOnly: true,
        openWorld: false,
      },
    ],
    url: "https://docs.example",
  });
  const mapped = [
    codexServer({ name: "a", runtimeStatus: "authenticationRequired" }),
    codexServer({ name: "b", runtimeStatus: null, authStatus: "notLoggedIn" }),
    codexServer({
      name: "c",
      runtimeStatus: "failed",
      authStatus: "notLoggedIn",
    }),
    codexServer({
      name: "d",
      runtimeStatus: "failed",
      toolsError: "MCP startup failed: No such file or directory (os error 2)",
    }),
    // Without a thread, Codex names no runtime status.
    codexServer({ name: "e", toolsError: "MCP startup failed: refused" }),
    codexServer({
      name: "f",
      runtimeStatus: "disabled",
      authStatus: "notLoggedIn",
    }),
    codexServer({
      name: "g",
      runtimeStatus: "starting",
      pluginId: "github@openai",
    }),
    codexServer({ name: "h", runtimeStatus: "cancelled" }),
  ].map((server) => {
    const { name, status, scope, error } = codexMcpServer(server);
    return { name, status, ...(scope && { scope }), ...(error && { error }) };
  });
  expect(mapped).toEqual([
    { name: "a", status: "needs-auth" },
    { name: "b", status: "needs-auth" },
    { name: "c", status: "needs-auth" },
    {
      name: "d",
      status: "failed",
      error: "MCP startup failed: No such file or directory (os error 2)",
    },
    { name: "e", status: "failed", error: "MCP startup failed: refused" },
    { name: "f", status: "disabled" },
    { name: "g", status: "pending", scope: "plugin" },
    { name: "h", status: "unknown" },
  ]);
});

test("Codex reports its MCP servers' issues at the start and after a startup change, signs in, and reloads", async () => {
  const thread = THREAD;
  const out = (msg: object) => ({ t: 0, dir: "out", msg });
  const input = (msg: object) => ({ t: 0, dir: "in", msg });
  const page = (id: number, data: object[], nextCursor: string | null) =>
    out({ id, result: { data, nextCursor } });
  const docs = codexServer({ name: "docs", runtimeStatus: "connected" });
  const linear = codexServer({
    name: "linear",
    runtimeStatus: "authenticationRequired",
    authStatus: "notLoggedIn",
  });
  const broken = codexServer({
    name: "broken",
    runtimeStatus: "failed",
    toolsError: "MCP startup failed: refused",
  });
  const list = (id: number) => input({ id, method: "mcpServerStatus/list" });
  const login = (id: number) => input({ id, method: "mcpServer/oauth/login" });
  // The start of new-thread.jsonl, up to the thread's start, and then the
  // MCP lines in the shapes that Codex 0.172.0 sent in a check.
  const head = (
    await readFile(
      new URL("fixtures/codex/new-thread.jsonl", import.meta.url),
      "utf8",
    )
  )
    .split("\n")
    .slice(0, 8);
  const lines = [
    list(3),
    page(3, [docs, linear], "p2"),
    list(4),
    page(4, [broken], null),
    out({
      method: "mcpServer/startupStatus/updated",
      params: {
        threadId: thread,
        name: "linear",
        environmentId: null,
        status: "ready",
        error: null,
        failureReason: null,
      },
    }),
    list(5),
    page(5, [docs, { ...linear, runtimeStatus: "connected" }], null),
    login(6),
    out({
      id: 6,
      result: { authorizationUrl: "https://auth.example/x", loginId: "l-1" },
    }),
    out({
      method: "mcpServer/oauthLogin/completed",
      params: { name: "linear", threadId: null, loginId: "l-1", success: true },
    }),
    input({ id: 7, method: "config/mcpServer/reload" }),
    out({ id: 7, result: {} }),
    // An older Codex names no attempt.
    login(8),
    out({ id: 8, result: { authorizationUrl: "https://auth.example/y" } }),
    out({
      method: "mcpServer/oauthLogin/completed",
      params: { name: "linear", threadId: null, success: false, error: "no" },
    }),
  ];
  const dir = await mkdtemp(join(tmpdir(), "ama-codex-mcp-"));
  const file = join(dir, "mcp.jsonl");
  await writeFile(
    file,
    [...head, ...lines.map((line) => JSON.stringify(line))].join("\n"),
  );
  try {
    const { adapter, mcpIssues, sent } = await replay(file);
    for (let i = 0; i < 300 && mcpIssues.length < 2; i++) await Bun.sleep(10);
    expect(mcpIssues).toEqual([
      [
        { name: "linear", status: "needs-auth" },
        {
          name: "broken",
          status: "failed",
          error: "MCP startup failed: refused",
        },
      ],
      [],
    ]);
    const lists = sent().filter((m) => m.method === "mcpServerStatus/list");
    expect(lists.map((m) => m.params)).toEqual([
      { detail: "toolsAndAuthOnly", threadId: thread },
      { detail: "toolsAndAuthOnly", threadId: thread, cursor: "p2" },
      { detail: "toolsAndAuthOnly", threadId: thread },
    ]);

    const signIn = await adapter.mcpOAuthLogin?.("linear");
    expect(signIn?.authUrl).toBe("https://auth.example/x");
    expect(signIn?.loginId).toBe("l-1");
    expect(await signIn?.done).toEqual({ ok: true });
    expect(sent().at(-1)?.params).toEqual({ name: "linear", threadId: thread });
    await adapter.mcpReload?.();
    const older = await adapter.mcpOAuthLogin?.("linear");
    expect(older?.loginId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await older?.done).toEqual({ ok: false, error: "no" });
    await adapter.stop();
  } finally {
    await rm(dir, { recursive: true });
  }
});
