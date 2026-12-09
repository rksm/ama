// The parser of an org file, for ama's notes (ORG-NOTES.org). The one idea:
// every piece of the result knows its place in the source, an index into the
// text's string, and a piece of text that a page shows holds the source's
// text at its place, character for character. So a cursor converts between
// the rendered document and the source without a search, and an edit is a
// splice at a place (org-edit.ts). Markup is only ever left out, never
// rewritten.
//
// A line that starts with stars and a space is a heading wherever it stands,
// also inside a block. So the headings alone split a file, and the parser has
// three parts: parseOrg reads a file's keywords and headings, which is all
// that the server and the edits need, blocks reads the pieces of the text
// between two headings, for a page that shows them, and inline reads the
// pieces of one run of text. No part fails: what it does not know is plain
// text.

/** A file's TODO words. A heading with a done word is a done note. */
export interface TodoWords {
  open: string[];
  done: string[];
}

/** Org's own words, for a file without a #+TODO line. */
export const DEFAULT_TODO: TodoWords = { open: ["TODO"], done: ["DONE"] };

/** A parsed file: its text, its keywords, and its headings in the file's order. */
export interface Org {
  text: string;
  /** The #+TITLE lines, joined, or null. */
  title: string | null;
  /** The words of its #+TODO lines, or else the caller's. */
  todo: TodoWords;
  /** The tags of its #+FILETAGS lines, which every heading inherits. */
  filetags: string[];
  /** The value of each #+ama_project line. */
  projects: string[];
  headings: Heading[];
}

/**
 * A heading. Its parts stand in a row in the source: its line, its planning
 * line, its property drawer, its own text, and its child headings. Six places
 * bound them, and a part that is missing is empty: `start`, `planningAt`,
 * `drawerAt`, `textStart`, `textEnd`, and `end`. Each of the six is the start
 * of a line, or the text's end.
 */
export interface Heading {
  /** Its number among the file's headings, and its parent's, or null at the top. */
  index: number;
  parent: number | null;
  /** The count of its stars. */
  level: number;
  todo: string | null;
  /** Whether `todo` is a done word of the file. */
  done: boolean;
  /** The line's text between the TODO word and the tags. */
  title: string;
  /** Its own tags, and those of its parents and of #+FILETAGS that are not its own. */
  tags: string[];
  inheritedTags: string[];
  planning: Planning | null;
  /** The property drawer's values, by the keys in capital letters. */
  properties: Record<string, string>;
  /** The property ID, or null. */
  id: string | null;
  tie: Tie | null;
  /** Where its line starts. */
  start: number;
  /** Where its TODO word stands or would stand, and where its title does. */
  todoAt: number;
  titleAt: number;
  /** Where its planning line stands or would stand: the line after its own. */
  planningAt: number;
  /** Where its property drawer stands or would stand. */
  drawerAt: number;
  /** Where its own text starts, and where it ends: at the next heading. */
  textStart: number;
  textEnd: number;
  /** Where its subtree ends: at the next heading of its level or above. */
  end: number;
}

/** A heading's planning line, with the date of each of its entries as it stands there. */
export interface Planning extends Run {
  closed: string | null;
  scheduled: string | null;
  deadline: string | null;
}

/** A note's tie to a conversation (ORG-NOTES.org, "Files"). */
export interface Tie {
  /** AMA_SOURCE: an agent link, to a block or to a conversation. */
  source: string;
  /** AMA_RANGE: the two offsets that bound the marked text, or null. */
  range: [number, number] | null;
  /** AMA_FROM: the names as they were when ama wrote the tie, or null. */
  from: string | null;
}

/** A run of the source's text that a page shows: the text, and where it stands. */
export interface Run {
  at: number;
  text: string;
}

/** A piece of a run. A marked piece and a link stand without their markup. */
export type Inline = Run &
  (
    | { kind: "text" | "bold" | "italic" | "verbatim" | "code" | "strike" }
    /** `text` is the link's description, or else its target. */
    | { kind: "link"; target: string }
  );

