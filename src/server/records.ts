// Keeps the store in sync with one machine's records, through the machine
// client's watch. It maps each record into the agent that the view knows,
// under Herdr's field names, as RUNTIME.org's "The dashboard server" asks:
// `pane_id` holds the agent's ID, `agent_status` the status of "Status and
// unread", `agent_session` the conversation, and `state_change_seq` the
// record's seq. The record's own fields come as `runner`.
//
// The store takes the whole machine as a snapshot after each change: a
// change of one agent pushes only that agent to the pages (state.ts).

import type {
  AgentStatus,
  HerdrAgent,
  HerdrWorkspace,
  Snapshot,
  Target,
} from "../herdr/client.ts";
import type { AgentRecord, Workspace } from "../runner/record.ts";
import {
  connectMachine,
  type MachineClient,
  type MachineOptions,
} from "./machine.ts";
import type { Store } from "./state.ts";

/** The fields of a runner's record that Herdr's agent has no name for. */
export interface RunnerFields {
  /** The pending requests, oldest first. The form shows the oldest. */
  requests: AgentRecord["requests"];
  queue: AgentRecord["queue"];
  turns: number;
  readTurns: number;
  /** The ID of the agent that started this one, or null. */
  parent: string | null;
  /** The name of the agent's profile. */
  profile: string;
  notes: AgentRecord["notes"];
  /** What closed the agent, or null while it is open. */
  closed: AgentRecord["closed"];
  /** The settings that the runner gave the harness. They win over the transcript's. */
  model: string | null;
  effort: string | null;
  /** How full the context is, from the harness's own count. */
  context: AgentRecord["context"];
}

/** Starts following the target's machine, and returns its client for the actions. */
export function followMachine(
  target: Target,
  store: Store,
  options: MachineOptions,
): MachineClient {
  const records = new Map<string, AgentRecord>();
  const workspaces = new Map<string, Workspace>();
  const apply = () =>
    store.applySnapshot(target.id, machineSnapshot(records, workspaces));
  return connectMachine(
    target,
    (event) => {
      switch (event.type) {
        case "snapshot":
          records.clear();
          for (const record of event.agents) records.set(record.id, record);
          workspaces.clear();
          for (const w of event.workspaces) workspaces.set(w.id, w);
          apply();
          store.setStatus(target.id, "online", event.problem);
          return;
        case "agent":
          // A closed agent leaves the open agents. The watch shows an agent
          // whose runner died as closed too.
          if (event.agent.closed) records.delete(event.agent.id);
          else records.set(event.agent.id, event.agent);
          return apply();
        case "agent-gone":
          records.delete(event.id);
          return apply();
        case "workspace":
          workspaces.set(event.workspace.id, event.workspace);
          return apply();
        case "workspace-gone":
          workspaces.delete(event.id);
          return apply();
        case "offline":
          store.setStatus(target.id, "offline", event.reason, event.retryAt);
      }
    },
    options,
  );
}

/**
 * The machine's open agents and workspaces as a Herdr snapshot. Agents come
 * in the order of their workspaces, and in a workspace by their start. A
 * workspace shows while it has an open agent. Each agent has a tab of its
 * own, named as the agent.
 */
export function machineSnapshot(
  records: Map<string, AgentRecord>,
  workspaces: Map<string, Workspace>,
): Snapshot {
  const open = [...records.values()].filter((r) => !r.closed);
  const order = (id: string) => workspaces.get(id)?.order ?? Infinity;
  const agents = open
    .sort(
      (a, b) =>
        order(a.workspace.id) - order(b.workspace.id) ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id),
    )
    .map(agentOf);
  const used = new Set(open.map((r) => r.workspace.id));
  const shown: HerdrWorkspace[] = [...workspaces.values()]
    .filter((w) => used.has(w.id))
    .sort((a, b) => a.order - b.order)
    .map((w, i) => ({ workspace_id: w.id, label: w.name, number: i + 1 }));
  const tabs = open.map((r) => ({ tab_id: r.id, label: r.name }));
  return { workspaces: shown, tabs, agents };
}

/** The record as the agent that the view knows. */
export function agentOf(record: AgentRecord): HerdrAgent {
  return {
    pane_id: record.id,
    workspace_id: record.workspace.id,
    tab_id: record.id,
    agent: record.harness,
    name: record.name,
    agent_status: statusOf(record),
    ...(record.conversation && { agent_session: record.conversation }),
    cwd: record.cwd,
    state_change_seq: record.seq,
    runner: {
      requests: record.requests,
      queue: record.queue,
      turns: record.turns,
      readTurns: record.readTurns,
      parent: record.parent,
      profile: record.profile.name,
      notes: record.notes,
      closed: record.closed,
      model: record.model,
      effort: record.effort,
      context: record.context,
    },
  };
}

/** The status of RUNTIME.org's "Status and unread", with Herdr's "done" for unread. */
function statusOf(record: AgentRecord): AgentStatus {
  if (record.requests.length > 0) return "blocked";
  if (record.activity === "starting" || record.activity === "working") {
    return "working";
  }
  return record.turns > record.readTurns ? "done" : "idle";
}
