import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  offersChat,
  type PendingQuestion,
  type Question,
} from "../conversation/question.ts";
import type { Target } from "../herdr/client.ts";
import {
  type Answer,
  answerDialog,
  answerSteps,
  chatSteps,
  dialogQuestion,
  readAnswers,
} from "./answer.ts";
import type { Program } from "./programs.ts";
import { type Dialog, readDialog } from "./screen.ts";

/** A question with options A, B, and C, and "Other". */
function question(patch: Partial<Question> = {}): Question {
  return {
    id: "q",
    header: "Pick",
    question: "Which one?",
    options: ["A", "B", "C"].map((label) => ({
      label,
      description: "",
      preview: "",
    })),
    multiSelect: false,
    other: true,
    ...patch,
  };
}

/** Each agent's tool that waits for the answer. */
const TOOLS = {
  claude: "AskUserQuestion",
  codex: "request_user_input",
  pi: "questionnaire",
};

const asked = (
  agent: PendingQuestion["agent"],
  ...questions: Question[]
): PendingQuestion => ({
  agent,
  tool: TOOLS[agent],
  callId: "call-1",
  questions,
});

const pick = (...picks: number[]): Answer => ({ picks, text: "" });
const write = (text: string): Answer => ({ picks: [], text });

test("an answer needs one pick or a text per single-select question", () => {
  const one = asked("codex", question());
  expect(readAnswers(one, [pick(2)])).toEqual([pick(2)]);
  expect(readAnswers(one, [write("D, please")])).toEqual([write("D, please")]);
  for (const bad of [
    undefined,
    [],
    [pick(0), pick(1)], // one answer too many
    [pick()],
    [pick(0, 1)],
    [{ picks: [0], text: "and D" }],
    [pick(3)],
    [pick(-1)],
    [pick(1.5)],
    [{ picks: ["0"], text: "" }],
    [{ picks: [0] }],
    [write(" D")],
    [write("D\r")], // a key at the end of the paste
    [write("\u001b[201~D")], // ends the paste
    [write("x".repeat(2_001))],
  ]) {
    expect(typeof readAnswers(one, bad)).toBe("string");
  }
  const closed = asked("pi", question({ other: false }));
  expect(readAnswers(closed, [write("D")])).toBe(
    "answer 1: this question takes no text",
  );
});

test("a multi-select answer takes several picks and a text", () => {
  const several = asked("claude", question({ multiSelect: true }));
  const answer = { picks: [2, 0], text: "and D" };
  expect(readAnswers(several, [answer])).toEqual([answer]);
  expect(typeof readAnswers(several, [pick(1, 1)])).toBe("string");
  expect(typeof readAnswers(several, [pick()])).toBe("string");
});

test("Pi moves down to the option and picks it, and submits several answers on its Submit tab", () => {
  expect(answerSteps(asked("pi", question()), [pick(0)])).toEqual([
    { keys: ["enter"] },
  ]);
  expect(
    answerSteps(asked("pi", question(), question()), [pick(2), write("D")]),
  ).toEqual([
    { keys: ["down", "down", "enter"] },
    // "Type something." comes after the three options.
    { keys: ["down", "down", "down", "enter"] },
    { text: "D" },
    { keys: ["enter"] },
    { keys: ["enter"] },
  ]);
});

test("Claude picks by number, and submits several questions on its review tab", () => {
  // One single-select question: the number answers and submits.
  expect(answerSteps(asked("claude", question()), [pick(1)])).toEqual([
    { keys: ["2"] },
  ]);
  const several = asked("claude", question(), question());
  expect(answerSteps(several, [pick(2), write("D")])).toEqual([
    { keys: ["3"] },
    // "Other" is the number after the options.
    { keys: ["4"] },
    { text: "D" },
    { keys: ["enter"] },
    { keys: ["enter"] },
  ]);
});

test("Claude toggles a multi-select question's options, and goes on with Tab", () => {
  const several = question({ multiSelect: true });
  expect(
    answerSteps(asked("claude", several, several), [
      pick(0, 2),
      { picks: [1], text: "D" },
    ]),
  ).toEqual([
    // Each number is its own write: Claude reads "13" as one key.
    { keys: ["1"] },
    { keys: ["3"] },
    { keys: ["tab"] },
    { keys: ["2"] },
    // The paste goes to "Other", and Tab from there to the Next row.
    { text: "D" },
    { keys: ["tab"] },
    { keys: ["enter"] },
    { keys: ["enter"] },
  ]);
  // A multi-select question alone also ends on the review tab.
  expect(answerSteps(asked("claude", several), [pick(1)])).toEqual([
    { keys: ["2"] },
    { keys: ["tab"] },
    { keys: ["enter"] },
  ]);
});

test("in Claude's preview layout, a number moves the cursor and Enter picks", () => {
  const previews = question({
    options: [
      { label: "A", description: "", preview: "a()" },
      { label: "B", description: "", preview: "" },
    ],
    other: false,
  });
  expect(answerSteps(asked("claude", previews), [pick(0)])).toEqual([
    { keys: ["1"] },
    { keys: ["enter"] },
  ]);
});

