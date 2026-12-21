import { expect, test } from "bun:test";
import { cpSync, existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeMarkerText } from "../conversation/marker.ts";
import {
  type Agent,
  buildExcerpt,
  type Message,
  readLastActivity,
  readTranscript,
} from "./transcript.ts";

const fixtures = join(import.meta.dir, "fixtures");
// Stands in for ["ssh", …, "host"]: a machine whose home is fixtures/home.
const machine = ["env", `HOME=${join(fixtures, "home")}`];

function agent(name: string, kind: string, value: string): Agent {
  return {
    harness: name,
    conversation: { agent: name, kind, value },
    id: "w1:p1",
    cwd: "/tmp/demo",
    status: "idle",
  };
}

test("claude: real prompts and replies, latest real time", async () => {
  // The fixture also holds what must not show up: tool calls and output,
  // skill text, a task notification, a message from another Claude session,
  // an interruption, a local /copy command, a synthetic reply, and a cut
  // last line.
  const claude = agent("claude", "id", "11111111-1111-4111-8111-111111111111");
  const transcript = await readTranscript(claude, machine);
  expect(transcript.sources).toHaveLength(6);
  const last = transcript.sources?.at(-1);
  expect(last?.block).toMatch(/^\d+\.0\.[a-z0-9]+$/);
  expect(transcript.excerpt?.slice(last?.offset)).toBe(
    "Agent:\nShould I merge it?",
  );
  expect(transcript).toMatchObject({
    // Not the synthetic entry at 12:00, not the last line at 10:04:50.
    lastActivity: "2026-10-30T10:05:00.000Z",
    excerpt: [
      "User:\nAdd a dark mode to the settings page.",
      "Agent:\nI'll look at the settings page first.",
      // Typed while the agent worked, and absorbed during the turn.
      "User:\nAlso keep the colors of the logo.",
      "User:\n/review the theme toggle",
      "Agent:\nThe toggle works. PR: https://github.com/example/app/pull/7",
      "Agent:\nShould I merge it?",
    ].join("\n\n"),
    firstPrompt: null, // the excerpt holds it
    // The later line's call, though its time is earlier.
    context: { tokens: 42_015, window: 1_000_000 },
  });
});

