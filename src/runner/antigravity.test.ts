// The Antigravity adapter against protocol lines that a live run recorded
// (fixtures/antigravity/), which replay-harness.ts
// plays back, so no test starts agy.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { newestPage } from "../conversation/read.ts";
import { nextReply, type Streamed, shownReply } from "../page/streamed.ts";
import type { AdapterEvent, AdapterOptions } from "./adapter.ts";
import {
  antigravityOwnDataDirs,
  pickModel,
  startAntigravity,
} from "./antigravity.ts";
import { type HarnessProcess, holderHere } from "./held.ts";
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

test("a history from an unsupported harness is refused", async () => {
  await expect(
    start(fixture("new-session"), {
      from: {
        history: {
          items: [],
          marker: { id: "m", text: "marker" },
          source: { harness: "pi", id: "pi-1" },
        },
      },
    }),
  ).rejects.toThrow("takes history only from Claude Code and Codex");
});

test("a history from Claude Code materializes via OmniSession, writes the switch marker, and resumes with appended instructions", async () => {
  const gemini = join(root, "gemini-switch");
  const agentDir = join(root, "switch-agent");
  await mkdir(agentDir, { recursive: true });
  const fakeOmni = join(root, "fake-omni-agy");
  const markerId = "hs-22222222-2222-4222-8222-222222222222";
  const markerText = `<harness-switch id="${markerId}" from="claude haiku" to="antigravity gemini-3.8-flash">\nSwitched.\n</harness-switch>`;

  await writeFile(
    fakeOmni,
    `#!${process.execPath}
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args[0] === "import") {
  const bundle = JSON.parse(readFileSync(args[1], "utf8"));
  console.log(JSON.stringify({ bundle_id: bundle.manifest.bundle_id }));
} else if (args[0] === "resume") {
  const home = process.env.ANTIGRAVITY_CLI_HOME;
  mkdirSync(join(home, "conversations"), { recursive: true });
  const db = new Database(join(home, "conversations", "${SECOND}.db"));
  db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER)");
  db.run("INSERT INTO steps VALUES (0, 14), (1, 15), (2, 14)");
  db.close();
  console.log("Created and verified antigravity:${SECOND}.");
}
`,
  );
  await chmod(fakeOmni, 0o755);

  const agy = await start(fixture("resume"), {
    dir: agentDir,
    args: [fixture("resume"), "--gemini-dir", gemini],
    env: { ...process.env, AMA_OMNI: fakeOmni } as Record<string, string>,
    from: {
      history: {
        items: [
          {
            harness: "claude",
            model: "haiku",
            time: null,
            kind: "prompt",
            text: "hi",
            images: [],
          },
        ],
        marker: { id: markerId, text: markerText },
        source: { harness: "claude", id: "claude-1" },
      },
    },
  });

  const conv = await agy.next("conversation");
  expect(conv.conversation.value).toBe(SECOND);
  const dstData = join(gemini, "ama", "switch-agent");
  expect(conv.conversation.configDir).toBe(dstData);

  // Switch marker was written into transcript_full.jsonl at step_index 2.
  const line = JSON.parse(
    (await readFile(agyTranscript(dstData, SECOND), "utf8")).trim(),
  );
  expect(line.step_index).toBe(2);
  expect(line.source).toBe("SYSTEM");
  expect(line.content).toBe(markerText);

  // session/resume carried ama's appended instructions (cut at 500 chars in replay logs).
  const resumeCall = await agy.sentLine((m) => m.method === "session/resume");
  expect(
    typeof resumeCall.text === "string"
      ? resumeCall.text
      : JSON.stringify(resumeCall.params),
  ).toContain("all-my-agents");

  await agy.adapter.stop();
});

