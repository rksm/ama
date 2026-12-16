// Word boundaries and Emacs-compatible transpose-words (M-t). Lives apart from
// DOM code so unit tests can run it directly.

export const isWord = (char: string | undefined): boolean =>
  /[\p{L}\p{N}]/u.test(char ?? "");

/** The end of the next word from the index on, where Emacs's M-f stops. */
export function wordEnd(value: string, index: number): number {
  let i = index;
  while (i < value.length && !isWord(value[i])) i++;
  while (i < value.length && isWord(value[i])) i++;
  return i;
}

/** The start of the word before the index, where Emacs's M-b stops. */
export function wordStart(value: string, index: number): number {
  let i = index;
  while (i > 0 && !isWord(value[i - 1])) i--;
  while (i > 0 && isWord(value[i - 1])) i--;
  return i;
}

function forwardWord(value: string, pos: number, count: number): number {
  let p = pos;
  if (count > 0) {
    for (let i = 0; i < count; i++) {
      const next = wordEnd(value, p);
      if (next === p) break;
      p = next;
    }
  } else if (count < 0) {
    for (let i = 0; i < -count; i++) {
      const next = wordStart(value, p);
      if (next === p) break;
      p = next;
    }
  }
  return p;
}

/**
 * Emacs's transpose-subr helper: moves by `step` words from `pos` and back by
 * `-step`, returning both stops (the second is where point lands).
 */
function wordSpan(value: string, pos: number, step: number): [number, number] {
  const first = forwardWord(value, pos, step);
  const second = forwardWord(value, first, -step);
  return [first, second];
}

/**
 * Where a marker at `m` ends up after Emacs's transpose-subr-1 swaps
 * [s1, e1) and [s2, e2) (with s1 <= e1 <= s2 <= e2).
 */
function followTranspose(
  m: number,
  s1: number,
  e1: number,
  s2: number,
  e2: number,
): number {
  if (m < s1) return m;
  if (m < e1) return s1;
  if (m <= s2) return m + (e2 - s2) - (e1 - s1);
  if (m <= e2) return e2;
  return m;
}

const TWO_THINGS = "Don't have two things to transpose";

/** Replacement range, new text, new cursor position, and (for arg 0) exchanged mark. */
export interface TransposeResult {
  from: number;
  to: number;
  text: string;
  point: number;
  mark?: number;
}

/**
 * Emacs's `transpose-words` (transpose-subr with forward-word):
 * - arg > 0: drags the word before or around point forward past `arg` words,
 *   leaving point after the moved word.
 * - arg < 0: drags the word before or around point backward past `-arg` words,
 *   leaving point after the moved word.
 * - arg === 0: swaps the words around or after point and mark, then exchanges
 *   point and mark.
 * Returns an error message when two non-overlapping words cannot be found (or
 * no mark is set for arg === 0).
 */
export function transposeWords(
  value: string,
  point: number,
  arg = 1,
  mark?: number,
): TransposeResult | string {
  let pos1: [number, number];
  let pos2: [number, number];

  if (arg === 0) {
    if (mark === undefined) return "No mark set";
    pos1 = wordSpan(value, point, 1);
    pos2 = wordSpan(value, mark, 1);
  } else if (arg > 0) {
    pos1 = wordSpan(value, point, -1);
    pos2 = wordSpan(value, pos1[1], arg);
  } else {
    pos1 = wordSpan(value, point, -1);
    pos2 = wordSpan(value, pos1[0], arg);
  }

  let r1: [number, number] =
    pos1[0] <= pos1[1] ? [pos1[0], pos1[1]] : [pos1[1], pos1[0]];
  let r2: [number, number] =
    pos2[0] <= pos2[1] ? [pos2[0], pos2[1]] : [pos2[1], pos2[0]];
  if (r1[0] > r2[0]) [r1, r2] = [r2, r1];
  if (r1[1] > r2[0]) return TWO_THINGS;

  const [s1, e1] = r1;
  const [s2, e2] = r2;
  const text = value.slice(s2, e2) + value.slice(e1, s2) + value.slice(s1, e1);

  if (arg === 0) {
    if (mark === undefined) return "No mark set";
    return {
      from: s1,
      to: e2,
      text,
      point: followTranspose(mark, s1, e1, s2, e2),
      mark: followTranspose(point, s1, e1, s2, e2),
    };
  }
  const nextPoint = arg > 0 ? pos2[0] : pos2[0] + (pos1[1] - pos1[0]);
  return { from: s1, to: e2, text, point: nextPoint };
}
