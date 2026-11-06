// POST /api/agents/<machine>/<pane>/answer {callId, answers}: answers the
// choice question that a blocked agent waits on (PendingQuestion in
// src/conversation/question.ts) with the keys of the agent's dialog.
//
// The page sends the answers as data, and this module owns the rest: it
// checks the body at this edge, refuses with 409 when the agent no longer
// waits on that call, and turns the answers into keys (answerSteps) that it
// sends through Herdr. docs/questions.org holds the research on each
// dialog, and which parts the source of each agent confirms.
//
// Keys assume the dialog's state: a fresh dialog, as the agent opened it. If
// Robert moved its cursor in the terminal, they pick something else. So the
// keys pick by number where the dialog has numbers, and the page falls back
// to the terminal when the agent still waits after the answer.

import {
  claudePreviews,
  type PendingQuestion,
  type Question,
} from "../conversation/question.ts";
import { errorMessage, type Target } from "../herdr/client.ts";
import { type ActionClient, findAgent, sendingTo } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { Store } from "./state.ts";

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
  // The store holds a question only while the agent is blocked on it.
  if (!question || question.callId !== body.callId) {
    return errorResponse(409, "the agent no longer waits on this question");
  }
  const answers = readAnswers(question, body.answers);
  if (typeof answers === "string") return errorResponse(400, answers);

  // Over SSH, each step takes a round trip, and many can outlast Bun's
  // 10 s limit for a request without traffic.
  server.timeout(req, 0);
  return sendingTo(found.target, path.pane, async () => {
    try {
      for (const [i, step] of answerSteps(question, answers).entries()) {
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
