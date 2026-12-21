// The session search over a home folder of its own: transcripts of every
// harness, of agents that records name and of sessions that ama did not
// start. It never reads Robert's folders: each test passes its own home.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { blockPart } from "../view/agent-links.ts";
import {
  type SearchOptions,
  SearchQueryError,
  type SearchRecord,
  searchSessions,
} from "./search.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ama-search-"));
});
afterEach(() => rm(home, { recursive: true }));

const time = (minute: number) =>
  `2026-11-01T09:${String(minute).padStart(2, "0")}:00.000Z`;

/** Writes the lines as a transcript with the mtime `second` (s after a fixed time), and returns each line's offset and the size. */
async function write(
  path: string,
  lines: unknown[],
  second = 0,
): Promise<{ offsets: number[]; size: number }> {
  await mkdir(dirname(path), { recursive: true });
  const offsets: number[] = [];
  let size = 0;
  const text = lines
    .map((line) => {
      offsets.push(size);
      const row = `${typeof line === "string" ? line : JSON.stringify(line)}\n`;
      size += Buffer.byteLength(row);
      return row;
    })
    .join("");
  await writeFile(path, text);
  await touch(path, second);
  return { offsets, size };
}

const touch = (path: string, second: number) =>
  utimes(path, 1_800_000_000 + second, 1_800_000_000 + second);

const claude = {
  prompt: (text: string, minute = 0) => ({
    type: "user",
    message: { role: "user", content: text },
    uuid: `p${minute}`,
    parentUuid: null,
    timestamp: time(minute),
    cwd: "/work/claude",
  }),
  reply: (text: string, minute = 0) => ({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
    uuid: `r${minute}`,
    timestamp: time(minute),
  }),
  call: (command: string, minute = 0) => ({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "tool_use", id: "t1", name: "Bash", input: { command } },
      ],
    },
    uuid: `c${minute}`,
    timestamp: time(minute),
  }),
  reminder: (text: string) => ({
    type: "user",
    isMeta: true,
    message: {
      role: "user",
      content: `<system-reminder>${text}</system-reminder>`,
    },
    uuid: "m",
    timestamp: time(0),
  }),
};

const codex = {
  meta: (id: string, extra: Record<string, unknown> = {}) => ({
    timestamp: time(0),
    type: "session_meta",
    payload: { id, cwd: "/work/codex", ...extra },
  }),
  prompt: (message: string, minute = 0) => ({
    timestamp: time(minute),
    type: "event_msg",
    payload: { type: "user_message", message },
  }),
  reply: (message: string, minute = 0) => ({
    timestamp: time(minute),
    type: "event_msg",
    payload: { type: "agent_message", message, phase: "final_answer" },
  }),
  model: (model: string) => ({
    timestamp: time(0),
    type: "turn_context",
    payload: { model, effort: "low" },
  }),
};

const pi = {
  session: (cwd: string, extra: Record<string, unknown> = {}) => ({
    type: "session",
    version: 3,
    id: "s",
    timestamp: time(0),
    cwd,
    ...extra,
  }),
  prompt: (text: string, minute = 0) => ({
    type: "message",
    id: `p${minute}`,
    parentId: null,
    timestamp: time(minute),
    message: { role: "user", content: [{ type: "text", text }] },
  }),
};

const grokPrompt = (text: string) => ({
  timestamp: 1793350802,
  method: "session/update",
  params: {
    sessionId: "g",
    update: {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text },
    },
  },
});

const agy = {
  prompt: (step: number, text: string) => ({
    step_index: step,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    created_at: time(step),
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  }),
};

const CLAUDE_ID = "0a0a0a0a-1111-4222-8333-444444444444";
const CODEX_ID = "0aa00000-0000-7000-8000-00000000000a";

const claudeFile = (id: string, root = ".claude") =>
  join(home, root, "projects", "-work", `${id}.jsonl`);
const codexFile = (
  id: string,
  stamp = "2026-11-01T09-00-00",
  root = ".codex",
) => join(home, root, "sessions/2026/11/01", `rollout-${stamp}-${id}.jsonl`);
const agyFile = (data: string, id: string, name = "transcript_full.jsonl") =>
  join(home, ".gemini", data, "brain", id, ".system_generated/logs", name);

