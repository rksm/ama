// Reads an agent's transcript, on this machine or over SSH, and returns the
// time of its last real message, an excerpt for the summary prompt, the
// session's first prompt, and how full the model's context is. The parsers of src/conversation/ read the lines,
// as for the conversation page; the excerpt keeps their prompts and replies.

import { MESSAGE_LINES as CODEX_LINES } from "../conversation/codex.ts";
import type { ContextUse, Item } from "../conversation/entries.ts";
import { MESSAGE_LINES as GROK_LINES } from "../conversation/grok.ts";
import {
  type AgentSession,
  parseLines,
  piContextWindow,
  runScript,
  type Ssh,
  shellQuote,
  transcript,
} from "../conversation/read.ts";

/** The fields of a Herdr agent entry (`agent.list`) that the AI module reads. */
export type Agent = {
  agent?: string | null;
  agent_session?: AgentSession | null;
  pane_id: string;
  cwd?: string | null;
  agent_status: string;
  /** The terminal title. Claude sets it to the session's topic. */
  terminal_title_stripped?: string | null;
};

export type Transcript = {
  /** ISO time of the latest real message, or null when unknown. */
  lastActivity: string | null;
  /** Recent prompts and replies, or null when there is no transcript. */
  excerpt: string | null;
  /**
   * The session's first prompt, which usually states the original task. Null
   * when the excerpt holds it already, or when there is no transcript.
   */
  firstPrompt: string | null;
  /** How full the model's context was after its newest call, or null when unknown. */
  context: ContextUse | null;
};

/** A prompt a person typed, or text the agent wrote back. */
export type Message = {
  role: "user" | "assistant";
  text: string;
  time: string | null;
};

const NO_TRANSCRIPT: Transcript = {
  lastActivity: null,
  excerpt: null,
  firstPrompt: null,
  context: null,
};