/** A piece of the text between two headings. It covers the whole lines of [start, end). */
export type Block = { start: number; end: number } & (
  | { type: "paragraph"; text: Run[] }
  | { type: "list"; items: ListItem[] }
  /** The rows without the rules. The first `headerRows` stand above the first rule. */
  | { type: "table"; rows: Run[][]; headerRows: number }
  /** A block that shows its lines as they are, such as src and example. */
  | { type: "code"; kind: string; args: string; text: Run[] }
  | { type: "quote"; blocks: Block[] }
  | { type: "drawer"; name: string }
  /** `text` is the whole line, and `value` what follows the colon. */
  | { type: "keyword"; key: string; text: Run; value: Run }
  | { type: "rule" }
);

/** A line of a list: an item, or with a null bullet a line that goes on with the item above. */
export interface ListItem {
  /** The count of characters before the bullet or the text. */
  indent: number;
  bullet: string | null;
  /** The check box: where its "[" stands, and the character in it. */
  checkbox: { at: number; mark: " " | "X" | "-" } | null;
  text: Run;
}

const STAR = 42;
const HASH = 35;
const PLUS = 43;
const SPACE = 32;
const TAB = 9;

/** The characters of a tag: letters, digits, and "_", "@", "#", "%". */
const TAG = String.raw`\p{L}\p{N}_@#%`;
const IS_TAG = new RegExp(`^[${TAG}]+$`, "u");
/** A heading's tags: its line's last word, in colons, after white space (org-tag-line-re). */
const TAGS = new RegExp(`[ \\t](:[${TAG}:]+:)[ \\t]*$`, "u");
const PLANNING = /[ \t]*(?:CLOSED|SCHEDULED|DEADLINE):.*(?:\n|$)/y;
const PLANNED = /(CLOSED|SCHEDULED|DEADLINE):[ \t]*([[<][^\]>\n]*[\]>])/g;
/** A property drawer: only property lines stand between its two lines (org-property-drawer-re). */
const PROPERTY_DRAWER =
  /[ \t]*:PROPERTIES:[ \t]*\n(?:[ \t]*:\S+:(?:[ \t].*)?\n)*?[ \t]*:END:[ \t]*(?:\n|$)/iy;
/** A line of a property drawer: its key, and its value if it has one. */
export const PROPERTY_LINE = /^[ \t]*:(\S+):(?:[ \t]+(.*?))?[ \t]*$/;
const BEGIN = /^[ \t]*#\+begin_(\S+)[ \t]*(.*)$/i;
const KEYWORD = /^[ \t]*#\+(\S+?):[ \t]*(.*)$/;

/** Whether the name is a tag of org. */
export const isTag = (name: string): boolean => IS_TAG.test(name);

/** Why the name is no tag of org, or null for a tag. */
export const tagError = (name: string): string | null =>
  isTag(name)
    ? null
    : `${JSON.stringify(name)} is no tag: a tag holds letters, digits, "_", "@", "#", and "%"`;

/** The tag of one of ama's labels: org takes no hyphen in a tag, so each becomes "_". */
export const tagOf = (label: string): string => label.replaceAll("-", "_");

/**
 * The TODO words of a #+TODO line's value: those before "|" are open and
 * those after it done, and without a "|" the last word is the done one. A
 * word's key and log marks in parentheses, as in WAIT(w@/!), are left out.
 */
export function todoWords(value: string): TodoWords {
  const words = value
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.replace(/\(.*\)$/, ""));
  const bar = words.indexOf("|");
  return bar < 0
    ? { open: words.slice(0, -1), done: words.slice(-1) }
    : {
        open: words.slice(0, bar),
        done: words.slice(bar + 1).filter((word) => word !== "|"),
      };
}

/**
 * The keywords and the headings of an org file. `todo` names the TODO words
 * of a file without a #+TODO line.
 */
