// The editor of org source (ORG-NOTES.org, "The notes page"): the prompt
// box's editor, OverType, whose copy of its text shows org's colors in place
// of OverType's Markdown. The copy holds a row per line, with exactly the
// line's characters in spans that only color them, so it wraps as the text
// field does.
//
// The one idea: a key redraws only the rows whose text or kind changed. A
// line's kind depends only on the lines of its section, from one heading to
// the next, since no block or drawer reaches past a heading (org.ts). So a
// change reads only the sections that hold it. The kinds come from the
// shared parser's blocks, and the colors of links and marks from its inline,
// so the source shows what the rendered document shows.

import {
  blocks,
  inline,
  type Org,
  parseOrg,
  type TodoWords,
} from "../shared/org.ts";
import {
  changeLevel,
  moveSubtree,
  newHeading,
  OrgEditError,
  type OutlineEdit,
} from "../shared/org-edit.ts";
import { MARK_LINE } from "../view/org.ts";
import { esc } from "./html.ts";
import type { Region } from "./keyboard.ts";

/**
 * What a line of org source is, which decides its row's colors: a heading,
 * the planning line under it, a drawer's line, a keyword, the first or last
 * line of a block (a fence), a line of a source or a quote block, a table's
 * row, a list's line, a horizontal rule, or plain text.
 */
export type LineKind =
  | "heading"
  | "planning"
  | "drawer"
  | "keyword"
  | "fence"
  | "source"
  | "quote"
  | "table"
  | "list"
  | "rule"
  | "text";

/** The lines of an org text: where each starts, and its kind. */
export interface OrgLines {
  text: string;
  starts: number[];
  kinds: LineKind[];
}

/** The rows that a change draws again: the old lines [from, oldTo) gave way to the new lines [from, newTo). */
export interface Change {
  from: number;
  oldTo: number;
  newTo: number;
}

/** A heading's line: stars and a space (headingLevel in org.ts). */
const HEADING = /^\*+ /;
/** The planning line, which counts only right under its heading. */
const PLANNING = /^[ \t]*(?:CLOSED|SCHEDULED|DEADLINE):/;

/** Where each line of the text starts. */
function startsOf(text: string, from = 0, to = text.length): number[] {
  const starts = [from];
  for (let at = text.indexOf("\n", from); at >= 0 && at < to; ) {
    starts.push(at + 1);
    at = text.indexOf("\n", at + 1);
  }
  return starts;
}

/** The text of line `i`, without its line break. */
function lineOf(text: string, starts: number[], i: number): string {
  const end =
    i + 1 < starts.length ? (starts[i + 1] as number) - 1 : text.length;
  return text.slice(starts[i], end);
}

