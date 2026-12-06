// Where the cards beside a conversation's blocks stand, and where a note's
// range lies in a block's text (cards.ts). Two small rules without the DOM,
// so that their tests need none.

/**
 * The tops of a block's cards, in their order: each at the top that it
 * wants, the height of its marked text, or under the card before it with
 * `gap` between them, whichever is lower.
 */
export function stackCards(
  cards: readonly { wanted: number; height: number }[],
  gap: number,
): number[] {
  const tops: number[] = [];
  let free = 0;
  for (const { wanted, height } of cards) {
    const top = Math.max(wanted, free);
    tops.push(top);
    free = top + height + gap;
  }
  return tops;
}

/**
 * Where the range `[start, end]` of a block's text lies in the text nodes
 * of the lengths `lengths`, in their order: the node and the offset in it
 * of each end. Null where the text is shorter than the range now, so that
 * the range marks nothing.
 */
export function rangeIn(
  lengths: readonly number[],
  [start, end]: readonly [number, number],
): { start: [number, number]; end: [number, number] } | null {
  let at = 0;
  let from: [number, number] | null = null;
  for (const [node, length] of lengths.entries()) {
    const next = at + length;
    if (!from && start < next) from = [node, start - at];
    if (from && end <= next) return { start: from, end: [node, end - at] };
    at = next;
  }
  return null;
}

/**
 * The range of a block's text between two points, each a text node of the
 * lengths `lengths` and an offset in it: the inverse of rangeIn, which a new
 * note's tie records (D25). Null where the range is empty.
 */
export function offsetsIn(
  lengths: readonly number[],
  start: readonly [number, number],
  end: readonly [number, number],
): [number, number] | null {
  const at = ([node, offset]: readonly [number, number]) =>
    lengths.slice(0, node).reduce((sum, length) => sum + length, 0) + offset;
  const [from, to] = [at(start), at(end)];
  return from < to ? [from, to] : null;
}

/**
 * Where the box of a narrow window stands in its host, as the host's CSS
 * offsets: right under the lowest of the rectangles `under`, such as the
 * lines of the marked text, and at the left of the first, but inside the
 * host by `inset` on both sides as far as its width `width` allows.
 */
export function boxPlace(
  under: readonly { left: number; bottom: number }[],
  host: { left: number; top: number; width: number },
  width: number,
  inset = 12,
): { top: number; left: number } {
  const bottom = Math.max(...under.map((rect) => rect.bottom));
  const left = (under[0]?.left ?? host.left) - host.left;
  return {
    top: bottom - host.top + 4,
    left: Math.max(inset, Math.min(left, host.width - width - inset)),
  };
}
