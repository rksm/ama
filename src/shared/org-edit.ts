// The edits of an org text, for ama's notes (ORG-NOTES.org). Each takes a
// parsed text and one of its headings, and returns the new text. An edit is
// a splice at the heading's places (org.ts), so every character outside the
// lines that it must change stays as it was.
//
// Where org has a format of its own, an edit writes what Emacs writes, so
// that a later edit in Emacs changes nothing else: the tags' column, the
// CLOSED date, and a property's line. fixtures/org/emacs holds what Emacs
// wrote for each.
//
// An edit throws an OrgEditError when its result would not read back as it
// was meant, such as a title that org reads as a TODO word, so that nothing
// breaks silently.

import {
  type Heading,
  type Org,
  PROPERTY_LINE,
  parseOrg,
  type Tie,
  type TodoWords,
  tagError,
} from "./org.ts";
import { type OrgDate, orgStamp } from "./org-date.ts";

/**
 * An edit that org's syntax refuses. Its message says why, for the one who
 * edits: what org would read, or what a tag or a key may hold.
 */
export class OrgEditError extends Error {}

/** The column where a heading's tags end (org-tags-column is -77). */
const TAGS_COLUMN = 77;

/**
 * An org date with its time that is not active, in local time, as in
 * [2026-12-05 Sat 17:40].
 */
export const timestamp = (time: Date): string =>
  orgStamp({ date: time, time: true }, false);

/** The properties of a tie, in the order of a note's drawer (ORG-NOTES.org, "Files"). */
export function tieProperties(tie: Tie): Record<string, string> {
  return {
    AMA_SOURCE: tie.source,
    ...(tie.range && { AMA_RANGE: tie.range.join("-") }),
    ...(tie.from !== null && { AMA_FROM: tie.from }),
  };
}

/**
 * The text with the heading done (D50): with the word DONE, or the file's
 * last done word when it has no DONE, and with the CLOSED date `time` first
 * on its planning line, as Emacs writes both with org-log-done.
 */
export function setDone(org: Org, heading: Heading, time: Date): string {
  const word = doneWord(org.todo);
  if (!word) throw new OrgEditError("the file has no done word");
  return withState(org, heading, word, timestamp(time));
}

/** The word of a done heading: DONE, or else the file's last done word. */
const doneWord = (todo: TodoWords): string | undefined =>
  todo.done.includes("DONE") ? "DONE" : todo.done.at(-1);

/**
 * The text with the heading open again (D50): with the file's first open
 * word in place of its done word, or with no word in a file without an open
 * one, and without its CLOSED date. A SCHEDULED and a DEADLINE date stay, and
 * so does a word that is not a done word.
 */
export function clearDone(org: Org, heading: Heading): string {
  const word = heading.done ? (org.todo.open[0] ?? null) : heading.todo;
  return withState(org, heading, word, null);
}

/** The text with the heading's TODO word `word`, and with the CLOSED date `closed` or without one. */
function withState(
  org: Org,
  heading: Heading,
  word: string | null,
  closed: string | null,
): string {
  const text = textOf(org, heading);
  // The planning line as org-add-planning-info leaves it: CLOSED first, one
  // space between the entries, and no line without an entry.
  const old = text.slice(heading.planningAt, heading.drawerAt);
  const indent = indentOf(old);
  const others = old
    .slice(indent.length)
    .replace(/CLOSED:[ \t]*\[[^\]\n]*\][ \t]*/, "")
    .trim();
  const entries = [closed && `CLOSED: ${closed}`, others].filter(Boolean);
  const planning = entries.length ? `${indent}${entries.join(" ")}\n` : "";
  // The later lines first, so that the heading's places hold for its line.
  return withLine(
    replaceLines(text, heading.planningAt, heading.drawerAt, planning),
    heading,
    headingLine(org.todo, heading.level, word, heading.title, heading.tags),
  );
}

/**
 * The text with `tags` as the heading's own tags, in the column where Emacs
 * puts them. An empty list removes the tags.
 */
export function setTags(org: Org, heading: Heading, tags: string[]): string {
  const { level, todo, title } = heading;
  return withLine(
    textOf(org, heading),
    heading,
    headingLine(org.todo, level, todo, title, tags),
  );
}

/**
 * The text with the heading's property `key` set to `value`: in place of the
 * key's line, or else as the drawer's last line, or else in a new drawer
 * after the heading's line and its planning line.
 */
