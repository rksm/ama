import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellQuote } from "./read.ts";
import { readCalls } from "./usage.ts";

const SESSION = "49997c8a-5dba-4710-8362-69efc2beef66";
const THREAD = "01a223e9-dd4d-7362-9acd-6db2848d4939";

/** A Claude Code line of a message's part, as version 2.1 writes it. */
function claudeLine(id: string, time: string, output: number, text = "") {
  return JSON.stringify({
    parentUuid: "e7a5dcdb",
    isSidechain: false,
    message: {
      model: "claude-opus-5-5",
      id,
      type: "message",
      role: "assistant",
      // A tool's input can name a model and a usage of its own.
      content: [
        {
          type: "tool_use",
          name: "Agent",
          input: { model: "haiku", text, usage: { output_tokens: 9 } },
        },
      ],
      stop_reason: "tool_use",
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 300,
        cache_read_input_tokens: 4000,
        output_tokens: output,
        output_tokens_details: { thinking_tokens: 1 },
      },
    },
    type: "assistant",
    uuid: "e4450e68",
    timestamp: time,
    sessionId: SESSION,
  });
}

describe("the model calls of a machine's transcripts", () => {
  test("Codex counts a response once by thread total or response ID", async () => {
    const home = await mkdtemp(join(tmpdir(), "usage-codex-"));
    try {
      const timestamp = "2026-11-28T20:47:45.216Z";
      const usage = {
        input_tokens: 1200,
        cached_input_tokens: 800,
        cache_write_input_tokens: 300,
        cache_write_tokens_details: {
          ttl_30m_tokens: 100,
          ttl_12h_tokens: 200,
          extra: { note: 'a "} and a backslash \\' },
        },
        output_tokens: 40,
        total_tokens: 1240,
      };
      const total = { ...usage, total_tokens: 9000 };
      const record = {
        timestamp,
        type: "token_usage_record",
        payload: {
          model: "gpt-6-astra",
          response_id: "r1",
          usage,
          thread_token_usage: total,
        },
      };
      const count = {
        timestamp: "2026-11-28T20:47:46.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: usage, total_token_usage: total },
        },
      };
      const next = {
        ...record,
        payload: { model: "gpt-6-luna", response_id: 'r"2', usage },
      };
      const lines = [
        record,
        { type: "turn_context", payload: { model: "gpt-6-astra" } },
        count,
        count,
        // A compaction reports a smaller context without billing a call.
        {
          ...count,
          payload: {
            type: "token_count",
            info: { last_token_usage: { total_tokens: 500 } },
          },
        },
        next,
        next,
      ];
      await Bun.write(
        join(home, "sessions", "rollout-test.jsonl"),
        lines.map((line) => JSON.stringify(line)).join("\n"),
      );
      const calls = await readCalls(null, 35, undefined, {
        claude: [shellQuote(home)],
        codex: [shellQuote(home)],
      });
      const call = {
        harness: "codex" as const,
        at: Date.parse(timestamp),
        input: 100,
        cacheRead: 800,
        cacheWrite: 300,
        output: 40,
      };
      expect(calls).toEqual([
        { ...call, model: "gpt-6-astra" },
        { ...call, model: "gpt-6-luna" },
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("cut Claude Code's to a call per message, and read Codex's with its model", async () => {
    const home = await mkdtemp(join(tmpdir(), "usage-"));
    try {
      const project = join(home, ".claude", "projects", "-home-sample-x");
      await mkdir(join(project, SESSION, "subagents"), { recursive: true });
      await Bun.write(
        join(project, `${SESSION}.jsonl`),
        [
          JSON.stringify({ type: "user", message: { content: "Go" } }),
          claudeLine("msg_1", "2026-11-28T10:00:00.000Z", 50),
          // The message's next part repeats its usage, with the final count.
          claudeLine("msg_1", "2026-11-28T10:00:02.000Z", 60, "a: b"),
          claudeLine("msg_2", "2026-11-28T10:05:00.000Z", 70),
          // An API error's message.
          JSON.stringify({
            message: {
              model: "<synthetic>",
              id: "msg_3",
              role: "assistant",
              content: [],
              usage: { input_tokens: 0, output_tokens: 0 },
            },
            type: "assistant",
            timestamp: "2026-11-28T10:06:00.000Z",
          }),
          "",
        ].join("\n"),
      );
      await Bun.write(
        join(project, SESSION, "subagents", "agent-a1.jsonl"),
        `${claudeLine("msg_4", "2026-11-28T10:07:00.000Z", 80)}\n`,
      );
      // A routine's run, in the lean profile's folder.
      const routine = join(home, "routine-claude", "projects", "-run");
      await mkdir(routine, { recursive: true });
      await Bun.write(
        join(routine, `${THREAD}.jsonl`),
        `${claudeLine("msg_5", "2026-11-28T11:00:00.000Z", 90)}\n`,
      );
      const day = join(home, ".codex", "sessions", "2026", "11", "28");
      await mkdir(day, { recursive: true });
      const usage = {
        input_tokens: 22_239,
        cached_input_tokens: 20_000,
        cache_write_input_tokens: 2000,
        cache_write_tokens_details: {
          ttl_30m_tokens: 500,
          ttl_12h_tokens: 1500,
        },
        output_tokens: 244,
        reasoning_output_tokens: 0,
        total_tokens: 22_483,
      };
      await Bun.write(
        join(day, `rollout-2026-11-28T20-47-39-${THREAD}.jsonl`),
        [
          {
            timestamp: "2026-11-28T20:47:39.283Z",
            ordinal: 9,
            type: "turn_context",
            payload: { turn_id: THREAD, model: "gpt-6.2-sol", effort: "xhigh" },
          },
          {
            timestamp: "2026-11-28T20:47:45.216Z",
            ordinal: 22,
            // The nested type comes before the outer one.
            payload: {
              type: "token_count",
              info: {
                total_token_usage: { ...usage, input_tokens: 99_999 },
                last_token_usage: usage,
                model_context_window: 475_000,
              },
              // The script cuts these off before the line leaves the machine.
              rate_limits: { limit_id: "codex", primary: null },
            },
            type: "event_msg",
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
      );
      // A routine's run on Codex, in its lean profile's folder.
      const lean = join(home, "routine-codex", "sessions", "2026", "11", "28");
      await mkdir(lean, { recursive: true });
      await Bun.write(
        join(lean, `rollout-2026-11-28T21-00-00-${THREAD}.jsonl`),
        (
          await Bun.file(
            join(day, `rollout-2026-11-28T20-47-39-${THREAD}.jsonl`),
          ).text()
        ).replaceAll("2026-11-28T20:47", "2026-11-28T21:00"),
      );
      const calls = await readCalls(null, 35, undefined, {
        claude: [
          shellQuote(join(home, ".claude")),
          shellQuote(join(home, "routine-claude")),
        ],
        codex: [
          shellQuote(join(home, ".codex")),
          shellQuote(join(home, "routine-codex")),
        ],
      });
      const claude = {
        harness: "claude",
        model: "claude-opus-5-5",
        input: 2,
        cacheRead: 4000,
        cacheWrite: 300,
      };
      expect(calls).toEqual(
        expect.arrayContaining([
          {
            ...claude,
            at: Date.parse("2026-11-28T10:00:02.000Z"),
            output: 60,
          },
          {
            ...claude,
            at: Date.parse("2026-11-28T10:05:00.000Z"),
            output: 70,
          },
          // A subagent's calls count too.
          {
            ...claude,
            at: Date.parse("2026-11-28T10:07:00.000Z"),
            output: 80,
          },
          {
            ...claude,
            at: Date.parse("2026-11-28T11:00:00.000Z"),
            output: 90,
          },
          ...["2026-11-28T20:47:45.216Z", "2026-11-28T21:00:45.216Z"].map(
            (time) => ({
              harness: "codex",
              at: Date.parse(time),
              model: "gpt-6.2-sol",
              input: 239,
              cacheRead: 20_000,
              cacheWrite: 2000,
              output: 244,
            }),
          ),
        ]),
      );
      expect(calls).toHaveLength(6);
      // A machine without the folders has no calls.
      expect(
        await readCalls(null, 35, undefined, {
          claude: [shellQuote(join(home, "none"))],
          codex: [shellQuote(join(home, "none"))],
        }),
      ).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
