// The old notes page, the frame's buffer at /old-notes (frame.ts; BRIEF.org,
// "Notes"), until the org notes replace it (ORG-NOTES.org, step 5): every
// Markdown note in full, in one column, in groups. The chip line
// filters, groups, and sorts the notes, and its filters live in the
// address, as src/view/notes.ts names them, with the grouping and the sort.
// The address's hash #note=<id> selects a note, and #new starts a new one.
// The default grouping shows the sections: a note's section is the one that
// Robert named for it, else its conversation's.
//
// It is a page module as frame.ts says. openOldNotes opens the tab's one
// buffer of the page, which holds what every window on it shares: the
// filters, the grouping, the sort, the folds, and the note that keeps its
// place in the sort while the cursor is in it. Each view holds the DOM, the
// selection and the scroll, the cursor in the notes' text (point.ts), the
// edit of a note (note.ts), and the keys. The selected item is a group's
// heading (g|<group>) or a note (<group>|<note ID>): a note with two labels
// shows under each label's group.

import type { Change } from "../server/state.ts";
import { agentName } from "../view/agent-links.ts";
import { dayLabel } from "../view/closed.ts";
import {
  DEFAULT_NOTE_FILTERS,
  filterNotes,
  NOTE_STATES,
  type Note,
  type NoteFilters,
  noteQuery,
  noteTitle,
  readNoteFilters,
  sectionError,
  sourceAgent,
} from "../view/notes.ts";
import {
  age,
  type LabelChoice,
  labelChoice,
  NEXT_CHOICE,
  NO_LABEL,
  readLabelTerm,
  splitName,
  withLabelChoice,
} from "../view/view.ts";
import { agentAddress } from "./agent-links.ts";
import { post } from "./agent-panel.ts";
import { startAvy } from "./avy-ui.ts";
import {
  type BufferHandle,
  go,
  inActiveWindow,
  openAllNotes,
  openAllPins,
  setAddress,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc, labelChip } from "./html.ts";
