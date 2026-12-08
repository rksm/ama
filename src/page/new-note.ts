// A new note beside a conversation, as its draft holds it (ORG-NOTES.org,
// "Notes beside a conversation", D7, D25, D26, O12): the tie and the file,
// the quote of the marked text, and the note that the draft's text makes,
// and the text of a note from a pin (pin-note.ts). No DOM code here:
// card-draft.ts shows the draft.

import { headingLevel } from "../shared/org.ts";
import type { TieRequest } from "../view/org.ts";
import { copyText, entriesOf, type ItemBlock } from "./blocks.ts";

/** A new note's draft beside its block: its tie and the file that it goes into (D7, D27). A reload keeps it. */
export interface Draft {
  tie: TieRequest;
  file: string;
}

/** A quote block of org, as orgQuote writes it, anywhere in a text. */
const QUOTE = /^#\+begin_quote[ \t]*\n(?:[\s\S]*?\n)?#\+end_quote[ \t]*$/im;
/** The most words that a title takes from a quote. */
const WORDS = 8;

/**
 * The text as an org quote block (D25). A line of stars and a space would
 * end the note as a heading, also inside the block (O12), so such a line
 * gets one space in front, which makes it a list's line and keeps its text.
 */
export function orgQuote(text: string): string {
  const lines = text
    .replace(/\n+$/, "")
    .split("\n")
    .map((line) => (headingLevel(line, 0) > 0 ? ` ${line}` : line));
  return `#+begin_quote\n${lines.join("\n")}\n#+end_quote`;
}

/**
 * The draft's text at its start: the quote between two empty lines, so
 * that a move of the cursor out of it lands on a line of its own.
 */
export const draftText = (quote: string | null): string =>
  quote === null ? "" : `\n${quote}\n`;

/**
 * The title and the text of the note that a draft's text makes (D26): the
 * title is the first line of Robert's own text, and the quote goes under
 * it, then the rest of his text. A draft of nothing but the quote takes the
 * quote's first words. Null for a draft without text.
 */
export function newNoteOf(
  draft: string,
): { title: string; text: string } | null {
  const quote = QUOTE.exec(draft)?.[0] ?? "";
  const own = (quote ? draft.replace(quote, "") : draft).split("\n");
  const at = own.findIndex((line) => line.trim());
  if (at < 0) {
    if (!quote) return null;
    const words = quote.split("\n").slice(1, -1).join(" ").split(/\s+/);
    const shown = words.filter(Boolean);
    const title =
      shown.slice(0, WORDS).join(" ") + (shown.length > WORDS ? " …" : "");
    return title ? { title, text: quote } : null;
  }
  const rest = [...own.slice(0, at), ...own.slice(at + 1)]
    .join("\n")
    .replace(/^\s*\n/, "")
    .trimEnd();
  return {
    title: (own[at] as string).trim(),
    text: [quote, rest].filter(Boolean).join("\n\n"),
  };
}

/**
 * A line that org escapes in a block: a "*" or a "#+" at its start, after
 * spaces and commas, gets one more comma (org-escape-code-in-string).
 */
const ESCAPE = /^([ \t]*)(,*(?:\*|#\+))/gm;

/**
 * The note's text: the block's text as "w w" copies it, in a source block of
 * Markdown, or for a tool call's or a result's text, in an example block.
 */
export function pinNoteText(block: ItemBlock): string {
  const [begin, end] =
    block.kind === "entry"
      ? ["#+begin_src markdown", "#+end_src"]
      : ["#+begin_example", "#+end_example"];
  const text = copyText(entriesOf(block))
    .replace(/\n+$/, "")
    .replace(ESCAPE, "$1,$2");
  return `${begin}\n${text}\n${end}`;
}
