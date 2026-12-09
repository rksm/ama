// The org notes beside a conversation's blocks, as cards (ORG-NOTES.org,
// "Notes beside a conversation", mockup A). The conversation's buffer reads
// the notes (tied-notes.ts), and each view shows them here.
//
// A block marks the text of each range that a note names. In a window of
// WIDE px and more, each note is a card in the block's margin, right of the
// column, at the height of the text that it marks (card-places.ts), and a
// note on the whole block at the block's top. The notes on the whole
// conversation stand in a row above the first block. In a narrower window,
// or while C-c n b hides the cards, the cards go, and a block with notes
// that mark nothing says so under its time.
//
// In the narrow window, a tap on marked text, on "noted", or on the line of
// the notes on the whole conversation shows the notes of that place in a
// box over the text, as cards.
//
// s-f or C-c n o, or a click into a card, gives the keys to the cards, and
// s-b or ESC gives them back to the blocks. There a point of their own
// (point.ts) moves through a card's text, and the card with the keys shows
// all of its text. The commands of a note act on the card with the keys
// (card-commands.ts), and e opens the card's edit (card-edit.ts). N starts
// a new note's draft (card-draft.ts): a card beside its block, or in the
// narrow window a capture box at the window's bottom.

import { DEFAULT_TODO } from "../shared/org.ts";
import { agentName } from "../view/agent-links.ts";
import type { OrgNoteJson } from "../view/org.ts";
import type { TextSelection } from "./buffers.ts";
import { createNoteCommands } from "./card-commands.ts";
import { draftCard, pickFile, sendDraft, showFile } from "./card-draft.ts";
import {
  createCardEdit,
  type SavedCardEdit,
  type SendEdit,
} from "./card-edit.ts";
import { boxPlace, offsetsIn, rangeIn, stackCards } from "./card-places.ts";
import { alignRendered, orgSourceMap, renderedAnchor } from "./edit-place.ts";
import { followLink } from "./frame.ts";
import { esc } from "./html.ts";
import { openLink, PASS } from "./keyboard.ts";
import { hasPrefixArg, OUTLINE, type PrefixArg } from "./keys.ts";
import { type Draft, draftText, orgQuote } from "./new-note.ts";
import { addressOf, movePlace } from "./notes-places.ts";
import { linkKind, type Rendered, renderNote } from "./org.ts";
import {
  fieldTarget,
  HEADING_LINE_KEYS,
  type OutlineCommand,
  runOutline,
} from "./org-keys.ts";
import { openPalette } from "./palette.ts";
import { createPoint, type Place, type Point } from "./point.ts";
import { store } from "./store.ts";

/** Where the switch of C-c n b lives: one for every window and tab. */
const SHOWS = "ama-notes-margin";
/** The narrowest window that shows the cards, and their margin's width there. */
const WIDE = 1000;
const END = 330;
/** The room between two cards that would touch. */
const GAP = 6;
/** The highlights of the text that the notes mark, and of the text of a lit card (style.css). */
const MARKED = "ama-noted";
const LIT = "ama-noted-lit";
/** The key of a new note's draft, as a card's edit names it. */
const DRAFT = "draft";
/** The icon of the notes, on the line of the notes on the whole conversation and on the mode line's segment (conversation.css). */
const NOTE_ICON =
  '<svg class="note-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 1.5h6l3 3v10h-9zM9.5 1.5v3h3M5.6 8h4.8M5.6 10.6h4.8"/></svg>';

/** The card commands of the conversation page (keys.ts, CONVERSATION). */
type Command =
  | "open-note"
  | "next-note"
  | "previous-note"
  | "next-link"
  | "previous-link"
  | "note-source"
  | "show-on-notes-page"
  | "leave-notes"
  | "into-note"
  | "toggle-margin"
  | "list-notes"
  | "toggle-task"
  | "toggle-note-done"
  | "note-labels"
  | "delete-note"
  | "copy-note-link"
  | "copy-note-quote"
  | "note-quote-into-prompt"
  | "edit-note"
  | "open-in-emacs"
  | "accept-edit"
  | "reject-edit"
  | "drop-edit"
  | "note-file"
  | "move-note"
  | OutlineCommand;

export interface Cards {
  /** Shows the notes beside the blocks: after each render of the blocks, and after each read of the notes. */
  render(): void;
  /** Widens the frame for the margin where the window has room: after showSavedColumn set the frame. */
  layout(): void;
  /** Whether the keys are in a card. */
  active(): boolean;
  /** The cursor in the cards' text. */
  point: Point;
  run: Record<Command, (arg?: PrefixArg) => unknown>;
  /** s-f and C-c n o: into the card whose marked text holds the cursor, or else the first card beside the selected block. Returns whether it has one. */
  enter(): boolean;
  /** s-b: back to the card's block, or with `back` false, as for a jump elsewhere, nowhere. Returns whether the keys were in a card. */
  leave(back?: boolean): boolean;
  /** The selection goes to the block with the key `key`: the keys leave a card of another block. */
  selected(key: string | undefined): void;
  /** Back into the card whose text `saved` names, with the cursor there, as a window's place keeps it. */
  restoreTo(saved: TextSelection): void;
  /** The open edit of a card, for a reload and the window's memory, or null. */
  snapshot(): SavedCardEdit | null;
  /** Opens a kept edit again once its card shows. */
  restoreEdit(saved: SavedCardEdit): void;
  /** The card's editor, for the writing aids, while it has the focus. */
  editText(): ReturnType<CardEdit["text"]>;
  /**
   * N: a new note's draft on the block that the agent link `link` names,
   * what the block is, and the selected text `text` in `picked`, which the
   * draft quotes and the note marks. With `ask`, the picker of the file
   * comes first (C-u N).
   */
  newNote(from: {
    link: string;
    what: string;
    text: string;
    picked: Range | null;
    ask: boolean;
  }): void;
}