import {
  checkedCount,
  copyToClipboard,
  echo,
  fieldText,
  PASS,
  type Run,
  registerKeys,
  showTitle,
} from "./keyboard.ts";
import { COPILOT, OLD_NOTES, type PrefixArg } from "./keys.ts";
import { closeMenu, type MenuItem, showMenu } from "./menu.ts";
import {
  copyNoteLink,
  copyNoteQuote,
  createNote,
  deleteDialogKey,
  deleteNote,
  deleteSection,
  doneBox,
  dropsSelection,
  editNoteLabels,
  NOTE_ACTS,
  NOTE_FIELD,
  NOTE_ICON,
  noteEditor,
  noteLabels,
  noteMenu,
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
import {
  openActions,
  openPalette,
  type PaletteEntry,
  pickOption,
} from "./palette.ts";
import { createPoint } from "./point.ts";
import { savedKeys } from "./start.ts";
import { store } from "./store.ts";

const GROUPS = ["section", "label", "day", "status", "none"] as const;
type Grouping = (typeof GROUPS)[number];
const SORTS = {
  place: "place in the conversation",
  changed: "last change",
  created: "newest",
  title: "title",
} as const;
type Sort = keyof typeof SORTS;

/** What a reload keeps of the buffer. */
interface SavedBuffer {
  filters: NoteFilters;
  grouping: Grouping;
  sort: Sort;
  folded: string[];
}

/** One group of the page: its key, its heading's HTML (none without groups), and its notes. */
interface Group {
  key: string;
  heading: string | null;
  notes: Note[];
}

/**
 * What the sort reads of the note that the cursor is in, from before its
 * text changed: it keeps its place until the cursor leaves it.
 */
interface Held {
  id: string;
  updated: string;
  title: string;
}

const MARKUP = `
<header class="top page-head">
  <nav class="mode-line" aria-label="Notes">
    <span class="zone">
      <a href="/" class="segment back" title="All agents (q)">◀ <span class="roomy">All agents</span></a>
      <h1 class="segment title">${NOTE_ICON}Notes</h1>
      <span class="segment np-count" id="count"></span>
      <span class="segment np-state" id="state"></span>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" data-command="new-note" title="A new note in a section that you pick or name">New note <kbd data-key="new-note"></kbd></button>
      <button type="button" class="segment" data-command="palette" title="The command palette">Commands <kbd data-key="palette"></kbd></button>
      <button type="button" class="segment" data-command="help" title="All keys of this page">Keys <kbd data-key="help"></kbd></button>
    </span>
  </nav>
  <search class="chip-line">
    <span class="filter-chip" data-chip="show"><button type="button" aria-haspopup="menu" aria-expanded="false" title="Show active, done, or all notes (t d)"><span class="word">show:</span><span data-value></span> <span class="drop">▾</span></button></span>
    <span class="filter-chip" data-chip="group"><button type="button" aria-haspopup="menu" aria-expanded="false" title="Group by (t g)"><span class="word">group:</span><span data-value></span> <span class="drop">▾</span></button></span>
    <span class="filter-chip" data-chip="sort"><button type="button" aria-haspopup="menu" aria-expanded="false" title="Sort by (t s)"><span class="word">sort:</span><span data-value></span> <span class="drop">▾</span></button></span>
    <span class="filter-chip" data-chip="label"><button type="button" aria-haspopup="menu" aria-expanded="false" title="Filter by label (t l)"><span class="word">label:</span><span data-value></span> <span class="drop">▾</span></button></span>
    <span class="filter-chip" data-chip="agent" hidden><button type="button" title="The notes of one conversation"><span class="word">conversation:</span><span data-value></span></button><button type="button" class="remove" aria-label="Show the notes of all conversations" title="Show the notes of all conversations">×</button></span>
    <input type="search" id="q" class="filter-text" aria-label="Search notes" placeholder="search notes  /" spellcheck="false" autocomplete="off" />
  </search>
</header>
<main>
  <p class="notice" id="problems" role="status" hidden></p>
  <div class="np-doc" id="doc"></div>
</main>`;

/** The grouping and the sort that an address names, with the defaults. */
function arrangement(address: URL): { grouping: Grouping; sort: Sort } {
  const p = address.searchParams;
  const grouping = p.get("group") as Grouping | null;
  const sort = p.get("sort") as Sort | null;
  return {
    grouping: grouping && GROUPS.includes(grouping) ? grouping : "section",
    sort: sort && Object.hasOwn(SORTS, sort) ? sort : "place",
  };
}

/** Whether the store lists the agent `name` ("<machine>:<id>") as open. */
function isOpen(name: string): boolean {
  const [machine, id] = splitName(name) ?? [];
  for (const { info, agents } of store.targets.values())
    if (info.label === machine || info.id === machine)
      return [...agents.values()].some((a) => a.record.id === id);
  return false;
}

/** Where a note's first source stands in its transcript: the byte offset of its block, or -1 for the conversation as a whole. */
function blockOffset(note: Note): number {
  const block = agentName(note.sources[0]?.link ?? "")?.split("#")[1];
  return block ? Number(block.split(".")[0]) : -1;
}

/** The agent of a note's first source, or "" for a note without a conversation. */
const agentOf = (note: Note) => sourceAgent(note.sources[0]?.link ?? "") ?? "";

/**
 * The key of a note's section, which is also its group's key: n:<name> for
 * a section that Robert named, c:<agent> for its conversation's, and c: for
 * none. It holds no "|", as an item's key needs (groupOfKey).
 */
function sectionKey(note: Note): string {
  return note.section === null
    ? `c:${agentOf(note)}`
    : `n:${encodeURIComponent(note.section)}`;
}

/** The heading's HTML of the section `key`, of which `note` is a note: a section's name, or its conversation's agent, workspace, and machine. */
function sectionHeading(key: string, note: Note | undefined): string {
  if (key.startsWith("n:"))
    return `<span class="title clip">${esc(note?.section ?? "")}</span>`;
  const name = key.slice(2);
  const source = note?.sources[0];
  const [machine = "", id = name] = splitName(name) ?? [];
  return `<span class="title clip">${esc(source?.agent ?? id)}</span><span class="muted clip">${source?.workspace ? `${esc(source.workspace)} on ` : ""}${esc(machine)}</span>${isOpen(name) ? "" : '<span class="tag">closed</span>'}`;
}

/** The words of a group's heading, from its HTML, part by part: its title first. */
function headingWords(html: string): string[] {
  const template = document.createElement("template");
  template.innerHTML = html;
  return [...template.content.children].map((el) => el.textContent ?? "");
}

export function openOldNotes(
  address: URL,
  _signal: AbortSignal,
  saved: unknown,
): BufferHandle {
  // -------------------------------------------------------------------------
  // The buffer's state. Only the buffer's functions change it, and then call
  // update(), which renders every view.

  const restored = saved as SavedBuffer | undefined;
  let filters: NoteFilters =
    restored?.filters ?? readNoteFilters(address.searchParams).filters;
  let { grouping, sort } = restored ?? arrangement(address);
  const folded = new Set<string>(restored?.folded ?? []);
  let held: Held | null = null;

  const views = new Set<{
    render(animate?: boolean, flyer?: string): void;
    changed(change?: Change): void;
    leaveEdit(): void;
    /** The note that the view edits. */
    edited(): Note | undefined;
  }>();
  const update = (animate = false, flyer?: string) => {
    for (const view of views) view.render(animate, flyer);
  };

  /** The address of the buffer's filters, grouping, and sort. */
  function query(): string {
    const params = noteQuery(filters);
    if (grouping !== "section") params.set("group", grouping);
    if (sort !== "place") params.set("sort", sort);
    const text = params.toString();
    return `/old-notes${text ? `?${text}` : ""}`;
  }

  /** Changes the arrangement: the edit ends first, since its note moves. */
  function arrange(change: () => void): void {
    for (const view of views) view.leaveEdit();
    held = null;
    change();
    for (const root of roots) setAddress(root, query());
    update(true);
  }

  const sortOf = (note: Note) =>
    held?.id === note.id
      ? held
      : { updated: note.updated, title: noteTitle(note.body) };

  /** The notes that the filters show, in their groups and the sort. */
  function groups(): Group[] {
    const compare: Record<Sort, (a: Note, b: Note) => number> = {
      place: (a, b) =>
        sectionKey(a).localeCompare(sectionKey(b)) ||
        blockOffset(a) - blockOffset(b) ||
        a.created.localeCompare(b.created),
      changed: (a, b) => sortOf(b).updated.localeCompare(sortOf(a).updated),
      created: (a, b) => b.created.localeCompare(a.created),
      title: (a, b) => sortOf(a).title.localeCompare(sortOf(b).title),
    };
    const notes = filterNotes(store.notes.values(), filters);
    // The note that the cursor is in stays, also when the filters no longer show it.
    const kept = held && store.notes.get(held.id);
    if (kept && !notes.includes(kept)) notes.push(kept);
    // A note that went elsewhere while a window edits it stays, with its field.
    for (const view of views) {
      const gone = view.edited();
      if (
        gone &&
        !store.notes.has(gone.id) &&
        !notes.some((n) => n.id === gone.id)
      )
        notes.push(gone);
    }
    notes.sort(compare[sort]);
    const group = (key: string, heading: string | null, list: Note[]) => ({
      key,
      heading,
      notes: list,
    });
    if (grouping === "label") {
      const names = [...new Set(notes.flatMap((n) => n.labels))].sort();
      const out = names.map((l) =>
        group(
          `l:${l}`,
          labelChip(l),
          notes.filter((n) => n.labels.includes(l)),
        ),
      );
      const bare = notes.filter((n) => !n.labels.length);
      if (bare.length)
        out.push(group("l:", '<span class="muted">no label</span>', bare));
      return out;
    }
    if (grouping === "section") {
      const keys = [...new Set(notes.map(sectionKey))].filter(
        (k) => k !== "c:",
      );
      // The section with the newest change first.
      const newest = (key: string) =>
        notes
          .filter((n) => sectionKey(n) === key)
          .map((n) => sortOf(n).updated)
          .sort()
          .at(-1) ?? "";
      if (sort !== "place" && sort !== "title")
        keys.sort((a, b) => newest(b).localeCompare(newest(a)));
      const out = keys.map((key) => {
        const list = notes.filter((n) => sectionKey(n) === key);
        return group(key, sectionHeading(key, list[0]), list);
      });
      const bare = notes.filter((n) => sectionKey(n) === "c:");
      if (bare.length)
        out.push(group("c:", '<span class="title">No section</span>', bare));
      return out;
    }
    if (grouping === "day") {
      const now = Date.now();
      const day = (n: Note) => dayLabel(Date.parse(sortOf(n).updated), now);
      // The newest day first, whatever the sort inside the days.
      const newest = notes.toSorted((a, b) =>
        sortOf(b).updated.localeCompare(sortOf(a).updated),
      );
      return [...new Set(newest.map(day))].map((d) =>
        group(
          `d:${d}`,
          `<span class="title">${esc(d)}</span><span class="muted">last change</span>`,
          notes.filter((n) => day(n) === d),
        ),
      );
    }
    if (grouping === "status")
      return [false, true]
        .map((done) =>
          group(
            `s:${done ? "done" : "active"}`,
            `<span class="title">${done ? "Done" : "Active"}</span>`,
            notes.filter((n) => n.done === done),
          ),
        )
        .filter((g) => g.notes.length);
    return [group("all", null, notes)];
  }

  /** The roots of the views. */
  const roots = new Set<HTMLElement>();

  // -------------------------------------------------------------------------
  // A view of the buffer in a window's root.

  function view(
    root: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): {
    snapshot(): { scrollY: number };
    restored: Promise<void>;
    newNote(): void;
  } {
    root.classList.add("old-notes-page");
    root.innerHTML = MARKUP;
    bindReferences(root);
    roots.add(root);
    signal.addEventListener("abort", () => roots.delete(root));

    const find = <T extends HTMLElement = HTMLElement>(id: string) =>
      root.querySelector(`#${id}`) as T;
    const doc = find("doc");
    const input = find<HTMLInputElement>("q");
    const head = root.querySelector<HTMLElement>(".page-head") as HTMLElement;
    const say = (text: string) => echo(text, false, signal);

    /** The rendered notes by their item's key, which a render keeps when their note did not change. */
    const rendered = new Map<
      string,
      { el: HTMLElement; shown: string; note: Note }
    >();
    const headings = new Map<string, HTMLElement>();
    const boxes = new Map<string, HTMLElement>();
    const headingHtml = new WeakMap<HTMLElement, string>();
    /** The item keys of the last render, in the page's order. */
    let shownKeys: string[] = [];

    const isHeading = (key: string | undefined) => !!key?.startsWith("g|");
    // A group's key holds no "|", and a note's ID, a file's name, may.
    const groupOfKey = (key: string) =>
      isHeading(key) ? key.slice(2) : key.slice(0, key.indexOf("|"));
    const noteIdOf = (key: string) => key.slice(key.indexOf("|") + 1);
    /** The selected note's item and note, unless a heading is selected. */
    function selectedNote(): {
      key: string;
      note: Note;
      el: HTMLElement;
    } | null {
      const key = keys.selectedItem()?.key;
      if (!key || isHeading(key)) return null;
      const note = store.notes.get(noteIdOf(key));
      const el = rendered.get(key)?.el;
      return note && el ? { key, note, el } : null;
    }
    const hostOf = (el: HTMLElement) =>
      el.querySelector<HTMLElement>(".note-text") as HTMLElement;

    // ---------------------------------------------------------------------
    // The edit and the cursor

    const editor = noteEditor({
      signal,
      left: () => {
        // A click elsewhere ended the edit, and the cursor is where the click put it.
        editor.close();
        showState();
      },
    });

    const point = createPoint({
      view: root,
      // The notes and the groups' headings.
      blocks: ".np-note, .np-group",
      // A note's edit has its own text field, and a heading's count is no text.
      skip: ".note-editor, .np-n",
      block: () =>
        root.querySelector<HTMLElement>(
          ".np-note.selected, .np-group.selected",
        ),
      select: (key) => keys.select(key),
      moveBlock: (direction) =>
        keys.moveSelection(
          direction === "forward" ? "next-row" : "previous-row",
        ),
      selectEdge: (edge) => keys.moveSelection(`${edge}-row`),
      part: () => "notes",
      below: () => {},
      area: () => ({
        top: head.getBoundingClientRect().bottom,
        bottom: root.getBoundingClientRect().bottom,
        scroller: root,
      }),
      hold: (action, follow = true) => {
        action();
        if (follow) point.follow();
      },
      saved: start.place?.text,
      copy: (text) => void copyToClipboard(text).then(() => say("Copied")),
      echo: say,
      signal,
    });

    /** Starts the edit of the selected note where the point stands, and keeps its row where it was on the screen. */
    function editSelected(at?: number, fresh = false): void {
      const chosen = selectedNote();
      if (!chosen) {
        say("Select a note first");
        return;
      }
      const { note, el } = chosen;
      const place = pointIn(hostOf(el), note);
      held ??= {
        id: note.id,
        updated: note.updated,
        title: noteTitle(note.body),
      };
      editor.open(hostOf(el), note, at ?? place.index, { fresh });
      const caret = editor.caret();
      if (caret && place.y !== undefined) root.scrollTop += caret.top - place.y;
      showState();
    }

    /** Ends the edit: the note renders, and the point stands where the caret stood. */
    function leaveEdit(): void {
      const left = editor.close();
      showState();
      if (left) pointAfterEdit(left, root);
    }

    /** Asks whether to delete `note`, after the edit ended, as the note goes with it. */
    function removeNote(note: Note): void {
      if (editor.current()) leaveEdit();
      deleteNote(note, signal);
    }

    /** k on a section's heading: asks whether to delete the notes that the section lists. */
    function removeSection(): void {
      const key = keys.selectedItem()?.key;
      if (grouping !== "section" || !key || !isHeading(key)) {
        say("k deletes a section's notes on its heading");
        return;
      }
      if (editor.current()) leaveEdit();
      const group = groupOfKey(key);
      const notes = groups().find((g) => g.key === group)?.notes ?? [];
      const name = group.startsWith("n:")
        ? decodeURIComponent(group.slice(2))
        : group === "c:"
          ? "No section"
          : (notes[0]?.sources[0]?.agent ?? group.slice(2));
      if (notes.length) deleteSection(name, notes, signal);
      else say("The section lists no notes");
    }

    // ---------------------------------------------------------------------
    // The render

    function chip(name: string, value: string): void {
      const slot = root.querySelector(`[data-chip="${name}"] [data-value]`);
      if (slot && slot.textContent !== value) slot.textContent = value;
    }

    function labelValue(): string {
      return (
        filters.labels
          .map(readLabelTerm)
          .map(
            ({ label, excluded }) =>
              `${excluded ? "−" : ""}${label === NO_LABEL ? "no label" : label}`,
          )
          .join(", ") || "any"
      );
    }

    /** The mode line says who has the keys. */
    function showState(): void {
      const state = find("state");
      const key = keys.selectedItem()?.key;
      state.innerHTML = editor.current()
        ? "editing, <kbd>ESC</kbd> is done"
        : !isHeading(key)
          ? "<kbd>e</kbd> or <kbd>RET</kbd> edits the note at the cursor"
          : grouping === "section" && groupOfKey(key ?? "").startsWith("n:")
            ? "<kbd>TAB</kbd> folds the section, <kbd>RET</kbd> renames it"
            : "<kbd>TAB</kbd> folds the group, <kbd>S-TAB</kbd> all groups";
      root.classList.toggle("typing", !!editor.current());
    }

    /** A note's element: its head and its text. */
    function noteHtml(note: Note): string {
      const source = note.sources[0];
      const more =
        note.sources.length > 1 ? ` +${note.sources.length - 1}` : "";
      // The head names the agent and the section unless the group's heading does.
      const bySection = grouping === "section";
      const places = [
        source && !(bySection && note.section === null)
          ? esc(source.agent ?? agentOf(note))
          : "",
        note.section !== null && !bySection
          ? `section ${esc(note.section)}`
          : "",
      ]
        .filter(Boolean)
        .join(", ");
      const where = `${source ? `<button type="button" class="src-go" data-act="go" title="Go to the block (M-.)">${esc(source.what ?? "the conversation")}${more}</button>` : ""}${places ? `<span>in ${places}</span>` : ""}`;
      // The head stands on the note's first row, its title's (old-notes.css).
      return `<div class="np-head head">${doneBox(note)}<span class="np-meta">${where ? `<span class="np-src">${where}</span>` : ""}${noteLabels(note)}${NOTE_ACTS}<span class="np-when" title="Last change: ${esc(new Date(note.updated).toLocaleString())}">${esc(age(Date.parse(note.updated), Date.now()))}</span></span></div><div class="note-text"></div>`;
    }

    function render(animate = false, flyer?: string): void {
      if (signal.aborted) return;
      const all = [...store.notes.values()];
      const active = all.filter((n) => !n.done).length;
      find("count").textContent =
        `${active} active, ${all.length - active} done`;
      chip("show", filters.state);
      chip("group", grouping);
      chip("sort", SORTS[sort]);
      chip("label", labelValue());
      const agentChip = root.querySelector<HTMLElement>('[data-chip="agent"]');
      if (agentChip) agentChip.hidden = !filters.agent;
      chip("agent", filters.agent ?? "");
      const problems = find("problems");
      problems.hidden = !store.noteProblems.length;
      problems.textContent = store.noteProblems.length
        ? `Some files of the notes' folder are no notes: ${store.noteProblems.join("; ")}`
        : "";

      // The old places, for the moves of the sort, and of the selected item, which stays where it is on the screen.
      const moving = () => [
        ...doc.querySelectorAll<HTMLElement>(".np-note, .np-group"),
      ];
      const was = new Map(
        moving().map((el) => [el.dataset.key, el.getBoundingClientRect().top]),
      );
      const chosen = keys.selectedItem()?.key;
      const anchor = chosen === undefined ? undefined : was.get(chosen);
      const focus = document.activeElement;

      const list = groups();
      const nextBoxes: HTMLElement[] = [];
      const keep = new Set<string>();
      for (const g of list) {
        let box = boxes.get(g.key);
        if (!box) {
          box = document.createElement("div");
          box.className = "np-box";
          boxes.set(g.key, box);
        }
        const items: HTMLElement[] = [];
        if (g.heading !== null) {
          const key = `g|${g.key}`;
          keep.add(key);
          const isFolded = folded.has(g.key);
          let heading = headings.get(key);
          if (!heading) {
            heading = document.createElement("div");
            heading.className = "mode-line heading np-group";
            heading.dataset.key = key;
            heading.dataset.header = "";
            heading.dataset.group = g.key;
            headings.set(key, heading);
          }
          heading.classList.toggle("folded", isFolded);
          // The heading's name is text, which the cursor moves through; its fold mark and its count are not.
          const html = `<button type="button" class="segment group-toggle" aria-expanded="${!isFolded}" title="Fold or unfold (TAB). Alt-click: all groups (S-TAB)"><span class="fold-mark" aria-hidden="true">${isFolded ? "▶" : "▼"}</span></button><span class="segment np-name">${g.heading}</span><span class="spacer"></span><span class="segment muted np-n">${g.notes.length}</span>`;
          if (headingHtml.get(heading) !== html) {
            heading.innerHTML = html;
            headingHtml.set(heading, html);
          }
          items.push(heading);
        }
        if (g.heading === null || !folded.has(g.key))
          for (const note of g.notes) {
            const key = `${g.key}|${note.id}`;
            keep.add(key);
            const shown = `${note.rev}|${grouping}`;
            let entry = rendered.get(key);
            if (!entry) {
              const el = document.createElement("section");
              el.className = "np-note";
              el.dataset.key = key;
              el.dataset.group = g.key;
              el.innerHTML = noteHtml(note);
              showNote(hostOf(el), note);
              entry = { el, shown, note };
              rendered.set(key, entry);
            } else if (entry.shown !== shown) {
              // The head follows, and the text unless it is edited.
              const headEl = entry.el.querySelector(".np-head");
              const fresh = document.createElement("div");
              fresh.innerHTML = noteHtml(note);
              if (headEl && fresh.firstElementChild)
                headEl.replaceWith(fresh.firstElementChild);
              if (editor.current()?.id !== note.id)
                showNote(hostOf(entry.el), note, entry.note);
              entry.shown = shown;
              entry.note = note;
            }
            entry.el.classList.toggle("is-done", note.done);
            showBacklinks(entry.el, note);
            items.push(entry.el);
          }
        placeChildren(box, items);
        nextBoxes.push(box);
      }
      for (const map of [rendered, headings])
        for (const key of map.keys()) if (!keep.has(key)) map.delete(key);
      for (const key of boxes.keys())
        if (!list.some((g) => g.key === key)) boxes.delete(key);
      if (!list.some((g) => g.notes.length)) {
        const empty = document.createElement("p");
        empty.className = "empty";
        const add = esc(keys.keyOf("add-section") ?? "A");
        empty.innerHTML = store.notes.size
          ? `No note matches. The chips above widen the list, and <kbd>${add}</kbd> starts a section with a note.`
          : `No notes yet. <kbd>${add}</kbd> starts a section with its first note, and <kbd>N</kbd> on a block of a conversation writes a note on the block.`;
        nextBoxes.push(empty);
      }
      placeChildren(doc, nextBoxes);
      shownKeys = [...doc.querySelectorAll<HTMLElement>("[data-key]")].map(
        (el) => el.dataset.key ?? "",
      );
      root.style.setProperty("--np-head", `${head.offsetHeight}px`);
      // A move of the edited note's section took its field's focus.
      const field = editor.current()?.field;
      if (field && focus === field && document.activeElement !== field)
        field.focus({ preventScroll: true });
      const edited = editor.current();
      if (edited && !edited.field.isConnected) {
        const entry = [...rendered].find(([k]) => noteIdOf(k) === edited.id);
        if (entry) editor.remount(hostOf(entry[1].el));
      }
      keys.updateSelection();
      if (anchor !== undefined && chosen) {
        const now = (
          rendered.get(chosen)?.el ?? headings.get(chosen)
        )?.getBoundingClientRect().top;
        if (now !== undefined) root.scrollTop += now - anchor;
      }
      point.restore(true);
      showState();
      if (animate) slide(moving(), was, flyer);
    }

    const still = matchMedia("(prefers-reduced-motion: reduce)");
    /** Each note and heading slides from its old place to its new one, and `flyer` past the others. */
    function slide(
      elements: HTMLElement[],
      was: Map<string | undefined, number>,
      flyer?: string,
    ): void {
      if (still.matches || !was.size) return;
      const far = root.clientHeight;
      for (const el of elements) {
        const old = was.get(el.dataset.key);
        const dy =
          old === undefined
            ? 0
            : Math.max(
                -far,
                Math.min(far, old - el.getBoundingClientRect().top),
              );
        if (old !== undefined && Math.abs(dy) < 1) continue;
        const flies = !!flyer && el.dataset.key?.endsWith(`|${flyer}`);
        el.classList.add("moving");
        el.classList.toggle("flyer", flies);
        el.animate(
          old === undefined
            ? [{ opacity: 0 }, { opacity: 1 }]
            : [{ transform: `translateY(${dy}px)` }, { transform: "none" }],
          {
            duration: flies ? 420 : 300,
            easing: "cubic-bezier(0.2, 0.7, 0.2, 1)",
          },
        ).finished.then(
          () => el.classList.remove("moving", "flyer"),
          () => {},
        );
      }
    }

    // ---------------------------------------------------------------------
    // What the notes and the chips do

    /** The edited or selected note's change of its sort waits until the cursor leaves it. */
    function settle(key: string | undefined): void {
      if (!held || (key && noteIdOf(key) === held.id && !isHeading(key)))
        return;
      const id = held.id;
      held = null;
      update(true, id);
    }

    function toggleFold(key: string): void {
      // The folds are the buffer's: an edit in any window may lose its note.
      for (const view of views) view.leaveEdit();
      if (folded.has(key)) folded.delete(key);
      else folded.add(key);
      // The selected note's group folds: its heading takes the selection.
      const chosen = keys.selectedItem()?.key;
      if (chosen && !isHeading(chosen) && folded.has(groupOfKey(chosen)))
        keys.select(`g|${groupOfKey(chosen)}`);
      update(true);
    }

    /**
     * C-c C-p and C-c C-n: to the start of the note or heading before or
     * after, as on the conversation page, but C-c C-p first goes to the start
     * of the one that holds the cursor.
     */
    function blockMove(direction: "forward" | "backward", arg?: PrefixArg) {
      const n = checkedCount(arg);
      if (!n) return;
      const back = n < 0 !== (direction === "backward");
      for (let i = 0; i < Math.abs(n); i++) {
        if (back && point.toEdge("backward")) continue;
        const before = keys.selectedItem()?.key;
        keys.moveSelection(back ? "previous-row" : "next-row");
        if (keys.selectedItem()?.key !== before) point.toEdge("backward");
      }
    }

    /**
     * M-j: lists the groups and notes that the filters show in the palette,
     * as Emacs's imenu and the overview's M-j do, and puts the cursor at the
     * start of the picked one. A group is a heading, and a pick of a note in
     * a folded group unfolds the group. The palette starts on the selected
     * item.
     */
    function jump(): void {
      const items = groups().flatMap((g) => {
        const [label = "", ...rest] =
          g.heading === null ? [] : headingWords(g.heading);
        const heading = {
          key: `g|${g.key}`,
          label,
          aside: rest.join(" ") || undefined,
          heading: { folded: folded.has(g.key), counts: [] },
        };
        return [
          ...(g.heading === null ? [] : [heading]),
          ...g.notes.map((note) => ({
            key: `${g.key}|${note.id}`,
            label: noteTitle(note.body),
            detail: note.sources[0]?.what ?? undefined,
            labels: note.labels.map((name) => ({ name, ai: false })),
            aside: age(Date.parse(note.updated), Date.now()),
            tag: note.done ? "done" : undefined,
          })),
        ];
      });
      if (!items.length) {
        say("No notes match these filters");
        return;
      }
      const chosen = keys.selectedItem()?.key;
      openPalette(
        items.map(({ key, ...shown }) => ({
          ...shown,
          run: () => {
            const group = groupOfKey(key);
            if (!isHeading(key) && folded.has(group)) toggleFold(group);
            keys.select(key);
            point.toEdge("backward");
          },
        })),
        "Jump to a group or a note",
        {
          start: Math.max(
            0,
            items.findIndex((i) => i.key === chosen),
          ),
          resume: jump,
          signal,
        },
      );
    }

    function toggleFoldAll(): void {
      const all = groups()
        .filter((g) => g.heading !== null)
        .map((g) => g.key);
      if (!all.length) {
        say("The notes have no groups to fold");
        return;
      }
      for (const view of views) view.leaveEdit();
      const allFolded = all.every((k) => folded.has(k));
      if (allFolded) folded.clear();
      else for (const k of all) folded.add(k);
      const chosen = keys.selectedItem()?.key;
      if (chosen && !isHeading(chosen) && !allFolded)
        keys.select(`g|${groupOfKey(chosen)}`);
      update(true);
    }

    /** a: a new note in the section of the note at the cursor, or of the group whose heading has it, and in a label's group with the label. */
    function addNote(): void {
      const key = keys.selectedItem()?.key;
      if (!key) {
        say("Select a note or a group first");
        return;
      }
      const group = groupOfKey(key);
      const note = isHeading(key) ? undefined : store.notes.get(noteIdOf(key));
      const section = note
        ? sectionKey(note)
        : grouping === "section"
          ? group
          : "c:";
      const labels =
        group.startsWith("l:") && group !== "l:" ? [group.slice(2)] : [];
      askTitle(section, labels);
    }

    /** The palette's entry for a new section's typed name, which asks for its first note's title. */
    function newSection(typed: string): PaletteEntry | undefined {
      const name = typed.trim();
      if (!name) return undefined;
      return {
        label: `New section ${name}`,
        run: () => {
          const bad = sectionError(name);
          if (bad) say(bad);
          else askTitle(`n:${encodeURIComponent(name)}`, []);
        },
      };
    }

    /** A: a new section, with its first note. */
    function addSection(): void {
      openPalette([], "The new section's name", {
        forTyped: newSection,
        signal,
      });
    }

    /** RET or e on a section's heading: the section's new name, which the palette asks for, and which every note of the section takes. */
    function renameSection(): void {
      const key = keys.selectedItem()?.key;
      const group = key && isHeading(key) ? groupOfKey(key) : "";
      if (grouping !== "section" || !group.startsWith("n:")) {
        say(
          group.startsWith("c:")
            ? "A conversation's section has its agent's name"
            : "RET and e rename a section that you named, on its heading",
        );
        return;
      }
      const from = decodeURIComponent(group.slice(2));
      openPalette([], `The new name of the section ${from}`, {
        forTyped: (typed) => {
          const to = typed.trim();
          return to && to !== from
            ? {
                label: `Rename it to ${to}`,
                run: () => void sendRename(from, to),
              }
            : undefined;
        },
        signal,
      });
    }

    async function sendRename(from: string, to: string): Promise<void> {
      const bad = sectionError(to);
      if (bad) return say(bad);
      const error = await post("/api/sections/rename", { from, to });
      if (signal.aborted) return;
      if (error) return say(`Renaming the section failed: ${error}`);
      // The stream brings the notes too, maybe later: the page shows them now, with the heading's fold and the selection.
      for (const note of store.notes.values())
        if (note.section === from)
          store.notes.set(note.id, { ...note, section: to });
      const [was, now] = [from, to].map((n) => `n:${encodeURIComponent(n)}`);
      if (folded.delete(was as string)) folded.add(now as string);
      update();
      keys.select(`g|${now}`);
      say(`Renamed the section ${from} to ${to}`);
    }

    /** C-c n s: a new note in a section that the palette asks for: one of the notes' sections, or a new one. */
    function newNote(): void {
      if (editor.current()) leaveEdit();
      // Each section once, by its newest note: Robert's sections first, then the conversations'.
      const newest = new Map<string, Note>();
      const notes = [...store.notes.values()].sort((a, b) =>
        b.updated.localeCompare(a.updated),
      );
      for (const note of notes)
        if (!newest.has(sectionKey(note))) newest.set(sectionKey(note), note);
      newest.delete("c:");
      const entries = [...newest]
        .map(([key, note]): PaletteEntry => {
          const source = note.sources[0];
          const [machine = "", id = ""] = splitName(key.slice(2)) ?? [];
          return note.section === null
            ? {
                label: source?.agent ?? id,
                aside: `${source?.workspace ? `${source.workspace} on ` : ""}${machine}`,
                section: "Conversations",
                run: () => askTitle(key, []),
              }
            : {
                label: note.section,
                section: "Sections",
                run: () => askTitle(key, []),
              };
        })
        .sort(
          (a, b) =>
            Number(a.section === "Conversations") -
            Number(b.section === "Conversations"),
        );
      openPalette(entries, "The note's section, or a new section's name", {
        forTyped: newSection,
        signal,
      });
    }

    /** Asks for the new note's title, and then writes the note into the section `key` (sectionKey), with `labels`. */
    function askTitle(key: string, labels: string[]): void {
      openPalette([], "The new note's title", {
        forTyped: (typed) => {
          const title = typed.trim();
          return title
            ? {
                label: `New note ${title}`,
                run: () => void writeNote(key, labels, title),
              }
            : undefined;
        },
        signal,
      });
    }

    /** Makes the note and opens its edit, with the cursor below its title. It gets the labels that the filter asks for, so that it shows. */
    async function writeNote(
      key: string,
      labels: string[],
      title: string,
    ): Promise<void> {
      if (editor.current()) leaveEdit();
      const asked = filters.labels.filter(
        (t) => !readLabelTerm(t).excluded && t !== NO_LABEL,
      );
      const agent = key.startsWith("c:") ? key.slice(2) : "";
      const body = `# ${title}\n\n`;
      let note: Note;
      try {
        note = await createNote({
          body,
          labels: [...new Set([...asked, ...labels])],
          section: key.startsWith("n:")
            ? decodeURIComponent(key.slice(2))
            : null,
          sources: agent ? [{ link: `ama:${agent}`, what: null }] : [],
        });
      } catch (err) {
        return say(`Making the note failed: ${(err as Error).message}`);
      }
      if (signal.aborted) return;
      // The stream brings the note too, maybe later: the page shows it now.
      store.notes.set(note.id, note);
      arrange(() => {
        if (filters.state === "done") filters = { ...filters, state: "all" };
        filters = { ...filters, search: "", agent: null };
        input.value = "";
      });
      for (const g of groups())
        if (g.notes.some((n) => n.id === note.id)) folded.delete(g.key);
      update();
      const shown = shownKeys.find(
        (k) => !isHeading(k) && noteIdOf(k) === note.id,
      );
      if (!shown) return say(`The filters hide the new note ${title}`);
      keys.select(shown, true);
      editSelected(body.length);
      say("Write the note. ESC is done");
    }

    /** The edited note's editor, which the writing keys act on. */
    const writing = () => editor.current()?.text;
    /** How far S-↓ and S-↑ scroll, in pixels. */
    const LINES = 60;
    /** The texts that avy labels (avy-ui.ts): the notes, and a note's edit while it shows. */
    const avyTexts = () => {
      const field = editor.current()?.field;
      return field ? [point.text(), fieldText(field)] : [point.text()];
    };

    /** Runs `act` on the selected note, or says that none is. */
    const onNote = (act: (note: Note, el: HTMLElement) => unknown) => () => {
      const chosen = selectedNote();
      if (!chosen) return say("Select a note first");
      act(chosen.note, chosen.el);
    };

    async function goToSource(note: Note): Promise<void> {
      const name = agentName(note.sources[0]?.link ?? "");
      if (!name) return say("The note has no conversation");
      try {
        go(root, await agentAddress(name));
      } catch (err) {
        say(`The note's conversation is gone: ${(err as Error).message}`);
      }
    }

    function toggleTaskAtPoint(note: Note, el: HTMLElement): void {
      if (editor.current()) {
        if (!editor.toggleTask()) leaveEdit();
        return;
      }
      held ??= {
        id: note.id,
        updated: note.updated,
        title: noteTitle(note.body),
      };
      if (!toggleTaskOf(note, pointIn(hostOf(el), note).index, signal))
        say("No check box on this line");
    }

    function showChipMenu(name: string, items: () => MenuItem[]): void {
      const button = root.querySelector<HTMLElement>(
        `[data-chip="${name}"] > button`,
      );
      if (!button) return;
      const show = () =>
        showMenu(
          button,
          items().map((item) =>
            item.keepOpen
              ? {
                  ...item,
                  run: () => {
                    item.run();
                    show();
                  },
                }
              : item,
          ),
        );
      show();
    }

    const cap = (word: string) => word[0]?.toUpperCase() + word.slice(1);
    const counts = () => {
      const all = [...store.notes.values()];
      const done = all.filter((n) => n.done).length;
      return { active: all.length - done, done, all: all.length };
    };
    const setState = (state: NoteFilters["state"]) =>
      arrange(() => {
        filters = { ...filters, state };
      });
    const setLabel = (label: string, choice: LabelChoice) =>
      arrange(() => {
        filters = {
          ...filters,
          labels: withLabelChoice(filters.labels, label, choice),
        };
      });
    /** Every label of a note with its count, and "No label". */
    function labelCounts(): [string, string][] {
      const notes = [...store.notes.values()];
      const names = [
        ...new Set([
          ...notes.flatMap((n) => n.labels),
          ...filters.labels.map((t) => readLabelTerm(t).label),
        ]),
      ]
        .filter((l) => l !== NO_LABEL)
        .sort();
      const count = (has: (n: Note) => boolean) => notes.filter(has).length;
      return [
        ...names.map((l): [string, string] => [
          l,
          `${l} · ${count((n) => n.labels.includes(l))}`,
        ]),
        [NO_LABEL, `No label · ${count((n) => !n.labels.length)}`],
      ];
    }

    /** t l: the overview's filter by label, in the palette. */
    function filterByLabel(start = 0): void {
      const entries = labelCounts().map(([name, label], i) => {
        const choice = labelChoice(filters.labels, name);
        return {
          name,
          i,
          label,
          match: name === NO_LABEL ? "No label" : name,
          checked:
            choice === "exclude" ? ("excluded" as const) : choice !== "off",
        };
      });
      const flip = (choice: LabelChoice) => (chosen: typeof entries) => {
        for (const { name } of chosen)
          setLabel(
            name,
            labelChoice(filters.labels, name) === choice ? "off" : choice,
          );
        filterByLabel(chosen[0]?.i);
      };
      openActions(
        entries,
        "Filter by label",
        [
          {
            label: "Show only the notes with the label, or turn that off",
            run: flip("include"),
          },
          {
            label: "Hide the notes with the label, or turn that off",
            command: "exclude-entry",
            run: flip("exclude"),
          },
        ],
        { start, resume: () => filterByLabel(), signal },
      );
    }

    const setGrouping = (next: Grouping) => {
      arrange(() => {
        grouping = next;
      });
      say(next === "none" ? "One list, without groups" : `Grouped by ${next}`);
    };
    const setSort = (next: Sort) => {
      arrange(() => {
        sort = next;
      });
      say(`Sorted by ${SORTS[next]}`);
    };

    // The chips' menus.
    const chipMenus = {
      show: () => {
        const c = counts();
        return NOTE_STATES.map((state) => ({
          label: `${cap(state)} · ${c[state]}`,
          checked: filters.state === state,
          run: () => setState(state),
        }));
      },
      group: () => [
        ...GROUPS.map((g) => ({
          label: cap(g),
          checked: grouping === g,
          run: () => setGrouping(g),
        })),
        {
          label: "Fold all groups, or unfold them",
          key: keys.keyOf("toggle-fold-all"),
          run: toggleFoldAll,
        },
      ],
      sort: () =>
        (Object.keys(SORTS) as Sort[]).map((k) => ({
          label: cap(SORTS[k]),
          checked: sort === k,
          run: () => setSort(k),
        })),
      label: () =>
        labelCounts().map(([name, label]) => {
          const choice = labelChoice(filters.labels, name);
          return {
            label,
            checked:
              choice === "exclude"
                ? ("excluded" as const)
                : choice === "include",
            keepOpen: true,
            title:
              "A click: only the notes with the label, then all but those, then all again",
            run: () => setLabel(name, NEXT_CHOICE[choice]),
          };
        }),
    } satisfies Record<string, () => MenuItem[]>;
    for (const [name, items] of Object.entries(chipMenus))
      root
        .querySelector(`[data-chip="${name}"] > button`)
        ?.addEventListener("click", () => showChipMenu(name, items), {
          signal,
        });
    root
      .querySelector('[data-chip="agent"] .remove')
      ?.addEventListener(
        "click",
        () => arrange(() => (filters = { ...filters, agent: null })),
        { signal },
      );
    input.value = filters.search;
    input.addEventListener(
      "input",
      () => {
        filters = { ...filters, search: input.value };
        setAddress(root, query());
        update(true);
      },
      { signal },
    );
    input.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Enter" || e.key === "Escape") {
          e.preventDefault();
          input.blur();
          point.restore();
        }
      },
      { signal },
    );

    // A note's buttons and links, a click on a check box, and a click on a heading.
    doc.addEventListener(
      "mousedown",
      (e) => {
        // A button keeps the caret in the field, so "edit" finds the edit that it ends.
        if ((e.target as Element).closest("[data-act]")) e.preventDefault();
      },
      { signal },
    );
    doc.addEventListener(
      "click",
      (e) => {
        const target = e.target as Element;
        const heading = target.closest<HTMLElement>(".np-group");
        if (heading?.dataset.group) {
          if (e.altKey) toggleFoldAll();
          else toggleFold(heading.dataset.group);
          return;
        }
        const section = target.closest<HTMLElement>(".np-note");
        const note =
          section && store.notes.get(noteIdOf(section.dataset.key ?? ""));
        if (!section || !note) return;
        const button = target.closest<HTMLElement>("[data-act]");
        const act = button?.dataset.act;
        if (act === "more" && button) {
          const key = section.dataset.key ?? "";
          return showMenu(
            button,
            noteMenu(
              note,
              keys.keyOf,
              {
                edit: () => {
                  keys.select(key);
                  editSelected();
                },
                remove: () => removeNote(note),
                source: () => void goToSource(note),
              },
              signal,
            ),
          );
        }
        if (act === "done") return void toggleDone(note, signal);
        if (act === "go") return void goToSource(note);
        const box = target.closest("li.task > input");
        if (box) {
          // The click also puts the cursor on the box's line.
          e.preventDefault();
          const ln = box.parentElement?.querySelector<HTMLElement>(".ln");
          const at = Number(ln?.dataset.s ?? 0);
          if (editor.current()) leaveEdit();
          held ??= {
            id: note.id,
            updated: note.updated,
            title: noteTitle(note.body),
          };
          document
            .getSelection()
            ?.collapse(...shownPlace(hostOf(section), note.body, at));
          toggleTaskOf(note, at, signal);
        }
      },
      { signal },
    );

    // ---------------------------------------------------------------------
    // The keys

    const RUN: Run<typeof OLD_NOTES> = {
      "open-note": () => {
        const link = point
          .node()
          ?.parentElement?.closest<HTMLAnchorElement>("a[href]");
        if (link) link.click();
        else editSelected();
      },
      "edit-note": () => editSelected(),
      "next-note": () => {
        keys.moveSelection("next-row");
        point.follow();
      },
      "previous-note": () => {
        keys.moveSelection("previous-row");
        point.follow();
      },
      "next-link": () => {
        if (!point.toLink("forward")) say("No link after the cursor");
      },
      "previous-link": () => {
        if (!point.toLink("backward")) say("No link before the cursor");
      },
      "toggle-task": onNote(toggleTaskAtPoint),
      "toggle-note-done": onNote((note) => {
        held ??= {
          id: note.id,
          updated: note.updated,
          title: noteTitle(note.body),
        };
        void toggleDone(note, signal);
      }),
      "note-labels": onNote((note) => editNoteLabels(note, signal)),
      "delete-note": onNote(removeNote),
      "note-source": onNote((note) => void goToSource(note)),
      "copy-note-link": onNote((note) => void copyNoteLink(note)),
      "copy-note-quote": onNote(
        (note, el) => void copyNoteQuote(note, hostOf(el)),
      ),
      "note-in-editor": onNote((note) => void openNoteFile(note, signal)),
      "leave-note": () => {
        const field = editor.current()?.field;
        if (field && dropsSelection(field)) return;
        leaveEdit();
      },
      "next-row": (arg) => {
        keys.moveSelection("next-row", arg);
        point.follow();
      },
      "previous-row": (arg) => {
        keys.moveSelection("previous-row", arg);
        point.follow();
      },
      "next-group": (arg) => {
        keys.moveSelection("next-group", arg);
        point.follow();
      },
      "previous-group": (arg) => {
        keys.moveSelection("previous-group", arg);
        point.follow();
      },
      "first-row": () => {
        keys.moveSelection("first-row");
        point.follow();
      },
      // M->, as the end of the buffer: the end of the last note's text.
      "last-row": () => {
        point.toPartEdge("notes", "forward");
      },
      "page-down": (arg) => {
        const n = checkedCount(arg);
        if (!n) return;
        root.scrollTop += n * (root.clientHeight - head.offsetHeight);
        point.follow();
      },
      "page-up": (arg) => {
        const n = checkedCount(arg);
        if (!n) return;
        root.scrollTop -= n * (root.clientHeight - head.offsetHeight);
        point.follow();
      },
      recenter: () => keys.recenter(),
      // As the wheel does, wherever the focus is: it and the cursor stay.
      "scroll-line-down": (arg) => {
        const n = checkedCount(arg);
        if (n) root.scrollTop += n * LINES;
      },
      "scroll-line-up": (arg) => {
        const n = checkedCount(arg);
        if (n) root.scrollTop -= n * LINES;
      },
      "avy-goto-char-timer": () => startAvy("timer", avyTexts()),
      "avy-goto-char-2-above": () => startAvy("above", avyTexts()),
      "avy-goto-char-2-below": () => startAvy("below", avyTexts()),
      "toggle-fold": () => {
        const key = keys.selectedItem()?.key;
        if (isHeading(key) && key) toggleFold(groupOfKey(key));
        else say("TAB folds a group on its heading");
      },
      // On a group's heading, ← folds the group and → unfolds it. Elsewhere,
      // and where there is nothing to fold or unfold, they move the cursor.
      fold: () => {
        const key = keys.selectedItem()?.key;
        if (!key || !isHeading(key) || folded.has(groupOfKey(key))) return PASS;
        toggleFold(groupOfKey(key));
      },
      unfold: () => {
        const key = keys.selectedItem()?.key;
        if (!key || !isHeading(key) || !folded.has(groupOfKey(key)))
          return PASS;
        toggleFold(groupOfKey(key));
      },
      "delete-section": () => removeSection(),
      "toggle-fold-all": () => toggleFoldAll(),
      "backward-block": (arg) => blockMove("backward", arg),
      "forward-block": (arg) => blockMove("forward", arg),
      jump: () => jump(),
      "rename-section": () => renameSection(),
      "add-note": () => addNote(),
      "add-section": () => addSection(),
      search: () => {
        input.focus();
        input.select();
      },
      "show-state": () =>
        pickOption(chipMenus.show(), "Show the notes", signal),
      "filter-label": () => filterByLabel(),
      "group-by": () =>
        pickOption(
          chipMenus.group().slice(0, GROUPS.length),
          "Group by",
          signal,
        ),
      "sort-by": () => pickOption(chipMenus.sort(), "Sort by", signal),
      overview: () => go(root, "/"),
      pins: openAllPins,
      "list-notes": openAllNotes,
      // The writing keys apply only in a note's field, as in the prompt box.
      // Its C-c ' opens the note's file (note-in-editor).
      newline: (arg) => writing()?.newline(arg),
      edit: onNote((note) => void openNoteFile(note, signal)),
      "complete-word": () => writing()?.completeWord(),
      "complete-file": () => writing()?.completeFile(),
      ...(Object.fromEntries(
        COPILOT.map(({ name }) => [
          name,
          () => writing()?.copilotCommands[name](),
        ]),
      ) as Record<(typeof COPILOT)[number]["name"], () => unknown>),
      "insert-snippet": () => void writing()?.insertSnippet(),
      "new-snippet": () => writing()?.newSnippet(),
      "insert-date": () => writing()?.insertDate(),
      "insert-note-links": () => writing()?.insertNoteLinks(),
      indent: () => writing()?.shiftLines("in"),
      outdent: () => writing()?.shiftLines("out"),
    };

    const keys = registerKeys(
      root,
      {
        table: OLD_NOTES,
        place: start.place,
        run: RUN,
        items: ".np-doc [data-key]",
        point,
        texts: () => [point.text()],
        notes: { editor: NOTE_FIELD, has: () => !!selectedNote() },
        dialogKey: deleteDialogKey,
        helpNote: "In the Delete dialog, y deletes and n cancels.",
        placeState: () => ({ text: point.save() }),
        onSelect: (key) => {
          queueMicrotask(() => {
            showState();
            settle(key);
          });
        },
      },
      signal,
    );
    keys.bindKeys(savedKeys("old-notes"), savedKeys("palette"));
    keys.showCommandKeys();

    /**
     * The note that the address's #note= names, until it shows. The notes
     * can come after the view, with the page's stream: the view waits for
     * their first change.
     */
    let wanted = new URLSearchParams(start.address.hash.slice(1)).get("note");
    function showWanted(heard: boolean): void {
      if (!wanted) return;
      const id = wanted;
      const find = () =>
        shownKeys.find((k) => !isHeading(k) && noteIdOf(k) === id);
      let key = find();
      if (!key && store.notes.has(id)) {
        // The filters hide it: they widen.
        arrange(() => {
          filters = { ...DEFAULT_NOTE_FILTERS, state: "all" };
          folded.clear();
        });
        key = find();
      }
      if (key) {
        keys.select(key, true);
        point.follow();
      }
      if (key || heard) wanted = null;
    }

    const hooks = {
      render,
      leaveEdit: () => {
        if (editor.current()) leaveEdit();
      },
      edited: () => editor.current()?.note,
      changed(change?: Change) {
        if (change?.type === "config")
          keys.bindKeys(
            change.config.keys["old-notes"],
            change.config.keys.palette,
          );
        if (change?.type === "notes" || change?.type === "state") {
          editor.heard();
          render(true);
        }
        if (change?.type === "notes") showWanted(true);
      },
    };
    views.add(hooks);
    signal.addEventListener("abort", () => {
      views.delete(hooks);
      closeMenu(false);
    });
    onFontLoad(render, signal);

    // The address of the window: other filters, a note to select, or a new note.
    const asked = start.address;
    if (asked.search && asked.search !== new URL(query(), location.href).search)
      arrange(() => {
        filters = readNoteFilters(asked.searchParams).filters;
        ({ grouping, sort } = arrangement(asked));
      });
    input.value = filters.search;
    render();
    if (asked.hash === "#new") newNote();
    showWanted(false);
    if (asked.hash) setAddress(root, query());
    if (inActiveWindow(root)) showTitle("Notes");

    const scrollY = (start.saved as { scrollY?: number } | undefined)?.scrollY;
    if (typeof scrollY === "number") root.scrollTop = scrollY;
    return {
      snapshot: () => ({ scrollY: root.scrollTop }),
      restored: Promise.resolve(),
      newNote,
    };
  }

  return {
    title: () => "Notes",
    view,
    live: () => ({ filters, grouping, sort, folded: [...folded], held }),
    snapshot: (): SavedBuffer => ({
      filters,
      grouping,
      sort,
      folded: [...folded],
    }),
    changed: (change) => {
      for (const view of views) view.changed(change);
    },
  };
}