export function setProperty(
  org: Org,
  heading: Heading,
  key: string,
  value: string,
): string {
  const text = textOf(org, heading);
  const line = propertyLine(key, value);
  if (heading.textStart === heading.drawerAt) {
    const drawer = `:PROPERTIES:\n${line}\n:END:\n`;
    return replaceLines(text, heading.drawerAt, heading.drawerAt, drawer);
  }
  // Through the drawer's lines up to its last one, :END:.
  const lines = text.slice(heading.drawerAt, heading.textStart).split("\n");
  const last = lines.findLastIndex((l) => l !== "");
  let at = heading.drawerAt;
  for (const old of lines.slice(0, last)) {
    const oldKey = PROPERTY_LINE.exec(old)?.[1] ?? "";
    if (oldKey.toUpperCase() === key.toUpperCase()) {
      const end = at + old.length;
      return `${text.slice(0, at)}${indentOf(old)}${line}${text.slice(end)}`;
    }
    at += old.length + 1;
  }
  return replaceLines(text, at, at, `${indentOf(lines[last] ?? "")}${line}\n`);
}

/** A property's line without an indent, as org-property-format writes it: the key in 10 columns, a space, and the value. */
function propertyLine(key: string, value: string): string {
  if (!/^[^\s:]+$/.test(key) || /^(properties|end)$/i.test(key)) {
    throw new OrgEditError(`${JSON.stringify(key)} is no key of a property`);
  }
  if (value.includes("\n"))
    throw new OrgEditError("a property's value is one line");
  return `${`:${key}:`.padEnd(10)} ${value.trim()}`.trimEnd();
}

/** A new note, as addHeading writes it. */
export interface NewNote {
  todo?: string | null;
  title: string;
  tags?: string[];
  /** The drawer's properties in their order, such as ID and those of a tie. */
  properties?: Record<string, string>;
  /** The text under the heading. A heading in it is a child of the note, so it has two stars or more. */
  text?: string;
}

/**
 * The text with a new heading and its drawer: as the last child of `parent`,
 * one level deeper, or with null at the text's end, at the first level.
 * putSubtree says where its lines go.
 */
export function addHeading(
  org: Org,
  parent: Heading | null,
  note: NewNote,
): string {
  const tags = note.tags ?? [];
  const line = headingLine(org.todo, 1, note.todo || null, note.title, tags);
  const properties = Object.entries(note.properties ?? {}).map(
    ([key, value]) => `${propertyLine(key, value)}\n`,
  );
  const drawer = properties.length
    ? `:PROPERTIES:\n${properties.join("")}:END:\n`
    : "";
  const text = note.text ?? "";
  checkText(org.todo, 1, drawer, text);
  return putSubtree(org, parent, `${line}\n${drawer}${text}`);
}

/** The text without the heading's subtree, and the subtree. */
export function cutSubtree(
  org: Org,
  heading: Heading,
): { text: string; subtree: string } {
  const text = textOf(org, heading);
  return {
    text: text.slice(0, heading.start) + text.slice(heading.end),
    subtree: text.slice(heading.start, heading.end),
  };
}

/**
 * The text with the subtree as the last child of `parent`, or with null at
 * the text's end, at the first level. Each heading of the subtree gets the
 * stars that put its top heading one level under `parent`, and its tags
 * stand at their column again, as after Emacs's demote and promote.
 *
 * The subtree goes in without the empty lines at its end, right before the
 * next heading or at the text's end. The empty lines around it follow the
 * text: one goes before it when one stands before the sibling above it, and
 * one goes after it when one stood before the next heading.
 */
export function putSubtree(
  org: Org,
  parent: Heading | null,
  subtree: string,
): string {
  const text = parent ? textOf(org, parent) : org.text;
  const sub = parseOrg(subtree, org.todo);
  const top = sub.headings[0];
  if (top?.start !== 0 || top.end !== subtree.length) {
    throw new OrgEditError(
      "a subtree is one heading with its text and its child headings",
    );
  }
  const level = parent ? parent.level + 1 : 1;
  const lines = shifted(sub, level - top.level).replace(/(\n[ \t]*)*$/, "\n");
  const at = parent ? parent.end : text.length;
  const sibling = org.headings.findLast(
    (h) => h.parent === (parent?.index ?? null),
  );
  const spaced = sibling !== undefined && emptyLineBefore(text, sibling.start);
  const before = spaced && !emptyLineBefore(text, at) ? "\n" : "";
  const after = at < text.length && emptyLineBefore(text, at) ? "\n" : "";
  return replaceLines(text, at, at, `${before}${lines}${after}`);
}

/** The parsed subtree's text with `delta` more stars on each heading. */
function shifted(sub: Org, delta: number): string {
  if (delta === 0) return sub.text;
  const parts: string[] = [];
  let at = 0;
  for (const { start, level, todo, title, tags } of sub.headings) {
    parts.push(
      sub.text.slice(at, start),
      headingLine(sub.todo, level + delta, todo, title, tags),
    );
    at = lineEnd(sub.text, start);
  }
  parts.push(sub.text.slice(at));
  return parts.join("");
}

