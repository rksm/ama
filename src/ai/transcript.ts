// Reads an agent's transcript, on this machine or over SSH, and returns the
// time of its last real message, an excerpt for the summary prompt, the
// session's first prompt, and how full the model's context is. The parsers of src/conversation/ read the lines,
// as for the conversation page; the excerpt keeps their prompts and replies.

import { readChain, toPage } from "../conversation/chain.ts";
import {
  type ContextUse,
  type Item,
  rewindRanges,
} from "../conversation/entries.ts";
import {
  type ConversationRef,
  piContextWindow,
  type Ssh,
  summaryItems,
} from "../conversation/read.ts";

import { blockPart } from "../view/agent-links.ts";

/** A message's character offset in the excerpt and its stable transcript address. */
export type MessageSource = {
  offset: number;
  at: number;
  block: string;
  role: Message["role"];
};

/** The fields of the agent that the AI module reads, under the view's names. */
export type Agent = {
  harness?: string | null;
  conversation?: ConversationRef | null;
  id: string;
  cwd?: string | null;
  status: string;
};

export type Transcript = {
  /** ISO time of the latest real message, or null when unknown. */
  lastActivity: string | null;
  /** Recent prompts and replies, or null when there is no transcript. */
  excerpt: string | null;
  sources?: MessageSource[];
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
  block?: string;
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
  const items = await summaryItems(agent, ssh, signal, {
    what: "reading the summary excerpt",
  });
  if (!items) return NO_TRANSCRIPT;
  const tailItems = active(items.recent);
  const conversation = agent.conversation;
  const chain =
    conversation && (conversation.marker || conversation.earlier?.length)
      ? await readChain(conversation, ssh, signal)
      : null;
  const recent = tailItems.flatMap((item) =>
    message(item).map((m) => {
      const at = chain ? toPage(chain, chain.length - 1, item.at) : item.at;
      return {
        ...m,
        block: at === null ? undefined : blockPart({ ...item, at }),
      };
    }),
  );
  const sources: MessageSource[] = [];
  const first = items.first && message(items.first)[0];
  // The excerpt keeps the last few prompts. The first one needs no second copy when it is one of them.
  const kept = recent.filter((m) => m.role === "user").slice(-PROMPT_COUNT);
  const inExcerpt = kept.some(
    (m) => m.text === first?.text && m.time === first.time,
  );
  return {
    lastActivity: latestTime(recent),
    excerpt: buildExcerpt(recent, sources),
    ...(sources.length && { sources }),
    firstPrompt: first && !inExcerpt ? clip(first.text, PROMPT_CHARS) : null,
    context: await contextUse(tailItems, agent, ssh, signal),
  };
}

/**
 * The time of the newest real message, as readTranscript's lastActivity,
 * for the feed's facts tracker (src/runner/facts.ts), which needs nothing
 * else. It reads the last NEAR_BYTES first, and the whole tail only when
 * those hold no message (such as after a long stretch of tool output).
 */
export async function readLastActivity(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<string | null> {
  const near = await summaryItems(agent, ssh, signal, {
    tail: NEAR_BYTES,
    head: false,
    what: "reading the last activity",
  });
  if (!near) return null;
  const time = latestTime(active(near.recent).flatMap(message));
  if (time !== null) return time;
  const all = await summaryItems(agent, ssh, signal, {
    head: false,
    what: "reading the full activity tail",
  });
  return all && latestTime(active(all.recent).flatMap(message));
}

const NEAR_BYTES = 256_000;

/** The tail's items that no rewind in it dropped. */
function active<T extends Item & { at: number }>(items: T[]): T[] {
  const ranges = rewindRanges(items);
  return items.filter(
    (i) => !ranges.some((r) => r.after < i.at && i.at < r.at),
  );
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
  const usage = items.filter((i) => i.kind === "usage");
  const last = usage.at(-1);
  if (!last) return null;
  const { tokens, model } = last;
  // Codex can report the call before it reports the window.
  const window = usage.findLast((u) => u.window !== null)?.window ?? null;
  const session = agent.conversation;
  if (
    window === null &&
    model !== null &&
    session?.agent === "pi" &&
    session.kind === "path"
  ) {
    const found = await piContextWindow(session.value, model, ssh, signal);
    return { tokens, window: found };
  }
  return { tokens, window };
}

/**
 * A prompt or a reply, a progress note too, as a message, and a merge as a
 * prompt, whose divider holds the prompt's text. Other items are none.
 */
function message(item: Item): Message[] {
  const merge = item.kind === "divider" && item.merge?.as === "prompt";
  if (item.kind !== "prompt" && item.kind !== "reply" && !merge) return [];
  const text = item.text.trim();
  if (!text) return [];
  const role = item.kind === "reply" ? "assistant" : "user";
  return [{ role, text, time: item.time }];
}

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
export function buildExcerpt(
  messages: Message[],
  sources?: MessageSource[],
): string | null {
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

  let excerpt = "";
  let last = -1;
  clipped.forEach((m, i) => {
    if (!keep.has(m)) return;
    if (excerpt) excerpt += "\n\n";
    if (i > last + 1) excerpt += "[…]\n\n";
    const at = Date.parse(m.time ?? "");
    if (m.block && Number.isFinite(at))
      sources?.push({
        offset: excerpt.length,
        at,
        block: m.block,
        role: m.role,
      });
    excerpt += `${m.role === "user" ? "User" : "Agent"}:\n${m.text}`;
    last = i;
  });
  return excerpt;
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
