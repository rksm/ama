// What a click on a status chip or a group header does to the page's view
// settings. These rules live apart from the DOM code, so tests can run them.

/** Ctrl-click on a chip: select only that chip, or every chip when it already is the only one. */
export function soloChip<T>(
  selected: ReadonlySet<T>,
  chip: T,
  all: readonly T[],
): Set<T> {
  const alone = selected.size === 1 && selected.has(chip);
  return new Set(alone ? all : [chip]);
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
