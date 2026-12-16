// The Pi adapter against protocol lines that a live run recorded
// (fixtures/pi/), which replay-harness.ts plays back, so no test starts Pi.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markerText } from "../conversation/marker.ts";
import { parseLines } from "../conversation/read.ts";
import type {
  Adapter,
  AdapterEvent,
  AdapterOptions,
  History,
} from "./adapter.ts";
import { holderHere } from "./held.ts";
import { parseMcpStatus, startPi } from "./pi.ts";
import { INSTRUCTIONS } from "./skills.ts";

const REPLAY = new URL("replay-harness.ts", import.meta.url).pathname;
const fixture = (name: string) =>
  new URL(`fixtures/pi/${name}.jsonl`, import.meta.url).pathname;

/** The folder of the recorded sessions, and the new session's file. */
const SESSIONS = "/tmp/ama-exp/pi/agent/sessions/--tmp-ama-exp-pi-proj--";
const RECORDED = `${SESSIONS}/2026-11-18T14-23-23-710Z_23dce0be-38ab-4b2f-ba15-272327057fa3.jsonl`;

let root: string;
beforeEach(async () => {
  // The real path, as Pi names its session folders after it.
  root = await realpath(await mkdtemp(join(tmpdir(), "ama-pi-")));
});
afterEach(async () => {
  await rm(root, { recursive: true });
});

interface Started {
  adapter: Adapter;
  events: AdapterEvent[];
  logs: string[];
  /** The next event of the type that no earlier wait took. */
  next<T extends AdapterEvent["type"]>(
    type: T,
  ): Promise<Extract<AdapterEvent, { type: T }>>;
}

