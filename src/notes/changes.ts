// The changes of a note, as changes of the files of the notes folder
// (ORG-NOTES.org, "Files", "The accept", "The sync with the file system").
// The server's routes and `ama notes` on each machine run the same ones.
//
// One idea carries them: a change reads the file, makes the new text from
// what it read with an edit of org-edit.ts, and writes it by naming the text
// that it read (rule 2). When the file changed in between, the write changes
// nothing, and the change starts again from a new read, up to TRIES times.
//
// A caller names a heading by its ID, which ama writes into each note that it
// makes (D6). A heading that Robert wrote has none, and ama writes none just
// to change it. Such a heading is named by its place in the text that the
// caller read, with that text's version: a change finds it only in that very
// text, so a change of the file can never make it hit another heading.

import { agentId } from "../shared/ids.ts";
import {
  type Heading,
  type Org,
  parseOrg,
  type Tie,
  type TodoWords,
} from "../shared/org.ts";
import {
  addHeading,
  clearDone,
  cutSubtree,
  type NewNote,
  noteText,
  OrgEditError,
  putSubtree,
  replaceNoteText,
  setDone,
  setProperty,
  setTags,
  tieProperties,
  timestamp,
} from "../shared/org-edit.ts";
import type { Edit, Name, Place } from "../view/org.ts";
import { readText, writeText } from "./files.ts";
import { mergeTexts } from "./merge.ts";

/** The notes folder, and the TODO words of a file without a #+TODO line (D47). */
export interface Folder {
  dir: string;
  todo: TodoWords;
}

/** A new note (D25, D26): the caller makes its title and its text. */
export type Note = Omit<NewNote, "properties"> & { tie?: Tie | null };

/**
 * The result of a change. `texts` holds the text of each file that it wrote,
 * by the file's path. Only a move or a delete that failed halfway wrote and
 * did not finish: its message says that the note stands in both files.
 *
 * - done: the change is made. A new note has its `id`.
 * - overlap: the edit and the file changed the same lines. Nothing is
 *   written. `text` is the merge with marks, and `base` the text of the
 *   file that it merged, which the next accept starts from.
 * - changed: the file changed in every try, or the heading or the file is
 *   no longer there for sure. The caller reads the file again.
 * - refused: org or the folder does not take the change, for the reason of
 *   the message.
 */
export type Result = { texts: Record<string, string> } & (
  | { kind: "done"; id?: string }
  | { kind: "overlap"; text: string; base: string }
  | { kind: "changed" | "refused"; message: string }
);

/** How often a change reads and writes before it gives up on a file that keeps changing. */
const TRIES = 5;

/** The files that ama makes when a note first goes there (D7, D30, D31). */
export const INBOX = "inbox.org";
export const TRASH = "trash.org";

/** A version of a text, which a caller passes back to name a heading without an ID. */
export const textVersion = (text: string): string =>
  Bun.hash(text).toString(36);

/**
 * A new note in a file (D7, D25, D26), made at `time` (D51), with an ID made
 * from its title (D6).
 */
export async function addNote(
  folder: Folder,
  { file, under }: Place,
  { tie, ...note }: Note,
  time: Date,
): Promise<Result> {
  // Once, so that each try writes the same ID.
  const id = agentId(note.title);
  const properties = {
    ID: id,
    CREATED: timestamp(time),
    ...(tie && tieProperties(tie)),
  };
  const result = await changeFile(folder, file, true, (org) =>
    addHeading(org, under && find(org, under), { ...note, properties }),
  );
  return result.kind === "done" ? { ...result, id } : result;
}

/**
 * A card's edit of a note's title and text (D41, D33), in the form of
 * noteText: merged by lines with the note as it is now in the file.
 */
export function editNote(
  folder: Folder,
  file: string,
  name: Name,
  edit: Edit,
): Promise<Result> {
  return changeFile(folder, file, false, async (org) => {
    const heading = find(org, name);
    const now = noteText(org, heading);
    // With a line break at each end, so that a line added at the end is no
    // change of the last line.
    const merged = await mergeTexts(
      `${edit.start}\n`,
      `${edit.edited}\n`,
      `${now}\n`,
    );
    const text = merged.text.replace(/\n$/, "");
    return merged.conflict
      ? { kind: "overlap", text, base: now, texts: {} }
      : replaceNoteText(org, heading, text);
  });
}

