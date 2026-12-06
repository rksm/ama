// The accept and the reject of an edit of org source (ORG-NOTES.org, "The
// accept", D33, D42, D45), which the notes page's edit of a file
// (notes-edit.ts) and a card's edit of a note (card-edit.ts) share.
//
// An edit is two texts: the text at its start, and the editor's. The accept
// sends both, and the server merges them by lines with the file as it is
// now. When both changed the same lines, the editor gets the merge with its
// marks, and the merge's base becomes the start of the next accept, which
// refuses while a mark is left. The reject asks first when the text changed.

import { NAMED_MARK } from "../view/org.ts";
import type { TextEditor } from "./agent-panel.ts";
import { askConfirm } from "./confirm-dialog.ts";
import { cancel } from "./keyboard.ts";
import { lineOf } from "./notes-places.ts";
import type { Taken } from "./org-change.ts";

/** What the accept and the reject need of an open edit. The accept changes `start` and `busy`. */
export interface Accepting {
  editor: TextEditor;
  /** The text that the next accept starts from: the one at the edit's start, or an overlap's base. */
  start: string;
  /** What the accept waits for, or null. */
  busy: string | null;
  /** A new note's draft (card-draft.ts): its text at the start writes too, and only an empty text is no change. */
  fresh?: boolean;
}

/**
 * C-c C-c: refuses while a conflict mark is left, and else sends the edit.
 * Answers "done" when the file has it, "same" when nothing changed, or a
 * draft is empty,
 * "overlap" when the editor holds the merge with its marks, and "kept" when
 * the edit stays as it was: after a refusal, which the echo area names, or
 * a failed change, which the page's notice names.
 */
export async function acceptEdit(
  edit: Accepting,
  hooks: {
    /** Sends the edit's two texts. */
    send: (start: string, edited: string) => Promise<Taken | string>;
    /** Whether the edit is still open, after the send. */
    open: () => boolean;
    /** Puts the cursor at the place, and its line in view. */
    put: (pos: number) => void;
    say: (text: string, stay?: boolean) => void;
    what: string;
  },
): Promise<"done" | "same" | "overlap" | "kept"> {
  const { editor } = edit;
  const { say } = hooks;
  if (edit.busy) {
    say(edit.busy);
    return "kept";
  }
  const mark = toMark(edit, hooks.put);
  if (mark !== null) {
    say(
      `Line ${mark} holds a conflict mark: keep the version that stays, and take out the marks`,
      true,
    );
    return "kept";
  }
  const text = editor.box.value;
  if (edit.fresh ? !text.trim() : text === edit.start) return "same";
  edit.busy = "The accept is on its way";
  editor.box.readOnly = true;
  say(`Writing ${hooks.what}…`, true);
  const answer = await hooks.send(edit.start, text);
  if (!hooks.open()) return "kept";
  edit.busy = null;
  editor.box.readOnly = false;
  say("");
  if (typeof answer === "string") return "kept";
  if (answer.kind === "done") return "done";
  edit.start = answer.base;
  editor.editor.setValue(answer.text);
  say(
    `The file changed the same lines as the edit. Both versions stand between marks from line ${toMark(edit, hooks.put)}: keep one, take out the marks, and accept again`,
    true,
  );
  return "overlap";
}

/** Puts the cursor on the first conflict mark of the edit's text, and returns its line, or null without a mark. */
function toMark(edit: Accepting, put: (pos: number) => void): number | null {
  const text = edit.editor.box.value;
  const at = NAMED_MARK.exec(text)?.index;
  if (at === undefined) return null;
  put(at);
  return lineOf(text, at);
}

/**
 * ESC, C-g, and C-c C-k: whether the edit may end without a write. With
 * `ask`, selected text goes first, and a changed text asks (D45). A busy
 * edit stays, which the echo area says.
 */
export async function mayDrop(
  edit: Accepting,
  ask: boolean,
  title: string,
  say: (text: string) => void,
  signal: AbortSignal,
): Promise<boolean> {
  const { box } = edit.editor;
  if (edit.busy) {
    say(edit.busy);
    return false;
  }
  if (ask && box.selectionStart !== box.selectionEnd) {
    cancel();
    return false;
  }
  if (!ask || box.value === edit.start) return true;
  return askConfirm(
    {
      question: "Drop the edit?",
      title,
      detail:
        "Its changes go, and the file stays as it is on disk. C-c C-c accepts them.",
      yes: "Drop",
    },
    signal,
  );
}
