// A note's two forms, and what the notes page (notes.ts) and the notes
// beside a conversation's blocks (margin-notes.ts) do with a note
// (BRIEF.org, "Notes"). A note is one Markdown text. It shows rendered, and
// the page's point (point.ts) moves through its text as through a
// conversation's blocks. RET or e turns the note into its source, in the
// prompt box's editor (createTextEditor) and its Iosevka, which saves as it
// changes, and ESC turns it back. Both forms stand on one grid of lines: a line of the source
// is a row of the rendered note, a blank line a gap of one row, and a list
// item's text starts where it starts in the source. So a note keeps its
// height, and the cursor its place, when the note changes its form.

import type { Entry } from "../conversation/entries.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type Note,
  type NoteDraft,
  noteTitle,
  sourceAgent,
} from "../view/notes.ts";
import { age, splitName } from "../view/view.ts";
import { markdownLink, noteLink } from "./agent-links.ts";
import {
  AnswerError,
  createTextEditor,
  post,
  postJson,
  type TextEditor,
} from "./agent-panel.ts";
import { pointLine } from "./avy-ui.ts";
import { esc, ICONS, labelChip } from "./html.ts";
import { cancel, copyToClipboard, echo } from "./keyboard.ts";
import { agentLabels, pickLabels } from "./labels.ts";
import { inline } from "./markdown.ts";
import type { MenuItem } from "./menu.ts";
import { openPalette } from "./palette.ts";
import { quoteText } from "./quote.ts";
import { savedCompletion } from "./start.ts";
import { store } from "./store.ts";

/** Where new-note goes: the notes page, which starts a new note's edit. */
export const NEW_NOTE_ADDRESS = "/old-notes#new";

/** The selector of a note's text field, for the "note-editor" keys (KeyPage.notes). */
export const NOTE_FIELD = "textarea.note-src";

/** The icon of the notes, as on the notes page's mode line and a conversation's notes segment. */
export const NOTE_ICON =
  '<svg class="note-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 1.5h6l3 3v10h-9zM9.5 1.5v3h3M5.6 8h4.8M5.6 10.6h4.8"/></svg>';

/** A note's title for a question or a list, cut to `max` characters. */
export function shortTitle(note: Note, max = 44): string {
  const title = noteTitle(note.body);
  return title.length > max ? `${title.slice(0, max - 1)}…` : title;
}

// ---------------------------------------------------------------------------
// The two forms

/** The font of the source in the editor, which the markers' widths come from (note.css). */
const EDIT_FONT = '100px "Ama Sans"';
/** The width of each marker in em, once the edit font loaded. It depends on the font alone. */
const widths = new Map<string, number>();

/** The width of a marker, such as "- ", in the source's font, in em. */
function em(text: string): number {
  if (!document.fonts.check(EDIT_FONT)) {
    // The views render again once the font loaded (onFontLoad).
    void document.fonts.load(EDIT_FONT);
    return text.length * 0.5;
  }
  let width = widths.get(text);
  if (width === undefined) {
    const pen = document.createElement("canvas").getContext("2d");
    if (!pen) return text.length * 0.5;
    pen.font = EDIT_FONT;
    width = pen.measureText(text).width / 100;
    widths.set(text, width);
  }
  return width;
}

/** Calls `render` once the source's font loaded, so the markers take their true widths. */
export function onFontLoad(render: () => void, signal: AbortSignal): void {
  if (!document.fonts.check(EDIT_FONT))
    void document.fonts.load(EDIT_FONT).then(() => {
      if (!signal.aborted) render();
    });
}

/**
 * A list item's marker, in em. A check box's line takes the mean of "[ ]"
 * and "[x]", so its box and its text stand at one place, checked or not.
 */
const markerEm = (mark: string) =>
  /\[.\]/.test(mark)
    ? (em(mark.replace(/\[.\]/, "[ ]")) + em(mark.replace(/\[.\]/, "[x]"))) / 2
    : em(mark);

interface Line {
  kind: "p" | "h" | "quote" | "ul" | "ol" | "task" | "blank" | "fence" | "code";
  /** Where the line starts in the source. */
  at: number;
  /** The length of its marker, such as "- [ ] ". */
  mark: number;
  raw: string;
  /** The line without its marker. */
  text: string;
  indent: number;
  /** An ordered item's number, such as "2.". */
  bullet: string;
  checked: boolean;
}