function record(
  id: string,
  conversation: Omit<NonNullable<SearchRecord["conversation"]>, "source">,
  extra: Partial<SearchRecord> = {},
): SearchRecord {
  return {
    id,
    name: `agent ${id}`,
    harness: conversation.agent as SearchRecord["harness"],
    cwd: `/work/${id}`,
    model: "model-1",
    parent: null,
    createdAt: 1,
    workspace: { id: "w1", name: "main", folder: "/work" },
    conversation: { source: "test", ...conversation },
    closed: null,
    ...extra,
  };
}

const closed = (at: number) => ({
  at,
  by: "request" as const,
  reason: "closed",
  turn: false,
  call: null,
});

function search(query: string, options: Partial<SearchOptions> = {}) {
  return searchSessions({
    query,
    regex: false,
    word: false,
    case: "ignore",
    state: "all",
    harness: "all",
    limit: 40,
    excludeAgent: null,
    timeoutMs: 20_000,
    folders: [],
    home,
    records: [],
    ...options,
  });
}

test("finds the sessions of each harness that ama did not start", async () => {
  await write(
    claudeFile(CLAUDE_ID),
    [
      claude.prompt("Where does the zebra live?"),
      { type: "ai-title", aiTitle: "Zebra habitats", sessionId: CLAUDE_ID },
    ],
    5,
  );
  await write(
    codexFile(CODEX_ID),
    [
      codex.meta(CODEX_ID),
      codex.model("gpt-9"),
      codex.prompt("Count the zebra stripes"),
    ],
    4,
  );
  const piPath = join(home, ".pi/agent/sessions/--work-pi--", "2026_p1.jsonl");
  await write(piPath, [pi.session("/work/pi"), pi.prompt("A zebra in Pi")], 3);
  await write(
    join(home, ".grok/sessions/%2Fwork%2Fgrok/g1/updates.jsonl"),
    [grokPrompt("A zebra in Grok")],
    2,
  );
  await write(
    agyFile("antigravity-cli", "conv1"),
    [agy.prompt(0, "A zebra in agy")],
    1,
  );

  const answer = await search("zebra");
  expect(answer.partial).toBe(false);
  expect(answer.unchecked).toBe(0);
  expect(answer.sessions.map((s) => [s.harness, s.id, s.origin])).toEqual([
    ["claude", CLAUDE_ID, "outside"],
    ["codex", CODEX_ID, "outside"],
    ["pi", piPath, "outside"],
    ["grok", "g1", "outside"],
    ["antigravity", "conv1", "outside"],
  ]);
  const [c, x, p, g, a] = answer.sessions;
  expect(c).toMatchObject({
    name: "Zebra habitats",
    cwd: "/work/claude",
    session: { agent: "claude", kind: "id", value: CLAUDE_ID },
    matches: 1,
    snippets: [
      { kind: "prompt", block: null, text: "Where does the zebra live?" },
    ],
  });
  expect(c?.session.configDir).toBeUndefined();
  expect(x).toMatchObject({
    name: "Count the zebra stripes",
    cwd: "/work/codex",
    model: "gpt-9",
  });
  expect(p).toMatchObject({
    cwd: "/work/pi",
    session: { agent: "pi", kind: "path", value: piPath },
  });
  expect(g).toMatchObject({ cwd: "/work/grok", name: "A zebra in Grok" });
  expect(a).toMatchObject({ cwd: null, name: "A zebra in agy" });
  expect(c?.modifiedAt).toBeGreaterThan(x?.modifiedAt ?? Infinity);

  const only = await search("zebra", { harness: "codex" });
  expect(only.sessions.map((s) => s.harness)).toEqual(["codex"]);
});