/**
 * The accept of an edit of a whole file (D33, "The accept"): merged by
 * lines with the file as it is now. An edit that started empty may make
 * inbox.org, as a capture there does (D30).
 */
export function acceptFile(
  folder: Folder,
  file: string,
  edit: Edit,
): Promise<Result> {
  return changeFile(folder, file, edit.start === "", async (org) => {
    const merged = await mergeTexts(edit.start, edit.edited, org.text);
    return merged.conflict
      ? { kind: "overlap", text: merged.text, base: org.text, texts: {} }
      : merged.text;
  });
}

/**
 * The note's ID, which a link to it names (D6, D10): the one that it has,
 * or else a new one, made from its title as a new note's is, and written
 * into its drawer.
 */
export async function giveId(
  folder: Folder,
  file: string,
  name: Name,
): Promise<Result> {
  /** The ID that the last try made, which is the one that it wrote. */
  let made = "";
  const result = await changeFile(folder, file, false, (org) => {
    const heading = find(org, name);
    if (heading.id) return { kind: "done", id: heading.id, texts: {} };
    made = agentId(heading.title);
    return setProperty(org, heading, "ID", made);
  });
  return result.kind === "done" && !result.id
    ? { ...result, id: made }
    : result;
}

/** The note done at `time` (D50). */
export function markDone(
  folder: Folder,
  file: string,
  name: Name,
  time: Date,
): Promise<Result> {
  return changeFile(folder, file, false, (org) =>
    setDone(org, find(org, name), time),
  );
}

/** The note open again (D50). */
export function markOpen(
  folder: Folder,
  file: string,
  name: Name,
): Promise<Result> {
  return changeFile(folder, file, false, (org) =>
    clearDone(org, find(org, name)),
  );
}

/**
 * The heading's own tags with `add` and without `remove` (D50). Its tags as
 * they are at the write count, so a change of the tags in between stays.
 */
export function tagNote(
  folder: Folder,
  file: string,
  name: Name,
  { add, remove }: { add: string[]; remove: string[] },
): Promise<Result> {
  return changeFile(folder, file, false, (org) => {
    const heading = find(org, name);
    const kept = heading.tags.filter((tag) => !remove.includes(tag));
    const added = add.filter((tag) => !kept.includes(tag));
    return setTags(org, heading, [...kept, ...added]);
  });
}

/** The note's subtree under another heading, or at the end of a file, of this file or of another one (D30). */
export function moveNote(
  folder: Folder,
  file: string,
  name: Name,
  to: Place,
): Promise<Result> {
  if (to.file !== file) return relocate(folder, file, name, to, (s) => s);
  return changeFile(folder, file, false, (org) => {
    const heading = find(org, name);
    const parent = to.under && find(org, to.under);
    const inside = org.headings.filter(
      (h) => h.start >= heading.start && h.start < heading.end,
    );
    if (parent && inside.includes(parent))
      throw new OrgEditError("a note cannot move under itself");
    const { text, subtree } = cutSubtree(org, heading);
    const cut = parseOrg(text, org.todo);
    // In the text without the subtree, each heading after it moved up by the
    // count of the subtree's headings.
    const under =
      parent &&
      (cut.headings[
        parent.index < heading.index
          ? parent.index
          : parent.index - inside.length
      ] as Heading);
    return putSubtree(cut, under, subtree);
  });
}

/**
 * The note's subtree at the end of trash.org, at the first level, with the
 * property AMA_DELETED_FROM, which names its file and the time (D31).
 */
export async function deleteNote(
  folder: Folder,
  file: string,
  name: Name,
  time: Date,
): Promise<Result> {
  if (file === TRASH)
    return refused(`the note is in ${TRASH} already: empty it in the file`);
  return relocate(
    folder,
    file,
    name,
    { file: TRASH, under: null },
    (subtree, todo) => {
      const sub = parseOrg(subtree, todo);
      const value = `${file} ${timestamp(time)}`;
      return setProperty(
        sub,
        sub.headings[0] as Heading,
        "AMA_DELETED_FROM",
        value,
      );
    },
  );
}

/** The note's subtree out of its file, with no copy in trash.org: C-u k. */
export function eraseNote(
  folder: Folder,
  file: string,
  name: Name,
): Promise<Result> {
  return changeFile(
    folder,
    file,
    false,
    (org) => cutSubtree(org, find(org, name)).text,
  );
}