/**
 * The heading's title and text as a card's edit shows them (D41): the title
 * on the first line, and under it the text of the subtree, child headings
 * included, up to its last line with text. The stars, the TODO word, the
 * tags, the planning line, and the drawer are not in it.
 */
export function noteText(org: Org, heading: Heading): string {
  const text = textOf(org, heading);
  const end = contentEnd(text, heading.textStart, heading.end);
  return end === heading.textStart
    ? heading.title
    : `${heading.title}\n${text.slice(heading.textStart, end).replace(/\n$/, "")}`;
}

/**
 * The text with the heading's title and text replaced by `edited`, in the
 * form of noteText. The rest of the heading stays as it is: its stars, its
 * TODO word, its tags, its planning line, its drawer, and the empty lines
 * after its subtree.
 *
 * It throws when the heading would no longer hold what `edited` says: when
 * the title would read as a TODO word or as tags, when the text starts with
 * a planning line or a property drawer, which would become the heading's,
 * and when the text holds a heading at the note's level or above, which
 * would end the note.
 */
export function replaceNoteText(
  org: Org,
  heading: Heading,
  edited: string,
): string {
  const text = textOf(org, heading);
  const { level, todo, tags, planningAt, textStart } = heading;
  const cut = edited.indexOf("\n");
  const title = cut < 0 ? edited : edited.slice(0, cut);
  const rest = cut < 0 ? "" : edited.slice(cut + 1);
  const lines = wholeLines(rest.slice(0, contentEnd(rest, 0, rest.length)));
  const line = headingLine(org.todo, level, todo, title, tags);
  checkText(
    org.todo,
    level,
    wholeLines(text.slice(planningAt, textStart)),
    lines,
  );
  // The later lines first, so that the heading's places hold for its line.
  const end = contentEnd(text, textStart, heading.end);
  return withLine(replaceLines(text, textStart, end, lines), heading, line);
}

/**
 * Throws unless `text` can be the text of a note of the level, whose
 * heading has the planning line and the drawer `meta`.
 */
function checkText(
  todo: TodoWords,
  level: number,
  meta: string,
  text: string,
): void {
  const head = `${"*".repeat(level)} note\n${meta}`;
  const [note, ...children] = parseOrg(head + text, todo).headings;
  if (note?.textStart !== head.length) {
    throw new OrgEditError(
      "a note's text cannot start with a planning line or a property drawer: org reads them as the heading's",
    );
  }
  const shallow = children.find((child) => child.level <= level);
  if (shallow) {
    const line = text.slice(shallow.start - head.length).split("\n", 1)[0];
    throw new OrgEditError(
      `a heading in this note's text needs more than ${level} ${level === 1 ? "star" : "stars"}, or it ends the note: ${JSON.stringify(line)}`,
    );
  }
}

/**
 * A heading's line as Emacs writes it, without its line break: one space
 * between its parts, and the tags' end at column 77, after one space or
 * more. It throws when org would not read the parts back from the line.
 */
function headingLine(
  words: TodoWords,
  level: number,
  todo: string | null,
  title: string,
  tags: string[],
): string {
  const invalid = tags.map(tagError).find((error) => error !== null);
  if (invalid) throw new OrgEditError(invalid);
  const stars = "*".repeat(level);
  const head = [stars, todo, title.trim()].filter(Boolean).join(" ");
  const tagged = tags.length ? `:${tags.join(":")}:` : "";
  // lessismore: a column is a UTF-16 unit here, where Emacs counts two
  // columns for a wide character such as 日. Revisit when a title in such a
  // script shows its tags off their column in Emacs.
  const gap = Math.max(1, TAGS_COLUMN - tagged.length - head.length);
  const line = tagged
    ? `${head}${" ".repeat(gap)}${tagged}`
    : head === stars
      ? `${stars} `
      : head;

  const [read] = parseOrg(line, words).headings;
  const same =
    read?.level === level &&
    read.todo === todo &&
    read.title === title.trim() &&
    read.tags.join(":") === tags.join(":") &&
    read.planningAt === line.length;
  if (!same) {
    const parts = read
      ? `the TODO word ${read.todo ?? "none"}, the title ${JSON.stringify(read.title)}, and the tags ${read.tags.join(":") || "none"}`
      : "no heading";
    throw new OrgEditError(
      `org reads ${JSON.stringify(line)} as ${parts}, which is not what the heading was to say`,
    );
  }
  return line;
}