test("names the blocks of ama's agents, and filters by state and agent", async () => {
  const claudeLines = await write(claudeFile(CLAUDE_ID), [
    claude.prompt("Hello", 1),
    claude.reply("No zebra here, but a zebra there", 2),
    claude.call("grep -r zebra .", 3),
  ]);
  const codexLines = await write(codexFile(CODEX_ID), [
    codex.meta(CODEX_ID),
    codex.reply("The zebra is done", 4),
  ]);
  const piPath = join(home, ".pi/agent/sessions/--work--", "2026_p1.jsonl");
  await write(piPath, [pi.session("/work"), pi.prompt("zebra outside")]);
  const open = record("open-one", {
    agent: "claude",
    kind: "id",
    value: CLAUDE_ID,
    configDir: join(home, ".claude"),
  });
  const shut = record(
    "closed-one",
    {
      agent: "codex",
      kind: "id",
      value: CODEX_ID,
      configDir: join(home, ".codex"),
    },
    { closed: closed(1234), parent: "open-one" },
  );
  const records = [open, shut];

  const answer = await search("zebra", { records });
  const byId = new Map(answer.sessions.map((s) => [s.id, s]));
  expect(byId.get("open-one")).toMatchObject({
    origin: "ama",
    open: true,
    parentId: null,
    harness: "claude",
    name: "agent open-one",
    cwd: "/work/open-one",
    workspace: "main",
    model: "model-1",
    switched: null,
    closedAt: null,
    matches: 2,
    session: {
      agent: "claude",
      kind: "id",
      value: CLAUDE_ID,
      configDir: join(home, ".claude"),
    },
  });
  expect(byId.get("open-one")?.snippets).toEqual([
    {
      kind: "tool",
      tool: "Bash",
      time: time(3),
      block:
        blockPart({ at: claudeLines.offsets[2] ?? -1, n: 0, time: time(3) }) ??
        null,
      text: "grep -r zebra . grep -r zebra .",
      file: claudeFile(CLAUDE_ID),
      line: 3,
    },
    {
      kind: "reply",
      time: time(2),
      block:
        blockPart({ at: claudeLines.offsets[1] ?? -1, n: 0, time: time(2) }) ??
        null,
      text: "No zebra here, but a zebra there",
      file: claudeFile(CLAUDE_ID),
      line: 2,
    },
  ]);
  expect(byId.get("closed-one")).toMatchObject({
    origin: "ama",
    open: false,
    parentId: "open-one",
    closedAt: 1234,
    snippets: [
      {
        kind: "reply",
        block: blockPart({
          at: codexLines.offsets[1] ?? -1,
          n: 0,
          time: time(4),
        }),
      },
    ],
  });
  expect(byId.get(piPath)?.origin).toBe("outside");

  const ids = async (options: Partial<SearchOptions>) =>
    (await search("zebra", { records, ...options })).sessions
      .map((s) => s.id)
      .sort();
  expect(await ids({ state: "open" })).toEqual(["open-one"]);
  expect(await ids({ state: "closed" })).toEqual(["closed-one"]);
  expect(await ids({ state: "outside" })).toEqual([piPath]);
  expect(await ids({ excludeAgent: "open-one" })).toEqual(
    ["closed-one", piPath].sort(),
  );
});

test("searches the other Claude and Codex folders and the given ones", async () => {
  await write(claudeFile(CLAUDE_ID, ".claude-work"), [
    claude.prompt("zebra at work"),
  ]);
  await write(codexFile(CODEX_ID, undefined, ".codex-private"), [
    codex.meta(CODEX_ID),
    codex.prompt("zebra in private"),
  ]);
  // A folder without projects/ is no Claude folder.
  await write(join(home, ".claude-code-router/logs/x.jsonl"), [
    claude.prompt("zebra"),
  ]);
  // A given folder with sessions/ holds Pi's, Codex's, or Grok's files.
  const extra = join(home, "extra");
  const piPath = join(extra, "sessions/--w--/2026_p9.jsonl");
  await write(piPath, [pi.session("/w"), pi.prompt("zebra given")]);
  const codexId = "0bb00000-0000-7000-8000-00000000000b";
  await write(
    join(
      extra,
      "sessions/2026/11/01",
      `rollout-2026-11-01T09-00-00-${codexId}.jsonl`,
    ),
    [codex.meta(codexId), codex.prompt("zebra given to Codex")],
  );

  const answer = await search("zebra", { folders: [extra] });
  const sessions = answer.sessions.map((s) => [
    s.harness,
    s.id,
    s.session.configDir,
  ]);
  expect(sessions.sort()).toEqual(
    [
      ["claude", CLAUDE_ID, join(home, ".claude-work")],
      ["codex", CODEX_ID, join(home, ".codex-private")],
      ["codex", codexId, extra],
      ["pi", piPath, extra],
    ].sort(),
  );
});

