// The overview's outline: a branch nests under the agent that it was forked
// from, and a worker under the agent that started it, as subtrees of an
// outline (BRIEF.org, "Branches on the overview"). The parent is the one in
// the agent's record, which never changes. The log of branches reads the
// transcripts and can draw a branch from another line (`turnOwner`).

import { type Group, groupId, type Row } from "./view.ts";

/** How a row hangs under its parent: as a branch of its conversation, or as a worker that it started. */
export type OutlineKind = "branch" | "worker";

export interface OutlineNode {
  row: Row;
  /**
   * The row passes the filters. An unlisted row is an ancestor of a listed
   * one that the filters hide: it shows slim, so that the tree keeps its shape.
   */
  listed: boolean;
  /** How the row hangs under its node's parent, or null for a root. */
  kind: OutlineKind | null;
  /** Workers first, oldest first, then branches by the turn that they left at. */
  children: OutlineNode[];
}

const keyOf = (target: string, agent: string) => `${target}/${agent}`;

/** How `row` hangs under another agent by its record, or null. A branch that an agent started counts as a branch. */
export function kindOf(row: Row): OutlineKind | null {
  const { runner } = row.agent.record;
  return runner.branch ? "branch" : runner.parent !== null ? "worker" : null;
}

/** Finds each row's parent among `all`, the rows of every agent that the overview knows. */
export function parents(all: readonly Row[]): (row: Row) => Row | undefined {
  const rows = new Map(
    all.map((row) => [keyOf(row.target.id, row.agent.record.id), row]),
  );
  return (row) => {
    const { runner } = row.agent.record;
    const id = runner.branch?.parent ?? runner.parent;
    return id === null ? undefined : rows.get(keyOf(row.target.id, id));
  };
}

/**
 * The ancestors of `row`, its parent first. It ends at a parent that the
 * overview does not know, and before an agent that it already holds, in
 * case records name each other.
 */
export function ancestors(
  row: Row,
  parentOf: (row: Row) => Row | undefined,
): Row[] {
  const chain: Row[] = [];
  for (
    let parent = parentOf(row);
    parent && parent !== row && !chain.includes(parent);
    parent = parentOf(parent)
  )
    chain.push(parent);
  return chain;
}

/**
 * The agent whose line holds the turn that the branch `row` left at, as the
 * log draws it: a fork of B at a turn that B shares with its own parent A
 * leaves A's line. Undefined for a row that is no branch or whose parent
 * the overview does not know.
 */
export function turnOwner(
  row: Row,
  parentOf: (row: Row) => Row | undefined,
): Row | undefined {
  const turns = row.agent.record.runner.branch?.turns;
  if (turns === undefined) return undefined;
  return ancestors(row, parentOf).find((owner, i, chain) => {
    const shared = owner.agent.record.runner.branch?.turns;
    // The line goes on to the owner's parent only when the overview knows it.
    return shared === undefined || turns > shared || !chain[i + 1];
  });
}

/**
 * The rows of one group as an outline. `listed` holds the group's rows that
 * pass the filters, in the view's order, and `all` every row of the
 * overview. A row nests under its parent when both are of the same group of
 * the grouping `group`. A tree takes the place of its first listed row, so a
 * family stands where its newest member does when the newest come first.
 */
export function outline(
  listed: readonly Row[],
  all: readonly Row[],
  group: Group,
): OutlineNode[] {
  const parentOf = parents(all);
  const sameGroup = (a: Row, b: Row) =>
    group === "none" || groupId(group, a) === groupId(group, b);
  // The parent that a row nests under: its record's, in the same group.
  // Records that name each other form no tree, so such a row is a root.
  const above = (row: Row) => {
    const chain = ancestors(row, parentOf);
    const [parent] = chain;
    const last = chain.at(-1);
    const loops = last !== undefined && parentOf(last) === row;
    return parent && !loops && sameGroup(row, parent) ? parent : undefined;
  };

  const nodes = new Map<Row, OutlineNode>();
  const rank = new Map<Row, number>();
  const node = (row: Row, listed: boolean): OutlineNode => {
    const made: OutlineNode = { row, listed, kind: null, children: [] };
    nodes.set(row, made);
    return made;
  };
  for (const [i, row] of listed.entries()) {
    node(row, true);
    rank.set(row, i);
  }
  // Each listed row's ancestors, also those that the filters hide. A tree
  // has the rank of its first listed row.
  for (const [i, row] of listed.entries())
    for (let up = above(row); up; up = above(up)) {
      if (!nodes.has(up)) node(up, false);
      rank.set(up, Math.min(rank.get(up) ?? i, i));
    }

  const roots: OutlineNode[] = [];
  for (const made of nodes.values()) {
    const parent = above(made.row);
    const under = parent && nodes.get(parent);
    if (!under) {
      roots.push(made);
      continue;
    }
    made.kind = kindOf(made.row);
    under.children.push(made);
  }
  const created = (n: OutlineNode) => n.row.agent.record.createdAt ?? 0;
  const turns = (n: OutlineNode) =>
    n.row.agent.record.runner.branch?.turns ?? 0;
  for (const made of nodes.values())
    made.children.sort(
      (a, b) =>
        Number(a.kind === "branch") - Number(b.kind === "branch") ||
        turns(a) - turns(b) ||
        created(a) - created(b) ||
        a.row.agent.record.id.localeCompare(b.row.agent.record.id),
    );
  return roots.sort((a, b) => (rank.get(a.row) ?? 0) - (rank.get(b.row) ?? 0));
}

/** The nodes below `node`, in the outline's order. */
export function descendants(node: OutlineNode): OutlineNode[] {
  return node.children.flatMap((child) => [child, ...descendants(child)]);
}