/** The line that holds the character at `index`: the last one that starts at or before it. */
function lineIndex(starts: number[], index: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((starts[middle] as number) <= index) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * The kinds of the lines [from, to), where line `from` is a heading or the
 * text's first line, and line `to` a heading or the end.
 */
function kindsOf(
  text: string,
  starts: number[],
  from: number,
  to: number,
): LineKind[] {
  const kinds: LineKind[] = [];
  const line = (i: number) => lineOf(text, starts, i);
  const startOf = (i: number) =>
    i < starts.length ? (starts[i] as number) : text.length;
  for (let i = from; i < to; ) {
    if (HEADING.test(line(i))) {
      kinds.push("heading");
      i++;
      if (i < to && PLANNING.test(line(i))) {
        kinds.push("planning");
        i++;
      }
    }
    // The heading's own text, up to the next heading.
    let end = i;
    while (end < to && !HEADING.test(line(end))) end++;
    let k = i;
    for (const piece of blocks(text, startOf(i), startOf(end))) {
      for (; startOf(k) < piece.start; k++) kinds.push("text");
      const fenced = piece.type === "code" || piece.type === "quote";
      const kind: LineKind =
        piece.type === "code"
          ? "source"
          : piece.type === "paragraph"
            ? "text"
            : piece.type;
      // A block's first and last lines are its fences.
      for (const first = k; k < end && startOf(k) < piece.end; k++)
        kinds.push(
          fenced && (k === first || startOf(k + 1) >= piece.end)
            ? "fence"
            : kind,
        );
    }
    for (; k < end; k++) kinds.push("text");
    i = end;
  }
  return kinds;
}

/** The lines of a text, read whole. */
export function orgLines(text: string): OrgLines {
  const starts = startsOf(text);
  return { text, starts, kinds: kindsOf(text, starts, 0, starts.length) };
}

/**
 * The length of the text that `a` and `b` share at their start, up to
 * `max`. A comparison of two slices runs in native code, so the text goes
 * in large steps first: 2 MB take about 0.1 ms.
 */
function sharedStart(a: string, b: string, max: number): number {
  let i = 0;
  for (const step of [65536, 4096, 256, 16])
    while (i + step <= max && a.slice(i, i + step) === b.slice(i, i + step))
      i += step;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/** The length of the text that `a` and `b` share at their end, as sharedStart. */
function sharedEnd(a: string, b: string, max: number): number {
  const [m, n] = [a.length, b.length];
  let i = 0;
  for (const step of [65536, 4096, 256, 16])
    while (
      i + step <= max &&
      a.slice(m - i - step, m - i) === b.slice(n - i - step, n - i)
    )
      i += step;
  while (i < max && a.charCodeAt(m - i - 1) === b.charCodeAt(n - i - 1)) i++;
  return i;
}

/**
 * Brings `lines` to the text `next`, and says which rows to draw again, or
 * null when the text is the same. It reads the lines that changed and the
 * sections around them, plus a comparison of the two texts in native code.
 */
export function updateLines(lines: OrgLines, next: string): Change | null {
  const { text: old, starts: oldStarts, kinds: oldKinds } = lines;
  if (next === old) return null;
  const shared = sharedStart(old, next, Math.min(old.length, next.length));
  const end = sharedEnd(old, next, Math.min(old.length, next.length) - shared);
  // The old lines [a, b) changed. In the new text, the lines from line a's
  // start to the end of the line where the change ends take their place.
  const a = lineIndex(oldStarts, shared);
  const b = lineIndex(oldStarts, old.length - end) + 1;
  let changeEnd = next.indexOf("\n", next.length - end);
  if (changeEnd < 0) changeEnd = next.length;
  const added = startsOf(next, oldStarts[a], changeEnd);
  const shift = added.length - (b - a);
  const delta = next.length - old.length;
  const starts = [
    ...oldStarts.slice(0, a),
    ...added,
    ...oldStarts.slice(b).map((start) => start + delta),
  ];
  const line = (i: number) => lineOf(next, starts, i);
  const oldLine = (i: number) => lineOf(old, oldStarts, i);

  // The sections that hold the change, whose lines take their kinds anew.
  // Line a's section starts above it, unless line a stays a heading: a
  // heading that comes or goes changes where the section above it ends.
  let from = a;
  if (!(HEADING.test(oldLine(a)) && HEADING.test(line(a)))) {
    while (from > 0 && !HEADING.test(line(from - 1))) from--;
    if (from > 0) from--;
  }
  let to = a + added.length;
  while (to < starts.length && !HEADING.test(line(to))) to++;
  const kinds = [
    ...oldKinds.slice(0, from),
    ...kindsOf(next, starts, from, to),
    ...oldKinds.slice(to - shift),
  ];

  // Of these lines, those that kept their text and their kind keep their rows.
  const same = (i: number, j: number) =>
    kinds[i] === oldKinds[j] && line(i) === oldLine(j);
  while (from < to && from < to - shift && same(from, from)) from++;
  while (to > from && to - shift > from && same(to - 1, to - 1 - shift)) to--;

  lines.text = next;
  lines.starts = starts;
  lines.kinds = kinds;
  return { from, oldTo: to - shift, newTo: to };
}

/**
 * The HTML of a line's row: the line's own characters, in spans that color
 * them. An empty row holds a non-breaking space for its height, as
 * OverType's rows do.
 */
export function rowHtml(line: string, kind: LineKind, todo: TodoWords): string {
  if (!line) return "&nbsp;";
  const span = (name: string, html: string) =>
    html && `<span class="org-${name}">${html}</span>`;
  // An overlap's marks stand out in any kind of line, so their equal signs
  // do not read as verbatim text.
  if (MARK_LINE.test(line)) return span("conflict", esc(line));
  switch (kind) {
    case "heading": {
      const heading = parseOrg(line, todo).headings[0];
      if (!heading) return inlineHtml(line);
      const { level, todo: word, done, todoAt, titleAt, title } = heading;
      const titleEnd = titleAt + title.length;
      return (
        span("stars", esc(line.slice(0, level))) +
        esc(line.slice(level, todoAt)) +
        (word ? span(done ? "done" : "todo", esc(word)) : "") +
        esc(line.slice(todoAt + (word?.length ?? 0), titleAt)) +
        span("heading", inlineHtml(line.slice(titleAt, titleEnd))) +
        span("tags", esc(line.slice(titleEnd)))
      );
    }
    case "keyword": {
      const colon = line.indexOf(":") + 1;
      return span("key", esc(line.slice(0, colon))) + esc(line.slice(colon));
    }
    case "list": {
      const bullet = BULLET.exec(line)?.[0] ?? "";
      return (
        span("bullet", esc(bullet)) + inlineHtml(line.slice(bullet.length))
      );
    }
    case "table":
      if (/^[ \t]*\|-/.test(line)) return span("bar", esc(line));
      return line
        .split("|")
        .map((cell) => inlineHtml(cell))
        .join('<span class="org-bar">|</span>');
    case "quote":
      return span("quote", inlineHtml(line));
    case "text":
      return inlineHtml(line);
    default:
      return span(kind, esc(line));
  }
}

/** A list item's bullet and its check box (ITEM in org.ts). */
const BULLET = /^[ \t]*(?:[-+*]|\d+[.)])(?:[ \t]+\[[ Xx-]\])?(?=[ \t]|$)/;

/** A run of text with its links and marks colored, with their markup. */
function inlineHtml(text: string): string {
  let html = "";
  /** Where the next piece's markup starts: the plain text covers every character between pieces. */
  let at = 0;
  for (const piece of inline(text, 0)) {
    const end =
      piece.at +
      piece.text.length +
      (piece.kind === "text" ? 0 : piece.kind === "link" ? 2 : 1);
    const part = esc(text.slice(at, end));
    html +=
      piece.kind === "text"
        ? part
        : `<span class="org-${piece.kind}">${part}</span>`;
    at = end;
  }
  return html + esc(text.slice(at));
}

/**
 * The copy of an org editor's text (createTextEditor's option `org`). It
 * takes the place of OverType's redraw.
 */
export interface OrgCopy {
  /** Draws the rows of the lines that changed since the last call, and then the editor's layers. */
  redraw(): void;
  /** Sets the file's TODO words: a heading's first word shows as one only when it is one. */
  setTodoWords(words: TodoWords): void;
  /** The line that holds the character at `index`: its row, and its part of the text. */
  lineAt(index: number): { element: HTMLElement; part: Region };
  /** The parts of the text of the lines whose rows show in `frame`, the text field's box. */
  shown(frame: DOMRect): Region[];
}

/**
 * The rows stand in groups of this many: Chrome lays out each child of a
 * block again when one of them changes, which took 17 ms for one row's
 * change among 58,000 rows, and 0.2 ms in groups of 512.
 */
const GROUP = 512;

/** Each org copy, by its OverType copy element, for the lookups of avy-ui.ts and copilot.ts. */
const copies = new WeakMap<Element, OrgCopy>();

/** The org copy whose rows `preview` holds, or undefined for OverType's own copy. */
export const orgCopyOf = (preview: Element): OrgCopy | undefined =>
  copies.get(preview);

export function createOrgCopy(options: {
  box: HTMLTextAreaElement;
  /** OverType's copy of the text, and its placeholder, which shows while the text is empty. */
  preview: HTMLElement;
  placeholder: HTMLElement | null;
  todo: TodoWords;
  /** Draws the editor's layers over the rows, such as Copilot's suggestion. */
  drawn: () => void;
}): OrgCopy {
  const { box, preview, placeholder } = options;
  let todo = options.todo;
  const lines = orgLines("");
  /** The row of each line. Empty until the first redraw builds them all. */
  let rows: HTMLElement[] = [];
  const html = (i: number) =>
    rowHtml(
      lineOf(lines.text, lines.starts, i),
      lines.kinds[i] as LineKind,
      todo,
    );
  preview.classList.add("org-copy");

  function replaceRows({ from, oldTo, newTo }: Change): void {
    // The rows that stay take their new text in place. The others go, or
    // come into the group of the row after them, or of the last row.
    const kept = Math.min(oldTo, newTo);
    for (let i = from; i < kept; i++)
      (rows[i] as HTMLElement).innerHTML = html(i);
    const after = rows[oldTo];
    const fresh: HTMLElement[] = [];
    const fragment = document.createDocumentFragment();
    for (let i = kept; i < newTo; i++) {
      const row = document.createElement("div");
      row.innerHTML = html(i);
      fresh.push(row);
      fragment.append(row);
    }
    if (after) after.before(fragment);
    else (rows.at(-1)?.parentElement ?? preview).append(fragment);
    for (const row of rows.slice(kept, oldTo)) row.remove();
    rows = [...rows.slice(0, kept), ...fresh, ...rows.slice(oldTo)];
  }

  const copy: OrgCopy = {
    redraw() {
      const value = box.value;
      if (placeholder) placeholder.style.display = value ? "none" : "";
      const change = updateLines(lines, value);
      // A new text, or a large paste, builds the copy again, so that each
      // group stays small.
      if (!rows.length || (change && change.newTo - change.from > GROUP)) {
        let groups = "";
        for (let start = 0; start < lines.starts.length; start += GROUP) {
          const end = Math.min(start + GROUP, lines.starts.length);
          groups += '<div class="org-group">';
          for (let i = start; i < end; i++) groups += `<div>${html(i)}</div>`;
          groups += "</div>";
        }
        preview.innerHTML = groups;
        rows = [...preview.querySelectorAll<HTMLElement>(".org-group > div")];
      } else if (change) replaceRows(change);
      options.drawn();
    },
    setTodoWords(words) {
      todo = words;
      lines.kinds.forEach((kind, i) => {
        if (kind === "heading") (rows[i] as HTMLElement).innerHTML = html(i);
      });
      options.drawn();
    },
    lineAt(index) {
      const i = lineIndex(lines.starts, index);
      const start = lines.starts[i] as number;
      const text = lineOf(lines.text, lines.starts, i);
      return {
        element: rows[i] as HTMLElement,
        part: [start, start + text.length],
      };
    },
    shown(frame) {
      // The rows stand in the text's order, so a search by halves finds the first that shows.
      let low = 0;
      let high = rows.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        const row = rows[middle] as HTMLElement;
        if (row.getBoundingClientRect().bottom <= frame.top) low = middle + 1;
        else high = middle;
      }
      const parts: Region[] = [];
      for (let i = low; i < rows.length; i++) {
        if (
          (rows[i] as HTMLElement).getBoundingClientRect().top >= frame.bottom
        )
          break;
        parts.push(copy.lineAt(lines.starts[i] as number).part);
      }
      return parts;
    },
  };
  copies.set(preview, copy);
  return copy;
}

