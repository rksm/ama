import { expect, test } from "bun:test";
import {
  type ClosedWorkerSummary,
  groupClosedWorkers,
  resolveSwarmRoots,
  type SwarmNode,
} from "./swarms.ts";

test("resolveSwarmRoots links local, remote, and nested workers to their open root lead", () => {
  const lead: SwarmNode = {
    targetId: "agent-3",
    targetLabel: "agent-3",
    id: "lead-1",
    parent: null,
  };
  const localWorker: SwarmNode = {
    targetId: "agent-3",
    targetLabel: "agent-3",
    id: "w-local",
    parent: "lead-1",
  };
  const remoteWorker: SwarmNode = {
    targetId: "agent-6",
    targetLabel: "agent-6",
    id: "w-remote",
    parent: "lead-1",
  };
  const nestedWorker: SwarmNode = {
    targetId: "storm",
    targetLabel: "storm",
    id: "w-nested",
    parent: "w-remote",
  };
  const orphan: SwarmNode = {
    targetId: "storm",
    targetLabel: "storm",
    id: "w-orphan",
    parent: "closed-parent",
  };
  const cycleA: SwarmNode = {
    targetId: "storm",
    targetLabel: "storm",
    id: "cyc-a",
    parent: "cyc-b",
  };
  const cycleB: SwarmNode = {
    targetId: "storm",
    targetLabel: "storm",
    id: "cyc-b",
    parent: "cyc-a",
  };

  const roots = resolveSwarmRoots([
    lead,
    localWorker,
    remoteWorker,
    nestedWorker,
    orphan,
    cycleA,
    cycleB,
  ]);
  expect(roots.get(lead)).toBeUndefined();
  expect(roots.get(localWorker)).toBe(lead);
  expect(roots.get(remoteWorker)).toBe(lead);
  expect(roots.get(nestedWorker)).toBe(lead);
  expect(roots.get(orphan)).toBeUndefined();
  expect(roots.get(cycleA)).toBeUndefined();
  expect(roots.get(cycleB)).toBeUndefined();
});

test("groupClosedWorkers links direct, remote, and closed-intermediate workers to their open lead", () => {
  const lead: SwarmNode = {
    targetId: "agent-3",
    targetLabel: "agent-3",
    id: "lead-1",
    parent: null,
  };
  const openWorker: SwarmNode = {
    targetId: "agent-6",
    targetLabel: "agent-6",
    id: "w-open",
    parent: "lead-1",
  };
  const roots = resolveSwarmRoots([lead, openWorker]);
  const closed: ClosedWorkerSummary[] = [
    {
      id: "cw-1",
      name: "Direct closed",
      parent: "lead-1",
      closedAt: 1000,
      target: "agent-6",
      machine: "agent-6",
    },
    {
      id: "cw-2",
      name: "Under open worker",
      parent: "w-open",
      closedAt: 3000,
      target: "storm",
      machine: "storm",
    },
    {
      id: "cw-3",
      name: "Under closed worker",
      parent: "cw-1",
      closedAt: 2000,
      target: "agent-6",
      machine: "agent-6",
    },
    {
      id: "cw-orphan",
      name: "Orphan",
      parent: "gone-lead",
      closedAt: 4000,
      target: "storm",
      machine: "storm",
    },
  ];
  const grouped = groupClosedWorkers([lead, openWorker], roots, closed);
  expect(grouped.get(lead)?.map((w) => w.id)).toEqual(["cw-2", "cw-3", "cw-1"]);
});
