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
// s-f or C-c n o, or a click into a card, gives the keys to the cards, and
// s-b or ESC gives them back to the blocks. There a point of their own
// (point.ts) moves through a card's text, and the card with the keys shows
// all of its text. The commands of a note act on the card with the keys
// (card-commands.ts), and e opens the card's edit (card-edit.ts).

import { DEFAULT_TODO } from "../shared/org.ts";
import { agentName } from "../view/agent-links.ts";
import type { OrgNoteJson } from "../view/org.ts";
import type { TextSelection } from "./buffers.ts";
import { createNoteCommands } from "./card-commands.ts";
import { createCardEdit, type SavedCardEdit } from "./card-edit.ts";
import { rangeIn, stackCards } from "./card-places.ts";
import { followLink } from "./frame.ts";
import { esc } from "./html.ts";
import { openLink } from "./keyboard.ts";
import { hasPrefixArg, type PrefixArg } from "./keys.ts";
import { NOTE_ICON, placeChildren } from "./note.ts";
import { addressOf } from "./notes-places.ts";
import {
  caretOf,
  linkKind,
  type Rendered,
  renderNote,
  sourceOf,
} from "./org.ts";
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
  | "drop-edit";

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
}

type CardEdit = ReturnType<typeof createCardEdit>;

/** A card's key: the note's file and its ID, or its place there for a heading without one. */
const keyOf = (note: OrgNoteJson) =>
  `card:${note.file}#${note.id ?? `@${note.start}`}`;

