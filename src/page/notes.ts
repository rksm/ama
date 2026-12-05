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
// A heading's name is its ID, as "id:<ID>", or else its title, as org's
// search option "*<title>", with "::<n>" for the nth heading of that title.
// A row's key is "d:<folder>", "f:<file>", or "h:<file>::<heading's name>".
//
// lessismore: the document shows the file's text plain. Revisit when the
// renderer (src/page/org.ts) lands: part 2 of step 3 renders it, with the
// cursor of point.ts, the folds, and the edit.

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  DEFAULT_TODO,
  type Heading,
  type Org,
  parseOrg,
} from "../shared/org.ts";
import type { OrgFileTextJson, OrgTreeJson } from "../view/org.ts";
import {
  type BufferHandle,
  go,
  openAllNotes,
  openAllPins,
  remember,
  setAddress,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc } from "./html.ts";
import { checkedCount, type Run, registerKeys } from "./keyboard.ts";
import { NOTES, type PrefixArg } from "./keys.ts";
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
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" data-command="palette" title="The command palette">Commands <kbd data-key="palette"></kbd></button>
      <button type="button" class="segment" data-command="help" title="All keys of this page">Keys <kbd data-key="help"></kbd></button>
    </span>
  </nav>
</header>
<p id="notice" class="notice" role="status" hidden></p>
<div class="panes">
  <nav class="tree" id="tree" aria-label="The notes folder"><div id="rows"></div></nav>
  <article class="doc" id="doc" aria-label="The document"></article>
</div>`;

/** A file that a view showed: its text as the server answered it, and its parse. */
type File = OrgFileTextJson & { org: Org };

/** Where a view's document stands: a file, and a heading's name in it or null for its top. */
interface Place {
  file: string;
  heading: string | null;
}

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
  | { kind: "heading"; path: string; heading: Heading }
);

/** The part of a view that has the keys. */
type Pane = "tree" | "document";

/**
 * What a window remembers of its view (frame.ts, remember), also across a
 * reload: its document's place, which "/notes" without one shows, its open
 * folders and files, and the part that has the keys.
 */
interface Memory {
  place: Place | null;
  open: string[];
  pane: Pane;
}

/** What a reload of new code keeps of a view besides: the scroll of each part. */
interface SavedView {
  tree: number;
  doc: number;
}

/** The names of a file's headings, in its order (see the header). */
function headingNames(org: Org): string[] {
  const seen = new Map<string, number>();
  return org.headings.map((heading) => {
    if (heading.id) return `id:${heading.id}`;
    const n = (seen.get(heading.title) ?? 0) + 1;
    seen.set(heading.title, n);
    return n === 1 ? `*${heading.title}` : `*${heading.title}::${n}`;
  });
}

const rowKey = ({ file, heading }: Place) =>
  heading === null ? `f:${file}` : `h:${file}::${heading}`;

/** The place that a row of a file or a heading names, or null for a folder. */
function placeOfKey(key: string): Place | null {
  if (key.startsWith("f:")) return { file: key.slice(2), heading: null };
  if (!key.startsWith("h:")) return null;
  const at = key.indexOf("::");
  return { file: key.slice(2, at), heading: key.slice(at + 2) };
}

/** The address of the notes page at `place`. */
function addressOf({ file, heading }: Place): string {
  const hash = new URLSearchParams({ file });
  if (heading !== null) hash.set("heading", heading);
  return `/notes#${hash}`;
}

