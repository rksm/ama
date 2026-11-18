// The Codex adapter against recorded connections of a real `codex app-server`
// (Codex 0.169.1), which codex-replay.ts plays back. No test runs Codex.

import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterEvent, AdapterOptions } from "./adapter.ts";
import { startCodex } from "./codex.ts";

const REPLAY = new URL("codex-replay.ts", import.meta.url).pathname;
/** The thread of new-thread.jsonl, which resume-thread and fork-thread continue. */
const THREAD = "01a1eefd-94cb-74a2-aa66-9ab4023ca743";

/** Starts the adapter on a recording of fixtures/codex/. */
async function replay(
  recording: string,
  options: Partial<AdapterOptions> = {},
) {
  const events: AdapterEvent[] = [];
  const logs: string[] = [];
  const adapter = await startCodex({
    command: process.execPath,
    dir: tmpdir(),
    args: [
      REPLAY,
      new URL(`fixtures/codex/${recording}.jsonl`, import.meta.url).pathname,
    ],
    cwd: tmpdir(),
    env: { HOME: tmpdir(), CODEX_HOME: "/codex-home" },
    from: null,
    model: null,
    effort: null,
    permissionMode: null,
    onEvent: (event) => events.push(event),
    log: (line) => logs.push(line),
    ...options,
  });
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
  return { adapter, events, sent, until };
}

const from = (fork: boolean) => ({
  conversation: {
    source: "ama:codex",
    agent: "codex",
    kind: "id" as const,
    value: THREAD,
    configDir: "/codex-home",
  },
  fork,
});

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
  expect(events.slice(2).map((e) => e.type)).toEqual([
    "activity",
    "activity",
    "context",
    "turn-end",
  ]);
  expect(events[2]).toEqual({ type: "activity", activity: "working" });

  await adapter.stop();
  await until((e) => e.type === "exit");
  expect(events.at(-1)).toEqual({ type: "exit", code: 0, signal: null });
});

test("a resume continues the thread without loading its turns", async () => {
  const { adapter, events, sent } = await replay("resume-thread", {
    from: from(false),
  });
  const resume = sent()[2];
  expect(resume.method).toBe("thread/resume");
  expect(resume.params).toMatchObject({ threadId: THREAD, excludeTurns: true });
  expect(events[0]).toMatchObject({ conversation: { value: THREAD } });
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

test("a start that fails says why, and reports no exit", async () => {
  const events: AdapterEvent[] = [];
  await expect(
    replay("resume-missing", {
      from: from(false),
      onEvent: (event) => events.push(event),
    }),
  ).rejects.toThrow("no rollout found for thread id");
  await Bun.sleep(50);
  expect(events).toEqual([]);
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
  expect(events.map((e) => e.type).slice(-2)).toEqual(["turn-end", "exit"]);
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

test("a request of the app-server is declined with a note", async () => {
  const { adapter, events, sent, until } = await replay("decline-approval");
  await adapter.prompt({ text: "Run `touch x.txt`.", images: [] });
  await until((e) => e.type === "turn-end");
  expect(events).toContainEqual({
    type: "note",
    text: "declined the Codex request item/commandExecution/requestApproval, which the runner does not answer yet",
  });
  expect(sent().find((m) => m.method === undefined)).toMatchObject({
    id: 0,
    error: { message: "all-my-agents declines this request" },
  });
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
  await adapter.stop();
});

test("a steer goes into the running turn, and an interrupt ends it", async () => {
  const { adapter, sent, until } = await replay("steer-interrupt");
  await adapter.prompt({ text: "Run `sleep 6`.", images: [] });
  await until((e) => e.type === "call-start");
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

  await adapter.prompt({ text: "Run `sleep 30`.", images: [] });
  await until((e) => e.type === "call-start", 2);
  await adapter.interrupt();
  expect(sent().at(-1).method).toBe("turn/interrupt");
  await until((e) => e.type === "turn-end", 2);
  await adapter.stop();
});

// steer-after-end.jsonl joins two recorded turns with the refusal that Codex
// gave a late steer in docs/runtime/E6/steer.jsonl: the turn ended just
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
