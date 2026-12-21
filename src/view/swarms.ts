// Cross-machine swarm membership: resolves workers (including workers of
// workers and recently closed workers) to their open root lead, without Bun
// or DOM APIs so the server, the view, and the page share one rule.

export const SWARM_CLOSED_WINDOW_MS = 7 * 86_400_000;

export interface SwarmBlockedWorker {
  /** "<machineLabel>:<agentId>". */
  id: string;
  target: string;
  machine: string;
  agentId: string;
  name: string;
}

export interface SwarmSummary {
  /** Open workers actively working, running background tasks, or queued (excluding blocked). */
  active: number;
  /** Open workers currently blocked waiting on a request. */
  blocked: number;
  /** Open workers currently idle. */
  idle: number;
  /** Workers closed within the last 7 days belonging to this swarm. */
  closed: number;
  /** First blocked open worker, for quick navigation from the lead row. */
  blockedWorker?: SwarmBlockedWorker;
}

export interface ClosedWorkerSummary {
  id: string;
  name: string;
  parent: string;
  closedAt: number;
  target: string;
  machine: string;
  work?: string;
}

export interface SwarmNode {
  targetId: string;
  targetLabel: string;
  id: string;
  parent: string | null;
}

const nodeKey = (targetId: string, id: string) => `${targetId}\0${id}`;

/**
 * Resolves each open worker (across machines, transitively through
 * sub-workers) to its open root lead (`parent === null`).
 * Root agents and orphaned workers whose parent chain does not reach an open
 * root are omitted from the returned map.
 */
export function resolveSwarmRoots<T extends SwarmNode>(
  nodes: readonly T[],
): Map<T, T> {
  const byTarget = new Map<string, T>();
  const byId = new Map<string, T[]>();
  for (const node of nodes) {
    byTarget.set(nodeKey(node.targetId, node.id), node);
    const list = byId.get(node.id);
    if (list) list.push(node);
    else byId.set(node.id, [node]);
  }
  const lookup = (targetId: string, parentId: string): T | undefined => {
    const local = byTarget.get(nodeKey(targetId, parentId));
    if (local) return local;
    const remote = byId.get(parentId);
    return remote?.length ? remote[0] : undefined;
  };
  const roots = new Map<T, T>();
  for (const node of nodes) {
    if (node.parent === null) continue;
    const seen = new Set<T>([node]);
    let cur: T | undefined = node;
    while (cur && cur.parent !== null) {
      const next = lookup(cur.targetId, cur.parent);
      if (!next || seen.has(next)) {
        cur = undefined;
        break;
      }
      seen.add(next);
      cur = next;
    }
    if (cur && cur.parent === null) roots.set(node, cur);
  }
  return roots;
}

/**
 * Resolves closed workers (within the window) to their open root lead,
 * following both open and closed intermediate worker parents.
 */
export function groupClosedWorkers<T extends SwarmNode>(
  openNodes: readonly T[],
  roots: ReadonlyMap<T, T>,
  closedWorkers: readonly ClosedWorkerSummary[],
): Map<T, ClosedWorkerSummary[]> {
  const openByTarget = new Map<string, T>();
  const openById = new Map<string, T[]>();
  for (const node of openNodes) {
    openByTarget.set(nodeKey(node.targetId, node.id), node);
    const list = openById.get(node.id);
    if (list) list.push(node);
    else openById.set(node.id, [node]);
  }
  const closedByTarget = new Map<string, ClosedWorkerSummary>();
  const closedById = new Map<string, ClosedWorkerSummary[]>();
  for (const w of closedWorkers) {
    closedByTarget.set(nodeKey(w.target, w.id), w);
    const list = closedById.get(w.id);
    if (list) list.push(w);
    else closedById.set(w.id, [w]);
  }
  const findOpen = (targetId: string, id: string): T | undefined =>
    openByTarget.get(nodeKey(targetId, id)) ?? openById.get(id)?.[0];
  const findClosed = (
    targetId: string,
    id: string,
  ): ClosedWorkerSummary | undefined =>
    closedByTarget.get(nodeKey(targetId, id)) ?? closedById.get(id)?.[0];

  const grouped = new Map<T, ClosedWorkerSummary[]>();
  for (const worker of closedWorkers) {
    const seen = new Set<string>([worker.id]);
    let parentId: string | null = worker.parent;
    let curTarget = worker.target;
    let lead: T | undefined;
    while (parentId !== null) {
      const openParent = findOpen(curTarget, parentId);
      if (openParent) {
        lead = openParent.parent === null ? openParent : roots.get(openParent);
        break;
      }
      if (seen.has(parentId)) break;
      seen.add(parentId);
      const closedParent = findClosed(curTarget, parentId);
      if (!closedParent) break;
      parentId = closedParent.parent;
      curTarget = closedParent.target;
    }
    if (!lead) continue;
    const list = grouped.get(lead);
    if (list) list.push(worker);
    else grouped.set(lead, [worker]);
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => b.closedAt - a.closedAt || a.id.localeCompare(b.id));
  }
  return grouped;
}

export const swarmAddress = (machineLabel: string, leadId: string): string =>
  `${machineLabel}:${leadId}`;
