// The point: a cursor in the text of a conversation's blocks, without a text
// field (BRIEF.org, "The cursor in a block's text"). The point is the focus
// of the document's selection, and the mark its anchor, so the browser holds
// both, and Selection.modify moves them: it knows the lines as they wrap,
// the words, and what CSS hides. The point is always there while the list
// has the keys, in the selected block's text, as in a read-only buffer of
// Emacs: a view puts it back when the selection went elsewhere (restore),
// keeps whether the mark is active, and draws the cursor, since a browser
// draws none outside a text field.

import { popAvy } from "./avy-ui.ts";
import {
  type CursorText,
  EDGE,
  expandRegion,
  type Region,
  sentenceEnd,
  sentenceStart,
} from "./keyboard.ts";
import type { Commands, EDITING } from "./keys.ts";

type Direction = "forward" | "backward";
/** A place in the text: a text node and an offset in it. */
type Place = [node: Text, offset: number];

/** Emacs's mark-ring-max. */
const MARK_RING = 16;

/** The room between the point and the edge of the reading area after a move scrolled, in pixels. */
const MARGIN = 40;

export interface Point {
  /**
   * The editing commands that act on the point while no text field has the
   * focus (KeyPage.point in keyboard.ts). A plain forward move that had
   * nowhere to go, at the end of the last text, returns EDGE: it goes on in
   * the prompt box, which stands below the blocks as a shell's prompt below
   * its output.
   */
  commands: Record<string, (arg?: boolean) => unknown>;
  /** The text of all blocks, with the point as its cursor, for avy (avy-ui.ts). */
  text(): CursorText;
  /**
   * The text node at the point, for RET on a link. Null while the point only
   * rests where a move by blocks or the page put it: a block that starts
   * with a link would else take every RET from the prompt box.
   */
  node(): Node | null;
  /** A step of cancel: turns the region off. Returns whether there was one. */
  drop(): boolean;
  /**
   * After a move by blocks or a scroll by screens: the point goes to the
   * selected block, or stays in it when it is in view.
   */
  follow(): void;
  /**
   * Puts the point back into the selected block when the keys are here and
   * it is not there: after a render, which can build its block again or
   * select another one, and when the keys come back to the list. It goes
   * where it last was in that block, or else to the block's start. Selected
   * text stays, also elsewhere on the page, and so does the view's scroll.
   */
  restore(): void;
  /**
   * Puts the point at the start or the end of the selected block's text and
   * brings it into view, or with an active mark selects up to there. Returns
   * whether that moved it.
   */
  toEdge(direction: Direction): boolean;
  /**
   * A backward move from the start of the prompt box, or C-p on its first
   * line: the point goes to the end of the last block's text, or for C-p to
   * its last line, and a move by more than a character goes on from there.
   * M-< goes to the start of the first block.
   */
  fromPanel(command: string): void;
  /**
   * TAB and S-TAB away from a fold, as in an Emacs help buffer: puts the
   * point at the start of the next or previous link after the point, or
   * after the selected block's start, and selects the link's block. Returns
   * whether there was one.
   */
  toLink(direction: Direction): boolean;
}

