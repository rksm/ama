// A card's edit beside a conversation (ORG-NOTES.org, "A card's edit", D41,
// D42, D45): the note's title on the first line and its text below, as org
// source, in the org editor of createTextEditor, in the place of the card's
// rendered text. The accept and the reject are the notes page's
// (org-accept.ts): the server merges the edit by lines with the file as it
// is now, and changes only the title and the text (D33).
//
// A new note's draft is such an edit too, in a card of its own
// (card-draft.ts), which sends POST /api/org/notes in place of a change.
//
// One card has the edit at a time. cards.ts keeps that card from being
// built again while the notes change around it, and builds it at the end,
// with the cursor on the character where the edit's cursor stood (D19).
// The box grows with its text, up to most of the reading area, and the
// cards below it move down.

import type { TodoWords } from "../shared/org.ts";
import { createTextEditor, type TextEditor } from "./agent-panel.ts";
import { measureField } from "./avy-ui.ts";
import { ACCEPT_BUTTON } from "./html.ts";
import { echo } from "./keyboard.ts";
import type { Draft } from "./new-note.ts";
import { type Accepting, acceptEdit, mayDrop } from "./org-accept.ts";
import type { Taken } from "./org-change.ts";
import { savedNotesCompletion } from "./start.ts";

/** What a reload and the window's memory keep of an open edit: its card, its two texts, its cursor, and a new note's draft. */
export interface SavedCardEdit {
  key: string;
  start: string;
  text: string;
  selection: [number, number];
  draft?: Draft;
}

/** Sends the accept of an edit: its text at the start and as edited. */
export type SendEdit = (
  start: string,
  edited: string,
) => Promise<Taken | string>;

/** The pause in the typing after which the window keeps the edit, in ms. */
const PAUSE_MS = 300;
/** The text's padding in the box. */
const PADDING = "6px 8px";

/** The window's top of the character at `pos` in the editor, or null where it does not show. */
export function topOf(editor: TextEditor, pos: number): number | null {
  const { rangeOf } = measureField(editor.box);
  const range =
    pos < editor.box.value.length
      ? rangeOf([pos, pos + 1])
      : pos > 0
        ? rangeOf([pos - 1, pos])
        : null;
  return range?.getClientRects()[0]?.top ?? null;
}

export interface CardEdit {
  /** The key of the card with the edit, or null. */
  key(): string | null;
  /**
   * Opens the edit in the card `card`, whose note's text was `start` when
   * the edit began, with `text` and the selection in it, and `send` for its
   * accept. With `y`, the cursor's line goes to that top in the window
   * (D19).
   */
  open(
    key: string,
    card: HTMLElement,
    saved: Omit<SavedCardEdit, "key">,
    send: SendEdit,
    y?: number | null,
  ): void;
  /** C-c C-c: sends the edit, and ends it once the file has it. */
  accept(): Promise<void>;
  /** ESC and C-g with `ask`, C-c C-k without: ends the edit without a write. */
  reject(ask: boolean): Promise<void>;
  /** Gives the editor the keys. */
  focus(): void;
  /** The editor, for the writing aids, while it has the focus. */
  text(): TextEditor | null;
  snapshot(): SavedCardEdit | null;
}