test("a rewind filters the recent excerpt, while the head keeps its original first prompt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-dashboard-rewind-"));
  const path = join(dir, "session.jsonl");
  try {
    const lines = [
      {
        type: "system",
        subtype: "local_command",
        uuid: "base",
        parentUuid: null,
      },
      {
        type: "user",
        uuid: "old",
        parentUuid: "base",
        message: { content: "Discard this task." },
      },
      {
        type: "assistant",
        uuid: "reply",
        parentUuid: "old",
        message: {
          content: "Discard this answer.",
          usage: { input_tokens: 100 },
        },
      },
      {
        type: "user",
        uuid: "new",
        parentUuid: "base",
        timestamp: "2026-11-05T10:00:00.000Z",
        message: { content: "The replacement task." },
      },
    ];
    await Bun.write(
      path,
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    );
    expect(
      await readTranscript(agent("claude", "path", path), null),
    ).toMatchObject({
      lastActivity: "2026-11-05T10:00:00.000Z",
      excerpt: "User:\nThe replacement task.",
      firstPrompt: "Discard this task.",
      context: null,
    });
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("readLastActivity reads the transcript's last 256 kB, and its whole tail only when those hold no message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-last-activity-"));
  const path = join(dir, "session.jsonl");
  // Stands in for ssh, and counts the bytes that each read prints.
  const printed = join(dir, "printed");
  const machine = ["sh", "-c", `"$@" | tee -a ${printed}`, "sh"];
  const read = async () => {
    await rm(printed, { force: true });
    const time = await readLastActivity(agent("claude", "path", path), machine);
    return { time, bytes: Bun.file(printed).size };
  };
  const line = (
    uuid: string,
    parentUuid: string | null,
    time: string,
    rest: object,
  ) => `${JSON.stringify({ uuid, parentUuid, timestamp: time, ...rest })}\n`;
  try {
    // The reply at 10:01 lies 400 kB of tool output before the end.
    await Bun.write(
      path,
      line("p", null, "2026-12-15T10:00:00.000Z", {
        type: "user",
        message: { content: "Look at the logs." },
      }) +
        line("r", "p", "2026-12-15T10:01:00.000Z", {
          type: "assistant",
          message: { content: "I'll read them." },
        }) +
        line("t", "r", "2026-12-15T10:02:00.000Z", {
          type: "assistant",
          message: {
            content: [{ type: "tool_use", id: "x", name: "Bash", input: {} }],
          },
        }) +
        line("o", "t", "2026-12-15T10:03:00.000Z", {
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "x",
                content: "a".repeat(400_000),
              },
            ],
          },
        }),
    );
    const far = await read();
    expect(far.time).toBe("2026-12-15T10:01:00.000Z");
    expect(far.bytes).toBeGreaterThan(400_000);
    await appendFile(
      path,
      line("d", "o", "2026-12-15T10:04:00.000Z", {
        type: "assistant",
        message: { content: "The logs are clean." },
      }),
    );
    const near = await read();
    expect(near.time).toBe("2026-12-15T10:04:00.000Z");
    expect(near.bytes).toBeLessThan(260_000);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a merge as a prompt is a prompt of the excerpt, without its marker", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-merge-excerpt-"));
  const path = join(dir, "session.jsonl");
  const marker = mergeMarkerText({
    id: "bm-00000000-0000-4000-8000-000000000000",
    way: "message",
    source: { agent: "b", name: "branch", harness: "claude", model: "opus" },
    upto: 100,
  });
  try {
    const line = {
      type: "user",
      uuid: "merge",
      parentUuid: null,
      timestamp: "2026-12-05T10:00:00.000Z",
      message: { content: `${marker}\n\nThe branch found the bug.` },
    };
    await Bun.write(path, `${JSON.stringify(line)}\n`);
    const t = await readTranscript(agent("claude", "path", path), null);
    expect(t?.excerpt).toBe("User:\nThe branch found the bug.");
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("codex: item_completed events, without injected context", async () => {
  const codex = agent("codex", "id", "22222222-2222-4222-8222-222222222222");
  expect(await readTranscript(codex, machine)).toMatchObject({
    lastActivity: "2026-10-30T09:02:00.000Z",
    excerpt: [
      "User:\nFix the flaky login test.",
      "Agent:\nI'll run the test first.",
      "Agent:\nThe test waited on a timer. I fixed it, and all tests pass.",
    ].join("\n\n"),
    firstPrompt: null,
    // The newest token count. Codex's line filter keeps it.
    context: { tokens: 64_600, window: 258_400 },
  });
});

test("codex: a response uses the last known window, never Pi's catalog", async () => {
  const home = await mkdtemp(join(tmpdir(), "ama-codex-context-"));
  try {
    const path = join(home, "sessions", "demo", "rollout-test.jsonl");
    const codex = agent("codex", "path", path);
    await Bun.write(
      join(home, "models-store.json"),
      JSON.stringify({
        openai: { models: [{ id: "gpt-6-astra", contextWindow: 999 }] },
      }),
    );
    const record = JSON.stringify({
      type: "token_usage_record",
      payload: {
        model: "openai/gpt-6-astra",
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      },
    });
    const count = (window: number) =>
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { total_tokens: 80 },
            model_context_window: window,
          },
        },
      });
    await Bun.write(path, record);
    expect((await readTranscript(codex, null)).context).toEqual({
      tokens: 110,
      window: null,
    });
    await Bun.write(path, [count(1000), count(2000), record].join("\n"));
    expect((await readTranscript(codex, null)).context).toEqual({
      tokens: 110,
      window: 2000,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("codex: an archived session in the older event format", async () => {
  const codex = agent("codex", "id", "33333333-3333-4333-8333-333333333333");
  expect(await readTranscript(codex, machine)).toMatchObject({
    lastActivity: "2026-04-01T08:01:00.000Z",
    excerpt:
      "User:\nUpdate the README.\n\nAgent:\nDone. The README lists the new flags.",
    firstPrompt: null,
    context: null,
  });
});

test("codex: keeps the prompt of a rollout full of tool output", async () => {
  // More than the 8 MB tail lies between the prompt and the reply.
  const home = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  try {
    const id = "66666666-6666-4666-8666-666666666666";
    const dir = join(home, ".codex", "sessions", "2026", "11", "02");
    await mkdir(dir, { recursive: true });
    const message = (type: string, text: string) =>
      JSON.stringify({
        timestamp: "2026-11-02T10:00:00.000Z",
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type, content: [{ type: "text", text }] },
        },
      });
    const output = JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        output: "x".repeat(1_000_000),
      },
    });
    const lines = [
      message("UserMessage", "Port the parser."),
      // A crash during a write can leave NUL bytes.
      "\0".repeat(1_200),
      ...Array(10).fill(output),
      message("AgentMessage", "Ported."),
    ];
    await Bun.write(
      join(dir, `rollout-2026-11-02T10-00-00-${id}.jsonl`),
      lines.join("\n"),
    );
    const codex = agent("codex", "id", id);
    const t = await readTranscript(codex, ["env", `HOME=${home}`]);
    expect(t.excerpt).toBe("User:\nPort the parser.\n\nAgent:\nPorted.");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("grok: keeps the prompt of a session full of tool output", async () => {
  // More than the 8 MB tail lies between the prompt and the reply.
  const home = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  try {
    const id = "77777777-7777-4777-8777-777777777777";
    const dir = join(home, ".grok", "sessions", "%2Ftmp%2Fdemo", id);
    await mkdir(dir, { recursive: true });
    const update = (update: object) =>
      JSON.stringify({
        timestamp: 1793440800,
        method: "session/update",
        params: { sessionId: id, update },
      });
    const message = (sessionUpdate: string, text: string) =>
      update({ sessionUpdate, content: { type: "text", text } });
    const output = update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      content: [
        { type: "content", content: { type: "text", text: "x".repeat(1e6) } },
      ],
    });
    const lines = [
      message("user_message_chunk", "Port the parser."),
      ...Array(10).fill(output),
      message("agent_message_chunk", "Ported."),
    ];
    await Bun.write(join(dir, "updates.jsonl"), lines.join("\n"));
    const grok = agent("grok", "id", id);
    const t = await readTranscript(grok, ["env", `HOME=${home}`]);
    expect(t.excerpt).toBe("User:\nPort the parser.\n\nAgent:\nPorted.");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a long session keeps its first prompt beside the excerpt", async () => {
  // The excerpt keeps only the last three prompts, so the first one, which
  // states the original task, would drop out.
  const home = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  try {
    const id = "55555555-5555-4555-8555-555555555555";
    const dir = join(home, ".claude", "projects", "-tmp-demo");
    await mkdir(dir, { recursive: true });
    const entry = (type: string, text: string, minute: number) =>
      JSON.stringify({
        type,
        timestamp: `2026-11-02T10:0${minute}:00.000Z`,
        message: { content: [{ type: "text", text }] },
      });
    const prompts = ["Move the GmbH seat to Berlin.", "a", "b", "c", "d"];
    const lines = prompts.flatMap((p, i) => [
      entry("user", p, i),
      // A reply that quotes the first prompt does not hold the prompt itself.
      entry("assistant", `Reply ${i}: Move the GmbH seat to Berlin.`, i),
    ]);
    await Bun.write(join(dir, `${id}.jsonl`), lines.join("\n"));
    const claude = agent("claude", "id", id);
    const t = await readTranscript(claude, ["env", `HOME=${home}`]);
    expect(t.firstPrompt).toBe("Move the GmbH seat to Berlin.");
    expect(t.excerpt).not.toContain("User:\nMove the GmbH");
    expect(t.excerpt).toContain("User:\nb");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("pi: the active branch only", async () => {
  const pi = agent("pi", "path", join(fixtures, "pi", "session.jsonl"));
  expect(await readTranscript(pi, null)).toMatchObject({
    lastActivity: "2026-10-29T08:02:30.000Z",
    excerpt: [
      "User:\nPlan the database migration.",
      "Agent:\nHere is a plan in three steps.",
      "User:\n/skill:writer Write step one.",
      "Agent:\nStep one is written.",
    ].join("\n\n"),
    firstPrompt: null,
    // No catalog of Pi's lists the fixture's model.
    context: { tokens: 50_000, window: null },
  });
});

test("grok: typed prompts and replies, without Grok's reminders", async () => {
  // The fixture also holds thinking, a tool call and its result, and a
  // reminder that Grok hides.
  const grok = agent("grok", "id", "44444444-4444-4444-8444-444444444444");
  expect(await readTranscript(grok, machine)).toMatchObject({
    // The last reply, not the turn's end after it.
    lastActivity: "2026-10-31T10:02:00.000Z",
    excerpt: [
      "User:\nRename the config flag.",
      "Agent:\nI'll find the flag.",
      "Agent:\nThe flag is renamed.",
    ].join("\n\n"),
    firstPrompt: null,
    context: null,
  });
});

test("no transcript: unknown agent, no session, or no file", async () => {
  const none = {
    lastActivity: null,
    excerpt: null,
    firstPrompt: null,
    context: null,
  };
  expect(await readTranscript(agent("opencode", "id", "x"), machine)).toEqual(
    none,
  );
  expect(await readTranscript({ id: "w1:p2", status: "idle" }, null)).toEqual(
    none,
  );
  expect(
    await readTranscript(agent("claude", "id", "missing"), machine),
  ).toEqual(none);
  // A path must be absolute, and an ID must not leave its folder.
  expect(await readTranscript(agent("pi", "path", "-t"), null)).toEqual(none);
  const outside = agent(
    "claude",
    "id",
    "../-tmp-demo/11111111-1111-4111-8111-111111111111",
  );
  expect(await readTranscript(outside, machine)).toEqual(none);
});

test("a hostile session value does not run as shell code", async () => {
  const marker = join(tmpdir(), `herdr-dashboard-test-${process.pid}`);
  // The first would run without quotes, the second with quotes that a
  // quote inside the value can end. Both end in .jsonl, so they pass the
  // check and reach the script.
  for (const value of [
    `/x; touch ${marker}-1; ls /x.jsonl`,
    `/x'; touch ${marker}-2; '.jsonl`,
  ]) {
    expect(await readTranscript(agent("pi", "path", value), null)).toEqual({
      lastActivity: null,
      excerpt: null,
      firstPrompt: null,
      context: null,
    });
  }
  expect(existsSync(`${marker}-1`) || existsSync(`${marker}-2`)).toBe(false);
});

test("antigravity: prompts, replies, latest time, and context from transcript_full.jsonl", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-agy-transcript-"));
  const id = "114600cd-f536-4576-9d7e-f41f20897926";
  const logs = join(
    dir,
    "antigravity-cli",
    "brain",
    id,
    ".system_generated",
    "logs",
  );
  await mkdir(logs, { recursive: true });
  cpSync(
    join(
      import.meta.dir,
      "..",
      "conversation",
      "fixtures",
      "antigravity",
      "transcript_full.jsonl",
    ),
    join(logs, "transcript_full.jsonl"),
  );
  try {
    const agy: Agent = {
      harness: "antigravity",
      conversation: {
        agent: "antigravity",
        kind: "id",
        value: id,
        configDir: dir,
      },
      id: "w1:p1",
      cwd: "/tmp/demo",
      status: "idle",
    };
    const transcript = await readTranscript(agy, null);
    expect(transcript.firstPrompt).toBe("Reply with the single word pong.");
    expect(transcript.lastActivity).toBe("2026-11-26T00:06:03.000Z");
    expect(transcript.excerpt).toContain("User:\n/compact");
    expect(transcript.excerpt).toContain(
      "User:\nWhich single word did you reply with to my very first message?",
    );
    expect(transcript.excerpt).toContain("Agent:\npong");
    expect(transcript.context).toEqual({
      tokens: 4942 + 10_862 + 1902,
      window: null,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failing remote command is an error, not a missing transcript", async () => {
  const claude = agent("claude", "id", "11111111-1111-4111-8111-111111111111");
  await expect(
    readTranscript(claude, ["sh", "-c", "exit 255"]),
  ).rejects.toThrow("(255)");
});

test("excerpt: last three prompts, then the newest replies up to 12k", () => {
  const messages: Message[] = [];
  for (let i = 1; i <= 5; i++) {
    messages.push({ role: "user", text: `prompt ${i}`, time: null });
    for (let j = 1; j <= 3; j++) {
      messages.push({
        role: "assistant",
        text: `${i}.${j} ${"x".repeat(2500)}`,
        time: null,
      });
    }
  }
  const excerpt = buildExcerpt(messages) ?? "";
  expect(excerpt).not.toContain("prompt 2");
  expect(excerpt).toContain("prompt 3");
  expect(excerpt).toContain("prompt 5");
  // 12k minus the prompts leaves room for four replies of 2.5k.
  const replies = excerpt.match(/\d\.\d x/g);
  expect(replies).toEqual(["4.3 x", "5.1 x", "5.2 x", "5.3 x"]);
  expect(excerpt.startsWith("[…]\n\nUser:\nprompt 3")).toBe(true);
});

test("excerpt: clips a long message at both ends, between words", () => {
  const long = `start ${"word ".repeat(2_000)}end`;
  const excerpt =
    buildExcerpt([{ role: "assistant", text: long, time: null }]) ?? "";
  expect(excerpt.length).toBeLessThan(3_100);
  expect(excerpt).toStartWith("Agent:\nstart");
  expect(excerpt).toEndWith("end");
  expect(excerpt).toMatch(/word \n\[…\]\n word/);
});

test("excerpt: never keeps a URL cut short", () => {
  const url = "https://github.com/example/app/pull/1234";
  // The URL crosses the cut after 1,500 characters.
  const long = `${"a".repeat(1_480)} ${url} ${"b ".repeat(2_000)}${url}`;
  const excerpt =
    buildExcerpt([{ role: "assistant", text: long, time: null }]) ?? "";
  expect(excerpt.match(/https:\S*/g)).toEqual([url]);
});

test("excerpt: nothing to show", () => {
  expect(buildExcerpt([])).toBeNull();
});

test("the deadline ends a read whose pipes another process keeps open", async () => {
  const claude = agent("claude", "id", "11111111-1111-4111-8111-111111111111");
  // The background sleep keeps stdout open after the main process is killed,
  // as a stuck child of sh or a shared SSH master does.
  const held = ["sh", "-c", "(sleep 3 &); exec sleep 30", "held-ssh"];
  const start = performance.now();
  await expect(
    readTranscript(claude, held, AbortSignal.timeout(100)),
  ).rejects.toThrow("or the server stopped");
  expect(performance.now() - start).toBeLessThan(2_000);
});

test("an abort ends a transcript read that hangs", async () => {
  const claude = agent("claude", "id", "11111111-1111-4111-8111-111111111111");
  // Stands in for an SSH session whose remote command never returns.
  const stuck = ["sh", "-c", "exec sleep 30", "stuck-ssh"];
  const start = performance.now();
  await expect(
    readTranscript(claude, stuck, AbortSignal.timeout(100)),
  ).rejects.toThrow("or the server stopped");
  expect(performance.now() - start).toBeLessThan(5_000);
});
