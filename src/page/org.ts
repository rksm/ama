// The renderer of an org text for ama's pages (ORG-NOTES.org, "Rendered text
// and source in step"). The one idea, as the parser's (src/shared/org.ts):
// each piece of text that a page shows is an element that holds the source's
// text at its place, character for character, and names that place in its
// attribute data-s. So a cursor converts between the rendered text and the
// source without a search (sourceOf, caretOf). Markup is only left out, never
// rewritten. What is no source text, such as a bullet, a check box, a tag, a
// chip, or a fold mark, is an empty element that org.css draws, so no cursor
// and no selection can reach it.
//
// It has two parts. fileHtml and noteHtml decide what shows and where each
// piece stands, as an HTML text and the list of the pieces, which the tests
// check without a DOM. renderFile and renderNote put that HTML into an
// element, on which the map both ways and the folds work.
//
// What the page reads in the elements:
// - [data-s]: a piece, whose one text node holds the source's text from that
//   place on. The pieces stand in the source's order.
// - [data-b]: a block of pieces, such as a paragraph, a list's row, a table's
//   cell, or a heading's line.
// - section.org-section[data-heading]: a heading's subtree, by where its line
//   starts in the source. It holds the heading's line, .org-h, then its own
//   text, .org-text, then the sections of its children. data-fold says what
//   shows of it (Fold), and .org-leaf marks one with nothing to fold. The
//   line ends with .org-actions, the ⋯ that opens a page's menu of the
//   heading.
// - a.org-link[data-target][data-kind]: a link, with its target and its kind
//   (linkKind).
// - .org-box[data-at][data-box]: a check box, by where its "[" stands in the
//   source, and the character in it.
// - .org-more: what a card leaves out while its root has .org-clip.

import {
  type Block,
  type Heading,
  inline,
  type Org,
  blocks as orgBlocks,
  parseOrg,
  type Run,
} from "../shared/org.ts";

/**
 * What shows of a heading's subtree, after org's names: only its line,
 * its line and its children's sections but not its own text, or all of it.
 */
export type Fold = "folded" | "children" | "open";

/** What S-TAB cycles a file through, as org does. */
export type Cycle = "overview" | "contents" | "all";

/** What a link names: a note (id:, ama:note:), an agent (ama:), a file, a URL, or else something the page does not follow. */
export type LinkKind = "note" | "agent" | "file" | "url" | "other";

/** What shows of the source `text`: the HTML of the root's content, its pieces in their order, and the lines that a card leaves out. */
export interface Layout {
  text: string;
  html: string;
  pieces: Run[];
  more: number;
}

/** A rendered text: its root element, and each piece with its text node, in the same order. */
export interface Rendered extends Layout {
  root: HTMLElement;
  texts: Text[];
}

/** The lines of a note's text that a card shows under its title (D32). */
export const CARD_LINES = 10;

export function linkKind(target: string): LinkKind {
  if (/^id:/i.test(target) || target.startsWith("ama:note:")) return "note";
  if (target.startsWith("ama:")) return "agent";
  if (/^file:/i.test(target) || /^(?:\/|\.\.?\/|~\/)/.test(target))
    return "file";
  if (/^[a-z][a-z\d+.-]*:/i.test(target)) return "url";
  return "other";
}

/** A whole file: the text before its first heading, then each heading's subtree. */
export function fileHtml(org: Org): Layout {
  const { text, headings } = org;
  const w = writer(Number.POSITIVE_INFINITY);
  const first = headings[0]?.start ?? text.length;
  if (/\S/.test(text.slice(0, first))) {
    w.out.push('<div class="org-text">');
    for (const b of orgBlocks(text, 0, first)) block(w, b);
    w.out.push("</div>");
  }
  /** The headings whose sections are open, the innermost last. */
  const open: number[] = [];
  for (const h of headings) {
    while (open.length && open.at(-1) !== h.parent) {
      open.pop();
      w.out.push("</section>");
    }
    const hasText = /\S/.test(text.slice(h.planningAt, h.textEnd));
    const hasChild = headings[h.index + 1]?.parent === h.index;
    heading(w, org, h, hasText, !hasText && !hasChild);
    open.push(h.index);
  }
  w.out.push("</section>".repeat(open.length));
  return { text, html: w.out.join(""), pieces: w.pieces, more: 0 };
}