export function parseOrg(text: string, todo: TodoWords = DEFAULT_TODO): Org {
  // First the lines that matter: where each heading starts, and the keyword
  // lines, which count anywhere in a file but not inside a block.
  const starts: number[] = [];
  const keywords = new Map<string, string[]>();
  const values = (...names: string[]): string[] =>
    names.flatMap((name) => keywords.get(name) ?? []);
  // The lines since the last heading that start with "#+".
  let marked: string[] = [];
  const endSection = () => {
    for (const [key, value] of keywordLines(marked)) {
      keywords.set(key, [...(keywords.get(key) ?? []), value]);
    }
    marked = [];
  };
  for (let at = 0; at < text.length; ) {
    let end = text.indexOf("\n", at);
    if (end < 0) end = text.length;
    const first = text.charCodeAt(at);
    if (first === STAR) {
      if (headingLevel(text, at) > 0) {
        endSection();
        starts.push(at);
      }
    } else if (first === HASH || first === SPACE || first === TAB) {
      let mark = at;
      while (isBlank(text.charCodeAt(mark))) mark++;
      if (
        text.charCodeAt(mark) === HASH &&
        text.charCodeAt(mark + 1) === PLUS
      ) {
        marked.push(text.slice(at, end));
      }
    }
    at = end + 1;
  }
  endSection();

  const ownWords = values("todo", "seq_todo", "typ_todo").map(todoWords);
  const words: TodoWords = ownWords.length
    ? {
        open: ownWords.flatMap((w) => w.open),
        done: ownWords.flatMap((w) => w.done),
      }
    : todo;
  const filetags = values("filetags").flatMap((value) =>
    value.split(/[\s:]+/).filter(Boolean),
  );

  // Then each heading, with its parents on a stack.
  const isWord = new Set([...words.open, ...words.done]);
  const isDone = new Set(words.done);
  const headings: Heading[] = [];
  const parents: Heading[] = [];
  /** The tags that the children of each parent inherit. */
  const passed: string[][] = [filetags];
  for (const start of starts) {
    const level = headingLevel(text, start);
    while (parents.length && (parents.at(-1) as Heading).level >= level) {
      (parents.pop() as Heading).end = start;
      passed.pop();
    }
    const heading = readHeading(text, start, level, isWord);
    heading.index = headings.length;
    heading.parent = parents.at(-1)?.index ?? null;
    heading.done = isDone.has(heading.todo ?? "");
    const above = passed.at(-1) as string[];
    const own = heading.tags;
    // A heading without tags shares its parent's list.
    heading.inheritedTags = own.length
      ? above.filter((tag) => !own.includes(tag))
      : above;
    const last = headings.at(-1);
    if (last) last.textEnd = start;
    headings.push(heading);
    parents.push(heading);
    passed.push(own.length ? [...heading.inheritedTags, ...own] : above);
  }

  return {
    text,
    title: keywords.has("title") ? values("title").join(" ") : null,
    todo: words,
    filetags,
    projects: values("ama_project"),
    headings,
  };
}

const isBlank = (code: number): boolean => code === SPACE || code === TAB;

/** The count of the stars of the heading whose line starts at `at`, or 0 for another line. */
export function headingLevel(text: string, at: number): number {
  let end = at;
  while (text.charCodeAt(end) === STAR) end++;
  return text.charCodeAt(end) === SPACE ? end - at : 0;
}

/**
 * A move between headings, as org's keys make it: "visible" to the next
 * heading that shows (org-next-visible-heading), "level" to the next one at
 * the same level, which stops at the parent's end
 * (org-forward-heading-same-level), and "up" to the parent
 * (outline-up-heading).
 */
export type HeadingMove = "visible" | "level" | "up";

/**
 * The heading that `count` moves from the place `pos` reach, backward for a
 * negative count, or null when the first move finds none. A move starts
 * from the heading that holds `pos`. A "visible" move back starts at the
 * start of `pos`'s line, as org's does: from a heading's text it goes to the
 * heading's line, and from anywhere on that line to the heading before.
 * "up" takes no negative count. `shows` says whether a heading's line
 * shows: the moves pass the hidden ones by.
 */
