// The notes page, the frame's buffer at /notes (ORG-NOTES.org, "The notes
// page"): the tree of the notes folder's org files beside the document of
// one file. The tree shows the folders, the files, and under an open file
// its headings. The document follows the tree's selected row. Either the
// tree or the document has the keys: RET goes into the document, and u or
// s-b back to the tree. In a window narrower than 700 px only the one with
// the keys shows (notes.css).
//
// It is a page module as frame.ts says. openNotes opens the tab's one
// buffer of the page, which holds what every window on it shares: the tree
// (GET /api/org/tree) and the texts of the files that a view showed (GET
// /api/org/file), parsed with src/shared/org.ts. It reads both again at the
// stream's event "org", and so follows the files on disk. Each view holds
// what is its window's own: its document's file and heading, which the
// window's address names (#file=…&heading=…), its open folders and files,
// the part that has the keys, its selection, and its scrolls. The window
// remembers the first three (Memory), also across a reload, and a reload of
// new code keeps the scrolls (SavedView).
//
// The address names a heading by its name (notes-places.ts), as the
// tree's rows do. An address with a heading "id:<ID>" and no file shows
// the note's file, which the server names (GET /api/org/file?id=).
//
// The document (notes-document.ts) shows the file rendered, with a cursor
// in its text. Its headings are the tree's rows: in the tree the document
// follows the selected row, and in the document the tree follows the
// cursor. The document's folds hold for the tree too: a heading that a fold
// hides has no row, and TAB and S-TAB in the tree fold the document. A
// heading's commands act on that one selection, and the changes
// go to the server (POST /api/org/note, /api/org/file). The page goes on
// with the texts of each answer, since the stream brings them only later.
// A link that the document follows gets a history entry of its own, so the
// browser's Back comes back to the note that held it (D20). Org's keys of
// structure, TODO words, priorities, and dates (org-keys.ts) run on the
// file's text at the document's cursor, and write it as an accept does.
//
// The edit (notes-edit.ts, e and C-c ') shows the file's org source in the
// place of the document, which stays as it was underneath, and is the
// document part while it is open (D17). The cursor's place and its line's
// height cross the switch both ways (D19). At a pause in the typing, the
// tree shows the edit's headings and selects the one at the cursor. During
// an edit the tree still moves, but the edit holds the view to its file: a
// row of that file moves the edit's cursor to its heading, a row of another
// file only says so, and a heading's commands wait for the edit's end.

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  DEFAULT_TODO,
  type HeadingMove,
  type Org,
  parseOrg,
} from "../shared/org.ts";
import { lineStart, ticked } from "../shared/org-edit.ts";
import { noteOfLink } from "../view/agent-links.ts";
import {
  type Name,
  noOrgFilter,
  type OrgFileTextJson,
  type OrgFilters,
  type OrgHeading,
  type OrgTreeJson,
  orgFilterQuery,
  readOrgFilters,
} from "../view/org.ts";
import { getJson } from "./agent-panel.ts";
import { appBridge } from "./app-bridge.ts";
import {
  type BufferHandle,
  followLink,
  go,
  inActiveWindow,
  openAllNotes,
  openAllPins,
  remember,
  setAddress,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc } from "./html.ts";
import {
  checkedCount,
  checkedNonNegative,
  echo,
  openLink,
  PASS,
  type Run,
  registerKeys,
} from "./keyboard.ts";
import {
  COPILOT,
  hasPrefixArg,
  NOTES,
  OUTLINE,
  type PrefixArg,
} from "./keys.ts";
import { type MenuItem, showMenu } from "./menu.ts";
import { captureEdit } from "./note-commands.ts";
import { createDocument } from "./notes-document.ts";
import { createEdit, type SavedEdit } from "./notes-edit.ts";
import {
  addressOf,
  foldersOf,
  headingNames,
  lineOf,
  linkPlace,
  movePlace,
  namedPlace,
  type Place,
  placeOfKey,
  rowKey,
} from "./notes-places.ts";
import type { LinkKind } from "./org.ts";
import {
  askDelete,
  copyHeadingLink,
  openInEmacs,
  pickMovePlace,
  pickTags,
  sendChange,
  type Taken,
} from "./org-change.ts";
import {
  fieldTarget,
  HEADING_LINE_KEYS,
  type OutlineCommand,
  type OutlineHere,
  type OutlineTarget,
  runOutline,
} from "./org-keys.ts";
import { openPalette, pickOption } from "./palette.ts";
import { savedKeys } from "./start.ts";
import { store } from "./store.ts";

// The buffer's markup. It lives here, next to the code that fills it, and
// goes into the script's bundle, so that a change to it reaches an open
// page with the next live reload.
const MARKUP = `
<header class="top">
  <nav class="mode-line" aria-label="Notes">
    <span class="zone">
      <a href="/" class="segment back" title="All agents (q)">◀ <span class="roomy">All agents</span></a>
      <h1 class="segment title">Notes</h1>
      <button type="button" class="segment to-tree" data-command="to-tree" title="Back to the tree">◀ Tree <kbd data-key="to-tree"></kbd></button>
      <button type="button" class="segment file" id="file" data-command="into-document" title="Go into the document"></button>
      <span class="segment editing" id="editing" hidden></span>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" data-command="palette" title="The command palette">Commands <kbd data-key="palette"></kbd></button>
      <button type="button" class="segment" data-command="help" title="All keys of this page">Keys <kbd data-key="help"></kbd></button>
    </span>
  </nav>
  <search class="chip-line">
    <span class="filter-chip" data-chip="state"><button type="button" aria-haspopup="menu" aria-expanded="false" title="Filter by state (t d)"><span class="word">state:</span><span data-value></span> <span class="drop">▾</span></button></span>
    <span class="filter-chip" data-chip="tag"><button type="button" aria-haspopup="menu" aria-expanded="false" title="Filter by tag (t l)"><span class="word">tag:</span><span data-value></span> <span class="drop">▾</span></button></span>
    <input type="search" id="q" class="filter-text" aria-label="Search the notes" placeholder="search the titles and the text of all files  /" spellcheck="false" autocomplete="off" />
  </search>
</header>
<p id="notice" class="notice" role="status" hidden></p>
<div class="panes">
  <nav class="tree" id="tree" aria-label="The notes folder"><p class="found" id="found" hidden></p><div id="rows"></div></nav>
  <div class="main">
    <div class="edit text-editor" id="edit" hidden></div>
    <article class="doc" id="doc" aria-label="The document"></article>
  </div>
</div>`;

/** The least length of the tree's search text: a shorter one finds most headings, and answers many megabytes (O16). */
const MIN_SEARCH = 3;
/** The pause in the typing of the search text before the tree's filter reads, in ms. */
const TYPING_MS = 250;

/** A file that a view showed: its text as the server answered it, and its parse. */
type File = OrgFileTextJson & { org: Org };

/** A row of the tree. `depth` is its indent. */
type Row = { key: string; depth: number } & (
  | { kind: "folder"; name: string; files: number }
  | {
      kind: "file";
      path: string;
      title: string | null;
      notes: number;
      ties: number;
    }
  | { kind: "problem"; path: string; problem: string }
  | { kind: "heading"; path: string; heading: OrgHeading }
);

