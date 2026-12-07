// Shared rendered <-> edit transition helpers (ORG-NOTES.org D19), unified
// across conversation blocks, note cards, and the notes page's document.
//
// The one rule: leaving rendered view captures the cursor's place in source
// and its line's viewport top (or, when the cursor is scrolled out of view,
// the first visible line in the reading area). Entering edit mode sets the
// cursor there and scrolls the editor (and any enclosing scroller) so that
// line stays at the same viewport top. Leaving edit mode does the inverse.

import type { TextEditor } from "./agent-panel.ts";
import { measureField, visibleFieldLines } from "./avy-ui.ts";
import { copyLines } from "./copilot.ts";
import type { SourceMap } from "./markdown-map.ts";
import { caretOf, type Rendered, sourceOf } from "./org.ts";

export type { SourceMap } from "./markdown-map.ts";

/** A source character offset and its visual line's viewport top, in pixels. */
export interface EditAnchor {
  pos: number;
  y: number;
}

/** Where a rendered view or editor stood before switching modes. */
export interface EditPlace {
  cursor: number | null;
  anchor: EditAnchor | null;
}

/** Vertical reading bounds in viewport coordinates. */
export interface ReadingArea {
  top: number;
  bottom: number;
}

/** Adapts org.ts's Rendered document or card into the shared SourceMap contract. */
export function orgSourceMap(rendered: Rendered): SourceMap {
  return {
    text: rendered.text,
    root: rendered.root,
    sourceOf: (node, offset) => sourceOf(rendered, node, offset),
    caretOf: (pos) => caretOf(rendered, pos),
  };
}

/**
 * The viewport `top` of a DOM caret `(node, offset)`, handling normal
 * characters, end-of-node carets, and newlines inside `<pre>`.
 */
export function caretTop(node: Text, offset: number): number | null {
  const range = document.createRange();
  const { data } = node;
  if (offset < data.length && data[offset] !== "\n") {
    range.setStart(node, offset);
    range.setEnd(node, offset + 1);
    const box = range.getClientRects()[0];
    if (box) return box.top;
  }
  if (offset > 0 && data[offset - 1] !== "\n") {
    range.setStart(node, offset - 1);
    range.setEnd(node, offset);
    const box = [...range.getClientRects()].at(-1);
    if (box) return box.top;
  }
  range.setStart(node, Math.min(offset, data.length));
  range.setEnd(node, Math.min(offset + 1, data.length));
  const box = range.getClientRects()[0] ?? range.getBoundingClientRect();
  if (box.height > 0 || box.top > 0) return box.top;
  return node.parentElement?.getBoundingClientRect().top ?? null;
}

/**
 * The viewport `top` of source offset `pos` in a TextEditor (org-editor or
 * OverType Markdown editor), syncing the preview copy's scroll first so
 * measurements never lag behind the textarea.
 */
export function editorTopOf(editor: TextEditor, pos: number): number | null {
  editor.scrollTop = editor.box.scrollTop;
  const value = editor.box.value;
  const at = Math.max(0, Math.min(pos, value.length));
  const { rangeOf } = measureField(editor.box);
  if (editor.org) {
    const line = editor.org.lineAt(at);
    const [from, to] = line.part;
    const range =
      at < to
        ? rangeOf([at, at + 1])
        : at > from
          ? rangeOf([at - 1, at])
          : null;
    return (range?.getClientRects()[0] ?? line.element.getBoundingClientRect())
      .top;
  }
  const from = value.lastIndexOf("\n", at - 1) + 1;
  const nl = value.indexOf("\n", at);
  const to = nl < 0 ? value.length : nl;
  if (at < to) {
    const box = rangeOf([at, at + 1])?.getClientRects()[0];
    if (box) return box.top;
  }
  if (at > from) {
    const rects = rangeOf([at - 1, at])?.getClientRects();
    const box = rects?.[rects.length - 1];
    if (box) return box.top;
  }
  // Empty line (from === to): OverType puts `&nbsp;` in its div, or fall back to the line element.
  const emptyBox = rangeOf([at, at + 1])?.getClientRects()[0];
  if (emptyBox) return emptyBox.top;
  let lineNo = 0;
  for (
    let i = value.indexOf("\n");
    i >= 0 && i < from;
    i = value.indexOf("\n", i + 1)
  )
    lineNo++;
  return (
    copyLines(editor.editor.preview)[lineNo]?.element.getBoundingClientRect()
      .top ?? editor.box.getBoundingClientRect().top
  );
}

/**
 * Finds the first visible text anchor inside `map.root` within `area`, used
 * when the rendered cursor is absent or scrolled outside `area`.
 */
function firstVisibleAnchor(
  map: SourceMap,
  area: ReadingArea,
): EditAnchor | null {
  const rootRect = map.root.getBoundingClientRect();
  if (rootRect.bottom <= area.top || rootRect.top >= area.bottom) return null;

  // When the start of the rendered block is in view, start at offset 0.
  if (rootRect.top >= area.top - 1) {
    const first = map.caretOf(0);
    const y = first ? caretTop(first.node, first.offset) : rootRect.top;
    return y !== null ? { pos: 0, y } : null;
  }

  // Scrolled into the block: probe the left edge of the text just below area.top.
  const probeX = Math.min(rootRect.left + 1, rootRect.right - 1);
  for (const dy of [4, 16, 28]) {
    const probeY = area.top + dy;
    if (probeY >= Math.min(area.bottom, rootRect.bottom)) break;
    const hit = document.caretPositionFromPoint(probeX, probeY);
    if (!hit || !map.root.contains(hit.offsetNode)) continue;
    const pos = map.sourceOf(hit.offsetNode, hit.offset);
    const caret = map.caretOf(pos);
    const y =
      hit.offsetNode instanceof Text
        ? caretTop(hit.offsetNode, hit.offset)
        : caret
          ? caretTop(caret.node, caret.offset)
          : null;
    if (y !== null && y >= area.top - 1 && y < area.bottom) return { pos, y };
  }

  // Fallback: walk visible text nodes to find the first line overlapping area.top.
  const range = document.createRange();
  const walker = document.createTreeWalker(map.root, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const node = current as Text;
    if (!node.data.trim() || node.parentElement?.closest("button")) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (rect.height <= 0 || rect.bottom <= area.top + 1) continue;
      if (rect.top >= area.bottom) return null;
      const pos = map.sourceOf(node, 0);
      return { pos, y: rect.top };
    }
  }
  return null;
}

