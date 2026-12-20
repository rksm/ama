// The lines that an agent's prompt carries around other agents' messages,
// which the runner writes (src/runner/queue.ts), and their reading back for
// the conversation page, which shows each message under its sender, not as
// Robert's text (src/page/conversation.ts). Writer and reader live together
// so that they cannot drift apart, as firedPrompt and readFiredPrompt do.

/** A message's sender: an agent's ID, and its machine's host name when it sent from another machine. */
export type Sender = { agent: string; machine?: string };

/** The sender as the message's line names it: ID, or HOST:ID. */
export function senderName(from: Sender): string {
  return from.machine ? `${from.machine}:${from.agent}` : from.agent;
}

/**
 * The line before an agent's message, with its sender, the time it came, and
 * how long it waited once that is a minute or more. A bare `ama:ID` link
 * resolves against the conversation's machine, which is the sender's, and a
 * sender on another machine links as `ama:HOST:ID`.
 */
export function fromLine(from: Sender & { at: number }, now: number): string {
  const time = new Date(from.at).toTimeString().slice(0, 5);
  const minutes = Math.floor((now - from.at) / 60_000);
  const age = minutes >= 1 ? ` (${minutes} min ago)` : "";
  const name = senderName(from);
  return `From [${name}](ama:${name}), sent ${time}${age}:`;
}

/** The line before the agents' messages of a prompt that holds more than one message. */
export function waitedLine(count: number): string {
  return count === 1
    ? "1 message from another agent waited in your queue:"
    : `${count} messages from other agents waited in your queue:`;
}

/** The line before agents' messages that a steer brings into a running turn. */
export function cameLine(count: number): string {
  const what =
    count === 1
      ? "A message from another agent"
      : `${count} messages from other agents`;
  return `${what} came while you worked. Finish your current step first, then decide whether and how to respond:`;
}

/** The notice of agents' messages that wait in a working agent's queue, one sender per message. */
export function noticeText(senders: Sender[], agent: string): string {
  const counts = new Map<string, number>();
  for (const from of senders) {
    const name = senderName(from);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const names = [...counts]
    .map(([name, n]) => (n > 1 ? `${name} (${n})` : name))
    .join(", ");
  const [count, them, later] =
    senders.length === 1
      ? ["a message waits", "it", "it comes"]
      : [`${senders.length} messages wait`, "them", "they come as one prompt"];
  return `ama: ${count} in your queue, from ${names}. Finish your current step first, then decide whether to read ${them} now with \`ama agent steer-queue ${agent}\`. Otherwise ${later} when your turn ends.`;
}

const NOTICE =
  /^ama: (?:a message waits|\d+ messages wait) in your queue, from /;

/** Whether a prompt is a notice (noticeText). */
export function isNotice(text: string): boolean {
  return NOTICE.test(text);
}

// fromLine's line: the link's text and address name the same sender, which a
// quote's "From [title](ama:…)" line does not.
const FROM =
  /^From \[([A-Za-z0-9][A-Za-z0-9:.-]*)\]\(ama:\1\), sent (\d\d:\d\d)(?: \((\d+) min ago\))?:$/gm;
const FROM_START =
  /^From \[([A-Za-z0-9][A-Za-z0-9:.-]*)\]\(ama:\1\), sent (\d\d:\d\d)(?: \((\d+) min ago\))?:(?:\r?\n|$)/;
const INTRO =
  /^(?:1 message from another agent|\d+ messages from other agents) waited in your queue:$|^(?:A message from another agent|\d+ messages from other agents) came while you worked\. /;

/**
 * The part of a prompt before the runner's `waitedLine`/`cameLine` intro and
 * the agent messages that follow it, or `""` when the prompt begins with an
 * agent's message (and no intro). Unlike `readAgentMessages`, a quoted `From`
 * line inside Robert's own text without a runner intro does not cut off what
 * follows it.
 */
export function beforeAgentMessages(text: string): string {
  const parts = text.trimEnd().split(/\r?\n(?:[ \t]*\r?\n)+/);
  let cut = -1;
  for (let i = 0; i < parts.length - 1; i++) {
    if (
      INTRO.test((parts[i] ?? "").trim()) &&
      FROM_START.test((parts[i + 1] ?? "").trimStart())
    ) {
      cut = i;
    }
  }
  if (cut !== -1) return parts.slice(0, cut).join("\n\n").trimEnd();
  if (FROM_START.test(text.trimStart())) return "";
  return text;
}

/** An agent's message in a prompt, as readAgentMessages reads it. */
export type ReadMessage = {
  from: string;
  /** The time it came, as HH:MM. */
  sent: string;
  /** The minutes that it waited, 0 for less than one. */
  waited: number;
  text: string;
  /** The prompt's line where the text starts, from 0. */
  line: number;
};

/**
 * A prompt's own text and the agents' messages after it, or null for a
 * prompt with no agent's message. The own text, Robert's or ama's, is the
 * start of the prompt, without the line that counts the messages.
 * lessismore: a message that quotes another one's line splits there. Revisit
 * when agents forward messages whole.
 */
export function readAgentMessages(
  text: string,
): { mine: string; messages: ReadMessage[] } | null {
  const heads = [...text.matchAll(FROM)];
  const first = heads[0]?.index;
  if (first === undefined) return null;
  const paragraphs = text.slice(0, first).trimEnd().split("\n\n");
  if (INTRO.test(paragraphs.at(-1) ?? "")) paragraphs.pop();
  const messages = heads.map((head, i) => {
    const start = head.index + head[0].length + 1;
    return {
      from: head[1] ?? "",
      sent: head[2] ?? "",
      waited: Number(head[3] ?? 0),
      text: text.slice(start, heads[i + 1]?.index ?? text.length).trimEnd(),
      line: text.slice(0, start).split("\n").length - 1,
    };
  });
  return { mine: paragraphs.join("\n\n").trimEnd(), messages };
}
