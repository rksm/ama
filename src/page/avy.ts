// Avy's parts without DOM code (BRIEF.org, "Avy"): the labels of the
// candidates, as avy.el's avy-tree makes them, and the matches of the typed
// characters. avy-ui.ts shows them and reads the keys.

import type { Region } from "./keyboard.ts";

/** config.yaml's avy section (BRIEF.org, "Config file"). */
export interface AvySettings {
  /** The keys of the labels, each a character. */
  keys: string;
  /** How long avy-goto-char-timer waits for another character, in seconds. */
  timeout: number;
  /** Whether the text behind the labels dims. */
  background: boolean;
  /** Whether the echo area lists the action keys while the labels show. */
  actionHelp: boolean;
}

/** avy.el's own defaults, and the help on. */
export const DEFAULT_AVY: AvySettings = {
  keys: "asdfghjkl",
  timeout: 0.5,
  background: false,
  actionHelp: true,
};

/** avy.el's avy-subdiv: `n` candidates over `b` keys, in parts that differ by at most one level. */
function subdiv(n: number, b: number): number[] {
  const p = Math.floor(Math.log(n) / Math.log(b) + 1e-6) - 1;
  const x1 = b ** p;
  const x2 = b * x1;
  const n2 = Math.trunc((n - x2) / (x2 - x1));
  const n1 = b - n2 - 1;
  return [
    ...Array<number>(n1).fill(x1),
    n - n1 * x1 - n2 * x2,
    ...Array<number>(n2).fill(x2),
  ];
}

/**
 * The labels of `count` candidates, in their order: key sequences over
 * `keys` of which none starts another, as short as the count allows.
 */
export function labels(count: number, keys: string): string[] {
  const all = [...keys];
  const read = (n: number): string[] =>
    n < all.length
      ? all.slice(0, n)
      : subdiv(n, all.length).flatMap((size, i) =>
          size === 1
            ? [all[i] ?? ""]
            : read(size).map((rest) => (all[i] ?? "") + rest),
        );
  return read(count);
}

/**
 * The text that an action takes at a match: from the match's start to the
 * end of its symbol, which is letters, digits, _ and -, as avy.el goes on
 * by one expression. Where no symbol starts, the one character.
 */
export function symbolAt(value: string, index: number): Region {
  let end = index;
  while (end < value.length && /[\p{L}\p{N}_-]/u.test(value[end] ?? "")) end++;
  return [index, Math.max(end, Math.min(index + 1, value.length))];
}

/**
 * Where `text` starts in the given parts of `value`. Lower case matches any
 * case, as in the search of C-s. A match lies inside one part.
 */
export function matchesIn(
  value: string,
  text: string,
  parts: readonly Region[],
): number[] {
  if (!text) return [];
  const flags = text === text.toLowerCase() ? "giu" : "gu";
  const pattern = new RegExp(RegExp.escape(text), flags);
  const found: number[] = [];
  for (const [start, end] of parts) {
    pattern.lastIndex = start;
    for (let match = pattern.exec(value); match; match = pattern.exec(value)) {
      if (match.index + match[0].length > end) break;
      found.push(match.index);
    }
  }
  return found;
}
