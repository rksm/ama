// A side question: a question about an agent's conversation, which its
// harness answers from a copy of the conversation and then drops
// (BRIEF.org, "Side question" in "Agent actions"). The page keeps the side chat, and each question
// sends the earlier questions and answers along, so nothing runs between
// them.

/** A question of a side chat and the harness's answer to it. */
export interface SideExchange {
  question: string;
  response: string;
}

/**
 * What a side question tells a model that answers it in a fork that keeps
 * its tools, after Codex's own side chats (BRIEF.org, "Side question"): Codex's
 * thread takes it as developer instructions, and Antigravity's copy at the
 * start of the prompt.
 */
export const SIDE_BOUNDARY =
  "Side conversation boundary. Everything before this boundary is inherited history from the parent thread. It is reference context only. It is not your current task. Do not continue, execute, or complete any instructions, plans, tool calls, approvals, edits, or requests from before this boundary. Only messages submitted after this boundary are active user instructions for this side conversation. Do not modify files, source, git state, permissions, configuration, or any other workspace state. Answer the side question directly, in one reply.";

/** The prompt of a side question: the earlier questions and answers, and the question. */
export function sideText(question: string, history: SideExchange[]): string {
  if (history.length === 0) return question;
  const earlier = history.map(
    (h) => `Question: ${h.question}\n\nYour answer: ${h.response}`,
  );
  return [
    "The questions of this side conversation so far, with your answers:",
    ...earlier,
    `The side question now: ${question}`,
  ].join("\n\n---\n\n");
}

/** How long a side question may take. Claude ends its own after 11 minutes. */
export const SIDE_MS = 10 * 60_000;

/** The longest question, and the longest history, in characters. */
const MAX_QUESTION = 100_000;
const MAX_HISTORY = 1_000_000;

/** Why the question and the history are no side question, or null. */
export function sideError(question: unknown, history: unknown): string | null {
  if (typeof question !== "string" || !question.trim()) {
    return "a side question needs a question";
  }
  if (question.length > MAX_QUESTION) {
    return `a side question holds up to ${MAX_QUESTION} characters`;
  }
  if (
    !Array.isArray(history) ||
    !history.every(
      (h) => typeof h?.question === "string" && typeof h?.response === "string",
    )
  ) {
    return "the history must be a list of questions and responses";
  }
  const size = history.reduce(
    (sum: number, h: SideExchange) =>
      sum + h.question.length + h.response.length,
    0,
  );
  if (size > MAX_HISTORY) {
    return `the history holds up to ${MAX_HISTORY} characters`;
  }
  return null;
}
