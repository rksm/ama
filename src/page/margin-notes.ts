// The notes beside a conversation's blocks (BRIEF.org, "Notes"). Each note
// whose source names a block of the view's conversation shows in the
// block's margin: right of the column where the window has room for it, and
// under the block's text where it has not (conversation.css). C-c n b hides
// the margin, and a block with notes then says so under its time.
//
// s-f or C-c n o, or a click into a note, gives the keys to the notes, and
// s-b or ESC gives them back to the blocks. In the notes, a point of their
// own (point.ts) moves through their text as on the notes page, and the note
// keys (keys.ts, NOTE and NOTE_EDITOR) act on the note that holds it. The
// block point skips the margin, and has no block while the keys are here.

import type { Entry } from "../conversation/entries.ts";
import { errorMessage } from "../shared/errors.ts";
import { agentName } from "../view/agent-links.ts";
import {
  isNoteOf,
  type Note,
  noteQuery,
  noteTitle,
  type SourceRequest,
  type TextRange,
} from "../view/notes.ts";
import type { TextEditor } from "./agent-panel.ts";
import type { TextSelection } from "./buffers.ts";
import type { PrefixArg } from "./keys.ts";
import { showMenu } from "./menu.ts";
import {
  copyNoteLink,
  copyNoteQuote,
  createNote,
  deleteNote,
  doneBox,
  dropEmpty,
  dropsSelection,
  editNoteLabels,
  NOTE_ACTS,
  NOTE_ICON,
  noteEditor,
  noteLabels,
  noteMenu,
  noteQuote,
  onFontLoad,
  openNoteFile,
  placeChildren,
  pointAfterEdit,
  pointIn,
  showBacklinks,
  showNote,
  shownPlace,
  toggleDone,
  toggleTaskOf,
} from "./note.ts";
import { openPalette } from "./palette.ts";
import { createPoint, type Place, type Point } from "./point.ts";
import { store } from "./store.ts";

/** Where the switch of C-c n b lives: one for every window and tab. */
const SHOWS = "ama-notes-margin";
/** The narrowest window whose notes stand right of the column, and their margin's width there. */
const WIDE = 1000;
const END = 330;

/** The note commands of the conversation page (keys.ts, CONVERSATION). */
type Command =
  | "open-note"
  | "edit-note"
  | "next-note"
  | "previous-note"
  | "next-link"
  | "previous-link"
  | "toggle-task"
  | "toggle-note-done"
  | "note-labels"
  | "delete-note"
  | "note-source"
  | "copy-note-link"
  | "copy-note-quote"
  | "note-quote-into-prompt"
  | "note-in-editor"
  | "leave-note"
  | "leave-notes"
  | "into-note"
  | "toggle-margin"
  | "list-notes"
  | "show-on-notes-page";

export interface Margin {
  /**
   * Puts the notes into their blocks' margins: after each render of the
   * blocks, and with `heard` after a change of the notes, which the edited
   * note's field takes when it holds no edit of its own.
   */
  render(heard?: boolean): void;
  /** Widens the frame for the margin where the window has room: after showSavedColumn set the frame. */
  layout(): void;
  /** Whether the keys are in a note. */
  active(): boolean;
  /** The cursor in the notes' text. */
  point: Point;
  run: Record<Command, (arg?: PrefixArg) => unknown>;
  /**
   * s-f and C-c n o: into the note whose marked text holds the cursor, or
   * else the first note beside the selected block. Returns whether it has one.
   */
  enter(): boolean;
  /** s-b: back to the note's block, or with `back` false, as for a jump elsewhere, nowhere. Returns whether the keys were in a note. */
  leave(back?: boolean): boolean;
  /** The selection goes to the block with the key `key`: the keys leave a note of another block. */
  selected(key: string | undefined): void;
  /** Back into the note whose text `saved` names, with the cursor there, as a window's place keeps it. */
  restoreTo(saved: TextSelection): void;
  /** N: a new note on a block, which marks a range of its text or none, and its edit starts. */
  write(source: SourceRequest): Promise<void>;
  /** The edited note's editor while its field has the focus: the writing keys act on it. */
  focusedText(): TextEditor | null;
}

/** The highlight of the text that the notes mark (style.css). */
const MARKED = "ama-noted";

/**
 * Where a range starts and ends in an element's text, as the offsets of its
 * text nodes in a row, or null where it holds none of the text. A source's
 * range counts in the text of its block's rendered Markdown (rangeIn).
 */
