// The Antigravity adapter against protocol lines that a live run recorded
// (fixtures/antigravity/, docs/antigravity/E1.org), which replay-harness.ts
// plays back, so no test starts agy.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterEvent, AdapterOptions } from "./adapter.ts";
import { pickModel, startAntigravity } from "./antigravity.ts";
import { holderHere } from "./held.ts";
import { INSTRUCTIONS } from "./skills.ts";

const REPLAY = new URL("replay-harness.ts", import.meta.url).pathname;
const fixture = (name: string) =>
  new URL(`fixtures/antigravity/${name}.jsonl`, import.meta.url).pathname;

/** The sessions of the recordings. */
const FIRST = "114600cd-f536-4576-9d7e-f41f20897926";
const SECOND = "ec613ba9-69da-4f6c-a0d1-02b5d969143f";

const conversation = (value: string) => ({
  source: "ama:antigravity",
  agent: "antigravity",
  kind: "id" as const,
  value,
  configDir: "/g",
});

let root: string;
/** A stand-in for agy, which drops the subcommand and replays its recording. */
let agy: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-agy-"));
  agy = join(root, "agy");
  await writeFile(
    agy,
    `#!/bin/sh\nshift\nexec ${process.execPath} ${REPLAY} "$@"\n`,
  );
  await chmod(agy, 0o755);
});
afterEach(async () => {
  await rm(root, { recursive: true });
});