/** The lines of a source: what each is, where it starts, and how long its marker is. */
function noteLines(body: string): Line[] {
  const out: Line[] = [];
  let at = 0;
  let fence = false;
  for (const raw of body.split("\n")) {
    const line: Line = {
      kind: "p",
      at,
      mark: 0,
      raw,
      text: raw,
      indent: 0,
      bullet: "",
      checked: false,
    };
    const heading = /^#{1,4}\s+/.exec(raw);
    const quote = /^>\s?/.exec(raw);
    const item = /^(\s*)(?:([-*+])\s+(\[[ xX]\](?:\s+|$))?|(\d+[.)])\s+)/.exec(
      raw,
    );
    if (/^```/.test(raw)) {
      line.kind = "fence";
      fence = !fence;
    } else if (fence) line.kind = "code";
    else if (!raw.trim()) line.kind = "blank";
    else if (heading) {
      line.kind = "h";
      line.mark = heading[0].length;
    } else if (quote) {
      line.kind = "quote";
      line.mark = quote[0].length;
    } else if (item) {
      line.kind = item[3] ? "task" : item[4] ? "ol" : "ul";
      line.mark = item[0].length;
      line.indent = item[1]?.length ?? 0;
      line.bullet = item[4] ?? "";
      line.checked = !!item[3] && item[3][1] !== " ";
    }
    line.text = raw.slice(line.mark);
    out.push(line);
    at += raw.length + 1;
  }
  return out;
}

/**
 * The line under the note's text in its element `el` that links the notes
 * whose text links it ("Linked from"). It stays while the note is edited,
 * and the cursor moves through it as through the note's text.
 */
export function showBacklinks(el: HTMLElement, note: Note): void {
  const links = (store.linkedFrom.get(note.id) ?? []).flatMap((id) => {
    const from = store.notes.get(id);
    return from ? [markdownLink(noteTitle(from.body), noteLink(id))] : [];
  });
  const text = links.join(", ");
  let line = el.querySelector<HTMLElement>(":scope > .note-backlinks");
  if (!text) {
    line?.remove();
    return;
  }
  if (line?.dataset.links === text) return;
  if (!line) {
    line = document.createElement("p");
    line.className = "note-backlinks";
    el.querySelector(":scope > .note-text")?.after(line);
  }
  line.dataset.links = text;
  line.innerHTML = `Linked from ${inline(text)}`;
}

/** w l: copies the note's link as Markdown, [its title](ama:note:ID), for a prompt or another note. */
export function copyNoteLink(note: Note): Promise<void> {
  const link = markdownLink(noteTitle(note.body), noteLink(note.id));
  return copied(link, `Copied ${link}`, "the note's link");
}

/**
 * w < and w >: the text selected in the note's rendered text in `host`, or
 * else the note's Markdown, as a quote with the note's link (quote.ts).
 * Null once the echo area said why there is none.
 */
export function noteQuote(note: Note, host: HTMLElement): string | null {
  const selection = document.getSelection();
  const selected = selection && !selection.isCollapsed ? String(selection) : "";
  if (
    selected &&
    !(
      host.contains(selection?.anchorNode ?? null) &&
      host.contains(selection?.focusNode ?? null)
    )
  ) {
    echo("Select text inside the note to quote it");
    return null;
  }
  return quoteText({
    source: noteTitle(note.body),
    link: noteLink(note.id),
    text: selected || note.body.replace(/\n+$/, ""),
  });
}

/** w <: copies the note's quote (noteQuote). */
export function copyNoteQuote(note: Note, host: HTMLElement): Promise<void> {
  const quote = noteQuote(note, host);
  return quote === null
    ? Promise.resolve()
    : copied(quote, "Copied the quote", "the quote");
}

/** Copies `text`, and the echo area says `done`, or why `what` could not be copied. */
async function copied(text: string, done: string, what: string): Promise<void> {
  try {
    await copyToClipboard(text);
    echo(done);
  } catch (err) {
    echo(`Could not copy ${what}: ${errorMessage(err)}`);
  }
}

/**
 * The rendered note. Each line of the source is one element .ln, whose
 * data-s names where its text starts in the source, and each run of blank
 * lines is a gap of as many rows.
 */
export function renderedNote(note: Note): string {
  const { body } = note;
  // A bare ama: link names an agent on the machine of the note's conversation.
  const machine = splitName(
    sourceAgent(note.sources[0]?.link ?? "") ?? "",
  )?.[0];
  if (!body.trim())
    return '<div class="note-md"><p class="empty-note">Empty note</p></div>';
  let html = "";
  let open = "";
  let gap = 0;
  const close = () => {
    if (open) html += `</${open}>`;
    open = "";
  };
  const spacer = () => {
    if (gap) html += `<div class="gap" style="--n:${gap}"></div>`;
    gap = 0;
  };
  const to = (tag: string, attrs = "") => {
    if (open === tag) return;
    close();
    spacer();
    html += `<${tag}${attrs}>`;
    open = tag;
  };
  for (const line of noteLines(body)) {
    const ln = `class="ln" data-s="${line.at + line.mark}"`;
    const text = () => inline(line.text, machine);
    if (line.kind === "blank") {
      close();
      gap++;
    } else if (line.kind === "fence") {
      if (open === "pre") close();
      else to("pre");
    } else if (line.kind === "code")
      html += `<span ${ln}>${esc(line.raw)}</span>\n`;
    else if (line.kind === "h") {
      close();
      spacer();
      html += `<h1 ${ln}>${text()}</h1>\n`;
    } else if (line.kind === "quote") {
      to("blockquote", ` style="--m:${em("> ").toFixed(4)}em"`);
      html += `<span ${ln}>${text()}</span><br>\n`;
    } else if (line.kind === "p") {
      to("p");
      html += `<span ${ln}>${text()}</span><br>\n`;
    } else {
      to("ul");
      const box =
        line.kind === "task"
          ? `<input type="checkbox" tabindex="-1" aria-label="Done"${line.checked ? " checked" : ""}>`
          : "";
      const marker = markerEm(line.raw.slice(line.indent, line.mark));
      const indent = em(" ".repeat(line.indent));
      html += `<li class="${line.kind}" data-n="${esc(line.bullet)}" style="--m:${marker.toFixed(4)}em;--d:${indent.toFixed(4)}em">${box}<span ${ln}>${text()}</span></li>\n`;
    }
  }
  close();
  spacer();
  return `<div class="note-md">${html}</div>`;
}

// ---------------------------------------------------------------------------
// Places in the two forms of a note

const lineEnd = (body: string, start: number) => {
  const end = body.indexOf("\n", start);
  return end < 0 ? body.length : end;
};

/** How far into `source` the text `shown` of its rendered form reaches: the markup in between counts as passed. */
function alignIndex(source: string, shown: string): number {
  let j = 0;
  for (const c of shown) {
    if (/\s/.test(c)) continue;
    const k = source.indexOf(c, j);
    if (k < 0) break;
    j = k + 1;
  }
  let tail = /\s*$/.exec(shown)?.[0].length ?? 0;
  for (; tail > 0 && /[ \t]/.test(source[j] ?? ""); tail--) j++;
  return j;
}

/** The other way: how many letters of `shown` stand before `index` of its source. */
function alignBack(source: string, shown: string, index: number): number {
  let j = 0;
  let i = 0;
  for (; i < shown.length; i++) {
    const c = shown[i] ?? "";
    if (/\s/.test(c)) continue;
    const k = source.indexOf(c, j);
    if (k < 0 || k >= index) break;
    j = k + 1;
  }
  while (i > 0 && /\s/.test(shown[i - 1] ?? "") && j >= index) i--;
  return i;
}

/** The place `offset` letters into the text of `el`. A line break alone is no place. */
function placeIn(el: Element, offset: number): [Node, number] {
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let last: Text | null = null;
  for (
    let n = walk.nextNode() as Text | null;
    n;
    n = walk.nextNode() as Text | null
  ) {
    if (n.data !== "\n") {
      if (offset === n.data.length) {
        // Between two words, a link's first letter is the place, so RET finds the link.
        const next = walk.nextNode() as Text | null;
        if (next && next.data !== "\n" && next.parentElement?.closest("a"))
          return [next, 0];
        return [n, offset];
      }
      if (offset < n.data.length) return [n, Math.max(0, offset)];
      last = n;
    }
    offset -= n.data.length;
  }
  return last ? [last, last.data.length] : [el, 0];
}

/** The index in a note's source for a place in its rendered form, in `host`. */
export function sourceIndex(
  host: Element,
  body: string,
  node: Node,
  offset: number,
): number {
  const all = [...host.querySelectorAll<HTMLElement>(".ln")];
  const element = node instanceof Element ? node : node.parentElement;
  const ln =
    element?.closest<HTMLElement>(".ln") ??
    all.findLast(
      (l) =>
        (l.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !==
        0,
    );
  if (!ln || !host.contains(ln)) return 0;
  const start = Number(ln.dataset.s);
  const line = body.slice(start, lineEnd(body, start));
  if (!ln.contains(node)) return start + line.length;
  const range = document.createRange();
  range.setStart(ln, 0);
  range.setEnd(node, offset);
  return start + alignIndex(line, range.toString());
}

/** The place in a rendered note, in `host`, for an index in its source. */
export function shownPlace(
  host: Element,
  body: string,
  index: number,
): [Node, number] {
  const all = [...host.querySelectorAll<HTMLElement>(".ln")];
  const ln = all.findLast((l) => Number(l.dataset.s) <= index) ?? all[0];
  if (!ln) return placeIn(host, 0);
  const start = Number(ln.dataset.s);
  const line = body.slice(start, lineEnd(body, start));
  const within = Math.max(0, Math.min(index - start, line.length));
  return placeIn(ln, alignBack(line, ln.textContent ?? "", within));
}

/**
 * Puts `children` into `parent` in this order, and moves only those out of
 * place, so a render keeps the focus and the scroll. The cursor of the
 * point (point.ts) stays where it is.
 */
export function placeChildren(
  parent: HTMLElement,
  children: HTMLElement[],
): void {
  const wanted = new Set<Node>(children);
  for (const child of [...parent.children])
    if (!wanted.has(child) && !child.classList.contains("point"))
      child.remove();
  let at = parent.firstElementChild;
  for (const child of children) {
    while (at?.classList.contains("point") && at !== child)
      at = at.nextElementSibling;
    if (child === at) at = at.nextElementSibling;
    else parent.insertBefore(child, at);
  }
}

/**
 * Renders `note` into `host` in place of `old`. A point in the old text
 * stays at its place in the source, as after a change of a box or of the
 * note's state.
 */
export function showNote(host: HTMLElement, note: Note, old?: Note): void {
  const selection = document.getSelection();
  const focus = selection?.focusNode;
  const held =
    old && focus && selection.isCollapsed && host.contains(focus)
      ? sourceIndex(host, old.body, focus, selection.focusOffset)
      : null;
  host.innerHTML = renderedNote(note);
  if (held !== null) selection?.collapse(...shownPlace(host, note.body, held));
}

/**
 * Where the document's selection stands in the rendered note in `host`: an
 * index of the note's source, and the top of its row on the screen. Without
 * a selection there, the end of the note.
 */
export function pointIn(
  host: HTMLElement,
  note: Note,
): { index: number; y?: number } {
  const selection = document.getSelection();
  if (!selection?.focusNode || !host.contains(selection.focusNode))
    return { index: note.body.length };
  const range = document.createRange();
  range.setStart(selection.focusNode, selection.focusOffset);
  const y = range.getClientRects()[0]?.top;
  return {
    index: sourceIndex(
      host,
      note.body,
      selection.focusNode,
      selection.focusOffset,
    ),
    ...(y === undefined ? {} : { y }),
  };
}

/**
 * After an edit ended (NoteEditor.close): the point stands where the caret
 * stood, and `scroller` keeps its row where it was on the screen.
 */
export function pointAfterEdit(
  left: { host: HTMLElement; note: Note; index: number; top: number },
  scroller: HTMLElement,
): void {
  const [node, offset] = shownPlace(left.host, left.note.body, left.index);
  document.getSelection()?.collapse(node, offset);
  const range = document.createRange();
  range.setStart(node, offset);
  const y = range.getClientRects()[0]?.top;
  if (y !== undefined) scroller.scrollTop += y - left.top;
}

/** The check box of the line that holds `index` of a source: where its mark stands, and whether it is on. */
export function taskAt(
  body: string,
  index: number,
): { at: number; on: boolean } | null {
  const start = body.lastIndexOf("\n", index - 1) + 1;
  const m = /^(\s*[-*+]\s+\[)([ xX])\]/.exec(
    body.slice(start, lineEnd(body, start)),
  );
  return m ? { at: start + (m[1]?.length ?? 0), on: m[2] !== " " } : null;
}

/** The body with the box at `at` checked or unchecked. */
const toggledTask = (body: string, task: { at: number; on: boolean }) =>
  `${body.slice(0, task.at)}${task.on ? " " : "x"}${body.slice(task.at + 1)}`;

// ---------------------------------------------------------------------------
// The pieces of a note's head

/** The box that says whether a note is done, and changes it. */
export const doneBox = (note: Note) =>
  `<button type="button" class="note-check${note.done ? " done" : ""}" data-act="done" title="${note.done ? "Done. Make it active again" : "Active. Mark it done"} (x)" aria-label="Done" aria-pressed="${note.done}"></button>`;

/** A note's labels as chips. */
export const noteLabels = (note: Note) =>
  note.labels.length
    ? `<span class="note-tags">${note.labels.map((l) => labelChip(l)).join("")}</span>`
    : "";

/** A note's ⋯ button, whose menu holds its actions (noteMenu), as an agent's row on the overview has one. */
export const NOTE_ACTS =
  '<span class="note-acts"><button type="button" data-act="more" title="Edit, done, labels, delete" aria-label="Actions" aria-haspopup="menu">⋯</button></span>';

/**
 * The items of a note's ⋯ menu, the same on both pages, each with the key
 * of its command as `keyOf` names it. `act` holds what the page does for
 * the note: its edit, its delete, and the way to its block.
 */
export function noteMenu(
  note: Note,
  keyOf: (command: string) => string | undefined,
  act: { edit(): void; remove(): void; source(): void },
  signal: AbortSignal,
): MenuItem[] {
  return [
    { label: "Edit", key: keyOf("edit-note"), run: act.edit },
    {
      label: note.done ? "Make it active again" : "Mark it done",
      key: keyOf("toggle-note-done"),
      run: () => void toggleDone(note, signal),
    },
    {
      label: "Labels…",
      key: keyOf("note-labels"),
      run: () => editNoteLabels(note, signal),
    },
    {
      label: "Go to its block",
      key: keyOf("note-source"),
      disabled: !note.sources.length,
      run: act.source,
    },
    {
      label: "Open its file in $EDITOR",
      key: keyOf("note-in-editor"),
      run: () => void openNoteFile(note, signal),
    },
    {
      label: "Delete…",
      key: keyOf("delete-note"),
      className: "s-blocked",
      run: act.remove,
    },
  ];
}

// ---------------------------------------------------------------------------
// Requests

const noteUrl = (id: string) => `/api/notes/${encodeURIComponent(id)}`;

/** Makes a note. Throws with the server's error. */
export async function createNote(draft: Partial<NoteDraft>): Promise<Note> {
  const { note } = await postJson<{ note: Note }>("/api/notes", draft);
  return note;
}

/** Deletes a new note whose edit never started, as when its view went meanwhile, unless it holds text. */
export function dropEmpty(note: Note): void {
  if (!note.body.trim()) void post(noteUrl(note.id), { action: "delete" });
}

/** Marks a note done, or active again. */
export async function toggleDone(
  note: Note,
  signal: AbortSignal,
): Promise<void> {
  const error = await post(noteUrl(note.id), {
    action: "done",
    done: !note.done,
  });
  echo(
    error
      ? `Changing the note failed: ${error}`
      : note.done
        ? "The note is active again"
        : "The note is done",
    false,
    signal,
  );
}

/** The label picker of the overview and the conversation page (labels.ts), for a note. */
export function editNoteLabels(note: Note, signal: AbortSignal): void {
  pickLabels({
    title: `Labels of the note ${shortTitle(note)}`,
    has: note.labels,
    inUse: agentLabels(),
    change: (name, add) =>
      post(noteUrl(note.id), {
        action: "labels",
        add: add ? [name] : [],
        remove: add ? [] : [name],
      }),
    notice: (text) => echo(text, true, signal),
    signal,
  });
}

// The question before notes go, as the Close dialog asks before an agent
// goes (close-dialog.ts): one note, or the notes of a section. Cancel has
// the focus, so Enter does not delete by accident, and y deletes
// (deleteDialogKey).
const deleteDialog = document.createElement("dialog");
deleteDialog.className = "modal confirm";
deleteDialog.setAttribute("aria-labelledby", "delete-note-title");
deleteDialog.innerHTML = `
  <form method="dialog">
    <strong id="delete-note-title" data-question></strong>
    <p class="close-work" data-title></p>
    <p class="muted" data-where></p>
    <p data-files></p>
    <div class="panel-row">
      <button type="submit" value="cancel" autofocus>Cancel</button>
      <button type="submit" value="delete" class="danger">Delete</button>
    </div>
  </form>`;
document.body.append(deleteDialog);

/** The notes that the open dialog asks about, and the signal of the buffer that asked. */
let deleting: { notes: Note[]; signal: AbortSignal } | null = null;

/** Asks in the dialog whether to delete `notes`. When `signal` aborts, the dialog closes and the notes stay. */
function askDelete(
  notes: Note[],
  signal: AbortSignal,
  text: { question: string; title: string; where: string },
): void {
  if (signal.aborted || deleteDialog.open) return;
  const asked = { notes, signal };
  deleting = asked;
  signal.addEventListener("abort", () => {
    if (deleting !== asked) return;
    deleting = null;
    deleteDialog.close();
  });
  const fill = (part: string, value: string) => {
    (deleteDialog.querySelector(`[data-${part}]`) as HTMLElement).textContent =
      value;
  };
  fill("question", text.question);
  fill("title", text.title);
  fill("where", text.where);
  fill(
    "files",
    notes.length === 1
      ? "Its file goes from the notes' folder."
      : "Their files go from the notes' folder.",
  );
  deleteDialog.returnValue = "";
  deleteDialog.showModal();
}

/** k: asks whether to delete `note`, in the dialog. */
export function deleteNote(note: Note, signal: AbortSignal): void {
  const source = note.sources[0];
  const where =
    note.section !== null
      ? `In the section ${note.section}`
      : source
        ? `On ${source.what ?? "the conversation"} of ${source.agent ?? sourceAgent(source.link) ?? "an agent"}`
        : "Without a conversation";
  const lines = note.body.split("\n").filter(Boolean).length;
  askDelete([note], signal, {
    question: "Delete this note?",
    title: noteTitle(note.body),
    where: `${where}, ${lines} ${lines === 1 ? "line" : "lines"}, last changed ${age(Date.parse(note.updated), Date.now())}.`,
  });
}

/** k on a section's heading: asks whether to delete the notes that it lists, in the dialog. */
export function deleteSection(
  section: string,
  notes: Note[],
  signal: AbortSignal,
): void {
  const titles = notes.slice(0, 3).map((note) => noteTitle(note.body));
  const more = notes.length - titles.length;
  askDelete(notes, signal, {
    question:
      notes.length === 1
        ? "Delete the section's note?"
        : `Delete the section's ${notes.length} notes?`,
    title: section,
    where: `${titles.join(", ")}${more ? `, and ${more} more` : ""}.`,
  });
}

