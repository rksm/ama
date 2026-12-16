// Words and inline-code symbols from a conversation's newest prompts and
// replies, for the prompt box's word completion (src/page/completion.ts,
// src/server/words.ts). Pure data, with no Bun, Node, or DOM APIs, so the
// page, the server, and the machine's `words` query share it.

import type { Entry } from "./entries.ts";

/**
 * A word: letters, digits, and underscores, also joined by single dashes,
 * dots, and slashes, as in "space_membership", "herdr-dashboard", and
 * "src/main.ts". A word ends before a dot or a dash at its end, as at the
 * end of a sentence.
 */
const WORDS = /[\p{L}\p{N}_]+(?:[-./][\p{L}\p{N}_]+)*/gu;
/** A symbol: the text of inline code on one line. */
const SYMBOLS = /`([^`\n]+)`/g;

/** A word or a symbol in a message or the draft. */
export interface Use {
  text: string;
  symbol: boolean;
}

/** Distinct words and inline-code symbols, newest first. */
export interface WordSet {
  words: string[];
  symbols: string[];
}

export const NO_WORDS: WordSet = { words: [], symbols: [] };

/**
 * Accepts the `{words, symbols}` shape of GET /words and degrades an older
 * server's `{texts}` shape (or anything else across a live apply/undo) to
 * NO_WORDS without throwing.
 */
export function wordSetOf(value: unknown): WordSet {
  const obj = value as Partial<WordSet> | null | undefined;
  return Array.isArray(obj?.words) && Array.isArray(obj?.symbols)
    ? { words: obj.words, symbols: obj.symbols }
    : NO_WORDS;
}

/**
 * The words and the symbols of texts, which come oldest first, as a list
 * with the newest first: the last text's last word is first. A symbol's
 * words count as words too.
 */
export function wordUses(texts: readonly string[]): Use[] {
  const uses: Use[] = [];
  for (const text of texts) {
    const found = [
      ...[...text.matchAll(WORDS)].map((m) => ({
        at: m.index,
        text: m[0],
        symbol: false,
      })),
      ...[...text.matchAll(SYMBOLS)].map((m) => ({
        at: m.index,
        text: m[1] ?? "",
        symbol: true,
      })),
    ].sort((a, b) => a.at - b.at);
    for (const { text: word, symbol } of found)
      uses.push({ text: word, symbol });
  }
  return uses.reverse();
}

/** Distinct words and symbols of texts (which come oldest first), newest first. */
export function distinctWords(texts: readonly string[]): WordSet {
  const words = new Set<string>();
  const symbols = new Set<string>();
  for (const use of wordUses(texts)) {
    (use.symbol ? symbols : words).add(use.text);
  }
  return { words: [...words], symbols: [...symbols] };
}

/** The newest prompts and replies among a conversation's entries, oldest first. */
export function recentEntries(entries: readonly Entry[], count: number) {
  const messages = entries
    .flatMap((e) => (e.kind === "prompt" || e.kind === "reply" ? [e] : []))
    .sort((a, b) => a.at - b.at);
  return messages.slice(Math.max(0, messages.length - count));
}

/** Their texts. */
export function recentMessages(
  entries: readonly Entry[],
  count: number,
): string[] {
  return recentEntries(entries, count).map((e) => e.text);
}