test("Antigravity: only transcript_full.jsonl, and an agent's own data folder names it", async () => {
  const configDir = join(home, ".gemini/ama/agy1");
  const own = await write(agyFile("ama/agy1", "conv1"), [
    agy.prompt(0, "hello"),
    agy.prompt(1, "the zebra step"),
  ]);
  // A conversation of the agent that its record no longer names.
  await write(agyFile("ama/agy1", "conv0"), [agy.prompt(0, "an older zebra")]);
  // agy's chunks and its compact transcript repeat the full one.
  await write(agyFile("antigravity-cli", "conv2", "transcript.jsonl"), [
    agy.prompt(0, "zebra"),
  ]);
  await write(
    agyFile("antigravity-cli", "conv2", "chunks/transcript_full.jsonl"),
    [agy.prompt(0, "zebra")],
  );
  const records = [
    record("agy1", {
      agent: "antigravity",
      kind: "id",
      value: "conv1",
      configDir,
    }),
  ];

  const answer = await search("zebra", { records });
  expect(answer.sessions).toHaveLength(1);
  expect(answer.sessions[0]).toMatchObject({
    id: "agy1",
    origin: "ama",
    matches: 2,
  });
  expect(
    answer.sessions[0]?.snippets.map((s) => [s.text, s.block, s.subagent]),
  ).toEqual([
    [
      "the zebra step",
      blockPart({ at: own.offsets[1] ?? -1, n: 0, time: time(1) }) ?? null,
      undefined,
    ],
    // Not the conversation that the agent's page shows.
    ["an older zebra", null, "conv0"],
  ]);
});

test("a Claude subagent's file folds into its agent", async () => {
  await write(claudeFile(CLAUDE_ID), [claude.prompt("Start the helpers")]);
  const helper = join(
    home,
    ".claude/projects/-work",
    CLAUDE_ID,
    "subagents/agent-a1.jsonl",
  );
  await write(helper, [claude.prompt("Help"), claude.reply("A zebra")]);
  const records = [
    record("c1", {
      agent: "claude",
      kind: "id",
      value: CLAUDE_ID,
      configDir: join(home, ".claude"),
    }),
  ];
  const answer = await search("zebra", { records });
  expect(answer.sessions).toHaveLength(1);
  expect(answer.sessions[0]).toMatchObject({
    id: "c1",
    matches: 1,
    file: helper,
    snippets: [
      { kind: "reply", subagent: "a1", block: null, file: helper, line: 2 },
    ],
  });
});

