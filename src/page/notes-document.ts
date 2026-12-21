// The document of the notes page (notes.ts): one org file rendered by
// org.ts, with the cursor of point.ts in its text (ORG-NOTES.org, "The
// notes page"). The one idea: the cursor's blocks are the file's headings,
// each section by the key of its row in the tree, and the text before the
// first heading by the file's row. So the tree's selection is the heading
// that holds the cursor, and a heading's commands act on the one selection.
//
// The renderer's map names each place of the cursor in the source. A new
// text of the same file renders anew and keeps what it can by that map: the
// cursor's place, the folds, and the line that stood at the window's top,
// each moved past the change (movePlace). The edit of the document's
// source (D19) switches with the same two numbers: the cursor's place in
// the source and its line's height in the window (anchor, toAnchor).
//
// The document does no request. Its clicks and the commands that leave it
// go to the page through `options`: a link, a task's box, and a heading's
// ⋯ menu. Its folds are the one state of what shows: the tree hides the
// rows of the headings that a fold hides (hiddenKeys), and hears each
// change of a fold, whatever made it (onFolds).

import {
  type Heading,
  type HeadingMove,
  headingMove,
  type Org,
} from "../shared/org.ts";
import { caretTop } from "./edit-place.ts";
import { copyToClipboard, echo } from "./keyboard.ts";
import { lineOf, movePlace } from "./notes-places.ts";
import {
  caretOf,
  type Fold,
  type LinkKind,
  type Rendered,
  renderFile,
  reveal,
  setCycle,
  setFold,
  sourceOf,
} from "./org.ts";
import { createPoint, type Point } from "./point.ts";

/** A file as the document shows it: its parse, and the key of each heading's row in the tree, in the file's order, and of the file's own row. */
export interface ShownFile {
  path: string;
  version: string;
  org: Org;
  keys: string[];
  fileKey: string;
}

/** Where the cursor's line stands: its place in the source, and its height in the window, from the document's top. */
export interface Anchor {
  pos: number;
  y: number;
}

/** The cursor's blocks: each heading's section, and the text before the first heading. */
const BLOCKS = ".org-section, .org-file > .org-text";

const CYCLES = ["all", "overview", "contents"] as const;

export interface NotesDocument {
  /** The cursor's commands, as KeyPage.point takes them. */
  point: Point;
  /**
   * Shows `file`, or `message` in place of a file. A new text of the file
   * that shows keeps the cursor, the folds, and the line at the top.
   */
  show(file: ShownFile | null, message?: string): void;
  /** The tree's selection changed to `key`: the document marks its heading. */
  select(key: string | undefined): void;
  /** Scrolls the heading of `key`, or the file's top for the file's key, to the top. */
  scrollTo(key: string): void;
  /** The keys come into the document: the cursor goes into the selected heading, or else the first one in view. */
  enter(): void;
  /**
   * n, p, and org's moves between headings: the cursor to the line of the
   * heading that `count` moves reach (headingMove). Returns false where
   * there is none.
   */
  moveHeading(move: HeadingMove, count: number): boolean;
  /** M-j's pick: the cursor to the line of the heading that starts at `start`, with the folds that hide it open. */
  goToHeading(start: number): void;
  /** TAB: folds the heading at the cursor, shows its children, or all of it, in turn. */
  fold(): void;
  /** S-TAB: the file's Overview, Contents, and All, in turn (D16). */
  cycle(): void;
  /** The keys of the headings that a fold hides: one of a heading under a folded one. */
  hiddenKeys(): Set<string>;
  /** The link at the cursor, if any. */
  linkAtCursor(): HTMLElement | null;
  /** The check box of the task at the cursor's line, if any. */
  boxAtCursor(): HTMLElement | null;
  /** The cursor's line in the source, from 1, or null while it is elsewhere. */
  cursorLine(): number | null;
  /** The cursor's place in the source, or null while it is elsewhere. */
  cursorPos(): number | null;
  /** The cursor's place in the source and its line's height (D19), or else the line at the top. */
  anchor(): Anchor | null;
  /** Scrolls until the place of `anchor` stands at its height again. */
  toAnchor(anchor: Anchor): void;
  /**
   * The end of an edit (D19): puts the cursor at the place `cursor` of the
   * source, where the tree's selection follows it, and then scrolls until
   * the place of `anchor` stands at its height.
   */
  putAt(cursor: number | null, anchor: Anchor | null): void;
}