/** The dialog's keys while it is open: y deletes, n and C-g cancel, as ESC does. Returns whether it took the key. */
export function deleteDialogKey(name: string): boolean {
  if (!deleteDialog.open) return false;
  const answer =
    name === "y" ? "delete" : name === "n" || name === "C-g" ? "cancel" : "";
  if (answer) deleteDialog.close(answer);
  return answer !== "";
}

// The form closes the dialog with the button's value. Escape leaves the "" set above.
deleteDialog.addEventListener("close", async () => {
  // The close event comes in a task of its own: when the dialog opened again
  // before it came, it belongs to the earlier question.
  if (deleteDialog.open) return;
  const asked = deleting;
  deleting = null;
  if (!asked || deleteDialog.returnValue !== "delete") return;
  const { notes, signal } = asked;
  const errors = (
    await Promise.all(
      notes.map((note) => post(noteUrl(note.id), { action: "delete" })),
    )
  ).filter((error) => error);
  const [first] = notes;
  echo(
    errors.length
      ? `Deleting ${notes.length === 1 ? "the note" : `${errors.length} of the ${notes.length} notes`} failed: ${errors[0]}`
      : notes.length === 1 && first
        ? `Deleted ${shortTitle(first)}`
        : `Deleted ${notes.length} notes`,
    false,
    signal,
  );
});

