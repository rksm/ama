// Rich text for a run's messages to Robert (ROUTINES.org, "Messages"): plain
// text plus a list of marked spans, which Telegram takes as the `entities`
// of sendMessage and the log book renders as HTML. The spans count UTF-16
// units, as Telegram does and as a string's indexes do, so nothing needs
// escaping, and a cut only drops or shortens the spans past it.
//
// markdown() reads a small subset of Markdown into it, and leaves all else
// as typed, so a text without Markdown comes out unchanged:
// - a line "# Title" to "###### Title" becomes the bold line "Title"
// - [title](https://…) becomes a link, with http and https only
// - **bold**, *italic* and _italic_, `code`, and ``` fenced blocks ```
// The spans nest as Telegram allows: a link's title holds no marks, and a
// bold or italic span leaves out the code spans in it.
// lessismore: an emphasis takes the first closing mark of its line, also one
// in code or in an address, reads no backslash escapes, and takes no "\r\n"
// line ends. Revisit when a run's messages come out wrong for it.

import type { TellReason } from "./routines.ts";

/** A marked span: Telegram's MessageEntity, of the kinds that ama makes. */
export interface Span {
  type: "bold" | "italic" | "code" | "pre" | "text_link";
  offset: number;
  length: number;
  /** A text_link's address. */
  url?: string;
  /** A pre block's language. */
  language?: string;
}

export interface RichText {
  text: string;
  spans: Span[];
}

/** A text without marks. */
export const plain = (text: string): RichText => ({ text, spans: [] });

/**
 * A message's text as the phone and the log book show it: only a run's
 * `ama routine tell` is Markdown. ama's own texts, a run's verdict line, and
 * an urgent event's title stay as typed.
 */
export const toldText = (why: TellReason, text: string): RichText =>
  why === "tell" ? markdown(text) : plain(text);

