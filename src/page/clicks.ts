// Click and tap rules that live apart from the DOM code, so tests can run them:
// status chips, group headers, and modal dialog backdrops.

/** A box's edges in viewport coordinates, as getBoundingClientRect returns. */
export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface Point {
  x: number;
  y: number;
}

/** Whether `point` lies outside `box`'s border (on a modal dialog's backdrop). */
export function outsideBox(box: Box, point: Point): boolean {
  return (
    point.x < box.left ||
    point.x > box.right ||
    point.y < box.top ||
    point.y > box.bottom
  );
}

/**
 * Whether a click or tap that started at `down` on a modal dialog's backdrop
 * and ended at `up` should dismiss the dialog. A tap that stayed within 10 px
 * of `down` still counts even if blurring a focused field closed the screen
 * keyboard and moved the centered dialog before click fired.
 */
export function backdropDismiss(box: Box, down: Point, up: Point): boolean {
  return outsideBox(box, up) || Math.hypot(up.x - down.x, up.y - down.y) <= 10;
}

/** Ctrl-click on a chip: select only that chip, or every chip when it already is the only one. */
export function soloChip<T>(
  selected: readonly T[],
  chip: T,
  all: readonly T[],
): T[] {
  const alone = selected.length === 1 && selected[0] === chip;
  return alone ? [...all] : [chip];
}

/**
 * A click on a group header collapses or expands that group. With `everyGroup`
 * (alt-click), every shown group gets the clicked group's new state.
 * Returns the new list of collapsed groups.
 */
export function toggleGroup(
  collapsed: readonly string[],
  group: string,
  shown: readonly string[],
  everyGroup: boolean,
): string[] {
  const changed = everyGroup ? shown : [group];
  const others = collapsed.filter((id) => !changed.includes(id));
  return collapsed.includes(group) ? others : [...others, ...changed];
}
