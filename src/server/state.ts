// The dashboard's view of all targets. The live loops write into the store;
// the store tells its listeners (the SSE streams) what changed.
//
// The page imports these types, so this file is the contract between the
// server and the page.

import type { HerdrAgent, HerdrWorkspace, Snapshot } from "../herdr/client.ts";

/**
 * A sub-agent runs in a tab whose label starts with a tag in brackets whose
 * first word is "sub", such as "[sub cl] review" or "[sub]". Delegation
 * workers use these labels. "[subway]" and "[sub-cl]" are not such tags.
 */
export function isSubAgentTab(label: string): boolean {
  return /^\[sub(\s[^\]]*)?\]/.test(label);
}

export type TargetStatus = "connecting" | "online" | "offline";

export interface WorkspaceView {
  id: string;
  label: string;
  number: number;
  // Step 5 adds the AI line of the workspace here.
}

/** The AI summary of one agent, as BRIEF.org defines its output. Step 5 fills it. */
export interface AgentSummary {
  work: string;
  status: "needs_you" | "in_progress" | "done";
  next: string;
  links: { label: string; url: string }[];
}

export interface AgentView {
  /** The agent's fields as Herdr reports them. The AI module takes this object as its input. */
  herdr: HerdrAgent;
  /** When the agent last did something, in ms since the epoch. For now, the time the server saw its last status change. */
  lastActivity: number | null;
  summary: AgentSummary | null;
}

export interface TargetInfo {
  id: string;
  label: string;
  status: TargetStatus;
  /** Why the last connection failed or ended. */
  error: string | null;
  /** When the next connection attempt starts, in ms since the epoch. */
  retryAt: number | null;
  workspaces: WorkspaceView[];
}

export interface TargetView extends TargetInfo {
  agents: AgentView[];
}

export interface State {
  staleDays: number;
  /** The "Show sub-agents" switch. A server restart turns it off. */
  showSubAgents: boolean;
  targets: TargetView[];
}

/** A message on the SSE stream. */
export type Change =
  | { type: "state"; state: State }
  | { type: "target"; target: TargetInfo }
  | { type: "settings"; showSubAgents: boolean }
  | { type: "agents"; target: string; upsert: AgentView[]; remove: string[] };

interface TargetEntry {
  info: TargetInfo;
  /**
   * The agents the page shows. Hidden sub-agents never enter this map, so
   * nothing that works from the store sees them: the page, the actions, and
   * step 5's refreshes and transcript reads.
   */
  agents: Map<string, AgentView>;
  /** Tab labels by tab ID, from the last snapshot. */
  tabs: Map<string, string>;
  /** The last agent list from Herdr, hidden sub-agents included, so the switch can apply at once. */
  polled: HerdrAgent[];
}

export class Store {
  private readonly targets = new Map<string, TargetEntry>();
  private readonly listeners = new Set<(change: Change) => void>();
  private showSubAgents = false;

  constructor(
    readonly staleDays: number,
    targets: { id: string; label: string }[],
  ) {
    for (const { id, label } of targets) {
      const info: TargetInfo = {
        id,
        label,
        status: "connecting",
        error: null,
        retryAt: null,
        workspaces: [],
      };
      this.targets.set(id, {
        info,
        agents: new Map(),
        tabs: new Map(),
        polled: [],
      });
    }
  }

  state(): State {
    const targets = [...this.targets.values()].map((t) => ({
      ...t.info,
      agents: [...t.agents.values()],
    }));
    return {
      staleDays: this.staleDays,
      showSubAgents: this.showSubAgents,
      targets,
    };
  }

  agent(targetId: string, paneId: string): AgentView | undefined {
    return this.targets.get(targetId)?.agents.get(paneId);
  }

  /** Calls `listener` with each change until the returned function is called. */
  listen(listener: (change: Change) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setShowSubAgents(show: boolean): void {
    if (show === this.showSubAgents) return;
    this.showSubAgents = show;
    this.emit({ type: "settings", showSubAgents: show });
    for (const [id, target] of this.targets) {
      this.applyAgents(id, target.polled);
    }
  }

  setStatus(
    id: string,
    status: TargetStatus,
    error: string | null = null,
    retryAt: number | null = null,
  ): void {
    this.updateInfo(id, { status, error, retryAt });
  }

  applySnapshot(id: string, snapshot: Snapshot, now = Date.now()): void {
    const workspaces = snapshot.workspaces
      .map(workspaceView)
      .sort((a, b) => a.number - b.number);
    this.updateInfo(id, { workspaces });
    this.entry(id).tabs = new Map(
      snapshot.tabs.map((tab) => [tab.tab_id, tab.label]),
    );
    this.applyAgents(id, snapshot.agents, now);
  }

  /** Replaces the target's agents and pushes only those that changed. */
  applyAgents(id: string, agents: HerdrAgent[], now = Date.now()): void {
    const target = this.entry(id);
    target.polled = agents;
    // A tab that no snapshot has named yet might be a sub-agent's. The event
    // for the new tab brings a snapshot a moment later.
    const shown = this.showSubAgents
      ? agents
      : agents.filter((a) => {
          const label = target.tabs.get(a.tab_id);
          return label !== undefined && !isSubAgentTab(label);
        });
    const next = new Map<string, AgentView>();
    const upsert: AgentView[] = [];
    for (const raw of shown) {
      const herdr = pickAgent(raw);
      const old = target.agents.get(herdr.pane_id);
      if (old && Bun.deepEquals(old.herdr, herdr)) {
        next.set(herdr.pane_id, old);
        continue;
      }
      const statusChanged =
        old !== undefined &&
        old.herdr.state_change_seq !== herdr.state_change_seq;
      const view: AgentView = {
        herdr,
        lastActivity: statusChanged ? now : (old?.lastActivity ?? null),
        summary: old?.summary ?? null,
      };
      next.set(herdr.pane_id, view);
      upsert.push(view);
    }
    const remove = [...target.agents.keys()].filter(
      (paneId) => !next.has(paneId),
    );
    target.agents = next;
    if (upsert.length || remove.length)
      this.emit({ type: "agents", target: id, upsert, remove });
  }

  private updateInfo(id: string, patch: Partial<TargetInfo>): void {
    const target = this.entry(id);
    const info = { ...target.info, ...patch };
    if (Bun.deepEquals(info, target.info)) return;
    target.info = info;
    this.emit({ type: "target", target: info });
  }

  private entry(id: string): TargetEntry {
    const target = this.targets.get(id);
    if (!target) throw new Error(`unknown target ${id}`);
    return target;
  }

  private emit(change: Change): void {
    for (const listener of this.listeners) listener(change);
  }
}

function workspaceView(w: HerdrWorkspace): WorkspaceView {
  return { id: w.workspace_id, label: w.label, number: w.number };
}

/**
 * Copies the fields the dashboard uses. Leaving out fields that change often
 * but do not show, such as `revision` and `focused`, keeps quiet agents quiet.
 */
function pickAgent(a: HerdrAgent): HerdrAgent {
  return {
    pane_id: a.pane_id,
    workspace_id: a.workspace_id,
    tab_id: a.tab_id,
    agent: a.agent,
    name: a.name,
    agent_status: a.agent_status,
    agent_session: a.agent_session,
    cwd: a.cwd,
    terminal_title_stripped: a.terminal_title_stripped,
    state_change_seq: a.state_change_seq,
  };
}
