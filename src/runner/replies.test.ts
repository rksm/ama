import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeLines } from "../conversation/claude-writer.ts";
import { mergeMarkerText } from "../conversation/marker.ts";
import type { AgentRecord, AgentRequest } from "./record.ts";
import { newestReplies, requestText } from "./replies.ts";

const TRANSCRIPT = new URL("fixtures/replies/claude.jsonl", import.meta.url)
  .pathname;

const record = {
  conversation: {
    source: "ama:claude",
    agent: "claude",
    kind: "path",
    value: TRANSCRIPT,
    configDir: "",
  },
} as AgentRecord;

test("the replies of the newest turns come whole, and progress notes only while a turn has no reply", async () => {
  // The third turn still runs.
  expect(await newestReplies(record, 1)).toBe("Still looking.");
  const all =
    "The answer is 42.\n\n---\n\nSecond reply.\n\nWith two paragraphs.\n\n---\n\nStill looking.";
  expect(await newestReplies(record, 3)).toBe(all);
  expect(await newestReplies(record, 5)).toBe(all);
});

test("a turn whose prompt lies before the transcript's last 8 MB shows the replies after it", async () => {
  // As in a transcript full of screenshots: the prompt, a large tool
  // result, and a turn that a background task's notification started.
  const folder = mkdtempSync(join(tmpdir(), "ama-replies-"));
  const line = (e: object) => `${JSON.stringify(e)}\n`;
  const text = (uuid: string, said: string) =>
    line({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: said }],
        stop_reason: "end_turn",
      },
      uuid,
      timestamp: "2026-11-21T10:00:01.000Z",
    });
  const user = (uuid: string, content: unknown) =>
    line({
      type: "user",
      message: { role: "user", content },
      uuid,
      timestamp: "2026-11-21T10:00:00.000Z",
      origin: { kind: "human" },
    });
  const file = join(folder, "claude.jsonl");
  writeFileSync(
    file,
    user("u1", "Build the three designs.") +
      text("a1", "The builders run in the background.") +
      user("r1", [
        { type: "tool_result", tool_use_id: "t1", content: "x".repeat(8.1e6) },
      ]) +
      line({
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>b1</task-id>",
        },
        uuid: "n1",
        timestamp: "2026-11-21T10:05:00.000Z",
        origin: { kind: "task-notification" },
      }) +
      text("a2", "All three designs are built."),
  );
  const big = {
    conversation: { ...record.conversation, value: file },
  } as AgentRecord;
  expect(await newestReplies(big, 1)).toBe("All three designs are built.");
  rmSync(folder, { recursive: true });
});

test("a conversation by its ID comes from the config folder that the record names", async () => {
  const folder = mkdtempSync(join(tmpdir(), "ama-replies-"));
  const id = "46464646-4646-4646-8646-464646464646";
  mkdirSync(join(folder, "projects", "-work"), { recursive: true });
  cpSync(TRANSCRIPT, join(folder, "projects", "-work", `${id}.jsonl`));
  const byId = {
    conversation: {
      ...record.conversation,
      kind: "id",
      value: id,
      configDir: folder,
    },
  } as AgentRecord;
  expect(await newestReplies(byId, 1)).toBe("Still looking.");
  rmSync(folder, { recursive: true });
});

test("a merge as a prompt starts a turn of its own", async () => {
  const folder = mkdtempSync(join(tmpdir(), "ama-replies-"));
  const path = join(folder, "merge.jsonl");
  const merge = mergeMarkerText({
    id: "bm-00000000-0000-4000-8000-000000000000",
    way: "message",
    source: { agent: "b", name: "branch", harness: "claude", model: null },
    upto: 9,
  });
  const time = "2026-12-05T10:00:00.000Z";
  const item = { harness: "claude", model: "opus", time };
  const lines = claudeLines({
    items: [
      { ...item, kind: "prompt", text: "Name a color.", images: [] },
      { ...item, kind: "reply", text: "Teal.", final: true },
      {
        ...item,
        kind: "prompt",
        text: `${merge}\n\nWe found the leak.`,
        images: [],
      },
      { ...item, kind: "reply", text: "Noted.", final: true },
    ],
    marker: "",
    sessionId: "5e1f0a01-0000-4000-8000-000000000002",
    cwd: folder,
    time,
  });
  // Without the marker, which ends a written history.
  writeFileSync(path, `${lines.slice(0, -1).join("\n")}\n`);
  const merged = {
    conversation: { ...record.conversation, value: path },
  } as AgentRecord;
  expect(await newestReplies(merged, 2)).toBe("Teal.\n\n---\n\nNoted.");
  rmSync(folder, { recursive: true });
});