/** C-c ': the note's file in the server's $EDITOR. */
export async function openNoteFile(
  note: Note,
  signal: AbortSignal,
): Promise<void> {
  const error = await post(`${noteUrl(note.id)}/editor`, {});
  echo(
    error
      ? `Opening the note failed: ${error}`
      : "Opened the note's file in the editor",
    false,
    signal,
  );
}

/** Checks or unchecks the box of the rendered note's line that holds `index` of its source. Says whether the line has one. */
export function toggleTaskOf(
  note: Note,
  index: number,
  signal: AbortSignal,
): boolean {
  const task = taskAt(note.body, index);
  if (!task) return false;
  void post(noteUrl(note.id), {
    action: "edit",
    rev: note.rev,
    body: toggledTask(note.body, task),
  }).then((error) => {
    if (error)
      echo(`Changing the box failed: ${error}. Try again`, false, signal);
  });
  return true;
}

// ---------------------------------------------------------------------------
// The edit of a note

/** Sends a change of a note while the page unloads: no answer comes back to a page. */
async function sendKept(url: string, change: object): Promise<void> {
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(change),
    keepalive: true,
  }).catch(() => {});
}

/** How long the field waits after the last change before it saves. */
const SAVE_MS = 600;

/**
 * One note's edit in a view, which outlives its field until the server has
 * its text. The saves go out one after the other, and each sends the
 * note's newest text when its turn comes, with the revision of the note
 * that the text builds on. So the last save sends the last text. A text
 * whose save failed waits here, and its save runs again at each change of
 * the notes that the view hears, when the view goes, and when the page
 * unloads. A text whose question has no answer asks again at its note's
 * next save, and becomes a note of its own when the view goes or the page
 * unloads.
 */
