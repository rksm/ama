// POST /api/agents/<machine>/<pane>/answer {callId, answers}: answers the
// question that a blocked agent waits on (PendingQuestion in
// src/conversation/question.ts) with the keys of the agent's dialog.
// {callId, chat: true} picks the dialog's "Chat about this" instead, where
// it has one (offersChat).
//
// The page sends the answers as data, and this module owns the rest: it
// checks the body at this edge, refuses with 409 when the agent no longer
// waits on that call, and turns the answers into keys that it sends
// through Herdr. docs/questions.org holds the research on each dialog, and
// which parts the source of each agent confirms.
//
// A question comes from one of two places (waitingQuestion). A question
// tool's call in the transcript holds the questions, and answerSteps turns
// the answers into keys. Those keys assume a fresh dialog, as the agent
// opened it. If Robert moved its cursor in the terminal, they pick
// something else. So they pick by number where the dialog has numbers, and
// the page falls back to the terminal when the agent still waits after the
// answer. Any other dialog, such as a permission prompt or a folder trust
// check, is read from the screen (DIALOG). Its answer reads the screen
// before it moves the dialog's mark, and again before Enter (answerDialog).

import {
  claudePreviews,
  offersChat,
  type PendingQuestion,
  type Question,
} from "../conversation/question.ts";
import { readQuestion } from "../conversation/read.ts";
import {
  errorMessage,
  type HerdrAgent,
  readPane,
  type Target,
} from "../herdr/client.ts";
import { type ActionClient, findAgent, sendingTo } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import { programOf } from "./programs.ts";
import { type Dialog, readDialog } from "./screen.ts";
import type { Store } from "./state.ts";

/**
 * The tool of a question that is a dialog on the agent's screen, read by
 * readDialog in screen.ts, and not a tool's call in its transcript.
 */
export const DIALOG = "dialog";

/**
 * The question that a blocked agent waits on: the call of a question tool at
 * the end of its transcript, or else the dialog on its screen. The screen
 * read is ANSI, which sends the pane nothing (BRIEF.org, "Pane reads").
 */
export async function waitingQuestion(
  agent: HerdrAgent,
  target: Target,
): Promise<PendingQuestion | null> {
  const asked = await readQuestion(agent, target.ssh);
  const program = programOf(agent);
  // The fake harness runs only as a runner's agent, which has no screen.
  if (asked || !program || program === "fake") return asked;
  const dialog = readDialog(
    program,
    await readPane(target, agent.pane_id, "visible"),
  );
  return dialog && dialogQuestion(program, dialog, agent.state_change_seq);
}

/**
 * A dialog as a question with one pick and no free text. Its call ID names
 * the status count, as the store keeps a question only while that stays.
 */
export function dialogQuestion(
  program: PendingQuestion["agent"],
  dialog: Dialog,
  stateChangeSeq: number,
): PendingQuestion {
  return {
    agent: program,
    tool: DIALOG,
    callId: `dialog-${stateChangeSeq}`,
    questions: [
      {
        id: dialog.text,
        header: "",
        question: dialog.text,
        options: dialog.rows.map((label) => ({
          label,
          description: "",
          preview: "",
        })),
        multiSelect: false,
        other: false,
      },
    ],
  };
}

/**
 * The answer to one question: the indexes of the picked options, from 0,
 * and the free text of "Other", or "". A single-select question takes one
 * of the two, a multi-select question any of its options and the text.
 */
export interface Answer {
  picks: number[];
  text: string;
}

/**
 * One write to the agent's terminal: keys, or text that Herdr pastes. The
 * server sends the steps one by one, with STEP_PAUSE_MS between them.
 */
export type Step = { keys: string[] } | { text: string };

/**
 * Claude Code moves the focus between a dialog's rows and tabs in React
 * effects, after the handler of the key that moved it. A key that comes
 * before them can reach the old row. And it reads a run of digits in one
 * write, such as "13", as one key, which picks nothing. So each step is its
 * own write, after a pause. Herdr waits 300 ms between a prompt and its
 * Enter for the same kind of reason.
 */
export const STEP_PAUSE_MS = 200;
/** The longest free-text answer. The page's field is one line. */
const MAX_TEXT_LENGTH = 2_000;