/**
 * The note's subtree from its file into another one, changed by `change`.
 * Two writes, which nothing makes one: first the copy in the other file, and
 * then the cut here, and only of the subtree that was copied. So a failure
 * between the two leaves the note in both files, and never loses it.
 */
async function relocate(
  folder: Folder,
  file: string,
  name: Name,
  to: Place,
  change: (subtree: string, todo: TodoWords) => string,
): Promise<Result> {
  let subtree: string;
  let todo: TodoWords;
  try {
    const read = await readText(folder.dir, file);
    if (!read) return changed(`${file} is not there`);
    const org = parseOrg(read.text, folder.todo);
    subtree = cutSubtree(org, find(org, name)).subtree;
    todo = org.todo;
  } catch (err) {
    return failure(err);
  }
  const copy = await changeFile(folder, to.file, true, (org) =>
    putSubtree(org, to.under && find(org, to.under), change(subtree, todo)),
  );
  if (copy.kind !== "done") return copy;
  const cut = await changeFile(folder, file, false, (org) => {
    const now = cutSubtree(org, find(org, name));
    if (now.subtree !== subtree)
      throw new Gone(`the note changed in ${file} during the move`);
    return now.text;
  });
  if (cut.kind !== "changed" && cut.kind !== "refused")
    return { ...cut, texts: { ...copy.texts, ...cut.texts } };
  return {
    kind: cut.kind,
    message: `${cut.message}: the note is now in both ${to.file} and ${file}`,
    texts: copy.texts,
  };
}

/** No heading is the named one for sure, or the file is gone: the caller reads it again. */
class Gone extends Error {}

/**
 * One change of a file: reads it, makes the new text with `make`, and writes
 * it in place of the text that it read, or tries again when the file changed
 * in between. A missing file answers changed. With `adds`, a note goes into
 * the file: then inbox.org and trash.org start empty, since ama makes them
 * when a note first goes there, and another missing file is refused. `make`
 * throws an OrgEditError for a refusal, and Gone when the heading is not
 * there, and it can answer a Result instead of a text, which ends the change
 * without a write.
 */
async function changeFile(
  folder: Folder,
  file: string,
  adds: boolean,
  make: (org: Org) => string | Result | Promise<string | Result>,
): Promise<Result> {
  for (let tries = 0; tries < TRIES; tries++) {
    const read = await readText(folder.dir, file);
    if (!read && !adds) return changed(`${file} is not there`);
    // A note can go only into a file that is there, or that ama makes (D30).
    if (!read && file !== INBOX && file !== TRASH)
      return refused(
        `${file} is not there: ama makes only ${INBOX} and ${TRASH}, so make the file first`,
      );
    const old = read?.text ?? null;
    let text: string | Result;
    try {
      text = await make(parseOrg(old ?? "", folder.todo));
    } catch (err) {
      return failure(err);
    }
    if (typeof text !== "string") return text;
    if (text === old) return { kind: "done", texts: {} };
    if (await writeText(folder.dir, file, text, old))
      return { kind: "done", texts: { [file]: text } };
  }
  return changed(`${file} changed in each of ${TRIES} tries`);
}

/** The heading that `name` names in the parsed file. Throws Gone when no heading is that one for sure. */
function find(org: Org, name: Name): Heading {
  if ("id" in name) {
    const found = org.headings.filter((h) => h.id === name.id);
    if (found.length > 1) {
      throw new OrgEditError(
        `${found.length} headings have the ID ${name.id}: give each its own`,
      );
    }
    if (!found[0]) throw new Gone(`no heading has the ID ${name.id}`);
    return found[0];
  }
  if (textVersion(org.text) !== name.version)
    throw new Gone("the file changed since it was read");
  const heading = org.headings.find((h) => h.start === name.at);
  // The text is the one that the caller read, so the caller named no heading.
  if (!heading) throw new OrgEditError(`no heading starts at ${name.at}`);
  return heading;
}

const changed = (message: string): Result => ({
  kind: "changed",
  message,
  texts: {},
});
const refused = (message: string): Result => ({
  kind: "refused",
  message,
  texts: {},
});

/** The result of a change that `err` ended, or `err` again for a bug. */
function failure(err: unknown): Result {
  if (err instanceof OrgEditError) return refused(err.message);
  if (err instanceof Gone) return changed(err.message);
  throw err;
}
