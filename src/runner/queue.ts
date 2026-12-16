// What the runner sends of its queue when a turn ends (BRIEF.org, "The
// runner"). The plain prompts that wait go to the harness as one prompt, so
// an agent that many workers write to takes one turn for all their messages,
// not one turn each. Each message of another agent comes under a line that
// names its sender and its time, so the agent knows who wrote it and how old
// it is.

import { readMergeMarker } from "../conversation/marker.ts";
import { cameLine, fromLine, waitedLine } from "../view/agent-messages.ts";
import { readFiredPrompt } from "../view/waits.ts";
import { isName } from "./paths.ts";
import type { QueuedPrompt } from "./record.ts";

/**
 * The sender that a prompt request names in its "from": an agent's ID, or
 * "HOST:ID" for an agent on another machine, or null when it names none.
 */
export function readSender(
  from: string,
): { agent: string; machine?: string } | null {
  const [, machine, agent] =
    /^(?:([A-Za-z0-9][A-Za-z0-9.-]{0,63}):)?([^:]+)$/.exec(from) ?? [];
  if (agent === undefined || !isName(agent)) return null;
  return machine ? { agent, machine } : { agent };
}

/** A command for the harness, such as Claude's /compact or Codex's $skill. */
export function isCommand(text: string): boolean {
  return /^\s*[/$]/.test(text);
}

/**
 * The prompts of the queue to send next, as one: the first prompt that is
 * not held goes alone when it is a merge, a command, or a prompt with
 * images. Otherwise, every plain prompt up to the next such prompt goes.
 * Robert's prompts go first, then the agents' messages, then the prompts
 * of fired waits, each group in the order of the queue. The page finds
 * Robert's text at the batch's start (src/page/sent.ts), and the waits'
 * prompts at its end (splitFiredPrompts), since a wait's check output may
 * quote anything, agents' messages too.
 */
export function nextBatch(queue: QueuedPrompt[]): QueuedPrompt[] {
  const waiting = queue.filter((p) => !p.held);
  const first = waiting[0];
  if (!first) return [];
  if (!plain(first)) return [first];
  const end = waiting.findIndex((p) => !plain(p));
  const batch = end === -1 ? waiting : waiting.slice(0, end);
  const fired = (p: QueuedPrompt) => readFiredPrompt(p.text) !== null;
  return [
    ...batch.filter((p) => !p.from && !fired(p)),
    ...batch.filter((p) => p.from),
    ...batch.filter((p) => !p.from && fired(p)),
  ];
}

function plain(prompt: QueuedPrompt): boolean {
  return (
    !prompt.merge &&
    prompt.images.length === 0 &&
    !isCommand(prompt.text) &&
    readMergeMarker(prompt.text) === null
  );
}

/**
 * How long an agent's message waits in the queue of an agent whose turn
 * runs before it reaches the agent, so that a burst goes together
 * (runner.ts's deliverSoon). config.yaml's mid-turn says how: the messages
 * themselves, or a notice that names their senders.
 */
export const MID_TURN_MS = 30_000;

/** The waiting messages that go into a running turn: plain ones that an agent sent. */
export function midTurnMessages(queue: QueuedPrompt[]): QueuedPrompt[] {
  return queue.filter((p) => !p.held && p.from && plain(p));
}

/** The text of a steer of waiting agents' messages (mid-turn "steer"). */
export function steerText(prompts: QueuedPrompt[], now: number): string {
  return [
    cameLine(prompts.length),
    ...prompts.map((p) => messageText(p, now)),
  ].join("\n\n");
}

/**
 * The text that the harness gets for the prompts, with blank lines between
 * them: an agent's message under a line with its sender, the time it came,
 * and its age once that is a minute or more (messageText). When the prompt
 * holds more than one message, a line before the agents' messages says how
 * many waited, so that the agent knows that it got the backlog, and where
 * Robert's text ends. Robert's text stays first, which the page's "sent"
 * marks rely on (src/page/sent.ts).
 */
export function batchText(prompts: QueuedPrompt[], now: number): string {
  const texts = prompts.map((p) => messageText(p, now));
  const first = prompts.findIndex((p) => p.from);
  if (prompts.length > 1 && first !== -1) {
    texts.splice(first, 0, waitedLine(prompts.filter((p) => p.from).length));
  }
  return texts.join("\n\n");
}

/**
 * A prompt's text, and for an agent's message its sender's line before it
 * (fromLine). A command stays as it is, since the harness runs it only at
 * the prompt's start.
 */
function messageText({ from, text }: QueuedPrompt, now: number): string {
  if (!from || isCommand(text)) return text;
  return `${fromLine(from, now)}\n${text}`;
}
