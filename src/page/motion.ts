// Which table rows a live update moved, so the page can slide them from their
// old place to the new one (the FLIP technique). This rule lives apart from
// the DOM code, so tests can run it.

/**
 * Compares the rows' top edges before and after a render, keyed by row.
 * Returns each row that moved, with its old position relative to the new one
 * in pixels, and each new row as "new". Rows that stayed in place are left
 * out. Without rows before, as on the first render, nothing moves.
 */
export function moves(
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
): Map<string, number | "new"> {
  const result = new Map<string, number | "new">();
  if (!before.size) return result;
  for (const [key, top] of after) {
    const old = before.get(key);
    if (old === undefined) result.set(key, "new");
    else if (Math.abs(old - top) >= 1) result.set(key, old - top);
  }
  return result;
}
