// The Ledger's order (ROUTINES.org, "Workspaces", D79): one sort orders the
// workspaces and the routines inside each, and the grouping puts each
// routine under the workspace that its ROUTINE.md names. Pure, so the page
// and its unit test share it.

import {
  type RoutineRecordView,
  type RoutineState,
  type RoutineView,
  workspaceOf,
} from "./routines.ts";

export const ROUTINE_SORTS = [
  "needs-you",
  "activity",
  "created",
  "name",
] as const;
export type RoutineSort = (typeof ROUTINE_SORTS)[number];

/** Each sort's name, and what it puts first, as the sort's pick shows them. */
export const SORT_NAMES: Record<RoutineSort, { name: string; says: string }> = {
  "needs-you": {
    name: "Needs you first",
    says: "asks, broken, late, waiting, then the rest; a workspace by its most urgent routine",
  },
  activity: {
    name: "Last activity",
    says: "newest run, event, or log book entry first",
  },
  created: {
    name: "Created",
    says: "newest routine first; a workspace by its oldest",
  },
  name: { name: "Name", says: "a to z" },
};

/** The states from the most urgent to the least, for "needs you first". */
export const URGENCY: readonly RoutineState[] = [
  "asks",
  "broken",
  "late",
  "waiting",
  "on",
  "silent",
  "paused",
  "ended",
  "off",
];

/** What the order reads of a routine. */
export type Ordered = Pick<
  RoutineView,
  | "name"
  | "machine"
  | "state"
  | "runs"
  | "events"
  | "log"
  | "workspace"
  | "indicator"
> & {
  record: Pick<RoutineRecordView, "createdAt" | "waiting" | "pending"> | null;
};

/** A workspace with its routines in the sort's order. */
export interface Workspace<T extends Ordered = RoutineView> {
  name: string;
  routines: T[];
}

/**
 * The newest start or end of its runs, event, or log book entry that its
 * view holds, or 0. The view's events leave out those that wait for a run
 * or the triage, which its record holds.
 */
export function lastActivity(view: Ordered): number {
  if (view.indicator) return view.indicator.lastActivity;
  return Math.max(
    0,
    ...view.runs.flatMap((r) => [r.startedAt, r.endedAt ?? 0]),
    ...view.events.map((e) => e.at),
    ...(view.record?.waiting ?? []).map((e) => e.at),
    ...(view.record?.pending ?? []).map((e) => e.at),
    ...view.log.map((e) => e.at),
  );
}

const byName = (a: string, b: string) => a.localeCompare(b, "en");

/**
 * A routine's rank under the sort: smaller comes first. "Created" ranks a
 * routine without a record last.
 */
function rank(view: Ordered, sort: RoutineSort): number {
  if (sort === "needs-you") return URGENCY.indexOf(view.state);
  if (sort === "activity") return -lastActivity(view);
  if (sort === "created") return -(view.record?.createdAt ?? -Infinity);
  return 0;
}

const compareRoutines =
  (sort: RoutineSort) =>
  (a: Ordered, b: Ordered): number =>
    rank(a, sort) - rank(b, sort) ||
    byName(a.name, b.name) ||
    byName(a.machine, b.machine);

/** The routines in the sort's order: the flat list's. */
export function sortRoutines<T extends Ordered>(
  routines: readonly T[],
  sort: RoutineSort,
): T[] {
  return routines.toSorted(compareRoutines(sort));
}

/**
 * A workspace's rank: its most urgent routine, its newest activity, or its
 * oldest record (newest first, a workspace without any record last).
 */
function workspaceRank(routines: readonly Ordered[], sort: RoutineSort) {
  if (sort === "created") {
    const created = routines.flatMap((r) =>
      r.record ? [r.record.createdAt] : [],
    );
    return created.length ? -Math.min(...created) : Infinity;
  }
  return Math.min(...routines.map((r) => rank(r, sort)));
}

/** The routines grouped by workspaceOf, the workspaces and the routines in each in the sort's order. */
export function groupRoutines<T extends Ordered>(
  routines: readonly T[],
  sort: RoutineSort,
): Workspace<T>[] {
  const groups = Map.groupBy(sortRoutines(routines, sort), workspaceOf);
  return [...groups]
    .map(([name, routines]) => ({
      name,
      routines,
      rank: workspaceRank(routines, sort),
    }))
    .sort((a, b) => a.rank - b.rank || byName(a.name, b.name))
    .map(({ name, routines }) => ({ name, routines }));
}
