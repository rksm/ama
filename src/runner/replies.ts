// What `ama agent read` prints: the replies of an agent's newest turns, whole
// and as plain text, and the requests that the agent waits on, so that a
// person or a skill can use them in a shell. It reads the transcript through
// src/conversation/, as the summaries do, on this machine: with --machine,
// the whole command runs on the agent's machine.

import { rewindRanges } from "../conversation/entries.ts";
import { summaryItems } from "../conversation/read.ts";
import type { AgentRecord, AgentRequest } from "./record.ts";

/**
 * The final replies of the newest `turns` turns, oldest first: the replies
 * of a turn joined by a blank line, and the turns by a line "---". A turn
 * starts with a prompt, or a merge as a prompt, that the agent did not take
 * in during a running turn.
 * Progress notes, such as Claude's text before a tool call, show only for a
 * turn without a final reply, such as one that still runs. A turn that
 * ended in an error, such as a model call that failed after its retries,
 * shows the error last. A turn without any reply also shows the record's
 * notes since its prompt, such as the error of a model call that
 * Antigravity writes into no transcript.
 * Null while the agent has no transcript that the readers know.
 * lessismore: reads the transcript's last 8 MB, as the summaries do, so a
 * turn that started before them shows only the replies within them, as in
 * a transcript full of screenshots, or turns that background tasks started.
 * Revisit when a skill misses a reply.
 */
export async function newestReplies(
  record: AgentRecord,
  turns: number,
): Promise<string | null> {
  const items = await summaryItems({ conversation: record.conversation }, null);
  if (!items) return null;
  // The entries that a rewind dropped are no longer part of the conversation.
  const ranges = rewindRanges(items.recent);
  const kept = items.recent.filter(
    (i) => !ranges.some((r) => r.after < i.at && i.at < r.at),
  );
  // The first entry holds the replies of a turn that started before the
  // window, and counts only when it holds one.
  const replies: { final: string[]; notes: string[]; error: string | null }[] =
    [{ final: [], notes: [], error: null }];
  /** When the newest turn's prompt came, in ms. */
  let promptAt = Number.NaN;
  for (const item of kept) {
    // A merge as a prompt starts a turn too, unless it went into a running
    // one (BRANCHES.org, "Merges").
    const starts =
      item.kind === "prompt" ||
      (item.kind === "divider" && item.merge?.as === "prompt");
    if (starts && !item.absorbed) {
      replies.push({ final: [], notes: [], error: null });
      promptAt = Date.parse(item.time ?? "");
    }
    // The parsers' dividers of a failed model call, such as Claude's "API
    // error" and Antigravity's "Error". A reply after it answers it, as
    // after a retry that worked, so only an error that nothing followed
    // counts.
    const turn = replies.at(-1);
    if (item.kind === "reply" && turn) {
      turn[item.final ? "final" : "notes"].push(item.text);
      turn.error = null;
    }
    if (item.kind === "divider" && /error/i.test(item.label) && turn) {
      turn.error = `${item.label}: ${item.text}`.trim();
    }
  }
  const quiet = (r: (typeof replies)[number] | undefined) =>
    r?.final.length === 0 && r.notes.length === 0;
  const newest = replies.at(-1);
  if (newest && quiet(newest)) {
    for (const note of record.notes ?? []) {
      if (note.at >= promptAt) newest.notes.push(`Note: ${note.text}`);
    }
  }
  // A turn that ended in an error shows it last.
  for (const turn of replies) {
    if (turn.error)
      turn[turn.final.length > 0 ? "final" : "notes"].push(turn.error);
  }
  if (quiet(replies[0])) replies.shift();
  return replies
    .slice(-turns)
    .map(({ final, notes }) => (final.length > 0 ? final : notes).join("\n\n"))
    .join("\n\n---\n\n");
}

/**
 * A request as text, with its options numbered from 1, as
 * `ama agent answer` takes them.
 */
export function requestText(agent: string, request: AgentRequest): string {
  const { questions } = request.question;
  const lines = [
    `The agent waits on a ${request.kind} request (${request.id}). Answer it with`,
    `ama agent answer ${agent} ANSWER..., one answer per question.`,
  ];
  questions.forEach((q, i) => {
    lines.push("", `Question ${i + 1}${q.header ? `, ${q.header}` : ""}:`);
    lines.push(q.question);
    q.options.forEach((option, n) => {
      const about = option.description ? `: ${option.description}` : "";
      lines.push(`  ${n + 1}. ${option.label}${about}`);
    });
    if (q.multiSelect) lines.push(`  Pick one or more, as "1,3".`);
    if (q.other || q.options.length === 0) {
      lines.push(q.options.length > 0 ? "  Or a text." : "  A text.");
    }
  });
  return lines.join("\n");
}
