// Multiple cursors in the prompt box and the block editor, as Emacs's
// multiple-cursors package with Robert's bindings: the commands that add
// cursors, without DOM code. keyboard.ts keeps each text field's cursors,
// runs each editing command and each typed key at every cursor, and draws
// them. See BRIEF.org, "Keyboard".

/**
 * A cursor: its point, the other end of its selection, and whether its
 * mark is active, as with config.yaml's emacs-selection. While the mark is
 * active, the anchor is the mark. `kill` is the cursor's own last kill,
 * which a yank gives it back, as mc keeps a kill ring per cursor.
 */
export interface Caret {
  anchor: number;
  point: number;
  active: boolean;
  kill?: string;
}

/** The real cursor, the field's own selection, and the others, in the order of their points. */
export interface Carets {
  real: Caret;
  fakes: Caret[];
}

const at = (point: number): Caret => ({ anchor: point, point, active: false });

/** A cursor's region, start first. */
export const regionOf = ({ anchor, point }: Caret): [number, number] => [
  Math.min(anchor, point),
  Math.max(anchor, point),
];

/**
 * How positions in `old` move with the edit that made `value` of it, as
 * Emacs's markers do: one after the edited text moves with it, and one
 * inside it goes to its start. The edit took place around [lo, hi], such
 * as at the cursor that made it, which settles where it lies when the text
 * around it repeats, as when an "a" goes in after an "a".
 */
export function follow(
  old: string,
  value: string,
  lo = old.length,
  hi = 0,
): (index: number) => number {
  // The edit replaced old[start, oldEnd) with the new text.
  let start = 0;
  const most = Math.min(old.length, value.length, lo);
  while (start < most && old[start] === value[start]) start++;
  let same = 0;
  const sameMost = Math.min(
    old.length - Math.max(start, hi),
    value.length - start,
  );
  while (same < sameMost && old.at(-1 - same) === value.at(-1 - same)) same++;
  const oldEnd = old.length - same;
  const delta = value.length - old.length;
  return (i) => (i > start && i >= oldEnd ? i + delta : Math.min(i, start));
}

/**
 * The place one line of the text down or up at the same column, or at the
 * end of a shorter line, as Emacs's next-logical-line. None from the last
 * or the first line.
 */
export function textLine(
  value: string,
  index: number,
  step: 1 | -1,
): number | undefined {
  const start = value.lastIndexOf("\n", index - 1) + 1;
  const column = index - start;
  const end = value.indexOf("\n", index);
  if (step === -1) {
    if (start === 0) return undefined;
    const above = value.lastIndexOf("\n", start - 2) + 1;
    return Math.min(above + column, start - 1);
  }
  if (end === -1) return undefined;
  const below = value.indexOf("\n", end + 1);
  return Math.min(end + 1 + column, below === -1 ? value.length : below);
}

/** The cursors in the order of their points, without one at the point of another or of the real cursor, as Robert's rk/mc-cursors-merge. */
export function merge({ real, fakes }: Carets): Carets {
  const kept: Caret[] = [];
  for (const caret of [...fakes].sort((a, b) => a.point - b.point)) {
    if (caret.point !== real.point && kept.at(-1)?.point !== caret.point)
      kept.push(caret);
  }
  return { real, fakes: kept };
}

/**
 * mc/mark-next-lines and mc/mark-previous-lines: a new cursor one line
 * below the last cursor, or above the first, at its column.
 */
export function markLines(
  value: string,
  carets: Carets,
  step: 1 | -1,
): Carets | string {
  const points = [carets.real, ...carets.fakes].map((c) => c.point);
  const from = step === 1 ? Math.max(...points) : Math.min(...points);
  const to = textLine(value, from, step);
  if (to === undefined)
    return step === 1 ? "End of buffer" : "Beginning of buffer";
  return merge({ real: carets.real, fakes: [...carets.fakes, at(to)] });
}

/**
 * mc/mark-next-like-this and mc/mark-previous-like-this: with a region, a
 * new cursor at the next match of a cursor's region after the last region,
 * or at the match before the first, with its region selected as the real
 * cursor's is. Case matters. Without a region, a new cursor on the next or
 * the previous line.
 */
export function markLikeThis(
  value: string,
  carets: Carets,
  step: 1 | -1,
): Carets | string {
  const { real, fakes } = carets;
  if (real.anchor === real.point) return markLines(value, carets, step);
  const regions = [real, ...fakes].map(regionOf);
  const texts = [
    ...new Set(regions.map(([s, e]) => value.slice(s, e)).filter(Boolean)),
  ];
  let found: [number, number] | undefined;
  if (step === 1) {
    const from = Math.max(...regions.map(([, e]) => e));
    for (const text of texts) {
      const i = value.indexOf(text, from);
      if (i >= 0 && (!found || i < found[0])) found = [i, i + text.length];
    }
  } else {
    const before = Math.min(...regions.map(([s]) => s));
    for (const text of texts) {
      const i =
        before < text.length
          ? -1
          : value.lastIndexOf(text, before - text.length);
      if (i >= 0 && (!found || i > found[0])) found = [i, i + text.length];
    }
  }
  if (!found) return "No more matches found";
  const [start, end] = found;
  const backward = real.point < real.anchor;
  const caret = backward
    ? { anchor: end, point: start, active: real.active }
    : { anchor: start, point: end, active: real.active };
  return merge({ real, fakes: [...fakes, caret] });
}

/**
 * mc/cycle-forward and mc/cycle-backward: the real cursor goes to the next
 * cursor after it, or the one before, and leaves a cursor where it was. At
 * the last or the first cursor, it goes round to the first or the last with
 * `wrap`, and else stays, as with Robert's mc/cycle-looping-behaviour stop.
 */
export function cycle(
  { real, fakes }: Carets,
  step: 1 | -1,
  wrap = false,
): Carets {
  const next =
    step === 1
      ? (fakes.find((c) => c.point > real.point) ??
        (wrap ? fakes[0] : undefined))
      : (fakes.findLast((c) => c.point < real.point) ??
        (wrap ? fakes.at(-1) : undefined));
  if (!next) return { real, fakes };
  return merge({
    real: next,
    fakes: [...fakes.filter((c) => c !== next), real],
  });
}

/**
 * mc/edit-lines: a cursor on each line of the region, from the mark's line
 * towards the point's, at the point's column, or at the end of a shorter
 * line, as with mc/edit-lines-empty-lines nil. The first one is at the
 * mark, and the real cursor stays at the point. The region ends.
 */
export function editLines(value: string, { real }: Carets): Carets | string {
  if (!real.active && real.anchor === real.point)
    return "Mark a set of lines first";
  const lineOf = (i: number) => value.slice(0, i).split("\n").length;
  const column = real.point - (value.lastIndexOf("\n", real.point - 1) + 1);
  const pointLine = lineOf(real.point);
  const step = pointLine < lineOf(real.anchor) ? -1 : 1;
  /** The place at the point's column one line on, which the region's lines always have. */
  const next = (i: number) => {
    const to = textLine(value, i, step) ?? i;
    const start = value.lastIndexOf("\n", to - 1) + 1;
    const end = value.indexOf("\n", start);
    return Math.min(start + column, end === -1 ? value.length : end);
  };
  let place = real.anchor;
  const atStart = place === value.lastIndexOf("\n", place - 1) + 1;
  if (step === -1 && atStart) place = next(place);
  const fakes: Caret[] = [];
  while (lineOf(place) !== pointLine) {
    fakes.push(at(place));
    place = next(place);
  }
  return merge({ real: at(real.point), fakes });
}