const HEADING = /^#{1,6}[ \t]+(?=\S)/;
const FENCE = /^```[ \t]*([\w+-]*)[ \t]*$/;
const FENCE_END = /^```[ \t]*$/;
const BARE_URL = /^https?:\/\/[^\s<>]+/i;
const CODE = /^`([^`]+)`/;
// An address may hold one level of parentheses, as Wikipedia's do.
const LINK =
  /^\[([^[\]\n]+)\]\((https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/i;
// "_" counts, so that a name such as __init__.py stays as typed.
const WORD = /[\p{L}\p{N}_]/u;
const SPACE = /\s/;

/** Whether a text opens with a block, a heading or a fenced block, which needs a line of its own. */
export const opensWithBlock = (text: string): boolean =>
  HEADING.test(text) || FENCE.test(text.split("\n", 1)[0] ?? "");

/** The text and spans of the Markdown subset of the top of this file. */
export function markdown(source: string): RichText {
  const lines = source.split("\n");
  const parts: RichText[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fence = FENCE.exec(line);
    const end = fence
      ? lines.findIndex((l, j) => j > i && FENCE_END.test(l))
      : -1;
    if (fence && end > i) {
      const code = lines.slice(i + 1, end).join("\n");
      const language = fence[1] ? { language: fence[1] } : {};
      parts.push({
        text: code,
        spans: code
          ? [{ type: "pre", offset: 0, length: code.length, ...language }]
          : [],
      });
      i = end;
      continue;
    }
    const heading = HEADING.exec(line);
    if (!heading) {
      parts.push(inline(line));
      continue;
    }
    const title = inline(line.slice(heading[0].length).trimEnd());
    parts.push({
      text: title.text,
      spans: [...around("bold", 0, title), ...title.spans],
    });
  }
  const rich = join(parts, "\n");
  // Outer spans first, as a reader of the list expects.
  rich.spans.sort((a, b) => a.offset - b.offset || b.length - a.length);
  return rich;
}

/** One line's links, code, and emphasis. */
function inline(line: string): RichText {
  let text = "";
  const spans: Span[] = [];
  let i = 0;
  while (i < line.length) {
    const rest = line.slice(i);
    // A bare address stays whole, so that its "_" or "*" marks nothing.
    const url = WORD.test(line[i - 1] ?? "") ? null : BARE_URL.exec(rest);
    if (url) {
      text += url[0];
      i += url[0].length;
      continue;
    }
    const code = CODE.exec(rest);
    if (code) {
      const content = code[1] ?? "";
      spans.push({ type: "code", offset: text.length, length: content.length });
      text += content;
      i += code[0].length;
      continue;
    }
    // An image, ![alt](url), stays as typed.
    const link = line[i - 1] === "!" ? null : LINK.exec(rest);
    if (link) {
      const title = link[1] ?? "";
      spans.push({
        type: "text_link",
        offset: text.length,
        length: title.length,
        url: link[2] ?? "",
      });
      text += title;
      i += link[0].length;
      continue;
    }
    const emphasis = emphasisAt(line, i);
    if (emphasis) {
      const inner = inline(emphasis.content);
      spans.push(
        ...around(emphasis.type, text.length, inner),
        ...inner.spans.map((s) => ({ ...s, offset: s.offset + text.length })),
      );
      text += inner.text;
      i = emphasis.end;
      continue;
    }
    text += line[i];
    i++;
  }
  return { text, spans };
}

/**
 * The bold or italic span at `i` of a line: its content and the index after
 * its closing mark. A mark opens before a non-space and closes after one,
 * and a single "*" or "_" stands outside a word, so that snake_case and
 * 2*3*4 stay as typed.
 */
function emphasisAt(
  line: string,
  i: number,
): { type: "bold" | "italic"; content: string; end: number } | null {
  if (line.startsWith("**", i)) {
    const close = line.indexOf("**", i + 2);
    const content = line.slice(i + 2, close);
    if (close < 0 || !content || SPACE.test(content[0] ?? "")) return null;
    if (SPACE.test(content.at(-1) ?? "")) return null;
    return { type: "bold", content, end: close + 2 };
  }
  const mark = line[i];
  if (mark !== "*" && mark !== "_") return null;
  const next = line[i + 1] ?? " ";
  if (WORD.test(line[i - 1] ?? "") || SPACE.test(next) || next === mark)
    return null;
  for (let j = i + 2; j < line.length; j++) {
    if (line[j] !== mark) continue;
    if (SPACE.test(line[j - 1] ?? "") || WORD.test(line[j + 1] ?? "")) continue;
    return { type: "italic", content: line.slice(i + 1, j), end: j + 1 };
  }
  return null;
}

/**
 * A bold or italic span over all of `inner`, placed at `offset`, without its
 * code spans: Telegram lets no span hold code.
 */
function around(
  type: "bold" | "italic",
  offset: number,
  inner: RichText,
): Span[] {
  const spans: Span[] = [];
  let from = 0;
  const codes = inner.spans.filter((s) => s.type === "code");
  for (const stop of [...codes, { offset: inner.text.length, length: 0 }]) {
    if (stop.offset > from)
      spans.push({ type, offset: offset + from, length: stop.offset - from });
    from = stop.offset + stop.length;
  }
  return spans;
}

/** The texts one after the other, with `separator` between them, and their spans moved along. */
export function join(parts: RichText[], separator = ""): RichText {
  let text = "";
  const spans: Span[] = [];
  parts.forEach((part, n) => {
    if (n > 0) text += separator;
    for (const s of part.spans)
      spans.push({ ...s, offset: s.offset + text.length });
    text += part.text;
  });
  return { text, spans };
}

/**
 * The text for a reader without spans: each link's address after its title,
 * as "title (https://…)", so that no address gets lost. It needs the spans
 * in order, as markdown(), join(), and cut() keep them.
 */
export function spelledOut({ text, spans }: RichText): string {
  let out = "";
  let at = 0;
  for (const s of spans) {
    if (s.type !== "text_link") continue;
    const end = s.offset + s.length;
    out += `${text.slice(at, end)} (${s.url})`;
    at = end;
  }
  return out + text.slice(at);
}

/** The text cut to `most` UTF-16 units with its "…", at a whole character, and its spans cut with it. */
export function cut(rich: RichText, most: number): RichText {
  if (rich.text.length <= most) return rich;
  let kept = "";
  for (const char of rich.text) {
    if (kept.length + char.length > most - 1) break;
    kept += char;
  }
  return {
    text: `${kept}…`,
    spans: rich.spans.flatMap((s) =>
      s.offset >= kept.length
        ? []
        : [{ ...s, length: Math.min(s.length, kept.length - s.offset) }],
    ),
  };
}
