// What a prompt of the transcript holds and whose it is: the one rule behind
// the head of a prompt's block on the conversation page
// (src/page/conversation.ts) and the lines of the conversation's outline
// (src/conversation/outline.ts).

import {
  isNotice,
  type ReadMessage,
  readAgentMessages,
} from "./agent-messages.ts";
import { stripPolicyUpdate } from "./policy.ts";
import { readFiredPrompt, splitFiredPrompts } from "./waits.ts";

/**
 * Whose a prompt is, as its block's head names it: Robert's ("you"), one
 * agent's message or several agents', a fired wait's, or a notice of ama's.
 */
export type PromptWho = "you" | "agent" | "agents" | "wait" | "ama";

/**
 * The parts of a prompt. A batch holds Robert's text, then agents'
 * messages, then fired waits' prompts (src/runner/queue.ts), each part maybe
 * empty.
 */
export type PromptParts = {
  who: PromptWho;
  /** Robert's own text, or a notice's whole text. */
  mine: string;
  /** The agents' messages, or null without one. */
  messages: ReadMessage[] | null;
  /** The fired waits' prompts as sent, or "" without one. */
  fired: string;
  /** The first fired wait, read. */
  wake: ReturnType<typeof readFiredPrompt>;
  /** The prompt is a notice of messages that wait (noticeText). */
  notice: boolean;
  /** Live policy update prepended to this prompt, or null. */
  policyNotice: string | null;
};

/** The parts of the prompt `text`, as the page gets it: trimmed. */
export function readPrompt(text: string): PromptParts {
  const { notice: policyNotice, rest: body } = stripPolicyUpdate(text);
  const { mine: rest, fired } = splitFiredPrompts(body);
  const read = readAgentMessages(rest);
  const mine = read ? read.mine : rest;
  const wake = readFiredPrompt(fired);
  const notice = !fired && isNotice(body);
  const who =
    wake && !mine
      ? "wait"
      : notice
        ? "ama"
        : read && !mine
          ? read.messages.length === 1
            ? "agent"
            : "agents"
          : "you";
  return {
    who,
    mine,
    messages: read?.messages ?? null,
    fired,
    wake,
    notice,
    policyNotice,
  };
}

/** How long a prompt's line in the outline gets. */
const LINE_CHARS = 160;

/**
 * A prompt as one line of the outline: whose it is, and the first line of
 * Robert's own text or of a notice, of the first agent's message after its
 * sender, or of the text that the agent gave its wait (why it fired, for a
 * wait without text).
 */
export function promptLine(text: string): { who: PromptWho; text: string } {
  const { who, mine, messages, wake } = readPrompt(text);
  const message = messages?.[0];
  const shown =
    who === "wait"
      ? firstLine(wake?.text ?? "") || (wake?.why ?? "")
      : (who === "agent" || who === "agents") && message
        ? `${message.from}: ${firstLine(message.text)}`
        : firstLine(mine);
  return {
    who,
    text:
      shown.length <= LINE_CHARS ? shown : `${shown.slice(0, LINE_CHARS - 1)}…`,
  };
}

/** The first line of `text` that holds more than spaces. */
function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.trim() ?? "";
}
