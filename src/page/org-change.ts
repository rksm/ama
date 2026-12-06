// A change of one org heading from a page (ORG-NOTES.org, "The server"):
// the notes page and the cards beside a conversation send the same
// requests, and ask the same questions before them. Each page keeps the
// texts of an answer itself, since the stream brings them only about 100 ms
// later.

import { errorMessage } from "../shared/errors.ts";
import { tagError, tagOf } from "../shared/org.ts";
import { markdownLink, noteLink } from "../view/agent-links.ts";
import type { OrgChangeAnswer } from "../view/org.ts";
import { AnswerError, postJson } from "./agent-panel.ts";
import { askConfirm } from "./confirm-dialog.ts";
import { copyToClipboard } from "./keyboard.ts";
import { pickLabels } from "./labels.ts";

/** The answers of a change that a page takes: a done change, and an overlap, which an edit shows. */
export type Taken = Extract<OrgChangeAnswer, { kind: "done" | "overlap" }>;

/**
 * Sends a change to POST /api/org/<what>. Returns its answer, also the one
 * of a refused or a changed change, or else why the request failed, which
 * is "" once `signal` aborted.
 */
export async function sendChange(
  what: "note" | "file",
  body: object,
  signal: AbortSignal,
): Promise<OrgChangeAnswer | string> {
  try {
    return await postJson<OrgChangeAnswer>(`/api/org/${what}`, body, signal);
  } catch (err) {
    if (signal.aborted) return "";
    const reply = err instanceof AnswerError ? err.reply : undefined;
    if (reply && Array.isArray(reply.files))
      return reply as unknown as OrgChangeAnswer;
    return errorMessage(err);
  }
}

/**
 * l: the tag picker on a heading's org tags, as they are written, in either
 * case (D54). A hyphen becomes "_", as at the route. `change` adds or
 * removes one tag, and answers why it failed.
 */
export function pickTags(options: {
  title: string;
  has: string[];
  inUse: string[];
  change: (tag: string, add: boolean) => Promise<string | undefined>;
  notice: (text: string) => void;
  signal: AbortSignal;
}): void {
  pickLabels({
    title: `Tags of ${options.title}`,
    has: options.has,
    inUse: options.inUse,
    typed: (typed) => {
      const name = tagOf(typed.trim());
      return { name, error: tagError(name) };
    },
    change: options.change,
    notice: options.notice,
    signal: options.signal,
  });
}

/** k: asks before a heading, with the `below` headings under it, moves from `file` into trash.org (D31). */
export function askDelete(
  heading: { title: string; file: string; below: number },
  signal: AbortSignal,
): Promise<boolean> {
  const { title, file, below } = heading;
  return askConfirm(
    {
      question: "Delete this heading?",
      title,
      detail: `It moves from ${file} into trash.org${below ? `, with the ${below} ${below === 1 ? "heading" : "headings"} under it` : ""}.`,
      yes: "Delete",
    },
    signal,
  );
}

/**
 * w l: copies the heading's link, as [its title](ama:note:ID). A heading
 * without an ID gets one first, through `giveId` (D6), which answers it, or
 * null after the page said why not.
 */
export async function copyHeadingLink(
  heading: { title: string; id: string | null },
  giveId: () => Promise<string | null>,
  say: (text: string) => void,
): Promise<void> {
  const id = heading.id ?? (await giveId());
  if (!id) return;
  const link = markdownLink(heading.title, noteLink(id));
  try {
    await copyToClipboard(link);
    say(`Copied ${link}`);
  } catch (err) {
    say(`Copying failed: ${errorMessage(err)}`);
  }
}

/** C-u C-c ': opens the file of the notes folder at `path` in Emacs, at the line (D34). */
export async function openInEmacs(
  path: string,
  line: number,
  say: (text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  try {
    await postJson("/api/org/open", { path, line }, signal);
    say(`Opened ${path}:${line}`);
  } catch (err) {
    say(`Opening ${path} failed: ${errorMessage(err)}`);
  }
}

/** C-c C-c on a task: `text` with the check box whose "[" stands at `at` ticked, or cleared. */
export function ticked(text: string, at: number): string {
  const mark = text[at + 1] === " " ? "X" : " ";
  return `${text.slice(0, at + 1)}${mark}${text.slice(at + 2)}`;
}
