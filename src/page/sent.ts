// The prompts that the conversation page sent and the transcript has not
// recorded yet. The page shows each below the entries, marked "sent", from
// when it reached the agent until the live stream brings an entry that
// records it. The agent panel joins the queued prompts that a stop or a
// rewind takes back, and puts them after its draft (joinPrompts, addText).

import type { Entry } from "../conversation/entries.ts";
import { beforeAgentMessages } from "../view/agent-messages.ts";
import { splitPlaceholders } from "../view/attachments.ts";
import { stripPolicyUpdate } from "../view/policy.ts";
import { readPrompt } from "../view/prompt.ts";
import { splitFiredPrompts } from "../view/waits.ts";
import type { Prompt } from "./agent-panel.ts";

const SAVED_FILE = /^\/\S*\/agents\/[^/]+\/files\/[0-9a-f-]{36}\//;
const BLANK_LINE = /\r?\n(?:[ \t]*\r?\n)+/;

/**
 * `sent` without the prompts that the `arrived` entries record. `sent` holds
 * prompts with trimmed texts, oldest first. The reader trims each prompt
 * (clip in entries.ts), so each entry takes away the first sent prompt that
 * it records. Whitespace does not count: Claude Code turns the tabs of a
 * pasted prompt into spaces. When `sentFrom` is given, each prompt is matched
 * only against entries strictly after the offset where it was sent.
 */
export function unrecorded(
  sent: Prompt[],
  arrived: Entry[],
  sentFrom?: WeakMap<Prompt, number>,
): Prompt[] {
  let left = sent;
  for (const entry of arrived) {
    const eligible = sentFrom
      ? left.filter((prompt) => entry.at > (sentFrom.get(prompt) ?? -1))
      : left;
    if (eligible.length === 0) continue;
    const i = eligible.findIndex((prompt) => records(entry, prompt));
    if (i !== -1) {
      const matched = eligible[i] as Prompt;
      left = left.filter((p) => p !== matched);
    } else {
      const remaining = withoutBatched(eligible, entry);
      if (remaining !== eligible) {
        const kept = new Set(remaining);
        const checked = new Set(eligible);
        left = left.filter((p) => !checked.has(p) || kept.has(p));
      }
    }
  }
  return left;
}

/**
 * `sent` without the prompts that a batched prompt entry holds as whole
 * paragraphs of Robert's part: the runner sends the waiting prompts as one,
 * Robert's first with blank lines between them, then agents' messages (under
 * a `waitedLine` intro) and fired waits, maybe under a policy update
 * (src/runner/queue.ts). Matching any unused whole-paragraph span lets a later
 * queued prompt clear even when the transcript entry arrived before the
 * queue's update (so markSent checks it alone), or when an earlier prompt in
 * the batch came from another tab, the CLI, or before a reload.
 * lessismore: because batched prompts share the same `\n\n` separator as a
 * single multi-paragraph prompt, an unrelated multi-paragraph prompt from
 * another source whose whole paragraph equals a still-unrecorded sent prompt
 * clears its mark early (as with conversation.ts's settle). Whole-prompt
 * `records()` runs first, so an exact prompt always matches before slicing.
 */
function withoutBatched(
  sent: Prompt[],
  entry: Entry,
  reverse = false,
): Prompt[] {
  if (entry.kind !== "prompt") return sent;
  const body = withoutWrappers(entry.text);
  const text = beforeAgentMessages(body);
  const left = matchBatched(sent, text, reverse);
  // If a pending prompt itself quotes an agent-message block (intro + From,
  // or a leading From line) and did not clear above, retry against `body`
  // before agent-message stripping so the quoted block does not truncate it
  // or later prompts in the same batch.
  if (
    text !== body &&
    left.some((p) => beforeAgentMessages(p.text) !== p.text)
  ) {
    return matchBatched(sent, body, reverse);
  }
  return left;
}

function matchBatched(
  sent: Prompt[],
  text: string,
  reverse: boolean,
): Prompt[] {
  const parts = paragraphs(text);
  if (parts.length === 0) return sent;
  const used = new Array<boolean>(parts.length).fill(false);
  const dropped = new Set<Prompt>();
  const order = reverse ? [...sent].reverse() : sent;
  for (const prompt of order) {
    const start = findParagraphs(parts, used, prompt, reverse);
    if (start === -1) continue;
    const count = Math.max(1, paragraphs(prompt.text).length);
    for (let i = start; i < start + count; i++) used[i] = true;
    dropped.add(prompt);
  }
  return dropped.size === 0 ? sent : sent.filter((p) => !dropped.has(p));
}

/**
 * First (or last, when `reverse`) unused contiguous slice of `parts` that
 * matches `prompt`'s paragraphs, or -1.
 */