export function headingMove(
  org: Org,
  pos: number,
  move: HeadingMove,
  count: number,
  shows: (heading: Heading) => boolean = () => true,
): Heading | null {
  const { headings } = org;
  const forward = count > 0;
  function step(): Heading | null {
    if (move === "visible" && forward)
      return headings.find((h) => h.start > pos && shows(h)) ?? null;
    if (move === "visible") {
      const lineStart = pos > 0 ? org.text.lastIndexOf("\n", pos - 1) + 1 : 0;
      return headings.findLast((h) => h.start < lineStart && shows(h)) ?? null;
    }
    const here = headings.findLast((h) => h.start <= pos);
    if (move === "up")
      return !forward || here?.parent == null
        ? null
        : (headings[here.parent] ?? null);
    // Before the first heading, org goes forward to it.
    if (!here) return forward ? (headings[0] ?? null) : null;
    for (
      let i = here.index + (forward ? 1 : -1);
      i >= 0 && i < headings.length;
      i += forward ? 1 : -1
    ) {
      const h = headings[i] as Heading;
      if (h.level < here.level) return null;
      if (h.level === here.level && shows(h)) return h;
    }
    return null;
  }
  let reached: Heading | null = null;
  for (let n = Math.abs(count); n > 0; n--) {
    const next = step();
    if (!next) break;
    reached = next;
    pos = next.start;
  }
  return reached;
}

/** Whether the line ends a block of the kind, which is in small letters. */
const endsBlock = (line: string, kind: string): boolean =>
  line.trim().toLowerCase() === `#+end_${kind}`;

/**
 * The keywords among the "#+" lines of the text between two headings, each
 * with its name in small letters and its value. A block runs from its
 * #+begin_ line to the next #+end_ line of its kind, and its lines are no
 * keywords. A #+begin_ line without such an end is plain text.
 */
function keywordLines(lines: string[]): [string, string][] {
  const found: [string, string][] = [];
  // The kinds of block without an end in the rest of the lines, so that the
  // search for one runs once.
  const open = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const begin = BEGIN.exec(line);
    if (begin) {
      const kind = (begin[1] as string).toLowerCase();
      if (open.has(kind)) continue;
      let end = i + 1;
      while (end < lines.length && !endsBlock(lines[end] as string, kind))
        end++;
      if (end < lines.length) i = end;
      else open.add(kind);
      continue;
    }
    const keyword = KEYWORD.exec(line);
    if (keyword) {
      found.push([
        (keyword[1] as string).toLowerCase(),
        (keyword[2] as string).trim(),
      ]);
    }
  }
  return found;
}

/**
 * The heading whose line starts at `start`, with what its own lines say.
 * The caller sets what the other headings decide: `index`, `parent`,
 * `done`, `inheritedTags`, `textEnd`, and `end`.
 */
function readHeading(
  text: string,
  start: number,
  level: number,
  isWord: Set<string>,
): Heading {
  let lineEnd = text.indexOf("\n", start);
  if (lineEnd < 0) lineEnd = text.length;
  const line = text.slice(start, lineEnd);
  // The space after the stars counts as the white space before the tags, as
  // in "* :tag:".
  const tagged = TAGS.exec(line.slice(level));
  const head = tagged ? line.slice(0, level + tagged.index) : line;
  const skipBlanks = (at: number) => {
    while (at < head.length && isBlank(head.charCodeAt(at))) at++;
    return at;
  };
  // A TODO word ends at a space or at the line's end.
  const todoAt = skipBlanks(level);
  const space = head.indexOf(" ", todoAt);
  const word = head.slice(todoAt, space < 0 ? head.length : space);
  const todo = isWord.has(word) ? word : null;
  const titleAt = todo ? skipBlanks(todoAt + todo.length) : todoAt;

  const planningAt = Math.min(lineEnd + 1, text.length);
  PLANNING.lastIndex = planningAt;
  const planned = PLANNING.exec(text)?.[0] ?? "";
  const drawerAt = planningAt + planned.length;
  PROPERTY_DRAWER.lastIndex = drawerAt;
  const drawer = PROPERTY_DRAWER.exec(text)?.[0] ?? "";
  const properties: Record<string, string> = {};
  for (const property of drawer.split("\n").slice(1, -1)) {
    const m = PROPERTY_LINE.exec(property);
    if (m && !/^end$/i.test(m[1] as string)) {
      properties[(m[1] as string).toUpperCase()] = m[2] ?? "";
    }
  }

  return {
    index: 0,
    parent: null,
    level,
    todo,
    done: false,
    title: head.slice(titleAt).trimEnd(),
    tags: tagged ? (tagged[1] as string).split(":").filter(Boolean) : [],
    inheritedTags: [],
    planning: planned ? readPlanning(planned, planningAt) : null,
    properties,
    id: properties.ID ?? null,
    tie: readTie(properties),
    start,
    todoAt: start + todoAt,
    titleAt: start + titleAt,
    planningAt,
    drawerAt,
    textStart: drawerAt + drawer.length,
    textEnd: text.length,
    end: text.length,
  };
}