test("a Codex rewind's rollouts and a child thread fold into one agent", async () => {
  const root = await write(
    codexFile(CODEX_ID, "2026-11-01T09-00-00"),
    [
      codex.meta(CODEX_ID),
      codex.prompt("zebra kept", 1),
      codex.prompt("zebra dropped", 2),
    ],
    1,
  );
  const suffix = "33333333-3333-4333-8333-333333333333";
  const rewound = await write(
    codexFile(`${CODEX_ID}_${suffix}`, "2026-11-01T09-05-00"),
    [
      codex.meta(CODEX_ID, {
        history_base: { thread_id: CODEX_ID, end_byte_offset: root.offsets[2] },
      }),
      codex.prompt("zebra after the rewind", 5),
    ],
    3,
  );
  const child = "0cc00000-0000-7000-8000-00000000000c";
  const childFile = codexFile(child, "2026-11-01T09-06-00");
  await write(
    childFile,
    [
      codex.meta(child, { parent_thread_id: CODEX_ID }),
      codex.prompt("zebra copied from the parent", 1),
      {
        timestamp: time(6),
        type: "inter_agent_communication_metadata",
        payload: {},
      },
      codex.reply("The child found a zebra", 6),
    ],
    2,
  );
  const records = [
    record("x1", {
      agent: "codex",
      kind: "id",
      value: CODEX_ID,
      configDir: join(home, ".codex"),
    }),
  ];

  const answer = await search("zebra", { records });
  expect(answer.sessions).toHaveLength(1);
  const [session] = answer.sessions;
  expect(session).toMatchObject({ id: "x1", matches: 4 });
  expect(session?.snippets).toEqual([
    {
      kind: "reply",
      time: time(6),
      block: null,
      text: "The child found a zebra",
      file: childFile,
      line: 4,
      subagent: child,
    },
    {
      kind: "prompt",
      time: time(5),
      block:
        blockPart({
          at: root.size + (rewound.offsets[1] ?? -1),
          n: 0,
          time: time(5),
        }) ?? null,
      text: "zebra after the rewind",
      file: codexFile(`${CODEX_ID}_${suffix}`, "2026-11-01T09-05-00"),
      line: 2,
    },
    {
      kind: "prompt",
      time: time(2),
      block:
        blockPart({ at: root.offsets[2] ?? -1, n: 0, time: time(2) }) ?? null,
      text: "zebra dropped",
      file: codexFile(CODEX_ID),
      line: 3,
    },
    {
      kind: "prompt",
      time: time(1),
      block:
        blockPart({ at: root.offsets[1] ?? -1, n: 0, time: time(1) }) ?? null,
      text: "zebra kept",
      file: codexFile(CODEX_ID),
      line: 2,
    },
  ]);
});

test("a harness switch drops the copied history and places each stint's matches", async () => {
  const early = claudeFile(CLAUDE_ID);
  const claudeLines = await write(early, [
    claude.prompt("zebra in the first stint", 1),
    claude.reply("Fine", 2),
  ]);
  // Written after the switch away: not part of the chain.
  await appendFile(
    early,
    `${JSON.stringify(claude.prompt("zebra after the switch", 3))}\n`,
  );
  const marker = "ama-switch-0123456789";
  const newest = await write(codexFile(CODEX_ID), [
    codex.meta(CODEX_ID),
    codex.prompt("zebra in the first stint", 1),
    {
      timestamp: time(4),
      type: "response_item",
      payload: {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: `marker ${marker}` }],
      },
    },
    codex.prompt("zebra in the second stint", 5),
  ]);
  const records = [
    record("sw1", {
      agent: "codex",
      kind: "id",
      value: CODEX_ID,
      configDir: join(home, ".codex"),
      marker,
      earlier: [
        {
          conversation: {
            source: "test",
            agent: "claude",
            kind: "id",
            value: CLAUDE_ID,
            configDir: join(home, ".claude"),
          },
          marker: null,
          start: 0,
          end: claudeLines.size,
          profile: "claude",
          model: null,
          switchedAt: 1,
        },
      ],
    }),
  ];

  const answer = await search("zebra", { records });
  expect(answer.sessions).toHaveLength(1);
  const [session] = answer.sessions;
  expect(session).toMatchObject({
    id: "sw1",
    switched: "claude → codex",
    matches: 2,
  });
  const markerAt = newest.offsets[2] ?? -1;
  expect(session?.snippets).toEqual([
    {
      kind: "prompt",
      time: time(5),
      block:
        blockPart({
          at: claudeLines.size + (newest.offsets[3] ?? -1) - markerAt,
          n: 0,
          time: time(5),
        }) ?? null,
      text: "zebra in the second stint",
      file: codexFile(CODEX_ID),
      line: 4,
    },
    {
      kind: "prompt",
      time: time(1),
      block: blockPart({ at: 0, n: 0, time: time(1) }) ?? null,
      text: "zebra in the first stint",
      file: early,
      line: 1,
      stint: "claude",
    },
  ]);
});