export function createPoint(options: {
  /** The view's root, which scrolls. */
  view: HTMLElement;
  /** The CSS selector of the blocks in the view, in the order of the page. */
  blocks: string;
  /** The selected block. */
  block: () => HTMLElement | null;
  /** Selects the block with this data-key, without a scroll. */
  select: (key: string) => void;
  /** Moves the selection by one block, for C-n and C-p in a block without text. */
  moveBlock: (direction: Direction) => void;
  /** Selects the first block, or the last one. */
  selectEdge: (edge: "first" | "last") => void;
  /** A move went on below the last text (EDGE), into the prompt box: the view goes to the bottom and follows it again. */
  below: () => void;
  /**
   * The part of the window that shows the block, as getBoundingClientRect
   * measures, and the element that scrolls it: the view's reading area, or
   * the box of a block that scrolls in a box of its own.
   */
  area: (block: HTMLElement | null) => {
    top: number;
    bottom: number;
    scroller: HTMLElement;
  };
  /** Runs a key's move, after which the view stops following its bottom. With `follow` false, the point stays as `action` left it. */
  hold: (action: () => void, follow?: boolean) => void;
  copy: (text: string) => void;
  echo: (text: string) => void;
  signal: AbortSignal;
}): Point {
  const { view, signal } = options;
  /** Whether the mark is active, so that a move selects from it, also while the selection is still empty. */
  let marked = false;
  /**
   * The marks, newest first, which C-u C-SPC goes back through, as a text
   * field's mark ring: where C-SPC set the mark, and where a search or an
   * avy pick started. A mark whose node the page built again drops out.
   */
  let marks: Place[] = [];
  /** Where the point last was in this view's text, which it comes back to when the keys do. */
  let last: Place | null = null;
  /** Where `place` last put the point. There it only rests, and RET follows no link (node). */
  let resting: Place | null = null;
  /** Whether a pointer is down in the blocks: the mouse sets the point then, and no render takes it. */
  let pressed = false;
  /**
   * The last C-l on a match or the cursor: the scrolled box, the selection
   * ends, the scroll position it left, and the step (0 center, 1 top, 2
   * bottom). Any move or scroll in between starts the cycle at the center.
   */
  let recentered:
    | {
        scroller: HTMLElement;
        anchorNode: Node | null;
        anchorOffset: number;
        focusNode: Node | null;
        focusOffset: number;
        scrollTop: number;
        step: number;
      }
    | undefined;

  // The cursor stands in the positioned element around the point's block,
  // so it scrolls with the text (draw).
  const cursor = document.createElement("div");
  cursor.className = "point";
  cursor.hidden = true;
  /** Draws the cursor again when the text that holds it changes or wraps anew. */
  const moved = new ResizeObserver(() => draw());

  /** The block that holds the node. */
  function blockOf(node: Node | null): HTMLElement | null {
    const element = node instanceof Element ? node : node?.parentElement;
    const block = element?.closest<HTMLElement>(options.blocks);
    return block && view.contains(block) ? block : null;
  }

  /** The blocks, in the order of the page. */
  const allBlocks = () => [
    ...view.querySelectorAll<HTMLElement>(options.blocks),
  ];

  /** The area that shows the block of a node (options.area). */
  const areaOf = (node: Node | null) => options.area(blockOf(node));

  /** The document's selection while its focus is in one of this view's blocks. */
  function inText(): Selection | null {
    const selection = document.getSelection();
    return selection && blockOf(selection.focusNode) ? selection : null;
  }

  /** Whether the list has the keys: not the panel, a text field, or another window. */
  const here = () =>
    !view.classList.contains("keys-elsewhere") &&
    !view.closest(".window:not(.active)");

  // ---------------------------------------------------------------------------
  // The text as the page shows it

  /** Whether the page shows the text node as text of the conversation: not hidden, as in a folded block, and no head or button. */
  function rendered(node: Node): boolean {
    const parent = node.parentElement;
    return (
      !!parent && parent.checkVisibility() && !parent.closest(".head, button")
    );
  }

  /** The texts with words after or before a node, in the order of the page. */
  function* texts(from: Node, direction: Direction): Generator<Text> {
    const walker = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
    walker.currentNode = from;
    const step = () =>
      direction === "forward" ? walker.nextNode() : walker.previousNode();
    for (let node = step(); node; node = step())
      if (node.nodeValue?.trim() && rendered(node) && blockOf(node))
        yield node as Text;
  }

  /** The paragraph of a node: the nearest element around it that is no part of a line, such as a p, an li, or a pre. */
  function paragraphOf(node: Node): Element | null {
    let at = node.parentElement;
    while (at && at !== view && getComputedStyle(at).display === "inline")
      at = at.parentElement;
    return at;
  }

  /** The end of a text's words, or with "backward" their start. */
  const edgeOf = (text: Text, direction: Direction): Place => [
    text,
    direction === "forward"
      ? text.data.trimEnd().length
      : text.length - text.data.trimStart().length,
  ];

  /**
   * From a node: the last text of its paragraph in a direction, and the
   * first text of the next paragraph that way.
   */
  function reach(
    node: Node,
    direction: Direction,
  ): { last: Text | null; next: Text | null } {
    const here = paragraphOf(node);
    let last = node instanceof Text && node.data.trim() ? node : null;
    for (const text of texts(node, direction)) {
      if (paragraphOf(text) !== here) return { last, next: text };
      last = text;
    }
    return { last, next: null };
  }

  /**
   * Where a move by paragraphs goes: to the end of the paragraph, or its
   * start, and from there to that of the next one, as in Emacs.
   */
  function paragraphEdge(
    node: Node,
    offset: number,
    direction: Direction,
  ): Place | null {
    const { last, next } = reach(node, direction);
    const edge = last && edgeOf(last, direction);
    const past =
      direction === "forward"
        ? offset >= (edge?.[1] ?? 0)
        : offset <= (edge?.[1] ?? 0);
    if (edge && !(node === last && past)) return edge;
    const beyond = next && (reach(next, direction).last ?? next);
    return beyond && edgeOf(beyond, direction);
  }

  /**
   * Texts in the order of the page as one string, as it reads, with a
   * blank line between paragraphs, so that the moves and units of a text
   * field (keyboard.ts) find their way in it. White space between
   * paragraphs drops out. Places map to indexes into it and back.
   */
  function readText(texts: Iterable<Text>) {
    const nodes: { node: Text; start: number }[] = [];
    let value = "";
    let last: Element | null = null;
    for (const node of texts) {
      const paragraph = paragraphOf(node);
      if (paragraph !== last && !node.data.trim()) continue;
      if (value && paragraph !== last) value += "\n\n";
      last = paragraph;
      nodes.push({ node, start: value.length });
      value += node.data.replace(/\s/g, " ");
    }
    return {
      value,
      /** The index of a place, if it is in these texts. */
      indexOf: (node: Node, offset: number) => {
        const found = nodes.find((n) => n.node === node);
        return found && found.start + offset;
      },
      /** The place of an index. An end stays in the text that it ends. */
      placeOf: (index: number, end: boolean): Place | null => {
        const found = nodes.findLast(({ start }) =>
          end ? start < index : start <= index,
        );
        if (!found) return null;
        const offset = Math.min(index - found.start, found.node.length);
        return [found.node, Math.max(0, offset)];
      },
    };
  }

  /** The rendered texts under a node. */
  function* textsIn(root: Node): Generator<Text> {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let at = walker.nextNode(); at; at = walker.nextNode())
      if (rendered(at)) yield at as Text;
  }

  /** The text of a node's paragraph and of the next paragraph in a direction, for the moves by sentences. */
  function twoParagraphs(node: Text, direction: Direction) {
    const next = reach(node, direction).next;
    const paragraphs = [paragraphOf(node), next && paragraphOf(next)];
    if (direction === "backward") paragraphs.reverse();
    return readText(
      paragraphs.flatMap((paragraph) =>
        paragraph
          ? [...textsIn(paragraph)].filter((t) => paragraphOf(t) === paragraph)
          : [],
      ),
    );
  }

  // ---------------------------------------------------------------------------
  // The cursor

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
    // A text's end is also the start of the next text. Where a line wraps
    // before a link or code, Chrome puts the place at the end of the text
    // before it, whose last space hangs at the end of the line above. So
    // the next character of the paragraph says the line here too.
    if (node instanceof Text) {
      const [next] = texts(node, "forward");
      if (next && paragraphOf(next) === paragraphOf(node)) {
        range.setStart(next, 0);
        range.setEnd(next, 1);
        const [box] = range.getClientRects();
        if (box) return box;
      }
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

  /** The box of the selection's focus in this view's text, which is the point. */
  function focusBox(): DOMRect | null {
    const selection = inText();
    return selection?.focusNode
      ? boxAt(selection.focusNode, selection.focusOffset)
      : null;
  }

  /** The box of the current match (a non-empty selection), or else the point. */
  function matchBox(): DOMRect | null {
    const selection = inText();
    if (!selection) return null;
    if (!selection.isCollapsed && selection.rangeCount > 0) {
      const box = selection.getRangeAt(0).getBoundingClientRect();
      if (box.height > 0) return box;
    }
    return focusBox();
  }

  /**
   * Scrolls the current match's or cursor's line to the center, top, or bottom
   * of its reading area in turn, as C-l does in Emacs.
   */
  function recenter(): void {
    const selection = inText();
    const box = matchBox();
    const block = blockOf(selection?.focusNode ?? null);
    if (!selection || !box || !block) return;
    const { top, bottom, scroller } = options.area(block);
    const last = recentered;
    const same =
      last?.scroller === scroller &&
      last.anchorNode === selection.anchorNode &&
      last.anchorOffset === selection.anchorOffset &&
      last.focusNode === selection.focusNode &&
      last.focusOffset === selection.focusOffset &&
      last.scrollTop === scroller.scrollTop;
    const step = same ? (last.step + 1) % 3 : 0;
    const margin = Math.min(
      MARGIN,
      Math.max(0, (bottom - top - box.height) / 2),
    );
    const delta = [
      (box.top + box.bottom - top - bottom) / 2,
      box.top - (top + margin),
      box.bottom - (bottom - margin),
    ][step] as number;
    options.hold(() => {
      scroller.scrollTop += delta;
      draw();
    }, false);
    recentered = {
      scroller,
      anchorNode: selection.anchorNode,
      anchorOffset: selection.anchorOffset,
      focusNode: selection.focusNode,
      focusOffset: selection.focusOffset,
      scrollTop: scroller.scrollTop,
      step,
    };
  }

  /** Puts the cursor where the point is, or hides it, and keeps the point's place for the time after the selection left the blocks, as when the prompt box took it. */
  function draw(): void {
    const { focusNode, focusOffset } = inText() ?? {};
    if (focusNode instanceof Text) last = [focusNode, focusOffset ?? 0];
    const box = focusBox();
    cursor.hidden = box === null;
    if (!box) return;
    const block = blockOf(focusNode ?? null);
    const host = block?.offsetParent;
    if (host && cursor.parentElement !== host) host.append(cursor);
    // The text moves under the point when its blocks change or wrap anew.
    if (block?.parentElement) moved.observe(block.parentElement);
    // An element measures from its offset parent only while it shows.
    const base = (cursor.offsetParent ?? view).getBoundingClientRect();
    cursor.style.left = `${box.left - base.left}px`;
    cursor.style.top = `${box.top - base.top}px`;
    cursor.style.height = `${box.height}px`;
    cursor.style.setProperty("--char", `${box.width}px`);
  }

  /** After the selection's focus moved: selects its block, scrolls it into the reading area, and draws the cursor. */
  function settle(): void {
    recentered = undefined;
    const block = blockOf(inText()?.focusNode ?? null);
    const key = block?.dataset.key;
    if (key !== undefined) options.select(key);
    const box = focusBox();
    const { top, bottom, scroller } = options.area(block);
    if (box && box.top < top + MARGIN)
      scroller.scrollTop += box.top - top - MARGIN;
    else if (box && box.bottom > bottom - MARGIN)
      scroller.scrollTop += box.bottom - bottom + MARGIN;
    draw();
  }

  /** The element with a block's text. */
  const textOf = (block: HTMLElement) =>
    block.querySelector<HTMLElement>(":scope > .markdown") ?? block;

  /**
   * Puts the selection's focus into the block: at the start of its text, or
   * at the first line in view when the text starts above the reading area.
   * Returns whether the block has text.
   */
  function place(block: HTMLElement): boolean {
    const placed = placeIn(block);
    const selection = inText();
    const { focusNode, focusOffset } = selection ?? {};
    resting =
      placed && focusNode instanceof Text
        ? [focusNode, focusOffset ?? 0]
        : null;
    // A block without text, as a folded run, has no point: none shows in another block meanwhile.
    if (!placed && selection?.isCollapsed) selection.removeAllRanges();
    return placed;
  }

  function placeIn(block: HTMLElement): boolean {
    const text = textOf(block);
    const selection = document.getSelection();
    const [first] = texts(text, "forward");
    if (!selection || !first || !text.contains(first)) return false;
    selection.collapse(...edgeOf(first, "backward"));
    marked = false;
    const { top } = options.area(block);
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
   * A scroll by the wheel leaves the point behind, out of view. Its next key
   * then starts in the first block with text in view, as Emacs keeps the
   * point in its window. A region keeps its ends.
   */
  function comeAlong(): void {
    const box = focusBox();
    const { top, bottom } = areaOf(inText()?.focusNode ?? null);
    const collapsed = !marked && inText()?.isCollapsed;
    if (!box || !collapsed || (box.bottom > top && box.top < bottom)) return;
    for (const block of allBlocks()) {
      if (block.dataset.key === undefined) continue;
      const { top, bottom } = options.area(block);
      const text = textOf(block).getBoundingClientRect();
      if (text.bottom <= top + MARGIN || text.top >= bottom) continue;
      options.select(block.dataset.key);
      if (place(block)) return;
    }
  }

  /**
   * The selection with its focus in the selected block, where a key or a
   * search starts. `fresh` says that it had to go there first: a click into
   * the block's text put it there before.
   */
  function there(): { selection: Selection; fresh: boolean } | null {
    comeAlong();
    const block = options.block();
    const fresh = !block || blockOf(inText()?.focusNode ?? null) !== block;
    if (!block) options.echo("No block selected");
    else if (fresh && !place(block)) options.echo("This block has no text");
    const selection = inText();
    return selection && blockOf(selection.focusNode) === block
      ? { selection, fresh }
      : null;
  }

  /** The point for an editing key, in the selected block and in view. */
  function enter(): { selection: Selection; fresh: boolean } | null {
    const at = there();
    if (at) settle();
    return at;
  }

  /** Puts the point at a place, and with an active mark or selected text selects up to it. */
  function goTo(selection: Selection, [node, offset]: Place): void {
    if (marked || !selection.isCollapsed) selection.extend(node, offset);
    else selection.collapse(node, offset);
  }

  /**
   * A move of the point. A key that finds the point elsewhere, as after a
   * click outside the blocks, only puts it into the selected block. The
   * point stays inside the blocks. Returns whether a plain move, without
   * a region, had nowhere to go.
   */
  function move(step: (selection: Selection) => void): boolean {
    const at = enter();
    if (!at || at.fresh) return false;
    const { selection } = at;
    const plain = !marked && selection.isCollapsed;
    const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
    step(selection);
    if (!inText() && anchorNode && focusNode)
      selection.setBaseAndExtent(
        anchorNode,
        anchorOffset,
        focusNode,
        focusOffset,
      );
    settle();
    return (
      plain &&
      selection.focusNode === focusNode &&
      selection.focusOffset === focusOffset
    );
  }

  /** A forward move: at the end of the last text it goes on in the prompt box (EDGE). */
  const onward = (stuck: boolean) => (stuck ? EDGE : undefined);

  const pushMark = (place: Place) =>
    (marks = [place, ...marks].slice(0, MARK_RING + 1));

  /** C-u C-SPC: the point goes to the newest mark, which goes to the ring's end. */
  function popMark(): void {
    marks = marks.filter(([node]) => view.contains(node));
    const [mark, ...ring] = marks;
    const selection = document.getSelection();
    if (!mark || !selection) {
      options.echo("No mark set");
      return;
    }
    marks = [...ring, mark];
    const [node, offset] = mark;
    selection.collapse(node, Math.min(offset, node.length));
    marked = false;
    settle();
  }

  /** A move that the browser knows (Selection.modify). */
  const modify = (direction: Direction, by: string) =>
    move((selection) => {
      const extend = marked || !selection.isCollapsed;
      selection.modify(extend ? "extend" : "move", direction, by);
    });

  /**
   * After the browser's move by a line from `old`, which showed at `from`:
   * Chrome 155 lands on a fold's summary as an element, not in its text, and
   * from a summary's text it moves up nowhere. A move that did not land in
   * the conversation's text, or did not move, goes on to the nearest text
   * that way on another line, at its old column where that line is in view.
   * A move that left the blocks goes there too.
   */
  function otherLine(
    selection: Selection,
    old: [Node, number],
    from: DOMRect,
    direction: Direction,
  ): void {
    const { focusNode, focusOffset } = selection;
    const landed =
      focusNode instanceof Text && rendered(focusNode) && !!blockOf(focusNode);
    if (landed && !(focusNode === old[0] && focusOffset === old[1])) return;
    const up = direction === "backward";
    for (const text of texts(old[0], direction)) {
      const edge = edgeOf(text, up ? "forward" : "backward");
      const box = boxAt(...edge);
      if (!box || (up ? box.bottom > from.top + 1 : box.top < from.bottom - 1))
        continue;
      const at = document.caretPositionFromPoint(
        from.left,
        box.top + box.height / 2,
      );
      const node = at?.offsetNode;
      const column =
        at && node instanceof Text && blockOf(node) && rendered(node)
          ? boxAt(node, at.offset)
          : null;
      const sameLine = column && Math.abs(column.top - box.top) < 3;
      goTo(selection, sameLine ? [node as Text, at?.offset ?? 0] : edge);
      return;
    }
    // No other line that way: the point stays.
    goTo(selection, old as Place);
  }

  /**
   * A move by a line. Chrome 155 jumps over a code block when it moves up
   * to it from below: a pre scrolls sideways, and its lines are no lines
   * for that move. So after the browser's move, the page looks for a line
   * of text between the old place and the new one, and goes there.
   */
  function lineStep(selection: Selection, direction: Direction): void {
    const from = focusBox();
    const { focusNode, focusOffset } = selection;
    const extend = marked || !selection.isCollapsed;
    selection.modify(extend ? "extend" : "move", direction, "line");
    if (!from) return;
    // Also a move that left the blocks' text, as into the text between the
    // conversation's blocks and the side chat's below them.
    if (focusNode)
      otherLine(selection, [focusNode, focusOffset], from, direction);
    if (!inText()) return;
    // The scroll brings the room between the two places into view.
    const before = view.scrollTop;
    settle();
    const to = focusBox();
    if (!to) return;
    const scrolled = view.scrollTop - before;
    const up = direction === "backward";
    const [start, end] = up
      ? [from.top - scrolled - 2, to.bottom + 2]
      : [from.bottom - scrolled + 2, to.top - 2];
    const { top, bottom } = areaOf(selection.focusNode);
    for (let y = start; up ? y > end : y < end; y += up ? -4 : 4) {
      if (y < top || y > bottom) continue;
      const at = document.caretPositionFromPoint(from.left, y);
      const node = at?.offsetNode;
      if (!at || !(node instanceof Text) || !blockOf(node) || !rendered(node))
        continue;
      const box = boxAt(node, at.offset);
      const between =
        box &&
        (up
          ? box.bottom <= start + 3 && box.top >= end - 3
          : box.top >= start - 3 && box.bottom <= end + 3);
      if (!between) continue;
      // A hit beside the line gives the line's end, so its middle says the column.
      const middle = box.top + box.height / 2;
      const there = document.caretPositionFromPoint(from.left, middle);
      const exact = there?.offsetNode instanceof Text ? there : at;
      goTo(selection, [exact.offsetNode as Text, exact.offset]);
      return;
    }
  }

  /**
   * C-n and C-p. Below the last line of text, C-n goes on into the prompt
   * box (EDGE), as the box's C-p comes back from its first line (fromPanel).
   */
  function line(direction: Direction): unknown {
    const down = direction === "forward";
    comeAlong();
    // A block without text, as a folded run, has no line: the move goes by blocks.
    if (!blockEnds()) {
      const block = options.block();
      options.moveBlock(direction);
      return onward(down && options.block() === block);
    }
    const { focusNode, focusOffset, isCollapsed } = inText() ?? {};
    // Only a plain move from inside the last block with text can leave the blocks.
    const ends = blockEnds();
    const [after] = ends ? texts(ends.last, "forward") : [];
    const leaves =
      down &&
      !marked &&
      isCollapsed === true &&
      after === undefined &&
      blockOf(focusNode ?? null) === options.block();
    const from = focusBox();
    const scrolled = view.scrollTop;
    move((selection) => lineStep(selection, direction));
    const to = focusBox();
    // The move scrolls, so the two boxes compare in the text's own place.
    const lower =
      to && from && to.top + view.scrollTop - scrolled > from.top + 1;
    if (!leaves || !focusNode || lower) return undefined;
    // No line below: the browser went to the line's end, or stayed.
    document.getSelection()?.collapse(focusNode, focusOffset);
    return EDGE;
  }

  // Firefox knows no move by paragraphs, so the page finds them itself.
  const paragraph = (direction: Direction) =>
    move((selection) => {
      const { focusNode, focusOffset } = selection;
      const to = focusNode && paragraphEdge(focusNode, focusOffset, direction);
      if (to) goTo(selection, to);
    });

  // As in a text field, the moves go on into the next or the previous
  // paragraph, also of another block.
  const sentence = (direction: Direction) =>
    move((selection) => {
      const { focusNode, focusOffset } = selection;
      if (!(focusNode instanceof Text)) return;
      const text = twoParagraphs(focusNode, direction);
      const index = text.indexOf(focusNode, focusOffset);
      if (index === undefined) return;
      const forward = direction === "forward";
      const to = forward
        ? sentenceEnd(text.value, index)
        : sentenceStart(text.value, index);
      const there = text.placeOf(to, forward);
      if (there) goTo(selection, there);
    });

  /**
   * The last expand of the selection: the block's text then, the region it
   * selected, and the selections before, newest last. It counts only while
   * the block shows that text and that selection, so a move starts afresh.
   */
  let expanded: { value: string; region: Region; history: Region[] } | null =
    null;

  /** The selected block's text, and the selection as a region of it. */
  function selectedRegion() {
    const selection = enter()?.selection;
    const block = blockOf(selection?.focusNode ?? null);
    if (!selection || !block) return null;
    const text = readText(textsIn(textOf(block)));
    const range = selection.getRangeAt(0);
    const start = text.indexOf(range.startContainer, range.startOffset);
    const end = text.indexOf(range.endContainer, range.endOffset);
    if (start === undefined || end === undefined) return null;
    const last =
      expanded?.value === text.value &&
      expanded.region[0] === start &&
      expanded.region[1] === end
        ? expanded
        : null;
    return { selection, text, region: [start, end] as Region, last };
  }

  /** Selects a region with the point at its start and the mark at its end, as expand-region leaves it. */
  function selectRegion(
    selection: Selection,
    text: ReturnType<typeof readText>,
    [start, end]: Region,
  ): void {
    const from = text.placeOf(start, false);
    const to = text.placeOf(end, true);
    if (!from || !to) return;
    selection.setBaseAndExtent(...to, ...from);
    marked = start !== end;
    settle();
  }

  /** The first and the last text of the selected block. */
  function blockEnds(): { first: Text; last: Text } | null {
    const block = options.block();
    const text = block && textOf(block);
    let first: Text | undefined;
    let last: Text | undefined;
    for (const node of text ? texts(text, "forward") : []) {
      if (!text?.contains(node)) break;
      first ??= node;
      last = node;
    }
    return first && last ? { first, last } : null;
  }

  // C-Home and C-End.
  const blockEdge = (direction: Direction) =>
    move((selection) => {
      const ends = blockEnds();
      const text = direction === "backward" ? ends?.first : ends?.last;
      if (text) goTo(selection, edgeOf(text, direction));
    });

  /**
   * A select command, as in a text field: it selects from the point, or
   * with selected text keeps its start and adds after its end. The mark
   * goes to the start, so the moves after it go on selecting.
   */
  function select(
    first: (selection: Selection) => void,
    more: (selection: Selection) => void,
  ): void {
    const selection = enter()?.selection;
    if (!selection) return;
    if (selection.isCollapsed) first(selection);
    else {
      const range = selection.getRangeAt(0);
      selection.setBaseAndExtent(
        range.startContainer,
        range.startOffset,
        range.endContainer,
        range.endOffset,
      );
      more(selection);
    }
    marked = true;
    settle();
  }

  /** Selects from the start of the paragraph of `from` to the end of the paragraph of `to`. */
  function selectParagraphs(selection: Selection, from: Node, to: Node): void {
    const start = reach(from, "backward").last;
    const end = reach(to, "forward").last;
    if (start && end)
      selection.setBaseAndExtent(
        ...edgeOf(start, "backward"),
        ...edgeOf(end, "forward"),
      );
  }

  // ---------------------------------------------------------------------------
  // The search (startIsearch in keyboard.ts)

  /**
   * The text of all blocks as the page shows it, for a search or avy: each
   * white space outside of code is a space, and a space parts the blocks. Its cursor is the
   * point, or without one the place where the point would show.
   */
  function searchText(): CursorText {
    // The selection goes into the selected block only while the keys are
    // here: a text field that has them keeps its own selection.
    if (here() && !inText()) there();
    const nodes: { node: Text; start: number }[] = [];
    /** Each block's texts, as places in `nodes`. */
    const blocks: { block: Element; from: number; to: number }[] = [];
    let value = "";
    const probe = document.createRange();
    for (const block of allBlocks()) {
      const from = nodes.length;
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!rendered(node)) continue;
        // Code keeps its line breaks, which part its lines (lineAt).
        const { data } = node as Text;
        const pre = !!node.parentElement?.closest("pre");
        if (!pre && !data.trim()) {
          probe.selectNodeContents(node);
          if (!probe.getClientRects().length) {
            value += " ";
            continue;
          }
        }
        nodes.push({ node: node as Text, start: value.length });
        value += pre ? data : data.replace(/\s/g, " ");
      }
      blocks.push({ block, from, to: nodes.length });
      value += " ";
    }
    /** The place of an index. An end stays in the text that it ends. */
    const placeOf = (index: number, end = false): Place | null => {
      const found = nodes.findLast(({ start }) =>
        end ? start < index : start <= index,
      );
      const node = (found ?? nodes[0])?.node;
      const offset = Math.max(0, index - (found?.start ?? 0));
      return node?.isConnected ? [node, Math.min(offset, node.length)] : null;
    };
    const selection = document.getSelection();
    const region = inText() !== null && (marked || !selection?.isCollapsed);
    /** The mark when the search started, which the search's matches replace as the selection's anchor. */
    const mark: [Node, number] | null =
      region && selection?.anchorNode
        ? [selection.anchorNode, selection.anchorOffset]
        : null;
    return {
      value,
      here,
      focus: () => (document.activeElement as HTMLElement | null)?.blur(),
      // The texts in the reading area, of the blocks there. Texts in a row
      // make one part, so a match can pass from one into the next.
      visible: () => {
        const range = document.createRange();
        const parts: [number, number][] = [];
        let last = -2;
        for (const { block, from, to } of blocks) {
          const { top, bottom } = options.area(block as HTMLElement);
          const shows = (box: DOMRect) =>
            box.height > 0 && box.bottom > top && box.top < bottom;
          if (!shows(block.getBoundingClientRect())) continue;
          for (let i = from; i < to; i++) {
            const text = nodes[i];
            if (!text) continue;
            range.selectNodeContents(text.node);
            if (!shows(range.getBoundingClientRect())) continue;
            const part = last === i - 1 ? parts.at(-1) : undefined;
            if (part) part[1] = text.start + text.node.length;
            else parts.push([text.start, text.start + text.node.length]);
            last = i;
          }
        }
        return parts;
      },
      boxAt: (index) => {
        const place = placeOf(index);
        const box = place && boxAt(...place);
        const { top, bottom } = areaOf(place?.[0] ?? null);
        return box && box.top >= top && box.bottom <= bottom ? box : null;
      },
      rangeOf: ([start, end]) => {
        const [from, to] = [placeOf(start), placeOf(end, true)];
        if (!from || !to) return null;
        const range = document.createRange();
        range.setStart(...from);
        range.setEnd(...to);
        return range;
      },
      point: () => {
        const { focusNode, focusOffset } = inText() ?? {};
        const found = nodes.find(({ node }) => node === focusNode);
        return found ? found.start + (focusOffset ?? 0) : 0;
      },
      select: ([start, end], backward) => {
        const [from, to] = [placeOf(start), placeOf(end, true)];
        if (!selection || !from || !to) return;
        if (backward) selection.setBaseAndExtent(...to, ...from);
        else selection.setBaseAndExtent(...from, ...to);
        settle();
      },
      moveTo: (index) => {
        const to = placeOf(index);
        if (!selection || !to) return;
        if (mark?.[0].isConnected) selection.setBaseAndExtent(...mark, ...to);
        else selection.collapse(...to);
        settle();
      },
      collapse: () => {
        const { focusNode, focusOffset } = inText() ?? {};
        if (focusNode) selection?.collapse(focusNode, focusOffset);
      },
      // A search that found its text leaves the point there.
      ended: (start) => {
        const from = placeOf(start);
        if (from && mark === null) pushMark(from);
        marked = mark !== null;
        settle();
      },
      lineAt: (index) => {
        const node = placeOf(index)?.[0];
        if (!node) return [index, index];
        const indexOf = ([text, offset]: Place) =>
          (nodes.find((n) => n.node === text)?.start ?? 0) + offset;
        const first = reach(node, "backward").last ?? node;
        const last = reach(node, "forward").last ?? node;
        const start = indexOf(edgeOf(first, "backward"));
        const end = indexOf(edgeOf(last, "forward"));
        const before = value.lastIndexOf("\n", index - 1) + 1;
        const after = value.indexOf("\n", index);
        return [
          Math.max(start, before),
          after === -1 ? end : Math.min(end, after),
        ];
      },
      mark: ([start, end]) => {
        const [from, to] = [placeOf(start), placeOf(end, true)];
        if (!selection || !from || !to) return;
        selection.setBaseAndExtent(...from, ...to);
        marked = true;
        settle();
      },
      recenter,
    };
  }

  const commands = {
    "forward-char": () => onward(modify("forward", "character")),
    "backward-char": () => modify("backward", "character"),
    "forward-word": () => onward(modify("forward", "word")),
    "backward-word": () => modify("backward", "word"),
    "beginning-of-line": () => modify("backward", "lineboundary"),
    "end-of-line": () => modify("forward", "lineboundary"),
    "next-line": () => line("forward"),
    "previous-line": () => line("backward"),
    "beginning-of-buffer": () => blockEdge("backward"),
    "end-of-buffer": () => blockEdge("forward"),
    "forward-sentence": () => onward(sentence("forward")),
    "backward-sentence": () => sentence("backward"),
    "er/expand-region": () => {
      const at = selectedRegion();
      if (!at) return;
      const [start, end] = at.region;
      const region = expandRegion(at.text.value, start, end);
      if (region[0] === start && region[1] === end) return;
      const history = at.last?.history ?? [];
      history.push(at.region);
      expanded = { value: at.text.value, region, history };
      selectRegion(at.selection, at.text, region);
    },
    // Back at an empty region, the history ends, as in Emacs.
    "er/contract-region": () => {
      const at = selectedRegion();
      const region = at?.last?.history.pop();
      if (!at?.last || !region) return;
      at.last.region = region;
      if (region[0] === region[1]) expanded = null;
      selectRegion(at.selection, at.text, region);
    },
    "forward-paragraph": () => onward(paragraph("forward")),
    "backward-paragraph": () => paragraph("backward"),
    "select-word": () => {
      const word = (selection: Selection) =>
        selection.modify("extend", "forward", "word");
      select(word, word);
    },
    "select-line": () =>
      select(
        (selection) => {
          selection.modify("move", "backward", "lineboundary");
          selection.modify("extend", "forward", "lineboundary");
        },
        (selection) => {
          selection.modify("extend", "forward", "line");
          selection.modify("extend", "forward", "lineboundary");
        },
      ),
    "select-paragraph": () =>
      select(
        (selection) => {
          const { focusNode } = selection;
          if (focusNode) selectParagraphs(selection, focusNode, focusNode);
        },
        (selection) => {
          const { focusNode, focusOffset } = selection;
          const to =
            focusNode && paragraphEdge(focusNode, focusOffset, "forward");
          if (to) selection.extend(...to);
        },
      ),
    // All text of the selected block.
    "select-all": () => {
      const all = (selection: Selection) => {
        const ends = blockEnds();
        if (ends)
          selection.setBaseAndExtent(
            ...edgeOf(ends.first, "backward"),
            ...edgeOf(ends.last, "forward"),
          );
      };
      select(all, all);
    },
    // The mark is the selection's anchor, so an empty selection has the mark
    // at the point. Pressed again there, it turns the region off, as in Emacs.
    // With C-u, it goes back through the mark ring, or first back into the
    // text field where the last avy pick started (avy-ui.ts).
    "set-mark-command": (arg?: boolean) => {
      if (arg) {
        if (!popAvy()) popMark();
        return;
      }
      const at = enter();
      const selection = at?.selection;
      if (!selection?.focusNode) return;
      if (marked && selection.isCollapsed && !at?.fresh) {
        marked = false;
        return options.echo("Mark deactivated");
      }
      selection.collapse(selection.focusNode, selection.focusOffset);
      marked = true;
      if (selection.focusNode instanceof Text)
        pushMark([selection.focusNode, selection.focusOffset]);
      options.echo("Mark set");
    },
    "exchange-point-and-mark": () => {
      const selection = inText();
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
    // Also text that the mouse selected.
    "kill-ring-save": () => {
      const selection = inText();
      const text = selection ? String(selection) : "";
      if (!selection?.focusNode || !text)
        return options.echo("No text selected");
      options.copy(text);
      selection.collapse(selection.focusNode, selection.focusOffset);
      marked = false;
    },
  } satisfies Partial<
    Record<Commands<[typeof EDITING]>, (arg?: boolean) => unknown>
  >;

  /** Whether the place is in the block's text as the page shows it. */
  const isIn = (place: Place | null, block: HTMLElement): place is Place =>
    place !== null && blockOf(place[0]) === block && rendered(place[0]);

  function restore(): void {
    if (pressed || !here()) return;
    const block = options.block();
    const selection = document.getSelection();
    if (!block || !selection) return;
    const { focusNode, focusOffset } = selection;
    const inBlock =
      focusNode instanceof Text && isIn([focusNode, focusOffset], block);
    if (!inBlock && selection.isCollapsed) {
      marked = false;
      if (isIn(last, block))
        selection.collapse(last[0], Math.min(last[1], last[0].length));
      else place(block);
    }
    draw();
  }

  // Every change of the selection, also by a click: the cursor follows the point.
  document.addEventListener("selectionchange", draw, { signal });
  // A click turns the region off, as in a text field.
  view.addEventListener(
    "pointerdown",
    (e) => {
      if (!blockOf(e.target as Node)) return;
      marked = false;
      pressed = true;
    },
    { signal },
  );
  for (const type of ["pointerup", "pointercancel"])
    document.addEventListener(type, () => (pressed = false), { signal });
  // The keys come back to the list when the focus leaves the panel or a
  // text field, and when the window becomes the active one. Both show as a
  // class, of the view (keyboard.ts) and of its window (frame.ts).
  const keys = new MutationObserver(restore);
  const classes = { attributes: true, attributeFilter: ["class"] };
  keys.observe(view, classes);
  const owner = view.closest(".window");
  if (owner) keys.observe(owner, classes);
  signal.addEventListener("abort", () => {
    moved.disconnect();
    keys.disconnect();
  });

  return {
    commands: Object.fromEntries(
      Object.entries(commands).map(([name, run]) => [
        name,
        (arg?: boolean) => {
          let result: unknown;
          options.hold(() => {
            result = run(arg);
          });
          if (result === EDGE) options.below();
          return result;
        },
      ]),
    ),
    text: searchText,
    node() {
      const selection = here() ? inText() : null;
      const { focusNode, focusOffset } = selection ?? {};
      const rests =
        selection?.isCollapsed &&
        resting?.[0] === focusNode &&
        resting?.[1] === focusOffset;
      return rests ? null : (focusNode ?? null);
    },
    drop() {
      const selection = inText();
      const region = marked || selection?.isCollapsed === false;
      if (selection?.focusNode)
        selection.collapse(selection.focusNode, selection.focusOffset);
      marked = false;
      return region;
    },
    follow() {
      // A text field that took the keys keeps the selection.
      if (!here()) return;
      const block = options.block();
      const box = focusBox();
      const { top, bottom } = options.area(block);
      const inView = box && box.top >= top && box.bottom <= bottom;
      const inBlock = block === blockOf(inText()?.focusNode ?? null);
      if (block && !(inBlock && inView)) place(block);
      draw();
    },
    restore,
    toEdge(direction) {
      const ends = blockEnds();
      const selection = document.getSelection();
      if (!ends || !selection) return false;
      const text = direction === "forward" ? ends.last : ends.first;
      const [node, offset] = edgeOf(text, direction);
      const there =
        selection.focusNode === node && selection.focusOffset === offset;
      goTo(selection, [node, offset]);
      settle();
      return !there;
    },
    toLink(direction) {
      const selection = document.getSelection();
      const from = inText()?.focusNode ?? options.block();
      if (!selection || !from) return false;
      const linkOf = (node: Node) =>
        (node instanceof Element ? node : node.parentElement)?.closest(
          "a[href]",
        ) ?? null;
      const current = linkOf(from);
      for (const text of texts(from, direction)) {
        const link = linkOf(text);
        if (!link || link === current || !blockOf(link)) continue;
        const [first] = textsIn(link);
        if (!first) continue;
        goTo(selection, edgeOf(first, "backward"));
        resting = null;
        settle();
        return true;
      }
      return false;
    },
    fromPanel: (command) =>
      options.hold(() => {
        // The hold then puts the point at the first block's start (follow).
        if (command === "beginning-of-buffer")
          return options.selectEdge("first");
        options.selectEdge("last");
        const ends = blockEnds();
        const selection = document.getSelection();
        if (!ends || !selection) return;
        selection.collapse(...edgeOf(ends.last, "forward"));
        marked = false;
        if (command === "previous-line")
          selection.modify("move", "backward", "lineboundary");
        settle();
        if (command !== "previous-line" && command !== "backward-char")
          (commands as Record<string, () => unknown>)[command]?.();
      }),
  };
}