test("fork copies the source DB and transcript into the new agent's own data folder and resumes under a new ID", async () => {
  const gemini = join(root, "gemini-fork");
  const srcData = join(gemini, "ama", "src-agent");
  await mkdir(join(srcData, "conversations"), { recursive: true });
  makeAgyDb(agyDb(srcData, FIRST), FIRST);
  await mkdir(join(srcData, "brain", FIRST, ".system_generated", "logs"), {
    recursive: true,
  });
  await writeFile(
    agyTranscript(srcData, FIRST),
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
  expect(await readFile(agyTranscript(dstData, dstId), "utf8")).toBe(
    '{"step_index":0}\n{"step_index":1}\n',
  );
  const db = new Database(agyDb(dstData, dstId), { readonly: true });
  const meta = db.query("SELECT cascade_id FROM trajectory_meta").get() as {
    cascade_id: string;
  };
  expect(meta.cascade_id).toBe(dstId);
  db.close();
  await agy.adapter.stop();
});

test("a side question asks an agy of its own on a copy, denies what it asks, and removes the copy", async () => {
  const gemini = join(root, "gemini-side");
  const data = join(gemini, "ama", "side-agent");
  // The session of the gateway recording, which side.jsonl resumes too.
  const id = "251d48de-9a55-4ef3-b0ed-f73d8ab69066";
  await mkdir(join(data, "conversations"), { recursive: true });
  makeAgyDb(agyDb(data, id), id);
  await mkdir(join(data, "brain", id, ".system_generated", "logs"), {
    recursive: true,
  });
  await writeFile(agyTranscript(data, id), '{"step_index":0}\n');
  // The agent's agy replays the gateway recording. The side's, without the
  // flag, notes its data folder and what lies at the agent's own one,
  // marks that folder on Linux, and replays side.jsonl.
  await writeFile(
    agy,
    `#!/bin/sh
here=\${0%/*}
[ "$1" = acp ] || exit 9
shift
if [ "$1" = --dangerously-skip-permissions ]; then
  [ "$2" = --app-data-dir ] && shift 2
  shift
  exec ${process.execPath} ${REPLAY} "$@"
fi
[ "$1" = --app-data-dir ] && printf %s "$2" > "$here/side-data-dir" && shift 2
ls "$SIDE_DATA/conversations" > "$here/side-saw"
[ "$(uname)" = Linux ] && touch "$SIDE_DATA/side-was-here"
shift
exec ${process.execPath} ${REPLAY} ${fixture("side")} "$@"
`,
  );
  const agent = await start(fixture("gateway"), {
    dir: join(root, "side-agent"),
    args: [fixture("gateway"), "--gemini-dir", gemini],
    env: { PATH: process.env.PATH ?? "", SIDE_DATA: data },
    model: "gemini-3.8-flash",
    effort: "high",
  });
  await agent.adapter.prompt({ text: "Reply with pong.", images: [] });
  await agent.next("turn-end");
  const before = agent.events.length;

  const answer = await agent.adapter.side("Which words?", [
    { question: "A first question?", response: "A first answer." },
  ]);
  expect(answer).toBe(
    "The word in secret.txt was TAMARIND, and the made-up word was ORCHID-17.",
  );
  // The side's lines reach no agent event, and its permission got a deny.
  expect(agent.events.length).toBe(before);
  const denied = await agent.sentLine((l) => l.result?.outcome !== undefined);
  expect(denied.result.outcome).toEqual({
    outcome: "selected",
    optionId: "deny",
  });
  // The replay cuts the side's long prompt, so only its start shows.
  await agent.sentLine(
    (l) =>
      l.method === "session/prompt" &&
      String(l.text).includes("<system-reminder>Side conversation boundary."),
  );
  // The copy went away, and the agent's folder holds no trace of the side.
  expect((await readdir(data)).sort()).toEqual(["brain", "conversations"]);
  expect(await readFile(join(root, "side-saw"), "utf8")).toContain(`${id}.db`);
  if (process.platform === "linux") {
    // In its mount namespace, the copy lay at the agent's own folder.
    expect(await readFile(join(root, "side-data-dir"), "utf8")).toBe(
      "ama/side-agent",
    );
    expect(existsSync(join(data, "side-was-here"))).toBe(false);
  } else {
    expect(await readFile(join(root, "side-data-dir"), "utf8")).toMatch(
      /^ama\/side-agent\/side-[0-9a-f]{8}$/,
    );
  }
  await agent.adapter.stop();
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

const agyDb = (dataDir: string, id: string) =>
  join(dataDir, "conversations", `${id}.db`);
const agyTranscript = (dataDir: string, id: string) =>
  join(
    dataDir,
    "brain",
    id,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );

/** Writes a minimal Antigravity SQLite conversation DB for rewind/fork tests. */
function makeAgyDb(dbPath: string, sessionId: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id));
    CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx));
    CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx));
    CREATE TABLE executor_metadata (idx integer, data blob, PRIMARY KEY (idx));
    CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id));
  `);
  db.run("INSERT INTO trajectory_meta VALUES ('traj-old', ?, 4, 17)", [
    sessionId,
  ]);
  for (const [idx, type] of [
    [0, 14],
    [1, 15],
    [2, 14],
    [3, 15],
  ] as const) {
    db.run("INSERT INTO steps VALUES (?, ?, 3, ?)", [
      idx,
      type,
      new Uint8Array(),
    ]);
  }
  db.run("INSERT INTO gen_metadata VALUES (0, ?, 3)", [
    new Uint8Array([0x12, 0x01, 0x01]),
  ]);
  db.run("INSERT INTO gen_metadata VALUES (1, ?, 3)", [
    new Uint8Array([0x12, 0x01, 0x03]),
  ]);
  db.run("INSERT INTO executor_metadata VALUES (0, ?)", [
    new Uint8Array([0x10, 0x01, 0x18, 0x01]),
  ]);
  db.run("INSERT INTO executor_metadata VALUES (1, ?)", [
    new Uint8Array([0x10, 0x02, 0x18, 0x03]),
  ]);
  const idBytes = Buffer.from(sessionId, "utf8");
  db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
    Buffer.from([0x32, idBytes.length, ...idBytes]),
  ]);
  db.close();
}

/** Writes an executable wrapper around REPLAY that runs `body` (with `$n` = spawn count) before exec. */
async function makeReplayWrapper(
  name: string,
  body: string,
): Promise<{
  script: string;
  countFile: string;
}> {
  const countFile = join(root, `${name}-count`);
  const script = join(root, name);
  await writeFile(
    script,
    `#!/bin/sh