export function createCardEdit(options: {
  /**
   * The edit ended: the card shows its note again, with `wrote` as its text
   * when the accept wrote it, and the cursor at `pos` of that text, whose
   * line stood at `y` in the window.
   */
  ended: (
    key: string,
    end: { pos: number; y: number | null; wrote: string | null },
  ) => void;
  /** A pause after a change, and the end: the window keeps the edit, or with null nothing. */
  keep: (saved: SavedCardEdit | null) => void;
  /** The tallest that the box gets, in pixels. */
  tallest: () => number;
  /** Scrolls the window's text by `dy` pixels. */
  scrollBy: (dy: number) => void;
  /** The TODO words of a file without a #+TODO line. */
  todo: () => TodoWords;
  signal: AbortSignal;
}): CardEdit {
  const { signal } = options;
  const say = (text: string, stay = false) => echo(text, stay, signal);

  let edit:
    | (Accepting & {
        key: string;
        host: HTMLElement;
        send: SendEdit;
        draft: Draft | undefined;
        pause: ReturnType<typeof setTimeout> | undefined;
        /** Fits the box when the editor's copy changes without the text, as a suggestion of Copilot does. */
        drawn: MutationObserver;
      })
    | null = null;

  /**
   * The box's height: its text's, with the lines that a suggestion of
   * Copilot adds to the editor's copy, within the box's limits. A text
   * field's scrollHeight is at least its own height, so the measure takes
   * the frame's height away, and puts it back: Copilot asks for this height
   * too, when it draws a suggestion, and sets none.
   */
  function height(host: HTMLElement): number {
    const editor = edit?.host === host ? edit.editor : null;
    if (!editor) return 120;
    const parent = editor.box.closest<HTMLElement>(".prompt-editor");
    const before = parent?.style.height ?? "";
    if (parent) parent.style.height = "0px";
    const text =
      Math.max(editor.box.scrollHeight, editor.editor.preview.scrollHeight) + 2;
    if (parent) parent.style.height = before;
    return Math.max(60, Math.min(text, options.tallest()));
  }

  function end(wrote: string | null, message: string): void {
    if (!edit) return;
    const { key, editor, host } = edit;
    const box = editor.box;
    const pos =
      box.selectionDirection === "backward"
        ? box.selectionStart
        : box.selectionEnd;
    const y = topOf(editor, pos);
    clearTimeout(edit.pause);
    edit.drawn.disconnect();
    edit = null;
    editor.reset();
    editor.destroy();
    host.remove();
    options.keep(null);
    options.ended(key, { pos, y, wrote });
    if (message) say(message);
  }
  signal.addEventListener("abort", () => {
    if (!edit) return;
    clearTimeout(edit.pause);
    edit.drawn.disconnect();
    edit.editor.reset();
    edit.editor.destroy();
  });

  function focus(): void {
    const box = edit?.editor.box;
    if (!box) return;
    // A modal dialog that gave the focus back from a key's handler leaves
    // the field without typed text (AGENTS.md, "Lessons"): a blur mends it.
    box.blur();
    box.focus({ preventScroll: true });
  }

  function snapshot(): SavedCardEdit | null {
    if (!edit) return null;
    const { box } = edit.editor;
    return {
      key: edit.key,
      start: edit.start,
      text: box.value,
      selection: [box.selectionStart, box.selectionEnd],
      ...(edit.draft && { draft: edit.draft }),
    };
  }

  return {
    key: () => edit?.key ?? null,
    open(key, card, saved, send, y) {
      if (edit) return;
      const host = document.createElement("div");
      host.className = "card-edit text-editor";
      // The prompt box's frame, as the notes page's edit has it.
      host.innerHTML = `<div class="prompt-box"><div class="prompt-editor"></div></div>${ACCEPT_BUTTON}`;
      card.querySelector(".card-foot")?.before(host);
      card.classList.add("editing");
      const editor = createTextEditor({
        parent: host.querySelector(".prompt-editor") as HTMLElement,
        label: "The note's title and text, as org source",
        placeholder: "",
        padding: PADDING,
        onChange: () => {
          if (!edit || edit.editor !== editor) return;
          editor.fit();
          clearTimeout(edit.pause);
          edit.pause = setTimeout(() => options.keep(snapshot()), PAUSE_MS);
        },
        // No agent: the completion offers the words of the text and the
        // snippets, and Copilot gets the text around the cursor.
        agent: () => null,
        entries: () => [],
        completion: savedNotesCompletion,
        maxHeight: () => height(host),
        acceptButton: host.querySelector("button.accept") as HTMLButtonElement,
        refusal: () => edit?.busy ?? null,
        owner: () => (edit?.editor === editor ? key : ""),
        org: options.todo(),
      });
      host.prepend(editor.completion.node);
      // A suggestion of Copilot comes and goes without a change of the text.
      const drawn = new MutationObserver(() => {
        if (edit?.editor === editor) editor.fit();
      });
      drawn.observe(editor.editor.preview, { childList: true, subtree: true });
      edit = {
        key,
        host,
        editor,
        drawn,
        start: saved.start,
        busy: null,
        send,
        draft: saved.draft,
        fresh: !!saved.draft,
        pause: undefined,
      };
      editor.editor.setValue(saved.text);
      editor.fit();
      focus();
      editor.box.setSelectionRange(...saved.selection);
      const at = y == null ? null : topOf(editor, saved.selection[1]);
      if (y != null && at !== null) options.scrollBy(at - y);
      say(
        saved.draft
          ? "C-c C-c writes the note, ESC or C-c C-k drops it, C-c C-w picks its file"
          : "C-c C-c accepts the edit, ESC or C-c C-k rejects it",
      );
    },
    async accept() {
      if (!edit) return;
      const current = edit;
      const { editor } = current;
      const result = await acceptEdit(current, {
        send: current.send,
        open: () => edit === current,
        put: (pos) => editor.box.setSelectionRange(pos, pos),
        say,
        what: "the note",
      });
      if (edit !== current) return;
      if (result === "done")
        return end(
          editor.box.value,
          current.draft
            ? `Wrote the note into ${current.draft.file}`
            : "Wrote the note",
        );
      if (result === "same")
        return end(
          null,
          current.draft
            ? "The note was empty: nothing written"
            : "Nothing changed",
        );
      if (result === "overlap") {
        editor.fit();
        options.keep(snapshot());
      }
      focus();
    },
    async reject(ask) {
      if (!edit) return;
      const current = edit;
      const changed = current.editor.box.value !== current.start;
      const title = current.draft
        ? `A new note in ${current.draft.file}`
        : (current.start.split("\n")[0] ?? "");
      const drop = await mayDrop(current, ask, title, say, signal);
      if (edit !== current) return;
      if (!drop) return focus();
      end(
        null,
        current.draft
          ? "Dropped the new note"
          : changed
            ? "Dropped the edit"
            : "",
      );
    },
    focus,
    text: () =>
      edit && document.activeElement === edit.editor.box ? edit.editor : null,
    snapshot,
  };
}