/**
 * A note's title and text for a card, in the form of a card's edit
 * (noteText in org-edit.ts, D41): the title on the first line, and the text
 * under it, in which a child heading shows as its line of source, stars and
 * all. Each place is one in `text`, so the cursor converts between the card
 * and its edit. The text's elements and pieces that start `lines` lines
 * below the title or later are .org-more, and `more` counts the lines from
 * there to the end (D32).
 */
export function noteHtml(text: string, lines = CARD_LINES): Layout {
  let cut = -1;
  for (let line = 0; line <= lines; line++) {
    cut = text.indexOf("\n", cut + 1);
    if (cut < 0) break;
  }
  const rest = cut < 0 ? "" : text.slice(cut + 1);
  const w = writer(
    cut < 0 || !/\S/.test(rest) ? Number.POSITIVE_INFINITY : cut + 1,
  );
  const titleEnd = text.indexOf("\n");
  w.open("div", "org-note-title", 0, true);
  runs(w, { at: 0, text: titleEnd < 0 ? text : text.slice(0, titleEnd) });
  w.out.push("</div>");
  let from = titleEnd < 0 ? text.length : titleEnd + 1;
  // The parser's rule of a heading line, without the first line, the title.
  const subheadings = parseOrg(text).headings.filter((h) => h.start > 0);
  for (const h of subheadings) {
    for (const b of orgBlocks(text, from, h.start)) block(w, b);
    let lineEnd = text.indexOf("\n", h.start);
    if (lineEnd < 0) lineEnd = text.length;
    w.open("div", "org-subheading", h.start, true);
    w.piece({ at: h.start, text: text.slice(h.start, lineEnd) });
    w.out.push("</div>");
    from = Math.min(lineEnd + 1, text.length);
  }
  for (const b of orgBlocks(text, from, text.length)) block(w, b);
  const more = w.cut < text.length ? rest.split("\n").length : 0;
  return { text, html: w.out.join(""), pieces: w.pieces, more };
}

/**
 * The place of the cursor for the place `pos` in the source `text`: in the
 * piece that holds it, or else, for a place in markup, at the edge of a
 * piece on its line, the next one first, as after a heading's stars, and
 * without one at the nearer edge. Null without pieces.
 */
export function caretAt(
  text: string,
  pieces: Run[],
  pos: number,
): { piece: number; offset: number } | null {
  if (!pieces.length) return null;
  // The last piece that starts at `pos` or before it.
  let low = 0;
  let high = pieces.length - 1;
  let k = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if ((pieces[mid] as Run).at <= pos) {
      k = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  if (k < 0) return { piece: 0, offset: 0 };
  const piece = pieces[k] as Run;
  const end = piece.at + piece.text.length;
  if (pos <= end) return { piece: k, offset: pos - piece.at };
  const next = pieces[k + 1];
  const onLine = (from: number, to: number) =>
    !text.slice(from, to).includes("\n");
  if (
    next &&
    (onLine(pos, next.at) || (!onLine(end, pos) && next.at - pos < pos - end))
  ) {
    return { piece: k + 1, offset: 0 };
  }
  // At the end of the piece, but before its line break, which ends a code line.
  const { length } = piece.text;
  return { piece: k, offset: piece.text.endsWith("\n") ? length - 1 : length };
}

/** The rendered file, with all of it shown. The page parses the file once, for its tree too. */
export function renderFile(org: Org): Rendered {
  const rendered = mount("org-doc org-file", fileHtml(org));
  rendered.root.dataset.cycle = "all";
  return rendered;
}

/** A note's card, which leaves out what is .org-more until the caller takes .org-clip off its root. */
export function renderNote(text: string, lines = CARD_LINES): Rendered {
  const layout = noteHtml(text, lines);
  return mount(`org-doc org-card${layout.more ? " org-clip" : ""}`, layout);
}

function mount(className: string, layout: Layout): Rendered {
  const root = document.createElement("div");
  root.className = className;
  root.innerHTML = layout.html;
  const texts = Array.from(
    root.querySelectorAll("[data-s]"),
    (piece) => piece.firstChild as Text,
  );
  return { ...layout, root, texts };
}

/**
 * The place in the source of a cursor in the rendered text. Between two
 * pieces, as before a bullet, it is the end of the piece before it in the
 * same block, or else the start of the piece after it.
 */
export function sourceOf(r: Rendered, node: Node, offset: number): number {
  const element = node instanceof HTMLElement ? node : node.parentElement;
  const at = node === element ? undefined : element?.dataset.s;
  if (at !== undefined) return Number(at) + offset;
  const point = document.createRange();
  point.setStart(node, offset);
  // The count of the pieces that start before the cursor.
  let low = 0;
  let high = r.texts.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (point.comparePoint(r.texts[mid] as Text, 0) < 0) low = mid + 1;
    else high = mid;
  }
  const before = r.pieces[low - 1];
  const after = r.pieces[low];
  const endOf = (piece: Run) => piece.at + piece.text.length;
  const block = element?.closest("[data-b]");
  if (before && block?.contains(r.texts[low - 1] as Text)) return endOf(before);
  if (after) return after.at;
  return before ? endOf(before) : 0;
}

