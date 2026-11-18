import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