shift 2
if [ "$1" = --app-data-dir ]; then shift 2; fi
n=$(($(cat ${JSON.stringify(countFile)} 2>/dev/null || echo 0) + 1))
printf '%s' "$n" > ${JSON.stringify(countFile)}
${body}
exec ${process.execPath} ${REPLAY} "$@"
`,
  );
  await chmod(script, 0o755);
  return { script, countFile };
}

test("rewind cuts SQLite, restarts agy with session/resume, reports rewind until next prompt, and refuses files or bad step", async () => {
  const gemini = join(root, "gemini");
  const dataDir = join(gemini, "ama", basename(root));
  await mkdir(join(dataDir, "conversations"), { recursive: true });
  const tPath = agyTranscript(dataDir, SECOND);
  await mkdir(join(dataDir, "brain", SECOND, ".system_generated", "logs"), {
    recursive: true,
  });
  await writeFile(tPath, '{"step_index":0}\n{"step_index":2}\n');
  const dbPath = agyDb(dataDir, SECOND);
  makeAgyDb(dbPath, SECOND);

  const { script, countFile } = await makeReplayWrapper("multi-agy", "");
  const agy = await start(fixture("resume"), {
    command: script,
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
  expect(await readFile(countFile, "utf8")).toBe("1");
  expect(agy.events.filter((e) => e.type === "exit")).toHaveLength(0);

  // Valid rewind stops old agy, cuts SQLite at step 2, spawns a new agy,
  // resumes the same session, and emits conversation.rewind without exiting.
  await agy.adapter.rewind("2", false);
  expect(await readFile(countFile, "utf8")).toBe("2");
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
  expect(agy.events.filter((e) => e.type === "conversation").at(-1)).toEqual({
    type: "conversation",
    conversation: conversation(SECOND, dataDir),
  });
  await agy.next("turn-end");

  await agy.adapter.stop();
  await agy.next("exit");
  expect(agy.events.filter((e) => e.type === "exit")).toHaveLength(1);
});

test("resume keeps conversation.rewind while the transcript has not grown, and drops it once grown", async () => {
  const gemini = join(root, "gemini-keep");
  const dataDir = join(gemini, "ama", "keep");
  const tPath = agyTranscript(dataDir, SECOND);
  await mkdir(join(dataDir, "brain", SECOND, ".system_generated", "logs"), {
    recursive: true,
  });
  await writeFile(tPath, '{"step_index":0}\n');
  const bytes = Buffer.byteLength('{"step_index":0}\n');
  const resumeOpts = () => ({
    args: [fixture("resume"), "--gemini-dir", gemini],
    from: {
      conversation: {
        ...conversation(SECOND, dataDir),
        rewind: { prompt: "0", bytes },
      },
      fork: false,
    },
  });

  const kept = await start(fixture("resume"), resumeOpts());
  expect((await kept.next("conversation")).conversation.rewind).toEqual({
    prompt: "0",
    bytes,
  });
  await kept.adapter.stop();

  await writeFile(tPath, '{"step_index":0}\n{"step_index":0}\n');
  const cleared = await start(fixture("resume"), resumeOpts());
  expect(
    (await cleared.next("conversation")).conversation.rewind,
  ).toBeUndefined();
  await cleared.adapter.stop();
});

test("rewind recovers cleanly when the first restart fails, and times out when replacement hangs", async () => {
  // 1. Spawn 2 exits with error, spawn 3 recovers.
  const gemini = join(root, "gemini-fail-once");
  const dataDir = join(gemini, "ama", basename(root));
  await mkdir(join(dataDir, "conversations"), { recursive: true });
  await mkdir(join(dataDir, "brain", SECOND, ".system_generated", "logs"), {
    recursive: true,
  });
  const tText = '{"step_index":0}\n{"step_index":2}\n';
  await writeFile(agyTranscript(dataDir, SECOND), tText);
  makeAgyDb(agyDb(dataDir, SECOND), SECOND);

  const flaky = await makeReplayWrapper(
    "flaky-agy",
    'if [ "$n" -eq 2 ]; then exit 42; fi',
  );
  const agy = await start(fixture("resume"), {
    command: flaky.script,
    args: [fixture("resume"), "--gemini-dir", gemini],
    from: { conversation: conversation(SECOND, dataDir), fork: false },
  });
  await agy.next("activity");
  await agy.adapter.rewind("2", false);
  expect(agy.events.filter((e) => e.type === "conversation").at(-1)).toEqual({
    type: "conversation",
    conversation: {
      ...conversation(SECOND, dataDir),
      rewind: { prompt: "2", bytes: Buffer.byteLength(tText) },
    },
  });
  expect(agy.events.filter((e) => e.type === "exit")).toHaveLength(0);
  expect(agy.logs.some((l) => l.includes("recovered cleanly"))).toBe(true);
  expect(await readFile(flaky.countFile, "utf8")).toBe("3");
  await agy.adapter.stop();

  // 2. Spawns 2 and 3 hang -> times out cleanly and emits exit.
  const hangGemini = join(root, "gemini-hang");
  const hangData = join(hangGemini, "ama", basename(root));
  await mkdir(join(hangData, "conversations"), { recursive: true });
  makeAgyDb(agyDb(hangData, SECOND), SECOND);
  const hang = await makeReplayWrapper(
    "hang-agy",
    'if [ "$n" -ge 2 ]; then exec sleep 30; fi',
  );
  const hung = await start(fixture("resume"), {
    command: hang.script,
    args: [fixture("resume"), "--gemini-dir", hangGemini],
    env: {
      PATH: process.env.PATH ?? "",
      AMA_AGY_REWIND_TIMEOUT_MS: "150",
    },
    from: { conversation: conversation(SECOND, hangData), fork: false },
  });
  await hung.next("activity");
  await expect(hung.adapter.rewind("2", false)).rejects.toThrow(
    "agy did not answer in time",
  );
  expect(hung.events.filter((e) => e.type === "exit")).toHaveLength(1);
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

const E12_SESSION = "ad9e6dff-4838-4fb8-b8a4-00854bd33335";

/** In-memory HarnessProcess for stepping ACP updates alongside transcript writes. */
function makeMockAgy() {
  const queue: { text: string; at: number }[] = [];
  let pull: ((item: { text: string; at: number } | null) => void) | null = null;
  let closed = false;
  let finishExit: (exit: {
    code: number | null;
    signal: string | null;
  }) => void = () => {};
  const exited = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) => {
      finishExit = resolve;
    },
  );
  const written: Record<string, unknown>[] = [];
  let onWrite: ((msg: Record<string, unknown>) => void) | null = null;

  const emit = (msg: Record<string, unknown>) => {
    const item = {
      text: JSON.stringify({ jsonrpc: "2.0", ...msg }),
      at: Date.now(),
    };
    if (pull) {
      const fn = pull;
      pull = null;
      fn(item);
    } else {
      queue.push(item);
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    if (pull) {
      const fn = pull;
      pull = null;
      fn(null);
    }
    finishExit({ code: 0, signal: null });
  };
  const proc: HarnessProcess = {
    pid: 12345,
    lines: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          if (queue.length > 0) {
            yield queue.shift() as { text: string; at: number };
            continue;
          }
          if (closed) return;
          const next = await new Promise<{ text: string; at: number } | null>(
            (resolve) => {
              pull = resolve;
            },
          );
          if (next === null) return;
          yield next;
        }
      },
    },
    stderr: {
      async *[Symbol.asyncIterator]() {},
    },
    write(line: string) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      written.push(parsed);
      onWrite?.(parsed);
    },
    end: close,
    kill: close,
    exited,
  };
  return {
    proc,
    emit,
    close,
    written,
    setOnWrite(fn: (msg: Record<string, unknown>) => void) {
      onWrite = fn;
    },
  };
}

test("recorded E12 stream fixture: tools between replies, mid-reply steer, and mid-reply cancel", async () => {
  const gemini = join(root, "gemini-e12");
  const dataDir = join(gemini, "ama", basename(root));
  const logsDir = join(
    dataDir,
    "brain",
    E12_SESSION,
    ".system_generated",
    "logs",
  );
  const tPath = join(logsDir, "transcript_full.jsonl");
  await mkdir(logsDir, { recursive: true });
  const seed = `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nstart\n</USER_REQUEST>" })}\n`;
  await writeFile(tPath, seed);
  const seedBytes = String(Buffer.byteLength(seed));

  const agy = await start(fixture("stream"), {
    args: [fixture("stream"), "--gemini-dir", gemini],
    model: "gemini-3.8-flash-high",
    effort: null,
  });

  // Turn 1: progress reply -> write_file -> "\n\nStep two..." -> read_file -> "\n\nThe contents..."
  let mark = agy.events.length;
  await agy.adapter.prompt({ text: "Do the three steps.", images: [] });
  await agy.next("turn-end");
  const turn1Text = agy.events
    .slice(mark)
    .filter(
      (e): e is Extract<AdapterEvent, { type: "text" }> => e.type === "text",
    );
  expect(turn1Text.map((e) => e.text)).toEqual([
    "Step one: creating alpha.txt.",
    "Step two: reading alpha.",
    "txt.",
    "The contents of [alpha.txt](file:///tmp/ama-agy-e12/",
    "project/alpha.txt) are `hello alpha`.",
  ]);
  expect(turn1Text.every((e) => e.id === seedBytes)).toBe(true);

  // Turn 2: steer mid-reply keeps the essay streaming (including mid-reply "\n\n"
  // paragraph breaks) until usage_update, then starts PINEAPPLE with "\n\n" stripped.
  const turn2Seed = `${JSON.stringify({ step_index: 14, type: "USER_INPUT", content: "<USER_REQUEST>\nessay\n</USER_REQUEST>" })}\n`;
  await appendFile(tPath, turn2Seed);
  const essayOffset = String(Buffer.byteLength(seed + turn2Seed));
  mark = agy.events.length;
  await agy.adapter.prompt({ text: "Write an essay.", images: [] });
  await agy.until(() =>
    agy.events
      .slice(mark)
      .some((e) => e.type === "text" && e.text.includes("global scale")),
  );
  await agy.adapter.steer({ text: "Stop and say PINEAPPLE.", images: [] });
  await agy.next("turn-end");
  const turn2Text = agy.events
    .slice(mark)
    .filter(
      (e): e is Extract<AdapterEvent, { type: "text" }> => e.type === "text",
    );
  const essay = turn2Text
    .slice(0, -1)
    .map((e) => e.text)
    .join("");
  expect(essay).toStartWith("Deep ocean currents,");
  expect(essay).toContain("\n\nThe primary engine");
  expect(turn2Text.slice(0, -1).every((e) => e.id === essayOffset)).toBe(true);
  expect(turn2Text.at(-1)?.text).toBe("PINEAPPLE");

  // Turn 3: mid-reply cancel streams chunks before cancel, then ends the turn.
  mark = agy.events.length;
  await agy.adapter.prompt({ text: "Write another essay.", images: [] });
  await agy.until(() =>
    agy.events
      .slice(mark)
      .some((e) => e.type === "text" && e.text.includes("temperature")),
  );
  await agy.adapter.interrupt();
  await agy.next("turn-end");
  const turn3Text = agy.events
    .slice(mark)
    .filter(
      (e): e is Extract<AdapterEvent, { type: "text" }> => e.type === "text",
    );
  expect(turn3Text.map((e) => e.text).join("")).toStartWith(
    "Alpine mountain weather",
  );

  await agy.adapter.stop();
  await agy.next("exit");
});