test("matches in hidden text and JSON keys starve no older real match", async () => {
  for (let i = 0; i < 8; i++) {
    const id = `0a0a0a0a-1111-4222-8333-44444444440${i}`;
    await write(
      claudeFile(id),
      [
        claude.reminder("Remember the zebra"),
        {
          type: "user",
          zebra: true,
          message: { role: "user", content: "hi" },
          uuid: "k",
          timestamp: time(0),
        },
        // A line above 1 MB, such as a screenshot's, is never parsed.
        claude.prompt(`zebra ${"x".repeat(1_100_000)}`),
      ],
      100 + i,
    );
  }
  await write(claudeFile(CLAUDE_ID), [claude.prompt("The real zebra")], 1);
  const answer = await search("zebra", { limit: 1 });
  expect(answer.sessions.map((s) => s.id)).toEqual([CLAUDE_ID]);
  expect(answer.partial).toBe(false);
});

test("the query's modes: literal, case, whole words, and regex", async () => {
  await write(claudeFile(CLAUDE_ID), [
    claude.prompt('say "hi" to C:\\temp\\new', 1),
    claude.prompt("Zebra Crossing", 2),
    claude.prompt("zebras run", 3),
    claude.prompt("line one\nzebra two", 4),
  ]);
  const matches = async (query: string, options: Partial<SearchOptions> = {}) =>
    (await search(query, options)).sessions[0]?.matches ?? 0;
  expect(await matches('"hi" to C:\\temp')).toBe(1);
  expect(await matches("ZEBRA")).toBe(3);
  expect(await matches("Zebra", { case: "sensitive" })).toBe(1);
  expect(await matches("zebra", { case: "sensitive" })).toBe(2);
  expect(await matches("zebra", { case: "smart" })).toBe(3);
  expect(await matches("Zebra", { case: "smart" })).toBe(1);
  expect(await matches("zebra", { word: true })).toBe(2);
  expect(await matches("zebr[a-z]s", { regex: true })).toBe(1);
  expect(await matches("zebra(?= two)", { regex: true })).toBe(1);
  expect(search("(", { regex: true })).rejects.toBeInstanceOf(SearchQueryError);
});

test("a search that runs out of time says it is partial", async () => {
  await write(claudeFile(CLAUDE_ID), [claude.prompt("zebra")]);
  const answer = await search("zebra", { timeoutMs: 1 });
  expect(answer.partial).toBe(true);
  expect(answer.warning).toContain("ran out of time");
});

test("hidden matches before a file's real one starve it not, and every snippet shows", async () => {
  const minutes = [1, 2, 3, 4, 5, 6, 7, 8];
  await write(claudeFile(CLAUDE_ID), [
    ...Array.from({ length: 120 }, () => claude.reminder("Remember the zebra")),
    ...minutes.map((minute) => claude.prompt(`zebra ${minute}`, minute)),
  ]);
  const answer = await search("zebra");
  expect(answer.partial).toBe(false);
  expect(answer.sessions[0]).toMatchObject({ id: CLAUDE_ID, matches: 8 });
  expect(answer.sessions[0]?.matchesMore).toBeUndefined();
  expect(answer.sessions[0]?.snippets.map((s) => s.text)).toEqual(
    minutes.toReversed().map((minute) => `zebra ${minute}`),
  );
});

test("past 100 snippets, tool runs give way to the older prompts and replies", async () => {
  await write(claudeFile(CLAUDE_ID), [
    claude.prompt("zebra prompt", 1),
    claude.reply("zebra reply", 2),
    ...Array.from({ length: 120 }, (_, i) => claude.call(`echo zebra ${i}`, 3)),
  ]);
  const answer = await search("zebra");
  const session = answer.sessions[0];
  expect(session?.matches).toBe(122);
  expect(session?.snippets).toHaveLength(100);
  // Newest first: the 98 newest tool runs, then the reply and the prompt.
  expect(session?.snippets.slice(0, 2).map((s) => s.text)).toEqual([
    "echo zebra 119 echo zebra 119",
    "echo zebra 118 echo zebra 118",
  ]);
  expect(session?.snippets.slice(-3).map((s) => [s.kind, s.text])).toEqual([
    ["tool", "echo zebra 22 echo zebra 22"],
    ["reply", "zebra reply"],
    ["prompt", "zebra prompt"],
  ]);
});

