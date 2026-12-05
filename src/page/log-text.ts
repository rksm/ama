// The log's rows as one text with a cursor (CursorText in keyboard.ts), for
// a search (C-s, C-r) and avy (avy-ui.ts): a line per row, which holds the
// row's labels and its text as the row shows them. The log has no cursor
// in a text. Its cursor is the selected row, so a match or a jump selects
// its row, and the search shows its match as the document's selection.

import type { CursorText, Region } from "./keyboard.ts";

/** What the text needs of the log's list of rows. */
interface Rows {
  /** The key of the selected row. */
  selected(): string | undefined;
  /** Selects a row and scrolls it into view. */
  select(key: string): void;
  /** Whether the log has the keys. */
  here(): boolean;
}

/** A row's line: where it starts in the text, and its text nodes, each with its start. */
interface Line {
  key: string;
  row: HTMLElement;
  start: number;
  end: number;
  pieces: { node: Text; start: number }[];
}

/** The text of the rows in `box` as they show now. A render of the rows ends it (here). */
export function rowsText(box: HTMLElement, rows: Rows): CursorText {
  const lines: Line[] = [];
  const texts: string[] = [];
  let length = 0;
  for (const row of box.querySelectorAll<HTMLElement>(".log-row[data-key]")) {
    const walker = document.createTreeWalker(
      row.querySelector(".main") ?? row,
      NodeFilter.SHOW_TEXT,
    );
    // A space stands between a label and the text after it.
    const pieces: Line["pieces"] = [];
    const start = length;
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (pieces.length) length += 1;
      pieces.push({ node, start: length });
      length += node.data.length;
    }
    texts.push(pieces.map(({ node }) => node.data).join(" "));
    lines.push({ key: row.dataset.key ?? "", row, start, end: length, pieces });
    // The line's end.
    length += 1;
  }
  const value = texts.join("\n");
  const lineAt = (index: number) =>
    lines.findLast((line) => line.start <= index) ?? lines[0];
  /** The text node and the offset in it of a place, or null in a row without text. */
  const placeOf = (index: number): [Text, number] | null => {
    const piece = lineAt(index)?.pieces.findLast((p) => p.start <= index);
    return piece
      ? [piece.node, Math.min(index - piece.start, piece.node.length)]
      : null;
  };
  const rangeOf = ([from, to]: Region): Range | null => {
    const start = placeOf(from);
    const end = placeOf(to);
    if (!start || !end) return null;
    const range = document.createRange();
    range.setStart(...start);
    range.setEnd(...end);
    return range;
  };
  const selectRow = (index: number) => {
    const line = lineAt(index);
    if (line) rows.select(line.key);
  };
  /** The cursor: where the last match or jump put it, or else the selected row's start. */
  let cursor: number | undefined;
  /** The document's selection, while it shows the search's match in a row. */
  const shown = () => {
    const selection = getSelection();
    return selection?.anchorNode && box.contains(selection.anchorNode)
      ? selection
      : null;
  };
  return {
    value,
    here: () =>
      rows.here() &&
      lines.every((line) => line.row.isConnected) &&
      box.querySelectorAll(".log-row[data-key]").length === lines.length,
    focus: () => {},
    visible: () => {
      const view = (box.closest(".buffer") ?? box).getBoundingClientRect();
      return lines.flatMap((line): Region[] => {
        const at = line.row.getBoundingClientRect();
        return at.bottom > view.top && at.top < view.bottom
          ? [[line.start, line.end]]
          : [];
      });
    },
    boxAt: (index) => {
      const range = rangeOf([index, index + 1]);
      // No character shows at a line's end or between two parts of a row.
      const rect = range?.toString() ? range.getClientRects()[0] : undefined;
      if (!rect?.width) return null;
      // Nor where the row cuts a long text short.
      const cut = lineAt(index)?.row.querySelector(".main");
      return cut && rect.right > cut.getBoundingClientRect().right
        ? null
        : rect;
    },
    rangeOf,
    point: () =>
      cursor ?? lines.find((line) => line.key === rows.selected())?.start ?? 0,
    select: (match, backward) => {
      cursor = backward ? match[0] : match[1];
      selectRow(match[0]);
      const range = rangeOf(match);
      if (!range) return;
      const [anchor, focus] = backward
        ? [range.endContainer, range.startContainer]
        : [range.startContainer, range.endContainer];
      const [from, to] = backward
        ? [range.endOffset, range.startOffset]
        : [range.startOffset, range.endOffset];
      getSelection()?.setBaseAndExtent(anchor, from, focus, to);
    },
    moveTo: (at) => {
      cursor = at;
      shown()?.removeAllRanges();
      selectRow(at);
    },
    collapse: () => shown()?.removeAllRanges(),
    ended: () => {},
    lineAt: (index) => {
      const line = lineAt(index);
      return line ? [line.start, line.end] : [0, 0];
    },
    mark: ([from]) => selectRow(from),
  };
}