test("streamed replies match transcript byte offsets end-to-end across tools, background updates, steers, attach, errors, and legacy folders", async () => {
  const gemini = join(root, "gemini-live");
  const dataDir = join(gemini, "ama", basename(root));
  const session = E12_SESSION;
  const logsDir = join(dataDir, "brain", session, ".system_generated", "logs");
  const tPath = join(logsDir, "transcript_full.jsonl");
  await mkdir(logsDir, { recursive: true });

  const mock = makeMockAgy();
  mock.setOnWrite((msg) => {
    if (msg.method === "initialize") {
      mock.emit({ id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/new") {
      mock.emit({
        id: msg.id,
        result: { sessionId: session, configOptions: [] },
      });
    } else if (msg.method === "session/close") {
      mock.emit({ id: msg.id, result: {} });
    }
  });

  const events: AdapterEvent[] = [];
  const adapter = await startAntigravity({
    command: "agy",
    args: ["--gemini-dir", gemini],
    cwd: root,
    dir: root,
    env: {},
    from: null,
    model: null,
    effort: null,
    permissionMode: null,
    onEvent: (e) => events.push(e),
    log: () => {},
    spawn: () => mock.proc,
    attach: null,
  });

  const tick = () => new Promise((r) => setTimeout(r, 10));
  const update = (u: Record<string, unknown>) =>
    mock.emit({
      method: "session/update",
      params: { sessionId: session, update: u },
    });
  const agentRef = {
    conversation: {
      agent: "antigravity",
      kind: "id",
      value: session,
      configDir: dataDir,
    },
  };

  // Before transcript exists: chunks emit nothing, even if the file appears mid-reply.
  await adapter.prompt({ text: "First", images: [] });
  const firstPromptId = mock.written.at(-1)?.id;
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Too early " },
  });
  await tick();
  const step0 = `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nFirst\n</USER_REQUEST>" })}\n`;
  await writeFile(tPath, step0);
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "still mid-message" },
  });
  await tick();
  expect(events.filter((e) => e.type === "text")).toEqual([]);

  // usage_update resets the boundary so the next reply streams under the exact byte offset.
  update({ sessionUpdate: "usage_update", used: 100, size: 1048576 });
  await tick();
  const off1 = Buffer.byteLength(step0);
  update({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "thinking..." },
  });
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Hello " },
  });
  // A background task's tool_call_update mid-reply must NOT split the reply.
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: "bg-1",
    name: "run_command",
    status: "completed",
  });
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "world." },
  });
  await tick();

  const text1 = events.filter(
    (e): e is Extract<AdapterEvent, { type: "text" }> => e.type === "text",
  );
  expect(text1).toEqual([
    { type: "text", id: String(off1), text: "Hello " },
    { type: "text", id: String(off1), text: "world." },
  ]);
  let streamed: Streamed | null = null;
  for (const e of text1) {
    streamed = nextReply(streamed, {
      id: e.id,
      at: streamed?.id === e.id ? streamed.text.length : 0,
      text: e.text,
    });
  }
  const pageBefore1 = await newestPage(agentRef, null);
  expect(shownReply(streamed, true, pageBefore1?.entries ?? [])).toEqual({
    id: String(off1),
    text: "Hello world.",
  });

  // agy finishes step 1, writes PLANNER_RESPONSE at off1, plus a tool result and
  // an invisible SYSTEM_MESSAGE before step 4 streams.
  update({ sessionUpdate: "usage_update", used: 200, size: 1048576 });
  const step1 = `${JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Hello world." })}\n`;
  await appendFile(tPath, step1);
  const pageAfter1 = await newestPage(agentRef, null);
  expect(shownReply(streamed, true, pageAfter1?.entries ?? [])).toBeNull();

  const step2 = `${JSON.stringify({ step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "OK" })}\n`;
  const step3 = `${JSON.stringify({ step_index: 3, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "Task finished." })}\n`;
  await appendFile(tPath, step2 + step3);
  const off4 = Buffer.byteLength(step0 + step1 + step2 + step3);

  // Subsequent reply starts with "\n\n" on the wire; adapter strips it and uses off4.
  const mark2 = events.length;
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "\n\nAfter " },
  });
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "notice." },
  });
  // Gateway error chunk emits only a note, never text.
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "\n⚠ request failed (code 500): boom" },
  });
  mock.emit({ id: firstPromptId, result: { stopReason: "end_turn" } });
  await tick();

  const text2 = events
    .slice(mark2)
    .filter(
      (e): e is Extract<AdapterEvent, { type: "text" }> => e.type === "text",
    );
  expect(text2).toEqual([
    { type: "text", id: String(off4), text: "After " },
    { type: "text", id: String(off4), text: "notice." },
  ]);
  expect(events.slice(mark2)).toContainEqual({
    type: "note",
    text: "agy: ⚠ request failed (code 500): boom",
  });
  await adapter.stop();

  // Attach while working: skips mid-reply chunks until usage_update, then streams
  // the next reply from its start, also for a legacy configDir (antigravity-cli/).
  const legacyGemini = join(root, "legacy-gemini");
  const legacyLogs = join(
    legacyGemini,
    "antigravity-cli",
    "brain",
    session,
    ".system_generated",
    "logs",
  );
  await mkdir(legacyLogs, { recursive: true });
  const legacyTranscript = join(legacyLogs, "transcript_full.jsonl");
  await writeFile(legacyTranscript, step0);
  // The store finds a legacy folder by its conversation's database.
  const legacyDbs = join(legacyGemini, "antigravity-cli", "conversations");
  await mkdir(legacyDbs, { recursive: true });
  await writeFile(join(legacyDbs, `${session}.db`), "");

  const mockAttach = makeMockAgy();
  mockAttach.setOnWrite((msg) => {
    if (msg.method === "session/close")
      mockAttach.emit({ id: msg.id, result: {} });
  });
  const attachEvents: AdapterEvent[] = [];
  const attached = await startAntigravity({
    command: "agy",
    args: ["--gemini-dir", legacyGemini],
    cwd: root,
    dir: root,
    env: {},
    from: {
      conversation: conversation(session, legacyGemini),
      fork: false,
    },
    model: null,
    effort: null,
    permissionMode: null,
    onEvent: (e) => attachEvents.push(e),
    log: () => {},
    spawn: () => mockAttach.proc,
    attach: { requests: [], working: true },
  });
  const emitAttach = (u: Record<string, unknown>) =>
    mockAttach.emit({
      method: "session/update",
      params: { sessionId: session, update: u },
    });
  emitAttach({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "middle of old reply" },
  });
  emitAttach({ sessionUpdate: "usage_update", used: 300, size: 1048576 });
  emitAttach({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "\n\nFresh reply" },
  });
  await tick();
  expect(
    attachEvents.filter(
      (e): e is Extract<AdapterEvent, { type: "text" }> => e.type === "text",
    ),
  ).toEqual([
    { type: "text", id: String(Buffer.byteLength(step0)), text: "Fresh reply" },
  ]);
  await attached.stop();
});

