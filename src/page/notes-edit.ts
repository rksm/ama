// The edit of the notes page's document (ORG-NOTES.org, "The notes page",
// "The edit", and "The accept"): the whole file as org source, in the org
// editor of createTextEditor, in the place of the rendered document (D17).
//
// The one idea: an edit is two texts, the file's text at its start and the
// edited text, and nothing is written before an accept sends both. The
// server merges them by lines with the file as it is now (D33). So a change
// of the file on disk during the edit changes nothing here, and an overlap
// gives the edit the merged text with its marks and a new start: the base
// that the server merged from.
//
// The edit owns its editor, its two texts, and its part of the mode line.
// The page (notes.ts) owns the rest: it hides the rendered document while
// an edit is open, sends the accept (options.change), shows the edit's
// headings in its tree at a pause in the typing (options.onPause), and puts
// the document's cursor and scroll back at the end (options.onEnd). A place
// crosses the switch as an Anchor (notes-document.ts): a place in the text
// and its line's height in the window, from the top of the document's box,
// which the edit's box covers (D19).
//
// The page around the editor adds no cost at each key (D48, F20): a key
// only marks the text as changed, and the parse for the tree waits for a
// pause. The editor's text is set whole only at the start and after an
// overlap, since a script that sets it takes 340 ms at 2 MB.

import {
  type HeadingMove,
  headingMove,
  type Org,
  parseOrg,
  type TodoWords,
} from "../shared/org.ts";
import type { AcceptRequest } from "../view/org.ts";
import { createTextEditor, type TextEditor } from "./agent-panel.ts";
import { blurEditor, editorTopOf, focusEditor } from "./edit-place.ts";
import { ACCEPT_BUTTON } from "./html.ts";
import { echo } from "./keyboard.ts";
import type { Anchor } from "./notes-document.ts";
import { acceptEdit, mayDrop } from "./org-accept.ts";
import type { Taken } from "./org-change.ts";
import { savedNotesCompletion } from "./start.ts";

/** Where the document goes at the end of an edit: its cursor, and the line that keeps its height, as places in `text`. */
export interface EditEnd {
  text: string;
  cursor: number | null;
  anchor: Anchor | null;
}

/**
 * What a reload and the window's memory keep of an open edit. The places
 * of `before` name the start's text, which it holds once.
 * lessismore: the reload snapshot holds the file twice, which for a file of
 * 2 MB nears sessionStorage's limit, and a snapshot that does not fit
 * reloads the page without one. Revisit when Robert loses such an edit.
 */
export interface SavedEdit {
  path: string;
  /** The text that the next accept starts from: the file's at the edit's start, or an overlap's base. */
  start: string;
  text: string;
  selection: [number, number];
  scroll: number;
  /** Where the document goes back to at a reject. */
  before: Omit<EditEnd, "text">;
}

export interface NotesEdit {
  /** The edited file's path, or null while no edit is open. */
  path(): string | null;
  /** The edit's text as the last pause parsed it, for the tree, or null. */
  org(): Org | null;
  /** Opens the edit of the file at `path`, whose text is `before.text`, with the cursor and its line where `before` names them. */
  start(path: string, before: EditEnd): void;
  /** Opens an edit again as a reload saved it. */
  restore(saved: SavedEdit): void;
  /** Gives the editor the keys. */
  focus(): void;
  /** The editor, for the writing aids, while it has the focus. */
  text(): TextEditor | null;
  /**
   * The tree selected the row of the heading `index` of org(), or of the
   * file's own text for -1: the cursor goes to its line's start, at the
   * window's top, unless it is in that heading already.
   */
  goTo(index: number): void;
  /** The edit's text as it is now, parsed, or null. */
  current(): Org | null;
  /** The text cursor's place: the moving end of the selection, or null. */
  cursorPos(): number | null;
  /**
   * Org's moves between headings: the text cursor to the line of the
   * heading that `count` moves reach (headingMove). Returns false where
   * there is none.
   */
  moveHeading(move: HeadingMove, count: number): boolean;
  /** M-j's pick: the text cursor to the heading's line that starts at `start`. */
  goToHeading(start: number): void;
  /** C-c C-c: sends the edit, and ends it once the file has it (D33). */
  accept(): Promise<void>;
  /** ESC, C-g, and C-c C-k: ends the edit without a write. With `ask`, a selection goes first, and a changed text asks (D45). */
  reject(ask: boolean): Promise<void>;
  snapshot(): SavedEdit | null;
  /** The open edit for the window's memory, or null when its two texts are too large for it (KEEP_LIMIT). */
  kept(): SavedEdit | null;
}