interface Saves {
  id: string;
  /** The server's note that `text` builds on. */
  base: Note;
  /** The note's newest text in this view. While an edit shows the note, its field holds it (textOf). */
  text: string;
  queue: Promise<void>;
  /** The saves that wait in the queue or go out. */
  pending: number;
  /**
   * The other note of a change elsewhere that waits for Robert's choice. No
   * save goes out meanwhile: each one asks again.
   */
  conflict: Note | null;
  /** Whether this view made the note for this edit: it goes again if it stays empty. */
  fresh: boolean;
}

export interface NoteEdit {
  id: string;
  /** The note's text element, which shows the editor. */
  host: HTMLElement;
  /** The prompt box's editor, which the writing keys act on. */
  text: TextEditor;
  field: HTMLTextAreaElement;
  /** The note that the edit builds on, which stays while the edit lasts, also when it went elsewhere. */
  note: Note;
}

export interface NoteEditor {
  /** The edit, while a note shows its source. */
  current(): NoteEdit | null;
  /**
   * Turns the note in `host` into its source, with the caret at `at`, an
   * index of the source or a selection. `fresh`: the view just made the
   * note, which goes again if it stays empty.
   */
  open(
    host: HTMLElement,
    note: Note,
    at: number | [number, number],
    options?: { fresh?: boolean; focus?: boolean },
  ): HTMLTextAreaElement;
  /**
   * Ends the edit: it saves, and the note renders in its host again.
   * Returns where the caret stood, and its row's top on the screen.
   */
  close(): { host: HTMLElement; note: Note; index: number; top: number } | null;
  /** After a render built the note's host again, the edit goes on in `host`, with its caret and the focus. */
  remount(host: HTMLElement): void;
  /**
   * The store's note changed: the field takes the change when it holds no
   * edit of its own, and the texts that wait get their saves again.
   */
  heard(): void;
  /** The top of the caret's row on the screen. */
  caret(): { top: number } | null;
  /** C-c C-c in the field: on a check box's line, it checks or unchecks the box. Returns whether the line has one. */
  toggleTask(): boolean;
}