/** `signal` stops the read early, as the server's stop does. */
export async function readTranscript(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Transcript> {
  const file = transcript(agent);
  if (!file) return NO_TRANSCRIPT;
  // Set, since the agent has a transcript.
  const format = agent.agent_session?.agent ?? "";

  // One script finds the newest matching file and prints its start and its
  // end. It runs the same way here and on a remote machine, where it reaches
  // `sh` through SSH. Transcripts can reach hundreds of MB, but the first
  // prompt sits near the start and the recent messages at the end. Cut lines
  // do not parse and are skipped, and a Pi branch ends where its older
  // entries were cut off. grep needs -a, or a file with a NUL byte, as a
  // crash can leave, counts as binary.
  const messageLines = MESSAGE_LINES[format];
  const grep = messageLines
    ? `LC_ALL=C grep -a -F ${messageLines.map((l) => `-e ${shellQuote(l)}`).join(" ")}`
    : null;
  const head = grep
    ? `${grep} -m ${HEAD_LINES} "$f" | head -c ${HEAD_BYTES}`
    : `head -c ${HEAD_BYTES} "$f"`;
  const tail = grep
    ? `${grep} "$f" | tail -c ${TAIL_BYTES}`
    : `tail -c ${TAIL_BYTES} "$f"`;
  const script = `${file.find}
${head}
echo
echo '${TAIL_START}'
${tail}`;
  const text = await runScript(script, ssh, signal);
  if (text === null) return NO_TRANSCRIPT;

  // The prompts and replies in a part of the output. Parsed without the line
  // before, they lose only images and dividers, which the excerpt leaves out.
  const messages = (items: Item[]): Message[] => items.flatMap(message);
  const split = text.indexOf(`\n${TAIL_START}\n`);
  const tailItems = parseLines(text.slice(split + 1), format);
  const recent = messages(tailItems);
  const first = messages(
    parseLines(text.slice(0, Math.max(split, 0)), format),
  ).find((m) => m.role === "user");
  // The excerpt keeps the last few prompts. The first one needs no second copy when it is one of them.
  const kept = recent.filter((m) => m.role === "user").slice(-PROMPT_COUNT);
  const inExcerpt = kept.some(
    (m) => m.text === first?.text && m.time === first.time,
  );
  return {
    lastActivity: latestTime(recent),
    excerpt: buildExcerpt(recent),
    firstPrompt: first && !inExcerpt ? clip(first.text, PROMPT_CHARS) : null,
    context: await contextUse(tailItems, agent, ssh, signal),
  };
}

/**
 * How full the context was after the newest model call. Only Pi's model
 * catalog knows the window of a Pi model.
 */
async function contextUse(
  items: Item[],
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<ContextUse | null> {
  const usage = items.findLast((i) => i.kind === "usage");
  if (!usage) return null;
  const { tokens, window, model } = usage;
  const session = agent.agent_session;
  if (window === null && model !== null && session?.kind === "path") {
    const found = await piContextWindow(session.value, model, ssh, signal);
    return { tokens, window: found };
  }
  return { tokens, window };
}

/** A prompt or a reply, a progress note too, as a message. Other items are none. */
function message(item: Item): Message[] {
  if (item.kind !== "prompt" && item.kind !== "reply") return [];
  const text = item.text.trim();
  if (!text) return [];
  const role = item.kind === "prompt" ? "user" : "assistant";
  return [{ role, text, time: item.time }];
}

/**
 * The lines that can hold a prompt or a reply, of the formats whose
 * transcripts are mostly tool output. The read keeps only these.
 */
const MESSAGE_LINES: Record<string, string[]> = {
  codex: CODEX_LINES,
  grok: GROK_LINES,
};

// The first prompt sits within the first 8 kB of every transcript on storm.
const HEAD_BYTES = 256_000;
const HEAD_LINES = 20;
// A line between the start and the end of the file. It is not JSON, so it
// cannot be a transcript line.
const TAIL_START = "--- tail ---";

// lessismore: reads only the last 8 MB, so a long Claude or Pi session can
// lose prompts older than that. Codex and Grok keep their message lines
// first, which fit. Revisit when excerpts miss the task an agent works on.
const TAIL_BYTES = 8_000_000;

// Transcript lines can be out of order, so take the latest time, not the
// last line.
export function latestTime(messages: Message[]): string | null {
  let latest = -Infinity;
  for (const m of messages) {
    const t = Date.parse(m.time ?? ""); // NaN without a time
    if (t > latest) latest = t;
  }
  return latest === -Infinity ? null : new Date(latest).toISOString();
}

const EXCERPT_CHARS = 12_000;
const PROMPT_COUNT = 3;
const PROMPT_CHARS = 2_000;
const REPLY_CHARS = 3_000;

/**
 * Keeps the last few prompts, which say what the agent was asked to do, and
 * fills the rest of about 12k characters with the newest replies.
 */
export function buildExcerpt(messages: Message[]): string | null {
  const clipped = messages.map((m) => ({
    ...m,
    text: clip(m.text, m.role === "user" ? PROMPT_CHARS : REPLY_CHARS),
  }));
  const prompts = clipped.filter((m) => m.role === "user").slice(-PROMPT_COUNT);
  const keep = new Set(prompts);
  let size = prompts.reduce((sum, m) => sum + m.text.length, 0);
  for (const m of clipped.toReversed()) {
    if (m.role === "user") continue;
    size += m.text.length;
    if (size > EXCERPT_CHARS) break;
    keep.add(m);
  }
  if (keep.size === 0) return null;

  const parts: string[] = [];
  let last = -1;
  clipped.forEach((m, i) => {
    if (!keep.has(m)) return;
    if (i > last + 1) parts.push("[…]");
    parts.push(`${m.role === "user" ? "User" : "Agent"}:\n${m.text}`);
    last = i;
  });
  return parts.join("\n\n");
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  // Cut between words, so that no URL gets cut short and still passes the
  // link filter.
  const half = Math.floor(max / 2);
  const head = text.slice(0, half).replace(/\S*$/, "");
  const tail = text.slice(-half).replace(/^\S*/, "");
  return `${head}\n[…]\n${tail}`;
}
