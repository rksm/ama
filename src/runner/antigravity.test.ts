// The Antigravity adapter against protocol lines that a live run recorded
// (fixtures/antigravity/, docs/antigravity/E1.org), which replay-harness.ts
// plays back, so no test starts agy.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  antigravityDbPath,
  antigravityTranscriptPath,
  STEP_PLANNER_RESPONSE,
  STEP_USER_INPUT,
  writeVarint,
} from "../conversation/antigravity-store.ts";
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

/** A conversation as the record names it: in agy's default data folder of the Gemini folder /g, or in the folder that `configDir` names. */
const conversation = (value: string, configDir = "/g") => ({
  source: "ama:antigravity",
  agent: "antigravity",
  kind: "id" as const,
  value,
  configDir,
});

let root: string;
/**
 * A stand-in for agy, which checks that the adapter runs `agy acp` with the
 * flag that approves every permission, writes the data folder that it gets
 * into the file `data-dir`, and replays its recording.
 */
let agy: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-agy-"));
  agy = join(root, "agy");
  await writeFile(
    agy,
    `#!/bin/sh\n[ "$1 $2" = "acp --dangerously-skip-permissions" ] || exit 9\nshift 2\nif [ "$1" = --app-data-dir ]; then printf %s "$2" > "\${0%/*}/data-dir"; shift 2; fi\nexec ${process.execPath} ${REPLAY} "$@"\n`,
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
  // A data folder of its own, inside the Gemini folder, by the agent's ID.
  const own = `ama/${basename(root)}`;
  expect(await readFile(join(root, "data-dir"), "utf8")).toBe(own);
  expect(agy.events).toContainEqual({
    type: "conversation",
    conversation: conversation(FIRST, `/g/${own}`),
  });
  const commands = agy.events.find((e) => e.type === "commands");
  expect(
    commands?.type === "commands" ? commands.commands.slice(0, 3) : [],
  ).toEqual([
    {
      name: "goal",
      description: "Run until the specified goal is completely finished.",
    },
    {
      name: "compact",
      description:
        "Compact the conversation now (summarize history to free up the context window).",
    },
    {
      name: "schedule",
      description:
        "Run an instruction on a recurring schedule or as a one-time timer.",
    },
  ]);
  expect(agy.events).toContainEqual({
    type: "settings",
    settings: {
      model: "gemini-3.8-flash",
      effort: "low",
      permissionMode: null,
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
        permissionMode: null,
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
  // What the model switch sends after splitting a model ID whose name ends in a level.
  expect(pickModel("gpt-oss-120b", "medium", google)).toEqual({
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

test("an agent has no permission modes, also one whose record named one", async () => {
  // A record from before the flag named the mode skip-permissions.
  const agy = await start(fixture("new-session"), {
    permissionMode: "skip-permissions",
  });
  expect(await agy.next("settings")).toMatchObject({
    settings: { permissionMode: null },
  });
  await expect(agy.adapter.set({ permissionMode: "plan" })).rejects.toThrow(
    "Antigravity has no permission modes",
  );
  await agy.adapter.prompt({
    text: "Reply with the single word pong.",
    images: [],
  });
  await agy.next("turn-end");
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

test("a resume opens the session by its ID in the data folder that the record names", async () => {
  // An agent's own folder.
  const own = await start(fixture("resume"), {
    from: { conversation: conversation(SECOND, "/g/ama/x"), fork: false },
  });
  expect(await readFile(join(root, "data-dir"), "utf8")).toBe("ama/x");
  expect(await own.next("conversation")).toEqual({
    type: "conversation",
    conversation: conversation(SECOND, "/g/ama/x"),
  });
  await own.adapter.stop();
  await rm(join(root, "data-dir"));
  // A record from before, which names the Gemini folder: agy's default one.
  const agy = await start(fixture("resume"), {
    from: { conversation: conversation(SECOND), fork: false },
  });
  expect(await Bun.file(join(root, "data-dir")).exists()).toBe(false);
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

test("a prompt with an image sends an ACP image block alongside its text", async () => {
  const agy = await start(fixture("new-session"));
  const pngPath = join(root, "dot.png");
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  await writeFile(pngPath, pngBytes);
  await agy.adapter.prompt({
    text: "What is this?",
    images: [pngPath],
  });
  await agy.next("turn-end");
  const sentPrompt = await agy.sentLine((l) => l.method === "session/prompt");
  expect(sentPrompt.params.prompt).toEqual([
    { type: "text", text: "What is this?" },
    {
      type: "image",
      mimeType: "image/png",
      data: pngBytes.toString("base64"),
    },
  ]);
  await agy.adapter.stop();
});

test("a history from another harness is refused", async () => {
  await expect(
    start(fixture("new-session"), {
      from: { history: { items: [], marker: { id: "m", text: "marker" } } },
    }),
  ).rejects.toThrow("no history");
});

test("fork copies the source DB and transcript into the new agent's own data folder and resumes under a new ID", async () => {
  const gemini = join(root, "gemini-fork");
  const srcData = join(gemini, "ama", "src-agent");
  await mkdir(join(srcData, "conversations"), { recursive: true });
  makeAgyDb(antigravityDbPath(srcData, FIRST), FIRST);
  await mkdir(join(srcData, "brain", FIRST, ".system_generated", "logs"), {
    recursive: true,
  });
  await writeFile(
    antigravityTranscriptPath(srcData, FIRST),
    '{"step_index":0}\n{"step_index":1}\n',
  );

  // Replay script returns whatever sessionId the adapter requested in session/resume.
  const forkReplay = join(root, "fork-replay.jsonl");
  const lines = (await readFile(fixture("resume"), "utf8"))
    .trim()
    .split("\n")
    .map((l) => {
      if (!l.includes('"configOptions"') || !l.includes(SECOND)) return l;
      const obj = JSON.parse(l);
      // Omit sessionId so the adapter keeps its newly generated fork UUID.
      if (obj.msg?.result?.sessionId) delete obj.msg.result.sessionId;
      return JSON.stringify(obj);
    });
  await writeFile(forkReplay, lines.join("\n"));

  const forkDir = join(root, "fork-agent");
  await mkdir(forkDir, { recursive: true });
  const agy = await start(forkReplay, {
    dir: forkDir,
    args: [forkReplay, "--gemini-dir", gemini],
    from: { conversation: conversation(FIRST, srcData), fork: true },
  });

  // Fork runs in its own data folder (ama/fork-agent), NOT the source's.
  expect(await readFile(join(root, "data-dir"), "utf8")).toBe("ama/fork-agent");
  const conv = await agy.next("conversation");
  const dstId = conv.conversation.value;
  expect(dstId).not.toBe(FIRST);
  expect(conv.conversation.configDir).toBe(join(gemini, "ama", "fork-agent"));

  // session/resume was called with the new fork ID.
  const resumed = await agy.sentLine((l) => l.method === "session/resume");
  expect(resumed.params.sessionId).toBe(dstId);

  // Copied transcript and rewritten DB exist in the fork's data folder.
  const dstData = join(gemini, "ama", "fork-agent");
  expect(
    await readFile(antigravityTranscriptPath(dstData, dstId), "utf8"),
  ).toBe('{"step_index":0}\n{"step_index":1}\n');
  const db = new Database(antigravityDbPath(dstData, dstId), {
    readonly: true,
  });
  const meta = db.query("SELECT cascade_id FROM trajectory_meta").get() as {
    cascade_id: string;
  };
  expect(meta.cascade_id).toBe(dstId);
  db.close();
  await agy.adapter.stop();
});

test("choice questions via elicitation/create: picks, multi-select, write-in, and cancel", async () => {
  const agy = await start(fixture("choice-form"), {
    model: "gemini-3.8-flash",
    effort: "high",
  });
  const init = await agy.sentLine((l) => l.method === "initialize");
  expect(init.params.clientCapabilities.elicitation).toEqual({ form: {} });

  // Turn 1: single-select + multi-select answered with option picks.
  await agy.adapter.prompt({
    text: "Ask 2 questions.",
    images: [],
  });
  const req1 = (await agy.next("request")).request;
  expect(req1).toMatchObject({
    kind: "choice",
    harnessId: "1",
    endsWithPrompt: false,
    question: {
      agent: "antigravity",
      tool: "ask_question",
      callId: "call_15435289942638110178",
      questions: [
        {
          question: "Which color?",
          options: [{ label: "(Recommended) Red" }, { label: "Blue" }],
          multiSelect: false,
          other: true,
        },
        {
          question: "Which toppings?",
          options: [
            { label: "Cheese" },
            { label: "Olives" },
            { label: "Peppers" },
          ],
          multiSelect: true,
          other: true,
        },
      ],
    },
  });
  await agy.adapter.answer("1", [
    { picks: [1], text: "" },
    { picks: [0, 2], text: "" },
  ]);
  await agy.next("turn-end");
  const ans1 = await agy.sentLine((l) => l.id === "1");
  expect(ans1.result).toEqual({
    action: "accept",
    content: { q1: "2", q2: ["1", "3"] },
  });

  // Turn 2: single-select + multi-select answered with write-in ("Other") text.
  await agy.adapter.prompt({
    text: "Ask again.",
    images: [],
  });
  const req2 = (await agy.next("request")).request;
  expect(req2.harnessId).toBe("2");
  await agy.adapter.answer("2", [
    { picks: [], text: "Custom purple" },
    { picks: [], text: "Extra mushrooms" },
  ]);
  await agy.next("turn-end");
  const ans2 = await agy.sentLine((l) => l.id === "2");
  expect(ans2.result).toEqual({
    action: "accept",
    content: { q1_other: "Custom purple", q2_other: "Extra mushrooms" },
  });

  // Turn 3: interrupt cancels the waiting elicitation and ends the turn.
  await agy.adapter.prompt({
    text: "Pick A or B?",
    images: [],
  });
  const req3 = (await agy.next("request")).request;
  expect(req3.harnessId).toBe("3");
  await agy.adapter.interrupt();
  expect(await agy.next("request-gone")).toEqual({
    type: "request-gone",
    harnessId: "3",
  });
  await agy.next("turn-end");
  const ans3 = await agy.sentLine((l) => l.id === "3");
  expect(ans3.result).toEqual({ action: "cancel" });
  await agy.adapter.stop();
});

test("an attach restores and answers a waiting elicitation choice question from the record", async () => {
  // Keep turn 1 through its end, plus session/close.
  const lines = (await readFile(fixture("choice-form"), "utf8"))
    .trim()
    .split("\n");
  const turn2 = lines.findIndex((l) => l.includes('"prompt-t-5"'));
  const close = lines.findIndex((l) => l.includes('"session/close"'));
  const file = join(root, "elicit-attach.jsonl");
  await writeFile(
    file,
    [...lines.slice(0, turn2), ...lines.slice(close)].join("\n"),
  );
  const holder = holderHere();
  const passed = holder.link();
  passed.ready();
  const first = await start(file, {
    spawn: passed.spawn,
    model: "gemini-3.8-flash",
    effort: "high",
  });
  await first.adapter.prompt({ text: "Ask 2 questions.", images: [] });
  const asked = (await first.next("request")).request;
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
    from: {
      conversation: conversation("a4d8807a-e2b7-488e-b80a-cbb120db7111"),
      fork: false,
    },
  });
  // Answer with single-select write-in and multi-select pick + write-in.
  await second.adapter.answer("1", [
    { picks: [], text: "Custom purple" },
    { picks: [1], text: "Jalapenos" },
  ]);
  await second.next("turn-end");
  const ans = await second.sentLine((l) => l.id === "1");
  expect(ans.result).toEqual({
    action: "accept",
    content: { q1_other: "Custom purple", q2: ["2"], q2_other: "Jalapenos" },
  });
  await second.adapter.stop();
});

test("an unsupported elicitation/create schema is declined with a note", async () => {
  const lines = (await readFile(fixture("choice-form"), "utf8"))
    .trim()
    .split("\n");
  const turn2 = lines.findIndex((l) => l.includes('"prompt-t-5"'));
  const close = lines.findIndex((l) => l.includes('"session/close"'));
  const patched = [...lines.slice(0, turn2), ...lines.slice(close)].map((l) => {
    if (!l.includes('"elicitation/create"')) return l;
    const obj = JSON.parse(l);
    obj.msg.params.requestedSchema = {
      type: "object",
      properties: { color: { type: "string", enum: ["red", "blue"] } },
    };
    return JSON.stringify(obj);
  });
  const file = join(root, "elicit-unsupported.jsonl");
  await writeFile(file, patched.join("\n"));
  const agy = await start(file, {
    model: "gemini-3.8-flash",
    effort: "high",
  });
  await agy.adapter.prompt({ text: "Ask something.", images: [] });
  const note = await agy.next("note");
  expect(note.text).toContain("declined Antigravity's elicitation request");
  await agy.next("turn-end");
  const ans = await agy.sentLine((l) => l.id === "1");
  expect(ans.result).toEqual({ action: "decline" });
  expect(agy.events.filter((e) => e.type === "request")).toHaveLength(0);
  await agy.adapter.stop();
});

/** Writes a minimal Antigravity SQLite conversation DB for rewind/fork tests. */
function makeAgyDb(dbPath: string, sessionId: string): void {
  const db = new Database(dbPath);
  db.run(
    "CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id))",
  );
  db.run(
    "CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx))",
  );
  db.run(
    "CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))",
  );
  db.run(
    "CREATE TABLE executor_metadata (idx integer, data blob, PRIMARY KEY (idx))",
  );
  db.run(
    "CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id))",
  );
  db.run("INSERT INTO trajectory_meta VALUES ('traj-old', ?, 4, 17)", [
    sessionId,
  ]);
  for (const [idx, type] of [
    [0, STEP_USER_INPUT],
    [1, STEP_PLANNER_RESPONSE],
    [2, STEP_USER_INPUT],
    [3, STEP_PLANNER_RESPONSE],
  ] as const) {
    db.run("INSERT INTO steps VALUES (?, ?, 3, ?)", [
      idx,
      type,
      new Uint8Array(),
    ]);
  }
  // gen_metadata f2 packed: [1] and [3]
  db.run("INSERT INTO gen_metadata VALUES (0, ?, 3)", [
    new Uint8Array([0x12, 0x01, 0x01]),
  ]);
  db.run("INSERT INTO gen_metadata VALUES (1, ?, 3)", [
    new Uint8Array([0x12, 0x01, 0x03]),
  ]);
  // executor_metadata f2=1, f3=1 and f2=2, f3=3
  db.run("INSERT INTO executor_metadata VALUES (0, ?)", [
    new Uint8Array([0x10, 0x01, 0x18, 0x01]),
  ]);
  db.run("INSERT INTO executor_metadata VALUES (1, ?)", [
    new Uint8Array([0x10, 0x02, 0x18, 0x03]),
  ]);
  // trajectory_metadata_blob f6 = sessionId
  const idBytes = new TextEncoder().encode(sessionId);
  const tag = writeVarint(6 * 8 + 2);
  const len = writeVarint(idBytes.length);
  const blob = new Uint8Array(tag.length + len.length + idBytes.length);
  blob.set(tag, 0);
  blob.set(len, tag.length);
  blob.set(idBytes, tag.length + len.length);
  db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [blob]);
  db.close();
}

test("rewind cuts SQLite, restarts agy with session/resume, reports rewind until next prompt, and refuses files or bad step", async () => {
  const gemini = join(root, "gemini");
  const dataDir = join(gemini, "ama", basename(root));
  await mkdir(join(dataDir, "conversations"), { recursive: true });
  const tPath = antigravityTranscriptPath(dataDir, SECOND);
  await mkdir(join(dataDir, "brain", SECOND, ".system_generated", "logs"), {
    recursive: true,
  });
  await writeFile(tPath, '{"step_index":0}\n{"step_index":2}\n');
  const dbPath = antigravityDbPath(dataDir, SECOND);
  makeAgyDb(dbPath, SECOND);

  // Wrapper counts spawns so both initial resume and post-rewind resume replay cleanly.
  const spawnsFile = join(root, "spawns");
  const multiAgy = join(root, "multi-agy");
  await writeFile(
    multiAgy,
    `#!/bin/sh
[ "$1 $2" = "acp --dangerously-skip-permissions" ] || exit 9
shift 2
if [ "$1" = --app-data-dir ]; then shift 2; fi
printf x >> ${JSON.stringify(spawnsFile)}
exec ${process.execPath} ${REPLAY} "$@"
`,
  );
  await chmod(multiAgy, 0o755);

  const agy = await start(fixture("resume"), {
    command: multiAgy,
    args: [fixture("resume"), "--gemini-dir", gemini],
    from: { conversation: conversation(SECOND, dataDir), fork: false },
    model: "gemini-3.8-flash",
    effort: "low",
  });
  await agy.next("activity");

  // Refusals happen before stopping agy (still only 1 spawn, no exit).
  await expect(agy.adapter.rewind("2", true)).rejects.toThrow(
    "cannot restore files",
  );
  await expect(agy.adapter.rewind("1", false)).rejects.toThrow(
    "not a user prompt",
  );
  await expect(agy.adapter.rewind("bad", false)).rejects.toThrow(
    "invalid Antigravity step",
  );
  expect(await readFile(spawnsFile, "utf8")).toBe("x");
  expect(agy.events.filter((e) => e.type === "exit")).toHaveLength(0);

  // Valid rewind stops old agy, cuts SQLite at step 2, spawns a new agy,
  // resumes the same session, and emits conversation.rewind without exiting.
  await agy.adapter.rewind("2", false);
  expect(await readFile(spawnsFile, "utf8")).toBe("xx");
  expect(agy.events.filter((e) => e.type === "exit")).toHaveLength(0);

  const db = new Database(dbPath, { readonly: true });
  expect(db.query("SELECT idx FROM steps ORDER BY idx").all()).toEqual([
    { idx: 0 },
    { idx: 1 },
  ]);
  expect(db.query("SELECT idx FROM gen_metadata").all()).toEqual([{ idx: 0 }]);
  expect(db.query("SELECT idx FROM executor_metadata").all()).toEqual([
    { idx: 0 },
  ]);
  db.close();

  const convEvents = agy.events.filter((e) => e.type === "conversation");
  expect(convEvents.at(-1)).toEqual({
    type: "conversation",
    conversation: {
      ...conversation(SECOND, dataDir),
      rewind: {
        prompt: "2",
        bytes: Buffer.byteLength('{"step_index":0}\n{"step_index":2}\n'),
      },
    },
  });

  // Next prompt clears conversation.rewind.
  await agy.adapter.prompt({ text: "Quote your instruction.", images: [] });
  const cleared = agy.events.filter((e) => e.type === "conversation").at(-1);
  expect(cleared).toEqual({
    type: "conversation",
    conversation: conversation(SECOND, dataDir),
  });
  await agy.next("turn-end");

  // Stopping the adapter exits only once (for the replacement process).
  await agy.adapter.stop();
  await agy.next("exit");
  expect(agy.events.filter((e) => e.type === "exit")).toHaveLength(1);
});

test("resume keeps conversation.rewind while the transcript has not grown, and drops it once grown", async () => {
  const gemini = join(root, "gemini-keep");
  const dataDir = join(gemini, "ama", "keep");
  const tPath = antigravityTranscriptPath(dataDir, SECOND);
  await mkdir(join(dataDir, "brain", SECOND, ".system_generated", "logs"), {
    recursive: true,
  });
  await writeFile(tPath, '{"step_index":0}\n');
  const bytes = Buffer.byteLength('{"step_index":0}\n');

  const kept = await start(fixture("resume"), {
    args: [fixture("resume"), "--gemini-dir", gemini],
    from: {
      conversation: {
        ...conversation(SECOND, dataDir),
        rewind: { prompt: "0", bytes },
      },
      fork: false,
    },
  });
  expect(await kept.next("conversation")).toEqual({
    type: "conversation",
    conversation: {
      ...conversation(SECOND, dataDir),
      rewind: { prompt: "0", bytes },
    },
  });
  await kept.adapter.stop();

  // Once the transcript grows past bytes, resume drops rewind.
  await writeFile(tPath, '{"step_index":0}\n{"step_index":0}\n');
  const cleared = await start(fixture("resume"), {
    args: [fixture("resume"), "--gemini-dir", gemini],
    from: {
      conversation: {
        ...conversation(SECOND, dataDir),
        rewind: { prompt: "0", bytes },
      },
      fork: false,
    },
  });
  expect(await cleared.next("conversation")).toEqual({
    type: "conversation",
    conversation: conversation(SECOND, dataDir),
  });
  await cleared.adapter.stop();
});

test("rewind succeeds and keeps conversation.rewind when the first restart fails but recovery succeeds", async () => {
  const gemini = join(root, "gemini-fail-once");
  const dataDir = join(gemini, "ama", basename(root));
  await mkdir(join(dataDir, "conversations"), { recursive: true });
  await mkdir(join(dataDir, "brain", SECOND, ".system_generated", "logs"), {
    recursive: true,
  });
  const tBytes = Buffer.byteLength('{"step_index":0}\n{"step_index":2}\n');
  await writeFile(
    antigravityTranscriptPath(dataDir, SECOND),
    '{"step_index":0}\n{"step_index":2}\n',
  );
  makeAgyDb(antigravityDbPath(dataDir, SECOND), SECOND);

  // Spawn 1 succeeds, spawn 2 exits with error (failed post-cut restart), spawn 3 succeeds (recovery).
  const countFile = join(root, "spawn-count");
  const flakyAgy = join(root, "flaky-agy");
  await writeFile(
    flakyAgy,
    `#!/bin/sh
shift 2
if [ "$1" = --app-data-dir ]; then shift 2; fi
n=$(($(cat ${JSON.stringify(countFile)} 2>/dev/null || echo 0) + 1))
printf '%s' "$n" > ${JSON.stringify(countFile)}
if [ "$n" -eq 2 ]; then exit 42; fi
exec ${process.execPath} ${REPLAY} "$@"
`,
  );
  await chmod(flakyAgy, 0o755);

  const agy = await start(fixture("resume"), {
    command: flakyAgy,
    args: [fixture("resume"), "--gemini-dir", gemini],
    from: { conversation: conversation(SECOND, dataDir), fork: false },
  });
  await agy.next("activity");

  await agy.adapter.rewind("2", false);
  // SQLite was cut and the record received conversation.rewind on recovery.
  expect(agy.events.filter((e) => e.type === "conversation").at(-1)).toEqual({
    type: "conversation",
    conversation: {
      ...conversation(SECOND, dataDir),
      rewind: { prompt: "2", bytes: tBytes },
    },
  });
  // Recovery process is alive (no exit emitted) and logged the first failure.
  expect(agy.events.filter((e) => e.type === "exit")).toHaveLength(0);
  expect(agy.logs.some((l) => l.includes("recovered cleanly"))).toBe(true);
  expect(await readFile(countFile, "utf8")).toBe("3");
  await agy.adapter.stop();
});

test("rewind times out cleanly when the replacement agy hangs instead of blocking forever", async () => {
  const gemini = join(root, "gemini-hang");
  const dataDir = join(gemini, "ama", basename(root));
  await mkdir(join(dataDir, "conversations"), { recursive: true });
  makeAgyDb(antigravityDbPath(dataDir, SECOND), SECOND);

  // Spawn 1 replays normally; spawns 2 and 3 hang without answering initialize.
  const countFile = join(root, "hang-count");
  const hangAgy = join(root, "hang-agy");
  await writeFile(
    hangAgy,
    `#!/bin/sh
shift 2
if [ "$1" = --app-data-dir ]; then shift 2; fi
n=$(($(cat ${JSON.stringify(countFile)} 2>/dev/null || echo 0) + 1))
printf '%s' "$n" > ${JSON.stringify(countFile)}
if [ "$n" -ge 2 ]; then exec sleep 30; fi
exec ${process.execPath} ${REPLAY} "$@"
`,
  );
  await chmod(hangAgy, 0o755);

  const agy = await start(fixture("resume"), {
    command: hangAgy,
    args: [fixture("resume"), "--gemini-dir", gemini],
    env: {
      PATH: process.env.PATH ?? "",
      AMA_AGY_REWIND_TIMEOUT_MS: "150",
    },
    from: { conversation: conversation(SECOND, dataDir), fork: false },
  });
  await agy.next("activity");

  await expect(agy.adapter.rewind("2", false)).rejects.toThrow(
    "agy did not answer in time",
  );
  // Both replacement and recovery timed out, so exit was emitted cleanly.
  expect(agy.events.filter((e) => e.type === "exit")).toHaveLength(1);
});

test("sessions calls ACP session/list and parses its sessions, including pagination", async () => {
  const agy = await start(fixture("list-sessions"), {
    model: "gemini-3.8-flash",
    effort: "high",
  });
  await agy.next("activity");
  expect(await agy.adapter.sessions?.()).toEqual([
    {
      id: "ba3ccda2-87a8-4519-b1a1-0ee9dfd1b5b4",
      cwd: "/tmp/ama-agy-e11/projA",
      title: "Remembering the Word Cedar",
      updatedAt: Date.parse("2026-11-26T18:49:29Z"),
    },
    {
      id: "6555fe0e-6cfb-471b-80c9-fbf8e8c05b29",
      cwd: "/tmp/ama-agy-e11/projA",
      title: "Remember the word CEDAR. Reply with OK only.",
      updatedAt: Date.parse("2026-11-26T18:49:28Z"),
    },
    {
      id: "888afd90-5dc8-43d7-bf37-d2549ef4802d",
      cwd: "/tmp/ama-agy-e11/projB",
      title: "Remembering The Word Maple",
      updatedAt: Date.parse("2026-11-26T18:49:21Z"),
    },
  ]);
  await agy.adapter.stop();

  // Follows nextCursor when a server paginates session/list, and drops malformed entries.
  const baseLines = (await readFile(fixture("list-sessions"), "utf8"))
    .trim()
    .split("\n");
  const paged = join(root, "paged-sessions.jsonl");
  await writeFile(
    paged,
    [
      ...baseLines.slice(0, 6),
      JSON.stringify({
        dir: "in",
        msg: { jsonrpc: "2.0", id: "p-1", method: "session/list", params: {} },
      }),
      JSON.stringify({
        dir: "out",
        msg: {
          jsonrpc: "2.0",
          id: "p-1",
          result: {
            sessions: [
              {
                sessionId: "s-1",
                cwd: "/proj",
                title: "First",
                updatedAt: "2026-11-26T18:00:00Z",
              },
              { sessionId: "" },
            ],
            nextCursor: "c2",
          },
        },
      }),
      JSON.stringify({
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: "p-2",
          method: "session/list",
          params: { cursor: "c2" },
        },
      }),
      JSON.stringify({
        dir: "out",
        msg: {
          jsonrpc: "2.0",
          id: "p-2",
          result: {
            sessions: [{ sessionId: "s-2", title: "", updatedAt: "bad" }],
          },
        },
      }),
      ...baseLines.slice(8),
    ].join("\n"),
  );
  const agy2 = await start(paged, {
    model: "gemini-3.8-flash",
    effort: "high",
  });
  await agy2.next("activity");
  expect(await agy2.adapter.sessions?.()).toEqual([
    {
      id: "s-1",
      cwd: "/proj",
      title: "First",
      updatedAt: Date.parse("2026-11-26T18:00:00Z"),
    },
    { id: "s-2", cwd: null, title: null, updatedAt: 0 },
  ]);
  await agy2.adapter.stop();
});
