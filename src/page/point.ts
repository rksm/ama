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
import type { TextEnd, TextSelection } from "./buffers.ts";
import {
  type Beyond,
  type CursorText,
  checkedCount,
  EDGE,
  type EdgeMove,
  expandRegion,
  type Region,
  sentenceEnd,
  sentenceStart,
} from "./keyboard.ts";
import {
  type Commands,
  type EDITING,
  hasPrefixArg,
  type PrefixArg,
  windowLineTarget,
} from "./keys.ts";
import { selectedMarkdown } from "./markdown.ts";

type Direction = "forward" | "backward";
/** A place in the text: a text node and an offset in it. */
export type Place = [node: Text, offset: number];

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
  commands: Record<string, (arg?: PrefixArg) => unknown>;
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
   * where it last was in that block, with any region, or else to the block's
   * start. Selected text stays, also elsewhere on the page, and so does the
   * view's scroll. Pass `loaded` once the first page's blocks are in the view.
   */
  restore(loaded?: boolean): void;
  /** The current or last text selection in this view's blocks, as plain data for Place. */
  save(): TextSelection | undefined;
  /**
   * Puts the point at the start or the end of the selected block's text and
   * brings it into view, or with an active mark selects up to there. Returns
   * whether that moved it.
   */
  toEdge(direction: Direction): boolean;
  /**
   * Puts the point on the first match of a global `regex` in the selected
   * block's text, as the page shows it, and scrolls it to the middle of its
   * reading area, as a search page's match asks (conversation.ts,
   * goToBlock). Returns false where the text holds no match.
   */
  toMatch(regex: RegExp): boolean;
  /** C-l: scrolls the point's line to the center, top, or bottom of its reading area in turn. Returns false where there is no point. */
  recenter(): boolean;
  /** Puts the point at a place in the selected block's text, and brings it into view. */
  put(place: Place): void;
  /**
   * Puts the point at the start of an element's text in a block, or where
   * the element has none, at the end of the text before it, and selects
   * that block: the keys leave a row of the question form for its text so.
   */
  enterAt(element: Element): void;
  /** Puts the point, or its region, back where save() found it, as M-, after M-. does. */
  restoreTo(saved: TextSelection): void;
  /**
   * A backward move from the start of the prompt box, or C-p on its first
   * line: the point goes to the end of the last block's text, or for C-p to
   * its last line, and a move by more than a character goes on from there.
   * M-< goes to the start of the first block.
   */
  fromPanel(command: string, count?: number): void;
  /**
   * The parts of the page that show blocks, in the page's order, such as
   * the conversation, the pin box, and the side chat (options.part).
   */
  parts(): string[];
  /** The part that holds the selected block, or null without one. */
  part(): string | null;
  /**
   * M-> and M-< in a part: puts the point at the end of the part's last
   * block's text, or at the start of its first block's, and brings it into
   * view. Returns whether that moved it.
   */
  toPartEdge(part: string, direction: Direction): boolean;
  /**
   * A step into a part, as windmove takes one: puts the point where it last
   * was in the part, or else at the start of its first block (forward) or
   * of its last block (backward). Returns whether the part shows a block.
   * The point does not rest there: RET follows a link at it (node).
   */
  intoPart(part: string, direction: Direction): boolean;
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
  /** The part of the page that holds a block, such as its conversation or a box above the prompt box. */
  part: (block: HTMLElement) => string;
  /** The CSS selector of what in a block is no text of the block, such as the notes beside it, which have a point of their own. */
  skip?: string;
  /**
   * Whether this point has the view's keys, where another point shares the
   * view, as the notes beside the blocks share it with the blocks. By
   * default it has them while the view has them.
   */
  has?: () => boolean;
  /** A move went on below the last text (EDGE), into the prompt box: the view goes to the bottom and follows it again. */
  below: () => void;
  /**
   * The parts that the page did not load beyond a place in the blocks, or
   * beyond their end for null, in a direction, for a search that goes on
   * there (CursorText.beyond): the marker of the nearest one, which the
   * text that loaded ends at, their bytes, and a load of a page of them.
   */
  beyond?: (
    at: Node | null,
    backward: boolean,
  ) => (Omit<Beyond, "edge"> & { marker: Element }) | undefined;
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
  /** The text selection or cursor that a previous view left in this buffer, if any. */
  saved?: TextSelection;
  copy: (text: string) => void;
  echo: (text: string) => void;
  signal: AbortSignal;
}): Point {
  const { view, signal } = options;
  /** What in a block is no text of the conversation: its head, its buttons, and options.skip. */
  const notText = `.head, button${options.skip ? `, ${options.skip}` : ""}`;
  /** Whether the mark is active, so that a move selects from it, also while the selection is still empty. */
  let marked = false;
  /**
   * The marks, newest first, which C-u C-SPC goes back through, as a text
   * field's mark ring: where C-SPC set the mark, and where a search or an
   * avy pick started. A mark whose node the page built again drops out.
   */
  let marks: Place[] = [];
  /** A saved selection from a previous view, until it restores or a move replaces it. */
  let pending: TextSelection | undefined = options.saved;
  /** Whether the view's first page rendered, so an unresolvable `pending` can give way to place(). */
  let ready = false;
  /** Where the point and any region last were in this view's text, which it comes back to when the keys do. */
  let last: { anchor: Place; focus: Place; marked: boolean } | null = null;
  /** Where the point last was in each part (options.part), with its region, which a step into the part goes back to. */
  const lastIn = new Map<
    string,
    { anchor: Place; focus: Place; marked: boolean }
  >();
  /**
   * Where `place` last put the point. There it only rests, and RET follows
   * no link (node), until a key, a step into the part (s-p), avy, or a
   * click moves the point: one that comes back to the same place does not
   * rest there.
   */
  let resting: Place | null = null;
  /** Whether a pointer is down in the blocks: the mouse sets the point then, and no render takes it. */
  let pressed = false;
  /**
   * The last C-l on a match or the cursor: the scrolled box, the selection
   * ends, where it left the line in the view, and the step (0 center, 1 top,
   * 2 bottom). Any move or scroll in between starts the cycle at the center.
   * The line's place, not scrollTop, tells: blocks that render late, as the
   * blocks passed by a jump do (content-visibility), change scrollTop through
   * the browser's scroll anchoring but leave the line where it stands.
   */
  let recentered:
    | {
        scroller: HTMLElement;
        anchorNode: Node | null;
        anchorOffset: number;
        focusNode: Node | null;
        focusOffset: number;
        lineTop: number;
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
    if (options.skip && element?.closest(options.skip)) return null;
    const block = element?.closest<HTMLElement>(options.blocks);
    return block && view.contains(block) ? block : null;
  }

  /** The blocks, in the order of the page. */
  const allBlocks = () => [
    ...view.querySelectorAll<HTMLElement>(options.blocks),
  ];

  /** The blocks of a part, in the order of the page. */
  const blocksOf = (part: string) =>
    allBlocks().filter((block) => options.part(block) === part);

  /** The area that shows the block of a node (options.area). */
  const areaOf = (node: Node | null) => options.area(blockOf(node));

  /** The document's selection while its focus is in one of this view's blocks. */
  function inText(): Selection | null {
    const selection = document.getSelection();
    return selection && blockOf(selection.focusNode) ? selection : null;
  }

  /** Whether the list has the keys, and this point of the view: not the panel, a text field, or another window. */
  const here = () =>
    (options.has?.() ?? true) &&
    !view.classList.contains("keys-elsewhere") &&
    !view.closest(".window:not(.active)");

  // ---------------------------------------------------------------------------
  // The text as the page shows it

  /** Whether the page shows the text node as text of the conversation: not hidden, as in a folded block, and no head or button. */
  function rendered(node: Node): boolean {
    const parent = node.parentElement;
    return !!parent && parent.checkVisibility() && !parent.closest(notText);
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
  function recenter(): boolean {
    const selection = inText();
    const box = matchBox();
    const block = blockOf(selection?.focusNode ?? null);
    if (!selection || !box || !block) return false;
    const { top, bottom, scroller } = options.area(block);
    const last = recentered;
    const same =
      last?.scroller === scroller &&
      last.anchorNode === selection.anchorNode &&
      last.anchorOffset === selection.anchorOffset &&
      last.focusNode === selection.focusNode &&
      last.focusOffset === selection.focusOffset &&
      Math.abs(last.lineTop - box.top) < 1;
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
      lineTop: matchBox()?.top ?? box.top - delta,
      step,
    };
    return true;
  }

  /** Puts the cursor where the point is, or hides it, and keeps the point's place for the time after the selection left the blocks, as when the prompt box took it. */
  function draw(): void {
    const selection = inText();
    if (selection?.anchorNode && selection.focusNode) {
      const anchor = endPlace(selection.anchorNode, selection.anchorOffset);
      const focus = endPlace(selection.focusNode, selection.focusOffset);
      if (anchor && focus) {
        last = { anchor, focus, marked };
        const block = blockOf(focus[0]);
        if (block) lastIn.set(options.part(block), last);
      }
    } else if (
      here() &&
      !pressed &&
      last &&
      !samePlace(last.anchor, last.focus)
    ) {
      // The selection left the blocks while the list still has the keys (for
      // example after a click in the margin): drop the old region.
      last = { anchor: last.focus, focus: last.focus, marked: false };
    }
    const box = focusBox();
    cursor.hidden = box === null;
    if (!box) return;
    const block = blockOf(selection?.focusNode ?? null);
    const host = block?.offsetParent;
    if (host && cursor.parentElement !== host) host.append(cursor);
    // The text moves under the point when its blocks change or wrap anew.
    if (block?.parentElement) moved.observe(block.parentElement);
    // An element measures from its offset parent only while it shows. It
    // stands in that parent's content, inside its border, and in a parent
    // that scrolls by itself, as the pin box and the side chat's box, it
    // scrolls along with the text.
    const parent = (cursor.offsetParent as HTMLElement | null) ?? view;
    const base = parent.getBoundingClientRect();
    const left = box.left - base.left - parent.clientLeft + parent.scrollLeft;
    const top = box.top - base.top - parent.clientTop + parent.scrollTop;
    cursor.style.left = `${left}px`;
    cursor.style.top = `${top}px`;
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
    if (box) {
      // A short pin or side box may be shorter than 2 * MARGIN + line height;
      // cap the margin so top and bottom edges never cross.
      const margin = Math.min(
        MARGIN,
        Math.max(0, (bottom - top - box.height) / 2),
      );
      if (box.top < top + margin) scroller.scrollTop += box.top - top - margin;
      else if (box.bottom > bottom - margin)
        scroller.scrollTop += box.bottom - bottom + margin;
    }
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

  function toEdge(direction: Direction): boolean {
    pending = undefined;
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
  }

  function toPartEdge(part: string, direction: Direction): boolean {
    const blocks = blocksOf(part);
    const block = direction === "forward" ? blocks.at(-1) : blocks[0];
    if (block?.dataset.key === undefined) return false;
    const before = options.block();
    options.select(block.dataset.key);
    const moved = toEdge(direction);
    // A block without text, as a fold's line, has no point: the point
    // leaves the block where it was, and since no point is there for the
    // scroll to follow, the block itself comes into view.
    if (!blockEnds(block)) {
      place(block);
      const { top, bottom, scroller } = options.area(block);
      const box = block.getBoundingClientRect();
      if (box.top < top + MARGIN) scroller.scrollTop += box.top - top - MARGIN;
      else if (box.bottom > bottom - MARGIN)
        scroller.scrollTop += box.bottom - bottom + MARGIN;
    }
    return moved || before !== block;
  }

  function put(place: Place): void {
    const selection = document.getSelection();
    if (!selection) return;
    pending = undefined;
    selection.collapse(...place);
    marked = false;
    resting = null;
    settle();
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
    const scroller = areaOf(old[0]).scroller;
    for (const text of texts(old[0], direction)) {
      const edge = edgeOf(text, up ? "forward" : "backward");
      // A text that scrolls apart, as the conversation's from a box above
      // the prompt box, which stands over the conversation's bottom: the
      // next line, wherever the screen shows it.
      if (areaOf(text).scroller !== scroller) {
        goTo(selection, edge);
        return;
      }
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
   * of text between the old place and the new one, and goes there. And
   * Chrome takes texts side by side, as the flex items of a heading's row,
   * for lines of their own, so the move goes on until it leaves the row.
   */
  function lineStep(selection: Selection, direction: Direction): void {
    const from = focusBox();
    const { focusNode, focusOffset } = selection;
    const extend = marked || !selection.isCollapsed;
    for (let i = 0; i < 8; i++) {
      const at = [selection.focusNode, selection.focusOffset];
      selection.modify(extend ? "extend" : "move", direction, "line");
      const node = selection.focusNode;
      const to = node instanceof Text && rendered(node) && focusBox();
      const sameRow =
        from && to && to.top < from.bottom - 1 && to.bottom > from.top + 1;
      const moved = node !== at[0] || selection.focusOffset !== at[1];
      if (!sameRow || !moved) break;
    }
    if (!from) return;
    // Also a move that left the blocks' text, as into the text between the
    // conversation's blocks and the side chat's below them.
    if (focusNode)
      otherLine(selection, [focusNode, focusOffset], from, direction);
    if (!inText()) return;
    // Places in parts that scroll apart do not compare on the screen.
    const crossed =
      focusNode !== null &&
      areaOf(focusNode).scroller !== areaOf(selection.focusNode).scroller;
    // The scroll brings the room between the two places into view.
    const scroller = areaOf(selection.focusNode).scroller;
    const before = scroller.scrollTop;
    settle();
    if (crossed) return;
    const to = focusBox();
    if (!to) return;
    const scrolled = scroller.scrollTop - before;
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
    const scroller = areaOf(focusNode ?? null).scroller;
    const scrolled = scroller.scrollTop;
    const block = options.block();
    move((selection) => lineStep(selection, direction));
    const to = focusBox();
    // The move scrolls, so the two boxes compare in the text's own place.
    const toTop = to && to.top + scroller.scrollTop - scrolled;
    const lower = to && from && (toTop as number) > from.top + 1;
    const higher = to && from && (toTop as number) < from.top - 1;
    // A block without text right after the block, as a fold's line, has no
    // line for the browser's move, which went past it or stayed. A plain
    // move stops on it, so every block of the list is in the keys' reach.
    // A move without a point in the text only puts the point there (move):
    // upward from the block's start, it stops on that block as well.
    const all = allBlocks();
    const beside = block && all[all.indexOf(block) + (down ? 1 : -1)];
    if (beside && !marked && isCollapsed !== false && !blockEnds(beside)) {
      const [first, offset] = edgeOf(
        (blockEnds(block) as { first: Text }).first,
        "backward",
      );
      const now = inText();
      const past = focusNode
        ? options.block() !== block || !(down ? lower : higher)
        : !down && now?.focusNode === first && now.focusOffset === offset;
      if (past) {
        if (focusNode)
          document.getSelection()?.collapse(focusNode, focusOffset);
        if (block.dataset.key !== undefined) options.select(block.dataset.key);
        options.moveBlock(direction);
        return undefined;
      }
    }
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
  function blockEnds(
    block = options.block(),
  ): { first: Text; last: Text } | null {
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

  /**
   * Finds the start character offset in `node` of the visual line spanning
   * `[lineTop, lineBottom]`. Uses binary search over `Range.getClientRects`
   * so wrapped lines resolve in O(log N) without scanning every character.
   */
  function lineStartInNode(
    node: Text,
    lineTop: number,
    lineBottom: number,
  ): Place {
    const len = node.length;
    if (len === 0) return [node, 0];
    const range = document.createRange();
    const onOrAfter = (offset: number): boolean => {
      range.setStart(node, offset);
      range.setEnd(node, len);
      const first = range.getClientRects()[0];
      return !first || first.bottom > lineTop + 2;
    };
    let low = 0;
    let high = len - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (onOrAfter(mid)) high = mid;
      else low = mid + 1;
    }
    const pre = !!node.parentElement?.closest("pre");
    let best = low;
    while (low < len) {
      range.setStart(node, low);
      range.setEnd(node, low + 1);
      const rect = range.getClientRects()[0];
      if (rect && rect.height > 0) {
        if (rect.top >= lineBottom - 2) break;
        if ((pre || rect.width > 0) && rect.bottom > lineTop + 2) {
          best = low;
          break;
        }
      }
      low++;
    }
    return [node, best];
  }

  /**
   * The visual lines of `blocks` visible inside `[top, bottom]`, ordered top
   * to bottom. Prefers lines fully inside `[top, bottom]` so placing point
   * never triggers a scroll, falling back to partially visible lines only when
   * no line fits whole.
   */
  function visibleLines(
    blocks: HTMLElement[],
    top: number,
    bottom: number,
  ): { top: number; bottom: number; left: number; node: Text }[] {
    interface LineRow {
      top: number;
      bottom: number;
      left: number;
      node: Text;
    }
    const strict: LineRow[] = [];
    const loose: LineRow[] = [];
    const add = (bucket: LineRow[], rect: DOMRect, node: Text): void => {
      const existing = bucket.find(
        (line) => rect.top < line.bottom - 2 && rect.bottom > line.top + 2,
      );
      if (existing) {
        existing.top = Math.min(existing.top, rect.top);
        existing.bottom = Math.max(existing.bottom, rect.bottom);
        if (rect.left < existing.left - 1) {
          existing.left = rect.left;
          existing.node = node;
        }
      } else {
        bucket.push({
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          node,
        });
      }
    };
    const range = document.createRange();
    for (const block of blocks) {
      const box = block.getBoundingClientRect();
      if (box.height <= 0 || box.bottom <= top || box.top >= bottom) continue;
      for (const node of textsIn(textOf(block))) {
        if (blockOf(node) !== block) continue;
        range.selectNodeContents(node);
        const nodeBox = range.getBoundingClientRect();
        if (
          nodeBox.height <= 0 ||
          nodeBox.bottom <= top ||
          nodeBox.top >= bottom
        )
          continue;
        const pre = !!node.parentElement?.closest("pre");
        for (const rect of range.getClientRects()) {
          if (rect.height <= 0 || (!pre && rect.width <= 0)) continue;
          if (rect.bottom <= top || rect.top >= bottom) continue;
          if (rect.top >= top && rect.bottom <= bottom) add(strict, rect, node);
          add(loose, rect, node);
        }
      }
    }
    const chosen = strict.length ? strict : loose;
    chosen.sort((a, b) => a.top - b.top);
    return chosen;
  }

  /**
   * C-M-, (up) and C-M-. (down): moves the cursor between the top, center, and
   * bottom lines currently visible in the active part's reading area without
   * scrolling, matching rk/goto-window-top-center-up / -down in Emacs.
   */
  function gotoWindowLine(direction: "up" | "down"): void {
    const selection = document.getSelection();
    if (!selection) return;
    const live = inText();
    const curBlock = blockOf(live?.focusNode ?? null) ?? options.block();
    const part = curBlock ? options.part(curBlock) : null;
    const { top, bottom } = options.area(curBlock);
    const blocks = part ? blocksOf(part) : allBlocks();
    const lines = visibleLines(blocks, top, bottom);
    if (!lines.length) return;
    const box = live ? focusBox() : null;
    let current: number | null = null;
    if (box) {
      const first = lines[0] as (typeof lines)[number];
      const last = lines.at(-1) as (typeof lines)[number];
      if (box.bottom <= first.top + 2) current = -1;
      else if (box.top >= last.bottom - 2) current = lines.length;
      else {
        const mid = (box.top + box.bottom) / 2;
        let best = 0;
        let dist = Infinity;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] as (typeof lines)[number];
          const d = Math.abs((line.top + line.bottom) / 2 - mid);
          if (d < dist) {
            dist = d;
            best = i;
          }
        }
        current = best;
      }
    }
    const target = lines[
      windowLineTarget(current, 0, lines.length - 1, direction)
    ] as (typeof lines)[number];
    const to = lineStartInNode(target.node, target.top, target.bottom);
    if (live && (marked || !selection.isCollapsed)) selection.extend(...to);
    else {
      selection.collapse(...to);
      marked = false;
    }
    recentered = undefined;
    const key = blockOf(to[0])?.dataset.key;
    if (key !== undefined) options.select(key);
    draw();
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
      // A search goes on into the parts beyond, and a page that loads
      // there keeps the text nodes of the blocks that stay.
      beyond: (index, backward) => {
        const node = index < value.length ? placeOf(index)?.[0] : undefined;
        const found = options.beyond?.(
          node?.isConnected ? node : null,
          backward,
        );
        if (!found) return undefined;
        // The texts after the marker, in the order of the page, come from
        // the first one on. A search backward ends at that one's start,
        // and forward at the end of the one before it.
        const { marker, bytes, load } = found;
        let after = 0;
        let to = nodes.length;
        while (after < to) {
          const middle = (after + to) >> 1;
          const node = nodes[middle]?.node;
          const follows =
            !!node &&
            (marker.compareDocumentPosition(node) &
              Node.DOCUMENT_POSITION_FOLLOWING) !==
              0;
          if (follows) to = middle;
          else after = middle + 1;
        }
        const first = nodes[after];
        const last = nodes[after - 1];
        const edge = backward
          ? (first?.start ?? value.length)
          : last
            ? last.start + last.node.length
            : 0;
        return { edge, bytes, load };
      },
      anchor: (index) => placeOf(index),
      fromAnchor: (anchor) => {
        const place = anchor as Place | null;
        const found = place && nodes.find(({ node }) => node === place[0]);
        return found ? found.start + (place?.[1] ?? 0) : undefined;
      },
    };
  }

  /** Runs a signed directional move `|n|` times, carrying remaining forward steps into the prompt box. */
  function repeatMove(
    dir: 1 | -1,
    arg: PrefixArg | undefined,
    step: (direction: Direction) => boolean,
    forwardCmd: string,
  ): EdgeMove | undefined {
    const n = checkedCount(arg);
    if (n === undefined || n === 0) return undefined;
    const signed = n * dir;
    const direction: Direction = signed > 0 ? "forward" : "backward";
    const steps = Math.abs(signed);
    for (let i = 0; i < steps; i++) {
      if (step(direction)) {
        if (direction === "forward")
          return {
            edge: EDGE,
            command: forwardCmd,
            remaining: steps - 1 - i,
          };
        return undefined;
      }
    }
    return undefined;
  }

  const commands = {
    "forward-char": (arg?: PrefixArg) =>
      repeatMove(1, arg, (d) => modify(d, "character"), "forward-char"),
    "backward-char": (arg?: PrefixArg) =>
      repeatMove(-1, arg, (d) => modify(d, "character"), "forward-char"),
    "forward-word": (arg?: PrefixArg) =>
      repeatMove(1, arg, (d) => modify(d, "word"), "forward-word"),
    "backward-word": (arg?: PrefixArg) =>
      repeatMove(-1, arg, (d) => modify(d, "word"), "forward-word"),
    "beginning-of-line": () => modify("backward", "lineboundary"),
    "end-of-line": () => modify("forward", "lineboundary"),
    "next-line": (arg?: PrefixArg) =>
      repeatMove(1, arg, (d) => line(d) === EDGE, "next-line"),
    "previous-line": (arg?: PrefixArg) =>
      repeatMove(-1, arg, (d) => line(d) === EDGE, "next-line"),
    "beginning-of-buffer": () => blockEdge("backward"),
    "end-of-buffer": () => blockEdge("forward"),
    "goto-window-top-center-up": () => gotoWindowLine("up"),
    "goto-window-top-center-down": () => gotoWindowLine("down"),
    "forward-sentence": (arg?: PrefixArg) =>
      repeatMove(1, arg, (d) => sentence(d), "forward-sentence"),
    "backward-sentence": (arg?: PrefixArg) =>
      repeatMove(-1, arg, (d) => sentence(d), "forward-sentence"),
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
    "forward-paragraph": (arg?: PrefixArg) =>
      repeatMove(1, arg, (d) => paragraph(d), "forward-paragraph"),
    "backward-paragraph": (arg?: PrefixArg) =>
      repeatMove(-1, arg, (d) => paragraph(d), "forward-paragraph"),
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
    "set-mark-command": (arg?: PrefixArg) => {
      if (hasPrefixArg(arg)) {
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
    // Also text that the mouse selected, including outside the blocks (such as
    // in the question form, mode line, or tasks).
    "kill-ring-save": () => {
      const selection = inText();
      const text = selection
        ? (selectedMarkdown(selection) ?? String(selection))
        : "";
      if (selection?.focusNode && text) {
        options.copy(text);
        selection.collapse(selection.focusNode, selection.focusOffset);
        marked = false;
        return;
      }
      const dom = document.getSelection();
      const domText =
        dom && !dom.isCollapsed ? (selectedMarkdown(dom) ?? String(dom)) : "";
      if (!dom || !domText) return options.echo("No text selected");
      options.copy(domText);
      if (dom.focusNode) dom.collapse(dom.focusNode, dom.focusOffset);
      else dom.removeAllRanges();
      marked = false;
    },
  } satisfies Partial<
    Record<
      Commands<[typeof EDITING]> | "kill-ring-save",
      (arg?: PrefixArg) => unknown
    >
  >;

  const samePlace = (a: Place, b: Place): boolean =>
    a[0] === b[0] && a[1] === b[1];

  /** The rendered text nodes of a block, in document order. */
  function blockTexts(block: HTMLElement): Text[] {
    const result: Text[] = [];
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode())
      if (rendered(node)) result.push(node as Text);
    return result;
  }

  /**
   * Maps a DOM selection endpoint inside one of this view's blocks (a Text
   * node or an Element, as after a double-click on inline code or a
   * triple-click) to a Place in that block's rendered text.
   */
  function endPlace(node: Node, offset: number): Place | null {
    const block = blockOf(node);
    if (!block) return null;
    if (node instanceof Text && rendered(node))
      return [node, Math.min(offset, node.length)];
    const list = blockTexts(block);
    if (!list.length) return null;
    const range = document.createRange();
    try {
      range.setStart(node, offset);
      range.collapse(true);
    } catch {
      return null;
    }
    for (let i = 0; i < list.length; i++) {
      const text = list[i] as Text;
      if (range.comparePoint(text, text.length) <= 0) {
        if (range.comparePoint(text, 0) >= 0) {
          const before = i > 0 ? list[i - 1] : undefined;
          const child =
            node instanceof Element && offset < node.childNodes.length
              ? node.childNodes[offset]
              : null;
          const atNext =
            i === 0 ||
            child?.contains(text) === true ||
            (node instanceof Element && offset === 0 && node.contains(text));
          return atNext ? [text, 0] : [before as Text, (before as Text).length];
        }
        return [text, 0];
      }
    }
    const tail = list[list.length - 1] as Text;
    return [tail, tail.length];
  }

  /** Turns a Place into plain data for Place.text. */
  function saveEnd([node, offset]: Place): TextEnd | null {
    const block = blockOf(node);
    const key = block?.dataset.key;
    if (!block || key === undefined) return null;
    const index = blockTexts(block).indexOf(node);
    if (index === -1) return null;
    return { key, node: index, offset: Math.min(offset, node.length) };
  }

  /** Turns saved Place.text data back into a live Place, or null when the block or text node is not shown. */
  function resolveEnd(end: TextEnd): Place | null {
    const block = allBlocks().find((b) => b.dataset.key === end.key);
    if (!block) return null;
    const text = blockTexts(block)[end.node];
    return text ? [text, Math.min(end.offset, text.length)] : null;
  }

  /** Whether the place is in the block's text as the page shows it. */
  const isIn = (place: Place | null, block: HTMLElement): place is Place =>
    place !== null && blockOf(place[0]) === block && rendered(place[0]);

  /** Whether the place is in a rendered block of this view. */
  const isRendered = (place: Place | null): place is Place =>
    place !== null && blockOf(place[0]) !== null && rendered(place[0]);

  function restore(loaded = false): void {
    if (loaded) ready = true;
    if (pressed || !here()) return;
    const block = options.block();
    const selection = document.getSelection();
    if (!block || !selection) return;
    if (pending) {
      const anchor = resolveEnd(pending.anchor);
      const focus = resolveEnd(pending.focus);
      if (anchor && focus) {
        const saved = pending;
        pending = undefined;
        if (selection.isCollapsed) {
          selection.setBaseAndExtent(...anchor, ...focus);
          marked = !!saved.marked;
          resting = null;
          // Keep the selection on the anchor's block for a triple-click whose
          // focus sits at the start of the next block; otherwise select focus's.
          if (
            samePlace(anchor, focus) ||
            blockOf(focus[0]) === block ||
            blockOf(anchor[0]) !== block
          ) {
            const key = blockOf(focus[0])?.dataset.key;
            if (key !== undefined && key !== block.dataset.key)
              options.select(key);
          }
        }
        draw();
        return;
      }
      if (!ready) return;
      pending = undefined;
    }
    const { focusNode, focusOffset } = selection;
    const inBlock =
      focusNode instanceof Text && isIn([focusNode, focusOffset], block);
    if (!inBlock && selection.isCollapsed) {
      const saved = last;
      if (
        saved !== null &&
        !samePlace(saved.anchor, saved.focus) &&
        isRendered(saved.anchor) &&
        isRendered(saved.focus) &&
        (isIn(saved.focus, block) || isIn(saved.anchor, block))
      ) {
        selection.setBaseAndExtent(
          saved.anchor[0],
          Math.min(saved.anchor[1], saved.anchor[0].length),
          saved.focus[0],
          Math.min(saved.focus[1], saved.focus[0].length),
        );
        marked = saved.marked;
      } else {
        marked = false;
        if (saved && isIn(saved.focus, block))
          selection.collapse(
            saved.focus[0],
            Math.min(saved.focus[1], saved.focus[0].length),
          );
        else place(block);
      }
    }
    draw();
  }

  function save(): TextSelection | undefined {
    const serialize = (
      anchor: Place,
      focus: Place,
      isMarked: boolean,
    ): TextSelection | undefined => {
      const rests =
        !isMarked &&
        samePlace(anchor, focus) &&
        resting !== null &&
        samePlace(focus, resting);
      if (rests) return undefined;
      const a = saveEnd(anchor);
      const f = saveEnd(focus);
      return a && f
        ? { anchor: a, focus: f, ...(isMarked ? { marked: true } : {}) }
        : undefined;
    };
    const live = inText();
    if (live?.anchorNode && live.focusNode) {
      const anchor = endPlace(live.anchorNode, live.anchorOffset);
      const focus = endPlace(live.focusNode, live.focusOffset);
      if (anchor && focus) return serialize(anchor, focus, marked);
    }
    if (last && isRendered(last.anchor) && isRendered(last.focus))
      return serialize(last.anchor, last.focus, last.marked);
    return pending;
  }

  // Every change of the selection, also by a click: the cursor follows the point.
  document.addEventListener("selectionchange", draw, { signal });
  // A click turns the region off, as in a text field.
  view.addEventListener(
    "pointerdown",
    (e) => {
      if (!blockOf(e.target as Node)) return;
      marked = false;
      pending = undefined;
      resting = null;
      pressed = true;
    },
    { signal },
  );
  for (const type of ["pointerup", "pointercancel"])
    document.addEventListener(type, () => (pressed = false), { signal });
  // The keys come back to the list when the focus leaves the panel or a
  // text field, and when the window becomes the active one. Both show as a
  // class, of the view (keyboard.ts) and of its window (frame.ts).
  const keys = new MutationObserver(() => restore());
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
        (arg?: PrefixArg) => {
          pending = undefined;
          let result: unknown;
          options.hold(
            () => {
              result = run(arg);
            },
            name !== "goto-window-top-center-up" &&
              name !== "goto-window-top-center-down",
          );
          // After the run, whose start may first place the point (enter).
          resting = null;
          if (
            result === EDGE ||
            (typeof result === "object" &&
              result !== null &&
              "edge" in result &&
              (result as EdgeMove).edge === EDGE)
          )
            options.below();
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
      pending = undefined;
      const selection = inText();
      const region = marked || selection?.isCollapsed === false;
      if (selection?.focusNode)
        selection.collapse(selection.focusNode, selection.focusOffset);
      marked = false;
      draw();
      return region;
    },
    follow() {
      pending = undefined;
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
    save,
    toEdge,
    toMatch(regex) {
      const block = options.block();
      const selection = document.getSelection();
      if (!block || !selection) return false;
      const text = readText(textsIn(textOf(block)));
      let found: number | undefined;
      for (const match of text.value.matchAll(regex))
        if (match[0] !== "") {
          found = match.index;
          break;
        }
      const at = found === undefined ? null : text.placeOf(found, false);
      if (!at) return false;
      pending = undefined;
      recentered = undefined;
      selection.collapse(...at);
      marked = false;
      // The point only rests there, as after a move by blocks: RET follows no link at it.
      resting = at;
      const box = boxAt(...at);
      const { top, bottom, scroller } = options.area(block);
      if (box) scroller.scrollTop += (box.top + box.bottom - top - bottom) / 2;
      draw();
      return true;
    },
    recenter,
    put,
    enterAt(element) {
      const [next] = texts(element, "forward");
      const [before] = texts(element, "backward");
      if (next && element.contains(next)) put(edgeOf(next, "backward"));
      else if (before) put(edgeOf(before, "forward"));
      else if (next) put(edgeOf(next, "backward"));
    },
    restoreTo(saved) {
      pending = saved;
      restore();
    },
    parts: () => [...new Set(allBlocks().map(options.part))],
    part: () => {
      const block = options.block();
      return block ? options.part(block) : null;
    },
    toPartEdge,
    intoPart(part, direction) {
      pending = undefined;
      const blocks = blocksOf(part);
      const block = direction === "forward" ? blocks[0] : blocks.at(-1);
      if (block?.dataset.key === undefined) return false;
      const saved = lastIn.get(part);
      const selection = document.getSelection();
      const inPart = (place: Place) =>
        isRendered(place) && blocks.includes(blockOf(place[0]) as HTMLElement);
      if (selection && saved && inPart(saved.anchor) && inPart(saved.focus)) {
        const [anchor, anchorAt] = saved.anchor;
        const [focus, focusAt] = saved.focus;
        selection.setBaseAndExtent(
          anchor,
          Math.min(anchorAt, anchor.length),
          focus,
          Math.min(focusAt, focus.length),
        );
        marked = saved.marked;
        settle();
        resting = null;
        return true;
      }
      options.select(block.dataset.key);
      toEdge("backward");
      resting = null;
      return true;
    },
    toLink(direction) {
      pending = undefined;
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
    fromPanel: (command, count = 1) =>
      options.hold(() => {
        pending = undefined;
        // M-< goes to the start of the part above the prompt box, as at
        // the start of each part (toPartEdge).
        if (command === "beginning-of-buffer") {
          const part = [...new Set(allBlocks().map(options.part))].at(-1);
          if (part) toPartEdge(part, "backward");
          return;
        }
        options.selectEdge("last");
        const ends = blockEnds();
        const selection = document.getSelection();
        if (!ends || !selection) return;
        selection.collapse(...edgeOf(ends.last, "forward"));
        marked = false;
        if (command === "previous-line")
          selection.modify("move", "backward", "lineboundary");
        settle();
        const remaining =
          command === "previous-line" || command === "backward-char"
            ? count - 1
            : count;
        if (remaining > 0)
          (commands as Record<string, (arg?: PrefixArg) => unknown>)[command]?.(
            { kind: "number", value: remaining },
          );
      }),
  };
}
