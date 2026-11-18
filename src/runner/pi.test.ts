// The Pi adapter against protocol lines that a live run recorded
// (fixtures/pi/), which replay-harness.ts plays back, so no test starts Pi.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Adapter, AdapterEvent, AdapterOptions } from "./adapter.ts";
import { startPi } from "./pi.ts";

const REPLAY = new URL("replay-harness.ts", import.meta.url).pathname;
const fixture = (name: string) =>
  new URL(`fixtures/pi/${name}.jsonl`, import.meta.url).pathname;

/** The session file of the recorded new session, as Pi named it. */
const RECORDED =
  "/tmp/ama-exp/pi/agent/sessions/--tmp-ama-exp-pi-proj--/2026-11-18T14-13-11-179Z_20124c7f-eabf-4160-9ace-4382c398cdb3.jsonl";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-pi-"));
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
  expect(own.slice(0, 7)).toEqual([
    "--mode",
    "rpc",
    "--approve",
    "--model",
    "openrouter/z-ai/glm-5.3-flash",
    "--thinking",
    "low",
  ]);
  expect(own[7]).toBe("--session-id");
  expect(own[8]).toMatch(/^[0-9a-f-]{36}$/);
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
    "prompt",
    "prompt",
    "prompt",
    "prompt",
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
      .slice(-2)
      .map((l) => l.type),
  ).toEqual(["clear_queue", "abort"]);
});

test("a session to continue opens its file", async () => {
  const file = join(root, "session.jsonl");
  await writeFile(file, "{}\n");
  const pi = await start(fixture("resume"), {
    from: { conversation: conversation(file), fork: false },
  });
  expect(args(pi.logs).slice(-2)).toEqual(["--session", file]);
  expect((await pi.next("conversation")).conversation.value).toBe(RECORDED);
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
    "/tmp/ama-exp/pi/agent/sessions/--tmp-ama-exp-pi-proj--/2026-11-18T14-13-21-634Z_01a1ef01-4a62-7104-872c-db0bc932c4ac.jsonl",
  );
  await pi.adapter.stop();
});

test("a session file that is not there fails the start", async () => {
  const file = join(root, "gone.jsonl");
  await expect(
    start(fixture("resume"), {
      from: { conversation: conversation(file), fork: false },
    }),
  ).rejects.toThrow(`the Pi session file ${file} is not there`);
});

test("a Pi that ends before it answers fails the start", async () => {
  await expect(
    start(fixture("resume"), { command: "false", args: [] }),
  ).rejects.toThrow("pi did not start (exit code 1");
});

test("a refused prompt leaves a note and the agent idle", async () => {
  const recording = join(root, "refused.jsonl");
  await writeFile(
    recording,
    [
      { dir: "in", msg: { id: "1", type: "get_state" } },
      out({ id: "1", command: "get_state", data: { sessionFile: "/s.jsonl" } }),
      { dir: "in", msg: { id: "p", type: "prompt" } },
      {
        dir: "out",
        msg: {
          id: "p",
          type: "response",
          command: "prompt",
          success: false,
          error: "no model",
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  const pi = await start(recording);
  await pi.next("activity");
  await pi.adapter.prompt({ text: "hi", images: [] });
  expect(await pi.next("note")).toEqual({
    type: "note",
    text: "Pi refused a prompt: no model",
  });
  expect((await pi.next("activity")).activity).toBe("idle");
  await pi.adapter.stop();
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
