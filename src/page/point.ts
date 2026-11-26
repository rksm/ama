// The point: a cursor in the text of a conversation's blocks, without a text
// field (BRIEF.org, "The cursor in a block's text"). The point is the focus
// of the document's selection, and the mark its anchor, so the browser holds
// both, and Selection.modify moves them: it knows the lines as they wrap,
// the words, and what CSS hides. A view keeps only whether its point shows
// and whether the mark is active, and draws the cursor, since a browser
// draws none outside a text field.

import type { Commands, EDITING } from "./keys.ts";

type Direction = "forward" | "backward";

/** The room between the point and the edge of the reading area after a move scrolled, in pixels. */
const MARGIN = 40;

export interface Point {
  /**
   * The editing commands that act on the point while no text field has the
   * focus (KeyPage.point in keyboard.ts). C-n and C-p move by blocks until
   * the point shows.
   */
  commands: Record<string, () => unknown>;
  /** Whether the point shows in this view. */
  shown(): boolean;
  /** A step of cancel: turns the region off, or else hides the point. Returns whether there was either. */
  drop(): boolean;
  /**
   * After a move by blocks or a scroll by screens: a point that shows goes
   * to the selected block, or stays in it when it is in view.
   */
  follow(): void;
}

export function createPoint(options: {
  /** The view's root, which scrolls. */
  view: HTMLElement;
  /** The element whose children are the blocks. */
  container: HTMLElement;
  /** The selected block. */
  block: () => HTMLElement | null;
  /** Selects the block with this data-key, without a scroll. */
  select: (key: string) => void;
  /** Moves the selection by one block, for C-n and C-p without a point. */
  moveBlock: (direction: Direction) => void;
  /** The part of the window that shows the blocks, as getBoundingClientRect measures. */
  area: () => { top: number; bottom: number };
  /** Runs a key's move, after which the view stops following its bottom. */
  hold: (action: () => void) => void;
  copy: (text: string) => void;
  echo: (text: string) => void;
  signal: AbortSignal;
}): Point {
  const { view, container, signal } = options;
  /** Whether the point shows: from the first editing key until a cancel, or until the selection leaves the blocks. */
  let on = false;
  /** Whether the mark is active, so that a move selects from it, also while the selection is still empty. */
  let marked = false;

  // The cursor stands after the blocks' container, in its parent, so it
  // scrolls with the text and no render of the blocks removes it.
  const cursor = document.createElement("div");
  cursor.className = "point";
  cursor.hidden = true;
  container.after(cursor);

  /** The block that holds the node: the child of the container. */
  function blockOf(node: Node | null): HTMLElement | null {
    let at = node;
    while (at && at.parentNode !== container) at = at.parentNode;
    return at instanceof HTMLElement ? at : null;
  }

  /** The document's selection while its focus is in one of this view's blocks. */
  function inText(): Selection | null {
    const selection = document.getSelection();
    return selection && blockOf(selection.focusNode) ? selection : null;
  }

  const shown = () => on && inText() !== null;

  function show(to: boolean): void {
    on = to;
    if (!to) marked = false;
    // While the point shows, it skips the blocks' heads and buttons (conversation.css).
    view.classList.toggle("with-point", to);
  }

  /**
   * Where the character after a place in the text shows, or else the end of
   * the one before it. A browser gives an empty range at the start of a
   * wrapped line the end of the line before, so the character's own box
   * says the line.
   */
  function boxAt(node: Node, offset: number): DOMRect | null {
    const range = document.createRange();
    if (node instanceof Text && offset < node.length) {
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const [box] = range.getClientRects();
      if (box) return box;
    }
    if (node instanceof Text && offset > 0) {
      range.setStart(node, offset - 1);
      range.setEnd(node, offset);
      const box = [...range.getClientRects()].at(-1);
      if (box) return new DOMRect(box.right, box.top, 0, box.height);
    }
    range.setStart(node, offset);
    range.collapse(true);
    return range.getClientRects()[0] ?? null;
  }

  /** The point's box while it shows and its text is on the page. */
  function pointBox(): DOMRect | null {
    const selection = on ? inText() : null;
    return selection?.focusNode
      ? boxAt(selection.focusNode, selection.focusOffset)
      : null;
  }

  /** Puts the cursor where the point is, or hides it. */
  function draw(): void {
    const box = pointBox();
    cursor.hidden = box === null;
    if (!box) return;
    // An element measures from its offset parent only while it shows.
    const base = (cursor.offsetParent ?? view).getBoundingClientRect();
    cursor.style.left = `${box.left - base.left}px`;
    cursor.style.top = `${box.top - base.top}px`;
    cursor.style.height = `${box.height}px`;
    cursor.style.setProperty("--char", `${box.width}px`);
  }

  /**
   * Puts the point into the block: at the start of its text, or at the
   * first line in view when the text starts above the reading area. Returns
   * whether the block has text.
   */
  function place(block: HTMLElement): boolean {
    const text =
      block.querySelector<HTMLElement>(":scope > .markdown") ?? block;
    const selection = document.getSelection();
    const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    let first = walker.nextNode();
    while (first && !first.nodeValue?.trim()) first = walker.nextNode();
    if (!selection || !first) return false;
    selection.collapse(first, 0);
    marked = false;
    const { top } = options.area();
    const box = text.getBoundingClientRect();
    if (box.top >= top || box.bottom <= top) return true;
    const at = document.caretPositionFromPoint(box.left + 1, top + MARGIN / 2);
    if (!at || !text.contains(at.offsetNode)) return true;
    selection.collapse(at.offsetNode, at.offset);
    // A line that the area's top cuts gives way to the next one.
    if ((boxAt(at.offsetNode, at.offset)?.top ?? top) < top)
      selection.modify("move", "forward", "line");
    return true;
  }

  /**
   * The selection with the point showing, for an editing key. Where the key
   * had to put the point first, into the selected block, it returns null:
   * that key only shows the point. A click into the block's text put it
   * there before.
   */
  function start(): Selection | null {
    const block = options.block();
    const selection = inText();
    const there = selection && blockOf(selection.focusNode) === block;
    if (!block) options.echo("No block selected");
    else if (!there && !place(block)) options.echo("This block has no text");
    else show(true);
    settle();
    return on && there ? selection : null;
  }

  /** After a move: selects the point's block, draws the cursor, and scrolls it into the reading area. */
  function settle(): void {
    const key = blockOf(inText()?.focusNode ?? null)?.dataset.key;
    if (on && key !== undefined) options.select(key);
    const box = pointBox();
    const { top, bottom } = options.area();
    if (box && box.top < top + MARGIN) view.scrollTop += box.top - top - MARGIN;
    else if (box && box.bottom > bottom - MARGIN)
      view.scrollTop += box.bottom - bottom + MARGIN;
    draw();
  }

  /** Moves the point, and with an active mark or selected text selects up to it. The point stays inside the blocks. */
  function move(direction: Direction, by: string): void {
    const selection = start();
    if (!selection) return;
    const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
    const extend = marked || !selection.isCollapsed;
    selection.modify(extend ? "extend" : "move", direction, by);
    if (!inText() && anchorNode && focusNode)
      selection.setBaseAndExtent(
        anchorNode,
        anchorOffset,
        focusNode,
        focusOffset,
      );
    settle();
  }

  const line = (direction: Direction) =>
    shown() ? move(direction, "line") : options.moveBlock(direction);

  const commands = {
    "forward-char": () => move("forward", "character"),
    "backward-char": () => move("backward", "character"),
    "forward-word": () => move("forward", "word"),
    "backward-word": () => move("backward", "word"),
    "beginning-of-line": () => move("backward", "lineboundary"),
    "end-of-line": () => move("forward", "lineboundary"),
    "next-line": () => line("forward"),
    "previous-line": () => line("backward"),
    // The mark is the selection's anchor, so an empty selection has the mark
    // at the point. Pressed again there, it turns the region off, as in Emacs.
    "set-mark-command": () => {
      const first = !shown();
      if (first) start();
      const selection = inText();
      if (!on || !selection?.focusNode) return;
      if (marked && selection.isCollapsed && !first) {
        marked = false;
        return options.echo("Mark deactivated");
      }
      selection.collapse(selection.focusNode, selection.focusOffset);
      marked = true;
      options.echo("Mark set");
    },
    "exchange-point-and-mark": () => {
      const selection = shown() ? inText() : null;
      const { anchorNode, anchorOffset, focusNode, focusOffset } =
        selection ?? {};
      if (!selection || selection.isCollapsed || !anchorNode || !focusNode)
        return options.echo("No region to turn around");
      selection.setBaseAndExtent(
        focusNode,
        focusOffset ?? 0,
        anchorNode,
        anchorOffset ?? 0,
      );
      marked = true;
      settle();
    },
    // Also text that the mouse selected, without a point.
    "kill-ring-save": () => {
      const selection = inText();
      const text = selection ? String(selection) : "";
      if (!selection?.focusNode || !text)
        return options.echo("No text selected");
      options.copy(text);
      selection.collapse(selection.focusNode, selection.focusOffset);
      marked = false;
    },
  } satisfies Partial<Record<Commands<[typeof EDITING]>, () => void>>;

  // Every change of the selection, also by a click: the cursor follows the
  // point, and a point that left the blocks, as when its block's node went
  // or the prompt box took the selection, no longer shows.
  document.addEventListener(
    "selectionchange",
    () => {
      if (on && !inText()) show(false);
      draw();
    },
    { signal },
  );
  // A click turns the region off, as in a text field.
  container.addEventListener("pointerdown", () => (marked = false), { signal });
  // The text moves under the point when the blocks change or wrap anew.
  const moved = new ResizeObserver(draw);
  moved.observe(container);
  signal.addEventListener("abort", () => moved.disconnect());

  return {
    commands: Object.fromEntries(
      Object.entries(commands).map(([name, run]) => [
        name,
        () => options.hold(run),
      ]),
    ),
    shown,
    drop() {
      const selection = shown() ? inText() : null;
      if (!selection?.focusNode) return false;
      if (marked || !selection.isCollapsed) {
        selection.collapse(selection.focusNode, selection.focusOffset);
        marked = false;
      } else {
        show(false);
        selection.removeAllRanges();
      }
      draw();
      return true;
    },
    follow() {
      if (!on) return;
      const block = options.block();
      const box = pointBox();
      const { top, bottom } = options.area();
      const inView = box && box.top >= top && box.bottom <= bottom;
      const there = block === blockOf(inText()?.focusNode ?? null);
      if (block && !(there && inView) && !place(block)) show(false);
      draw();
    },
  };
}
