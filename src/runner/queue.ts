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
 * The text that the harness gets for the prompts, with blank lines between
 * them: an agent's message under a line with its sender, the time it came,
 * and its age once that is a minute or more. A bare `ama:ID` link resolves
 * against the conversation's machine, which is the sender's, and a sender on
 * another machine links as `ama:HOST:ID`: the dashboard names a machine by
 * its host name, and finds the agent on another machine when it does not
 * (actions.ts's locateAgent). A command
 * stays as it is, since the harness runs it only at the prompt's start.
 * When the prompt holds more than one message, a line before the agents'
 * messages says how many waited, so that the agent knows that it got the
 * backlog, and where Robert's text ends. Robert's text stays first, which
 * the page's "sent" marks rely on (src/page/sent.ts).
 */
export function batchText(prompts: QueuedPrompt[], now: number): string {
  const texts = prompts.map(({ from, text }) => {
    if (!from || isCommand(text)) return text;
    const time = new Date(from.at).toTimeString().slice(0, 5);
    const minutes = Math.floor((now - from.at) / 60_000);
    const age = minutes >= 1 ? ` (${minutes} min ago)` : "";
    const name = from.machine ? `${from.machine}:${from.agent}` : from.agent;
    return `From [${name}](ama:${name}), sent ${time}${age}:\n${text}`;
  });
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