/**
 * The most characters that the two texts of an edit in the window's memory
 * hold together. The memory lives in sessionStorage, whose limit is a few
 * MB for the whole tab.
 */
const KEEP_LIMIT = 1_000_000;

/** The pause in the typing and the moves after which the tree shows the edit, in ms. */
const PAUSE_MS = 300;

/** The text's padding in the box. The top one is where the line of a heading that the tree picks stands. */
const PADDING = { top: 18, side: 26 };

export function createEdit(options: {
  /** The element that holds the editor. It covers the document's box. */
  host: HTMLElement;
  /** The document's box, whose top the anchors' heights start from. */
  docEl: HTMLElement;
  /** The mode line's segment of the edit. */
  state: HTMLElement;
  /** The TODO words of a file without a #+TODO line. */
  todo: () => TodoWords;
  /** Sends the accept: POST /api/org/file, as notes.ts's change does. */
  change: (body: AcceptRequest) => Promise<Taken | string>;
  /**
   * A pause after a change or a move: the cursor is in the heading `index`
   * of org(), or -1 before the first. `parsed` says that org() is new.
   */
  onPause: (index: number, parsed: boolean) => void;
  /** The edit ended: the document shows again, at `end`. */
  onEnd: (end: EditEnd) => void;
  /** Whether the editor may take the focus, as only in the active window. */
  mayFocus: () => boolean;
  signal: AbortSignal;
}): NotesEdit {
  const { host, docEl, signal } = options;
  const say = (text: string, stay = false) => echo(text, stay, signal);

  /** The open edit. */
  let edit: {
    path: string;
    editor: TextEditor;
    start: string;
    before: EditEnd;
    org: Org;
    /** Whether the text changed since the last parse. */
    stale: boolean;
    /** Whether the text differs from the start, as far as the last pause knows. */
    changed: boolean;
    /** What the accept waits for, or null. */
    busy: string | null;
    pause: ReturnType<typeof setTimeout> | undefined;
  } | null = null;

  function showState(): void {
    options.state.hidden = !edit;
    options.state.textContent = edit?.changed ? "Editing *" : "Editing";
  }

  /** The window's top of the character at `pos` in the editor's copy, or of its line. */
  const topOf = (editor: TextEditor, pos: number): number =>
    editorTopOf(editor, pos) ?? editor.box.getBoundingClientRect().top;

  /** Scrolls the editor's text until the place `pos` stands `y` pixels below the document's top. */
  function scrollTo(editor: TextEditor, pos: number, y: number): void {
    editor.scrollTop +=
      topOf(editor, pos) - docEl.getBoundingClientRect().top - y;
  }

  /** The cursor at `pos`, with its line at the window's top. */
  function toTop(editor: TextEditor, pos: number): void {
    editor.box.setSelectionRange(pos, pos);
    scrollTo(editor, pos, PADDING.top);
  }

  /**
   * The cursor at `pos`, and its line scrolled to the editor's middle only
   * when it is out of view, as Emacs does with a point that left the window.
   */
  function toLine(editor: TextEditor, pos: number): void {
    editor.box.setSelectionRange(pos, pos);
    const frame = editor.box.getBoundingClientRect();
    const line =
      Number.parseFloat(getComputedStyle(editor.box).lineHeight) || 20;
    const y = topOf(editor, pos);
    if (y >= frame.top && y + line <= frame.bottom) return;
    const docTop = docEl.getBoundingClientRect().top;
    scrollTo(editor, pos, frame.top - docTop + (frame.height - line) / 2);
  }

  /** Where the editor's cursor and its line stand: the cursor's line, or else the first line in view. */
  function here(editor: TextEditor): EditEnd {
    const { box } = editor;
    const text = box.value;
    const at = cursor(box);
    const top = docEl.getBoundingClientRect().top;
    const frame = box.getBoundingClientRect();
    const y = topOf(editor, at);
    if (y >= frame.top && y < frame.bottom)
      return { text, cursor: at, anchor: { pos: at, y: y - top } };
    const first = editor.org?.shown(frame)[0]?.[0] ?? at;
    return {
      text,
      cursor: at,
      anchor: { pos: first, y: topOf(editor, first) - top },
    };
  }

  /** Where the text field's cursor stands: the moving end of its selection. */
  const cursor = (box: HTMLTextAreaElement) =>
    box.selectionDirection === "backward"
      ? box.selectionStart
      : box.selectionEnd;

  /** The text as it is now, parsed: the last pause's parse, unless the text changed since. */
  function current(): Org | null {
    if (!edit) return null;
    return edit.stale
      ? parseOrg(edit.editor.box.value, options.todo())
      : edit.org;
  }

  /** The heading of `org` that holds the place `pos`, or -1 before the first. */
  const holder = (org: Org, pos: number) =>
    org.headings.findLastIndex((h) => h.start <= pos);

  /** At a pause: parses a changed text, and tells the page where the cursor is. */
  function pause(): void {
    if (!edit) return;
    const { editor } = edit;
    const parsed = edit.stale;
    if (parsed) {
      const text = editor.box.value;
      const { todo } = edit.org;
      edit.org = parseOrg(text, options.todo());
      edit.stale = false;
      edit.changed = text !== edit.start;
      // New TODO words draw every heading's row again.
      if (JSON.stringify(edit.org.todo) !== JSON.stringify(todo))
        editor.org?.setTodoWords(edit.org.todo);
      showState();
    }
    options.onPause(holder(edit.org, editor.box.selectionStart), parsed);
  }
  function schedule(): void {
    if (!edit) return;
    clearTimeout(edit.pause);
    edit.pause = setTimeout(pause, PAUSE_MS);
  }

  function open(path: string, start: string, text: string, before: EditEnd) {
    const org = parseOrg(text, options.todo());
    // The prompt box's frame, as the conversation's block editor has it.
    host.innerHTML = `<div class="prompt-box"><div class="prompt-editor"></div></div>${ACCEPT_BUTTON}`;
    const acceptButton = host.querySelector(
      "button.accept",
    ) as HTMLButtonElement;
    // The editor takes its height from its part as it starts.
    host.hidden = false;
    const editor = createTextEditor({
      parent: host.querySelector(".prompt-editor") as HTMLElement,
      label: `The org source of ${path}`,
      placeholder: "",
      padding: `${PADDING.top}px ${PADDING.side}px`,
      onChange: () => {
        if (!edit || edit.editor !== editor) return;
        edit.stale = true;
        if (!edit.changed) {
          edit.changed = true;
          showState();
        }
        schedule();
      },
      // No agent: the completion offers the words of the text and the
      // snippets, and Copilot gets the text around the cursor.
      agent: () => null,
      entries: () => [],
      completion: savedNotesCompletion,
      maxHeight: () => host.clientHeight,
      acceptButton,
      refusal: () => edit?.busy ?? null,
      owner: () => (edit?.editor === editor ? path : ""),
      org: org.todo,
    });
    host.prepend(editor.completion.node);
    editor.editor.setValue(text);
    edit = {
      path,
      editor,
      start,
      before,
      org,
      stale: false,
      changed: text !== start,
      busy: null,
      pause: undefined,
    };
    editor.box.addEventListener("selectionchange", schedule, { signal });
    showState();
    return editor;
  }

  /** Ends the edit: the editor goes, and the page shows the document at `end`. */
  function end(end: EditEnd, message: string): void {
    if (!edit) return;
    const { editor } = edit;
    clearTimeout(edit.pause);
    edit = null;
    blurEditor(host);
    editor.reset();
    editor.destroy();
    host.replaceChildren();
    host.hidden = true;
    showState();
    options.onEnd(end);
    if (message) say(message);
  }
  signal.addEventListener("abort", () => {
    if (!edit) return;
    clearTimeout(edit.pause);
    edit.editor.reset();
    edit.editor.destroy();
  });

  function focus(): void {
    const box = edit?.editor.box;
    if (!box || !options.mayFocus()) return;
    focusEditor(box);
  }

  return {
    path: () => edit?.path ?? null,
    org: () => edit?.org ?? null,
    start(path, before) {
      if (edit) return;
      const editor = open(path, before.text, before.text, before);
      focus();
      // The cursor goes to the place whose line keeps its height: the
      // document's cursor, or else the line at its top.
      const at = before.anchor ?? { pos: before.cursor ?? 0, y: PADDING.top };
      editor.box.setSelectionRange(at.pos, at.pos);
      scrollTo(editor, at.pos, at.y);
      say(
        2 * before.text.length < KEEP_LIMIT
          ? "C-c C-c accepts the edit, ESC or C-c C-k rejects it"
          : "C-c C-c accepts the edit, ESC or C-c C-k rejects it. This file is too large to keep its edit when the window shows another page",
      );
    },
    restore(saved) {
      if (edit) return;
      const before = { ...saved.before, text: saved.start };
      const editor = open(saved.path, saved.start, saved.text, before);
      focus();
      editor.box.setSelectionRange(...saved.selection);
      editor.scrollTop = saved.scroll;
    },
    focus,
    text: () =>
      edit && document.activeElement === edit.editor.box ? edit.editor : null,
    current,
    cursorPos: () => (edit ? cursor(edit.editor.box) : null),
    moveHeading(move, count) {
      const org = current();
      const box = edit?.editor.box;
      const target = org && box && headingMove(org, cursor(box), move, count);
      if (target && edit) toLine(edit.editor, target.start);
      return Boolean(target);
    },
    goToHeading(start) {
      if (!edit) return;
      toLine(edit.editor, start);
      focus();
    },
    goTo(index) {
      if (!edit) return;
      const { editor, org } = edit;
      if (holder(org, editor.box.selectionStart) === index) return;
      toTop(editor, index < 0 ? 0 : (org.headings[index]?.start ?? 0));
    },
    async accept() {
      if (!edit) return;
      const current = edit;
      const { editor, path } = current;
      const result = await acceptEdit(current, {
        send: (start, edited) => options.change({ path, start, edited }),
        open: () => edit === current,
        put: (pos) => toTop(editor, pos),
        say,
        what: path,
      });
      if (edit !== current) return;
      if (result === "done") return end(here(editor), `Wrote ${path}`);
      if (result === "same") return end(here(editor), "Nothing changed");
      if (result === "overlap") {
        current.stale = true;
        current.changed = true;
        showState();
        // The pause gives the tree and the window's memory the new start.
        schedule();
      }
      focus();
    },
    async reject(ask) {
      if (!edit) return;
      const current = edit;
      const changed = current.editor.box.value !== current.start;
      const drop = await mayDrop(current, ask, current.path, say, signal);
      if (edit !== current) return;
      if (!drop) return focus();
      end(current.before, changed ? "Dropped the edit" : "");
    },
    snapshot,
    kept() {
      const saved = snapshot();
      return saved && saved.start.length + saved.text.length < KEEP_LIMIT
        ? saved
        : null;
    },
  };

  function snapshot(): SavedEdit | null {
    if (!edit) return null;
    const { box } = edit.editor;
    return {
      path: edit.path,
      start: edit.start,
      text: box.value,
      selection: [box.selectionStart, box.selectionEnd],
      scroll: edit.editor.scrollTop,
      before: { cursor: edit.before.cursor, anchor: edit.before.anchor },
    };
  }
}