async function start(
  recording: string,
  options: Partial<AdapterOptions> = {},
): Promise<Started> {
  const events: AdapterEvent[] = [];
  const logs: string[] = [];
  const taken = new Set<AdapterEvent>();
  let wake = () => {};
  const adapter = await startPi({
    command: process.execPath,
    args: [REPLAY, recording],
    cwd: root,
    dir: root,
    env: { PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: "/pi" },
    from: null,
    model: "openrouter/z-ai/glm-5.3-flash",
    effort: "low",
    permissionMode: null,
    onEvent: (event) => {
      events.push(event);
      wake();
    },
    log: (line) => logs.push(line),
    spawn: holderHere().link().spawn,
    attach: null,
    ...options,
  });
  async function next<T extends AdapterEvent["type"]>(type: T) {
    for (;;) {
      const event = events.find((e) => e.type === type && !taken.has(e));
      if (event) {
        taken.add(event);
        return event as Extract<AdapterEvent, { type: T }>;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  return { adapter, events, logs, next };
}

const sent = (logs: string[]) =>
  logs.flatMap((l) =>
    l.startsWith("pi: in: ") ? [JSON.parse(l.slice(8))] : [],
  );
const args = (logs: string[]) =>
  JSON.parse(logs.find((l) => l.startsWith("pi: args: "))?.slice(10) ?? "[]");

test("a new session: image, steer, skill, interrupt, and a stop in a turn", async () => {
  const image = join(root, "red.png");
  await writeFile(image, Buffer.from("not really a PNG"));
  const pi = await start(fixture("new-session"));

  const own = args(pi.logs);
  expect(own.slice(0, 13)).toEqual([
    "--mode",
    "rpc",
    "--approve",
    "-e",
    join(root, "pi-extension.ts"),
    // The app's own skills.
    "--skill",
    join(root, "plugin", "skills"),
    // What every agent of ama gets.
    "--append-system-prompt",
    INSTRUCTIONS,
    "--model",
    "openrouter/z-ai/glm-5.3-flash",
    "--thinking",
    "low",
  ]);
  expect(own[13]).toBe("--session-id");
  expect(own[14]).toMatch(/^[0-9a-f-]{36}$/);
  expect(await Bun.file(join(root, "pi-extension.ts")).text()).toContain(
    'registerCommand("ama-rewind"',
  );
  expect(await pi.next("conversation")).toEqual({
    type: "conversation",
    conversation: {
      source: "ama:pi",
      agent: "pi",
      kind: "path",
      value: RECORDED,
      configDir: "/pi",
    },
  });
  expect(await pi.next("activity")).toEqual({
    type: "activity",
    activity: "idle",
  });

  await pi.adapter.prompt({ text: "What color?", images: [image] });
  expect((await pi.next("activity")).activity).toBe("working");
  // Each model call's usage, with the cached tokens counted apart.
  expect(await pi.next("cache")).toEqual({
    type: "cache",
    call: { prompt: 6010, read: 0, life: null },
  });
  await pi.next("turn-end");
  const prompt = sent(pi.logs).find((l) => l.type === "prompt");
  expect(prompt).toMatchObject({
    message: "What color?",
    streamingBehavior: "followUp",
    images: [
      {
        type: "image",
        data: Buffer.from("not really a PNG").toString("base64"),
        mimeType: "image/png",
      },
    ],
  });

  await pi.adapter.prompt({ text: "Run sleep 3", images: [] });
  expect((await pi.next("call-start")).call).toMatchObject({
    tool: "bash",
    title: "sleep 3",
  });
  await pi.adapter.steer({ text: "Also say STEERED", images: [] });
  await pi.next("call-end");
  await pi.next("turn-end");
  expect(sent(pi.logs).at(-1)).toMatchObject({
    type: "prompt",
    streamingBehavior: "steer",
  });

  await pi.adapter.prompt({ text: "/skill:say-ok hi", images: [] });
  await pi.next("turn-end");

  await pi.adapter.prompt({ text: "Run sleep 30", images: [] });
  await pi.next("call-start");
  await pi.adapter.interrupt();
  await pi.next("turn-end");
  expect(sent(pi.logs).map((l) => l.type)).toEqual([
    "get_state",
    "get_session_stats",
    "prompt",
    "get_session_stats",
    "prompt",
    "prompt",
    "get_session_stats",
    "prompt",
    "get_session_stats",
    "prompt",
    "clear_queue",
    "abort",
  ]);

  // A stop during a turn interrupts it first, then closes Pi's stdin.
  await pi.adapter.prompt({ text: "Run sleep 30", images: [] });
  await pi.next("call-start");
  await pi.adapter.stop();
  expect(await pi.next("exit")).toEqual({
    type: "exit",
    code: 0,
    signal: null,
  });
  expect(
    sent(pi.logs)
      .slice(-3)
      .map((l) => l.type),
  ).toEqual(["clear_queue", "abort", "get_session_stats"]);
});

test("a session to continue opens its file", async () => {
  const file = join(root, "session.jsonl");
  await writeFile(file, "{}\n");
  const pi = await start(fixture("resume"), {
    from: { conversation: conversation(file), fork: false },
  });
  expect(args(pi.logs).slice(-2)).toEqual(["--session", file]);
  expect((await pi.next("conversation")).conversation.value).toBe(RECORDED);
  // Pi names what it runs with, and how full the context is.
  expect((await pi.next("settings")).settings).toEqual({
    model: "openrouter/z-ai/glm-5.3-flash",
    effort: "low",
  });
  expect(await pi.next("context")).toEqual({
    type: "context",
    tokens: 6250,
    window: 1048576,
  });
  await pi.adapter.stop();
  expect((await pi.next("exit")).code).toBe(0);
});

test("a fork copies the session into a new file", async () => {
  const file = join(root, "session.jsonl");
  await writeFile(file, "{}\n");
  const pi = await start(fixture("fork"), {
    from: { conversation: conversation(file), fork: true },
  });
  expect(args(pi.logs).slice(-2)).toEqual(["--fork", file]);
  expect((await pi.next("conversation")).conversation.value).toBe(
    `${SESSIONS}/2026-11-18T14-23-30-582Z_01a1ef0a-9516-72c2-b20c-eff5078c0e97.jsonl`,
  );
  await pi.adapter.stop();
});

test("a session without a file starts again under its ID", async () => {
  // Pi writes the file only with the first prompt, so an agent that got none
  // has no file to continue.
  const id = "01b2c3d4-0000-7000-8000-00000000aaaa";
  const file = join(root, `2026-11-18T10-00-00-000Z_${id}.jsonl`);
  const pi = await start(fixture("resume"), {
    from: { conversation: conversation(file), fork: false },
  });
  expect(args(pi.logs).slice(-2)).toEqual(["--session-id", id]);
  await pi.adapter.stop();

  // A fork, and a file whose name holds no ID, have nothing to start again.
  for (const [value, fork] of [
    [file, true],
    [join(root, "gone.jsonl"), false],
  ] as const) {
    await expect(
      start(fixture("resume"), {
        from: { conversation: conversation(value), fork },
      }),
    ).rejects.toThrow(`the Pi session file ${value} is not there`);
  }
});

test("a Pi that ends before it answers fails the start", async () => {
  await expect(
    start(fixture("resume"), { command: "false", args: [] }),
  ).rejects.toThrow("pi did not start (exit code 1");
});

test("a refused prompt fails, and a refused command leaves a note and the agent idle", async () => {
  const recording = join(root, "refused.jsonl");
  const refused = (id: string) => ({
    dir: "out",
    msg: {
      id,
      type: "response",
      command: "prompt",
      success: false,
      error: "no model",
    },
  });
  await writeFile(
    recording,
    [
      { dir: "in", msg: { id: "1", type: "get_state" } },
      out({ id: "1", command: "get_state", data: { sessionFile: "/s.jsonl" } }),
      { dir: "in", msg: { id: "2", type: "get_session_stats" } },
      out({ id: "2", command: "get_session_stats", data: {} }),
      { dir: "in", msg: { id: "p1", type: "prompt" } },
      refused("p1"),
      { dir: "in", msg: { id: "p2", type: "prompt" } },
      refused("p2"),
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  const pi = await start(recording);
  await pi.next("activity");
  // A plain prompt's answer comes at once, so the runner keeps the prompt.
  await expect(pi.adapter.prompt({ text: "hi", images: [] })).rejects.toThrow(
    "pi: no model",
  );
  // An extension command's answer comes only when the command ends.
  await pi.adapter.prompt({ text: "/command", images: [] });
  expect(await pi.next("note")).toEqual({
    type: "note",
    text: "Pi refused a prompt: no model",
  });
  expect((await pi.next("activity")).activity).toBe("idle");
  await pi.adapter.stop();
});

test("dialogs become requests, and their answers go back", async () => {
  const pi = await start(fixture("requests"));
  await pi.next("activity");

  // A command's dialogs: each method, answered.
  await pi.adapter.prompt({ text: "/asktest", images: [] });
  const select = (await pi.next("request")).request;
  expect(select).toMatchObject({
    kind: "choice",
    endsAt: null,
    question: {
      agent: "pi",
      tool: "select",
      questions: [
        {
          question: "Pick one",
          options: [{ label: "Alpha" }, { label: "Beta" }, { label: "Gamma" }],
          multiSelect: false,
          other: false,
        },
      ],
    },
  });
  await pi.adapter.answer(select.harnessId, [{ picks: [1], text: "" }]);
  const input = (await pi.next("request")).request;
  expect(input).toMatchObject({ kind: "form", question: { tool: "input" } });
  expect(input.question.questions[0]).toMatchObject({
    question: "Your name",
    options: [],
    other: true,
  });
  await pi.adapter.answer(input.harnessId, [{ picks: [], text: "Ann" }]);
  const confirm = (await pi.next("request")).request;
  expect(confirm.question.questions[0]).toMatchObject({
    question: "Proceed?\n\nSay yes or no",
    options: [{ label: "Yes" }, { label: "No" }],
  });
  await pi.adapter.answer(confirm.harnessId, [{ picks: [0], text: "" }]);
  const editor = (await pi.next("request")).request;
  expect(editor.question.questions[0]?.question).toBe(
    "Edit text\n\nline 1\nline 2",
  );
  await pi.adapter.answer(editor.harnessId, [{ picks: [], text: "edited" }]);
  await pi.next("activity");
  expect(
    sent(pi.logs)
      .filter((l) => l.type === "extension_ui_response")
      .map(({ type, id, ...rest }) => rest),
  ).toEqual([
    { value: "Beta" },
    { value: "Ann" },
    { confirmed: true },
    { value: "edited" },
  ]);
  expect(pi.logs).toContain(
    'pi notes: asktest result {"select":"Beta","input":"Ann","confirm":true,"editor":"edited"}',
  );

  // Dialogs with a timeout carry their end. Pi says nothing when they end,
  // but the command's answer drops them.
  const before = Date.now();
  await pi.adapter.prompt({ text: "/asktest timed", images: [] });
  const timed = (await pi.next("request")).request;
  expect(timed.endsAt).toBeGreaterThanOrEqual(before + 1500);
  const timedConfirm = (await pi.next("request")).request;
  expect((await pi.next("request-gone")).harnessId).toBe(timed.harnessId);
  expect((await pi.next("request-gone")).harnessId).toBe(
    timedConfirm.harnessId,
  );
  expect((await pi.next("activity")).activity).toBe("idle");

  // A tool's dialog in a turn, answered, and one that an interrupt ends.
  await pi.adapter.prompt({ text: "Call ask_test", images: [] });
  const color = (await pi.next("request")).request;
  await pi.adapter.answer(color.harnessId, [{ picks: [1], text: "" }]);
  await pi.next("turn-end");
  await pi.adapter.prompt({ text: "Call ask_test", images: [] });
  const cut = (await pi.next("request")).request;
  await pi.adapter.interrupt();
  expect((await pi.next("request-gone")).harnessId).toBe(cut.harnessId);
  await pi.next("turn-end");

  // A new model resets Pi's thinking level, so the adapter sets it again.
  await pi.adapter.set({ model: "openrouter/qwen/qwen3.8-flash" });
  await pi.adapter.set({ effort: "medium" });
  await expect(pi.adapter.set({ permissionMode: "plan" })).rejects.toThrow(
    "Pi has no permission modes",
  );
  await expect(pi.adapter.set({ model: "qwen" })).rejects.toThrow(
    "a Pi model is provider/ID: qwen",
  );
  const settings = sent(pi.logs).filter((l) => l.type.startsWith("set_"));
  expect(settings.map(({ id, ...rest }) => rest)).toEqual([
    {
      type: "set_model",
      provider: "openrouter",
      modelId: "qwen/qwen3.8-flash",
    },
    { type: "set_thinking_level", level: "low" },
    { type: "set_thinking_level", level: "medium" },
  ]);
  expect(
    pi.events.flatMap((e) => (e.type === "settings" ? [e.settings] : [])),
  ).toEqual([
    { model: "openrouter/z-ai/glm-5.3-flash", effort: "low" },
    { effort: "off" },
    { effort: "low" },
    { effort: "medium" },
  ]);

  // The rewind runs the package's extension command.
  for (let i = 0; i < 3; i++) {
    await pi.adapter.prompt({ text: "Reply", images: [] });
    await pi.next("turn-end");
  }
  await pi.adapter.rewind("131b8991", false);
  expect(sent(pi.logs).at(-2)).toMatchObject({
    type: "prompt",
    message: "/ama-rewind 131b8991",
  });
  await expect(pi.adapter.rewind("nosuchid", false)).rejects.toThrow(
    "Pi refused the rewind: Entry nosuchid not found",
  );
  await expect(pi.adapter.rewind("131b8991", true)).rejects.toThrow(
    "Pi cannot restore files",
  );
  await pi.adapter.prompt({ text: "Reply", images: [] });
  await pi.next("turn-end");
  await pi.adapter.stop();
  expect((await pi.next("exit")).code).toBe(0);
});

test("the questionnaire asks one question at a time", async () => {
  // Robert's questionnaire extension without Pi's terminal (S5.3): a select
  // per question, and an input for its "Type something." row.
  const pi = await start(fixture("questionnaire"));
  await pi.next("activity");
  await pi.adapter.prompt({ text: "Call the questionnaire", images: [] });
  const fruit = (await pi.next("request")).request;
  expect(fruit).toMatchObject({ kind: "choice", question: { tool: "select" } });
  expect(fruit.question.questions[0]).toMatchObject({
    question: "Pick a fruit",
    options: [
      { label: "1. apple" },
      { label: "2. pear" },
      { label: "Type something." },
    ],
  });
  await pi.adapter.answer(fruit.harnessId, [{ picks: [2], text: "" }]);
  const typed = (await pi.next("request")).request;
  expect(typed).toMatchObject({ kind: "form", question: { tool: "input" } });
  await pi.adapter.answer(typed.harnessId, [{ picks: [], text: "mango" }]);
  const size = (await pi.next("request")).request;
  expect(size.question.questions[0]?.options.map((o) => o.label)).toEqual([
    "1. small (A small size)",
    "2. large (A large size)",
  ]);
  await pi.adapter.answer(size.harnessId, [{ picks: [1], text: "" }]);
  await pi.next("turn-end");
  expect(
    sent(pi.logs)
      .filter((l) => l.type === "extension_ui_response")
      .map((l) => l.value),
  ).toEqual(["Type something.", "mango", "2. large (A large size)"]);
  // The reply after the questions streamed under its message's time, which
  // the session file names too. The prompt, the call, and its result did not.
  const texts = pi.events.flatMap((e) => (e.type === "text" ? [e] : []));
  expect(new Set(texts.map((e) => e.id))).toEqual(new Set(["1795012774738"]));
  expect(texts.map((e) => e.text).join("")).toBe(
    "Q1: user wrote: mango\nQ2: user selected: 2. large",
  );
  await pi.adapter.stop();
});

test("a dialog without a pick, Pi's queue at an interrupt, and a rewind that Pi did not run", async () => {
  const recording = join(root, "edges.jsonl");
  const dialog = (id: string, method: string, options?: string[]) => ({
    dir: "out",
    msg: { type: "extension_ui_request", id, method, title: "Ask", options },
  });
  await writeFile(
    recording,
    [
      { dir: "in", msg: { id: "1", type: "get_state" } },
      out({ id: "1", command: "get_state", data: { sessionFile: "/s.jsonl" } }),
      { dir: "in", msg: { id: "2", type: "get_session_stats" } },
      out({ id: "2", command: "get_session_stats", data: {} }),
      dialog("d1", "select", ["A", "B"]),
      { dir: "in", msg: { type: "extension_ui_response" } },
      dialog("d2", "confirm"),
      { dir: "in", msg: { type: "extension_ui_response" } },
      { dir: "in", msg: { id: "p", type: "prompt" } },
      out({ id: "p", command: "prompt" }),
      { dir: "out", msg: { type: "agent_start" } },
      { dir: "in", msg: { id: "p2", type: "prompt" } },
      out({ id: "p2", command: "prompt" }),
      { dir: "in", msg: { id: "3", type: "clear_queue" } },
      out({ id: "3", command: "clear_queue", data: { steering: ["also"] } }),
      { dir: "in", msg: { id: "4", type: "abort" } },
      { dir: "out", msg: { type: "agent_settled", aborted: true } },
      out({ id: "4", command: "abort" }),
      { dir: "in", msg: { id: "5", type: "get_session_stats" } },
      out({ id: "5", command: "get_session_stats", data: {} }),
      // Without the package's extension, Pi sends the command to the model.
      { dir: "in", msg: { id: "6", type: "prompt" } },
      out({ id: "6", command: "prompt", data: { disposition: "started" } }),
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  const pi = await start(recording);
  for (const _ of ["select", "confirm"]) {
    const request = (await pi.next("request")).request;
    await pi.adapter.answer(request.harnessId, [{ picks: [], text: "" }]);
  }
  await pi.adapter.prompt({ text: "Work", images: [] });
  await pi.next("activity");
  expect((await pi.next("activity")).activity).toBe("working");
  await pi.adapter.steer({ text: "also", images: [] });
  await pi.adapter.interrupt();
  expect((await pi.next("note")).text).toBe(
    "the interrupt dropped what Pi held for the turn: also",
  );
  await pi.next("turn-end");
  await expect(pi.adapter.rewind("e1", false)).rejects.toThrow(
    "Pi has no /ama-rewind: its extension did not load",
  );
  await pi.adapter.stop();
  expect(
    sent(pi.logs)
      .filter((l) => l.type === "extension_ui_response")
      .map(({ cancelled }) => cancelled),
  ).toEqual([true, true]);
});

test("a line that the adapter cannot read is logged and skipped", async () => {
  const recording = join(root, "odd.jsonl");
  await writeFile(
    recording,
    [
      { dir: "in", msg: { id: "1", type: "get_state" } },
      out({ id: "1", command: "get_state", data: { sessionFile: "/s.jsonl" } }),
      { dir: "in", msg: { id: "2", type: "get_session_stats" } },
      out({ id: "2", command: "get_session_stats", data: {} }),
      // A select without its options.
      {
        dir: "out",
        msg: { type: "extension_ui_request", id: "d1", method: "select" },
      },
      {
        dir: "out",
        msg: { type: "extension_ui_request", id: "d2", method: "confirm" },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  const pi = await start(recording);
  expect((await pi.next("request")).request.harnessId).toBe("d2");
  expect(pi.logs.some((l) => l.startsWith("pi: cannot read the line"))).toBe(
    true,
  );
  await pi.adapter.stop();
});

test("a dialog goes away when its time has passed", async () => {
  const recording = join(root, "timeout.jsonl");
  await writeFile(
    recording,
    [
      { dir: "in", msg: { id: "1", type: "get_state" } },
      out({ id: "1", command: "get_state", data: { sessionFile: "/s.jsonl" } }),
      { dir: "in", msg: { id: "2", type: "get_session_stats" } },
      out({ id: "2", command: "get_session_stats", data: {} }),
      {
        dir: "out",
        msg: {
          type: "extension_ui_request",
          id: "d1",
          method: "select",
          title: "Pick",
          options: ["A", "B"],
          timeout: 50,
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  const pi = await start(recording);
  const request = (await pi.next("request")).request;
  expect(await pi.next("request-gone")).toEqual({
    type: "request-gone",
    harnessId: request.harnessId,
  });
  // A late answer goes nowhere.
  await pi.adapter.answer(request.harnessId, [{ picks: [0], text: "" }]);
  await pi.adapter.stop();
  expect((await pi.next("exit")).code).toBe(0);
});

test("get_session_stats reports session cost even after compaction, and entry_appended usage re-reads it", async () => {
  const recording = join(root, "cost.jsonl");
  await writeFile(
    recording,
    [
      { dir: "in", msg: { id: "1", type: "get_state" } },
      out({ id: "1", command: "get_state", data: { sessionFile: "/s.jsonl" } }),
      { dir: "in", msg: { id: "2", type: "get_session_stats" } },
      // Right after compaction, contextUsage.tokens is null, but cost still arrives.
      out({
        id: "2",
        command: "get_session_stats",
        data: {
          cost: 0.0042,
          tokens: { input: 5000, output: 120, cacheRead: 12000, cacheWrite: 0 },
          contextUsage: { tokens: null, contextWindow: 1048576, percent: null },
        },
      }),
      // Between turns, idle cache warming emits entry_appended with type "usage".
      {
        dir: "out",
        msg: {
          type: "entry_appended",
          entry: { type: "usage", kind: "cache_warm" },
        },
      },
      { dir: "in", msg: { id: "3", type: "get_session_stats" } },
      out({
        id: "3",
        command: "get_session_stats",
        data: {
          cost: 0.0051,
          tokens: { input: 5000, output: 120, cacheRead: 20000, cacheWrite: 0 },
          contextUsage: { tokens: 5120, contextWindow: 1048576, percent: 0.5 },
        },
      }),
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  const pi = await start(recording);
  expect(await pi.next("cost")).toEqual({
    type: "cost",
    cost: {
      usd: 0.0042,
      input: 5000,
      cacheRead: 12000,
      cacheWrite: 0,
      output: 120,
    },
  });
  expect(await pi.next("cost")).toEqual({
    type: "cost",
    cost: {
      usd: 0.0051,
      input: 5000,
      cacheRead: 20000,
      cacheWrite: 0,
      output: 120,
    },
  });
  await pi.adapter.stop();
  expect((await pi.next("exit")).code).toBe(0);
});

function conversation(value: string) {
  return {
    source: "ama:pi",
    agent: "pi",
    kind: "path" as const,
    value,
    configDir: "/pi",
  };
}

function out(msg: Record<string, unknown>) {
  return { dir: "out", msg: { type: "response", success: true, ...msg } };
}

test("an attach asks Pi's state, and answers a dialog of the record", async () => {
  // requests up to the tool's dialog. Then the next logic's get_state, with
  // the answer of the start but streaming, as Pi 1.5.2 says during a run
  // (E-pi, F6), and the rest of the run.
  const all = (await readFile(fixture("requests"), "utf8")).trim().split("\n");
  const line = (n: number) => JSON.parse(all[n - 1] as string);
  const state = line(2);
  const attach = [
    { dir: "in", msg: { id: "a", type: "get_state" } },
    {
      dir: "out",
      msg: {
        ...state.msg,
        id: "a",
        data: { ...state.msg.data, isStreaming: true },
      },
    },
    { dir: "in", msg: { id: "b", type: "get_session_stats" } },
    { dir: "out", msg: { ...line(4).msg, id: "b" } },
  ].map((l) => JSON.stringify(l));
  const file = join(root, "attach.jsonl");
  await writeFile(
    file,
    [
      ...all.slice(0, 4),
      ...all.slice(20, 32),
      ...attach,
      ...all.slice(32, 45),
    ].join("\n"),
  );
  const holder = holderHere();
  // A logic that passed its health check, and dies later.
  const passed = holder.link();
  passed.ready();
  const first = await start(file, { spawn: passed.spawn });
  await first.next("activity");
  await first.adapter.prompt({
    text: "Call the ask_test tool once.",
    images: [],
  });
  const asked = (await first.next("request")).request;
  // The first logic dies with the dialog open.
  holder.detach();

  const link = holder.link();
  let held = link.held;
  const second = await start(file, {
    spawn: (spec) => {
      const taken = held?.process;
      held = null;
      return taken ?? link.spawn(spec);
    },
    attach: { requests: [asked], working: true },
  });
  expect(await second.next("state")).toEqual({
    type: "state",
    working: true,
    requests: [asked.harnessId],
  });
  // No conversation and no idle, which the record has, but the settings
  // that Pi runs with.
  expect(second.events.map((e) => e.type)).toEqual(["settings", "state"]);
  await second.adapter.answer(asked.harnessId, [{ picks: [1], text: "" }]);
  await second.next("turn-end");
  expect(second.logs.join("\n")).toContain(
    `"type":"extension_ui_response","id":"${asked.harnessId}","value":"blue"`,
  );
  await second.adapter.stop();
});

test("a side question runs the extension's /ama-side, which answers in a notification", async () => {
  const pi = await start(fixture("side-question"), {
    model: null,
    effort: null,
  });
  expect(await Bun.file(join(root, "pi-extension.ts")).text()).toContain(
    'registerCommand("ama-side"',
  );
  await pi.adapter.prompt({
    text: "My favourite colour is teal. Reply with the word OK only.",
    images: [],
  });
  await pi.next("turn-end");
  const question = "What is my favourite colour? One word.";
  expect(await pi.adapter.side(question, [])).toBe("Teal");
  const history = [{ question, response: "Teal" }];
  expect(
    await pi.adapter.side(
      "What did I ask in my previous side question?",
      history,
    ),
  ).toContain('you asked: "What is my favourite colour? One word."');
  const sides = sent(pi.logs)
    .filter((l) => l.type === "prompt" && l.message.startsWith("/ama-side "))
    .map((l) => JSON.parse(l.message.slice("/ama-side ".length)));
  expect(sides).toMatchObject([
    { question, history: [] },
    { question: "What did I ask in my previous side question?", history },
  ]);
  // The answers are no notes.
  expect(pi.events.filter((e) => e.type === "note")).toEqual([]);
  await pi.adapter.stop();
});

test("a Pi without /ama-side refuses a side question, so that it sends no prompt", async () => {
  // The recording up to the list of commands, without ama-side.
  const lines = (await readFile(fixture("side-question"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const end = lines.findIndex((l) => l.msg.command === "get_commands");
  const recording = lines.slice(0, end + 1);
  const commands = recording[end].msg.data.commands;
  recording[end].msg.data.commands = commands.filter(
    (c: { name: string }) => c.name !== "ama-side",
  );
  const file = join(root, "old-pi.jsonl");
  await writeFile(
    file,
    recording.map((l: object) => JSON.stringify(l)).join("\n"),
  );
  const pi = await start(file, { model: null, effort: null });
  await pi.adapter.prompt({
    text: "My favourite colour is teal. Reply with the word OK only.",
    images: [],
  });
  await pi.next("turn-end");
  await expect(pi.adapter.side("Why?", [])).rejects.toThrow(
    "this agent's Pi started before side questions",
  );
  await pi.adapter.stop();
});

test("Pi's /mcp text maps to the MCP servers, and other text names none", () => {
  // As Pi 1.7.0 printed it in a check on 2026-11-30, and the other states
  // of its MCP extension.
  const text = [
    "broken: failed (codemode)",
    "    ENOENT: no such file or directory, posix_spawn '/bin/false'",
    "    and a second line",
    "docs: connected, 3 tools (direct)",
    "linear: needs sign-in, run /mcp login linear (codemode)",
    "slow: connecting (deferred)",
    "off: disabled (codemode)",
    "flaky: disconnected, reconnects on next call (codemode)",
    "config error: bad entry (x)",
    // An indented line after a config error continues no server's error.
    "    detail of the config error",
    "overridden: tools (project)",
  ].join("\n");
  expect(parseMcpStatus(text)).toEqual([
    {
      name: "broken",
      status: "failed",
      error:
        "ENOENT: no such file or directory, posix_spawn '/bin/false'\nand a second line",
    },
    { name: "docs", status: "connected" },
    { name: "linear", status: "needs-auth" },
    { name: "slow", status: "pending" },
    { name: "off", status: "disabled" },
    { name: "flaky", status: "unknown" },
  ]);
  expect(
    parseMcpStatus("No MCP servers configured. Add them to /pi/mcp.json."),
  ).toEqual([]);
});

test("Pi reads its MCP servers when they need attention, reconnects one through /mcp, and reloads through the extension", async () => {
  // The start of side-question.jsonl, and then the lines of Pi 1.7.0's MCP
  // extension in a check on 2026-11-30.
  const recorded = (await readFile(fixture("side-question"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const opening = [0, 1, 2, 4].map((i) => recorded[i]);
  const tag = "5526441b";
  const notify = (message: string, notifyType: string) => ({
    dir: "out",
    msg: {
      type: "extension_ui_request",
      id: crypto.randomUUID(),
      method: "notify",
      message,
      notifyType,
    },
  });
  const command = (n: number, message: string) => ({
    dir: "in",
    msg: { id: `${tag}-${n}`, type: "prompt", message },
  });
  const handled = (n: number) => ({
    dir: "out",
    msg: {
      id: `${tag}-${n}`,
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "handled" },
    },
  });
  const commands = (n: number) => [
    { dir: "in", msg: { id: `${tag}-${n}`, type: "get_commands" } },
    {
      dir: "out",
      msg: {
        id: `${tag}-${n}`,
        type: "response",
        command: "get_commands",
        success: true,
        data: {
          commands: [
            {
              name: "mcp",
              source: "extension",
              sourceInfo: { path: "builtin:mcp", source: "builtin" },
            },
            {
              name: "ama-reload",
              source: "extension",
              sourceInfo: { path: "/agent/pi-extension.ts", source: "cli" },
            },
            // A prompt template of the same name, which Pi lists after the
            // extension commands, and which /mcp does not run.
            {
              name: "mcp",
              source: "prompt",
              sourceInfo: { path: "/agent/prompts/mcp.md" },
            },
          ],
        },
      },
    },
  ];
  const enoent = "ENOENT: no such file or directory, posix_spawn '/bin/false'";
  const lines = [
    ...opening,
    notify(
      `MCP servers need attention:\n  broken: failed: ${enoent}\n  linear: needs sign-in\nRun /mcp to fix.`,
      "warning",
    ),
    ...commands(3),
    command(4, "/mcp"),
    notify(
      `broken: failed (codemode)\n    ${enoent}\nlinear: needs sign-in, run /mcp login linear (codemode)\ndocs: connected, 2 tools (direct)`,
      "info",
    ),
    // Another extension's notices, which tell no MCP status or error.
    notify("Theme loaded.", "info"),
    handled(4),
    command(5, "/mcp reconnect broken"),
    notify(`MCP server "broken" failed to connect: ${enoent}`, "error"),
    handled(5),
    command(6, "/mcp reconnect docs"),
    notify("Another extension failed.", "error"),
    notify('Reconnected to MCP server "docs" (connected · 2 tools).', "info"),
    handled(6),
    // Pi refuses a disabled server without its name.
    command(7, "/mcp reconnect off"),
    notify("No enabled MCP server to reconnect.", "error"),
    handled(7),
    // Pi answers a command that failed as handled, after its error.
    command(8, "/ama-reload"),
    {
      dir: "out",
      msg: {
        type: "extension_error",
        extensionPath: "command:ama-reload",
        event: "command",
        error: "Wait for compaction to finish before reloading.",
      },
    },
    handled(8),
    command(9, "/ama-reload"),
    handled(9),
    // The commands again, after the reload.
    ...commands(10),
    command(11, "/mcp"),
    notify("docs: connected, 2 tools (direct)", "info"),
    handled(11),
    // Without a valid server, the status holds only the config's errors.
    command(12, "/mcp"),
    notify('config error: invalid server name "a.b"', "info"),
    handled(12),
  ];
  const file = join(root, "mcp.jsonl");
  await writeFile(file, lines.map((l) => JSON.stringify(l)).join("\n"));
  const pi = await start(file, { model: null, effort: null });
  expect(await Bun.file(join(root, "pi-extension.ts")).text()).toContain(
    'registerCommand("ama-reload"',
  );
  expect(await pi.next("mcp-issues")).toEqual({
    type: "mcp-issues",
    issues: [
      { name: "broken", status: "failed", error: enoent },
      { name: "linear", status: "needs-auth" },
    ],
  });
  await expect(pi.adapter.mcpReconnect?.("broken")).rejects.toThrow(
    `MCP server "broken" failed to connect: ${enoent}`,
  );
  await pi.adapter.mcpReconnect?.("docs");
  await expect(pi.adapter.mcpReconnect?.("off")).rejects.toThrow(
    "No enabled MCP server to reconnect.",
  );
  await expect(pi.adapter.mcpReload?.()).rejects.toThrow(
    "Pi refused the reload: Wait for compaction to finish before reloading.",
  );
  await pi.adapter.mcpReload?.();
  expect(await pi.adapter.mcpStatus?.()).toEqual([
    { name: "docs", status: "connected" },
  ]);
  expect(await pi.adapter.mcpStatus?.()).toEqual([]);
  // No /mcp command started a turn.
  expect(pi.events.filter((e) => e.type === "activity")).toEqual([
    { type: "activity", activity: "idle" },
  ]);
  await pi.adapter.stop();
});

/** Starts the adapter on Pi's start and a list of the commands. */
async function startWithCommands(commands: object[]) {
  const recorded = (await readFile(fixture("side-question"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const lines = [
    ...[0, 1, 2, 4].map((i) => recorded[i]),
    { dir: "in", msg: { id: "5526441b-3", type: "get_commands" } },
    {
      dir: "out",
      msg: {
        id: "5526441b-3",
        type: "response",
        command: "get_commands",
        success: true,
        data: { commands },
      },
    },
  ];
  const file = join(root, `commands-${crypto.randomUUID()}.jsonl`);
  await writeFile(file, lines.map((l) => JSON.stringify(l)).join("\n"));
  return start(file, { model: null, effort: null });
}

test("a Pi without MCP has no servers, and refuses an MCP command that it lacks, so that it sends no prompt", async () => {
  const pi = await startWithCommands([]);
  // Without MCP, no server runs.
  expect(await pi.adapter.mcpStatus?.()).toEqual([]);
  await expect(pi.adapter.mcpReconnect?.("docs")).rejects.toThrow(
    "this agent's Pi has no /mcp",
  );
  await expect(pi.adapter.mcpReload?.()).rejects.toThrow(
    "this agent's Pi started before the reload",
  );
  await pi.adapter.stop();
});

test("a Pi whose /mcp comes from another extension, such as pi-mcp-adapter, refuses the MCP calls with the reason", async () => {
  // pi-mcp-adapter replaces the built-in /mcp, and prints another text.
  const path = "/home/u/.pi/agent/npm/node_modules/pi-mcp-adapter/index.ts";
  const pi = await startWithCommands([
    { name: "mcp", source: "extension", sourceInfo: { path, source: "npm" } },
  ]);
  const reason = `this agent's Pi takes /mcp from ${path}, not from Pi's built-in MCP`;
  await expect(pi.adapter.mcpStatus?.()).rejects.toThrow(reason);
  await expect(pi.adapter.mcpReconnect?.("docs")).rejects.toThrow(reason);
  await pi.adapter.stop();
});

test("/autocompact sets the window through the extension without a turn, and a Pi from before it refuses", async () => {
  const recorded = (await readFile(fixture("side-question"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const tag = "5526441b";
  const lines = [
    ...[0, 1, 2, 4].map((i) => recorded[i]),
    { dir: "in", msg: { id: `${tag}-3`, type: "get_commands" } },
    {
      dir: "out",
      msg: {
        id: `${tag}-3`,
        type: "response",
        command: "get_commands",
        success: true,
        data: {
          commands: [
            {
              name: "ama-autocompact",
              source: "extension",
              sourceInfo: { path: "/agent/pi-extension.ts", source: "cli" },
            },
          ],
        },
      },
    },
    {
      dir: "in",
      msg: {
        id: `${tag}-4`,
        type: "prompt",
        message: "/ama-autocompact 300000",
      },
    },
    {
      dir: "out",
      msg: {
        id: `${tag}-4`,
        type: "response",
        command: "prompt",
        success: true,
        data: { disposition: "handled" },
      },
    },
  ];
  const file = join(root, "autocompact.jsonl");
  await writeFile(file, lines.map((l) => JSON.stringify(l)).join("\n"));
  const pi = await start(file, {
    model: null,
    effort: null,
    compactWindow: 200_000,
  });
  expect(await Bun.file(join(root, "pi-extension.ts")).text()).toContain(
    'registerCommand("ama-autocompact"',
  );
  await pi.adapter.prompt({ text: "/autocompact 300k", images: [] });
  expect(pi.events.slice(-2)).toEqual([
    { type: "settings", settings: { compactWindow: 300_000 } },
    { type: "activity", activity: "idle" },
  ]);
  expect(pi.events.some((e) => e.type === "turn-end")).toBe(false);
  await pi.adapter.stop();

  const older = await startWithCommands([]);
  await expect(
    older.adapter.prompt({ text: "/autocompact auto", images: [] }),
  ).rejects.toThrow("this agent's Pi started before /autocompact");
  await older.adapter.stop();
});

/** A history of a Claude Code stint, as a switch to Pi hands it on. */
const HISTORY: History = {
  marker: {
    id: "hs-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10",
    text: markerText(
      "hs-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10",
      { harness: "claude", model: "claude-opus-5-5" },
      { harness: "pi", model: "openrouter/z-ai/glm-5.3-flash" },
    ),
  },
  items: [
    {
      harness: "claude",
      model: "claude-opus-5-5",
      time: "2026-11-25T09:00:00.000Z",
      kind: "prompt",
      text: "Our codename is MARMALADE-7.",
      images: [],
    },
    {
      harness: "claude",
      model: "claude-opus-5-5",
      time: "2026-11-25T09:00:05.000Z",
      kind: "reply",
      text: "Noted.",
      final: true,
    },
  ],
};

/** Pi's folder of the agent's sessions under a config folder. */
const sessionsOf = (configDir: string) =>
  join(configDir, "sessions", `--${root.slice(1).replaceAll("/", "-")}--`);

test("a start from a history writes a session file and opens it, and then speaks Pi's protocol as on a written session", async () => {
  // The lines of H0.4's run on a written session (E1), with the rewind of
  // its next run (E5), in the order in which the adapter asks.
  const configDir = join(root, "pi");
  // An agent's folder through a symlink: Pi names the real one.
  const link = join(root, "link");
  await symlink(root, link);
  const pi = await start(fixture("history"), {
    cwd: link,
    env: { PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: configDir },
    from: { history: HISTORY },
  });

  // The file is where Pi puts a session of the agent's folder, under a new
  // ID and a name as Pi gives one, and nothing is left under the temporary
  // name.
  const folder = sessionsOf(configDir);
  const [flag, file = ""] = args(pi.logs).slice(-2);
  expect(flag).toBe("--session");
  const name =
    /^(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)_([0-9a-f-]{36})\.jsonl$/.exec(
      file.slice(folder.length + 1),
    );
  expect(file.startsWith(`${folder}/`)).toBe(true);
  expect(name).not.toBeNull();
  expect(await readdir(folder)).toEqual([file.slice(folder.length + 1)]);
  const text = await readFile(file, "utf8");
  const [header, ...rest] = text
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(header).toMatchObject({ type: "session", id: name?.[2], cwd: root });
  expect(rest.map((l) => l.type)).toEqual([
    "message",
    "message",
    "model_change",
    "custom_message",
  ]);
  expect(parseLines(text, "pi").map((i) => i.kind)).toEqual([
    "prompt",
    "reply",
    "divider",
  ]);

  // The replay names the file of its recording, as Pi names the file that
  // it opened. Whether Pi loads this file is H2.3's live check.
  expect((await pi.next("conversation")).conversation).toEqual({
    source: "ama:pi",
    agent: "pi",
    kind: "path",
    value:
      "/run/user/1000/h0-pi-1358594/agent/sessions/--run-user-1000-h0-pi-1358594-proj--/2026-11-20T09-00-00-000Z_5e1f0a01-0000-4000-8000-0000000000e1.jsonl",
    configDir,
  });
  await pi.next("activity");
  await pi.adapter.prompt({ text: "What was the codename?", images: [] });
  await pi.next("turn-end");
  // The adapter sends the rewind as on any session. That Pi rewinds in a
  // written session, E5 showed with its own file. H2.3's live check runs it
  // on the adapter's file.
  await pi.adapter.rewind("a2472cb2", false);
  expect(sent(pi.logs).at(-2)).toMatchObject({
    type: "prompt",
    message: "/ama-rewind a2472cb2",
  });
  await pi.adapter.stop();
  expect((await pi.next("exit")).code).toBe(0);
});

test("a start from a history that fails removes its session file", async () => {
  const configDir = join(root, "pi");
  await expect(
    start(fixture("history"), {
      command: "false",
      args: [],
      env: { PATH: process.env.PATH ?? "", PI_CODING_AGENT_DIR: configDir },
      from: { history: HISTORY },
    }),
  ).rejects.toThrow("pi did not start (exit code 1");
  expect(await readdir(sessionsOf(configDir))).toEqual([]);
});