/**
 * Captures the rendered cursor and viewport anchor before switching into edit
 * mode: the cursor itself when visible in `area`, or else the first visible
 * text at `area.top`.
 */
export function renderedAnchor(map: SourceMap, area: ReadingArea): EditPlace {
  const selection = document.getSelection();
  const focus = selection?.focusNode;
  let cursor: number | null = null;
  if (focus && map.root.contains(focus)) {
    cursor = map.sourceOf(focus, selection.focusOffset);
    const caret = map.caretOf(cursor);
    const y =
      focus instanceof Text
        ? caretTop(focus, selection.focusOffset)
        : caret
          ? caretTop(caret.node, caret.offset)
          : null;
    if (y !== null && y >= area.top - 1 && y < area.bottom)
      return { cursor, anchor: { pos: cursor, y } };
  }
  return { cursor, anchor: firstVisibleAnchor(map, area) };
}

/**
 * Captures the editor's cursor and viewport anchor before switching back to
 * rendered view: the cursor itself when visible in the editor and `area`, or
 * else the first visible line in the editor.
 */
export function editorAnchor(
  editor: TextEditor,
  area: ReadingArea,
): { cursor: number; anchor: EditAnchor | null } {
  const { box } = editor;
  const cursor =
    box.selectionDirection === "backward"
      ? box.selectionStart
      : box.selectionEnd;
  const boxRect = box.getBoundingClientRect();
  const visTop = Math.max(area.top, boxRect.top);
  const visBottom = Math.min(area.bottom, boxRect.bottom);
  const y = editorTopOf(editor, cursor);
  if (y !== null && y >= visTop - 1 && y < visBottom)
    return { cursor, anchor: { pos: cursor, y } };

  const frame = new DOMRect(
    boxRect.left,
    visTop,
    boxRect.width,
    Math.max(0, visBottom - visTop),
  );
  const first = editor.org
    ? editor.org.shown(frame)[0]?.[0]
    : visibleFieldLines(box)
        ?.find((line) => {
          const ly = editorTopOf(editor, line.index());
          return ly !== null && ly >= visTop - 1;
        })
        ?.index();
  if (first !== undefined) {
    const fy = editorTopOf(editor, first);
    if (fy !== null) return { cursor, anchor: { pos: first, y: fy } };
  }
  return { cursor, anchor: y !== null ? { pos: cursor, y } : null };
}

/**
 * Scrolls an inline bounded editor (conversation block editor or card editor)
 * and its enclosing `scroller` so `anchor.pos` lands at viewport height
 * `anchor.y` while keeping `anchor.y` visible inside the textarea's content box.
 */
export function alignInlineEditor(
  editor: TextEditor,
  anchor: EditAnchor,
  scroller: HTMLElement,
  area: ReadingArea,
): void {
  const { box } = editor;
  editor.scrollTop = 0;
  const boxRect = box.getBoundingClientRect();
  const charTop = editorTopOf(editor, anchor.pos);
  if (charTop === null) return;
  const offset = charTop - boxRect.top;
  const style = getComputedStyle(box);
  const lineHeight = Number.parseFloat(style.lineHeight) || 25;
  const padTop = Number.parseFloat(style.paddingTop) || 0;
  const padBottom = Number.parseFloat(style.paddingBottom) || 0;
  const minBoxTop = anchor.y + lineHeight + padBottom - box.clientHeight;
  const maxBoxTop = anchor.y - padTop;
  const targetBoxTop = Math.min(
    maxBoxTop,
    Math.max(minBoxTop, Math.max(boxRect.top, area.top)),
  );
  editor.scrollTop = targetBoxTop + offset - anchor.y;
  scroller.scrollTop += boxRect.top + offset - anchor.y - box.scrollTop;
}

/**
 * Places the rendered cursor at `cursor` (via `put`) and adjusts `scroller` so
 * `anchor.pos` stands at viewport height `anchor.y`.
 */
export function alignRendered(
  map: SourceMap,
  scroller: HTMLElement,
  cursor: number | null,
  anchor: EditAnchor | null,
  put: (caret: { node: Text; offset: number }) => void,
): void {
  const caret = cursor === null ? null : map.caretOf(cursor);
  if (caret) put(caret);
  if (!anchor) return;
  const at = map.caretOf(anchor.pos);
  const now = at && caretTop(at.node, at.offset);
  if (now !== null) scroller.scrollTop += now - anchor.y;
}

/**
 * Focuses an editor's textarea without scrolling. A modal dialog that returned
 * focus from a keydown handler can leave Chrome unable to type into a field
 * until it blurs first (docs/lessons.md).
 */
export function focusEditor(box: HTMLTextAreaElement): void {
  box.blur();
  box.focus({ preventScroll: true });
}

/**
 * Blurs focus inside `host` (the editor's container or textarea) before
 * removing it from the DOM, so `focusout` fires synchronously and clears
 * `keys-elsewhere` immediately.
 */
export function blurEditor(host: HTMLElement): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && host.contains(active)) active.blur();
}