/** The text of the parsed file, whose heading `heading` must be: its places hold for no other text. */
function textOf(org: Org, heading: Heading): string {
  if (org.headings[heading.index] !== heading) {
    throw new Error("the heading is not of this parsed text");
  }
  return org.text;
}

const indentOf = (line: string): string =>
  line.slice(0, line.length - line.trimStart().length);

/**
 * Where the line that holds `at` starts. At 0 it is 0: lastIndexOf takes a
 * start of -1 as 0, and would find a line break that stands there.
 */
export const lineStart = (text: string, at: number): number =>
  at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;

/** Where the line that holds `at` ends: at its line break, or at the text's end. */
function lineEnd(text: string, at: number): number {
  const end = text.indexOf("\n", at);
  return end < 0 ? text.length : end;
}

/** The lines, each with its line break: the last one gets one if it has none. */
const wholeLines = (lines: string): string =>
  lines === "" || lines.endsWith("\n") ? lines : `${lines}\n`;

/** The text with `line` as the heading's line, while the heading's `start` and its line's end hold. */
function withLine(text: string, heading: Heading, line: string): string {
  const end = lineEnd(text, heading.start);
  return `${text.slice(0, heading.start)}${line}${text.slice(end)}`;
}

/**
 * The text with `lines`, which end in a line break, in place of [start, end).
 * `start` is the start of a line, or the end of a text whose last line has
 * no line break: then that line gets one first.
 */
function replaceLines(
  text: string,
  start: number,
  end: number,
  lines: string,
): string {
  const open = lines !== "" && start > 0 && text[start - 1] !== "\n";
  return `${text.slice(0, start)}${open ? "\n" : ""}${lines}${text.slice(end)}`;
}

/** Whether an empty line stands before the line that starts at `at`. */
function emptyLineBefore(text: string, at: number): boolean {
  if (at === 0 || text[at - 1] !== "\n") return false;
  const start = text.lastIndexOf("\n", at - 2) + 1;
  return text.slice(start, at - 1).trim() === "";
}

/** Where the text of [start, end) ends without the empty lines at its end: after its last line with text. */
function contentEnd(text: string, start: number, end: number): number {
  const length = text.slice(start, end).trimEnd().length;
  if (length === 0) return start;
  const lineBreak = text.indexOf("\n", start + length);
  return lineBreak < 0 || lineBreak >= end ? end : lineBreak + 1;
}

/**
 * A task's tick: `text` with the check box whose "[" stands at `at` ticked,
 * or cleared. A count such as [1/2] on the parent stays as it is (O23).
 */
export function ticked(text: string, at: number): string {
  const mark = text[at + 1] === " " ? "X" : " ";
  return `${text.slice(0, at + 1)}${mark}${text.slice(at + 2)}`;
}

// The outline keys in an edit (D30, D46), as org-mode has them: M-← and M-→
// change a heading's level, M-↑ and M-↓ move its subtree past its sibling,
// and M-RET starts a new heading. Each takes the text that the edit holds
// and the cursor's place, and answers one splice, so that the editor
// redraws only its lines and one undo takes it back. A card's edit holds a
// note's title and text, whose headings are its children: there `top`, the
// least level, is one under the note's.

/** The text in [from, to) becomes `text`, and the cursor goes to `cursor` of the new text. */
export interface OutlineEdit {
  from: number;
  to: number;
  text: string;
  cursor: number;
}

/** The heading whose line holds `at`, or undefined. */
function headingOnLine(org: Org, at: number): Heading | undefined {
  const start = lineStart(org.text, at);
  return org.headings.find((h) => h.start === start);
}

/**
 * M-← and M-→ (org-do-promote and org-do-demote): the heading on the
 * cursor's line one level up or down, with its tags at their column again.
 * Its children stay where they are. Null off a heading's line.
 */
export function changeLevel(
  org: Org,
  at: number,
  delta: 1 | -1,
  top = 1,
): OutlineEdit | null {
  const heading = headingOnLine(org, at);
  if (!heading) return null;
  const { start, level, todo, title, tags } = heading;
  if (level + delta < top)
    throw new OrgEditError(`the heading cannot go above level ${top}`);
  const line = headingLine(org.todo, level + delta, todo, title, tags);
  // The cursor stays on its character of the title.
  const moved = at - start > level ? at + delta : at;
  return {
    from: start,
    to: lineEnd(org.text, start),
    text: line,
    cursor: Math.min(moved, start + line.length),
  };
}

/**
 * M-↑ and M-↓ (org-move-subtree-up and -down): the subtree of the heading
 * on the cursor's line swaps places with its sibling above or below, each
 * with the empty lines at its end. Null off a heading's line.
 */