/** The outline keys of an edit (D46), by their commands' names (keys.ts, OUTLINE). */
const OUTLINE_EDITS = {
  "promote-heading": (org, at, top) => changeLevel(org, at, -1, top),
  "demote-heading": (org, at, top) => changeLevel(org, at, 1, top),
  "move-subtree-up": (org, at) => moveSubtree(org, at, -1),
  "move-subtree-down": (org, at) => moveSubtree(org, at, 1),
  "insert-heading": (org, at, top) => newHeading(org, at, top),
} satisfies Record<
  string,
  (org: Org, at: number, top: number) => OutlineEdit | null
>;

export type OutlineCommand = keyof typeof OUTLINE_EDITS;

/**
 * Runs an outline key on an edit's text field, at its cursor, with `top`
 * as the least level of a heading. The splice goes in by insertText, which
 * keeps the undo history and sends the input event that the copy redraws
 * on. Returns why it changed nothing, or null.
 */
export function runOutline(
  box: HTMLTextAreaElement,
  command: OutlineCommand,
  todo: TodoWords,
  top = 1,
): string | null {
  let edit: OutlineEdit | null;
  try {
    edit = OUTLINE_EDITS[command](
      parseOrg(box.value, todo),
      box.selectionStart,
      top,
    );
  } catch (err) {
    if (err instanceof OrgEditError) return err.message;
    throw err;
  }
  if (!edit) return "The cursor is on no heading's line";
  box.setSelectionRange(edit.from, edit.to);
  document.execCommand("insertText", false, edit.text);
  box.setSelectionRange(edit.cursor, edit.cursor);
  return null;
}