/** The cursor in the rendered text for the place `pos` in the source (caretAt). It can stand in a fold: reveal opens it. */
export function caretOf(
  r: Rendered,
  pos: number,
): { node: Text; offset: number } | null {
  const place = caretAt(r.text, r.pieces, pos);
  return place && { node: r.texts[place.piece] as Text, offset: place.offset };
}

/** Folds or unfolds one heading's subtree, as TAB does. */
export function setFold(section: HTMLElement, fold: Fold): void {
  section.dataset.fold = fold;
}

const CYCLE_FOLD: Record<Cycle, Fold> = {
  overview: "folded",
  contents: "children",
  all: "open",
};

/**
 * Puts the file into one state of S-TAB's cycle: Overview shows the top
 * headings, Contents all headings, and All everything. It sets each
 * heading's fold, and the root's data-cycle, by which the headings of
 * Overview and Contents show as an outline.
 */
export function setCycle(root: HTMLElement, cycle: Cycle): void {
  root.dataset.cycle = cycle;
  for (const section of root.querySelectorAll<HTMLElement>(".org-section")) {
    section.dataset.fold = CYCLE_FOLD[cycle];
  }
}

/**
 * Opens each fold that hides `node`, so that its text shows. The text
 * before the first heading hides in Overview and Contents, so a node there
 * turns the root's data-cycle to all, and the headings keep their folds.
 */
export function reveal(node: Node): void {
  let child = node instanceof Element ? node : node.parentElement;
  for (let e = child?.parentElement; child && e; e = e.parentElement) {
    if (e.classList.contains("org-file") && child.matches(".org-text")) {
      e.dataset.cycle = "all";
    }
    if (e.classList.contains("org-section")) {
      const fold = e.dataset.fold;
      const shows =
        fold === "open" ||
        child.matches(".org-h") ||
        (fold === "children" && child.matches(".org-section"));
      if (!shows) e.dataset.fold = "open";
    }
    child = e;
  }
}

/** The HTML that a layout builds, and its pieces. Each element and piece that starts at `cut` or later is .org-more. */
type Writer = ReturnType<typeof writer>;

