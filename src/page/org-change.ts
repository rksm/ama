// A change of one org heading from a page (ORG-NOTES.org, "The server"):
// the notes page and the cards beside a conversation send the same
// requests, and ask the same questions before them. Each page keeps the
// texts of an answer itself, since the stream brings them only about 100 ms
// later. A task's tick is an edit of its one character (ticked in
// src/shared/org-edit.ts).

import { errorMessage } from "../shared/errors.ts";
import { tagError, tagOf } from "../shared/org.ts";
import { markdownLink, noteLink } from "../view/agent-links.ts";
import type { OrgChangeAnswer, OrgTreeJson, Place } from "../view/org.ts";
import { AnswerError, getJson, postJson } from "./agent-panel.ts";
import { askConfirm } from "./confirm-dialog.ts";
import { copyToClipboard } from "./keyboard.ts";
import { pickLabels } from "./labels.ts";
import { openPalette, type PaletteEntry } from "./palette.ts";

/** The answers of a change that a page takes: a done change, and an overlap, which an edit shows. */
export type Taken = Extract<OrgChangeAnswer, { kind: "done" | "overlap" }>;

/**
 * Sends a change to POST /api/org/<what>. Returns its answer, also the one
 * of a refused or a changed change, or else why the request failed, which
 * is "" once `signal` aborted.
 */
export async function sendChange(
  what: "note" | "notes" | "file",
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

/**
 * C-c C-w, as org's refile (D30): the palette lists the notes folder's
 * files, each with its headings as their outline path (GET
 * /api/org/tree?headings). RET on a file runs `move` with the file's end,
 * where the note goes as a top heading, and on a heading with a place
 * under it. The note and its subtree are no place for it.
 */
export async function pickMovePlace(
  note: { file: string; start: number; id: string | null; title: string },
  move: (to: Place, where: string) => void,
  say: (text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  let tree: OrgTreeJson;
  try {
    tree = await getJson<OrgTreeJson>("/api/org/tree?headings", signal);
  } catch (err) {
    if (!signal.aborted)
      say(`Reading the notes folder failed: ${errorMessage(err)}`);
    return;
  }
  const entries: PaletteEntry[] = [];
  for (const { path, title, matches = [], version = "" } of tree.files) {
    entries.push({
      label: path,
      detail: title ?? "",
      aside: "at its end",
      section: path,
      run: () => move({ file: path, under: null }, path),
    });
    /** The headings above the current one, deepest last. */
    const above: { level: number; title: string }[] = [];
    /** While above 0, the headings deeper than it are the note's own. */
    let own = 0;
    for (const h of matches) {
      if (own && h.level > own) continue;
      own = 0;
      if (
        path === note.file &&
        (note.id ? h.id === note.id : h.start === note.start)
      ) {
        own = h.level;
        continue;
      }
      while ((above.at(-1)?.level ?? 0) >= h.level) above.pop();
      above.push({ level: h.level, title: h.title });
      const outline = above.map((a) => a.title).join(" / ");
      entries.push({
        label: outline,
        section: path,
        match: `${path} ${outline}`,
        run: () =>
          move(
            {
              file: path,
              under: h.id ? { id: h.id } : { at: h.start, version },
            },
            `${path} / ${outline}`,
          ),
      });
    }
  }
  openPalette(entries, `Move ${note.title} to`, { signal });
}

/**
 * k: asks before a heading, with the `below` headings under it, moves from
 * `file` into trash.org (D31), or with `erase` (C-u k) goes for good.
 */
export function askDelete(
  heading: { title: string; file: string; below: number },
  signal: AbortSignal,
  erase = false,
): Promise<boolean> {
  const { title, file, below } = heading;
  const under = below
    ? `, with the ${below} ${below === 1 ? "heading" : "headings"} under it`
    : "";
  return askConfirm(
    erase
      ? {
          question: "Erase this heading for good?",
          title,
          detail: `It goes from ${file}${under}, with no copy in trash.org.`,
          yes: "Erase",
        }
      : {
          question: "Delete this heading?",
          title,
          detail: `It moves from ${file} into trash.org${under}.`,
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
