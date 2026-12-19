// The outline of a conversation: every prompt of its transcript, with the
// place of its block on the conversation page, for the page's radar
// (BRIEF.org, "Agent conversation page"). A long transcript holds tens of MB
// of tool output around a few hundred prompts, so a grep on the agent's
// machine keeps only the lines that can hold a prompt, and the harness's
// parser reads those.

import type { PromptWho } from "../view/prompt.ts";
import { promptLine } from "../view/prompt.ts";
import {
  type Agent,
  LINE_BYTES,
  parseLine,
  runScript,
  type Ssh,
  shellQuote,
  source,
  sourceScript,
} from "./read.ts";

/** A prompt of the outline. */
export type OutlinePrompt = {
  /** The entry's place, as the page keys its block: `${at} ${n}`. */
  at: number;
  n: number;
  /** Whose the prompt is, as its block's head says (readPrompt). */
  who: PromptWho;
  /** One line of at most 160 characters (promptLine). */
  text: string;
  time: string | null;
};

/** The prompts of a transcript, oldest first, and the transcript's size. */
export type Outline = { prompts: OutlinePrompt[]; end: number };

/**
 * Text in every line that can hold a prompt (`hold`), and text that only
 * other such lines hold (`lack`), per format. JSON escapes a quote inside a
 * text, so a prompt that quotes one of these does not hold it. A line that
 * matches without a prompt costs only its parse.
 * lessismore: the filters name the fields as the harnesses write them
 * today, without spaces. Revisit when a page shows a prompt that the outline
 * lacks.
 */
const PROMPT_LINES: Record<string, { hold: string[]; lack?: string[] }> = {
  // A user line, or a prompt that Claude took in during a turn. A tool's
  // result is a user line too, and they hold most of a transcript's bytes.
  claude: {
    hold: ['"type":"user"', '"queued_command"'],
    lack: ['"tool_use_id"'],
  },
  // A UserMessage item, a legacy event, a message to a subagent, or a
  // merge's injected prompt (codex.ts).
  codex: {
    hold: [
      '"type":"UserMessage"',
      '"type":"user_message"',
      '"type":"agent_message"',
      '"turn_id":"auto-compact-',
    ],
  },
  pi: { hold: ['"role":"user"'] },
  grok: { hold: ['"sessionUpdate":"user_message_chunk"'] },
  antigravity: { hold: ['"USER_INPUT"'] },
};

/**
 * The outline of the agent's transcript, of its own part (Agent.own), or of
 * its subagent's. Null without a transcript.
 *
 * A subagent's transcript reads whole: its first prompt can share a line
 * with a tool's result (a Claude fork) or be a system message (Antigravity),
 * and it is small.
 *
 * The outline knows no rewinds and no merges, since they show only in the
 * lines between the prompts. So it lists a prompt that a rewind dropped or
 * that a merge brought like any other, and the `n` of a prompt whose line
 * starts a rewind is one less than on the page, where the rewind's entry
 * comes first.
 *
 * A line above LINE_BYTES arrives cut and does not parse. Among the lines
 * that can hold a prompt, it is most likely a prompt with images, so it is
 * listed as "(large prompt)" at the place of the page's large line.
 */
export async function readOutline(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Outline | null> {
  const file = await source(agent, ssh, signal);
  if (!file) return null;
  const lines =
    agent.subagent === undefined ? PROMPT_LINES[file.format] : undefined;
  const words = (texts: string[]) =>
    texts.map((text) => `-e ${shellQuote(text)}`).join(" ");
  const hold = lines ? `-F ${words(lines.hold)}` : "''";
  const lack = lines?.lack
    ? ` | LC_ALL=C grep -a -v -F ${words(lines.lack)}`
    : "";
  // Each kept line comes with its byte offset from $base in front.
  const output = await runScript(
    `${sourceScript(file)}
echo "$size $base"
[ "$base" -ge "$size" ] || bytes "$base" "$((size - base))" | LC_ALL=C grep -a -b ${hold}${lack} | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
    ssh,
    signal,
    "reading the outline",
  );
  if (output === null) return null;
  const [head = "", ...rows] = output.split("\n");
  const [size = 0, base = 0] = head.split(" ").map(Number);
  const prompts: OutlinePrompt[] = [];
  for (const row of rows) {
    const colon = row.indexOf(":");
    if (colon === -1) continue; // the empty rest after the last newline
    const at = base + Number(row.slice(0, colon));
    const text = row.slice(colon + 1);
    const bytes = Buffer.byteLength(text);
    for (const e of parseLine(file.parse, at, text, bytes, undefined).entries) {
      if (e.kind === "prompt") {
        // Trimmed, as the page gets a prompt's text (clip).
        prompts.push({
          at,
          n: e.n,
          ...promptLine(e.text.trim()),
          time: e.time,
        });
      } else if (e.kind === "large" && lines) {
        const large = { who: "you" as const, text: "(large prompt)" };
        prompts.push({ at, n: e.n, ...large, time: e.time });
      }
    }
  }
  return { prompts, end: size };
}