function writer(cut: number) {
  const out: string[] = [];
  const pieces: Run[] = [];
  const classes = (names: string, start: number) => {
    const all = start >= cut ? `${names} org-more`.trim() : names;
    return all ? ` class="${all}"` : "";
  };
  return {
    cut,
    out,
    pieces,
    /** An element's start tag. A block of pieces gets data-b. */
    open(
      tag: string,
      names: string,
      start: number,
      isBlock = false,
      more = "",
    ) {
      out.push(
        `<${tag}${classes(names, start)}${isBlock ? " data-b" : ""}${more}>`,
      );
    },
    /** A piece of source text. */
    piece(run: Run, tag = "span", names = "", more = "") {
      if (!run.text) return;
      pieces.push(run);
      out.push(
        `<${tag}${classes(names, run.at)} data-s="${run.at}"${more}>${escapeHtml(run.text)}</${tag}>`,
      );
    },
    /** A mark that shows `label` and is no source text. */
    mark(names: string, label = "", start = -1) {
      const data = label ? ` data-mark="${escapeHtml(label)}"` : "";
      out.push(`<span${classes(names, start)}${data}></span>`);
    },
  };
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  // The HTML parser turns a carriage return into a line feed and drops a NUL.
  // Each stays one character, so the places after it hold.
  "\r": "&#13;",
  "\0": "\uFFFD",
};
const escapeHtml = (text: string): string =>
  text.replace(/[&<>"\r\0]/g, (c) => ESCAPES[c] as string);

const INLINE_TAGS = {
  text: "span",
  bold: "b",
  italic: "i",
  verbatim: "code",
  code: "code",
  strike: "s",
};

/** The pieces of one run: its plain text, its marked text, and its links. */
function runs(w: Writer, run: Run): void {
  for (const piece of inline(run.text, run.at)) {
    if (piece.kind === "link") {
      const target = escapeHtml(piece.target);
      const more = ` data-target="${target}" data-kind="${linkKind(piece.target)}"`;
      w.piece(piece, "a", "org-link", more);
    } else w.piece(piece, INLINE_TAGS[piece.kind]);
  }
}

function heading(
  w: Writer,
  org: Org,
  h: Heading,
  hasText: boolean,
  isLeaf: boolean,
): void {
  w.out.push(
    `<section class="org-section${isLeaf ? " org-leaf" : ""}" data-heading="${h.start}" data-fold="open">`,
  );
  const level = `org-h org-l${Math.min(h.level, 4)}`;
  w.open("div", h.done ? `${level} org-is-done` : level, h.start, true);
  w.mark("org-fold");
  if (h.todo) {
    const state = h.done ? "org-done" : "org-open";
    w.piece({ at: h.todoAt, text: h.todo }, "span", `org-todo ${state}`);
  }
  w.out.push('<span class="org-title">');
  runs(w, { at: h.titleAt, text: h.title });
  w.out.push("</span>");
  if (h.tags.length) {
    w.out.push('<span class="org-tags">');
    for (const tag of h.tags) w.mark("org-tag", tag);
    w.out.push("</span>");
  }
  w.mark("org-actions", "⋯");
  w.out.push("</div>");
  if (!hasText) return;
  w.out.push('<div class="org-text">');
  if (h.planning) {
    w.open("div", "org-planning", h.planning.at, true);
    w.piece(h.planning);
    w.out.push("</div>");
  }
  if (h.textStart > h.drawerAt) {
    const { tie } = h;
    if (tie) {
      const marked = tie.range ? " · marked text" : "";
      w.mark(
        "org-chip org-tie",
        `↗ ${tie.from ?? tie.source}${marked}`,
        h.drawerAt,
      );
    } else w.mark("org-chip org-drawer", "⋯ properties", h.drawerAt);
  }
  for (const b of orgBlocks(org.text, h.textStart, h.textEnd)) block(w, b);
  w.out.push("</div>");
}

function block(w: Writer, b: Block): void {
  switch (b.type) {
    case "paragraph":
      w.open("p", "", b.start, true);
      for (const run of b.text) runs(w, run);
      w.out.push("</p>");
      return;
    case "keyword":
      if (b.key === "title") {
        w.open("h1", "org-title", b.start, true);
        runs(w, b.value);
        w.out.push("</h1>");
      } else {
        w.open("div", "org-kw", b.start, true);
        w.piece(b.text);
        w.out.push("</div>");
      }
      return;
    case "list":
      w.open("div", "org-list", b.start);
      for (const item of b.items) {
        const checked = item.checkbox?.mark === "X" ? " org-checked" : "";
        const indent = item.indent
          ? ` style="padding-left:${item.indent * 9}px"`
          : "";
        w.open("div", `org-li${checked}`, item.text.at, true, indent);
        if (item.bullet) {
          w.mark("org-bullet", /\d/.test(item.bullet) ? item.bullet : "•");
        }
        if (item.checkbox) {
          const { at, mark } = item.checkbox;
          w.out.push(
            `<span class="org-box" data-at="${at}" data-box="${mark}"></span>`,
          );
        }
        w.out.push('<span class="org-item">');
        runs(w, item.text);
        w.out.push("</span></div>");
      }
      w.out.push("</div>");
      return;
    case "table":
      w.open("table", "org-table", b.start);
      w.out.push("<tbody>");
      b.rows.forEach((row, k) => {
        w.open("tr", "", row[0]?.at ?? b.start);
        const cell = k < b.headerRows ? "th" : "td";
        for (const run of row) {
          w.open(cell, "", run.at, true);
          runs(w, run);
          w.out.push(`</${cell}>`);
        }
        w.out.push("</tr>");
      });
      w.out.push("</tbody></table>");
      return;
    case "code":
      // A block hides in a card by its first piece, so that none shows empty.
      w.open("pre", "org-code", b.text[0]?.at ?? b.start, true);
      if (b.args) w.mark("org-lang", b.args.split(/\s/)[0]);
      for (const run of b.text) w.piece(run);
      w.out.push("</pre>");
      return;
    case "quote":
      w.open("blockquote", "", b.blocks[0]?.start ?? b.start);
      for (const inner of b.blocks) block(w, inner);
      w.out.push("</blockquote>");
      return;
    case "drawer":
      w.mark("org-chip org-drawer", `⋯ ${b.name.toLowerCase()}`, b.start);
      return;
    case "rule":
      w.open("hr", "", b.start);
      return;
  }
}