/**
 * The edit of a view's notes, one note at a time. The field saves as Robert
 * types, after a pause, and at once when the edit ends, the view goes, or
 * the page unloads. A change elsewhere in between, as an agent's append or
 * a change of the note's labels, keeps both: the field's text, with what
 * the other change added at the end. Only a change of the same text asks.
 */
export function noteEditor(options: {
  signal: AbortSignal;
  /** The field's height changed, as the margin measures its notes then. */
  resized?: () => void;
  /** The field lost the focus to the page, as at a click elsewhere: the view ends the edit. */
  left?: () => void;
  /** The agent whose commands and files the completion offers, as the block editor's. */
  agent?: () => { machine: string; pane: string } | null;
  /** The entries whose newest prompts and replies supply the words and Copilot's context. */
  entries?: () => readonly Entry[];
}): NoteEditor {
  const { signal } = options;
  const say = (text: string) => echo(text, false, signal);
  // The saves outlive the view, and so do their failures and questions:
  // the text is nowhere else.
  const warn = (text: string) => echo(text, true);
  /** The saves of each note that this view edited, until they went out. */
  const saves = new Map<string, Saves>();
  let edit:
    | (Omit<NoteEdit, "note"> & {
        /** The editor's frame, which a render's new host takes over (remount). */
        box: HTMLElement;
        saves: Saves;
        timer?: ReturnType<typeof setTimeout>;
      })
    | null = null;
  /** Whether the edit puts a text into the editor itself, which is no typing. */
  let setting = false;

  const savesOf = (note: Note, fresh: boolean): Saves => {
    let found = saves.get(note.id);
    if (!found) {
      found = {
        id: note.id,
        base: note,
        queue: Promise.resolve(),
        pending: 0,
        text: note.body,
        conflict: null,
        fresh,
      };
      saves.set(note.id, found);
    }
    found.fresh ||= fresh;
    return found;
  };

  /** Puts `text` into the field, with the caret at the same index. */
  function setText(text: string): void {
    if (!edit) return;
    const { field } = edit;
    const [start, end] = [field.selectionStart, field.selectionEnd];
    setting = true;
    edit.text.editor.setValue(text);
    setting = false;
    field.setSelectionRange(
      Math.min(start, text.length),
      Math.min(end, text.length),
    );
    options.resized?.();
  }

  /** The note's newest text in this view. */
  const textOf = (target: Saves): string =>
    edit?.saves === target ? edit.field.value : target.text;

  /** Makes `text` the note's newest text, also in the field while it shows the note. */
  function putText(target: Saves, text: string): void {
    target.text = text;
    if (edit?.saves === target) setText(text);
  }

  /**
   * Saves the note's newest text after the saves before it, unless the
   * server has it. The entry ends once the server has the text and no edit
   * shows the note.
   */
  function save(target: Saves): void {
    target.pending++;
    target.queue = target.queue.then(async () => {
      const body = textOf(target);
      // After the view went, the copy that it made holds the text.
      if (target.conflict) {
        if (!signal.aborted) ask(target, target.conflict);
      } else if (body !== target.base.body) await send(target, body);
      target.pending--;
      const saved = !target.conflict && textOf(target) === target.base.body;
      if (saved && !target.pending && edit?.saves !== target)
        saves.delete(target.id);
    });
  }

  /** The texts that wait after a failed save: their saves run again, also the open edit's while Robert pauses. */
  function retry(): void {
    for (const target of saves.values()) {
      const typing = edit?.saves === target && edit.timer !== undefined;
      const saved = textOf(target) === target.base.body;
      if (!target.pending && !target.conflict && !typing && !saved)
        save(target);
    }
  }

  /** The text of a question without an answer, as a note of its own, when its view or page goes. */
  function copyOf(target: Saves): NoteDraft {
    return {
      body: textOf(target),
      labels: target.base.labels,
      done: false,
      sources: target.base.sources.map(({ link, what, range }) => ({
        link,
        what,
        ...(range ? { range } : {}),
      })),
      section: target.base.section,
    };
  }

  async function send(target: Saves, body: string): Promise<void> {
    try {
      const { note } = await postJson<{ note: Note }>(noteUrl(target.id), {
        action: "edit",
        rev: target.base.rev,
        body,
      });
      target.base = note;
    } catch (err) {
      const other = err instanceof AnswerError ? err.reply?.note : undefined;
      const title = shortTitle(target.base);
      if (err instanceof AnswerError && err.status === 409 && other)
        changedElsewhere(target, other as Note, body);
      else if (err instanceof AnswerError && err.status === 404) {
        saves.delete(target.id);
        warn(`The note ${title} went elsewhere: its last text is not saved`);
      } else
        warn(
          `Saving the note ${title} failed: ${errorMessage(err)}. ${signal.aborted ? "Its last text is lost" : "This window keeps its text, and tries again at the next change of the notes"}`,
        );
    }
  }

  /**
   * The note changed elsewhere since its text here built on it. When the
   * other change kept the text and only added at its end, as an append, or
   * changed no text, as a label, the text here stays, with the addition at
   * its end. Else the palette asks which text stays.
   */
  function changedElsewhere(target: Saves, other: Note, sent: string): void {
    // The server has the text already, as when the answer of a save got
    // lost and the save went again.
    if (other.body === sent || other.body === textOf(target)) {
      target.base = other;
      save(target);
      return;
    }
    const base = target.base.body.trimEnd();
    if (!other.body.startsWith(base)) {
      target.conflict = other;
      ask(target, other);
      return;
    }
    const added = other.body.slice(base.length);
    target.base = other;
    if (added.trim()) {
      putText(target, `${textOf(target).trimEnd()}${added}`);
      say("The note changed meanwhile: its addition is at the end");
    }
    save(target);
  }

  /**
   * Asks which text stays, the note's text here or the other change's, which
   * the newest note that the store heard of holds.
   */
  function ask(target: Saves, other: Note): void {
    const resolve = (mine: boolean) => {
      const heard = store.notes.get(target.id);
      const latest = heard && heard.updated > other.updated ? heard : other;
      target.conflict = null;
      target.base = latest;
      if (!mine) putText(target, latest.body);
      save(target);
    };
    openPalette(
      [
        {
          label: "Keep my text, in place of the other change",
          run: () => resolve(true),
        },
        {
          label: "Take the other text, and drop my edit",
          run: () => resolve(false),
        },
      ],
      `The note ${shortTitle(other)} changed elsewhere while you edited it`,
    );
  }

  /** Saves the field's text now. */
  function flush(): void {
    if (!edit) return;
    clearTimeout(edit.timer);
    edit.timer = undefined;
    save(edit.saves);
  }

  /**
   * Shows the note's source in `host`, in the prompt box's editor, with the
   * prompt box's Iosevka, size, and rows, as ama's other editors show their
   * text.
   */
  function build(
    host: HTMLElement,
    note: Note,
    target: Saves,
    text: string,
  ): HTMLTextAreaElement {
    const box = document.createElement("div");
    box.className = "note-editor text-editor";
    // Static markup only: the note's text goes into the editor as its value.
    box.innerHTML = `
      <div class="prompt-box"><div class="prompt-editor"></div></div>
      <button type="button" class="icon accept" title="Accept the suggestion" aria-label="Accept the suggestion" hidden><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.accept}</svg></button>`;
    host.classList.add("source");
    host.replaceChildren(box);
    const editor = createTextEditor({
      parent: box.querySelector(".prompt-editor") as HTMLElement,
      label: "The note's text",
      placeholder: "Write the note in Markdown",
      // With the frame's border, the text stands where the rendered note's stood.
      padding: "5px 7px",
      onChange: () => {
        // The editor calls this once while it starts, before `edit` holds it.
        if (setting || !edit || edit.text !== editor) return;
        clearTimeout(edit.timer);
        edit.timer = setTimeout(() => flush(), SAVE_MS);
        options.resized?.();
      },
      agent: options.agent ?? (() => null),
      entries: options.entries ?? (() => []),
      completion: savedCompletion,
      // As tall as its text, up to its window less room for the note's
      // head, as the block editor. A longer text scrolls inside it.
      maxHeight: () =>
        Math.max(100, (box.closest(".buffer")?.clientHeight ?? 0) - 80),
      acceptButton: box.querySelector("button.accept") as HTMLButtonElement,
      refusal: () => null,
      owner: () => (edit?.text === editor ? note.id : ""),
    });
    box.prepend(editor.completion.node);
    const field = editor.box;
    field.classList.add("note-src");
    edit = { id: note.id, host, box, text: editor, field, saves: target };
    setText(text);
    field.addEventListener("blur", () =>
      setTimeout(() => {
        // A dialog, as the label picker, gives the focus back when it closes.
        const focus = document.activeElement;
        if (
          edit?.field !== field ||
          !field.isConnected ||
          focus === field ||
          focus?.closest("dialog, [popover]")
        )
          return;
        options.left?.();
      }),
    );
    return field;
  }

  function renderInto(host: HTMLElement, note: Note): void {
    host.classList.remove("source");
    host.innerHTML = renderedNote(note);
  }

  function close(): ReturnType<NoteEditor["close"]> {
    if (!edit) return null;
    const { host, field, text: editor, saves: target } = edit;
    const index = field.selectionStart;
    const top = caret()?.top ?? host.getBoundingClientRect().top;
    const text = field.value;
    target.text = text;
    flush();
    edit = null;
    if (document.activeElement === field) field.blur();
    editor.destroy();
    const note: Note = { ...target.base, body: text };
    if (target.fresh && !text.trim()) {
      // A new note that stayed empty goes again.
      target.queue = target.queue.then(async () => {
        await post(noteUrl(target.id), {
          action: "delete",
        });
      });
      saves.delete(target.id);
      host.innerHTML = "";
      return null;
    }
    renderInto(host, note);
    return { host, note, index, top };
  }

  function caret(): ReturnType<NoteEditor["caret"]> {
    if (!edit) return null;
    // The row in OverType's copy of the text, which scrolls with the field.
    const line = pointLine(edit.field);
    const copy = edit.text.editor.preview;
    if (!line) return null;
    return {
      top: copy.getBoundingClientRect().top + line.top - copy.scrollTop,
    };
  }

  // The page unloads: each text that the server lacks goes, a text whose
  // question has no answer as a note of its own, and a new note that stayed
  // empty goes again, with requests that outlive the page, at once, past
  // the queues.
  // lessismore: a save that is still on its way makes such a request
  // conflict, and a browser sends none whose body passes 64 KiB, so the
  // last keys' change is lost then. Revisit when a reload loses text in use.
  window.addEventListener(
    "pagehide",
    () => {
      for (const target of saves.values()) {
        const body = textOf(target);
        if (target.fresh && !body.trim())
          void sendKept(noteUrl(target.id), { action: "delete" });
        else if (target.conflict) void sendKept("/api/notes", copyOf(target));
        else if (body !== target.base.body)
          void sendKept(noteUrl(target.id), {
            action: "edit",
            rev: target.base.rev,
            body,
          });
      }
    },
    { signal },
  );
  // The view goes: the edit ends as ESC ends it, the texts that wait get a
  // last save, and a text whose question has no answer becomes a note of
  // its own.
  signal.addEventListener("abort", () => {
    close();
    retry();
    for (const target of saves.values()) {
      if (!target.conflict) continue;
      const title = shortTitle(target.base);
      createNote(copyOf(target)).then(
        () => warn(`Your text of the note ${title} is a note of its own now`),
        (err) =>
          warn(`Your text of the note ${title} is lost: ${errorMessage(err)}`),
      );
    }
  });

  return {
    current: () =>
      edit && {
        id: edit.id,
        host: edit.host,
        text: edit.text,
        field: edit.field,
        note: edit.saves.base,
      },

    open(host, note, at, { fresh = false, focus = true } = {}) {
      if (edit) close();
      // While the saves of an earlier edit go out, the store may not know
      // their text yet: the edit goes on from it.
      const target = savesOf(note, fresh);
      const field = build(host, note, target, target.text);
      if (focus) field.focus({ preventScroll: true });
      const length = field.value.length;
      const [start, end] = Array.isArray(at) ? at : [at, at];
      field.setSelectionRange(Math.min(start, length), Math.min(end, length));
      return field;
    },

    close,

    remount(host) {
      if (!edit || edit.field.isConnected) return;
      const { field } = edit;
      const [start, end] = [field.selectionStart, field.selectionEnd];
      host.classList.add("source");
      host.replaceChildren(edit.box);
      edit.host = host;
      // The editor measures its text only on the page.
      edit.text.fit();
      field.focus({ preventScroll: true });
      field.setSelectionRange(start, end);
    },

    heard() {
      retry();
      if (!edit) return;
      const note = store.notes.get(edit.id);
      const target = edit.saves;
      if (!note) {
        say("The note was deleted elsewhere. Its text is still in the field");
        target.fresh = false;
        return;
      }
      // The stream and the saves' answers travel apart: an older text can
      // come after the answer of a newer save.
      if (note.updated < target.base.updated) return;
      const text = edit.field.value;
      if (note.body === target.base.body || note.body === text)
        target.base = note;
      else if (
        text === target.base.body &&
        edit.timer === undefined &&
        !target.pending
      ) {
        // The field holds no edit of its own, and no save of it goes out
        // (whose echo this could be): it shows the other change.
        target.base = note;
        setText(note.body);
      }
    },

    caret,

    toggleTask() {
      if (!edit) return false;
      const { field } = edit;
      const task = taskAt(field.value, field.selectionStart);
      if (!task) return false;
      field.focus({ preventScroll: true });
      field.setSelectionRange(task.at, task.at + 1);
      // Through execCommand, so that undo takes it back.
      document.execCommand("insertText", false, task.on ? " " : "x");
      field.setSelectionRange(task.at, task.at);
      return true;
    },
  };
}

/** leave-note with selected text in the field: the selection goes first, as C-g drops the region. */
export function dropsSelection(field: HTMLTextAreaElement): boolean {
  if (field.selectionStart === field.selectionEnd) return false;
  cancel();
  return true;
}