async function start(recording: string, options: Partial<AdapterOptions> = {}) {
  const events: AdapterEvent[] = [];
  const logs: string[] = [];
  const taken = new Set<AdapterEvent>();
  let wake = () => {};
  const adapter = await startAntigravity({
    command: agy,
    args: [recording, "--gemini-dir", "/g"],
    cwd: root,
    dir: root,
    env: { PATH: process.env.PATH ?? "" },
    from: null,
    model: "gemini-3.8-flash",
    effort: "low",
    permissionMode: null,
    onEvent: (event) => {
      events.push(event);
      wake();
    },
    log: (line) => {
      logs.push(line);
      wake();
    },
    spawn: holderHere().link().spawn,
    attach: null,
    ...options,
  });
  /** Waits until the check holds, which an event or a log line can change. */
  async function until(check: () => boolean) {
    while (!check()) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  /** The next event of the type that no earlier wait took. */
  async function next<T extends AdapterEvent["type"]>(type: T) {
    let event: AdapterEvent | undefined;
    await until(() => {
      event = events.find((e) => e.type === type && !taken.has(e));
      return event !== undefined;
    });
    taken.add(event as AdapterEvent);
    return event as Extract<AdapterEvent, { type: T }>;
  }
  /** The line that the adapter sent and that the replay read, once it logged it. */
  async function sentLine(check: (line: Sent) => boolean) {
    await until(() => sent(logs).some(check));
    return sent(logs).find(check) as Sent;
  }
  return { adapter, events, logs, next, until, sentLine };
}

// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC line
type Sent = Record<string, any>;

/**
 * The lines that the adapter sent, as the replay logs them. It cuts a line
 * at 500 characters, and of a cut line only the method is left.
 */
const sent = (logs: string[]): Sent[] =>
  logs.flatMap((l) => {
    if (!l.startsWith("agy: in: ")) return [];
    const text = l.slice(9);
    try {
      return [JSON.parse(text)];
    } catch {
      return [{ method: /"method":"([^"]+)"/.exec(text)?.[1], text }];
    }
  });

test("a new session: the app's instructions, the settings, and a turn", async () => {
  const agy = await start(fixture("new-session"));
  expect(agy.events).toContainEqual({
    type: "conversation",
    conversation: conversation(FIRST),
  });
  expect(agy.events).toContainEqual({
    type: "settings",
    settings: {
      model: "gemini-3.8-flash",
      effort: "low",
      permissionMode: "default",
    },
  });
  expect(agy.events.at(-1)).toEqual({ type: "activity", activity: "idle" });
  const opened = await agy.sentLine((l) => l.method === "session/new");
  // What every agent of ama gets on top of the system prompt.
  expect(opened.text).toContain(JSON.stringify(INSTRUCTIONS).slice(1, 100));

  const before = agy.events.length;
  await agy.adapter.prompt({
    text: "Reply with the single word pong.",
    images: [],
  });
  await agy.next("turn-end");
  expect(agy.events.slice(before)).toEqual([
    { type: "activity", activity: "working" },
    { type: "context", tokens: 9310, window: 1048576 },
    { type: "turn-end" },
  ]);
  await agy.adapter.stop();
  expect(await agy.next("exit")).toEqual({
    type: "exit",
    code: 0,
    signal: null,
  });
});

test("through a model gateway, the model is an ID that ends in its effort", async () => {
  // Each form that a caller may name sets the same ID.
  for (const [model, effort] of [
    ["gemini-3.8-flash", "high"],
    ["gemini-3.8-flash-high", null],
    ["gemini-3.8-flash", null],
  ]) {
    const agy = await start(fixture("gateway"), { model, effort });
    expect(await agy.next("settings")).toEqual({
      type: "settings",
      settings: {
        model: "gemini-3.8-flash",
        effort: "high",
        permissionMode: "default",
      },
    });
    await agy.adapter.prompt({
      text: "Reply with the single word pong.",
      images: [],
    });
    await agy.next("turn-end");
    const set = await agy.sentLine(
      (l) => l.method === "session/set_config_option",
    );
    expect(set.params).toMatchObject({
      configId: "model",
      value: "gemini-3.8-flash-high",
    });
    await agy.adapter.stop();
  }
});

test("a failed model call becomes a note, since agy writes it into no transcript", async () => {
  const agy = await start(fixture("gateway-error"), {
    model: null,
    effort: null,
  });
  await agy.adapter.prompt({
    text: "Reply with the single word pong.",
    images: [],
  });
  expect((await agy.next("note")).text).toStartWith(
    'agy: ⚠ request failed (code 401): {"error":"Invalid API key"}',
  );
  await agy.next("turn-end");
  await agy.adapter.stop();
});

test("pickModel takes a family and an effort, or an ID that names its effort", () => {
  const option = (id: string, values: string[]) => ({
    id,
    currentValue: values[0] as string,
    options: values.map((value) => ({ value })),
  });
  // A Google sign-in: families, and the efforts apart.
  const google = [
    option("model", [
      "gemini-4-hydrogen",
      "gemini-3.8-flash",
      "gpt-oss-120b-medium",
    ]),
    option("thought_level", ["low", "medium", "high"]),
  ];
  expect(pickModel("gemini-3.8-flash", "low", google)).toEqual({
    model: "gemini-3.8-flash",
    level: "low",
  });
  expect(pickModel("gemini-3.8-flash-low", null, google)).toEqual({
    model: "gemini-3.8-flash",
    level: "low",
  });
  expect(pickModel("gpt-oss-120b-medium", null, google)).toEqual({
    model: "gpt-oss-120b-medium",
    level: null,
  });
  // A gateway: IDs, some without an effort.
  const gateway = [
    option("model", [
      "gemini-4-hydrogen-xhigh",
      "gemini-3.8-flash-high",
      "claude-opus-5-5",
    ]),
  ];
  expect(pickModel("gemini-4-hydrogen", "xhigh", gateway)).toEqual({
    model: "gemini-4-hydrogen-xhigh",
    level: null,
  });
  expect(pickModel("claude-opus-5-5", "high", gateway)).toEqual({
    model: "claude-opus-5-5",
    level: null,
  });
  expect(() => pickModel("gemini-3.8-flash", "low", gateway)).toThrow(
    "agy offers no model gemini-3.8-flash with the effort low: it offers gemini-4-hydrogen-xhigh, gemini-3.8-flash-high, claude-opus-5-5",
  );
  // Without the options, as after an attach, the names go as they are.
  expect(pickModel("gemini-3.8-flash", "low", [])).toEqual({
    model: "gemini-3.8-flash",
    level: "low",
  });
});

test("a permission, then a steer: only the newest prompt's answer ends the turn", async () => {
  const agy = await start(fixture("permission-steer"));
  await agy.adapter.prompt({
    text: "Run the shell command: sleep 20 && echo done.",
    images: [],
  });
  const { request } = await agy.next("request");
  expect(request).toMatchObject({
    kind: "permission",
    harnessId: "2",
    question: {
      agent: "antigravity",
      questions: [
        {
          header: "run_command",
          question: "sleep 20 && echo done",
          options: [{ label: "Allow" }, { label: "Deny" }],
        },
      ],
    },
  });
  await agy.adapter.answer("2", [{ picks: [0], text: "" }]);
  await agy.adapter.steer({ text: "Also, say the word banana.", images: [] });
  await agy.next("turn-end");
  const answer = await agy.sentLine((l) => l.id === "2");
  expect(answer.result).toEqual({
    outcome: { outcome: "selected", optionId: "allow" },
  });
  // The first prompt's answer came before the turn's last context.
  expect(agy.events.filter((e) => e.type === "turn-end")).toHaveLength(1);
  expect(agy.events.at(-2)).toEqual({
    type: "context",
    tokens: 10542,
    window: 1048576,
  });
  await agy.adapter.stop();
});

test("the mode that asks nothing allows each request itself", async () => {
  // The recording with a third setting, the mode, after the effort.
  const lines = (await readFile(fixture("permission-steer"), "utf8"))
    .trim()
    .split("\n");
  const file = join(root, "skip.jsonl");
  await writeFile(
    file,
    [...lines.slice(0, 14), ...lines.slice(10, 14), ...lines.slice(14)].join(
      "\n",
    ),
  );
  const agy = await start(file, { permissionMode: "skip-permissions" });
  expect(await agy.next("settings")).toEqual({
    type: "settings",
    settings: {
      model: "gemini-3.8-flash",
      effort: "low",
      permissionMode: "skip-permissions",
    },
  });
  await agy.adapter.prompt({
    text: "Run the shell command: sleep 20 && echo done.",
    images: [],
  });
  // The reply after the permission.
  await agy.until(() =>
    agy.events.some((e) => e.type === "context" && e.tokens === 10167),
  );
  await agy.adapter.steer({ text: "Also, say the word banana.", images: [] });
  await agy.next("turn-end");
  expect(agy.events.some((e) => e.type === "request")).toBe(false);
  const answer = await agy.sentLine((l) => l.id === "2");
  expect(answer.result).toEqual({
    outcome: { outcome: "selected", optionId: "allow" },
  });
  const mode = await agy.sentLine((l) => l.params?.configId === "mode");
  expect(mode.params.value).toBe("default");
  await agy.adapter.stop();
});

test("a mode that agy refuses keeps the old one, which asks", async () => {
  const lines = (await readFile(fixture("permission-steer"), "utf8"))
    .trim()
    .split("\n");
  const refusal = [
    { dir: "in", msg: { id: 99, method: "session/set_config_option" } },
    {
      dir: "out",
      msg: { jsonrpc: "2.0", id: 99, error: { code: -32603, message: "no" } },
    },
  ].map((line) => JSON.stringify(line));
  const file = join(root, "refused.jsonl");
  await writeFile(
    file,
    [...lines.slice(0, 14), ...refusal, ...lines.slice(14)].join("\n"),
  );
  const agy = await start(file);
  await expect(
    agy.adapter.set({ permissionMode: "skip-permissions" }),
  ).rejects.toThrow("agy: no");
  await agy.adapter.prompt({
    text: "Run the shell command: sleep 20 && echo done.",
    images: [],
  });
  expect((await agy.next("request")).request.harnessId).toBe("2");
  await agy.adapter.answer("2", [{ picks: [0], text: "" }]);
  await agy.adapter.steer({ text: "Also, say the word banana.", images: [] });
  await agy.next("turn-end");
  // A set with null, or with a mode that agy lacks, sends agy nothing.
  await expect(agy.adapter.set({ permissionMode: null })).rejects.toThrow(
    "no mode null",
  );
  await expect(
    agy.adapter.set({ model: "gemini-3.8-flash", permissionMode: "yolo" }),
  ).rejects.toThrow("no permission mode yolo");
  await agy.adapter.stop();
});

test("an interrupt cancels the turn and its waiting permission", async () => {
  const agy = await start(fixture("cancel"));
  await agy.adapter.prompt({
    text: "Run the shell command: rm -f README.md",
    images: [],
  });
  const { request } = await agy.next("request");
  await agy.adapter.interrupt();
  expect(await agy.next("request-gone")).toEqual({
    type: "request-gone",
    harnessId: request.harnessId,
  });
  await agy.next("turn-end");
  await agy.sentLine((l) => l.method === "session/cancel");
  const answer = await agy.sentLine((l) => l.id === "3");
  expect(answer.result).toEqual({ outcome: { outcome: "cancelled" } });
  await agy.adapter.stop();
});

test("a resume opens the session by its ID, and sets the model again", async () => {
  const agy = await start(fixture("resume"), {
    from: { conversation: conversation(SECOND), fork: false },
  });
  expect(await agy.next("conversation")).toEqual({
    type: "conversation",
    conversation: conversation(SECOND),
  });
  await agy.adapter.prompt({ text: "Quote your instruction.", images: [] });
  await agy.next("turn-end");
  await agy.sentLine((l) => l.method === "session/prompt");
  expect(sent(agy.logs).map((l) => l.method)).toEqual([
    "initialize",
    "session/resume",
    "session/set_config_option",
    "session/set_config_option",
    "session/prompt",
  ]);
  // The appended prompt stays with the session, so a resume sends none.
  expect(sent(agy.logs)[1]?.params).toEqual({
    sessionId: SECOND,
    cwd: root,
    mcpServers: [],
  });
  await agy.adapter.stop();
});

/**
 * Starts a logic on the recording, sends its prompt, and lets it die with
 * the permission open, so that a second logic attaches to the same agy.
 */
async function attached(recording: string) {
  const holder = holderHere();
  const passed = holder.link();
  passed.ready();
  const first = await start(recording, { spawn: passed.spawn });
  await first.adapter.prompt({
    text: "Run the shell command: sleep 20 && echo done.",
    images: [],
  });
  const asked = (await first.next("request")).request;
  holder.detach();
  const link = holder.link();
  let held = link.held;
  const second = await start(recording, {
    spawn: (spec) => {
      const taken = held?.process;
      held = null;
      return taken ?? link.spawn(spec);
    },
    attach: { requests: [asked], working: true },
    from: { conversation: conversation(FIRST), fork: false },
  });
  return second;
}

test("after an attach, the earlier logic's prompt ends the turn", async () => {
  // The recording without the steer: the first prompt's answer comes next.
  const lines = (await readFile(fixture("permission-steer"), "utf8"))
    .trim()
    .split("\n");
  const steer = lines.findLastIndex((l) => l.includes('"session/prompt"'));
  const close = lines.findIndex((l) => l.includes('"session/close"'));
  const file = join(root, "no-steer.jsonl");
  await writeFile(
    file,
    [...lines.slice(0, steer), lines[steer + 1], ...lines.slice(close)].join(
      "\n",
    ),
  );
  const second = await attached(file);
  await second.adapter.answer("2", [{ picks: [0], text: "" }]);
  await second.next("turn-end");
  expect(second.events.filter((e) => e.type === "turn-end")).toHaveLength(1);
  await second.adapter.stop();
});

test("an attach answers a permission of the record, and a steer after it ends the turn", async () => {
  const second = await attached(fixture("permission-steer"));
  // The record holds the agent's state, and agy cannot say it.
  expect(second.events).toEqual([]);
  await second.adapter.answer("2", [{ picks: [0], text: "" }]);
  await second.adapter.steer({
    text: "Also, say the word banana.",
    images: [],
  });
  await second.next("turn-end");
  expect(second.events.filter((e) => e.type === "turn-end")).toHaveLength(1);
  const answer = await second.sentLine((l) => l.id === "2");
  expect(answer.result.outcome.optionId).toBe("allow");
  await second.adapter.stop();
});

test("a fork and a history from another harness are refused", async () => {
  await expect(
    start(fixture("new-session"), {
      from: { conversation: conversation(FIRST), fork: true },
    }),
  ).rejects.toThrow("Antigravity cannot fork");
  await expect(
    start(fixture("new-session"), {
      from: { history: { items: [], marker: { id: "m", text: "marker" } } },
    }),
  ).rejects.toThrow("no history");
});