export function moveSubtree(
  org: Org,
  at: number,
  direction: 1 | -1,
): OutlineEdit | null {
  const heading = headingOnLine(org, at);
  if (!heading) return null;
  const isSibling = (h: Heading) =>
    h.parent === heading.parent && h.index !== heading.index;
  const other =
    direction < 0
      ? org.headings.findLast((h) => isSibling(h) && h.index < heading.index)
      : org.headings.find((h) => isSibling(h) && h.index > heading.index);
  if (other?.level !== heading.level)
    throw new OrgEditError(
      `the heading has no sibling ${direction < 0 ? "above" : "below"} at its level`,
    );
  const [upper, lower] = direction < 0 ? [other, heading] : [heading, other];
  const text = org.text;
  // The lower subtree goes first, so it needs the line break that the end
  // of the text may lack.
  const first = wholeLines(text.slice(lower.start, lower.end));
  const second = text.slice(upper.start, upper.end);
  const offset = at - heading.start;
  return {
    from: upper.start,
    to: lower.end,
    text: first + second,
    cursor: upper.start + offset + (direction < 0 ? 0 : first.length),
  };
}

/**
 * M-RET (org-insert-heading): a new heading at the level of the heading
 * whose part holds the cursor, or at `top` before the first one. At the
 * start of a heading's line it goes above. In a heading's title, the title
 * after the cursor moves into it, and elsewhere on that line it goes right
 * under the line. On a line of text it turns the line into a heading at
 * its start, and splits the line elsewhere. With `todo`, the heading
 * starts with that TODO word, as M-S-RET's does.
 */
export function newHeading(
  org: Org,
  at: number,
  top = 1,
  todo: string | null = null,
): OutlineEdit {
  const text = org.text;
  const start = lineStart(text, at);
  const end = lineEnd(text, at);
  const holder = org.headings.findLast((h) => h.start <= at);
  const stars = "*".repeat(Math.max(holder?.level ?? top, top));
  const lead = todo ? `${stars} ${todo} ` : `${stars} `;
  const insert = (from: number, to: number, line: string, back = 0) => ({
    from,
    to,
    text: line,
    cursor: from + line.length - back,
  });
  if (holder?.start === start) {
    const { level, todo, title, titleAt, tags } = holder;
    if (at === start) return insert(start, start, `${lead}\n`, 1);
    if (at >= titleAt && at <= titleAt + title.length) {
      const kept = headingLine(
        org.todo,
        level,
        todo,
        title.slice(0, at - titleAt),
        tags,
      );
      const moved = `${lead}${title.slice(at - titleAt).trim()}`;
      return insert(start, end, `${kept}\n${moved}`);
    }
    return insert(end, end, `\n${lead}`);
  }
  if (at === start) return insert(start, start, lead);
  const before = text.slice(start, at).match(/[ \t]*$/)?.[0].length ?? 0;
  const after = text.slice(at, end).match(/^[ \t]*/)?.[0].length ?? 0;
  return insert(at - before, at + after, `\n${lead}`);
}

/** The heading whose part holds `at`: the last that starts at or before it, or undefined before the first. */
const entryAt = (org: Org, at: number): Heading | undefined =>
  org.headings.findLast((h) => h.start <= at);

/**
 * The file's first open TODO word, which M-S-RET and C-S-RET give the new
 * heading. It throws in a file without one.
 */
export function firstOpenWord(org: Org): string {
  const word = org.todo.open[0];
  if (!word) throw new OrgEditError("the file has no open TODO word");
  return word;
}

/**
 * C-RET (org-insert-heading-respect-content): a new heading at the level of
 * the heading whose part holds the cursor, after its subtree, or at `top`
 * above the first heading. The empty lines at the subtree's end give way
 * to one before the new heading and one after it when an empty line stands
 * before the heading, and to none else, as org's "auto" blank lines do. At
 * the text's end they stay. With `todo`, as newHeading.
 */
export function newHeadingAfter(
  org: Org,
  at: number,
  top = 1,
  todo: string | null = null,
): OutlineEdit {
  const text = org.text;
  const holder = entryAt(org, at);
  const stars = "*".repeat(Math.max(holder?.level ?? top, top));
  const lead = todo ? `${stars} ${todo} ` : `${stars} `;
  const end = holder ? holder.end : (org.headings[0]?.start ?? text.length);
  if (end === text.length) {
    const open = text !== "" && !text.endsWith("\n") ? "\n" : "";
    return {
      from: end,
      to: end,
      text: open + lead,
      cursor: end + open.length + lead.length,
    };
  }
  if (!holder)
    return { from: end, to: end, text: `${lead}\n`, cursor: end + lead.length };
  const from = contentEnd(text, holder.start, end);
  const empty = emptyLineBefore(text, holder.start) ? "\n" : "";
  return {
    from,
    to: end,
    text: `${empty}${lead}\n${empty}`,
    cursor: from + empty.length + lead.length,
  };
}