/** The block address that the note's tie names, or null for a tie to the whole conversation. */
const blockOf = (note: OrgNoteJson) =>
  (agentName(note.tie.source) ?? "").split("#")[1] || null;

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

  const entries = () => view.querySelector<HTMLElement>("#entries");
  const row = () => view.querySelector<HTMLElement>("#conversation-notes");
  const elOf = (key: string | null) =>
    key === null ? null : (shown.get(key)?.el ?? null);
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

  /** The range of `[start, end]` in the text of the block with the address `block`, or null where the text is shorter now. */
  function rangeOf(block: string, range: [number, number]): Range | null {
    const text = entries()?.querySelector<HTMLElement>(
      `:scope > .entry[data-block="${CSS.escape(block)}"] > .markdown`,
    );
    if (!text) return null;
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode())
      nodes.push(node as Text);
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
    const notes = [...(options.notes() ?? [])];
    // The note of an open edit stays, also once its heading went.
    const editing = edits.key();
    const kept = editing === null ? undefined : shown.get(editing)?.note;
    if (kept && !notes.some((note) => keyOf(note) === editing))
      notes.push(kept);
    const general: OrgNoteJson[] = [];
    const byBlock = new Map<string, OrgNoteJson[]>();
    for (const note of notes) {
      const block = blockOf(note);
      if (block) byBlock.set(block, [...(byBlock.get(block) ?? []), note]);
      else general.push(note);
    }
    // The text that the notes mark. A range that no longer fits its block's
    // text marks nothing, and its card stands at the block's top.
    marked.clear();
    if (shows)
      for (const note of notes) {
        const block = blockOf(note);
        const range = block && note.tie.range && rangeOf(block, note.tie.range);
        if (range) marked.set(keyOf(note), range);
      }
    highlight(MARKED, [...marked.values()]);
    showing = shows && roomy();
    layout(byBlock.size > 0);
    const keep = new Set<string>();
    const show = (here: OrgNoteJson[]) =>
      here.map((note) => {
        keep.add(keyOf(note));
        return cardOf(note);
      });
    for (const entry of list.querySelectorAll<HTMLElement>(
      ":scope > .entry[data-block]",
    )) {
      // The cards stand in the order of their text, a note on the whole block first.
      const here = (byBlock.get(entry.dataset.block ?? "") ?? []).sort(
        (a, b) => (a.tie.range?.[0] ?? -1) - (b.tie.range?.[0] ?? -1),
      );
      showNoted(
        entry,
        showing ? 0 : here.filter((n) => !marked.has(keyOf(n))).length,
      );
      let margin = entry.querySelector<HTMLElement>(":scope > .margin");
      if (!showing || !here.length) {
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
      placeChildren(margin, nav ? [...els, nav] : els);
    }
    const top = row();
    if (top) {
      const els = showing ? show(general) : [];
      placeChildren(top, els);
      top.hidden = !els.length;
    }
    for (const key of shown.keys()) if (!keep.has(key)) shown.delete(key);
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
    if (pending && options.notes() !== null) {
      const saved = pending;
      pending = null;
      if (!into(saved.key)) echo("The note of the kept edit shows no more");
      else {
        const { key: _, ...texts } = saved;
        edits.open(saved.key, elOf(saved.key) as HTMLElement, texts);
      }
    }
  }

  /** A kept edit that waits for its card. */
  let pending: SavedCardEdit | null = null;

  const commands = createNoteCommands({
    notes: () => options.notes() ?? [],
    quote: options.quote,
    failed: options.failed,
    echo,
    signal,
  });

  const edits = createCardEdit({
    send: async (key, start, edited) => {
      const note = shown.get(key)?.note;
      if (!note) return "the note is no longer there";
      return commands.send(note, { action: "edit", start, edited });
    },
    ended: (key, { pos, y, wrote }) => {
      const known = shown.get(key);
      if (!known) return;
      // The card is built again, with the written text at once.
      known.same = "";
      if (wrote !== null) options.wrote(known.note, wrote);
      render();
      const card = shown.get(key);
      const at = card && caretOf(card.rendered, pos);
      if (!card || !at || !into(key)) return;
      point.put([at.node, at.offset]);
      const now = at.node.parentElement?.getBoundingClientRect().top;
      if (y !== null && now !== undefined) view.scrollTop += now - y;
    },
    keep: options.keep,
    tallest: () => {
      const { top, bottom } = options.area();
      return Math.max(120, (bottom - top) * 0.7);
    },
    scrollBy: (dy) => {
      view.scrollTop += dy;
    },
    todo: () => store.config?.notes.todoWords ?? DEFAULT_TODO,
    signal,
  });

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
    const { focusNode, focusOffset } = document.getSelection() ?? {};
    const inCard = !!focusNode && card.rendered.root.contains(focusNode);
    const pos = inCard
      ? sourceOf(card.rendered, focusNode, focusOffset ?? 0)
      : 0;
    const range = inCard ? document.getSelection()?.getRangeAt(0) : null;
    const y = range?.getClientRects()[0]?.top ?? null;
    edits.open(
      key,
      card.el,
      { start: card.note.text, text: card.note.text, selection: [pos, pos] },
      y,
    );
  }

  /** Where the cards go, a block with notes that mark nothing says so under its time. */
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
      head.append(noted);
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
    if (!showing) return false;
    const block = options.block();
    const beside = [
      ...(block?.querySelectorAll<HTMLElement>(":scope > .margin > .card") ??
        []),
    ];
    const { focusNode, focusOffset } = document.getSelection() ?? {};
    const marking = beside.find((el) => {
      const range = marked.get(el.dataset.key ?? "");
      return focusNode && range?.isPointInRange(focusNode, focusOffset ?? 0);
    });
    const key = (marking ?? beside[0])?.dataset.key;
    return !!key && into(key);
  }

  function leave(back = true): boolean {
    if (current === null) return false;
    current = null;
    showSelected();
    if (back) options.back();
    return true;
  }

  /** n and p: the next card, or the one before, in the page's order. */
  function step(by: 1 | -1): void {
    const all = [...view.querySelectorAll<HTMLElement>(".card")];
    const at = all.findIndex((el) => el.dataset.key === current);
    const key = all[at + by]?.dataset.key;
    if (key) into(key);
    else echo(by > 0 ? "No note below" : "No note above");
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
  let lit = "";
  view.addEventListener(
    "pointermove",
    (e) => {
      const target = e.target as Element;
      const card = target.closest?.<HTMLElement>(".card");
      const under = (range: Range) =>
        [...range.getClientRects()].some(
          (r) =>
            r.left <= e.clientX &&
            e.clientX <= r.right &&
            r.top <= e.clientY &&
            e.clientY <= r.bottom,
        );
      const keys = card
        ? [card.dataset.key ?? ""]
        : target.closest?.(".entry > .markdown")
          ? [...marked].flatMap(([key, range]) => (under(range) ? [key] : []))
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
      if (target.closest(".head > .noted") && !shows) {
        setShows(true);
        return void enter();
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
      if (!blockOf(note)) return echo("The note is on the whole conversation");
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
      if (!showing) echo("The window is too narrow for the cards");
      else if (!enter()) echo("No note beside this block");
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
  };
}