/** The planning line `line`, which starts at `at`. */
function readPlanning(line: string, at: number): Planning {
  const indent = line.length - line.trimStart().length;
  const dates: Record<string, string> = {};
  for (const m of line.matchAll(PLANNED)) dates[m[1] as string] ??= m[2] ?? "";
  return {
    at: at + indent,
    text: line.slice(indent).replace(/\n$/, ""),
    closed: dates.CLOSED ?? null,
    scheduled: dates.SCHEDULED ?? null,
    deadline: dates.DEADLINE ?? null,
  };
}

function readTie(properties: Record<string, string>): Tie | null {
  if (!properties.AMA_SOURCE) return null;
  const range = /^(\d+)-(\d+)$/.exec(properties.AMA_RANGE ?? "");
  return {
    source: properties.AMA_SOURCE,
    range: range ? [Number(range[1]), Number(range[2])] : null,
    from: properties.AMA_FROM ?? null,
  };
}

/** A line without its line break, and where it starts. */
type Line = Run;
/** A block before it has its place. */
type Piece<B = Block> = B extends unknown ? Omit<B, "start" | "end"> : never;

const ITEM =
  /^([ \t]*)([-+]|\d+[.)]|(?<=[ \t])\*)(?:[ \t]+|$)(?:\[([ Xx-])\](?:[ \t]+|$))?(.*)$/;