/**
 * M-S-← and M-S-→ (org-promote-subtree and org-demote-subtree): the
 * heading on the cursor's line and all its children one level up or down,
 * each with its tags at their column again. Null off a heading's line.
 */
export function changeSubtreeLevel(
  org: Org,
  at: number,
  delta: 1 | -1,
  top = 1,
): OutlineEdit | null {
  const heading = headingOnLine(org, at);
  if (!heading) return null;
  const { start, end, level } = heading;
  if (level + delta < top)
    throw new OrgEditError(`the heading cannot go above level ${top}`);
  const sub = parseOrg(org.text.slice(start, end), org.todo);
  const text = shifted(sub, delta);
  // The cursor stays on its character of the title.
  const moved = at - start > level ? at + delta : at;
  return {
    from: start,
    to: end,
    text,
    cursor: Math.min(moved, lineEnd(text, 0) + start),
  };
}

/** A list item's bullet and its check box, whose mark is group 1 (ITEM in org.ts). */
const ITEM = /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[([ Xx-])\](?:[ \t]+|$))?/;

/**
 * C-c * (org-toggle-heading): a heading's line loses its stars, and
 * another line becomes a heading, a child of the heading whose part holds
 * it, or at `top` before the first. Its indent goes, and so does a list
 * item's bullet: a ticked box becomes the done word, and another box the
 * first open word.
 */
export function toggleHeading(org: Org, at: number, top = 1): OutlineEdit {
  const text = org.text;
  const start = lineStart(text, at);
  const end = lineEnd(text, at);
  const line = text.slice(start, end);
  if (headingOnLine(org, at)) {
    const cut = (/^\*+[ \t]*/.exec(line)?.[0] ?? "").length;
    const rest = line.slice(cut);
    return {
      from: start,
      to: end,
      text: rest,
      cursor: Math.max(start, at - cut),
    };
  }
  if (line.trim() === "")
    throw new OrgEditError("an empty line cannot become a heading");
  const holder = entryAt(org, at);
  const stars = "*".repeat(Math.max(holder ? holder.level + 1 : top, top));
  const item = ITEM.exec(line);
  const mark = item?.[1];
  const word =
    mark === undefined
      ? undefined
      : mark.toUpperCase() === "X"
        ? doneWord(org.todo)
        : org.todo.open[0];
  const cut = item ? item[0].length : indentOf(line).length;
  const head = word ? `${stars} ${word} ` : `${stars} `;
  return {
    from: start,
    to: end,
    text: head + line.slice(cut),
    cursor: start + head.length + Math.max(0, at - start - cut),
  };
}

/** The edit that brings the text to `next`, which differs from it only in [from, to). */
function editTo(
  org: Org,
  next: string,
  from: number,
  to: number,
  cursor: number,
): OutlineEdit {
  const text = next.slice(from, next.length - (org.text.length - to));
  return { from, to, text, cursor };
}

/**
 * S-→ and S-← (org-shiftright and org-shiftleft): the heading on the
 * cursor's line with the file's next or previous TODO word, and with none
 * between the last word and the first, as org cycles them. A done word
 * gets the CLOSED date `time`, which stays from one done word to another
 * and goes with the done word, as with org-log-done. Null off a heading's
 * line.
 */
export function cycleTodo(
  org: Org,
  at: number,
  direction: 1 | -1,
  time: Date,
): OutlineEdit | null {
  const heading = headingOnLine(org, at);
  if (!heading) return null;
  // Two #+TODO lines may share a word, which counts once. lessismore: the
  // cycle runs through all open words and then all done words, where org
  // cycles within each #+TODO line's sequence. Revisit when a file of
  // Robert's has two sequences.
  const cycle = [...new Set([null, ...org.todo.open, ...org.todo.done])];
  if (cycle.length === 1) throw new OrgEditError("the file has no TODO words");
  const i = cycle.indexOf(heading.todo);
  const word = cycle[(i + direction + cycle.length) % cycle.length] ?? null;
  const done = word !== null && org.todo.done.includes(word);
  const closed = !done
    ? null
    : heading.done
      ? (heading.planning?.closed ?? timestamp(time))
      : timestamp(time);
  const next = withState(org, heading, word, closed);
  // The cursor stays on its character of the title.
  const { start, level, titleAt } = heading;
  const newTitleAt = start + level + 1 + (word ? word.length + 1 : 0);
  const cursor =
    at >= titleAt ? at + newTitleAt - titleAt : Math.min(at, newTitleAt);
  return editTo(
    org,
    next,
    start,
    heading.drawerAt,
    Math.min(cursor, lineEnd(next, start)),
  );
}