export function createDocument(options: {
  /** The page's root, which holds the document and takes the keys. */
  root: HTMLElement;
  /** The element that scrolls the document. */
  docEl: HTMLElement;
  /** Whether the document has the keys, and not the tree. */
  has: () => boolean;
  /** Selects the row of `key` in the tree, which then calls select. */
  select: (key: string) => void;
  /** A click on a link. */
  onLink: (target: string, kind: LinkKind) => void;
  /** A click on a task's box, by where its "[" stands. */
  onBox: (at: number) => void;
  /** A click on a heading's ⋯, which first selects the heading. */
  onMenu: (anchor: HTMLElement) => void;
  /** A fold changed: a key, a click, the cycle, or a reveal. */
  onFolds: () => void;
  /** The cursor that a previous view of the buffer left, if any. */
  saved: Parameters<typeof createPoint>[0]["saved"];
  signal: AbortSignal;
}): NotesDocument {
  const { docEl, signal } = options;
  let shown: ShownFile | null = null;
  let rendered: Rendered | null = null;
  /** The cursor's blocks by their keys. */
  let blocks = new Map<string, HTMLElement>();
  /** The section of each heading, in the file's order. */
  let sections: HTMLElement[] = [];
  let selected: string | undefined;

  const visible = (el: Element) => el.checkVisibility();
  const blockList = () =>
    [...docEl.querySelectorAll<HTMLElement>(BLOCKS)].filter(visible);

  function selectBlock(block: HTMLElement | undefined): void {
    if (block?.dataset.key !== undefined) options.select(block.dataset.key);
  }

  const point = createPoint({
    view: options.root,
    blocks: BLOCKS,
    block: () =>
      selected === undefined ? null : (blocks.get(selected) ?? null),
    select: options.select,
    moveBlock: (direction) => {
      const list = blockList();
      const at = list.findIndex((b) => b.dataset.key === selected);
      selectBlock(list[at + (direction === "forward" ? 1 : -1)]);
    },
    selectEdge: (edge) => {
      const list = blockList();
      selectBlock(edge === "first" ? list[0] : list.at(-1));
    },
    part: () => "document",
    has: options.has,
    below: () => {},
    area: () => {
      const { top, bottom } = docEl.getBoundingClientRect();
      return { top, bottom, scroller: docEl };
    },
    hold: (action, follow = true) => {
      action();
      if (follow) point.follow();
    },
    saved: options.saved,
    copy: (text) => void copyToClipboard(text).then(() => echo("Copied")),
    echo: (text) => echo(text, false, signal),
    signal,
  });

  /** The selection's focus while it is in the document's text. */
  function focus(): { node: Node; offset: number } | null {
    const selection = document.getSelection();
    const node = selection?.focusNode;
    return node && rendered?.root.contains(node)
      ? { node, offset: selection.focusOffset }
      : null;
  }

  /** The cursor's place in the source, or null. */
  function cursorPos(): number | null {
    const at = focus();
    return at && rendered ? sourceOf(rendered, at.node, at.offset) : null;
  }

  /**
   * Puts the cursor at the place `pos` of the source, and opens the folds
   * that hide it, without a scroll or a change of the tree's selection, as
   * a new text of the file asks.
   */
  function putCursor(pos: number): void {
    const caret = rendered && caretOf(rendered, pos);
    if (!caret) return;
    reveal(caret.node);
    document.getSelection()?.collapse(caret.node, caret.offset);
  }

  /** The top of the box of the source's place `pos`, from the document's top. */
  function heightOf(pos: number): number | null {
    const caret = rendered && caretOf(rendered, pos);
    const top = caret && caretTop(caret.node, caret.offset);
    return top === null ? null : top - docEl.getBoundingClientRect().top;
  }

  function anchor(): Anchor | null {
    if (!rendered) return null;
    const box = docEl.getBoundingClientRect();
    const pos = cursorPos();
    const y = pos === null ? null : heightOf(pos);
    if (pos !== null && y !== null && y >= 0 && y < box.height)
      return { pos, y };
    // The text at the window's top.
    const at = document.caretPositionFromPoint(box.left + 40, box.top + 4);
    if (!at || !rendered.root.contains(at.offsetNode)) return null;
    const top = sourceOf(rendered, at.offsetNode, at.offset);
    const height = heightOf(top);
    return height === null ? null : { pos: top, y: height };
  }

  function toAnchor({ pos, y }: Anchor): void {
    const now = heightOf(pos);
    if (now !== null) docEl.scrollTop += now - y;
  }

  function show(file: ShownFile | null, message = ""): void {
    if (!file) {
      shown = null;
      rendered = null;
      blocks = new Map();
      sections = [];
      const p = document.createElement("p");
      p.className = "empty";
      p.textContent = message;
      docEl.replaceChildren(p);
      return;
    }
    const before = shown?.path === file.path ? shown : null;
    const kept = before && rendered && keptState(before.org.text, rendered);
    shown = file;
    rendered = renderFile(file.org);
    blocks = new Map();
    sections = [
      ...rendered.root.querySelectorAll<HTMLElement>(":scope .org-section"),
    ];
    for (const [n, section] of sections.entries()) {
      const key = file.keys[n];
      if (key === undefined) continue;
      section.dataset.key = key;
      blocks.set(key, section);
    }
    const top = rendered.root.querySelector<HTMLElement>(":scope > .org-text");
    if (top) {
      top.dataset.key = file.fileKey;
      blocks.set(file.fileKey, top);
    }
    docEl.replaceChildren(rendered.root);
    select(selected);
    if (kept) kept(file.org.text);
  }

  /**
   * What a new text of the file keeps of the rendered `old`: the cycle, the
   * folds, the cursor, and the line at the top, each by its place, moved
   * past the change. Returns what puts them back.
   */
  function keptState(text: string, old: Rendered) {
    const cycle = old.root.dataset.cycle ?? "all";
    const folds = [
      ...old.root.querySelectorAll<HTMLElement>(
        ".org-section:not([data-fold='open'])",
      ),
    ].map((s) => [Number(s.dataset.heading), s.dataset.fold as Fold] as const);
    const cursor = cursorPos();
    const top = anchor();
    return (next: string) => {
      const moved = movePlace(text, next);
      const root = rendered?.root;
      if (!root) return;
      if (cycle !== "all") setCycle(root, cycle as (typeof CYCLES)[number]);
      for (const [at, fold] of folds) {
        const section = root.querySelector<HTMLElement>(
          `.org-section[data-heading="${moved(at)}"]`,
        );
        if (section) setFold(section, fold);
      }
      if (cursor !== null) putCursor(moved(cursor));
      if (top) toAnchor({ pos: moved(top.pos), y: top.y });
    };
  }

  function select(key: string | undefined): void {
    blocks.get(selected ?? "")?.classList.remove("current");
    selected = key;
    blocks.get(key ?? "")?.classList.add("current");
  }

  /** The section of the heading at the cursor, or the selected one. */
  const section = () => {
    const block = blocks.get(selected ?? "");
    return block?.matches(".org-section") ? block : null;
  };

  /** The heading's place in the source, which its section names. */
  const headingAt = (section: HTMLElement) => Number(section.dataset.heading);

  /** Scrolls `line` to the window's top. */
  function lineToTop(line: Element): void {
    docEl.scrollTop +=
      line.getBoundingClientRect().top - docEl.getBoundingClientRect().top;
  }

  /**
   * Scrolls `line` into the window only when it is out of it, and then to
   * the window's middle, as Emacs does with a point that left the window.
   */
  function lineIntoView(line: Element): void {
    const box = line.getBoundingClientRect();
    const area = docEl.getBoundingClientRect();
    if (box.top >= area.top && box.bottom <= area.bottom) return;
    docEl.scrollTop += box.top - area.top - (area.height - box.height) / 2;
  }

  /** Puts the cursor at the start of a heading's line, and scrolls only when that line is out of view. */
  function toHeading(target: HTMLElement): void {
    const caret = rendered && caretOf(rendered, headingAt(target));
    if (!caret) return;
    reveal(caret.node);
    point.put([caret.node, caret.offset]);
    const line = target.querySelector(":scope > .org-h");
    if (line) lineIntoView(line);
  }

  /** The section of a heading of the shown file. */
  const sectionOf = (heading: Heading) => sections[heading.index] ?? null;

  function moveHeading(move: HeadingMove, count: number): boolean {
    if (!shown) return false;
    // Without the cursor in the text, the move starts at the selected heading.
    const here = section();
    const pos = cursorPos() ?? (here ? headingAt(here) : 0);
    const target = headingMove(shown.org, pos, move, count, (h) =>
      Boolean(
        sectionOf(h)?.querySelector(":scope > .org-h")?.checkVisibility(),
      ),
    );
    const el = target && sectionOf(target);
    if (el) toHeading(el);
    return Boolean(el);
  }

  function fold(): void {
    const target = section();
    if (!target) {
      echo("The cursor is in no heading", false, signal);
      return;
    }
    const children = [
      ...target.querySelectorAll<HTMLElement>(":scope > .org-section"),
    ];
    const now = target.dataset.fold;
    if (now === "open") setFold(target, "folded");
    else if (now === "folded" && children.length) {
      setFold(target, "children");
      for (const child of children) setFold(child, "folded");
    } else {
      setFold(target, "open");
      for (const inner of target.querySelectorAll<HTMLElement>(".org-section"))
        setFold(inner, "open");
    }
    const at = focus();
    const line = target.querySelector(":scope > .org-h");
    const caret = rendered && caretOf(rendered, headingAt(target));
    if (at && caret && line && !line.contains(at.node))
      point.put([caret.node, caret.offset]);
  }

  function cycle(): void {
    const root = rendered?.root;
    if (!root) return;
    const now = CYCLES.indexOf(
      (root.dataset.cycle ?? "all") as (typeof CYCLES)[number],
    );
    const next = CYCLES[(now + 1) % CYCLES.length] ?? "all";
    setCycle(root, next);
    echo(next[0]?.toUpperCase() + next.slice(1), false, signal);
    // A cursor that a fold hides goes to the line of the nearest heading that shows.
    const at = focus();
    if (!at || at.node.parentElement?.checkVisibility()) return;
    let target = at.node.parentElement?.closest<HTMLElement>(".org-section");
    while (
      target &&
      !target.querySelector(":scope > .org-h")?.checkVisibility()
    )
      target = target.parentElement?.closest<HTMLElement>(".org-section");
    if (target) toHeading(target);
  }

  function enter(): void {
    if (!blocks.has(selected ?? "")) {
      const { top } = docEl.getBoundingClientRect();
      const first =
        blockList().find((b) => b.getBoundingClientRect().bottom > top) ??
        blockList()[0];
      selectBlock(first);
    }
    point.restore();
  }

  function cursorLine(): number | null {
    const pos = cursorPos();
    return pos === null || !shown ? null : lineOf(shown.org.text, pos);
  }

  // The folds change in many places (org.ts's setFold, setCycle, and
  // reveal), so the change itself tells the page.
  const observer = new MutationObserver(() => options.onFolds());
  observer.observe(docEl, {
    subtree: true,
    attributeFilter: ["data-fold", "data-cycle"],
  });
  signal.addEventListener("abort", () => observer.disconnect());

  // A click: a fold mark folds, a link follows, a box ticks, ⋯ opens the
  // heading's menu, and else the tree selects the heading at the cursor.
  docEl.addEventListener(
    "click",
    (event) => {
      const target = event.target as Element;
      const holder = target.closest<HTMLElement>(".org-section");
      if (target.closest(".org-fold") && holder) {
        setFold(holder, holder.dataset.fold === "open" ? "folded" : "open");
        return;
      }
      const link = target.closest<HTMLElement>("a.org-link");
      if (link) {
        options.onLink(
          link.dataset.target ?? "",
          (link.dataset.kind ?? "other") as LinkKind,
        );
        return;
      }
      const box = target.closest<HTMLElement>(".org-box");
      if (box) {
        options.onBox(Number(box.dataset.at));
        return;
      }
      const actions = target.closest<HTMLElement>(".org-actions");
      if (actions && holder) {
        selectBlock(holder);
        options.onMenu(actions);
        return;
      }
      const at = focus();
      const block = at?.node.parentElement?.closest<HTMLElement>(BLOCKS);
      if (block) selectBlock(block);
    },
    { signal },
  );

  return {
    point,
    show,
    select,
    scrollTo(key) {
      const block = blocks.get(key);
      const line = block?.matches(".org-section")
        ? block.querySelector(":scope > .org-h")
        : null;
      if (!line) {
        docEl.scrollTop = 0;
        return;
      }
      reveal(line);
      lineToTop(line);
    },
    enter,
    moveHeading,
    goToHeading(start) {
      const heading = shown?.org.headings.find((h) => h.start === start);
      const el = heading && sectionOf(heading);
      if (el) toHeading(el);
    },
    fold,
    cycle,
    hiddenKeys: () =>
      new Set(
        [...blocks]
          .filter(([, block]) =>
            block.parentElement?.closest(".org-section[data-fold='folded']"),
          )
          .map(([key]) => key),
      ),
    linkAtCursor: () =>
      point.node()?.parentElement?.closest<HTMLElement>("a.org-link") ?? null,
    boxAtCursor: () =>
      focus()
        ?.node.parentElement?.closest(".org-li")
        ?.querySelector<HTMLElement>(":scope > .org-box") ?? null,
    cursorLine,
    cursorPos,
    anchor,
    toAnchor,
    putAt(cursor, at) {
      const caret =
        cursor === null ? null : rendered && caretOf(rendered, cursor);
      if (caret) {
        reveal(caret.node);
        point.put([caret.node, caret.offset]);
      }
      if (at) toAnchor(at);
    },
  };
}