const TABLE = /^[ \t]*\|/;
const DRAWER = /^[ \t]*:([\w-]+):[ \t]*$/;
const DRAWER_END = /^[ \t]*:END:[ \t]*$/i;
const RULE = /^[ \t]*-{5,}[ \t]*$/;
/** An escaped line of a block: org puts a comma before a "*" and a "#+" at a line's start. */
const ESCAPED = /^([ \t]*),,*(?:\*|#\+)/;

const isEmpty = (line: string): boolean => line.trim() === "";

/** Whether the line can start a piece other than a paragraph, so that it ends the paragraph above it. */
const startsPiece = (line: string): boolean =>
  BEGIN.test(line) ||
  KEYWORD.test(line) ||
  TABLE.test(line) ||
  ITEM.test(line) ||
  DRAWER.test(line) ||
  RULE.test(line);

/**
 * The pieces of the text in [start, end), which holds no heading: a
 * heading's own text, from its `textStart` to its `textEnd`, or the text
 * before a file's first heading. Both places are the start of a line or the
 * text's end.
 */
export function blocks(text: string, start: number, end: number): Block[] {
  const lines: Line[] = [];
  for (let at = start; at < end; ) {
    let lineEnd = text.indexOf("\n", at);
    if (lineEnd < 0 || lineEnd > end) lineEnd = end;
    lines.push({ at, text: text.slice(at, lineEnd) });
    at = lineEnd + 1;
  }
  const line = (k: number): Line => lines[k] as Line;
  /** Where line `k` starts, or where the text ends: the end of the piece above it. */
  const startOf = (k: number): number => (k < lines.length ? line(k).at : end);
  /** The line without its indent. */
  const run = ({ at, text }: Line, tail = ""): Run => {
    const indent = text.length - text.trimStart().length;
    return { at: at + indent, text: text.slice(indent) + tail };
  };

  /** The pieces of the lines from `from` up to `to`. */
  const piecesOf = (from: number, to: number): Block[] => {
    const pieces: Block[] = [];
    // The kinds of block, and "a drawer", without an end in the rest of the
    // lines, so that the search for one runs once.
    const open = new Set<string>();
    /** The line after line `i` that ends its block or drawer, or -1: then line `i` is plain text. */
    const endOf = (
      i: number,
      kind: string,
      ends: (line: string) => boolean,
    ) => {
      if (open.has(kind)) return -1;
      for (let k = i + 1; k < to; k++) if (ends(line(k).text)) return k;
      open.add(kind);
      return -1;
    };
    for (let i = from; i < to; ) {
      const { at, text: first } = line(i);
      if (isEmpty(first)) {
        i++;
        continue;
      }
      /** The line after the piece. */
      let next = i + 1;
      const add = (piece: Piece) => {
        pieces.push({ start: at, end: startOf(next), ...piece });
        i = next;
      };
      const begin = BEGIN.exec(first);
      const kind = begin?.[1]?.toLowerCase() ?? "";
      const blockEnd = begin ? endOf(i, kind, (l) => endsBlock(l, kind)) : -1;
      const drawer = DRAWER_END.test(first) ? null : DRAWER.exec(first);
      const drawerEnd = drawer
        ? endOf(i, "a drawer", (l) => DRAWER_END.test(l))
        : -1;
      const keyword = KEYWORD.exec(first);
      if (blockEnd > 0) {
        next = blockEnd + 1;
        if (kind === "quote") {
          add({ type: "quote", blocks: piecesOf(i + 1, blockEnd) });
        } else {
          const text = lines.slice(i + 1, blockEnd).flatMap((l) => codeRuns(l));
          add({ type: "code", kind, args: (begin?.[2] ?? "").trim(), text });
        }
      } else if (drawerEnd > 0) {
        next = drawerEnd + 1;
        add({ type: "drawer", name: (drawer?.[1] ?? "").toUpperCase() });
      } else if (keyword && !begin) {
        const value = keyword[2] as string;
        add({
          type: "keyword",
          key: (keyword[1] as string).toLowerCase(),
          text: run(line(i)),
          value: { at: at + first.length - value.length, text: value },
        });
      } else if (RULE.test(first)) {
        add({ type: "rule" });
      } else if (TABLE.test(first)) {
        while (next < to && TABLE.test(line(next).text)) next++;
        add(table(lines.slice(i, next)));
      } else if (ITEM.test(first)) {
        // A list goes on with its items and with the indented lines that
        // start no other piece, up to an empty line.
        const goesOn = (l: string) =>
          ITEM.test(l) || (/^[ \t]+\S/.test(l) && !startsPiece(l));
        while (next < to && goesOn(line(next).text)) next++;
        add({ type: "list", items: lines.slice(i, next).map(listItem) });
      } else {
        const goesOn = (l: string) => !isEmpty(l) && !startsPiece(l);
        while (next < to && goesOn(line(next).text)) next++;
        // Each line but the last holds its line break, which shows as a space.
        const text = lines
          .slice(i, next)
          .map((l, k) => run(l, k < next - i - 1 ? "\n" : ""));
        add({ type: "paragraph", text });
      }
    }
    return pieces;
  };
  return piecesOf(0, lines.length);
}

/** A line inside a block, with its line break and without the comma that escapes it. */
function codeRuns({ at, text }: Line): Run[] {
  const indent = ESCAPED.exec(text)?.[1];
  if (indent === undefined) return [{ at, text: `${text}\n` }];
  const rest = {
    at: at + indent.length + 1,
    text: `${text.slice(indent.length + 1)}\n`,
  };
  return indent ? [{ at, text: indent }, rest] : [rest];
}

function listItem({ at, text }: Line): ListItem {
  const m = ITEM.exec(text);
  const indent = text.length - text.trimStart().length;
  if (!m) {
    return {
      indent,
      bullet: null,
      checkbox: null,
      text: { at: at + indent, text: text.slice(indent) },
    };
  }
  const rest = m[4] as string;
  const mark = m[3]?.toUpperCase() as " " | "X" | "-" | undefined;
  return {
    indent,
    bullet: m[2] as string,
    checkbox: mark ? { at: at + text.indexOf("["), mark } : null,
    text: { at: at + text.length - rest.length, text: rest },
  };
}

/** The table of the lines: each row's cells without the spaces around them. */
function table(lines: Line[]): Piece {
  const isRule = (l: Line) => /^[ \t]*\|-/.test(l.text);
  const firstRule = lines.findIndex(isRule);
  const rows: Run[][] = [];
  let headerRows = 0;
  lines.forEach((l, k) => {
    if (isRule(l)) return;
    const cells: Run[] = [];
    for (let from = l.text.indexOf("|") + 1; from < l.text.length; ) {
      let to = l.text.indexOf("|", from);
      if (to < 0) to = l.text.length;
      const cell = l.text.slice(from, to);
      // What follows the last "|" is no cell when it is empty.
      if (to === l.text.length && isEmpty(cell)) break;
      const indent = cell.length - cell.trimStart().length;
      cells.push({ at: l.at + from + indent, text: cell.trim() });
      from = to + 1;
    }
    rows.push(cells);
    if (k < firstRule) headerRows++;
  });
  return { type: "table", rows, headerRows };
}

const MARKS: Record<
  string,
  "bold" | "italic" | "verbatim" | "code" | "strike"
> = {
  "*": "bold",
  "/": "italic",
  "=": "verbatim",
  "~": "code",
  "+": "strike",
};
const STARTS_INLINE = /[[*/=~+]/g;
/** A link: its target holds no bracket, and its description ends at the first "]]" (org-link-bracket-re). */
const LINK = /\[\[([^\][\n]+)\](?:\[([^\n]+?)\])?\]/y;
/** What stands before an opening mark, and after a closing one (org-emphasis-regexp-components). */
const BEFORE_MARK = /[\s\-('"{]/;
const AFTER_MARK = /[\s\-.,:!?;'")}[\\]/;

/**
 * The pieces of the run `text`, which stands at `at`: links, bold, italic,
 * verbatim, code, and struck text, each without its markup, and the plain
 * text between them. A mark does not reach past a line's end, and marked
 * text holds no pieces of its own.
 *
 * Org's rule for a mark: it follows the line's start, white space, or one
 * of -('"{ and its text starts and ends without white space. The text ends
 * at the first closing mark before the line's end, white space, or one of
 * -.,:!?;'")}[\ .
 */
export function inline(text: string, at: number): Inline[] {
  const pieces: Inline[] = [];
  /** Where the plain text after the last piece starts. */
  let plain = 0;
  const plainUpTo = (end: number) => {
    if (end > plain) {
      pieces.push({
        kind: "text",
        at: at + plain,
        text: text.slice(plain, end),
      });
    }
  };
  // The marks that nothing closes in the rest of the line. A later mark of
  // that kind finds no end either, so the search for one runs once a line,
  // and a long line of open marks costs no more than its length.
  let unclosed = "";
  /** Where the next "]]" stands, which a link needs before its line's end. */
  let linkEnd = -1;
  let lineEnd = -1;
  for (let i = 0; i < text.length; i++) {
    // The next character that can start a piece.
    STARTS_INLINE.lastIndex = i;
    i = STARTS_INLINE.exec(text)?.index ?? text.length;
    if (i > lineEnd) {
      lineEnd = text.indexOf("\n", i);
      if (lineEnd < 0) lineEnd = text.length;
      unclosed = "";
    }
    const c = text[i] ?? "";
    const kind = MARKS[c];
    if (c === "[") {
      if (linkEnd < i) {
        linkEnd = text.indexOf("]]", i);
        if (linkEnd < 0) linkEnd = text.length;
      }
      if (linkEnd >= lineEnd) continue;
      LINK.lastIndex = i;
      const link = LINK.exec(text);
      if (!link) continue;
      const [whole, target = "", description] = link;
      plainUpTo(i);
      // The description stands after "[[", the target, and "][".
      const textAt =
        i + 2 + (description === undefined ? 0 : target.length + 2);
      pieces.push({
        kind: "link",
        target,
        at: at + textAt,
        text: description ?? target,
      });
      plain = i + whole.length;
      i = plain - 1;
    } else if (
      kind &&
      !unclosed.includes(c) &&
      (i === 0 || BEFORE_MARK.test(text[i - 1] as string)) &&
      /\S/.test(text[i + 1] ?? "")
    ) {
      const closes = (k: number) =>
        /\S/.test(text[k - 1] as string) && AFTER_MARK.test(text[k + 1] ?? " ");
      let close = text.indexOf(c, i + 2);
      while (close >= 0 && close < lineEnd && !closes(close)) {
        close = text.indexOf(c, close + 1);
      }
      if (close < 0 || close >= lineEnd) {
        unclosed += c;
        continue;
      }
      plainUpTo(i);
      pieces.push({ kind, at: at + i + 1, text: text.slice(i + 1, close) });
      plain = close + 1;
      i = close;
    }
  }
  plainUpTo(text.length);
  return pieces;
}