/** The priorities, highest first: org's defaults, with B for a heading without one. */
export const PRIORITIES = ["A", "B", "C"] as const;
export type Priority = (typeof PRIORITIES)[number];

/** A priority's cookie at a title's start, as [#A]: a letter, or a number up to 64, as org reads one. */
const COOKIE = /^\[#([A-Z]|[1-5]?\d|6[0-4])\][ \t]*/;

/**
 * S-↑ and S-↓ (org-priority-up and -down): the heading on the cursor's
 * line one priority higher or lower, and none past A or C, or from a
 * priority outside them, as org does for S-↓. lessismore: org's S-↑ takes
 * D to C. Revisit when a file uses more priorities. A heading without one
 * gets B. lessismore: org gives C after S-↑ and A after S-↓
 * when the key before took a priority away, which needs the last command.
 * Revisit when Robert misses it. Null off a heading's line.
 */
export function shiftPriority(
  org: Org,
  at: number,
  direction: 1 | -1,
): OutlineEdit | null {
  const heading = headingOnLine(org, at);
  if (!heading) return null;
  const now = COOKIE.exec(heading.title)?.[1];
  const i = PRIORITIES.indexOf(now as Priority);
  const next =
    now === undefined
      ? "B"
      : i < 0
        ? null
        : (PRIORITIES[i - direction] ?? null);
  return withPriority(org, heading, at, next);
}

/**
 * C-c , (org-priority): the heading whose part holds the cursor with the
 * priority, or with null without one. Null before the first heading.
 */
export function setPriority(
  org: Org,
  at: number,
  priority: Priority | null,
): OutlineEdit | null {
  const heading = entryAt(org, at);
  return heading ? withPriority(org, heading, at, priority) : null;
}

function withPriority(
  org: Org,
  heading: Heading,
  at: number,
  priority: string | null,
): OutlineEdit {
  const { start, level, todo, title, tags } = heading;
  const cookie = COOKIE.exec(title)?.[0] ?? "";
  const titled =
    (priority ? `[#${priority}] ` : "") + title.slice(cookie.length);
  const line = headingLine(org.todo, level, todo, titled, tags);
  const end = lineEnd(org.text, start);
  // headingLine puts one space before the title, so the title's start
  // moves when there were more.
  const titleAt = start + level + 1 + (todo ? todo.length + 1 : 0);
  const restAt = titleAt + (priority ? 5 : 0);
  const cursor =
    at > end
      ? at + line.length - (end - start)
      : at >= heading.titleAt + cookie.length
        ? Math.min(
            restAt + at - heading.titleAt - cookie.length,
            start + line.length,
          )
        : Math.min(at, titleAt, start + line.length);
  return { from: start, to: end, text: line, cursor };
}

/** A date of a planning line, or a range of two, with its keyword in group 1. */
const PLANNED =
  /(CLOSED|SCHEDULED|DEADLINE):[ \t]*[[<][^\]>\n]*[\]>](?:--[[<][^\]>\n]*[\]>])?/g;

/**
 * C-c C-s and C-c C-d (org-schedule and org-deadline): the heading whose
 * part holds the cursor with `date` as its SCHEDULED or DEADLINE, or
 * without it for null. A new date goes first on the planning line, in
 * place of the old one, with the old one's repeater and warning delay,
 * and the line's other date stays. As in org, a new date takes a CLOSED
 * date away. Null before the first heading.
 */
export function setPlanning(
  org: Org,
  at: number,
  kind: "SCHEDULED" | "DEADLINE",
  date: OrgDate | null,
): OutlineEdit | null {
  const heading = entryAt(org, at);
  if (!heading) return null;
  const { planningAt: from, drawerAt: to } = heading;
  const old = org.text.slice(from, to);
  const entries = [...old.matchAll(PLANNED)];
  if (!date && !entries.some((m) => m[1] === kind))
    throw new OrgEditError(`the heading has no ${kind} date`);
  // The line's other text stays as it is, as org leaves it.
  const indent = indentOf(old);
  let rest = old.slice(indent.length);
  for (const [entry, keyword] of entries) {
    if (keyword !== kind && !(date && keyword === "CLOSED")) continue;
    const place = rest.indexOf(entry);
    rest = rest.slice(0, place) + rest.slice(place + entry.length).trimStart();
  }
  const replaced = entries.find((m) => m[1] === kind)?.[0];
  const all = [
    date && `${kind}: ${restamp(date, true, replaced)}`,
    rest.trim(),
  ].filter(Boolean);
  // A heading's line at the text's end may lack its line break.
  const open = from > 0 && org.text[from - 1] !== "\n" ? "\n" : "";
  const lines = all.length ? `${open}${indent}${all.join(" ")}\n` : "";
  // The cursor stays on the heading's line, and else on its character of
  // the text after the planning line, or at the planning line's start.
  // A planning line at the text's end may lack its line break too.
  const onPlanning =
    at >= from && (at < to || (at === to && to > from && !old.endsWith("\n")));
  const cursor =
    at < from || (open && at === from)
      ? at
      : onPlanning
        ? from
        : at + lines.length - (to - from);
  return { from, to, text: lines, cursor };
}

