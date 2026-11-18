// The Codex adapter against recorded connections of a real `codex app-server`
// (Codex 0.169.1), which codex-replay.ts plays back. No test runs Codex.

import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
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
  /** Waits for an event that fits. */
  async function until(fits: (event: AdapterEvent) => boolean) {
    for (let i = 0; i < 200; i++) {
      const event = events.find(fits);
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