export function offsetsIn(el: HTMLElement, range: Range): TextRange | null {
  const whole = document.createRange();
  whole.selectNodeContents(el);
  const inner = range.cloneRange();
  if (inner.compareBoundaryPoints(Range.START_TO_START, whole) < 0)
    inner.setStart(el, 0);
  if (inner.compareBoundaryPoints(Range.END_TO_END, whole) > 0)
    inner.setEnd(el, el.childNodes.length);
  const before = document.createRange();
  before.setStart(el, 0);
  before.setEnd(inner.startContainer, inner.startOffset);
  const start = before.toString().length;
  const end = start + inner.toString().length;
  return start < end ? [start, end] : null;
}

/** The range of `start` to `end` in an element's text, or null where the text is shorter now. */
function rangeIn(el: HTMLElement, [start, end]: TextRange): Range | null {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let at = 0;
  let started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = at + (node as Text).length;
    if (!started && start < next) {
      range.setStart(node, start - at);
      started = true;
    }
    if (started && end <= next) {
      range.setEnd(node, end - at);
      return range;
    }
    at = next;
  }
  return null;
}

function savedShows(): boolean {
  try {
    return localStorage.getItem(SHOWS) !== "0";
  } catch {
    return true;
  }
}

export function createMargin(options: {
  view: HTMLElement;
  /** The view's agent, as "<machine>:<agent ID>", or null where its notes do not show, as on a subagent's page. */
  agent: () => string | null;
  /** The selected block, which the conversation's keys move. */
  block: () => HTMLElement | null;
  select: (key: string) => void;
  /** The frame's width, as config.yaml's column has it (showSavedColumn). */
  frame: () => number;
  /** The part of the window between the head and the dock, as getBoundingClientRect measures. */
  area: () => { top: number; bottom: number };
  /** Runs a key's move: the view stops following its bottom. */
  hold: (action: () => void) => void;
  /** The keys went back to the blocks: the block point takes them, at `at` when given. */
  back: (at?: Place) => void;
  /** M-. left a note: M-, runs `goBack` to come back to it. */
  jumped: (goBack: () => void) => void;
  /** Shows another address in the view's window. */
  open: (address: string) => void;
  copy: (text: string) => void;
  /** w > in a note: puts the note's quote into the agent's prompt box. */
  quote: (text: string) => void;
  echo: (text: string, stay?: boolean) => void;
  /** The key of a command, as config.yaml binds it, for the ⋯ menu. */
  keyOf: (command: string) => string | undefined;
  /** What the note editor's completion offers, as the block editor's (noteEditor). */
  writing: {
    agent: () => { machine: string; pane: string } | null;
    entries: () => readonly Entry[];
  };
  signal: AbortSignal;
}): Margin {
  const { view, signal, echo } = options;
  let shows = savedShows();
  /** The note that the keys are in, or null while the blocks have them. */
  let current: string | null = null;
  /** Each note's element, by note ID, with the note that it shows. */
  const shown = new Map<string, { el: HTMLElement; note: Note }>();
  /** The notes of the last render, which keep a note that went while it was edited. */
  let seen = new Map<string, Note>();
  /** The entries that got a height for their margin. */
  const sized = new Set<HTMLElement>();

  const entries = () => view.querySelector<HTMLElement>("#entries");
  const hostOf = (el: HTMLElement) =>
    el.querySelector<HTMLElement>(".note-text") as HTMLElement;
  const idOf = (el: HTMLElement) => el.dataset.key?.slice("note:".length);
  const elOf = (id: string | null) =>
    id === null ? null : (shown.get(id)?.el ?? null);
  /** The notes in the page's order. */
  const order = () => [...view.querySelectorAll<HTMLElement>(".mnote")];
  /** Whether the keys are in a note. */
  const active = () => current !== null && !!elOf(current)?.isConnected;

  const editor = noteEditor({
    signal,
    ...options.writing,
    resized: () => measure(),
    // A click elsewhere ended the edit: the point stays where the click put it.
    left: () => {
      editor.close();
      mark();
    },
  });

  const point = createPoint({
    view,
    blocks: ".mnote",
    block: () => {
      const el = elOf(current);
      return el?.isConnected ? el : null;
    },
    has: active,
    // A note's edit has its own text field.
    skip: ".note-editor",
    select: (key) => {
      current = key.slice("note:".length);
      mark();
    },
    moveBlock: (direction) => step(direction === "forward" ? 1 : -1),
    selectEdge: (edge) => {
      const all = order();
      const el = edge === "first" ? all[0] : all.at(-1);
      if (el) {
        current = idOf(el) ?? null;
        mark();
      }
    },
    part: () => "notes",
    below: () => {},
    area: () => ({ ...options.area(), scroller: view }),
    hold: (action, follow = true) =>
      options.hold(() => {
        action();
        if (follow) point.follow();
      }),
    copy: options.copy,
    echo,
    signal,
  });

  /** The text that a note marks in the view's conversation: each source's block address and range. */
  function marksOf(
    note: Note,
    agent: string,
  ): { block: string; range: TextRange }[] {
    return note.sources.flatMap((source) => {
      const [, block] = (agentName(source.link) ?? "").split("#");
      return block &&
        source.range &&
        isNoteOf({ ...note, sources: [source] }, agent)
        ? [{ block, range: source.range }]
        : [];
    });
  }

  /** The range of the text that a mark names, in its block on the page, or null. */
  function markedRange(mark: { block: string; range: TextRange }) {
    const text = entries()?.querySelector<HTMLElement>(
      `:scope > .entry[data-block="${CSS.escape(mark.block)}"] > .markdown`,
    );
    return text ? rangeIn(text, mark.range) : null;
  }

  /** The ranges that this view adds to the document's highlight of marked text, each with the ID of the note that marks it. */
  const marked = new Map<Range, string>();
  function highlight(ranges: [Range, string][]): void {
    const all = CSS.highlights.get(MARKED) ?? new Highlight();
    for (const range of marked.keys()) all.delete(range);
    marked.clear();
    for (const [range, id] of ranges) {
      all.add(range);
      marked.set(range, id);
    }
    CSS.highlights.set(MARKED, all);
  }
  signal.addEventListener("abort", () => highlight([]));

  /** The block address of the note's first source in the view's conversation. */
  function blockOf(note: Note, agent: string): string | null {
    for (const source of note.sources) {
      const [name, block] = (agentName(source.link) ?? "").split("#");
      if (block && name && isNoteOf({ ...note, sources: [source] }, agent))
        return block;
    }
    return null;
  }

  /** The note's element. A change of its note builds its head again, and its text unless it is edited. */
  function noteEl(note: Note): HTMLElement {
    const known = shown.get(note.id);
    const head = `<div class="mn-head head">${doneBox(note)}${noteLabels(note)}<span class="spacer"></span>${NOTE_ACTS}</div>`;
    const el = known?.el ?? document.createElement("div");
    if (!known) {
      el.className = "mnote";
      el.dataset.key = `note:${note.id}`;
      el.innerHTML = `${head}<div class="note-text"></div>`;
      showNote(hostOf(el), note);
    } else if (known.note.rev !== note.rev) {
      const box = document.createElement("div");
      box.innerHTML = head;
      if (box.firstElementChild)
        el.querySelector(".mn-head")?.replaceWith(box.firstElementChild);
      // The edited note's field stays.
      if (editor.current()?.id !== note.id)
        showNote(hostOf(el), note, known.note);
    }
    el.classList.toggle("is-done", note.done);
    showBacklinks(el, note);
    shown.set(note.id, { el, note });
    return el;
  }

  function render(heard = false): void {
    const agent = options.agent();
    const list = entries();
    if (signal.aborted || !list) return;
    if (heard) editor.heard();
    const editing = editor.current();
    // The edit's field has the focus, or lost it with its block's old node,
    // which the conversation took out before this render when it built the
    // block again. The move below takes the focus too, and gives it back.
    const refocus =
      editing &&
      (document.activeElement === editing.field ||
        (!editing.field.isConnected &&
          document.activeElement === document.body));
    const notes = agent
      ? [...store.notes.values()].filter((n) => isNoteOf(n, agent))
      : [];
    // A note that went elsewhere while it was edited stays, with its field.
    if (editing && !store.notes.has(editing.id)) notes.push(editing.note);
    seen = new Map(notes.map((n) => [n.id, n]));
    notes.sort((a, b) => a.created.localeCompare(b.created));
    const byBlock = new Map<string, Note[]>();
    for (const note of notes) {
      const block = agent && blockOf(note, agent);
      if (block) byBlock.set(block, [...(byBlock.get(block) ?? []), note]);
    }
    const keep = new Set<string>();
    for (const entry of list.querySelectorAll<HTMLElement>(
      ":scope > .entry[data-block]",
    )) {
      const here = byBlock.get(entry.dataset.block ?? "") ?? [];
      showNoted(entry, shows ? 0 : here.length);
      let margin = entry.querySelector<HTMLElement>(":scope > .margin");
      if (!shows || !here.length) {
        // placeCommands drops the margin, unless it holds the block's commands.
        for (const el of margin?.querySelectorAll(".mnote") ?? []) el.remove();
        continue;
      }
      if (!margin) {
        margin = document.createElement("div");
        margin.className = "margin";
        entry.append(margin);
      }
      sizes.observe(margin);
      const els = here.map(noteEl);
      for (const n of here) keep.add(n.id);
      const nav = margin.querySelector(":scope > .block-commands");
      placeChildren(margin, nav ? [...els, nav as HTMLElement] : els);
    }
    for (const id of shown.keys()) if (!keep.has(id)) shown.delete(id);
    // The text that the shown notes mark.
    highlight(
      shows && agent
        ? notes.flatMap((note) =>
            marksOf(note, agent).flatMap((mark) => {
              const range = markedRange(mark);
              return range ? [[range, note.id] as [Range, string]] : [];
            }),
          )
        : [],
    );
    if (current !== null && !keep.has(current)) {
      // lessismore: the edit of a note whose block left the page, as an
      // older page when the conversation's stream opened again, ends and
      // saves. Revisit when that happens in use.
      if (editing?.id === current)
        echo("The note's block left the page: its edit ended and saves");
      leave(false);
    }
    const field = editor.current()?.field;
    if (refocus && field?.isConnected && document.activeElement !== field)
      field.focus({ preventScroll: true });
    const segment = view.querySelector<HTMLElement>("#notes");
    const count = String(notes.length);
    if (segment && segment.dataset.count !== count) {
      segment.dataset.count = count;
      segment.hidden = !notes.length;
      segment.innerHTML = `${NOTE_ICON}${count} ${notes.length === 1 ? "note" : "notes"}`;
    }
    segment?.setAttribute("aria-pressed", String(shows));
    layout(byBlock.size > 0);
    placeCommands();
    mark();
    measure();
    // A note that moved into a new node of its block took the point along.
    if (current !== null) point.restore();
  }

  /** With the margin hidden, a block with notes says so under its time. */
  function showNoted(entry: HTMLElement, count: number): void {
    const head = entry.querySelector<HTMLElement>(":scope > .head");
    let noted = head?.querySelector<HTMLElement>(":scope > .noted");
    if (!head || !count) {
      noted?.remove();
      return;
    }
    if (!noted) {
      noted = document.createElement("span");
      noted.className = "noted";
      noted.title = "Show the notes beside their blocks (C-c n b)";
      head.append(noted);
    }
    const text = count === 1 ? "noted" : `${count} notes`;
    if (noted.textContent !== text) noted.textContent = text;
  }

  let anchored = false;
  function layout(has = anchored): void {
    anchored = has;
    const frame = options.frame();
    const wide = shows && anchored && view.offsetWidth >= Math.max(WIDE, frame);
    view.classList.toggle("with-margin", wide);
    // The column keeps its width: the margin's room adds to the frame.
    const margin = Number.parseFloat(view.style.getPropertyValue("--margin"));
    const end = Number.isNaN(margin) ? 0 : END - margin;
    view.style.setProperty("--frame", `${wide ? frame + end : frame}px`);
  }

  /**
   * Right of the column, the selected block's commands follow its notes in
   * its margin, as a row, so neither covers the other. A folded block hides
   * its margin, and its commands stay where conversation.css puts them.
   */
  function placeCommands(): void {
    const nav = view.querySelector<HTMLElement>(".block-commands");
    const main = view.querySelector("main");
    if (!nav || !main) return;
    const entry = options.block();
    let host: HTMLElement = main;
    if (
      view.classList.contains("with-margin") &&
      entry?.parentElement === entries() &&
      !(entry instanceof HTMLDetailsElement)
    ) {
      let margin = entry.querySelector<HTMLElement>(":scope > .margin");
      if (!margin) {
        margin = document.createElement("div");
        margin.className = "margin";
        entry.append(margin);
        sizes.observe(margin);
      }
      host = margin;
    }
    if (nav.parentElement !== host) host.append(nav);
    // A margin that held only the commands goes with them.
    for (const margin of view.querySelectorAll<HTMLElement>(
      "#entries > .entry > .margin",
    ))
      if (!margin.children.length) margin.remove();
  }

  /** Right of the column, an entry is at least as tall as its margin. */
  function measure(): void {
    const wide = view.classList.contains("with-margin");
    const now = new Set<HTMLElement>();
    if (wide)
      for (const margin of view.querySelectorAll<HTMLElement>(
        "#entries > .entry > .margin",
      )) {
        const entry = margin.parentElement as HTMLElement;
        const height = margin.offsetTop + margin.offsetHeight + 6;
        const value = `${height}px`;
        if (entry.style.minHeight !== value) entry.style.minHeight = value;
        now.add(entry);
      }
    for (const entry of sized) if (!now.has(entry)) entry.style.minHeight = "";
    sized.clear();
    for (const entry of now) sized.add(entry);
  }
  // The layout and the heights follow a change of a size in the next frame:
  // a change inside the observer would resize what the observers of this
  // frame watch, which they then miss.
  let next = 0;
  const sizes = new ResizeObserver((changes) => {
    // A margin that left the page reports its size of 0 once, and goes.
    for (const { target } of changes)
      if (!target.isConnected) sizes.unobserve(target);
    cancelAnimationFrame(next);
    next = requestAnimationFrame(() => {
      if (signal.aborted) return;
      layout();
      measure();
    });
  });
  sizes.observe(view);
  signal.addEventListener("abort", () => sizes.disconnect());

  /** The note with the keys shows as selected, and in full. */
  function mark(): void {
    for (const [id, { el }] of shown)
      el.classList.toggle("selected", id === current);
  }

  /**
   * Gives the keys to the note, also from the prompt box, with the cursor at
   * the start of its text, in view: a pick of C-c n l can be far away. The
   * note's block becomes the selected one, where the keys go back.
   */
  function into(id: string): boolean {
    const el = elOf(id);
    if (!el) return false;
    const focus = document.activeElement;
    if (focus instanceof HTMLElement && !focus.closest(".mnote")) focus.blur();
    const entry = el.closest<HTMLElement>("#entries > .entry");
    current = id;
    if (entry?.dataset.key && entry !== options.block())
      options.select(entry.dataset.key);
    mark();
    options.hold(() => point.toEdge("backward"));
    return true;
  }

  function enter(): boolean {
    const block = options.block();
    const beside = [...(block?.querySelectorAll<HTMLElement>(".mnote") ?? [])];
    const { focusNode, focusOffset } = document.getSelection() ?? {};
    const agent = options.agent();
    const marking = beside.find((el) => {
      const note = seen.get(idOf(el) ?? "");
      return (
        note &&
        agent &&
        focusNode &&
        block?.contains(focusNode) &&
        marksOf(note, agent).some(
          (mark) =>
            mark.block === block.dataset.block &&
            markedRange(mark)?.isPointInRange(focusNode, focusOffset ?? 0),
        )
      );
    });
    const el = marking ?? beside[0];
    const id = el && idOf(el);
    return !!id && shows && into(id);
  }

  function leave(back = true): boolean {
    if (current === null) return false;
    editor.close();
    current = null;
    mark();
    if (back) options.back();
    return true;
  }

  /** n and p: the next note, or the previous one, in the page's order. */
  function step(by: 1 | -1): void {
    const all = order();
    const at = all.findIndex((el) => idOf(el) === current);
    const next = all[at + by];
    if (!next) {
      echo(by > 0 ? "No note below" : "No note above");
      return;
    }
    const id = idOf(next);
    if (id) into(id);
  }

  /** The note that holds the keys, with its element. */
  function chosen(): { note: Note; el: HTMLElement } | null {
    const note = current === null ? undefined : seen.get(current);
    const el = elOf(current);
    return note && el ? { note: store.notes.get(note.id) ?? note, el } : null;
  }
  const onNote = (act: (note: Note, el: HTMLElement) => unknown) => () => {
    const it = chosen();
    if (!it) return echo("Step into a note first: s-f or C-c n o");
    act(it.note, it.el);
  };

  /** Starts the edit of the note where the point stands, and keeps its row where it was on the screen. */
  function edit(note: Note, el: HTMLElement, at?: number, fresh = false): void {
    const place = pointIn(hostOf(el), note);
    editor.open(hostOf(el), note, at ?? place.index, { fresh });
    const caret = editor.caret();
    if (caret && place.y !== undefined) view.scrollTop += caret.top - place.y;
    mark();
  }

  function leaveEdit(): void {
    const left = editor.close();
    mark();
    if (left) pointAfterEdit(left, view);
  }

  /** Asks whether to delete `note`, after the edit ended, as the note goes with it. */
  function removeNote(note: Note): void {
    if (editor.current()) leaveEdit();
    deleteNote(note, signal);
  }

  function setShows(on: boolean): void {
    if (!on) leave();
    shows = on;
    try {
      localStorage.setItem(SHOWS, on ? "1" : "0");
    } catch {
      // The switch holds for this view.
    }
    render();
  }

  async function write(source: SourceRequest): Promise<void> {
    leave(false);
    let note: Note;
    try {
      note = await createNote({ body: "", sources: [source] });
    } catch (err) {
      return echo(`Making the note failed: ${errorMessage(err)}`);
    }
    if (signal.aborted) return dropEmpty(note);
    // The stream brings the note too, maybe later: the margin shows it now.
    store.notes.set(note.id, note);
    shows = true;
    render();
    const el = elOf(note.id);
    if (!el) {
      dropEmpty(note);
      return echo("The note is made. Its block does not show here");
    }
    current = note.id;
    edit(note, el, 0, true);
    echo("Write the note. ESC is done, and an empty note goes again");
  }

  /** C-c n l: the conversation's notes in the palette. A pick goes to its note, beside its block or on the notes page. */
  function listNotes(): void {
    const agent = options.agent();
    if (!agent) {
      echo("This page shows no notes");
      return;
    }
    const notes = [...store.notes.values()]
      .filter((n) => isNoteOf(n, agent))
      .sort((a, b) => b.updated.localeCompare(a.updated));
    const page = `/old-notes?${noteQuery({ agent, labels: [], state: "all", search: "" })}`;
    openPalette(
      [
        ...notes.map((note) => ({
          label: noteTitle(note.body),
          detail: [
            note.done ? "done" : "",
            note.sources.find((s) => isNoteOf({ ...note, sources: [s] }, agent))
              ?.what ?? "",
            ...note.labels,
          ]
            .filter((p) => p)
            .join(" · "),
          run: () => {
            if (!shows && elOf(note.id) === null) setShows(true);
            if (!into(note.id)) options.open(`${page}#note=${note.id}`);
          },
        })),
        {
          label: "All of them on the notes page",
          detail: page,
          run: () => options.open(page),
        },
      ],
      notes.length
        ? "The conversation's notes"
        : "The conversation has no notes. N writes one on a block",
      { signal },
    );
  }

  // The pointer over a block's marked text lights the note that marks it.
  function light(ids: string[]): void {
    for (const [id, { el }] of shown)
      el.classList.toggle("lit", ids.includes(id));
  }
  view.addEventListener(
    "pointermove",
    (e) => {
      const inText = (e.target as Element).closest?.(".entry > .markdown");
      const under = (range: Range) =>
        [...range.getClientRects()].some(
          (r) =>
            r.left <= e.clientX &&
            e.clientX <= r.right &&
            r.top <= e.clientY &&
            e.clientY <= r.bottom,
        );
      light(
        inText
          ? [...marked].flatMap(([range, id]) => (under(range) ? [id] : []))
          : [],
      );
    },
    { signal },
  );
  view.addEventListener("pointerleave", () => light([]), { signal });

  // A click into a note gives it the keys, and a click on its buttons acts on it.
  view.addEventListener(
    "mousedown",
    (e) => {
      const target = e.target as Element;
      // A button keeps the caret in the field, so "edit" finds the edit that it ends.
      if (target.closest(".mnote [data-act]")) e.preventDefault();
      const el = target.closest<HTMLElement>(".mnote");
      const id = el && idOf(el);
      if (id) {
        if (current !== id) editor.close();
        current = id;
        mark();
      } else if (current !== null && !target.closest("dialog, [popover]"))
        leave(false);
    },
    { signal },
  );
  view.addEventListener(
    "click",
    (e) => {
      const target = e.target as Element;
      if (target.closest(".head > .noted")) {
        setShows(true);
        return void enter();
      }
      const el = target.closest<HTMLElement>(".mnote");
      const it = el && chosen();
      if (!el || !it) return;
      const button = target.closest<HTMLElement>("[data-act]");
      const act = button?.dataset.act;
      if (act === "done") return void toggleDone(it.note, signal);
      if (act === "more" && button)
        return showMenu(
          button,
          noteMenu(
            it.note,
            options.keyOf,
            {
              edit: () => edit(it.note, el),
              remove: () => removeNote(it.note),
              source: () => run["note-source"](),
            },
            signal,
          ),
        );
      const box = target.closest("li.task > input");
      if (box) {
        // The click also puts the cursor on the box's line.
        e.preventDefault();
        const ln = box.parentElement?.querySelector<HTMLElement>(".ln");
        const at = Number(ln?.dataset.s ?? 0);
        if (editor.current()) leaveEdit();
        document
          .getSelection()
          ?.collapse(...shownPlace(hostOf(el), it.note.body, at));
        toggleTaskOf(it.note, at, signal);
      }
    },
    { signal },
  );
  onFontLoad(() => {
    for (const { el } of shown.values()) el.remove();
    shown.clear();
    render();
  }, signal);

  const run: Margin["run"] = {
    "open-note": onNote((note, el) => {
      const link = point
        .node()
        ?.parentElement?.closest<HTMLAnchorElement>("a[href]");
      if (link) link.click();
      else edit(note, el);
    }),
    "edit-note": onNote((note, el) => edit(note, el)),
    "next-note": () => step(1),
    "previous-note": () => step(-1),
    "next-link": () => {
      if (!point.toLink("forward")) echo("No link after the cursor");
    },
    "previous-link": () => {
      if (!point.toLink("backward")) echo("No link before the cursor");
    },
    "toggle-task": onNote((note, el) => {
      if (editor.current()) {
        if (!editor.toggleTask()) leaveEdit();
        return;
      }
      if (!toggleTaskOf(note, pointIn(hostOf(el), note).index, signal))
        echo("No check box on this line");
    }),
    "toggle-note-done": onNote((note) => void toggleDone(note, signal)),
    "note-labels": onNote((note) => editNoteLabels(note, signal)),
    "delete-note": onNote(removeNote),
    // M-.: the keys go to the note's block, beside it, with the cursor at
    // the text that the note marks, and M-, comes back to this place.
    "copy-note-link": onNote((note) => void copyNoteLink(note)),
    "copy-note-quote": onNote(
      (note, el) => void copyNoteQuote(note, hostOf(el)),
    ),
    "note-quote-into-prompt": onNote((note, el) => {
      const quote = noteQuote(note, hostOf(el));
      if (quote !== null) options.quote(quote);
    }),
    "note-source": onNote((note) => {
      const place = point.save();
      const top = view.scrollTop;
      const agent = options.agent();
      const [mark] = agent ? marksOf(note, agent) : [];
      const range = mark && markedRange(mark);
      leave(false);
      options.back(
        range ? [range.startContainer as Text, range.startOffset] : undefined,
      );
      options.jumped(() => {
        if (!into(note.id)) return;
        if (place) point.restoreTo(place);
        view.scrollTop = top;
      });
      echo("The note's block, beside it. M-, goes back");
    }),
    "show-on-notes-page": onNote((note) =>
      options.open(`/old-notes#note=${encodeURIComponent(note.id)}`),
    ),
    "note-in-editor": onNote((note) => void openNoteFile(note, signal)),
    "leave-note": () => {
      const field = editor.current()?.field;
      if (field && dropsSelection(field)) return;
      leaveEdit();
    },
    "leave-notes": () => {
      if (!point.drop()) leave();
    },
    "into-note": () => {
      if (!shows) setShows(true);
      if (!enter()) echo("No note beside this block. N writes one");
    },
    "toggle-margin": () => {
      setShows(!shows);
      echo(
        shows
          ? "The notes show beside their blocks"
          : "The notes are hidden. A block with one says so under its time",
      );
    },
    "list-notes": listNotes,
  };

  return {
    render,
    layout: () => layout(),
    active,
    point,
    run,
    enter,
    leave,
    selected: (key) => {
      const el = elOf(current);
      const entry = el?.closest<HTMLElement>("#entries > .entry");
      if (current !== null && entry?.dataset.key !== key) leave(false);
      queueMicrotask(placeCommands);
    },
    restoreTo: (saved) => {
      if (into(saved.focus.key.slice("note:".length))) point.restoreTo(saved);
    },
    write,
    focusedText: () => {
      const edit = editor.current();
      return edit?.field === document.activeElement ? edit.text : null;
    },
  };
}