/** The repeater, with a habit's limit, and the warning delay at the end of a timestamp, as " .+1d/3d -2d". */
const REPEATS =
  /(?:[ \t]+(?:\.\+|\+\+|\+|--|-)\d+[hdwmy](?:\/\d+[hdwmy])?)+(?=[\]>])/;

/**
 * The timestamp of the date, with the repeater and the warning delay of
 * `old`, the text that it replaces, as org keeps them. The old time goes.
 */
function restamp(date: OrgDate, active: boolean, old?: string): string {
  const stamp = orgStamp(date, active);
  // Of a range, the first date's.
  const first = old?.split(/--[<[]/, 1)[0];
  const repeats = (first && REPEATS.exec(first)?.[0]) || "";
  return stamp.slice(0, -1) + repeats + stamp.slice(-1);
}

/** An org timestamp, active or not, with or without its time or a repeater. */
const STAMP = /<\d{4}-\d{2}-\d{2}[^>\n]*>|\[\d{4}-\d{2}-\d{2}[^\]\n]*\]/g;

/**
 * C-c . and C-c ! (org-time-stamp and org-time-stamp-inactive): the date
 * as an active or an inactive timestamp at the cursor, or in place of the
 * timestamp that holds the cursor, with its repeater, as org changes one
 * there.
 */
export function insertTimestamp(
  org: Org,
  at: number,
  date: OrgDate,
  active: boolean,
): OutlineEdit {
  const start = lineStart(org.text, at);
  const line = org.text.slice(start, lineEnd(org.text, at));
  const old = [...line.matchAll(STAMP)].find(
    (m) => start + m.index <= at && at <= start + m.index + m[0].length,
  );
  const stamp = restamp(date, active, old?.[0]);
  const from = old ? start + old.index : at;
  const to = old ? from + old[0].length : at;
  return { from, to, text: stamp, cursor: from + stamp.length };
}

/**
 * C-c C-x C-w and C-c C-x M-w (org-cut-subtree and org-copy-subtree): the
 * subtree of the heading whose part holds the cursor, with the empty lines
 * at its end, goes out of the text. The cut text is the text's [from, to),
 * which a copy keeps without the edit. Null before the first heading.
 */
export function cutSubtreeAt(org: Org, at: number): OutlineEdit | null {
  const heading = entryAt(org, at);
  if (!heading) return null;
  const { start, end } = heading;
  return { from: start, to: end, text: "", cursor: start };
}

/**
 * C-c C-x C-y (org-paste-subtree): the kill `subtree`, one heading or more
 * with their children, before the heading whose line starts at the cursor
 * and at its level, or else before the next heading or at the text's end,
 * at the deeper level of the heading above and of the next one, so that it
 * takes no heading of the text as its child. Its headings keep their
 * levels to each other, and its tags stand at their column again.
 */
export function pasteSubtree(
  org: Org,
  at: number,
  subtree: string,
  top = 1,
): OutlineEdit {
  const sub = parseOrg(subtree, org.todo);
  const first = sub.headings[0];
  if (first?.start !== 0 || sub.headings.some((h) => h.level < first.level))
    throw new OrgEditError(
      "the kill is no subtree: it starts with a heading, and holds none above that heading's level",
    );
  const text = org.text;
  const here = headingOnLine(org, at);
  const before = here?.start === at ? here : undefined;
  const next = before ?? org.headings.find((h) => h.start > at);
  const levelAbove = entryAt(org, at)?.level ?? 1;
  const level = Math.max(
    before ? before.level : Math.max(levelAbove, next?.level ?? 1),
    top,
  );
  const place = next?.start ?? text.length;
  const open = place > 0 && text[place - 1] !== "\n" ? "\n" : "";
  const lines = wholeLines(shifted(sub, level - first.level));
  return {
    from: place,
    to: place,
    text: open + lines,
    cursor: place + open.length,
  };
}