test("Claude's chat row has the number after Other's, and in the preview layout comes after the last option", () => {
  // Options 1 to 3, Other 4, chat 5.
  expect(chatSteps(asked("claude", question(), question()))).toEqual([
    { keys: ["5"] },
  ]);
  const previews = question({
    options: [
      { label: "A", description: "", preview: "a()" },
      { label: "B", description: "", preview: "" },
    ],
    other: false,
  });
  expect(chatSteps(asked("claude", previews))).toEqual([
    { keys: ["2"] },
    { keys: ["down"] },
    { keys: ["enter"] },
  ]);
  expect(offersChat(asked("claude", question()))).toBe(true);
  for (const agent of ["codex", "pi"] as const) {
    expect(offersChat(asked(agent, question()))).toBe(false);
  }
  const dialog: Dialog = { text: "Trust?", rows: ["Yes", "No"], selected: 0 };
  expect(offersChat(dialogQuestion("claude", dialog, 1))).toBe(false);
});

test("Codex picks by number, and takes a text as a note on its last row", () => {
  expect(
    answerSteps(asked("codex", question(), question()), [write("D"), pick(1)]),
  ).toEqual([
    { keys: ["k"] },
    { text: "D" },
    { keys: ["enter"] },
    // The last number submits.
    { keys: ["2"] },
  ]);
});

test("Codex opens its async questions, picks by number, and sends a text with Enter", () => {
  const freeText = question({ options: [] });
  const both = {
    ...asked("codex", question(), freeText),
    tool: "request_user_input_async",
  };
  expect(readAnswers(both, [pick(1), write("8080")])).toEqual([
    pick(1),
    write("8080"),
  ]);
  expect(readAnswers(both, [pick(1), pick(0)])).toBe(
    "answer 2: picks must be option indexes from 0 to -1",
  );
  expect(answerSteps(both, [pick(1), write("8080")])).toEqual([
    { keys: ["shift+left"] },
    // Each answer goes out at once, and the next question shows.
    { keys: ["2"] },
    { text: "8080" },
    { keys: ["enter"] },
  ]);
  // A text for a question with options goes to its free-text field too.
  expect(answerSteps(both, [write("D"), write("8080")])).toEqual([
    { keys: ["shift+left"] },
    { text: "D" },
    { keys: ["enter"] },
    { text: "8080" },
    { keys: ["enter"] },
  ]);
});

/** A screen from the live tests, as in screen.test.ts. */
function fixture(name: string): string {
  return readFileSync(
    join(import.meta.dir, "fixtures/screens", `${name}.ansi`),
    "utf8",
  );
}

const local: Target = { id: "local", label: "storm", ssh: null };

/** The question of the dialog on a screen, which starts with its program. */
function dialogOf(screen: string, program: Program): PendingQuestion {
  return dialogQuestion(program, readDialog(program, screen) as Dialog, 3);
}

/**
 * An agent that shows fixture `start`. The nth key turns its screen into
 * `screens[n]`, or keeps it without one.
 */
function showing(start: string, screens: (string | undefined)[] = []) {
  let screen = fixture(start);
  const keys: string[] = [];
  const client = {
    async readPane() {
      return screen;
    },
    async sendKeys(_target: Target, _pane: string, sent: string[]) {
      keys.push(...sent);
      const next = screens[keys.length - 1];
      if (next) screen = fixture(next);
    },
  };
  return { client, keys };
}

async function answer(
  start: string,
  pick: number,
  screens: (string | undefined)[] = [],
  question = dialogOf(fixture(start), start.split("-")[0] as Program),
) {
  const { client, keys } = showing(start, screens);
  const res = await answerDialog(client, local, "w1:p1", question, pick);
  return { status: res.status, keys };
}

test("a dialog's answer moves the mark to the pick, then sends Enter", async () => {
  expect(
    await answer("claude-permission-bash", 2, [
      undefined,
      "claude-permission-bash-3",
    ]),
  ).toEqual({ status: 200, keys: ["down", "down", "enter"] });
  expect(await answer("codex-approval-2", 0, ["codex-approval"])).toEqual({
    status: 200,
    keys: ["up", "enter"],
  });
  // The marked row takes Enter alone.
  expect(await answer("claude-trust", 0)).toEqual({
    status: 200,
    keys: ["enter"],
  });
});

test("a dialog's answer sends no Enter when the screen shows another dialog or mark", async () => {
  // Another dialog, and the same trust prompt for another folder.
  const trust = dialogOf(fixture("claude-trust"), "claude");
  expect(await answer("claude-permission-bash", 0, [], trust)).toEqual({
    status: 409,
    keys: [],
  });
  const piTrust = dialogOf(fixture("pi-trust-3"), "pi");
  expect(await answer("pi-trust", 2, [], piTrust)).toEqual({
    status: 409,
    keys: [],
  });
  // The mark stays on the first row, as if the keys went elsewhere.
  expect(await answer("claude-permission-bash", 2)).toEqual({
    status: 409,
    keys: ["down", "down"],
  });
});

test("a countdown in a dialog does not make it another one", async () => {
  const at = (time: string) =>
    fixture("claude-permission-bash").replace(
      "in working directory",
      `in ${time}`,
    );
  const asked = dialogOf(at("1:21"), "claude");
  const { client, keys } = showing("claude-permission-bash");
  client.readPane = async () => at("0:59");
  const res = await answerDialog(client, local, "w1:p1", asked, 0);
  expect([res.status, keys]).toEqual([200, ["enter"]]);
});