test("a turn without any reply shows the runner's notes since its prompt", async () => {
  const folder = mkdtempSync(join(tmpdir(), "ama-replies-"));
  const id = "47474747-4747-4747-8747-474747474747";
  const logs = join(
    folder,
    "antigravity-cli",
    "brain",
    id,
    ".system_generated",
    "logs",
  );
  mkdirSync(logs, { recursive: true });
  // agy wrote the prompt, and the failed model call only into its reply.
  const prompt = (step: number, text: string, time: string) =>
    JSON.stringify({
      step_index: step,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: time,
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    });
  const reply = JSON.stringify({
    step_index: 1,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: "2026-11-26T11:40:00Z",
    content: "pong",
  });
  writeFileSync(
    join(logs, "transcript_full.jsonl"),
    `${[prompt(0, "Say pong.", "2026-11-26T11:40:00Z"), reply, prompt(2, "Say pong again.", "2026-11-26T11:43:43Z")].join("\n")}\n`,
  );
  const failed = {
    conversation: {
      source: "ama:antigravity",
      agent: "antigravity",
      kind: "id",
      value: id,
      configDir: folder,
    },
    notes: [
      { at: Date.parse("2026-11-26T11:41:00Z"), text: "an older note" },
      {
        at: Date.parse("2026-11-26T11:43:44Z"),
        text: "agy: ⚠ request failed (code 401)",
      },
    ],
  } as AgentRecord;
  expect(await newestReplies(failed, 1)).toBe(
    "Note: agy: ⚠ request failed (code 401)",
  );
  expect(await newestReplies(failed, 2)).toBe(
    "pong\n\n---\n\nNote: agy: ⚠ request failed (code 401)",
  );
  rmSync(folder, { recursive: true });
});

test("a turn without any reply shows its newest error line, as after agy's last retry", async () => {
  const folder = mkdtempSync(join(tmpdir(), "ama-replies-"));
  const id = "48484848-4848-4848-8848-484848484848";
  const logs = join(folder, "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const step = (index: number, fields: object) =>
    JSON.stringify({
      step_index: index,
      status: "DONE",
      created_at: "2026-11-26T14:20:00Z",
      ...fields,
    });
  const failed = (index: number, attempt: number) =>
    step(index, {
      source: "SYSTEM",
      type: "ERROR_MESSAGE",
      error: `API error (attempt ${attempt}): request failed: timeout`,
    });
  writeFileSync(
    join(logs, "transcript_full.jsonl"),
    `${[
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nWrite the report.\n</USER_REQUEST>",
      }),
      failed(1, 1),
      failed(2, 2),
    ].join("\n")}\n`,
  );
  const record = {
    conversation: {
      source: "ama:antigravity",
      agent: "antigravity",
      kind: "id",
      value: id,
      configDir: folder,
    },
    notes: [],
  } as unknown as AgentRecord;
  expect(await newestReplies(record, 1)).toBe(
    "Error: API error (attempt 2): request failed: timeout",
  );
  // A progress note before the failure stays, and the error follows it.
  writeFileSync(
    join(logs, "transcript_full.jsonl"),
    `${[
      step(0, {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nWrite the report.\n</USER_REQUEST>",
      }),
      step(1, {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Waiting for the run.",
        tool_calls: [{ name: "run_command", args: {} }],
      }),
      failed(3, 1),
    ].join("\n")}\n`,
  );
  expect(await newestReplies(record, 1)).toBe(
    "Waiting for the run.\n\nError: API error (attempt 1): request failed: timeout",
  );
  // agy waits with a final reply and no call; a later error still shows,
  // and a reply after an error clears it.
  const reply = (index: number, text: string) =>
    step(index, { source: "MODEL", type: "PLANNER_RESPONSE", content: text });
  const prompt = step(0, {
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    content: "<USER_REQUEST>\nWrite the report.\n</USER_REQUEST>",
  });
  writeFileSync(
    join(logs, "transcript_full.jsonl"),
    `${[prompt, reply(1, "Waiting for the run."), failed(2, 1)].join("\n")}\n`,
  );
  expect(await newestReplies(record, 1)).toBe(
    "Waiting for the run.\n\nError: API error (attempt 1): request failed: timeout",
  );
  writeFileSync(
    join(logs, "transcript_full.jsonl"),
    `${[prompt, failed(1, 1), reply(2, "The report is done.")].join("\n")}\n`,
  );
  expect(await newestReplies(record, 1)).toBe("The report is done.");
  rmSync(folder, { recursive: true });
});

test("an agent without a transcript has no replies", async () => {
  const missing = {
    conversation: { ...record.conversation, value: "/nowhere/x.jsonl" },
  } as AgentRecord;
  expect(await newestReplies(missing, 1)).toBeNull();
  expect(await newestReplies({ conversation: null } as AgentRecord, 1)).toBe(
    null,
  );
});

test("a request lists its questions with the numbers that answer takes", () => {
  const request: AgentRequest = {
    id: "r1",
    kind: "choice",
    harnessId: "h1",
    endsAt: null,
    endsWithPrompt: false,
    question: {
      agent: "claude",
      tool: "AskUserQuestion",
      callId: "c1",
      questions: [
        {
          id: "q1",
          header: "Color",
          question: "Which color?",
          options: [
            { label: "Red", description: "warm", preview: "" },
            { label: "Blue", description: "", preview: "" },
          ],
          multiSelect: true,
          other: true,
        },
        {
          id: "q2",
          header: "",
          question: "Why?",
          options: [],
          multiSelect: false,
          other: false,
        },
      ],
    },
  };
  expect(
    requestText("a1", request),
  ).toBe(`The agent waits on a choice request (r1). Answer it with
ama agent answer a1 ANSWER..., one answer per question.

Question 1, Color:
Which color?
  1. Red: warm
  2. Blue
  Pick one or more, as "1,3".
  Or a text.

Question 2:
Why?
  A text.`);
});
