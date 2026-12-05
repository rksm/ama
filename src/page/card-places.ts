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