test("antigravityOwnDataDirs matches only the agent's own <gemini>/ama/<id> folder", () => {
  const env = { HOME: "/home/u" };
  const baseProfile = { name: "agy", command: "agy", args: [], env: {} };
  const make = (
    overrides: Partial<Parameters<typeof antigravityOwnDataDirs>[0]>,
  ) =>
    antigravityOwnDataDirs(
      {
        id: "agy-1",
        harness: "antigravity",
        profile: baseProfile,
        conversation: conversation(FIRST, "/home/u/.gemini/ama/agy-1"),
        ...overrides,
      },
      env,
    );

  // Own folder under default ~/.gemini and under --gemini-dir.
  expect(make({})).toEqual(["/home/u/.gemini/ama/agy-1"]);
  expect(
    make({
      profile: { ...baseProfile, args: ["--gemini-dir", "/alt/gem"] },
      conversation: conversation(FIRST, "/alt/gem/ama/agy-1"),
    }),
  ).toEqual(["/alt/gem/ama/agy-1"]);

  // Legacy records naming ~/.gemini or antigravity-cli: never removed.
  expect(
    make({ conversation: conversation(FIRST, "/home/u/.gemini") }),
  ).toEqual([]);
  expect(
    make({
      id: "antigravity-cli",
      conversation: conversation(FIRST, "/home/u/.gemini/antigravity-cli"),
    }),
  ).toEqual([]);
  expect(make({ conversation: conversation(FIRST, "") })).toEqual([]);

  // Other agent's folder, ama itself, root /ama/<id>, or wrong Gemini folder.
  expect(
    make({ conversation: conversation(FIRST, "/home/u/.gemini/ama/other") }),
  ).toEqual([]);
  expect(
    make({
      id: "ama",
      conversation: conversation(FIRST, "/home/u/.gemini/ama"),
    }),
  ).toEqual([]);
  expect(make({ conversation: conversation(FIRST, "/ama/agy-1") })).toEqual([]);
  expect(
    make({ conversation: conversation(FIRST, "/other/gem/ama/agy-1") }),
  ).toEqual([]);

  // Agent switched away from Antigravity to Claude: still cleans up its earlier stint's folder,
  // but never a legacy ~/.gemini stint.
  expect(
    make({
      harness: "claude",
      profile: { name: "claude", command: "claude", args: [], env: {} },
      conversation: {
        source: "ama:claude",
        agent: "claude",
        kind: "id",
        value: "c1",
        configDir: "/home/u/.claude",
        earlier: [
          {
            conversation: conversation(FIRST, "/home/u/.gemini/ama/agy-1"),
            marker: null,
            start: 0,
            end: 10,
            profile: "agy",
            model: "gemini-3.8-flash",
            switchedAt: 1,
          },
          {
            conversation: conversation(SECOND, "/home/u/.gemini"),
            marker: null,
            start: 0,
            end: 10,
            profile: "agy",
            model: "gemini-3.8-flash",
            switchedAt: 2,
          },
        ],
      },
    }),
  ).toEqual(["/home/u/.gemini/ama/agy-1"]);
});