/** Handles the route. The caller has checked the request's Host and Origin. */
export async function answerQuestion(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
): Promise<Response> {
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const body = await req.json().catch(() => undefined);
  const question = found.agent.question;
  if (typeof body?.callId !== "string") {
    return errorResponse(400, "callId must be the question's call ID");
  }
  // The store holds a question only while the agent is blocked on it. A
  // runner's request goes to its runner (requests.ts).
  if (!question || "kind" in question || question.callId !== body.callId) {
    return errorResponse(409, "the agent no longer waits on this question");
  }
  // Over SSH, each step takes a round trip, and many can outlast Bun's
  // 10 s limit for a request without traffic.
  server.timeout(req, 0);
  let steps: Step[];
  if (body.chat === true) {
    if (!offersChat(question)) {
      return errorResponse(400, "this question offers no chat");
    }
    steps = chatSteps(question);
  } else {
    const answers = readAnswers(question, body.answers);
    if (typeof answers === "string") return errorResponse(400, answers);
    if (question.tool === DIALOG) {
      const pick = answers[0]?.picks[0] ?? 0;
      return sendingTo(found.target, path.pane, () =>
        answerDialog(client, found.target, path.pane, question, pick),
      );
    }
    steps = answerSteps(question, answers);
  }
  return sendingTo(found.target, path.pane, async () => {
    try {
      for (const [i, step] of steps.entries()) {
        if (i > 0) await Bun.sleep(STEP_PAUSE_MS);
        if ("text" in step)
          await client.pasteText(found.target, path.pane, step.text);
        else await client.sendKeys(found.target, path.pane, step.keys);
      }
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
    return Response.json({ ok: true });
  });
}

/**
 * Picks row `pick` of the dialog on the agent's screen: moves the mark there
 * with Down or Up, and sends Enter once the screen marks it. Each read checks
 * that the screen still shows the dialog of the question, so a dialog that
 * changed, or a mark that Robert moved in the terminal meanwhile, gets no
 * Enter. All three programs move the mark with the arrows. Claude's trust
 * check and Pi's rows have no numbers, so the arrows serve every dialog.
 */
export async function answerDialog(
  client: Pick<ActionClient, "readPane" | "sendKeys">,
  target: Target,
  pane: string,
  question: PendingQuestion,
  pick: number,
): Promise<Response> {
  const asked = question.questions[0];
  async function read(): Promise<Dialog | null> {
    const ansi = await client.readPane(target, pane, "visible");
    const dialog = readDialog(question.agent, ansi);
    return dialog && asked && sameDialog(dialog, asked) ? dialog : null;
  }
  try {
    const dialog = await read();
    if (!dialog) {
      return errorResponse(
        409,
        "the agent shows another dialog now; answer it in the terminal",
      );
    }
    const moves = pick - dialog.selected;
    for (let i = 0; i < Math.abs(moves); i++) {
      await client.sendKeys(target, pane, [moves > 0 ? "down" : "up"]);
      await Bun.sleep(STEP_PAUSE_MS);
    }
    if (moves !== 0 && (await read())?.selected !== pick) {
      return errorResponse(
        409,
        "the dialog does not mark the picked row after the moves, so nothing was picked; answer it in the terminal",
      );
    }
    await client.sendKeys(target, pane, ["enter"]);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  return Response.json({ ok: true });
}

/**
 * Whether the dialog is the one that the question shows. The comparison
 * leaves out spaces and line breaks, which move when the pane's width
 * changes, and digits, which change in a countdown that Claude shows in some
 * prompts: "Claude Code will automatically block this request in 1:21".
 */
function sameDialog(dialog: Dialog, asked: Question): boolean {
  const shape = (text: string, rows: string[]) =>
    [text, ...rows].map((s) => s.replace(/[\s\d]/g, "")).join("\n");
  return (
    shape(dialog.text, dialog.rows) ===
    shape(
      asked.question,
      asked.options.map((o) => o.label),
    )
  );
}

/** The answers, one per question, or what is wrong with them. */
export function readAnswers(
  question: PendingQuestion,
  value: unknown,
): Answer[] | string {
  const { questions } = question;
  if (!Array.isArray(value) || value.length !== questions.length) {
    return `answers must hold one answer per question, ${questions.length}`;
  }
  const answers: Answer[] = [];
  for (const [i, q] of questions.entries()) {
    const answer = value[i];
    const error = answerError(q, answer);
    if (error) return `answer ${i + 1}: ${error}`;
    answers.push({ picks: answer.picks, text: answer.text });
  }
  return answers;
}

/** What is wrong with an answer to the question, or "" when it fits. */
function answerError(q: Question, answer: unknown): string {
  const { picks, text } = (answer ?? {}) as Record<string, unknown>;
  if (
    !Array.isArray(picks) ||
    !picks.every((p) => Number.isInteger(p) && p >= 0 && p < q.options.length)
  ) {
    return `picks must be option indexes from 0 to ${q.options.length - 1}`;
  }
  if (new Set(picks).size !== picks.length) return "picks must differ";
  if (typeof text !== "string" || text !== text.trim()) {
    return "text must be a string without spaces at its ends";
  }
  if (
    text.length > MAX_TEXT_LENGTH ||
    // The text goes out as a paste. An escape could end the paste and send
    // keys, and where the app takes no pastes, a line break acts as Enter.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds control characters
    /[\x00-\x1f\x7f-\x9f]/.test(text)
  ) {
    return `text must be one line of at most ${MAX_TEXT_LENGTH} characters`;
  }
  if (text && !q.other) return "this question takes no text";
  const given = picks.length + (text ? 1 : 0);
  if (given === 0) return "pick an option or give a text";
  if (!q.multiSelect && given > 1) return "pick one option or give a text";
  return "";
}

/**
 * The keys of "Chat about this" in Claude Code's dialog of a question, for
 * a fresh dialog: Claude Code 2.1.326 takes back the question, with no
 * answers, and tells Claude to ask what Robert wants to clarify. The row
 * comes after "Other" and has the number after its number, which picks it
 * at once. In the preview layout, it has no number and comes after the last
 * option: that option's number moves the cursor there, Down moves on to the
 * row, and Enter picks it.
 */
export function chatSteps(question: PendingQuestion): Step[] {
  const first = question.questions[0];
  const count = first?.options.length ?? 0;
  if (first && claudePreviews(first)) {
    return [{ keys: [String(count)] }, { keys: ["down"] }, { keys: ["enter"] }];
  }
  return [{ keys: [String(count + 2)] }];
}

/**
 * The keys that answer the agent's dialog, from its first question to its
 * submit, for a fresh dialog. They never hold Esc, which drops the question
 * in every agent. docs/questions.org says where each sequence comes from.
 */
export function answerSteps(
  question: PendingQuestion,
  answers: Answer[],
): Step[] {
  const steps: Step[] = [];
  const keys = (...names: string[]) => steps.push({ keys: names });
  const paste = (text: string) => steps.push({ text });
  /**
   * The number of an option, from 1. The tools ask for at most 4 options,
   * and question.ts takes async questions with at most 9.
   */
  const number = (index: number) => String(index + 1);
  const { questions } = question;

  if (question.agent === "claude") {
    // Claude Code 2.1.318. A number picks an option and moves on to the
    // next question. The number after the options goes to the "Other"
    // field, and Enter there takes its text. In the preview layout, a
    // number only moves the cursor, and Enter picks. In a multi-select
    // question, a number toggles its option, a paste goes to the "Other"
    // field, Tab from there goes to the Next row, and Tab from an option
    // goes to the next question. Several questions, or a multi-select one,
    // end on a review tab, where Enter submits.
    for (const [i, q] of questions.entries()) {
      const { picks, text } = answers[i] as Answer;
      if (q.multiSelect) {
        for (const p of picks) keys(number(p));
        if (text) {
          paste(text);
          keys("tab");
          keys("enter");
        } else keys("tab");
      } else if (text) {
        keys(number(q.options.length));
        paste(text);
        keys("enter");
      } else {
        keys(number(picks[0] as number));
        if (claudePreviews(q)) keys("enter");
      }
    }
    if (questions.length > 1 || questions[0]?.multiSelect) keys("enter");
  } else if (question.tool === "request_user_input_async") {
    // Codex 0.167 lists its async questions under the prompt box, closed,
    // and Shift+Left opens them on the first one. A number picks an option
    // and sends it as the answer, and the next question shows. A paste goes
    // to the free-text field, with or without options, and Enter sends it.
    keys("shift+left");
    for (const { picks, text } of answers) {
      if (text) {
        paste(text);
        keys("enter");
      } else keys(number(picks[0] as number));
    }
  } else if (question.agent === "codex") {
    // Codex 0.166. A number picks an option and moves on, and on the last
    // question it submits. Free text is a note on "None of the above", the
    // row after the options: from the first option, which each question
    // starts on, k wraps around to it. A paste there goes to the note, and
    // Enter takes it and moves on.
    for (const { picks, text } of answers) {
      if (text) {
        keys("k");
        paste(text);
        keys("enter");
      } else keys(number(picks[0] as number));
    }
  } else {
    // Pi's questionnaire has no numbers. A question starts on its first
    // option, Down moves one row, and Enter picks the row. "Type
    // something." is the row after the options, and Enter on it opens a
    // text field. Several questions end on a Submit tab. Pi splits one
    // write into its keys, so the moves and Enter go out together.
    for (const [i, q] of questions.entries()) {
      const { picks, text } = answers[i] as Answer;
      const row = text ? q.options.length : (picks[0] as number);
      keys(...Array(row).fill("down"), "enter");
      if (text) {
        paste(text);
        keys("enter");
      }
    }
    if (questions.length > 1) keys("enter");
  }
  return steps;
}