/** A length-delimited protobuf field, as agy's metadata blob holds them. */
function pb(field: number, text: string): Buffer {
  const bytes = Buffer.from(text);
  return Buffer.concat([Buffer.from([(field << 3) | 2, bytes.length]), bytes]);
}

/** agy's store of a conversation, with its folder in the metadata, in WAL mode or not. */
async function agyStore(path: string, wal: boolean): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  // Copies of an open database in WAL mode are the files that an agy left
  // that died: the database, its -wal, and its -shm.
  const scratch = join(home, "scratch.db");
  const db = new Database(scratch, { create: true });
  if (wal) db.exec("PRAGMA journal_mode=WAL");
  db.exec(
    "CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id))",
  );
  db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", [
    pb(7, "file:///work/agy"),
  ]);
  for (const suffix of wal ? ["", "-wal", "-shm"] : [""])
    await copyFile(scratch + suffix, path + suffix);
  db.close();
  await rm(scratch, { force: true });
}

test("an outside agy session's folder comes from its store, which the search never changes", async () => {
  await write(
    agyFile("antigravity-cli", "done"),
    [agy.prompt(0, "zebra done")],
    2,
  );
  await agyStore(
    join(home, ".gemini/antigravity-cli/conversations/done.db"),
    false,
  );
  await write(
    agyFile("antigravity-cli", "live"),
    [agy.prompt(0, "zebra live")],
    1,
  );
  const live = join(home, ".gemini/antigravity-cli/conversations/live.db");
  await agyStore(live, true);
  const files = async () => {
    const dir = join(home, ".gemini/antigravity-cli/conversations");
    const names = (await readdir(dir)).sort();
    return Promise.all(
      names.map(async (name) => [name, (await stat(join(dir, name))).size]),
    );
  };
  const before = await files();
  expect(before.map(([name]) => name)).toEqual([
    "done.db",
    "live.db",
    "live.db-shm",
    "live.db-wal",
  ]);

  const answer = await search("zebra");
  expect(answer.sessions.map((s) => [s.id, s.cwd])).toEqual([
    ["done", "/work/agy"],
    // A store with a write-ahead log stays unread.
    ["live", null],
  ]);
  expect(await files()).toEqual(before);
});

test("a literal query finds its text in JSON inside a JSON string", async () => {
  await write(codexFile(CODEX_ID), [
    codex.meta(CODEX_ID),
    {
      timestamp: time(1),
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        call_id: "c1",
        arguments: JSON.stringify({ cmd: 'echo "hello"' }),
      },
    },
  ]);
  const answer = await search('"hello"');
  expect(answer.sessions[0]).toMatchObject({
    matches: 1,
    snippets: [
      { kind: "tool", tool: "shell", text: 'echo "hello" echo "hello"' },
    ],
  });
});

test("a Codex script, which the page hides behind its commands, counts not", async () => {
  const records = [
    record("x1", {
      agent: "codex",
      kind: "id",
      value: CODEX_ID,
      configDir: join(home, ".codex"),
    }),
  ];
  const script = (ordinal: number, type: string, extra: object) => ({
    timestamp: time(ordinal),
    ordinal,
    type: "response_item",
    payload: { type, call_id: "c1", ...extra },
  });
  await write(codexFile(CODEX_ID), [
    codex.meta(CODEX_ID),
    script(1, "custom_tool_call", {
      name: "exec",
      input: 'await tools.exec_command({cmd: "echo zebra"})',
    }),
    script(2, "custom_tool_call_output", { output: "zebra" }),
    codex.prompt("zebra for real", 3),
  ]);
  const answer = await search("zebra", { records });
  expect(answer.sessions[0]).toMatchObject({
    matches: 1,
    snippets: [{ kind: "prompt", text: "zebra for real" }],
  });
});

