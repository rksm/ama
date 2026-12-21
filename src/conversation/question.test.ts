import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Item } from "./entries.ts";
import {
  fieldError,
  type PendingQuestion,
  pendingQuestion,
} from "./question.ts";
import { parseLines } from "./read.ts";

// Each invented transcript holds a waiting question, then its answer, then a
// question call whose input does not fit.
function lines(format: string): string[] {
  const file = join(import.meta.dir, "fixtures", format, "question.jsonl");
  return readFileSync(file, "utf8").trim().split("\n");
}

/** The question of the transcript's first n lines. */
const questionAt = (format: string, n: number, all = lines(format)) =>
  pendingQuestion(format, parseLines(all.slice(0, n).join("\n"), format));

test("Claude waits on its AskUserQuestion call until the result", () => {
  // After the call come a hook's note and a bookkeeping line.
  expect(questionAt("claude", 5)).toEqual({
    agent: "claude",
    callId: "toolu_demo_ask",
    tool: "AskUserQuestion",
    questions: [
      {
        id: "Which auth method should the API use?",
        header: "Auth",
        question: "Which auth method should the API use?",
        options: [
          {
            label: "JWT tokens",
            description: "Stateless, works across services.",
            preview: "",
          },
          {
            label: "Session cookies",
            description: "Simple, needs a session store.",
            preview: "```ts\napp.use(session({ store }));\n```",
          },
        ],
        multiSelect: false,
        // Claude shows a question with a preview without "Other".
        other: false,
      },
      {
        id: "Which endpoints need a login?",
        header: "Endpoints",
        question: "Which endpoints need a login?",
        options: [
          { label: "/orders", description: "The order history.", preview: "" },
          { label: "/admin", description: "The admin tools.", preview: "" },
        ],
        multiSelect: true,
        other: true,
      },
    ],
  });
  expect(questionAt("claude", 6)).toBeNull(); // answered
  expect(questionAt("claude", 7)).toBeNull(); // an option without a label
});

test("Codex waits on its request_user_input call until the output, in both rollout shapes", () => {
  const question: PendingQuestion = {
    agent: "codex",
    callId: "call_demo_ask",
    tool: "request_user_input",
    questions: [
      {
        id: "auth_method",
        header: "Auth",
        question: "Which auth method should the API use?",
        options: [
          {
            label: "JWT tokens (Recommended)",
            description: "Stateless, works across services.",
            preview: "",
          },
          {
            label: "Session cookies",
            description: "Simple, needs a session store.",
            preview: "",
          },
        ],
        multiSelect: false,
        other: true,
      },
    ],
  };
  // Without the ordinal, the lines read as a legacy rollout.
  const legacy = lines("codex").map((line) => {
    const { ordinal: _, ...rest } = JSON.parse(line);
    return JSON.stringify(rest);
  });
  for (const all of [lines("codex"), legacy]) {
    expect(questionAt("codex", 3, all)).toEqual(question);
    expect(questionAt("codex", 4, all)).toBeNull(); // answered
    expect(questionAt("codex", 5, all)).toBeNull(); // options that are no list
  }
});