/** The folders that hold `path`, as "a", "a/b". */
const foldersOf = (path: string) =>
  path
    .split("/")
    .slice(0, -1)
    .map((_, n, parts) => parts.slice(0, n + 1).join("/"));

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
  /** The notice above the panes, such as a failed read of the tree. */
  let notice = "";

  const views = new Set<{
    render(): void;
    changed(change?: Change): void;
  }>();
  const update = () => {
    for (const view of views) view.render();
  };

  const todo = () => store.config?.notes.todoWords ?? DEFAULT_TODO;

  async function getJson<T>(path: string): Promise<T> {
    const res = await fetch(path, { signal });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: string;
      } | null;
      throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
    }
    return (await res.json()) as T;
  }

  async function readTree(): Promise<void> {
    const n = ++treeReads;
    try {
      const answer = await getJson<OrgTreeJson>("/api/org/tree");
      if (n !== treeReads) return;
      tree = answer;
      notice = "";
    } catch (err) {
      if (signal.aborted || n !== treeReads) return;
      notice = `Reading the notes folder failed: ${errorMessage(err)}`;
    }
    update();
  }

  /** Reads the file at `path`, also when a view shows it already. */
  async function readFile(path: string): Promise<void> {
    const n = (reads.get(path) ?? 0) + 1;
    reads.set(path, n);
    try {
      const answer = await getJson<OrgFileTextJson>(
        `/api/org/file?path=${encodeURIComponent(path)}`,
      );
      if (reads.get(path) !== n) return;
      files.set(path, { ...answer, org: parseOrg(answer.text, todo()) });
      failed.delete(path);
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
    const fileEl = element("file");

    const memory = start.memory as Partial<Memory> | undefined;
    const asked = new URLSearchParams(start.address.hash.slice(1));
    const askedFile = asked.get("file");
    const kept = memory?.place;
    /** The place of the document, which its window's address names. */
    let place: Place | null = askedFile
      ? { file: askedFile, heading: asked.get("heading") }
      : typeof kept?.file === "string"
        ? {
            file: kept.file,
            heading: typeof kept.heading === "string" ? kept.heading : null,
          }
        : null;
    if (place && !askedFile) setAddress(root, addressOf(place));
    /** The open folders and files, by their rows' keys, which the window remembers. */
    const open = new Set<string>(
      Array.isArray(memory?.open)
        ? memory.open.filter((k) => typeof k === "string")
        : [],
    );
    let pane: Pane = memory?.pane === "document" ? "document" : "tree";
    if (place) {
      for (const folder of foldersOf(place.file)) open.add(`d:${folder}`);
      if (place.heading !== null) open.add(`f:${place.file}`);
      want(place.file);
    }
    for (const key of open) if (key.startsWith("f:")) want(key.slice(2));
    const saved = start.saved as Partial<SavedView> | undefined;
    /** The place that the document shows, and what of it: so that a render changes the document only when that changed. */
    let shownPlace: string | null = null;
    let shownState = "";
    let rows: Row[] = [];
    /** Whether the tree showed its rows: from then on it shows them while a file reads. */
    let treeShown = false;
    /** Whether the document still has to scroll to its place, once it shows. */
    let scrollPending = false;
    let restore: (() => void) | undefined;
    const restored = new Promise<void>((done) => {
      restore = done;
    });

    function treeRows(): Row[] {
      if (!tree) return [];
      const out: Row[] = [];
      const entries = [
        ...tree.files.map((file) => ({ path: file.path, file })),
        ...tree.problems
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
          if (open.has(key)) walk(`${prefix}${name}/`, depth + 1);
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
          const { path, title, notes, ties } = e.file;
          out.push({ kind: "file", key, depth, path, title, notes, ties });
          const org = open.has(key) ? files.get(path)?.org : undefined;
          if (!org) continue;
          const names = headingNames(org);
          for (const [n, heading] of org.headings.entries())
            out.push({
              kind: "heading",
              key: rowKey({ file: path, heading: names[n] ?? "" }),
              depth: depth + heading.level,
              path,
              heading,
            });
        }
      };
      walk("", 0);
      return out;
    }

    function rowHtml(row: Row): string {
      const arrow = (key: string) =>
        `<span class="arrow">${open.has(key) ? "▾" : "▸"}</span>`;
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
      rows = treeRows();
      const folderProblem = tree?.problems.find((p) => !p.path);
      if (folderProblem) {
        noticeEl.textContent = folderProblem.problem;
        noticeEl.hidden = false;
      }
      treeShown = true;
      rowsEl.innerHTML = rows.length
        ? rows.map(rowHtml).join("")
        : `<p class="empty">The notes folder holds no org file.</p>`;
      keys.updateSelection();
      renderDocument();
      if (restore) {
        if (typeof saved?.tree === "number") treeEl.scrollTop = saved.tree;
        if (typeof saved?.doc === "number") {
          scrollPending = false;
          docEl.scrollTop = saved.doc;
        }
        restore();
        restore = undefined;
      }
    }

    /**
     * Shows the document's file, scrolled to its heading. A new text of the
     * same place keeps the scroll.
     */
    function renderDocument(): void {
      const file = place && files.get(place.file);
      const problem =
        place && tree?.problems.find((p) => p.path === place?.file);
      fileEl.textContent = place?.file ?? "";
      const key = place ? rowKey(place) : "";
      const state =
        file?.version ??
        failed.get(place?.file ?? "") ??
        problem?.problem ??
        "";
      if (key === shownPlace && state === shownState) return;
      if (key !== shownPlace) scrollPending = true;
      shownPlace = key;
      shownState = state;
      if (!place) {
        docEl.innerHTML = `<p class="empty">Pick a file in the tree.</p>`;
        return;
      }
      if (!file) {
        const why = failed.get(place.file) ?? problem?.problem;
        docEl.innerHTML = `<p class="empty">${esc(why ? `${place.file}: ${why}` : `Reading ${place.file}…`)}</p>`;
        return;
      }
      const names = headingNames(file.org);
      const heading = file.org.headings[names.indexOf(place.heading ?? "")];
      const at = heading?.start ?? 0;
      const pre = document.createElement("pre");
      pre.className = "org-text";
      const mark = document.createElement("span");
      mark.className = "at";
      pre.append(file.text.slice(0, at), mark, file.text.slice(at));
      const top = docEl.scrollTop;
      docEl.replaceChildren(pre);
      docEl.scrollTop = top;
      scrollToPlace();
    }

    /** Scrolls the document until its place stands at its top, once the document shows. */
    function scrollToPlace(): void {
      const mark = docEl.querySelector(".at");
      if (!scrollPending || !mark || !docEl.checkVisibility()) return;
      scrollPending = false;
      docEl.scrollTop +=
        mark.getBoundingClientRect().top - docEl.getBoundingClientRect().top;
    }

    /** The document follows a selected row of a file or a heading, and the window's address names it. */
    function follow(key: string | undefined): void {
      const next = key ? placeOfKey(key) : null;
      if (!next) return;
      place = next;
      want(next.file);
      setAddress(root, addressOf(next));
      rememberView();
      renderDocument();
    }

    function setPane(next: Pane): void {
      pane = next;
      root.classList.toggle("in-document", pane === "document");
      rememberView();
      scrollToPlace();
    }

    const rememberView = () =>
      remember(root, { place, open: [...open], pane } satisfies Memory);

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

    /** n and p in the document: the next or the previous heading of its file. */
    function stepHeading(step: 1 | -1, arg?: PrefixArg): void {
      const count = checkedCount(arg);
      const file = place && files.get(place.file);
      if (!place || !file || !count) return;
      const names = headingNames(file.org);
      const at = place.heading === null ? -1 : names.indexOf(place.heading);
      const next =
        names[Math.min(Math.max(at + step * count, 0), names.length - 1)];
      if (next === undefined || next === place.heading) return;
      if (!open.has(`f:${place.file}`)) setOpen(`f:${place.file}`, true);
      keys.select(rowKey({ file: place.file, heading: next }), true);
    }

    function intoDocument(): void {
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

    const RUN: Run<typeof NOTES> = {
      "next-row": (arg) =>
        pane === "tree"
          ? keys.moveSelection("next-row", arg)
          : stepHeading(1, arg),
      "previous-row": (arg) =>
        pane === "tree"
          ? keys.moveSelection("previous-row", arg)
          : stepHeading(-1, arg),
      "first-row": () => {
        if (pane === "tree") keys.moveSelection("first-row");
        else docEl.scrollTop = 0;
      },
      "last-row": () => {
        if (pane === "tree") keys.moveSelection("last-row");
        else docEl.scrollTop = docEl.scrollHeight;
      },
      "open-row": () => {
        if (pane === "tree") openRow();
      },
      "close-row": () => {
        if (pane === "tree") closeRow();
      },
      "into-document": intoDocument,
      "to-tree": toTree,
      "page-down": (arg) => scrollScreen(1, arg),
      "page-up": (arg) => scrollScreen(-1, arg),
      overview: () => go(root, "/"),
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    const keys = registerKeys(
      root,
      {
        table: NOTES,
        place:
          start.place ??
          (place ? { selected: rowKey(place), scrollY: 0 } : undefined),
        run: RUN,
        items: "#rows .row",
        onSelect: follow,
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
    // the keys. A click on a heading goes into the document there.
    rowsEl.addEventListener(
      "click",
      (event) => {
        const el = (event.target as Element).closest<HTMLElement>(".row");
        const row = rows.find((r) => r.key === el?.dataset.key);
        if (!row) return;
        keys.select(row.key);
        if (row.kind === "heading") return intoDocument();
        setPane("tree");
        if (row.kind !== "problem") setOpen(row.key, !open.has(row.key));
      },
      { signal: viewSignal },
    );
    docEl.addEventListener("click", () => setPane("document"), {
      signal: viewSignal,
    });

    const hooks = {
      render,
      changed(change?: Change) {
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