/** The part of a view that has the keys. */
type Pane = "tree" | "document";

/**
 * What a window remembers of its view (frame.ts, remember), also across a
 * reload: its document's place, which "/notes" without one shows, its open
 * folders and files, the part that has the keys, and an open edit as the
 * last pause after a change left it, which the window's next view of the
 * page comes back into.
 */
interface Memory {
  place: Place | null;
  open: string[];
  pane: Pane;
  edit: SavedEdit | null;
}

/** What a reload of new code keeps of a view besides: the scroll of each part, and an open edit. */
interface SavedView {
  tree: number;
  doc: number;
  edit: SavedEdit | null;
}

/** Opens the notes page's buffer (frame.ts, Open). Each view reads its place from its window's address. */
export function openNotes(_address: URL, signal: AbortSignal): BufferHandle {
  // -------------------------------------------------------------------------
  // The buffer's state. Only the buffer's functions change it, and then call
  // update(), which renders every view.

  let tree: OrgTreeJson | null = null;
  /** The files that a view showed, by path. A file's text stays while it is read again. */
  const files = new Map<string, File>();
  /** Why the last read of a file failed, by path. */
  const failed = new Map<string, string>();
  /** The count of each file's reads: an answer of an older read is dropped. */
  const reads = new Map<string, number>();
  let treeReads = 0;
  /** The notice above the panes, such as a failed read of the tree or a change that failed. */
  let notice = "";

  const views = new Set<{
    render(): void;
    changed(change?: Change): void;
  }>();
  const update = () => {
    for (const view of views) view.render();
  };

  const todo = () => store.config?.notes.todoWords ?? DEFAULT_TODO;

  async function readTree(): Promise<void> {
    const n = ++treeReads;
    try {
      const answer = await getJson<OrgTreeJson>("/api/org/tree", signal);
      if (n !== treeReads) return;
      tree = answer;
      notice = "";
    } catch (err) {
      if (signal.aborted || n !== treeReads) return;
      notice = `Reading the notes folder failed: ${errorMessage(err)}`;
    }
    update();
  }

  /** Takes in the text of a file, which a read or a change answered. A read that started before drops its answer. */
  function take(answer: OrgFileTextJson): void {
    reads.set(answer.path, (reads.get(answer.path) ?? 0) + 1);
    files.set(answer.path, { ...answer, org: parseOrg(answer.text, todo()) });
    failed.delete(answer.path);
  }

  /** Reads the file at `path`, also when a view shows it already. */
  async function readFile(path: string): Promise<void> {
    const n = (reads.get(path) ?? 0) + 1;
    reads.set(path, n);
    try {
      const answer = await getJson<OrgFileTextJson>(
        `/api/org/file?path=${encodeURIComponent(path)}`,
        signal,
      );
      if (reads.get(path) !== n) return;
      take(answer);
    } catch (err) {
      if (signal.aborted || reads.get(path) !== n) return;
      files.delete(path);
      failed.set(path, errorMessage(err));
    }
    update();
  }

  /** Starts the read of a file that no view showed yet. */
  function want(path: string): void {
    if (!reads.has(path)) void readFile(path);
  }

  /** The path of the file that holds the note `id`: of the files read so far, or else as the server names it. */
  async function fileOfId(id: string): Promise<string> {
    for (const [path, file] of files)
      if (file.org.headings.some((h) => h.id === id)) return path;
    const answer = await getJson<OrgFileTextJson>(
      `/api/org/file?id=${encodeURIComponent(id)}`,
      signal,
    );
    take(answer);
    update();
    return answer.path;
  }

  /**
   * Sends a change of the file `path` to the route `what` (OrgChangeAnswer),
   * and goes on with the texts of its answer. A change that is not done
   * says why in the notice, and the file reads again, so that the page
   * shows it as it is. Returns the answer of a done change, and of an
   * overlap, which the edit shows itself, or else the error.
   */
  async function change(
    what: "note" | "file",
    path: string,
    body: object,
  ): Promise<Taken | string> {
    const answer = await sendChange(what, body, signal);
    if (signal.aborted) return "";
    if (typeof answer !== "string") for (const file of answer.files) take(file);
    if (
      typeof answer !== "string" &&
      (answer.kind === "done" || answer.kind === "overlap")
    ) {
      update();
      return answer;
    }
    const error = typeof answer === "string" ? answer : answer.error;
    notice = `The change of ${path} failed: ${error}`;
    void readFile(path);
    update();
    return error;
  }

  void readTree();

  // -------------------------------------------------------------------------
  // A view: the tree and the document in one window.

  function view(
    root: HTMLElement,
    viewSignal: AbortSignal,
    start: ViewStart,
  ): ViewHandle {
    root.classList.add("notes-page");
    root.innerHTML = MARKUP;
    bindReferences(root);
    const element = (id: string) => root.querySelector(`#${id}`) as HTMLElement;
    const noticeEl = element("notice");
    const treeEl = element("tree");
    const rowsEl = element("rows");
    const docEl = element("doc");
    const editEl = element("edit");
    const fileEl = element("file");
    const say = (text: string) => echo(text, false, viewSignal);
    const searchEl = element("q") as HTMLInputElement;
    const foundEl = element("found");
    /** The tree's filters (D40), which the window's address keeps in its query. */
    let filters: OrgFilters = readOrgFilters(
      start.address.searchParams,
    ).filters;
    /** The headings that the filters found, by file, or null without a filter. */
    let found: OrgTreeJson | null = null;
    let foundError = "";
    let foundReads = 0;
    let typing: ReturnType<typeof setTimeout> | undefined;
    /** The address `address` of the notes page with the filters in its query. */
    const withFilters = (address: string) => {
      const query = String(orgFilterQuery(filters));
      return address.replace(/^\/notes/, `/notes${query ? `?${query}` : ""}`);
    };
    const here = (at: Place) => withFilters(addressOf(at));

    const memory = start.memory as Partial<Memory> | undefined;
    const asked = new URLSearchParams(start.address.hash.slice(1));
    const askedFile = asked.get("file");
    const askedHeading = asked.get("heading");
    const kept = memory?.place;
    /** The note whose file the server names first, for an address with its ID and no file. */
    const lookup =
      !askedFile && askedHeading?.startsWith("id:") ? askedHeading : null;
    /** Why that lookup failed. */
    let lookupError = "";
    /** The place of the document, which its window's address names. */
    let place: Place | null = askedFile
      ? { file: askedFile, heading: askedHeading }
      : lookup
        ? null
        : typeof kept?.file === "string"
          ? {
              file: kept.file,
              heading: typeof kept.heading === "string" ? kept.heading : null,
            }
          : null;
    if (place && !askedFile) setAddress(root, here(place));
    /** The open folders and files, by their rows' keys, which the window remembers. */
    const open = new Set<string>(
      Array.isArray(memory?.open)
        ? memory.open.filter((k) => typeof k === "string")
        : [],
    );
    /** A capture (C-c n s) opens the edit of the place's file with a new heading at its end. */
    const capture = askedFile !== null && asked.has("capture");
    let pane: Pane =
      capture || memory?.pane === "document" ? "document" : "tree";
    /** The open edit that the window remembers: an edit of the place's file. */
    let keptEdit =
      memory?.edit && memory.edit.path === place?.file ? memory.edit : null;
    /** Opens the folders that hold the place's file in the tree, and the file for a heading's row. */
    function openTo({ file, heading }: Place): void {
      for (const folder of foldersOf(file)) open.add(`d:${folder}`);
      if (heading !== null) open.add(`f:${file}`);
      want(file);
    }
    if (place) openTo(place);
    for (const key of open) if (key.startsWith("f:")) want(key.slice(2));
    const saved = start.saved as Partial<SavedView> | undefined;
    // The place that the frame kept holds when it is the address's place.
    // Else it is another note's, as after a followed link or Back.
    const placeKey = place && rowKey(place);
    const startPlace =
      start.place && (!placeKey || start.place.selected === placeKey)
        ? start.place
        : placeKey
          ? { selected: placeKey, scrollY: 0 }
          : undefined;
    /** The file and the text that the document shows, or the message in place of one. */
    let shownState = "";
    let shownFile: string | null = null;
    let rows: Row[] = [];
    /** Whether the tree showed its rows: from then on it shows them while a file reads. */
    let treeShown = false;
    /** Whether the document still has to scroll to its place, once it shows. */
    let scrollPending = !!place;
    /** The key of the selected row, also while the tree does not show it. */
    let chosen = startPlace?.selected;
    let restore: (() => void) | undefined;
    const restored = new Promise<void>((done) => {
      restore = done;
    });

    const edit = createEdit({
      host: editEl,
      docEl,
      state: element("editing"),
      todo,
      change: (body) => change("file", body.path, body),
      // The tree shows the edit's headings, and the one at the cursor.
      onPause: (index, parsed) => {
        const path = edit.path();
        const org = edit.org();
        if (path === null || !org) return;
        if (parsed) {
          keptEdit = edit.kept();
          rememberView();
          render();
        }
        const heading = index < 0 ? null : (headingNames(org)[index] ?? null);
        selectRow(rowKey({ file: path, heading }));
      },
      // The document comes back at the edit's places, moved into the file
      // as it is now: the accept's merge, or a change on disk.
      onEnd: ({ text, cursor, anchor }) => {
        const file = place && files.get(place.file);
        const moved = file ? movePlace(text, file.text) : (pos: number) => pos;
        keptEdit = null;
        rememberView();
        render();
        doc.putAt(
          cursor === null ? null : moved(cursor),
          anchor && { pos: moved(anchor.pos), y: anchor.y },
        );
      },
      mayFocus: () => inActiveWindow(root),
      signal: viewSignal,
    });

    /** Selects the row of `key`, and first opens the tree to it. */
    function selectRow(key: string): void {
      const at = placeOfKey(key);
      if (at && !rows.some((row) => row.key === key)) {
        openTo(at);
        rememberView();
        render();
      }
      keys.select(key, true);
    }

    const doc = createDocument({
      root,
      docEl,
      has: () => pane === "document" && edit.path() === null,
      // The tree follows the cursor.
      select: selectRow,
      onLink: (target, kind) => {
        setPane("document");
        followTarget(target, kind);
      },
      onBox: (at) => tick(at),
      onMenu: (anchor) => headingMenu(anchor),
      onFolds: foldsChanged,
      saved: startPlace === start.place ? start.place?.text : undefined,
      signal: viewSignal,
    });

    if (lookup)
      fileOfId(lookup.slice(3)).then(
        (file) => {
          if (viewSignal.aborted) return;
          place = { file, heading: lookup };
          openTo(place);
          setAddress(root, here(place));
          rememberView();
          scrollPending = true;
          keys.select(rowKey(place));
          render();
        },
        (err) => {
          if (viewSignal.aborted) return;
          lookupError = `The note ${lookup.slice(3)}: ${errorMessage(err)}`;
          restore?.();
          render();
        },
      );

    /**
     * The tree's rows: the folders, the files, and an open file's headings,
     * or with a filter all files that hold a heading that matches, open, and
     * under each the headings that match.
     */
    function treeRows(): Row[] {
      const shown = filtered() ? found : tree;
      if (!shown) return [];
      const out: Row[] = [];
      const entries = [
        ...shown.files.map((file) => ({ path: file.path, file })),
        ...(found ? [] : shown.problems)
          .filter((p) => p.path)
          .map((p) => ({ path: p.path, problem: p.problem })),
      ];
      const walk = (prefix: string, depth: number) => {
        const inside = entries.filter((e) => e.path.startsWith(prefix));
        const rest = (path: string) => path.slice(prefix.length);
        const folders = new Map<string, number>();
        for (const e of inside) {
          const [name, ...more] = rest(e.path).split("/");
          if (more.length && name)
            folders.set(name, (folders.get(name) ?? 0) + 1);
        }
        for (const [name, count] of [...folders].sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          const key = `d:${prefix}${name}`;
          out.push({ kind: "folder", key, depth, name, files: count });
          if (found || open.has(key)) walk(`${prefix}${name}/`, depth + 1);
        }
        const here = inside
          .filter((e) => !rest(e.path).includes("/"))
          .sort((a, b) => a.path.localeCompare(b.path));
        for (const e of here) {
          const key = `f:${e.path}`;
          if ("problem" in e) {
            out.push({ kind: "problem", key, depth, ...e });
            continue;
          }
          const { path, title, ties, matches } = e.file;
          const notes = matches?.length ?? e.file.notes;
          out.push({ kind: "file", key, depth, path, title, notes, ties });
          // lessismore: with a filter, a heading without an ID is named
          // among the headings that match, so an earlier heading of its
          // title that does not match gives its row the wrong name. Revisit
          // when two such headings share a title in one file.
          const org = found
            ? { headings: matches ?? [] }
            : !open.has(key)
              ? undefined
              : path === edit.path()
                ? (edit.org() ?? undefined)
                : files.get(path)?.org;
          if (!org) continue;
          const names = headingNames(org);
          // The document's folds hide rows of its file, but not of its edit.
          const hidden =
            !found && path === shownFile && path !== edit.path()
              ? doc.hiddenKeys()
              : null;
          for (const [n, heading] of org.headings.entries()) {
            const key = rowKey({ file: path, heading: names[n] ?? "" });
            if (hidden?.has(key)) continue;
            out.push({
              kind: "heading",
              key,
              depth: depth + heading.level,
              path,
              heading,
            });
          }
        }
      };
      walk("", 0);
      return out;
    }

    function rowHtml(row: Row): string {
      const arrow = (key: string) =>
        `<span class="arrow">${found || open.has(key) ? "▾" : "▸"}</span>`;
      const start = `<div class="row ${row.kind}" data-key="${esc(row.key)}" style="--depth: ${row.depth}">`;
      switch (row.kind) {
        case "folder":
          return `${start}${arrow(row.key)}<span class="label">${esc(row.name)}/</span><span class="count">${row.files}</span></div>`;
        case "file": {
          const name = row.path.split("/").at(-1);
          const ties = row.ties
            ? ` <span class="tie" title="${row.ties} tied to a conversation">↗${row.ties}</span>`
            : "";
          return `${start}${arrow(row.key)}<span class="label" title="${esc(row.title ?? row.path)}">${esc(name)}</span><span class="count" title="${row.notes} headings">${row.notes}${ties}</span></div>`;
        }
        case "problem":
          return `${start}<span class="arrow">!</span><span class="label">${esc(row.path.split("/").at(-1))}</span><span class="problem" title="${esc(row.problem)}">${esc(row.problem)}</span></div>`;
        case "heading": {
          const { todo, done, title, tags, tie } = row.heading;
          const word = todo
            ? `<span class="word ${done ? "done" : "open"}">${esc(todo)}</span>`
            : "";
          const tagsHtml = tags.length
            ? `<span class="tags">${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</span>`
            : "";
          const mark = tie
            ? `<span class="tie" title="${esc(tie.from ?? tie.source)}">↗</span>`
            : "";
          return `${start}${word}<span class="label">${esc(title)}</span>${mark}${tagsHtml}</div>`;
        }
      }
    }

    /**
     * Whether the view can show its tree: the tree is read, and so are the
     * files that its first rows show open, so that the tree can select the
     * row of a heading in them.
     */
    const ready = () =>
      tree !== null &&
      (treeShown ||
        [...open].every(
          (key) =>
            !key.startsWith("f:") ||
            files.has(key.slice(2)) ||
            failed.has(key.slice(2)),
        ));

    function render(): void {
      noticeEl.textContent = notice;
      noticeEl.hidden = !notice;
      root.classList.toggle("in-document", pane === "document");
      if (!ready()) {
        if (!notice) rowsEl.textContent = "Reading the notes folder…";
        // A tree that does not read has no place to restore.
        else restore?.();
        return;
      }
      // An edit's place is a heading of the edit's text.
      const named =
        place &&
        edit.path() === null &&
        namedPlace(place, files.get(place.file)?.org);
      if (named) {
        place = named;
        setAddress(root, here(named));
        rememberView();
        keys.select(rowKey(named));
      }
      rows = treeRows();
      const folderProblem = tree?.problems.find((p) => !p.path);
      if (folderProblem) {
        noticeEl.textContent = folderProblem.problem;
        noticeEl.hidden = false;
      }
      treeShown = true;
      const empty = !filtered()
        ? "The notes folder holds no org file."
        : found
          ? "No heading matches the filters."
          : foundError || "Searching the notes…";
      rowsEl.innerHTML = rows.length
        ? rows.map(rowHtml).join("")
        : `<p class="empty">${esc(empty)}</p>`;
      showFilters();
      keys.updateSelection();
      renderDocument();
      if (restore && (place === null || files.has(place.file))) {
        if (typeof saved?.tree === "number") treeEl.scrollTop = saved.tree;
        if (typeof saved?.doc === "number") {
          scrollPending = false;
          docEl.scrollTop = saved.doc;
        }
        restore();
        restore = undefined;
        // The reload's snapshot of an edit is newer than the window's memory.
        const file = capture && place && files.get(place.file);
        const kept =
          saved?.edit ??
          keptEdit ??
          (file ? captureEdit(file.path, file.text) : null);
        // A reload or Back does not capture again.
        if (capture && place) setAddress(root, addressOf(place));
        if (kept && kept.path === place?.file) {
          edit.restore(kept);
          keptEdit = edit.kept();
          rememberView();
          if (pane === "tree" && editEl.contains(document.activeElement))
            (document.activeElement as HTMLElement).blur();
        } else if (pane === "document") doc.enter();
      }
    }

    // -----------------------------------------------------------------------
    // The tree's filters (D40): / narrows it to the headings whose title or
    // text matches, in all files, and the chips filter by state and by tag.

    /** The filters that the route gets: the search text only from MIN_SEARCH characters on. */
    function applied(): OrgFilters {
      const search = filters.search.trim();
      return { ...filters, search: search.length >= MIN_SEARCH ? search : "" };
    }
    const filtered = () => !noOrgFilter(applied());

    /** Reads the headings that the filters find (GET /api/org/tree), or drops them without a filter. */
    async function readFound(): Promise<void> {
      const n = ++foundReads;
      const asked = applied();
      if (noOrgFilter(asked)) found = null;
      else
        try {
          const answer = await getJson<OrgTreeJson>(
            `/api/org/tree?${orgFilterQuery(asked)}`,
            viewSignal,
          );
          if (n !== foundReads) return;
          found = answer;
          foundError = "";
        } catch (err) {
          if (viewSignal.aborted || n !== foundReads) return;
          foundError = `Filtering the notes failed: ${errorMessage(err)}`;
        }
      render();
    }

    /** Sets the filters, which the window's address keeps, and reads what they find after `wait` ms. */
    function setFilters(next: OrgFilters, wait = 0): void {
      filters = next;
      setAddress(root, place ? here(place) : withFilters("/notes"));
      showFilters();
      clearTimeout(typing);
      typing = setTimeout(() => void readFound(), wait);
    }

    /** The chips' values, and the line over the tree that says what the filters found. */
    function showFilters(): void {
      const value = (chip: string, text: string) => {
        const el = root.querySelector(`[data-chip="${chip}"] [data-value]`);
        if (el) el.textContent = text;
      };
      value("state", filters.state ?? "all");
      value("tag", filters.tags.join(", ") || "any");
      const search = filters.search.trim();
      const count = (n: number, one: string) =>
        `${n} ${one}${n === 1 ? "" : "s"}`;
      const headings =
        found?.files.reduce((n, f) => n + (f.matches?.length ?? 0), 0) ?? 0;
      foundEl.textContent =
        search && search.length < MIN_SEARCH
          ? `Type ${MIN_SEARCH} characters or more to search`
          : !found || !filtered()
            ? ""
            : (found.matched ?? 0) > headings
              ? `The first ${headings} of ${found.matched} headings that match: narrow the search`
              : `${count(headings, "heading")} in ${count(found.files.length, "file")}`;
      foundEl.hidden = !foundEl.textContent;
    }

    const STATES = [null, "open", "done"] as const;
    const stateItems = (): MenuItem[] =>
      STATES.map((state) => ({
        label: state ? `${state[0]?.toUpperCase()}${state.slice(1)}` : "All",
        checked: filters.state === state,
        run: () => setFilters({ ...filters, state }),
      }));
    /** The tags of the notes folder: a pick adds one to the filter, or takes it out. */
    const tagItems = (): MenuItem[] => [
      {
        label: "Any tag",
        checked: !filters.tags.length,
        run: () => setFilters({ ...filters, tags: [] }),
      },
      ...(tree?.tags ?? []).map((tag) => ({
        label: tag,
        checked: filters.tags.includes(tag),
        run: () =>
          setFilters({
            ...filters,
            tags: filters.tags.includes(tag)
              ? filters.tags.filter((t) => t !== tag)
              : [...filters.tags, tag],
          }),
      })),
    ];

    /** Shows the document's file, or why it shows none, once its text or its file changed. */
    function renderDocument(): void {
      const file = place && files.get(place.file);
      const problem =
        place && tree?.problems.find((p) => p.path === place?.file)?.problem;
      fileEl.textContent = place?.file ?? "";
      const why = place ? (failed.get(place.file) ?? problem) : undefined;
      const state = `${place?.file}\n${file?.version ?? why ?? lookupError}`;
      if (state !== shownState) {
        if (place?.file !== shownFile) scrollPending = true;
        shownState = state;
        shownFile = place?.file ?? null;
        if (file) {
          const names = headingNames(file.org);
          doc.show({
            path: file.path,
            version: file.version,
            org: file.org,
            keys: names.map((heading) => rowKey({ file: file.path, heading })),
            fileKey: rowKey({ file: file.path, heading: null }),
          });
        } else
          doc.show(
            null,
            place
              ? why
                ? `${place.file}: ${why}`
                : `Reading ${place.file}…`
              : lookup
                ? lookupError || "Finding the note…"
                : "Pick a file in the tree.",
          );
        doc.select(chosen);
      }
      scrollToPlace();
    }

    /** Scrolls the document until its place stands at its top, once the document shows. */
    function scrollToPlace(): void {
      if (!scrollPending || !place || !files.has(place.file)) return;
      if (!docEl.checkVisibility()) return;
      scrollPending = false;
      doc.scrollTo(rowKey(place));
    }

    /**
     * The selected row changed. The document marks its heading, and on a
     * file's or a heading's row the window's address names it. From the
     * tree, the document follows it there.
     */
    function follow(key: string | undefined): void {
      chosen = key;
      const next = key ? placeOfKey(key) : null;
      const editing = edit.path();
      if (editing === null) doc.select(key);
      else if (next && next.file !== editing) {
        finishFirst();
        return;
      } else if (next) {
        // The edit's cursor goes to the row's heading.
        const org = edit.org();
        const index =
          next.heading === null || !org
            ? -1
            : headingNames(org).indexOf(next.heading);
        if (next.heading === null || index >= 0) edit.goTo(index);
      }
      if (!next) return;
      place = next;
      want(next.file);
      setAddress(root, here(next));
      rememberView();
      if (editing !== null) return;
      if (pane === "tree") scrollPending = true;
      renderDocument();
    }

    /** Says that the edit holds the view to its file, and which keys end it. */
    function finishFirst(): void {
      const key = (command: string) => keys.keyOf(command) ?? `M-x ${command}`;
      say(
        `Finish the edit of ${edit.path()} first: ${key("accept-edit")} accepts it, ${key("drop-edit")} drops it`,
      );
    }

    function setPane(next: Pane): void {
      if (next === pane) return;
      pane = next;
      root.classList.toggle("in-document", pane === "document");
      rememberView();
      if (edit.path() !== null) {
        // The edit's text field has the keys in the document part, and
        // gives them up for the tree.
        if (pane === "document") edit.focus();
        else if (editEl.contains(document.activeElement))
          (document.activeElement as HTMLElement).blur();
        return;
      }
      scrollToPlace();
      if (pane === "document") doc.enter();
    }

    /**
     * e and C-c ': the document's org source in the edit, with the cursor
     * on its character and its line at its height (D19). From the tree, the
     * document first takes the keys at the selected row, as RET does.
     */
    function startEdit(): void {
      if (edit.path() !== null) {
        edit.focus();
        return;
      }
      // The edit starts from the text that a write on its way gives.
      if (writing) {
        whenIdle(startEdit);
        return;
      }
      const file = place && files.get(place.file);
      if (!file) {
        say("Pick a file first");
        return;
      }
      if (pane === "tree") intoDocument();
      edit.start(file.path, {
        text: file.text,
        cursor: doc.cursorPos(),
        anchor: doc.anchor(),
      });
    }

    const rememberView = () =>
      remember(root, {
        place,
        open: [...open],
        pane,
        edit: keptEdit,
      } satisfies Memory);

    const selectedRow = () => {
      const key = keys.selectedItem()?.key;
      return rows.find((row) => row.key === key);
    };

    function setOpen(key: string, on: boolean): void {
      if (on) open.add(key);
      else open.delete(key);
      if (on && key.startsWith("f:")) want(key.slice(2));
      rememberView();
      render();
    }

    /**
     * A fold of the document changed: the tree shows the headings that
     * show, and a selected row that went gives the selection to the
     * heading that holds it.
     */
    function foldsChanged(): void {
      // Before the tree changes, which else selects the row after it.
      const next = new Set(treeRows().map((r) => r.key));
      const at = rows.findIndex((r) => r.key === chosen);
      const row = rows[at];
      if (row && !next.has(row.key)) {
        // Above a hidden row, the first row that shows with less depth holds it.
        const holder = rows.findLast(
          (r, n) => n < at && r.depth < row.depth && next.has(r.key),
        );
        if (holder) keys.select(holder.key, true);
      }
      render();
    }

    /** → and TAB: opens the selected folder or file. */
    function openRow(): void {
      const row = selectedRow();
      if (row && row.kind !== "heading" && row.kind !== "problem")
        setOpen(row.key, true);
    }

    /** ←: closes the selected folder or file, or else goes to the row that holds it. */
    function closeRow(): void {
      const row = selectedRow();
      if (!row) return;
      if (open.has(row.key)) {
        setOpen(row.key, false);
        return;
      }
      const at = rows.indexOf(row);
      const parent = rows.findLast((r, n) => n < at && r.depth < row.depth);
      if (parent) keys.select(parent.key, true);
    }

    /** RET and s-f: the document takes the keys, with the tree opened to its row. */
    function intoDocument(): void {
      if (place && !rows.some((row) => row.key === chosen)) {
        openTo(place);
        render();
      }
      setPane("document");
    }

    function toTree(): void {
      setPane("tree");
      if (place) keys.select(rowKey(place), true);
    }

    /** The part that has the keys scrolls by a screen. */
    function scrollScreen(step: 1 | -1, arg?: PrefixArg): void {
      const n = checkedCount(arg);
      const el = pane === "tree" ? treeEl : docEl;
      if (n) el.scrollTop += step * n * el.clientHeight * 0.9;
    }

    // -----------------------------------------------------------------------
    // A heading's commands, on the selected row's heading: the one at the
    // document's cursor, or the tree's.

    /** The heading of the row `key`, with its file and its name for a change, or null. */
    function headingOf(key: string | undefined) {
      const at = key ? placeOfKey(key) : null;
      const file = at && files.get(at.file);
      if (!at?.heading || !file) return null;
      const heading =
        file.org.headings[headingNames(file.org).indexOf(at.heading)];
      if (!heading) return null;
      const name: Name = heading.id
        ? { id: heading.id }
        : { at: heading.start, version: file.version };
      return { key: key as string, file, heading, name };
    }

    /** The heading that a heading's command acts on, or null, which the echo area says. */
    function chosenHeading() {
      if (edit.path() !== null) {
        finishFirst();
        return null;
      }
      const found = headingOf(chosen);
      if (!found)
        say(
          pane === "document"
            ? "The cursor is in no heading"
            : "Select a heading's row",
        );
      return found;
    }

    /** A change of a heading, which the server finds again by its key's heading as the file is now. */
    function changeHeading(key: string, body: object): Promise<Taken | string> {
      const found = headingOf(key);
      if (!found) return Promise.resolve("the heading is no longer there");
      const { file, name } = found;
      return change("note", file.path, {
        file: file.path,
        heading: name,
        ...body,
      });
    }

    function toggleDone(): void {
      const found = chosenHeading();
      if (found)
        void changeHeading(found.key, {
          action: found.heading.done ? "open" : "done",
        });
    }

    function editTags(): void {
      const found = chosenHeading();
      if (!found) return;
      const { key, heading } = found;
      const inUse = [...files.values()].flatMap((file) =>
        file.org.headings.flatMap((h) => h.tags),
      );
      pickTags({
        title: heading.title,
        has: heading.tags,
        inUse: [...new Set(inUse)],
        change: async (label, add) => {
          const answer = await changeHeading(key, {
            action: "tags",
            add: add ? [label] : [],
            remove: add ? [] : [label],
          });
          return typeof answer === "string" ? answer : undefined;
        },
        notice: say,
        signal: viewSignal,
      });
    }

    /** k: the heading into trash.org, or with `erase` (C-u k) out for good. */
    async function deleteHeading(erase = false): Promise<void> {
      const found = chosenHeading();
      if (!found) return;
      const { key, file, heading } = found;
      const below = file.org.headings.filter(
        (h) => h.start > heading.start && h.start < heading.end,
      ).length;
      const yes = await askDelete(
        { title: heading.title, file: file.path, below },
        viewSignal,
        erase,
      );
      if (yes) void changeHeading(key, { action: erase ? "erase" : "delete" });
    }

    function toSource(): void {
      const found = chosenHeading();
      if (!found) return;
      if (found.heading.tie) followLink(root, found.heading.tie.source);
      else say("The heading has no tie to a conversation");
    }

    function copyLink(): Promise<void> | undefined {
      const found = chosenHeading();
      if (!found) return;
      return copyHeadingLink(
        found.heading,
        async () => {
          const answer = await changeHeading(found.key, { action: "id" });
          return typeof answer !== "string" && answer.kind === "done"
            ? (answer.id ?? null)
            : null;
        },
        say,
      );
    }

    /** C-u C-c ': opens the file in Emacs at the cursor's line, or at the selected heading's (D34). */
    async function toEmacs(arg?: PrefixArg): Promise<void> {
      if (!hasPrefixArg(arg)) return startEdit();
      const file = place && files.get(place.file);
      if (!file) {
        say("Pick a file first");
        return;
      }
      const heading = headingOf(chosen)?.heading;
      const line =
        (pane === "document" ? doc.cursorLine() : null) ??
        (heading ? lineOf(file.text, heading.start) : 1);
      await openInEmacs(file.path, line, say, viewSignal);
    }

    /** The ⋯ of a heading's line: the heading's commands as a menu. */
    function headingMenu(anchor: HTMLElement): void {
      const found = chosenHeading();
      if (!found) return;
      const item = (label: string, command: string, run: () => unknown) => ({
        label,
        key: keys.keyOf(command),
        run: () => void run(),
      });
      const emacs = keys.keyOf("open-in-emacs");
      showMenu(anchor, [
        item(
          found.heading.done ? "Open again" : "Done",
          "toggle-note-done",
          toggleDone,
        ),
        item("Tags…", "note-labels", editTags),
        item("Move…", "move-note", moveHeading),
        item("Delete…", "delete-note", () => deleteHeading()),
        {
          ...item("Go to its block", "note-source", toSource),
          disabled: !found.heading.tie,
        },
        item("Copy its link", "copy-note-link", copyLink),
        {
          label: "Open in Emacs",
          key: emacs && `C-u ${emacs}`,
          run: () => void toEmacs({ kind: "universal", value: 4 }),
        },
      ]);
    }

    /**
     * The document's write of its file, by an org key or a tick, while one
     * is on its way. One runs at a time: a key, a tick, or e that comes
     * meanwhile waits for its end (whenIdle), and so runs on the text that
     * it wrote, at the cursor that it left.
     */
    let writing: Promise<void> | null = null;

    /** Whether the view may act on its own, as after a wait: it lives in the active window, and no modal dialog is open. */
    const free = () =>
      !viewSignal.aborted &&
      inActiveWindow(root) &&
      !document.querySelector("dialog:modal");

    /** Runs `act` now, or once the write on its way ended, while the view is free and shows the same file. */
    function whenIdle(act: () => void): void {
      if (!writing) {
        act();
        return;
      }
      const path = place?.file;
      void writing.then(() => {
        if (free() && place?.file === path) whenIdle(act);
      });
    }

    /**
     * Writes `edited` over `start`, the text of the file `path` that it came
     * from, as an accept of the edit does: merged by lines with changes on
     * disk. `landed` gets the file's text after a done write. After one that
     * failed, the file reads again before the next key runs.
     */
    function write(
      path: string,
      start: string,
      edited: string,
      landed: (text: string) => void = () => {},
    ): void {
      writing = (async () => {
        const answer = await change("file", path, { path, start, edited });
        const now = files.get(path);
        if (typeof answer !== "string" && answer.kind === "done") {
          if (now && !viewSignal.aborted && place?.file === path)
            landed(now.text);
          return;
        }
        if (typeof answer !== "string")
          say(`Not written: ${path} changed at the same lines`);
        await readFile(path);
      })().finally(() => {
        writing = null;
      });
    }

    /** A key's place in the document, with the file that it shows. */
    type DocumentHere = OutlineHere & { path: string };

    /**
     * The document as the org keys' target (ORG-NOTES.org, "Keys"). A key's
     * edit runs on the file's text at the cursor's place in the source, and
     * goes to the file as an accept: `start` is the text that it ran on, and
     * `edited` the new text. The new text shows with the folds and the line
     * at the top kept, and the cursor goes where the edit put it.
     */
    const documentTarget: OutlineTarget<DocumentHere> = {
      now() {
        const file = place && files.get(place.file);
        const at = doc.cursorPos();
        if (!file || at === null) return null;
        const selected = !(document.getSelection()?.isCollapsed ?? true);
        return { path: file.path, text: file.text, at, selected };
      },
      run(make, here) {
        // A paste's read of the clipboard may outlast a key's write.
        whenIdle(() => {
          const { path } = here;
          const file = files.get(path);
          if (!file || !documentTarget.has() || place?.file !== path) return;
          // A prompt's pick may come after a change on disk.
          const done = make(
            file.text,
            movePlace(here.text, file.text)(here.at),
          );
          if (!done) return;
          const edited =
            file.text.slice(0, done.from) +
            done.text +
            file.text.slice(done.to);
          const landed = (text: string) => {
            if (!documentTarget.has()) return;
            // The merge with changes on disk may have moved the place.
            const at = movePlace(edited, text)(done.cursor);
            doc.putAt(at, null);
            // The document shows no cursor in the empty title of a heading,
            // as a new one's: the edit opens there, where it gets typed, at
            // about the height of the line that has the cursor.
            const heading = files
              .get(path)
              ?.org.headings.find((h) => h.start === lineStart(text, at));
            const near = doc.anchor();
            if (heading?.title === "")
              edit.start(path, {
                text,
                cursor: at,
                anchor: near && { pos: at, y: near.y },
              });
          };
          if (edited === file.text) landed(edited);
          else write(path, file.text, edited, landed);
        });
      },
      has: () => free() && pane === "document" && edit.path() === null,
    };

    /** In the document, M-← and M-→ act only on a heading's line: elsewhere they stay the app's Back and Forward. */
    const DOCUMENT_LINE_KEYS: ReadonlySet<string> = new Set([
      ...HEADING_LINE_KEYS,
      "promote-heading",
      "demote-heading",
    ]);
    const HISTORY: Partial<Record<OutlineCommand, string>> = {
      "promote-heading": "history-back",
      "demote-heading": "history-forward",
    };

    /**
     * The org keys (D46, ORG-NOTES.org "Keys"): in the edit on its text,
     * and else in the document on its file. The tree has none.
     */
    function outline(command: OutlineCommand, arg?: PrefixArg): unknown {
      if (writing) {
        whenIdle(() => outline(command, arg));
        return undefined;
      }
      if (edit.path() !== null) {
        const box = edit.text()?.box;
        if (box)
          return runOutline(fieldTarget(box), command, {
            todo: todo(),
            arg,
            say,
          });
        finishFirst();
        return undefined;
      }
      if (pane !== "document") {
        say("The org keys act at the document's cursor: RET goes there");
        return undefined;
      }
      // M-x's palette took the selection along.
      if (doc.cursorPos() === null) doc.point.restore();
      const passed = runOutline(documentTarget, command, {
        todo: todo(),
        arg,
        say,
        lineKeys: DOCUMENT_LINE_KEYS,
        pasteOnLine: true,
      });
      // In the app, Back and Forward; in a browser, the key goes on to the
      // browser's own Back.
      // lessismore: M-x of the command, or another key bound to it, off a
      // heading's line goes Back too. Revisit when a page's command learns
      // which key ran it.
      const history = HISTORY[command];
      if (passed !== PASS || !history || !appBridge()) return passed;
      keys.runCommand(history);
      return undefined;
    }

    /**
     * n, p, and org's moves between headings (C-c C-n, C-c C-p, C-c C-f,
     * C-c C-b, and C-c C-u): in the edit, or else in the document. From the
     * tree, as M-x runs them, the document takes the keys first.
     */
    function goHeading(move: HeadingMove, count: number | undefined): void {
      if (!count) return;
      if (pane === "tree") intoDocument();
      const moved =
        edit.path() !== null
          ? edit.moveHeading(move, count)
          : doc.moveHeading(move, count);
      if (!moved) say(move === "up" ? "No parent heading" : "No heading there");
    }

    /**
     * M-j: the file's headings in the palette, each by its outline path, as
     * his helm-org-in-buffer-headings. A pick goes to the heading, in the
     * edit or in the document. The palette starts on the cursor's heading.
     * From the tree, as M-x runs it, the document takes the keys first.
     */
    function jumpToHeading(): void {
      const inEdit = edit.path() !== null;
      const org = inEdit ? edit.current() : place && files.get(place.file)?.org;
      if (!org?.headings.length) {
        say("The file has no headings");
        return;
      }
      if (pane === "tree") intoDocument();
      // A parent comes before its children, so its path is there first.
      const paths: string[] = [];
      for (const h of org.headings)
        paths.push(
          h.parent === null ? h.title : `${paths[h.parent]} / ${h.title}`,
        );
      const pos = (inEdit ? edit.cursorPos() : doc.cursorPos()) ?? 0;
      openPalette(
        org.headings.map((h, i) => ({
          label: paths[i] ?? h.title,
          chip: h.todo ? { text: h.todo } : undefined,
          run: () =>
            inEdit ? edit.goToHeading(h.start) : doc.goToHeading(h.start),
        })),
        "Go to a heading",
        {
          start: Math.max(
            0,
            org.headings.findLastIndex((h) => h.start <= pos),
          ),
          resume: jumpToHeading,
          signal: viewSignal,
        },
      );
    }

    /** C-c C-w: moves the heading to another file, or under another heading (D30). */
    function moveHeading(): void {
      const found = chosenHeading();
      if (!found) return;
      const { key, file, heading } = found;
      void pickMovePlace(
        { ...heading, file: file.path },
        async (to, where) => {
          const answer = await changeHeading(key, { action: "move", to });
          if (typeof answer !== "string")
            say(`Moved ${heading.title} to ${where}`);
        },
        say,
        viewSignal,
      );
    }

    /** C-c C-c or a click on a task's box: ticks it or clears it, as an accept of the one character (D33). */
    function tick(at: number): void {
      const text = place && files.get(place.file)?.text;
      whenIdle(() => {
        const file = place && files.get(place.file);
        if (!file || edit.path() !== null) return;
        // A write on its way may have moved the box.
        if (file.text !== text) say("The file changed: tick the box again");
        else write(file.path, file.text, ticked(file.text, at));
      });
    }

    /** Shows `next` as a followed link, which Back comes back from (D20). */
    const goFollowed = (address: string) => go(root, address, true);

    /** RET or a click on a link: follows it, where the page knows how. */
    function followTarget(target: string, kind: LinkKind): void {
      // A note link, ama:note:ID, names the same note as id:ID.
      const id = /^id:(.+)$/i.exec(target)?.[1] ?? noteOfLink(target);
      const inFolder =
        place && tree && kind !== "url" && kind !== "agent"
          ? linkPlace(
              target,
              place.file,
              tree.files.map((f) => f.path),
            )
          : null;
      if (id) {
        const holder = [...files].find(([, f]) =>
          f.org.headings.some((h) => h.id === id),
        )?.[0];
        const hash = new URLSearchParams(holder ? { file: holder } : {});
        hash.set("heading", `id:${id}`);
        goFollowed(withFilters(`/notes#${hash}`));
      } else if (kind === "agent") followLink(root, target);
      else if (kind === "url" && /^(?:https?|mailto):/i.test(target))
        openLink(target);
      else if (inFolder) goFollowed(here(inFolder));
      else say(`The notes page does not follow the link ${target}`);
    }

    // -----------------------------------------------------------------------
    // The keys

    /** The editing keys that move, in the tree: they move its rows. */
    const TREE_MOVES: Record<string, (arg?: PrefixArg) => unknown> = {
      "next-line": (arg) => keys.moveSelection("next-row", arg),
      "previous-line": (arg) => keys.moveSelection("previous-row", arg),
      "forward-char": openRow,
      "backward-char": closeRow,
    };

    const RUN: Run<typeof NOTES> = {
      "next-row": (arg) => keys.moveSelection("next-row", arg),
      "previous-row": (arg) => keys.moveSelection("previous-row", arg),
      "first-row": () => {
        if (pane === "tree") keys.moveSelection("first-row");
        else docEl.scrollTop = 0;
      },
      "last-row": () => {
        if (pane === "tree") keys.moveSelection("last-row");
        else docEl.scrollTop = docEl.scrollHeight;
      },
      // TAB on a heading's row folds it, as in the document.
      "open-row": () =>
        selectedRow()?.kind === "heading" ? doc.fold() : openRow(),
      "close-row": closeRow,
      "into-document": intoDocument,
      "to-tree": toTree,
      "page-down": (arg) => scrollScreen(1, arg),
      // C-l: the document's cursor line, or else the tree's selected row.
      recenter: () => {
        const inDocument = pane === "document" && edit.path() === null;
        if (!(inDocument && doc.point.recenter())) keys.recenter();
      },
      "page-up": (arg) => scrollScreen(-1, arg),
      "next-heading": (arg) => goHeading("visible", checkedCount(arg)),
      "previous-heading": (arg) =>
        goHeading("visible", -(checkedCount(arg) ?? 0)),
      "next-visible-heading": (arg) => goHeading("visible", checkedCount(arg)),
      "previous-visible-heading": (arg) =>
        goHeading("visible", -(checkedCount(arg) ?? 0)),
      "forward-heading-same-level": (arg) =>
        goHeading("level", checkedCount(arg)),
      "backward-heading-same-level": (arg) =>
        goHeading("level", -(checkedCount(arg) ?? 0)),
      "up-heading": (arg) =>
        goHeading("up", checkedNonNegative(arg, "up-heading")),
      "jump-to-heading": jumpToHeading,
      "fold-heading": () => doc.fold(),
      "cycle-folds": () => doc.cycle(),
      "follow-link": () => {
        const link = doc.linkAtCursor();
        if (!link) say("No link at the cursor");
        else
          followTarget(
            link.dataset.target ?? "",
            (link.dataset.kind ?? "other") as LinkKind,
          );
      },
      "toggle-task": () => {
        const box = doc.boxAtCursor();
        if (box) tick(Number(box.dataset.at));
        else say("The cursor's line has no task");
      },
      "toggle-note-done": toggleDone,
      "note-labels": editTags,
      "delete-note": (arg) => void deleteHeading(hasPrefixArg(arg)),
      "note-source": toSource,
      "copy-note-link": () => void copyLink(),
      "open-in-emacs": (arg) => void toEmacs(arg),
      "edit-document": startEdit,
      "accept-edit": () => void edit.accept(),
      "reject-edit": () => void edit.reject(true),
      "drop-edit": () => void edit.reject(false),
      // The writing aids, in the edit's text field.
      newline: (arg) => edit.text()?.newline(arg),
      "complete-word": () => edit.text()?.completeWord(),
      ...(Object.fromEntries(
        COPILOT.map(({ name }) => [
          name,
          () => edit.text()?.copilotCommands[name](),
        ]),
      ) as Record<(typeof COPILOT)[number]["name"], () => unknown>),
      "insert-snippet": () => void edit.text()?.insertSnippet(),
      "insert-date": () => edit.text()?.insertDate(),
      "insert-note-links": () => edit.text()?.insertNoteLinks(),
      indent: () => edit.text()?.shiftLines("in"),
      outdent: () => edit.text()?.shiftLines("out"),
      ...(Object.fromEntries(
        OUTLINE.map(({ name }) => [
          name,
          (arg?: PrefixArg) => outline(name, arg),
        ]),
      ) as Record<OutlineCommand, (arg?: PrefixArg) => unknown>),
      "move-note": moveHeading,
      search: () => {
        searchEl.focus();
        searchEl.select();
      },
      "filter-state": () =>
        pickOption(stateItems(), "Filter the tree by state", viewSignal),
      "filter-tag": () =>
        pickOption(tagItems(), "Filter the tree by tag", viewSignal),
      overview: () => go(root, "/"),
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    const keys = registerKeys(
      root,
      {
        table: NOTES,
        place: startPlace,
        run: RUN,
        items: "#rows .row",
        onSelect: follow,
        // The document's cursor while it has the keys, and else the moves
        // of the tree's rows. keyboard.ts reads the commands at each key.
        point: {
          get commands() {
            return pane === "document" && edit.path() === null
              ? doc.point.commands
              : TREE_MOVES;
          },
          drop: () => pane === "document" && doc.point.drop(),
          fromPanel: doc.point.fromPanel,
        },
        texts: () =>
          pane === "document" && edit.path() === null ? [doc.point.text()] : [],
        // The keys of "In the document" come first while it has the keys,
        // and the edit's while its text field has the focus.
        notes: {
          editor: ".edit textarea",
          has: () => pane === "document" && edit.path() === null,
        },
        placeState: () => ({ text: doc.point.save() }),
        // s-f from the tree goes into the document, and s-b back.
        stepPart: (direction) => {
          if (direction === "right" && pane === "tree") intoDocument();
          else if (direction === "left" && pane === "document") toTree();
          else return false;
          return true;
        },
      },
      viewSignal,
    );
    keys.bindKeys(savedKeys("notes"), savedKeys("palette"));
    keys.showCommandKeys();

    // A click on a folder or a file opens or closes it, and the tree keeps
    // the keys. A click on a heading goes into the document there. A click
    // in the document gives it the keys.
    rowsEl.addEventListener(
      "click",
      (event) => {
        const el = (event.target as Element).closest<HTMLElement>(".row");
        const row = rows.find((r) => r.key === el?.dataset.key);
        if (!row) return;
        // The keys' own click selected the row already, maybe while the
        // document had the keys, which scrolls the document to the row's
        // place only from the tree.
        setPane("tree");
        keys.select(row.key);
        if (placeOfKey(row.key) && edit.path() === null) {
          scrollPending = true;
          scrollToPlace();
        }
        if (row.kind === "heading") return intoDocument();
        if (row.kind !== "problem") setOpen(row.key, !open.has(row.key));
      },
      { signal: viewSignal },
    );
    for (const part of [docEl, editEl])
      part.addEventListener("pointerdown", () => setPane("document"), {
        signal: viewSignal,
      });

    for (const [chip, items] of [
      ["state", stateItems],
      ["tag", tagItems],
    ] as const) {
      const button = root.querySelector<HTMLElement>(
        `[data-chip="${chip}"] > button`,
      );
      button?.addEventListener("click", () => showMenu(button, items()), {
        signal: viewSignal,
      });
    }
    searchEl.value = filters.search;
    searchEl.addEventListener(
      "input",
      () => setFilters({ ...filters, search: searchEl.value }, TYPING_MS),
      { signal: viewSignal },
    );
    searchEl.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Enter" && e.key !== "Escape") return;
        e.preventDefault();
        searchEl.blur();
        setPane("tree");
      },
      { signal: viewSignal },
    );
    if (filtered()) void readFound();

    const hooks = {
      render,
      changed(change?: Change) {
        // Files changed on disk: the filters find again.
        if ((!change || change.type === "org") && filtered()) void readFound();
        if (change?.type === "config")
          keys.bindKeys(change.config.keys.notes, change.config.keys.palette);
      },
    };
    views.add(hooks);
    viewSignal.addEventListener("abort", () => views.delete(hooks));
    render();

    return {
      snapshot: (): SavedView => ({
        tree: treeEl.scrollTop,
        doc: docEl.scrollTop,
        edit: edit.snapshot(),
      }),
      restored,
    };
  }

  return {
    title: () => "Notes",
    view,
    live: () => ({ tree, files, failed, notice }),
    snapshot: () => undefined,
    changed(change?: Change) {
      // The stream went up or down, or files changed on disk: read the
      // tree and the changed files that a view showed again.
      if (!change || change.type === "org") {
        void readTree();
        for (const path of new Set([...files.keys(), ...failed.keys()]))
          if (!change || change.full || change.files.includes(path))
            void readFile(path);
      }
      // The TODO words may have changed.
      if (change?.type === "config") {
        for (const [path, file] of files)
          files.set(path, { ...file, org: parseOrg(file.text, todo()) });
        update();
      }
      for (const view of views) view.changed(change);
    },
  };
}