test("Codex's async questions wait, while the agent works, until their answers or the turn's end", () => {
  const all = readFileSync(
    join(import.meta.dir, "fixtures", "codex", "async-question.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n");
  const read = (lines: (string | undefined)[]) =>
    pendingQuestion("codex", parseLines(lines.join("\n"), "codex"));
  const id = (i: number) =>
    JSON.stringify(["request_user_input_async", "call_demo_async", i]);
  const auth = {
    id: "Which auth method should the API use?",
    header: "",
    question: "Which auth method should the API use?",
    options: [
      { label: "JWT tokens", description: "", preview: "" },
      { label: "Session cookies", description: "", preview: "" },
    ],
    multiSelect: false,
    other: true,
  };
  const port = {
    ...auth,
    id: "Which port should it listen on?",
    question: "Which port should it listen on?",
    options: [],
  };
  const both: PendingQuestion = {
    agent: "codex",
    tool: "request_user_input_async",
    callId: id(0),
    questions: [auth, port],
  };
  expect(read(all.slice(0, 3))).toEqual(both);
  // A progress note and the call's output do not end them.
  expect(read(all.slice(0, 5))).toEqual(both);
  expect(read(all.slice(0, 6))).toEqual({
    ...both,
    callId: id(1),
    questions: [port],
  });
  expect(read(all.slice(0, 7))).toBeNull(); // both answered
  // The final reply ends the turn, and a prompt may start a new one.
  expect(read([...all.slice(0, 5), all[7]])).toBeNull();
  expect(read([...all.slice(0, 5), all[0]])).toBeNull();

  // A question with more options than digits gives no form, and drops the
  // others: its keys would answer them.
  const many = JSON.parse(all[2] as string);
  many.payload.item.questions[1].options = "123456789X".split("");
  expect(read([all[0], JSON.stringify(many)])).toBeNull();
});

test("Pi waits on its questionnaire call until the result", () => {
  // After the call comes an extension's state line.
  expect(questionAt("pi", 4)).toEqual({
    agent: "pi",
    callId: "toolu_demo_ask",
    tool: "questionnaire",
    questions: [
      {
        id: "scope",
        header: "Scope",
        question: "Which parts should change?",
        options: [
          {
            label: "The API",
            description: "Server routes only.",
            preview: "",
          },
          { label: "The UI", description: "", preview: "" },
        ],
        multiSelect: false,
        other: true,
      },
      {
        id: "due",
        header: "",
        question: "When is it due?",
        options: [
          { label: "Today", description: "", preview: "" },
          { label: "This week", description: "", preview: "" },
        ],
        multiSelect: false,
        other: false,
      },
    ],
  });
  expect(questionAt("pi", 5)).toBeNull(); // answered
  expect(questionAt("pi", 6)).toBeNull(); // a prompt that is no text
});

test("other calls and their results may follow a waiting question; its result, a reply, a prompt, or a divider ends it", () => {
  const time = null;
  const ask: Item = {
    kind: "call",
    id: "toolu_1",
    tool: "AskUserQuestion",
    title: "",
    input: JSON.stringify({
      questions: [
        {
          question: "Ship it?",
          header: "Ship",
          options: [{ label: "Yes", description: "Merge now." }],
        },
      ],
    }),
    time,
  };
  const result = (id: string): Item => ({
    kind: "result",
    id,
    output: "",
    error: false,
    diff: null,
    images: [],
    time,
  });
  // Claude ran a Read made next to the question and wrote its result first.
  const meanwhile: Item[] = [
    { kind: "call", id: "toolu_2", tool: "Read", title: "", input: "", time },
    { kind: "context", label: "hook success", text: "", time },
    result("toolu_2"),
    { kind: "thinking", text: "Wait for the answer.", time },
  ];
  expect(
    pendingQuestion("claude", [ask, ...meanwhile])?.questions[0]?.question,
  ).toBe("Ship it?");
  for (const after of [
    result("toolu_1"),
    { kind: "reply", text: "Never mind.", final: true, time },
    { kind: "prompt", text: "Yes.", absorbed: false, images: [], time },
    { kind: "divider", label: "Interrupted", text: "", time },
  ] satisfies Item[]) {
    expect(pendingQuestion("claude", [ask, after])).toBeNull();
  }
  // Another agent's tool asks nothing, and Grok has no question tool here.
  expect(pendingQuestion("codex", [ask])).toBeNull();
  expect(pendingQuestion("grok", [ask])).toBeNull();
});

test("a field's answer fits its type, and only an optional field may stay empty", () => {
  const empty = { picks: [], text: " " };
  expect(fieldError({ type: "text", required: true }, empty)).toBe(
    "This field needs an answer.",
  );
  expect(fieldError({ type: "choice", required: false }, empty)).toBeNull();
  const number = { type: "number", required: true } as const;
  expect(fieldError(number, { picks: [], text: "2.5" })).toBeNull();
  expect(fieldError(number, { picks: [], text: "two" })).toBe("Type a number.");
});