test("prompt cache hit rate emits per model call from transcript_full.jsonl without breaking turns or re-emitting on resume/attach", async () => {
  const gemini = join(root, "gemini-cache");
  const dataDir = join(gemini, "ama", basename(root));
  const sessionA = "cache-session-a";
  const sessionB = "cache-session-b";
  const transcriptOf = (id: string) =>
    join(
      dataDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
  await mkdir(join(dataDir, "brain", sessionA, ".system_generated", "logs"), {
    recursive: true,
  });
  await mkdir(join(dataDir, "brain", sessionB, ".system_generated", "logs"), {
    recursive: true,
  });

  const tA = transcriptOf(sessionA);
  const tB = transcriptOf(sessionB);
  // Pre-existing history before resume: must NOT be emitted on resume.
  await writeFile(
    tA,
    `${JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 5000, cache_read_tokens: 0, output_tokens: 50 })}\n`,
  );

  let currentSession = sessionA;
  const mock = makeMockAgy();
  mock.setOnWrite((msg) => {
    if (msg.method === "initialize") {
      mock.emit({ id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/resume") {
      mock.emit({
        id: msg.id,
        result: { sessionId: sessionA, configOptions: [] },
      });
    } else if (msg.method === "session/new") {
      currentSession = sessionB;
      mock.emit({
        id: msg.id,
        result: { sessionId: sessionB, configOptions: [] },
      });
    } else if (msg.method === "session/close") {
      mock.emit({ id: msg.id, result: {} });
    }
  });

  const events: AdapterEvent[] = [];
  const logs: string[] = [];
  const adapter = await startAntigravity({
    command: "agy",
    args: ["--gemini-dir", gemini],
    cwd: root,
    dir: root,
    env: {},
    from: { conversation: conversation(sessionA, dataDir), fork: false },
    model: null,
    effort: null,
    permissionMode: null,
    onEvent: (e) => events.push(e),
    log: (l) => logs.push(l),
    spawn: () => mock.proc,
    attach: null,
  });

  const tick = () => new Promise((r) => setTimeout(r, 10));
  const update = (u: Record<string, unknown>) =>
    mock.emit({
      method: "session/update",
      params: { sessionId: currentSession, update: u },
    });
  const cacheEvents = () =>
    events.filter(
      (e): e is Extract<AdapterEvent, { type: "cache" }> => e.type === "cache",
    );

  // Idle usage_update on resume emits no cache event.
  update({ sessionUpdate: "usage_update", used: 5050, size: 1048576 });
  await tick();
  expect(cacheEvents()).toEqual([]);

  // Multi-call turn: agy emits usage_update before flushing PLANNER_RESPONSE,
  // then tool_call after flush; final PLANNER_RESPONSE lands before prompt answer.
  await adapter.prompt({ text: "Check file", images: [] });
  const p1 = mock.written.at(-1)?.id;
  update({ sessionUpdate: "usage_update", used: 6200, size: 1048576 });
  await tick();
  expect(cacheEvents()).toEqual([]);
  await appendFile(
    tA,
    `${JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 1100, cache_read_tokens: 5000, output_tokens: 100 })}\n`,
  );
  update({
    sessionUpdate: "tool_call",
    toolCallId: "tc-1",
    name: "read_file",
    status: "in_progress",
  });
  await tick();
  expect(cacheEvents()).toEqual([
    { type: "cache", call: { prompt: 6100, read: 5000, life: null } },
  ]);

  // Second call ends the turn: flushed after usage_update, picked up on prompt answer.
  // A model with an empirical cache ceiling sets life + estimated: true.
  update({ sessionUpdate: "usage_update", used: 7000, size: 1048576 });
  await tick();
  await appendFile(
    tA,
    `${JSON.stringify({ step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", input_tokens: 850, cache_read_tokens: 6100, output_tokens: 50 })}\n`,
  );
  mock.emit({ id: p1, result: { stopReason: "end_turn" } });
  await tick();
  expect(cacheEvents()).toEqual([
    { type: "cache", call: { prompt: 6100, read: 5000, life: null } },
    {
      type: "cache",
      call: { prompt: 6950, read: 6100, life: 3600, estimated: true },
    },
  ]);

  // Mid-reply cancel writes a CANCELED step without token fields: no cache event.
  await adapter.prompt({ text: "Long list", images: [] });
  const p2 = mock.written.at(-1)?.id;
  await appendFile(
    tA,
    `${JSON.stringify({ step_index: 7, source: "MODEL", type: "PLANNER_RESPONSE", status: "CANCELED" })}\n`,
  );
  mock.emit({ id: p2, result: { stopReason: "cancelled" } });
  await tick();
  expect(cacheEvents()).toHaveLength(2);

  // clear() opens a new session and resets the offset to 0.
  await adapter.clear();
  await adapter.prompt({ text: "Fresh", images: [] });
  const p3 = mock.written.at(-1)?.id;
  await appendFile(
    tB,
    `${JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 2000, cache_read_tokens: 0, output_tokens: 10 })}\n`,
  );
  // Also verifies one-time logs when usage_update or prompt result.usage carry
  // native cache token or TTL fields.
  update({
    sessionUpdate: "usage_update",
    used: 2010,
    size: 1048576,
    cachedReadTokens: 0,
  });
  update({
    sessionUpdate: "usage_update",
    used: 2010,
    size: 1048576,
    cachedReadTokens: 0,
  });
  mock.emit({
    id: p3,
    result: { stopReason: "end_turn", usage: { cacheTtlSeconds: 3600 } },
  });
  await tick();
  expect(cacheEvents()).toEqual([
    { type: "cache", call: { prompt: 6100, read: 5000, life: null } },
    {
      type: "cache",
      call: { prompt: 6950, read: 6100, life: 3600, estimated: true },
    },
    { type: "cache", call: { prompt: 2000, read: 0, life: null } },
  ]);
  expect(
    logs.filter((l) => l.includes("usage_update carries cache fields")),
  ).toHaveLength(1);
  expect(
    logs.filter((l) => l.includes("carries cache life fields")),
  ).toHaveLength(1);
  await adapter.stop();

  // Attach with an invalid session ID must log the read error and still end the turn.
  const mockBad = makeMockAgy();
  mockBad.setOnWrite((msg) => {
    if (msg.method === "session/close")
      mockBad.emit({ id: msg.id, result: {} });
  });
  const badEvents: AdapterEvent[] = [];
  const badLogs: string[] = [];
  const bad = await startAntigravity({
    command: "agy",
    args: ["--gemini-dir", gemini],
    cwd: root,
    dir: root,
    env: {},
    from: { conversation: conversation("../bad", dataDir), fork: false },
    model: null,
    effort: null,
    permissionMode: null,
    onEvent: (e) => badEvents.push(e),
    log: (l) => badLogs.push(l),
    spawn: () => mockBad.proc,
    attach: { requests: [], working: true },
  });
  mockBad.emit({ id: "prompt-prev-1", result: { stopReason: "end_turn" } });
  await tick();
  expect(badEvents.some((e) => e.type === "turn-end")).toBe(true);
  expect(badLogs.some((l) => l.includes("cannot read cache usage"))).toBe(true);
  await bad.stop();
});