type CardEdit = ReturnType<typeof createCardEdit>;

/** A card's key: the note's file and its ID, or its place there for a heading without one. */
const keyOf = (note: OrgNoteJson) =>
  `card:${note.file}#${note.id ?? `@${note.start}`}`;

/** The block address that a tie's source names, or null for a tie to the whole conversation. */
const blockOf = (source: string) =>
  (agentName(source) ?? "").split("#")[1] || null;

/** The notes page at the note (D24). */
const pageOf = (note: OrgNoteJson) =>
  addressOf({
    file: note.file,
    heading: note.id ? `id:${note.id}` : `*${note.title}`,
  });

function savedShows(): boolean {
  try {
    return localStorage.getItem(SHOWS) !== "0";
  } catch {
    return true;
  }
}

/** An empty element whose text org.css draws, so the cursor passes it by. */
function mark(className: string, text: string): HTMLElement {
  const el = document.createElement("span");
  el.className = className;
  el.dataset.mark = text;
  return el;
}

export function createCards(options: {
  view: HTMLElement;
  /** The notes of the view's conversation, or null before the first read and where none show, as on a subagent's page. */
  notes: () => OrgNoteJson[] | null;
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
  /** Shows another address in the view's window. */
  open: (address: string) => void;
  copy: (text: string) => void;
  /** w > in a card: puts the note's quote into the prompt box. */
  quote: (text: string) => void;
  /** A change of a note failed: the page's notice says why, and the notes read again. */
  failed: (text: string) => void;
  /** The file that a new note goes into by default (D7), or null before the first read. */
  defaultFile: () => string | null;
  /** A new note that a draft wrote, which the cards show until the next read. */
  added: (note: OrgNoteJson) => void;
  /** An accept wrote `text` as the note's title and text, which the cards show until the next read. */
  wrote: (note: OrgNoteJson, text: string) => void;
  /** The window keeps an open edit, or with null none, across Back and a switch of the buffer. */
  keep: (saved: SavedCardEdit | null) => void;
  /** The key of a command, as the help names it, for the ⋯ menu. */
  keyOf: (command: string) => string | undefined;
  echo: (text: string) => void;
  signal: AbortSignal;
}): Cards {
  const { view, signal, echo } = options;
  let shows = savedShows();
  /** Whether the last render showed the cards. */
  let showing = false;
  /** The card that has the keys, by its key, or null while the blocks have them. */
  let current: string | null = null;
  /** Each card's element and note, by key. */
  const shown = new Map<
    string,
    {
      el: HTMLElement;
      note: OrgNoteJson;
      rendered: Rendered;
      more: boolean;
      same: string;
    }
  >();
  /** The range that each note marks in its block's text, by the note's key. */
  const marked = new Map<string, Range>();
  /** The entries that got a height for their margin. */
  const sized = new Set<HTMLElement>();
  /** A new note's draft and its card, while it is open. */
  let draft: { draft: Draft; el: HTMLElement } | null = null;
  /** The note that the draft's accept wrote, whose card takes the keys at the edit's end. */
  let made: OrgNoteJson | null = null;
  /** The notes that the last render placed, in the page's order, which n and p follow. */
  let order: OrgNoteJson[] = [];
  /** In a narrow window: the notes of the open box, by key, and the block that it stands in, or null for the row. */
  let boxed: { keys: string[]; block: string | null } | null = null;
  const box = document.createElement("div");
  box.className = "card-box";
  /** In a narrow window: the capture box of a new note's draft, at the window's bottom. */
  const capture = document.createElement("div");
  capture.className = "card-capture";

  const entries = () => view.querySelector<HTMLElement>("#entries");
  const row = () => view.querySelector<HTMLElement>("#conversation-notes");
  const elOf = (key: string | null) =>
    key === null
      ? null
      : key === DRAFT
        ? (draft?.el ?? null)
        : (shown.get(key)?.el ?? null);
  const active = () => current !== null && !!elOf(current)?.isConnected;
  /** Whether the window has room for the cards. */
  const roomy = () => view.offsetWidth >= Math.max(WIDE, options.frame());

  const point = createPoint({
    view,
    blocks: ".card",
    block: () => {
      const el = elOf(current);
      return el?.isConnected ? el : null;
    },
    has: active,
    skip: ".card-foot, .card-edit",
    select: (key) => {
      current = key;
      showSelected();
    },
    moveBlock: (direction) => step(direction === "forward" ? 1 : -1),
    selectEdge: (edge) => {
      const all = [...view.querySelectorAll<HTMLElement>(".card")];
      const el = edge === "first" ? all[0] : all.at(-1);
      if (el?.dataset.key) {
        current = el.dataset.key;
        showSelected();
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

  const entryOf = (block: string) =>
    entries()?.querySelector<HTMLElement>(
      `:scope > .entry[data-block="${CSS.escape(block)}"]`,
    ) ?? null;

  /** The text nodes of the block with the address `block`, in which a range counts. */
  function textNodes(block: string): Text[] {
    const text = entryOf(block)?.querySelector(":scope > .markdown");
    const nodes: Text[] = [];
    if (!text) return nodes;
    const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode())
      nodes.push(node as Text);
    return nodes;
  }

  /** The range of `[start, end]` in the text of the block with the address `block`, or null where the text is shorter now. */
  function rangeOf(block: string, range: [number, number]): Range | null {
    const nodes = textNodes(block);
    const found = rangeIn(
      nodes.map((node) => node.length),
      range,
    );
    if (!found) return null;
    const result = document.createRange();
    result.setStart(nodes[found.start[0]] as Text, found.start[1]);
    result.setEnd(nodes[found.end[0]] as Text, found.end[1]);
    return result;
  }

  /** Where the selected text `picked` lies in the text of the block with the address `block` (D25), or null. */
  function offsetsOf(block: string, picked: Range): [number, number] | null {
    const nodes = textNodes(block);
    const last = nodes.at(-1);
    if (!last) return null;
    // A point between elements counts as the start of the next text node.
    const point = (container: Node, offset: number): [number, number] => {
      const at = nodes.indexOf(container as Text);
      if (at >= 0) return [at, offset];
      const here = document.createRange();
      here.setStart(container, offset);
      const next = nodes.findIndex((node) => here.comparePoint(node, 0) >= 0);
      return next < 0 ? [nodes.length - 1, last.length] : [next, 0];
    };
    return offsetsIn(
      nodes.map((node) => node.length),
      point(picked.startContainer, picked.startOffset),
      point(picked.endContainer, picked.endOffset),
    );
  }

  /** Sets the document's highlight `name` to `ranges`, in place of those this view set before. */
  const set = new Map<string, Range[]>();
  function highlight(name: string, ranges: Range[]): void {
    const all = CSS.highlights.get(name) ?? new Highlight();
    for (const range of set.get(name) ?? []) all.delete(range);
    for (const range of ranges) all.add(range);
    set.set(name, ranges);
    CSS.highlights.set(name, all);
  }
  signal.addEventListener("abort", () => {
    highlight(MARKED, []);
    highlight(LIT, []);
  });

  /** The note's card. A change of the note builds it again. */
  function cardOf(note: OrgNoteJson): HTMLElement {
    const key = keyOf(note);
    const same = JSON.stringify(note);
    const known = shown.get(key);
    if (known?.same === same) return known.el;
    // The card with the edit stays as it is until the edit ends.
    if (known && edits.key() === key) {
      known.note = note;
      return known.el;
    }
    const rendered = renderNote(note.text);
    const title = rendered.root.querySelector(".org-note-title");
    if (note.todo)
      title?.prepend(
        mark(`org-todo ${note.done ? "org-done" : "org-open"}`, note.todo),
      );
    if (note.tags.length) {
      const tags = document.createElement("span");
      tags.className = "org-tags";
      tags.append(...note.tags.map((tag) => mark("org-tag", tag)));
      title?.append(tags);
    }
    const el = known?.el ?? document.createElement("div");
    el.className = "card";
    el.classList.toggle("is-done", note.done);
    el.dataset.key = key;
    const more = rendered.more
      ? `<span class="card-more">${rendered.more} more ${rendered.more === 1 ? "line" : "lines"}</span>`
      : "";
    el.innerHTML = `<div class="card-foot">${more}<a class="card-file" href="${esc(pageOf(note))}" title="The note on the notes page (j)">${esc(note.file)}</a><button type="button" class="card-actions" title="The note's commands" aria-label="The note's commands">⋯</button></div>`;
    el.prepend(rendered.root);
    shown.set(key, { el, note, rendered, more: rendered.more > 0, same });
    return el;
  }

  function render(): void {
    const list = entries();
    if (signal.aborted || !list) return;
    // A card that moves to another place, as between the margin and the
    // capture box, loses the focus, and gets it back at the end.
    const had = document.activeElement;
    const focus =
      had instanceof HTMLElement && had.closest(".card") ? had : null;
    const notes = [...(options.notes() ?? [])];
    // The note of an open edit stays, also once its heading went.
    const editing = edits.key();
    const kept = editing === null ? undefined : shown.get(editing)?.note;
    if (kept && !notes.some((note) => keyOf(note) === editing))
      notes.push(kept);
    const general: OrgNoteJson[] = [];
    const byBlock = new Map<string, OrgNoteJson[]>();
    for (const note of notes) {
      const block = blockOf(note.tie.source);
      if (block) byBlock.set(block, [...(byBlock.get(block) ?? []), note]);
      else general.push(note);
    }
    // The text that the notes mark. A range that no longer fits its block's
    // text marks nothing, and its card stands at the block's top. A draft
    // marks its text too.
    marked.clear();
    if (shows)
      for (const note of notes) {
        const block = blockOf(note.tie.source);
        const range = block && note.tie.range && rangeOf(block, note.tie.range);
        if (range) marked.set(keyOf(note), range);
      }
    const drafted = draft && blockOf(draft.draft.tie.source);
    const draftRange =
      drafted &&
      draft?.draft.tie.range &&
      rangeOf(drafted, draft.draft.tie.range);
    if (draftRange) marked.set(DRAFT, draftRange);
    highlight(MARKED, [...marked.values()]);
    showing = shows && roomy();
    layout(byBlock.size > 0 || !!drafted);
    const keep = new Set<string>();
    const show = (here: OrgNoteJson[]) =>
      here.map((note) => {
        keep.add(keyOf(note));
        return cardOf(note);
      });
    order = [...general];
    let placed = false;
    for (const entry of list.querySelectorAll<HTMLElement>(
      ":scope > .entry[data-block]",
    )) {
      // The cards stand in the order of their text, a note on the whole block first.
      const startOf = (range: [number, number] | null) => range?.[0] ?? -1;
      const address = entry.dataset.block ?? "";
      const here = (byBlock.get(address) ?? []).sort(
        (a, b) => startOf(a.tie.range) - startOf(b.tie.range),
      );
      order.push(...here);
      // A folded block hides its margin's cards, so it always says "noted".
      showNoted(
        entry,
        showing && !(entry instanceof HTMLDetailsElement)
          ? 0
          : here.filter((n) => !marked.has(keyOf(n))).length,
      );
      const withDraft = showing && draft !== null && drafted === address;
      let margin = entry.querySelector<HTMLElement>(":scope > .margin");
      if (!showing || !(here.length || withDraft)) {
        // placeCommands drops the margin, unless it holds the block's commands.
        for (const el of margin?.querySelectorAll(".card") ?? []) el.remove();
        continue;
      }
      if (!margin) {
        margin = document.createElement("div");
        margin.className = "margin";
        entry.append(margin);
      }
      // The cards follow their margin's size, and their text's, which moves
      // the marks, as when a font loads.
      sizes.observe(margin);
      const text = entry.querySelector(":scope > .markdown");
      if (text) sizes.observe(text);
      const nav = margin.querySelector<HTMLElement>(":scope > .block-commands");
      const els = show(here);
      if (withDraft && draft) {
        // The draft stands among the cards by the start of its text.
        const from = startOf(draft.draft.tie.range);
        const at = here.findIndex((note) => startOf(note.tie.range) > from);
        els.splice(at < 0 ? els.length : at, 0, draft.el);
        placed = true;
      }
      placeChildren(margin, nav ? [...els, nav] : els);
    }
    const top = row();
    if (top) {
      let els: HTMLElement[] = [];
      if (showing) els = show(general);
      else if (general.length) {
        // In a narrow window, a line says how many notes the conversation has, and its tap shows them.
        let line = top.querySelector<HTMLElement>(":scope > .card-line");
        if (!line) {
          line = document.createElement("button");
          line.setAttribute("type", "button");
          line.className = "card-line";
        }
        const count = `${general.length} ${general.length === 1 ? "note" : "notes"} on the whole conversation`;
        if (line.dataset.count !== count) {
          line.dataset.count = count;
          line.innerHTML = `${NOTE_ICON}${count}`;
        }
        els = [line];
      }
      placeChildren(top, els);
      top.hidden = !els.length;
    }
    // In a narrow window, the draft's card stands in the capture box, as
    // does a draft whose block does not show.
    const main = view.querySelector("main");
    if (draft && !placed && main) {
      keep.add(DRAFT);
      placeChildren(capture, [draft.el]);
      if (capture.parentElement !== main) main.append(capture);
    } else capture.remove();
    if (placed) keep.add(DRAFT);
    placeBox(notes, keep);
    for (const key of shown.keys()) if (!keep.has(key)) shown.delete(key);
    // A moved note's card has a new key, and keeps the keys.
    if (current !== null && !keep.has(current) && moved && keep.has(moved)) {
      current = moved;
      moved = null;
    }
    if (current !== null && !keep.has(current)) leave(false);
    const segment = view.querySelector<HTMLElement>("#notes");
    const count = String(notes.length);
    if (segment && segment.dataset.count !== count) {
      segment.dataset.count = count;
      segment.hidden = !notes.length;
      segment.innerHTML = `${NOTE_ICON}${count} ${notes.length === 1 ? "note" : "notes"}`;
    }
    segment?.setAttribute("aria-pressed", String(shows));
    placeCommands();
    showSelected();
    measure();
    // A card that moved into a new node of its block took the point along.
    if (current !== null && editing === null) point.restore();
    if (focus?.isConnected && document.activeElement !== focus)
      focus.focus({ preventScroll: true });
    if (pending && options.notes() !== null) {
      const saved = pending;
      pending = null;
      const { key: _, ...texts } = saved;
      if (saved.draft) openDraft(saved.draft, texts);
      else if (!into(saved.key))
        echo("The note of the kept edit shows no more");
      else
        edits.open(
          saved.key,
          elOf(saved.key) as HTMLElement,
          texts,
          editOf(saved.key),
        );
    }
  }

  /**
   * In a narrow window: puts the cards of the open box over their text,
   * under the marks of its notes, or under "noted" or the row's line. The
   * box closes once none of its notes is left.
   */
  function placeBox(notes: OrgNoteJson[], keep: Set<string>): void {
    const host = boxed && (boxed.block ? entryOf(boxed.block) : row());
    const here = boxed
      ? notes.filter((note) => boxed?.keys.includes(keyOf(note)))
      : [];
    if (showing || !boxed || !host || !here.length) {
      boxed = null;
      box.remove();
      return;
    }
    for (const note of here) keep.add(keyOf(note));
    placeChildren(box, here.map(cardOf));
    if (box.parentElement !== host) host.append(box);
    const marks = boxed.keys.flatMap((key) => [
      ...(marked.get(key)?.getClientRects() ?? []),
    ]);
    const under = marks.length
      ? marks
      : [
          (
            host.querySelector(
              ":scope > :is(.head, summary) > .noted, :scope > .card-line",
            ) ?? host
          ).getBoundingClientRect(),
        ];
    const { top, left } = boxPlace(
      under,
      host.getBoundingClientRect(),
      box.offsetWidth,
    );
    box.style.top = `${top}px`;
    box.style.left = `${left}px`;
  }

  /**
   * The notes at the place of the note with the key `key`, in the page's
   * order: those whose marked text meets its own, or else the notes of its
   * block that mark nothing, or the notes on the whole conversation.
   */
  function placeOf(key: string): { keys: string[]; block: string | null } {
    const note = order.find((n) => keyOf(n) === key);
    const block = note ? blockOf(note.tie.source) : null;
    const range = marked.has(key) ? note?.tie.range : null;
    const keys = order
      .filter((other) => {
        if (blockOf(other.tie.source) !== block) return false;
        const theirs = marked.has(keyOf(other)) ? other.tie.range : null;
        if (!range || !theirs) return !range && !theirs;
        return theirs[0] < range[1] && range[0] < theirs[1];
      })
      .map(keyOf);
    return { keys, block };
  }

  /** In a narrow window: shows the box of the notes at the place of the note `key`, and gives that note's card the keys. */
  function openBox(key: string): boolean {
    // The keys leave the card of the box before, which would close this one.
    current = null;
    boxed = placeOf(key);
    render();
    return into(key);
  }

  /** A kept edit that waits for its card. */
  let pending: SavedCardEdit | null = null;

  /** The key of the card that a move gave the note with the keys, until its card shows. */
  let moved: string | null = null;

  const commands = createNoteCommands({
    notes: () => options.notes() ?? [],
    quote: options.quote,
    failed: options.failed,
    moved: (note, file) => {
      if (current === keyOf(note)) moved = keyOf({ ...note, file });
    },
    echo,
    signal,
  });

  /** The accept of the edit of the card `key`: the action "edit" on its note. */
  const editOf =
    (key: string): SendEdit =>
    async (start, edited) => {
      const note = shown.get(key)?.note;
      if (!note) return "the note is no longer there";
      return commands.send(note, { action: "edit", start, edited });
    };

  const todo = () => store.config?.notes.todoWords ?? DEFAULT_TODO;

  const edits = createCardEdit({
    ended: (key, { text, cursor, anchor, wrote }) => {
      if (key === DRAFT) return endDraft();
      const known = shown.get(key);
      if (!known) return;
      // The card is built again, with the written text at once.
      known.same = "";
      if (wrote !== null) options.wrote(known.note, wrote);
      render();
      const card = shown.get(key);
      if (!card || !into(key)) return;
      const moved = movePlace(text, card.note.text);
      alignRendered(
        orgSourceMap(card.rendered),
        view,
        moved(cursor),
        anchor && { pos: moved(anchor.pos), y: anchor.y },
        (caret) => point.put([caret.node, caret.offset]),
      );
    },
    keep: options.keep,
    tallest: () => {
      const { top, bottom } = options.area();
      return Math.max(120, (bottom - top) * 0.7);
    },
    scroller: view,
    area: options.area,
    todo,
    signal,
  });

  /**
   * Opens a new note's draft with its texts: its card beside its block, or
   * in the capture box, with the keys in its edit, and its text in view.
   */
  function openDraft(
    next: Draft,
    texts: Omit<SavedCardEdit, "key" | "draft">,
  ): void {
    draft = { draft: next, el: draftCard(next) };
    boxed = null;
    render();
    current = DRAFT;
    showSelected();
    edits.open(
      DRAFT,
      draft.el,
      { ...texts, draft: next },
      async (_, edited) => {
        const { answer, note } = await sendDraft(
          next,
          edited,
          todo(),
          options.failed,
          signal,
        );
        made = note;
        return answer;
      },
    );
    reveal();
  }

  /** Brings the draft into view: its card, or in the capture box, the text that it marks above it. */
  function reveal(): void {
    const el = draft?.el;
    if (!el?.isConnected) return;
    if (el.parentElement !== capture) {
      el.scrollIntoView({ block: "nearest" });
      return;
    }
    const block = draft && blockOf(draft.draft.tie.source);
    const text = marked.get(DRAFT) ?? (block && entryOf(block));
    if (!text) return;
    const { top, bottom } = text.getBoundingClientRect();
    const above = capture.getBoundingClientRect().top - 16;
    const from = options.area().top + 8;
    if (bottom > above) view.scrollTop += Math.max(bottom - above, top - from);
    else if (top < from) view.scrollTop -= from - top;
  }

  /** The draft's edit ended: its note's card stands where the draft stood, with the keys, or the keys go back to the block. */
  function endDraft(): void {
    const note = made;
    draft = null;
    made = null;
    current = null;
    if (note) options.added(note);
    render();
    if (!note || !into(keyOf(note))) options.back();
  }

  /**
   * The org keys in a card's edit (D46, ORG-NOTES.org "Keys"), on the
   * headings of the note's text, which stay under the note. The first line
   * is the note's title, where the shift keys keep their meaning and only
   * the timestamp keys work.
   */
  function outline(command: OutlineCommand, arg?: PrefixArg): unknown {
    const editor = edits.text();
    const key = edits.key();
    if (!editor || key === null) return undefined;
    const box = editor.box;
    // The moving end of a selection, as org-keys.ts reads the cursor.
    const at =
      box.selectionDirection === "backward"
        ? box.selectionStart
        : box.selectionEnd;
    if (!box.value.slice(0, at).includes("\n")) {
      if (HEADING_LINE_KEYS.has(command)) return PASS;
      if (command !== "timestamp" && command !== "timestamp-inactive") {
        echo("The first line is the note's title: the keys work below it");
        return undefined;
      }
    }
    const level = key === DRAFT ? 1 : (shown.get(key)?.note.level ?? 1);
    return runOutline(fieldTarget(box), command, {
      todo: todo(),
      top: level + 1,
      arg,
      say: echo,
    });
  }

  /** C-c C-w in the draft, and its file's button: picks the file of the new note (D27). */
  function pickDraftFile(): void {
    const open = draft;
    if (!open) {
      echo("C-c C-w picks the file of a new note");
      return;
    }
    void pickFile(
      open.draft.file,
      (file) => {
        if (draft !== open) return;
        // The draft's edit holds the same object, so a reload keeps the file.
        open.draft.file = file;
        showFile(open.el, file);
        options.keep(edits.snapshot());
        edits.focus();
      },
      echo,
      signal,
    );
  }

  function newNote(from: Parameters<Cards["newNote"]>[0]): unknown {
    if (edits.key() !== null) {
      edits.focus();
      return echo(
        "A note is in its edit: C-c C-c accepts it, C-c C-k drops it",
      );
    }
    const file = options.defaultFile();
    if (file === null) return echo("The conversation's notes are not read yet");
    const block = blockOf(from.link);
    const range = block && from.picked ? offsetsOf(block, from.picked) : null;
    const next: Draft = {
      tie: { source: from.link, range, what: from.what },
      file,
    };
    const start = draftText(from.text ? orgQuote(from.text) : null);
    const texts = {
      start,
      text: start,
      selection: [0, start.length] as [number, number],
    };
    if (!from.ask) return openDraft(next, texts);
    void pickFile(
      file,
      (picked) => {
        if (edits.key() === null) openDraft({ ...next, file: picked }, texts);
      },
      echo,
      signal,
    );
  }

  /** e and C-c ': opens the edit of the card with the keys, with the cursor on the character where the card's cursor stands (D19). */
  function startEdit(): unknown {
    if (current === null) return;
    const key = current;
    const card = shown.get(key);
    if (!card) return;
    if (edits.key() === key) return edits.focus();
    if (edits.key() !== null)
      return echo(
        "Another note is in its edit: C-c C-c accepts it, C-c C-k drops it",
      );
    const before = renderedAnchor(orgSourceMap(card.rendered), options.area());
    const pos = before.anchor?.pos ?? before.cursor ?? 0;
    edits.open(
      key,
      card.el,
      { start: card.note.text, text: card.note.text, selection: [pos, pos] },
      editOf(key),
      before.anchor,
    );
  }

  /** Where the cards go, a block with notes that mark nothing says so under its time. */
  function showNoted(entry: HTMLElement, count: number): void {
    // A folded block's line is its summary, whose end an ellipsis can cut,
    // so its mark goes first.
    const summary = entry.querySelector<HTMLElement>(":scope > summary");
    const head = summary ?? entry.querySelector<HTMLElement>(":scope > .head");
    let noted = head?.querySelector<HTMLElement>(":scope > .noted");
    if (!head || !count) {
      noted?.remove();
      return;
    }
    if (!noted) {
      noted = document.createElement("span");
      noted.className = "noted";
      if (summary) summary.prepend(noted);
      else head.append(noted);
    }
    noted.title = shows
      ? "The block has notes. The notes page shows them"
      : "Show the notes beside their blocks (C-c n b)";
    const text = count === 1 ? "noted" : `${count} notes`;
    if (noted.textContent !== text) noted.textContent = text;
  }

  let anchored = false;
  function layout(has = anchored): void {
    anchored = has;
    const frame = options.frame();
    const wide = shows && anchored && roomy();
    view.classList.toggle("with-margin", wide);
    // The column keeps its width: the margin's room adds to the frame.
    const margin = Number.parseFloat(view.style.getPropertyValue("--margin"));
    const end = Number.isNaN(margin) ? 0 : END - margin;
    view.style.setProperty("--frame", `${wide ? frame + end : frame}px`);
  }

  /**
   * Right of the column, the selected block's commands follow its cards in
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

  /**
   * Puts each card at the height of the text that it marks, and under the
   * card before it, and makes each entry at least as tall as its margin.
   */
  function measure(): void {
    const now = new Set<HTMLElement>();
    if (view.classList.contains("with-margin"))
      for (const margin of view.querySelectorAll<HTMLElement>(
        "#entries > .entry > .margin",
      )) {
        const top = margin.getBoundingClientRect().top;
        const cards = [
          ...margin.querySelectorAll<HTMLElement>(":scope > .card"),
        ];
        const tops = stackCards(
          cards.map((card) => {
            const range = marked.get(card.dataset.key ?? "");
            const at = range?.getClientRects()[0]?.top;
            return {
              wanted: at === undefined ? 0 : Math.max(0, at - top),
              height: card.offsetHeight,
            };
          }),
          GAP,
        );
        let free = 0;
        for (const [n, card] of cards.entries()) {
          const gap = `${(tops[n] as number) - free}px`;
          if (card.style.marginTop !== gap) card.style.marginTop = gap;
          free = (tops[n] as number) + card.offsetHeight;
        }
        const entry = margin.parentElement as HTMLElement;
        const height = `${margin.offsetTop + margin.offsetHeight + 6}px`;
        if (entry.style.minHeight !== height) entry.style.minHeight = height;
        now.add(entry);
      }
    for (const entry of sized) if (!now.has(entry)) entry.style.minHeight = "";
    sized.clear();
    for (const entry of now) sized.add(entry);
  }
  // The cards follow a change of a size in the next frame: a change inside
  // the observer would resize what the observers of this frame watch, which
  // they then miss.
  let next = 0;
  const sizes = new ResizeObserver((changes) => {
    // A margin that left the page reports its size of 0 once, and goes.
    for (const { target } of changes)
      if (!target.isConnected) sizes.unobserve(target);
    cancelAnimationFrame(next);
    next = requestAnimationFrame(() => {
      if (signal.aborted) return;
      if (showing !== (shows && roomy())) return render();
      layout();
      measure();
    });
  });
  sizes.observe(view);
  signal.addEventListener("abort", () => sizes.disconnect());

  /** The card with the keys shows as selected, with all of its text (D32). */
  function showSelected(): void {
    for (const [key, { el, more }] of shown) {
      el.classList.toggle("selected", key === current);
      el.firstElementChild?.classList.toggle(
        "org-clip",
        more && key !== current,
      );
    }
  }

  /**
   * Gives the keys to the card, also from the prompt box, with the cursor at
   * the start of its text, in view. The card's block becomes the selected
   * one, where the keys go back.
   */
  function into(key: string): boolean {
    const el = elOf(key);
    if (!el?.isConnected) return false;
    const focus = document.activeElement;
    if (focus instanceof HTMLElement && !focus.closest(".card")) focus.blur();
    const entry = el.closest<HTMLElement>("#entries > .entry");
    current = key;
    if (entry?.dataset.key && entry !== options.block())
      options.select(entry.dataset.key);
    showSelected();
    options.hold(() => point.toEdge("backward"));
    return true;
  }

  function enter(): boolean {
    const block = options.block();
    const { focusNode, focusOffset } = document.getSelection() ?? {};
    const marks = (key: string | undefined) => {
      const range = marked.get(key ?? "");
      return (
        !!focusNode && !!range?.isPointInRange(focusNode, focusOffset ?? 0)
      );
    };
    if (!showing) {
      // In a narrow window, the box of the notes at the cursor's text.
      if (!shows) return false;
      const here = order.filter(
        (note) => blockOf(note.tie.source) === block?.dataset.block,
      );
      const note = here.find((n) => marks(keyOf(n))) ?? here[0];
      return !!note && openBox(keyOf(note));
    }
    const beside = [
      ...(block?.querySelectorAll<HTMLElement>(
        ":scope > .margin > .card:not(.draft)",
      ) ?? []),
    ];
    const marking = beside.find((el) => marks(el.dataset.key));
    const key = (marking ?? beside[0])?.dataset.key;
    return !!key && into(key);
  }

  function leave(back = true): boolean {
    if (boxed) {
      boxed = null;
      box.remove();
    }
    if (current === null) return false;
    current = null;
    showSelected();
    if (back) options.back();
    return true;
  }

  /** n and p: the next card, or the one before, in the page's order. In a narrow window, its box. */
  function step(by: 1 | -1): void {
    const at = order.findIndex((note) => keyOf(note) === current);
    const next = order[at + by];
    if (!next) echo(by > 0 ? "No note below" : "No note above");
    else if (showing) into(keyOf(next));
    else openBox(keyOf(next));
  }

  /** The card with the keys. */
  const chosen = () => (current === null ? undefined : shown.get(current));
  const onCard =
    (act: (card: NonNullable<ReturnType<typeof chosen>>) => unknown) => () => {
      const card = chosen();
      if (!card) return echo("Step into a note first: s-f or C-c n o");
      if (edits.key() === current)
        return echo(
          "The note is in its edit: C-c C-c accepts it, C-c C-k drops it",
        );
      act(card);
    };
  const onNote = (act: (note: OrgNoteJson) => unknown) =>
    onCard((card) => act(card.note));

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

  /** Follows a link of a card's text, where the page knows how. */
  function follow(target: string): void {
    const kind = linkKind(target);
    const id = /^id:(.+)$/i.exec(target)?.[1];
    if (id)
      options.open(`/notes#${new URLSearchParams({ heading: `id:${id}` })}`);
    else if (kind === "note" || kind === "agent") followLink(view, target);
    else if (kind === "url" && /^(?:https?|mailto):/i.test(target))
      openLink(target);
    else echo(`Follow the link ${target} on the notes page (j)`);
  }

  /** C-c n l: the conversation's notes in the palette. A pick goes to its card, or to the notes page where no card shows. */
  function listNotes(): void {
    const notes = options.notes() ?? [];
    openPalette(
      notes.map((note) => ({
        label: note.title,
        detail: [note.todo ?? "", note.tie.from ?? "", ...note.tags, note.file]
          .filter((part) => part)
          .join(" · "),
        run: () => {
          if (!shows) setShows(true);
          if (!into(keyOf(note))) options.open(pageOf(note));
        },
      })),
      notes.length
        ? "The conversation's notes"
        : "The conversation has no notes",
      { signal },
    );
  }

  /** The pointer over marked text lights its card, and the pointer over a card lights its text. */
  function light(keys: string[]): void {
    for (const [key, { el }] of shown)
      el.classList.toggle("lit", keys.includes(key));
    highlight(
      LIT,
      keys.flatMap((key) => marked.get(key) ?? []),
    );
  }
  /** Whether the marked text `range` lies under the pointer of `e`. */
  const under = (range: Range, e: MouseEvent) =>
    [...range.getClientRects()].some(
      (r) =>
        r.left <= e.clientX &&
        e.clientX <= r.right &&
        r.top <= e.clientY &&
        e.clientY <= r.bottom,
    );
  let lit = "";
  view.addEventListener(
    "pointermove",
    (e) => {
      const target = e.target as Element;
      const card = target.closest?.<HTMLElement>(".card");
      const keys = card
        ? [card.dataset.key ?? ""]
        : target.closest?.(".entry > .markdown")
          ? [...marked].flatMap(([key, range]) =>
              under(range, e) ? [key] : [],
            )
          : [];
      if (keys.join("\n") === lit) return;
      lit = keys.join("\n");
      light(keys);
    },
    { signal },
  );
  view.addEventListener(
    "pointerleave",
    () => {
      lit = "";
      light([]);
    },
    { signal },
  );

  // A click into a card gives it the keys, and a click elsewhere takes them.
  view.addEventListener(
    "mousedown",
    (e) => {
      const target = e.target as Element;
      const key = target.closest<HTMLElement>(".card")?.dataset.key;
      if (key) {
        current = key;
        showSelected();
      } else if (current !== null && !target.closest("dialog, [popover]"))
        leave(false);
    },
    { signal },
  );
  view.addEventListener(
    "click",
    (e) => {
      const target = e.target as Element;
      const noted = target.closest(":is(.head, summary) > .noted");
      if (noted && !shows) {
        setShows(true);
        return void enter();
      }
      if (target.closest(".card-pick")) return pickDraftFile();
      // In a narrow window, a tap on marked text, on "noted", or on the
      // row's line shows the notes of that place in a box (D24).
      if (shows && !showing && document.getSelection()?.isCollapsed !== false) {
        const block =
          target.closest<HTMLElement>("#entries > .entry")?.dataset.block;
        const note = target.closest(".card-line")
          ? order.find((n) => !blockOf(n.tie.source))
          : noted && block
            ? order.find(
                (n) => blockOf(n.tie.source) === block && !marked.has(keyOf(n)),
              )
            : block && target.closest(".entry > .markdown")
              ? order.find((n) => {
                  const range = marked.get(keyOf(n));
                  return range && under(range, e);
                })
              : undefined;
        if (note) return void openBox(keyOf(note));
      }
      const file = target.closest<HTMLAnchorElement>(".card a.card-file");
      const link = target.closest<HTMLElement>(".card a.org-link");
      const actions = target.closest<HTMLElement>(".card .card-actions");
      const box = target.closest<HTMLElement>(".card .org-box");
      const card = shown.get(
        target.closest<HTMLElement>(".card")?.dataset.key ?? "",
      );
      if (actions && card)
        commands.menu(actions, card, options.keyOf, () => {
          current = card.el.dataset.key ?? null;
          startEdit();
        });
      else if (box && card)
        void commands.tick(card.note, Number(box.dataset.at));
      else if (file) {
        e.preventDefault();
        options.open(file.getAttribute("href") ?? "");
      } else if (link?.dataset.target) {
        e.preventDefault();
        follow(link.dataset.target);
      }
    },
    { signal },
  );

  const run: Cards["run"] = {
    "open-note": () => {
      const link = point
        .node()
        ?.parentElement?.closest<HTMLElement>("a.org-link");
      if (link?.dataset.target) follow(link.dataset.target);
      else echo("No link at the cursor");
    },
    "next-note": () => step(1),
    "previous-note": () => step(-1),
    "next-link": () => {
      if (!point.toLink("forward")) echo("No link after the cursor");
    },
    "previous-link": () => {
      if (!point.toLink("backward")) echo("No link before the cursor");
    },
    // M-.: the keys go to the note's block, with the cursor at the text
    // that the note marks.
    "note-source": onNote((note) => {
      const range = marked.get(keyOf(note));
      if (!blockOf(note.tie.source))
        return echo("The note is on the whole conversation");
      leave(false);
      options.back(
        range ? [range.startContainer as Text, range.startOffset] : undefined,
      );
    }),
    "show-on-notes-page": onNote((note) => options.open(pageOf(note))),
    "leave-notes": () => {
      if (!point.drop()) leave();
    },
    "into-note": () => {
      if (!shows) setShows(true);
      if (!enter()) echo("No note beside this block");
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
    "toggle-task": onCard((card) => {
      const box = point
        .node()
        ?.parentElement?.closest(".org-li")
        ?.querySelector<HTMLElement>(":scope > .org-box");
      if (!box) return echo("The cursor's line has no task");
      void commands.tick(card.note, Number(box.dataset.at));
    }),
    "toggle-note-done": onCard(commands.run["toggle-note-done"]),
    "note-labels": onCard(commands.run["note-labels"]),
    "delete-note": onCard(commands.run["delete-note"]),
    "copy-note-link": onCard(commands.run["copy-note-link"]),
    "copy-note-quote": onCard(commands.run["copy-note-quote"]),
    "note-quote-into-prompt": onCard(commands.run["note-quote-into-prompt"]),
    "edit-note": () => {
      if (!chosen()) return echo("Step into a note first: s-f or C-c n o");
      startEdit();
    },
    "open-in-emacs": (arg) => {
      if (!hasPrefixArg(arg)) return run["edit-note"]();
      onCard(commands.run["open-in-emacs"])();
    },
    "accept-edit": () => void edits.accept(),
    "reject-edit": () => void edits.reject(true),
    "drop-edit": () => void edits.reject(false),
    "note-file": pickDraftFile,
    "move-note": onCard(commands.run["move-note"]),
    ...(Object.fromEntries(
      OUTLINE.map(({ name }) => [
        name,
        (arg?: PrefixArg) => outline(name, arg),
      ]),
    ) as Record<OutlineCommand, (arg?: PrefixArg) => unknown>),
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
      const entry = elOf(current)?.closest<HTMLElement>("#entries > .entry");
      if (current !== null && entry && entry.dataset.key !== key) leave(false);
      queueMicrotask(placeCommands);
    },
    restoreTo: (saved) => {
      if (into(saved.focus.key)) point.restoreTo(saved);
    },
    snapshot: edits.snapshot,
    restoreEdit: (saved) => {
      pending = saved;
      render();
    },
    editText: edits.text,
    newNote,
  };
}

/**
 * Puts `children` into `parent` in this order, and moves only those out of
 * place, so a render keeps the focus and the scroll. The cursor of the
 * point (point.ts) stays where it is.
 */
function placeChildren(parent: HTMLElement, children: HTMLElement[]): void {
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
