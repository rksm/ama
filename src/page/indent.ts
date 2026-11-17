// TAB and S-TAB in the prompt box move the lines of the cursor or the
// selection in and out, as Markdown lists want. A list item nests under the
// item above it at its own level: its marker moves to that item's text. It
// moves back out to the place of its parent, the item above it with less
// indent. Any other line moves by two spaces. A numbered item that moved
// takes the number after the numbered item above it at its new level, or 1
// when it nested, and the numbered items after it count on from there. This rule lives
// apart from the DOM code, so tests can run it.

/** A list item: its indent, its marker, such as "-" or "2.", and the spaces after it. */
const ITEM = /^( *)([-*+]|(\d+)([.)]))( +|$)/;

/** A change to a text: the text from `from` to `to` becomes `text`, and the selection runs from `start` to `end` of the new text. */
export type Shift = {
  from: number;
  to: number;
  text: string;
  start: number;
  end: number;
};

/** Moves the lines that the selection from `start` to `end` touches in or out. */
export function shiftLines(
  value: string,
  start: number,
  end: number,
  direction: "in" | "out",
): Shift {
  const lines = value.split("\n");
  // The lines of the selection, from `first` to `last`. A selection that
  // ends at a line's start leaves that line alone.
  const lineOf = (index: number) =>
    value.slice(0, index).split("\n").length - 1;
  const first = lineOf(start);
  const last = Math.max(first, lineOf(end > start ? end - 1 : end));

  const indent = indentOf(lines[first] ?? "");
  // Whether the lines nest under the item above: then a numbered item
  // starts a new list at 1.
  let nests = false;
  let to: number;
  if (direction === "in") {
    const above = ITEM.test(lines[first] ?? "")
      ? sibling(lines, first, indent)
      : undefined;
    const item = above && indentOf(above) === indent && ITEM.exec(above);
    nests = Boolean(item);
    to = item ? item[0].length : indent + 2;
  } else {
    const parent = lines
      .slice(0, first)
      .findLast((line) => line.trim() && indentOf(line) < indent);
    to =
      parent && ITEM.test(parent) ? indentOf(parent) : Math.max(0, indent - 2);
  }
  const by = to - indent;

  const shifted = lines.map((line, i) => {
    if (i < first || i > last || (line === "" && last > first)) return line;
    const own = indentOf(line);
    return " ".repeat(Math.max(0, own + by)) + line.slice(own);
  });
  // The moved items take new numbers, and the items after them count on.
  for (let i = first; i < shifted.length; i++) {
    const line = shifted[i] ?? "";
    const item = ITEM.exec(line);
    const [whole = "", spaces = "", , own, delimiter, after = ""] = item ?? [];
    if (!own) continue;
    const before = sibling(shifted, i, spaces.length) ?? "";
    const previous = ITEM.exec(before)?.[3];
    let number = Number(own);
    if (previous && indentOf(before) === spaces.length)
      number = Number(previous) + 1;
    else if (nests && i <= last) number = 1;
    shifted[i] =
      `${spaces}${number}${delimiter}${after}${line.slice(whole.length)}`;
  }

  // The change runs from the first line to the last one that changed.
  let lastChanged = shifted.length - 1;
  while (lastChanged > last && shifted[lastChanged] === lines[lastChanged])
    lastChanged--;
  const startOf = (list: string[], line: number) =>
    list.slice(0, line).reduce((sum, text) => sum + text.length + 1, 0);
  const from = startOf(lines, first);
  // A place keeps its distance to the end of its line, so the cursor stays
  // in the same spot of the line's text.
  const place = (index: number) => {
    const line = lineOf(index);
    const fromEnd = startOf(lines, line + 1) - 1 - index;
    const length = shifted[line]?.length ?? 0;
    return startOf(shifted, line) + Math.max(0, length - fromEnd);
  };
  return {
    from,
    to: startOf(lines, lastChanged + 1) - 1,
    text: shifted.slice(first, lastChanged + 1).join("\n"),
    start: place(start),
    end: place(end),
  };
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * The nearest line above line `at` that may be a sibling of a line with
 * this indent: blank lines and lines with more indent, such as an item's
 * children and its wrapped text, do not count.
 */
function sibling(
  lines: readonly string[],
  at: number,
  indent: number,
): string | undefined {
  return lines
    .slice(0, at)
    .findLast((line) => line.trim() && indentOf(line) <= indent);
}