test("a Claude fork's copied history counts not as the fork's", async () => {
  await write(claudeFile(CLAUDE_ID), [claude.prompt("Start a fork")]);
  const fork = join(
    home,
    ".claude/projects/-work",
    CLAUDE_ID,
    "subagents/agent-f1",
  );
  await write(`${fork}.jsonl`, [
    claude.reply("zebra in the copied history", 1),
    {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "<fork-boilerplate>Go on</fork-boilerplate>" },
        ],
      },
      uuid: "fb",
      timestamp: time(2),
    },
    claude.reply("zebra of the fork", 3),
  ]);
  await writeFile(`${fork}.meta.json`, JSON.stringify({ isFork: true }));
  const answer = await search("zebra");
  expect(answer.sessions[0]).toMatchObject({
    matches: 1,
    snippets: [{ text: "zebra of the fork", subagent: "f1" }],
  });
});

test("a copy of an agent's transcript in another config folder is no file of the agent", async () => {
  await write(claudeFile(CLAUDE_ID), [claude.prompt("zebra of the agent")]);
  await write(claudeFile(CLAUDE_ID, ".claude-work"), [
    claude.prompt("zebra of the copy"),
  ]);
  const records = [
    record("c1", {
      agent: "claude",
      kind: "id",
      value: CLAUDE_ID,
      configDir: join(home, ".claude"),
    }),
  ];
  const answer = await search("zebra", { records });
  expect(
    answer.sessions.map((s) => [s.id, s.origin, s.session.configDir]).sort(),
  ).toEqual(
    [
      ["c1", "ama", join(home, ".claude")],
      [CLAUDE_ID, "outside", join(home, ".claude-work")],
    ].sort(),
  );
});

test("an outside child's match names its parent's session", async () => {
  const sessions = join(home, ".pi/agent/sessions");
  const parent = join(sessions, "--work-pi--", "2026_parent.jsonl");
  await write(parent, [pi.session("/work/pi"), pi.prompt("Review the zoo")]);
  await write(join(sessions, "--work-pi--", "2026_kid.jsonl"), [
    pi.session("/work/pi", { parentSession: parent }),
    pi.prompt("zebra for the child"),
  ]);
  const child = "0cc00000-0000-7000-8000-00000000000c";
  await write(codexFile(CODEX_ID), [
    codex.meta(CODEX_ID),
    codex.prompt("Plan the zoo"),
  ]);
  await write(codexFile(child, "2026-11-01T09-10-00"), [
    codex.meta(child, { parent_thread_id: CODEX_ID, cwd: "/work/child" }),
    {
      timestamp: time(1),
      type: "inter_agent_communication_metadata",
      payload: {},
    },
    codex.prompt("zebra for the Codex child"),
  ]);
  const answer = await search("zebra");
  expect(answer.sessions.map((s) => [s.id, s.name, s.cwd]).sort()).toEqual(
    [
      [CODEX_ID, "Plan the zoo", "/work/codex"],
      [parent, "Review the zoo", "/work/pi"],
    ].sort(),
  );
  expect(answer.sessions.map((s) => s.snippets[0]?.subagent).sort()).toEqual([
    child,
    "kid",
  ]);
  // The session names its parent's file, and the match the child's.
  expect(
    answer.sessions.map((s) => [s.file, s.snippets[0]?.file]).sort(),
  ).toEqual(
    [
      [codexFile(CODEX_ID), codexFile(child, "2026-11-01T09-10-00")],
      [parent, join(sessions, "--work-pi--", "2026_kid.jsonl")],
    ].sort(),
  );
});

test("a file that rg cannot read makes the answer partial", async () => {
  await write(claudeFile(CLAUDE_ID), [claude.prompt("zebra")]);
  const locked = claudeFile("0b0b0b0b-1111-4222-8333-444444444444");
  await write(locked, [claude.prompt("zebra")]);
  await chmod(locked, 0);
  const answer = await search("zebra");
  expect(answer.partial).toBe(true);
  expect(answer.warning).toContain("could not be read");
  expect(answer.sessions.map((s) => s.id)).toEqual([CLAUDE_ID]);
});
