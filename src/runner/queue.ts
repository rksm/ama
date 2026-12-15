// What the runner sends of its queue when a turn ends (BRIEF.org, "The
// runner"). The plain prompts that wait go to the harness as one prompt, so
// an agent that many workers write to takes one turn for all their messages,
// not one turn each. Each message of another agent comes under a line that
// names its sender and its time, so the agent knows who wrote it and how old
// it is.

import { readMergeMarker } from "../conversation/marker.ts";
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
 * The prompts without a sender, Robert's, go first, then the agents'
 * messages, each group in the order of the queue.
 */
export function nextBatch(queue: QueuedPrompt[]): QueuedPrompt[] {
  const waiting = queue.filter((p) => !p.held);
  const first = waiting[0];
  if (!first) return [];
  if (!plain(first)) return [first];
  const end = waiting.findIndex((p) => !plain(p));
  const batch = end === -1 ? waiting : waiting.slice(0, end);
  return [...batch.filter((p) => !p.from), ...batch.filter((p) => p.from)];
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
 * How an agent's message reaches an agent whose turn runs, about
 * MID_TURN_MS after it came, so that a burst goes together (runner.ts's
 * deliverSoon). "steer" sends the waiting messages into the turn, under a
 * line that says to finish the current step first. "notice" sends only a
 * short notice that names their senders, and the agent fetches them with
 * steer-queue when it decides to. Either way, what still waits goes as one
 * prompt at the turn's end. An agent of Antigravity gets neither, since a
 * steer there ends its running answer.
 * lessismore: one constant, while Robert tries both on the congestion
 * swarm (2026-12-15). Revisit when the trial picks one: remove the other.
 */
export const MID_TURN: "steer" | "notice" = "notice";
export const MID_TURN_MS = 30_000;

/** The waiting messages that go by MID_TURN: plain ones that an agent sent. */
export function midTurnMessages(queue: QueuedPrompt[]): QueuedPrompt[] {
  return queue.filter((p) => !p.held && p.from && plain(p));
}

/** The text of a steer of waiting agents' messages (MID_TURN "steer"). */
export function steerText(prompts: QueuedPrompt[], now: number): string {
  const count =
    prompts.length === 1
      ? "A message from another agent"
      : `${prompts.length} messages from other agents`;
  return [
    `${count} came while you worked. Finish your current step first, then decide whether and how to respond:`,
    ...prompts.map((p) => messageText(p, now)),
  ].join("\n\n");
}

/** The text of a notice of waiting agents' messages (MID_TURN "notice"). */
export function noticeText(prompts: QueuedPrompt[], agent: string): string {
  const counts = new Map<string, number>();
  for (const { from } of prompts) {
    const name = from ? senderName(from) : "";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const senders = [...counts]
    .map(([name, n]) => (n > 1 ? `${name} (${n})` : name))
    .join(", ");
  const [count, them, later] =
    prompts.length === 1
      ? ["a message waits", "it", "it comes"]
      : [`${prompts.length} messages wait`, "them", "they come as one prompt"];
  return `ama: ${count} in your queue, from ${senders}. Finish your current step first, then decide whether to read ${them} now with \`ama agent steer-queue ${agent}\`. Otherwise ${later} when your turn ends.`;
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
    const agents = prompts.length - first;
    texts.splice(
      first,
      0,
      agents === 1
        ? "1 message from another agent waited in your queue:"
        : `${agents} messages from other agents waited in your queue:`,
    );
  }
  return texts.join("\n\n");
}

/**
 * A prompt's text, and for an agent's message a line before it with its
 * sender, the time it came, and its age. A bare `ama:ID` link resolves
 * against the conversation's machine, which is the sender's, and a sender on
 * another machine links as `ama:HOST:ID`: the dashboard names a machine by
 * its host name, and finds the agent on another machine when it does not
 * (actions.ts's locateAgent). A command stays as it is, since the harness
 * runs it only at the prompt's start.
 */
function messageText({ from, text }: QueuedPrompt, now: number): string {
  if (!from || isCommand(text)) return text;
  const time = new Date(from.at).toTimeString().slice(0, 5);
  const minutes = Math.floor((now - from.at) / 60_000);
  const age = minutes >= 1 ? ` (${minutes} min ago)` : "";
  const name = senderName(from);
  return `From [${name}](ama:${name}), sent ${time}${age}:\n${text}`;
}

function senderName(from: { agent: string; machine?: string }): string {
  return from.machine ? `${from.machine}:${from.agent}` : from.agent;
}