function findParagraphs(
  parts: string[],
  used: boolean[],
  prompt: Prompt,
  reverse: boolean,
): number {
  const attached = hasAttachments(prompt);
  const want = paragraphs(prompt.text);
  // A file-only prompt without placeholders has empty text, and its saved
  // file path appears as one mark-only paragraph in the batch.
  if (want.length === 0) {
    if (!prompt.files.length) return -1;
    want.push("");
  }
  const last = parts.length - want.length;
  if (last < 0) return -1;
  const step = reverse ? -1 : 1;
  const from = reverse ? last : 0;
  for (let start = from; start >= 0 && start <= last; start += step) {
    let ok = true;
    for (let j = 0; j < want.length; j++) {
      if (used[start + j]) {
        ok = false;
        break;
      }
      const part = parts[start + j] as string;
      const expected = want[j] as string;
      if (attached) {
        const clean = withoutMarks(expected);
        const got = withoutMarks(part);
        if (got !== clean || (clean === "" && !hasMark(part))) {
          ok = false;
          break;
        }
      } else if (spaced(part) !== spaced(expected)) {
        ok = false;
        break;
      }
    }
    if (ok) return start;
  }
  return -1;
}

/**
 * `sent` without the newest mark recorded by `entry`: used when stopping an
 * unanswered turn rewinds its prompt before its transcript entry arrived.
 */
export function withoutSent(sent: Prompt[], entry: Entry): Prompt[] {
  const i = sent.findLastIndex((prompt) => records(entry, prompt));
  return i !== -1 ? sent.toSpliced(i, 1) : withoutBatched(sent, entry, true);
}

/**
 * Whether an entry records a sent prompt. A prompt entry records it, and so
 * does the "command" context of a built-in command that the agent's program
 * runs itself, such as Claude Code's /fork, and the call of the tool "!"
 * for a shell command that the prompt typed after "!". The agents mark a prompt's
 * images in its text in their own way: Claude Code and Codex with their own
 * numbers, such as "[Image #4]", and Pi with the image's path, and every
 * agent records a file's path. So a prompt with attachments compares
 * without their marks.
 */
function records(entry: Entry, prompt: Prompt): boolean {
  if (entry.kind === "context") {
    return (
      entry.label === "command" && spaced(entry.text) === spaced(prompt.text)
    );
  }
  if (entry.kind === "call") {
    return (
      entry.tool === "!" &&
      prompt.text.startsWith("!") &&
      spaced(prompt.text.slice(1).trim()) === spaced(entry.input)
    );
  }
  if (entry.kind !== "prompt") return false;
  if (sameText(entry.text, prompt)) return true;
  const body = withoutWrappers(entry.text);
  if (
    body !== entry.text &&
    (body || entry.images.length > 0) &&
    sameText(body, prompt)
  ) {
    return true;
  }
  const unwrapped = beforeAgentMessages(body);
  if (
    unwrapped !== body &&
    (unwrapped || entry.images.length > 0) &&
    sameText(unwrapped, prompt)
  ) {
    return true;
  }
  const { mine } = readPrompt(entry.text);
  if (
    mine !== entry.text &&
    mine !== body &&
    mine !== unwrapped &&
    (mine || entry.images.length > 0)
  ) {
    return sameText(mine, prompt);
  }
  return false;
}

/** The prompt without a leading live policy update or trailing fired waits. */
function withoutWrappers(text: string): string {
  return splitFiredPrompts(stripPolicyUpdate(text).rest).mine;
}

function hasAttachments(prompt: Prompt): boolean {
  return prompt.images.length > 0 || prompt.files.length > 0;
}

function sameText(text: string, prompt: Prompt): boolean {
  return hasAttachments(prompt)
    ? withoutMarks(text) === withoutMarks(prompt.text)
    : spaced(text) === spaced(prompt.text);
}

/** Paragraphs separated by one or more blank lines. */
function paragraphs(text: string): string[] {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(BLANK_LINE) : [];
}

/** The text with each run of whitespace as one space. */
function spaced(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** The prompts as one, for the prompt box: their texts with blank lines between. */
export function joinPrompts(prompts: Prompt[]): Prompt {
  return {
    text: prompts
      .map((p) => p.text)
      .filter((t) => t.trim())
      .join("\n\n"),
    images: prompts.flatMap((p) => p.images),
    files: prompts.flatMap((p) => p.files),
  };
}

/** The draft with the text after it, with a blank line between. */
export function addText(draft: string, text: string): string {
  return draft.trim() ? `${draft.trimEnd()}\n\n${text}` : text;
}

/**
 * The text without the marks of its attachments: placeholders, and the
 * paths of the files that `ama agent save` put into the agent's folder,
 * under files/<UUID>/.
 */
function withoutMarks(text: string): string {
  const words = splitPlaceholders(text)
    .filter((part) => typeof part === "string")
    .join(" ")
    .split(/\s+/);
  return words
    .filter((word) => !SAVED_FILE.test(word))
    .join(" ")
    .trim();
}

/** Whether the text holds an attachment placeholder or a saved file path. */
function hasMark(text: string): boolean {
  return (
    splitPlaceholders(text).some((part) => typeof part !== "string") ||
    text.split(/\s+/).some((word) => SAVED_FILE.test(word))
  );
}
