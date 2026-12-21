// The dashboard's view of all targets. The live loops, the activity tracker,
// and the refreshes write into the store; the store tells its listeners (the
// SSE streams, the activity tracker) what changed. It also records the agents
// that close in the closed list.
//
// The page imports these types, so this file is the contract between the
// server and the page.

import type { ContextUse } from "../conversation/entries.ts";
import type { RunnerConversation } from "../conversation/history.ts";
import type { ModelSetting } from "../conversation/model.ts";
import type { PendingQuestion } from "../conversation/question.ts";
import type { Tasks } from "../conversation/tasks.ts";
import type { AgentFacts } from "../runner/facts.ts";
import { isMetaProfile } from "../runner/profiles.ts";
import { PROTO, type RequestView, type Workspace } from "../runner/record.ts";
import type { HealthIssue } from "../shared/status.ts";
import type {
  AgentMeta,
  ManualStatus,
  Silence,
  StoredLine,
  StoredSummary,
} from "../view/meta.ts";
import type { OrgChangeJson } from "../view/org.ts";
import type { Pin } from "../view/pins.ts";
import type { QuotaJson, QuotaPrices, QuotaSession } from "../view/quota.ts";
import { isKeeperId } from "../view/routines.ts";
import type { Snippet } from "../view/snippets.ts";
import {
  type ClosedWorkerSummary,
  groupClosedWorkers,
  resolveSwarmRoots,
  SWARM_CLOSED_WINDOW_MS,
  type SwarmNode,
  type SwarmSummary,
  swarmAddress,
} from "../view/swarms.ts";
import { closedAddress, conversationAddress, labelsOf } from "../view/view.ts";

export interface WorkerActivity {
  conversation: string | null;
  at: number;
  action?: string;
  background: boolean;
}

export function running({
  runner,
  status,
}: Pick<RecordView, "runner" | "status">) {
  return (
    status === "working" ||
    runner.activity === "working" ||
    runner.background.length > 0 ||
    runner.queue.some((p) => !p.held)
  );
}

export type {
  ClosedWorkerSummary,
  ManualStatus,
  Silence,
  StoredLine,
  StoredSummary,
  SwarmSummary,
};

import type { SavedCleanup } from "./cleanup.ts";
import type { ClosedList } from "./closed.ts";
import { type Config, DEFAULT_CONFIG, ruleLabels } from "./config.ts";
import type { ModelChoice } from "./programs.ts";
import type {
  RecordView,
  RunnerFields,
  Snapshot,
  SnapshotWorkspace,
} from "./records.ts";
import type { RoutinesJson } from "./routines.ts";
import type { Snippets } from "./snippets.ts";

/** The labels that the store gives by what an agent's record says (Store.ruleLabels). */
const OWN_LABELS = ["ama", "worker", "scratch"];

export type TargetStatus = "connecting" | "online" | "offline";

/** A refresh of one agent or one workspace line: waiting for a slot, or running. */
export type Progress = "queued" | "running";

/**
 * A close-and-cleanup that waits for the agent's cleanup: see cleanup.ts.
 * `checking` while Codex judges the cleanup, `error` after a failed check.
 */
export interface Cleanup {
  checking: boolean;
  error: string | null;
}

/**
 * A harness switch that waits for the agent's own compaction, to the
 * profile that it names, or that failed after it with `error` (harness.ts).
 */
export interface PendingSwitch {
  profile: string;
  error: string | null;
}

/** The saved part of the store: the summaries file. */
export interface Saved {
  autoSummaries?: boolean;
  /** Dynamic override of config.yaml's stale-days, if set. */
  staleDaysOverride?: number;
  /** The pending close-and-cleanups (cleanup.ts). */
  cleanups?: SavedCleanup[];
  /** The agent that the server started as Clippy last (clippy.ts). Files from before Clippy have none. */
  clippy?: Clippy | null;
}

/**
 * Which agent is Clippy: its machine's target ID and its agent ID. The
 * server keeps the agent that it started as Clippy (clippy.ts), until a
 * promote. Clippy runs while the store lists that agent.
 */
export interface Clippy {
  target: string;
  agent: string;
}

export interface WorkspaceView {
  id: string;
  label: string;
  number: number;
  /** The folder that the workspace starts its agents in. */
  folder: string;
  /** The labels stored on the workspace. Each of its agents has them too. */
  labels: string[];
  /** The AI line about the workspace. */
  line: StoredLine | null;
  progress: Progress | null;
  /** Why the last refresh of the line failed. */
  error: string | null;
}

export interface AgentView {
  /** The agent's fields from its record. The AI module takes this object as its input. */
  record: RecordView;
  /** The agent's place in its machine's list: by workspace, then by start. The sort "workspace-order" uses it. */
  order: number;
  /**
   * When the agent last did something, in ms since the epoch: its newest
   * message, tool event or worker change, or, when its transcript gives none, the last
   * status change that the activity tracker saw.
   */
  lastActivity: number | null;
  /** Avoid aging a new turn from the previous turn’s last message. */
  phaseSince?: number;
  observed?: Pick<AgentFacts, "actions" | "lastPrompt" | "lastMessage">;
  /** Active workers, even when the overview hides them. */
  workers?: number;
  /** Swarm counts on a lead with open workers or recently closed workers (7d). */
  swarm?: SwarmSummary;
  summary: StoredSummary | null;
  manualStatus: ManualStatus | null;
  /** The agent’s silence still holds. */
  silenced: boolean;
  /** The agent's own labels, set by hand. Its workspace's labels come on top: labelsOf in view.ts. */
  labels: string[];
  /** The labels that config.yaml's rules give the agent, and ama to a meta agent. Nobody removes them by hand. */
  ruleLabels: string[];
  /** The labels that the agent's summary gave it and that Robert did not take off. */
  aiLabels: string[];
  /** The blocks that Robert pinned, of any of the agent's conversations: the page shows those of the one it shows (src/view/pins.ts). */
  pins: Pin[];
  /** The oldest request of the agent's record, which a blocked agent waits on, or null. */
  question: PendingQuestion | RequestView | null;
  /** How full the model's context was after its newest call, from the agent's record. */
  context: ContextUse | null;
  /** The model and effort that the agent's transcript names last, or null when it names neither. */
  model: ModelSetting | null;
  /** Claude's task list and background tasks, from its transcript. Null for other agents. */
  tasks: Tasks | null;
  /** A pending close-and-cleanup. */
  cleanup: Cleanup | null;
  /** A harness switch that waits for the agent's compaction, or failed after it. */
  harnessSwitch: PendingSwitch | null;
  /** Why the row offers Restart: the agent's runner is too old, or did not answer. */
  restart: string | null;
  /** The agent did something after its summary ran. */
  outdated: boolean;
  progress: Progress | null;
  /** Why the last refresh of the agent failed. */
  error: string | null;
}

/** An agent keeps its ID for life, so its saved state hangs on that. */
export function summaryKey(targetId: string, agent: RecordView): string {
  return `${targetId} ${agent.id}`;
}

/**
 * Whether two reports of an agent hold the same conversation, so that a read
 * of one still fits the other.
 */
export function sameConversation(
  targetId: string,
  a: RecordView,
  b: RecordView,
): boolean {
  return (
    summaryKey(targetId, a) === summaryKey(targetId, b) &&
    a.conversation?.value === b.conversation?.value
  );
}

export function lineKey(targetId: string, workspaceId: string): string {
  return `${targetId} workspace ${workspaceId}`;
}

/**
 * BRIEF.org: a summary is outdated when the agent's last activity is newer.
 * A different status count also counts: it catches work while the server was
 * down for an agent without transcript times.
 */
export function isOutdated(
  summary: StoredSummary | null,
  lastActivity: number | null,
  stateChangeSeq: number,
): boolean {
  if (summary === null) return false;
  const newer =
    lastActivity !== null &&
    (summary.lastActivity === null || lastActivity > summary.lastActivity);
  return newer || summary.stateChangeSeq !== stateChangeSeq;
}

/**
 * Without a deadline or "forever", a silence holds until the agent does something after it: a
 * newer last activity or, as for isOutdated, a higher status count. The
 * count only grows, so a lower one is an older state, such as the record
 * before a resume that carried the silence.
 */
function silenceHolds(
  silence: Silence,
  lastActivity: number | null,
  agent: RecordView,
): boolean {
  if (silence.until !== undefined)
    return silence.until === "forever" || silence.until > Date.now();
  return (
    agent.seq <= silence.stateChangeSeq &&
    (lastActivity === null || lastActivity <= silence.at)
  );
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
  /** The last live sync to the machine: what its take said, or why it failed (src/live/sync.ts). */
  live?: string;
  /**
   * The closed agents that the overview's outline shows or counts: each
   * closed parent of a shown agent, up its line, and each closed branch of a
   * shown agent or of such a parent (BRIEF.org, "Branches on the overview").
   */
  closedKin?: AgentView[];
  /** Workers closed within the last 7 days on this machine, for swarm groups. */
  closedWorkers?: ClosedWorkerSummary[];
}

export interface TargetView extends TargetInfo {
  agents: AgentView[];
  /** Open sub-agents hidden while showSubAgents is off, for group:swarm and swarm: focus. */
  workers?: AgentView[];
}

/**
 * The settings that the server owns. The page shows them as switches. Each
 * server start sets "Show sub-agents" off. "Auto summaries" stays as Robert
 * left it, in the summaries file, and starts as config.yaml's
 * auto-summaries.on-at-start says when the file names none.
 */
export interface Settings {
  /** The "Show sub-agents" switch. */
  showSubAgents: boolean;
  /** The "Auto summaries" switch. See auto.ts. */
  autoSummaries: boolean;
  /** Dynamic override of config.yaml's stale-days, or null when config.yaml's value applies. */
  staleDaysOverride: number | null;
}

export interface State extends Settings {
  staleDays: number;
  targets: TargetView[];
  clippy: Clippy | null;
  statusIssues?: HealthIssue[];
}

/** A message on the SSE stream. */
export type Change =
  | { type: "state"; state: State }
  | { type: "target"; target: TargetInfo }
  | ({ type: "settings" } & Settings)
  /** Which agent is Clippy now, after a start or a promote. */
  | { type: "clippy"; clippy: Clippy | null }
  /** config.yaml's settings, and why the file was last refused. The stream sends it after the state. */
  | { type: "config"; config: Config; error: string | null }
  /** The problems of the snippet files that the server skipped (snippets.ts). The stream sends it after the config. */
  | { type: "snippets"; problems: string[] }
  /** The model accounts' quota after each fetch (quota.ts), why the last fetch failed, and the models' prices, as the runners' quota snapshot has them. The stream sends it after the snippets. */
  | ({
      type: "quota";
      quota: QuotaJson | null;
      error: string | null;
    } & QuotaPrices)
  /** The tied org notes of the files that changed, and the problems of the notes folder (org.ts). The stream sends all of them after the quota. */
  | ({ type: "org" } & OrgChangeJson)
  /** The routines of the machines after each read (routines.ts). The stream sends them after the org notes. */
  | { type: "routines"; routines: RoutinesJson }
  | {
      type: "agents";
      target: string;
      upsert: AgentView[];
      remove: string[];
      workersUpsert?: AgentView[];
      workersRemove?: string[];
    };

interface TargetEntry {
  info: TargetInfo;
  /**
   * The agents the page shows. Hidden sub-agents never enter this map, so
   * nothing that works from the store sees them: the page, the actions, and
   * step 5's refreshes and transcript reads.
   */
  agents: Map<string, AgentView>;
  /** Open sub-agents hidden while showSubAgents is off, for group:swarm and swarm: focus. */
  workers: Map<string, AgentView>;
  /** The machine's last list of open agents, hidden sub-agents included, so the switch can apply at once. */
  polled: RecordView[];
  /** The workspaces of the last snapshot. */
  workspaces: SnapshotWorkspace[];
}

export function activeWorker({ runner, status }: RecordView): boolean {
  return runner.parent !== null && running({ runner, status });
}

export class Store {
  private readonly targets = new Map<string, TargetEntry>();
  private readonly listeners = new Set<(change: Change) => void>();
  private settings: Settings = {
    showSubAgents: false,
    autoSummaries: false,
    staleDaysOverride: null,
  };
  private clippyMark: Clippy | null;
  private config: Config = DEFAULT_CONFIG;
  private configError: string | null = null;
  private snippets: Snippets = { snippets: [], problems: [] };
  private quota: Change & { type: "quota" } = {
    type: "quota",
    quota: null,
    error: null,
  };
  private readonly memberActivity = new Map<string, WorkerActivity>();
  private readonly memberListeners = new Map<() => void, string>();
  private readonly summaries = new Map<string, StoredSummary>();
  private readonly lines = new Map<string, StoredLine>();
  private readonly manualStatuses = new Map<string, ManualStatus>();
  private readonly silences = new Map<string, Silence>();
  /** By summary key or line key. No entry is empty. */
  private readonly storedLabels = new Map<string, string[]>();
  /** By summary key. No entry is empty. */
  private readonly removedLabels = new Map<string, string[]>();
  /** By summary key. No entry is empty. */
  private readonly pins = new Map<string, Pin[]>();
  /** By summary key. The activity tracker reads them. */
  private readonly models = new Map<string, ModelSetting>();
  /** By summary key. The activity tracker reads them. */
  private readonly tasks = new Map<string, Tasks>();
  /**
   * The context window of each model, by "<harness> <model>", as an open
   * record of that model named it last, or else a closed one. No model list
   * names one.
   */
  private readonly windows = new Map<string, number>();
  /** Pending close-and-cleanups, by summary key. cleanup.ts keeps them. */
  private readonly cleanups = new Map<string, Cleanup>();
  /** Harness switches after a compaction, by summary key. harness.ts keeps them. */
  private readonly switches = new Map<string, PendingSwitch>();
  /** Runs and failures, by summary key or line key. */
  private readonly progress = new Map<string, Progress>();
  private readonly errors = new Map<string, string>();
  /** Why a runner's agent needs a restart, by summary key, for the runner of the process `pid`. requests.ts sets them. */
  private readonly restarts = new Map<
    string,
    { reason: string; pid: number }
  >();

  constructor(
    targets: { id: string; label: string }[],
    saved: Saved = {},
    /** Where the store records closed agents. The server always passes one. */
    private readonly closed?: ClosedList,
  ) {
    this.clippyMark = saved.clippy ?? null;
    for (const { id, label } of targets) this.addEntry(id, label);
    // A close, a forget, and a resume change which closed agents are kin or recent swarm workers.
    this.closed?.listen(() => {
      for (const id of this.targets.keys()) this.showClosedKin(id);
      this.refreshAllSwarmLeads();
    });
  }

  private addEntry(id: string, label: string): void {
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
      workers: new Map(),
      polled: [],
      workspaces: [],
    });
  }

  /**
   * Follows the machines that config.yaml lists now: drops the targets that
   * `remove` names, with their agents, and adds `add`, each connecting.
   * The pages get the whole state again. The saved state and the closed
   * list keep what they hold of a dropped machine.
   */
  changeTargets(remove: string[], add: { id: string; label: string }[]): void {
    for (const id of remove) this.targets.delete(id);
    for (const { id, label } of add) this.addEntry(id, label);
    this.emit({ type: "state", state: this.state() });
  }

  state(): State {
    const targets = [...this.targets.values()].map((t) => ({
      ...t.info,
      agents: [...t.agents.values()],
      ...(t.workers.size ? { workers: [...t.workers.values()] } : {}),
    }));
    return {
      staleDays: this.settings.staleDaysOverride ?? this.config.staleDays,
      ...this.settings,
      targets,
      clippy: this.clippyMark,
    };
  }

  agent(targetId: string, paneId: string): AgentView | undefined {
    return this.targets.get(targetId)?.agents.get(paneId);
  }

  /** The record of an agent that the machine lists, also while the store hides it. */
  record(targetId: string, paneId: string): RecordView | undefined {
    return (
      this.agent(targetId, paneId)?.record ??
      this.targets.get(targetId)?.polled.find((a) => a.id === paneId)
    );
  }

  /** Worker links open one hidden runner without making it a listed agent. */
  worker(targetId: string, id: string): AgentView | undefined {
    const record = this.record(targetId, id);
    if (!record?.runner.parent) return;
    return (
      this.agent(targetId, id) ??
      this.targets.get(targetId)?.workers.get(id) ??
      this.agentView(
        targetId,
        record,
        -1,
        this.memberActivity.get(summaryKey(targetId, record))?.at ?? null,
      )
    );
  }

  inspecting(target: string, id: string) {
    return this.memberListeners
      .values()
      .some((key) => key === `${target} ${id}`);
  }

  listenWorker(target: string, id: string, callback: () => void) {
    this.memberListeners.set(callback, `${target} ${id}`);
    return () => this.memberListeners.delete(callback);
  }

  setMemberActivity(
    target: string,
    record: RecordView,
    activity: WorkerActivity,
  ) {
    const key = summaryKey(target, record);
    if (Bun.deepEquals(this.memberActivity.get(key), activity)) return;
    this.memberActivity.set(key, activity);
    const entry = this.targets.get(target);
    const hidden = entry?.workers.get(record.id);
    if (entry && hidden && sameConversation(target, hidden.record, record)) {
      const updated = this.hiddenWorkerView(target, hidden.record, hidden);
      if (!Bun.deepEquals(updated, hidden)) {
        entry.workers.set(record.id, updated);
        this.emit({
          type: "agents",
          target,
          upsert: [],
          remove: [],
          workersUpsert: [updated],
        });
      }
    }
    for (const notify of this.memberListeners.keys()) notify();
  }

  /** Whether the machine lists the agent, but the store hides it: a sub-agent while "Show sub-agents" is off. */
  hides(targetId: string, paneId: string): boolean {
    const target = this.targets.get(targetId);
    return (
      !!target &&
      !target.agents.has(paneId) &&
      target.polled.some((a) => a.id === paneId)
    );
  }

  /** The open agents of the machine, also those that the store hides as sub-agents. */
  records(targetId: string): RecordView[] {
    return this.targets.get(targetId)?.polled ?? [];
  }

  /** The open agents that belong to this agent's swarm across all machines, also while hidden as sub-agents. */
  workers(targetId: string, agentId: string): RecordView[] {
    const { openNodes, roots } = this.swarmIndex();
    const lead = openNodes.find(
      (n) => n.targetId === targetId && n.id === agentId,
    );
    if (!lead) return [];
    const found: RecordView[] = [];
    for (const [worker, root] of roots) {
      if (root === lead) found.push(worker.record);
    }
    return found;
  }

  /** All open agents of the machine, hidden sub-agents included, for /status. */
  openRecords(targetId: string): RecordView[] {
    return this.targets.get(targetId)?.polled ?? [];
  }

  /** Whether any open agent on any online machine is actively working (including hidden sub-agents). */
  hasWorkingAgent(): boolean {
    for (const target of this.targets.values()) {
      if (target.info.status !== "online") continue;
      if (
        target.polled.some(
          (a) =>
            a.runner.activity === "working" || a.runner.activity === "starting",
        )
      ) {
        return true;
      }
    }
    return false;
  }

  /** All the agent's labels: its own and its workspace's. */
  agentLabels(targetId: string, agent: AgentView): string[] {
    const workspace = this.entry(targetId).info.workspaces.find(
      (w) => w.id === agent.record.workspaceId,
    );
    return labelsOf(agent, workspace);
  }

  /** The label of the agent's workspace, from the last snapshot, and the agent's name. */
  labels(
    targetId: string,
    agent: RecordView,
  ): { workspace: string | null; name: string | null } {
    const target = this.entry(targetId);
    const workspace = target.workspaces.find((w) => w.id === agent.workspaceId);
    return { workspace: workspace?.label ?? null, name: agent.name ?? null };
  }

  /** The saved part of the store. The cleaner adds its own (cleanup.ts). */
  saved(): Saved {
    return {
      autoSummaries: this.settings.autoSummaries,
      ...(this.settings.staleDaysOverride !== null && {
        staleDaysOverride: this.settings.staleDaysOverride,
      }),
      clippy: this.clippyMark,
    };
  }

  private syncAgentMeta(key: string, m: AgentMeta): boolean {
    let changed = false;
    changed = syncMapEntry(this.storedLabels, key, m.labels) || changed;
    changed = syncMapEntry(this.removedLabels, key, m.removedLabels) || changed;
    changed = syncMapEntry(this.summaries, key, m.summary) || changed;
    changed = syncMapEntry(this.manualStatuses, key, m.manualStatus) || changed;
    changed = syncMapEntry(this.silences, key, m.silence) || changed;
    changed = syncMapEntry(this.pins, key, m.pins) || changed;
    return changed;
  }

  /**
   * Applies machine-side metadata for one agent (open or closed) into the
   * store and rebuilds its view if anything changed.
   */
  applyAgentMeta(
    targetId: string,
    agentId: string,
    meta: AgentMeta | null,
  ): void {
    const key = `${targetId} ${agentId}`;
    const m = meta ?? {};
    const changed = this.syncAgentMeta(key, m);
    if (changed) {
      this.rebuild(key);
    }
    const closedEntry = this.closed?.find(targetId, agentId);
    if (closedEntry) {
      const summary =
        m.summary &&
        (m.summary.conversation === undefined ||
          m.summary.conversation ===
            (closedEntry.record.conversation?.value ?? null))
          ? m.summary
          : null;
      this.closed?.updateMeta(targetId, agentId, m, {
        labels: this.closedLabels(
          targetId,
          closedEntry.record,
          closedEntry.workspaceLabel,
          m,
        ),
        summary,
        manualStatus: m.manualStatus ?? null,
        outdated: isOutdated(
          summary,
          closedEntry.lastActivity,
          closedEntry.record.seq,
        ),
      });
    }
  }

  /** Applies machine-side metadata (`labels` and `line`) from one workspace row. */
  applyWorkspaceMeta(targetId: string, workspace: Workspace): void {
    const key = lineKey(targetId, workspace.id);
    const labelsChanged = syncMapEntry(
      this.storedLabels,
      key,
      workspace.labels,
    );
    const lineChanged = syncMapEntry(this.lines, key, workspace.line);
    if (labelsChanged || lineChanged) this.rebuild(key);
    if (labelsChanged) this.refreshClosedLabels(targetId);
  }

  /**
   * Applies a snapshot's machine-side metadata for all open agents and
   * workspaces of this machine.
   */
  applyMachineSnapshotMeta(
    targetId: string,
    openAgentIds: readonly string[],
    metas: Record<string, AgentMeta>,
    workspaces: readonly Workspace[],
  ): void {
    const wsIds = new Set(workspaces.map((w) => w.id));
    for (const w of workspaces) {
      const key = lineKey(targetId, w.id);
      syncMapEntry(this.storedLabels, key, w.labels);
      syncMapEntry(this.lines, key, w.line);
    }
    const prefix = lineKey(targetId, "");
    for (const map of [this.storedLabels, this.lines]) {
      for (const key of [...map.keys()]) {
        if (!key.startsWith(prefix)) continue;
        const id = key.slice(prefix.length);
        if (!wsIds.has(id)) map.delete(key);
      }
    }
    for (const id of openAgentIds) {
      this.syncAgentMeta(`${targetId} ${id}`, metas[id] ?? {});
    }
    this.refreshClosedLabels(targetId);
  }

  /** Recomputes dynamic labels on closed entries of `targetId` that carry machine meta. */
  refreshClosedLabels(targetId: string): void {
    this.closed?.refreshLabels(targetId, (e) =>
      this.closedLabels(targetId, e.record, e.workspaceLabel, e.meta ?? {}),
    );
  }

  /**
   * Computes effective labels for a closed agent dynamically from its
   * `meta.json`, current workspace labels, and `config.yaml` / built-in rules.
   */
  closedLabels(
    targetId: string,
    record: RecordView,
    workspaceLabel: string | null,
    meta: AgentMeta,
  ): string[] {
    const summary =
      meta.summary &&
      (meta.summary.conversation === undefined ||
        meta.summary.conversation === (record.conversation?.value ?? null))
        ? meta.summary
        : null;
    const removed = meta.removedLabels ?? [];
    const aiLabels = (summary?.summary.labels ?? []).filter(
      (l) => !removed.includes(l),
    );
    const wsLabels =
      this.storedLabels.get(lineKey(targetId, record.workspaceId)) ?? [];
    const rules = this.ruleLabelsFor(
      targetId,
      record,
      workspaceLabel ?? undefined,
    );
    return [
      ...new Set([...(meta.labels ?? []), ...wsLabels, ...rules, ...aiLabels]),
    ].sort();
  }

  /**
   * Moves the agent's last activity forward to `time`, if the agent still
   * holds the same conversation.
   */
  addActivity(
    targetId: string,
    agent: RecordView,
    time: number | null,
    observed?: AgentView["observed"],
  ): void {
    const target = this.entry(targetId);
    const view = target.agents.get(agent.id);
    if (!view || !sameConversation(targetId, view.record, agent)) return;
    const latest =
      Math.max(
        time ?? 0,
        observed?.actions?.at(-1)?.at ?? 0,
        observed?.lastMessage ?? 0,
        observed?.lastPrompt?.at ?? 0,
        view.lastActivity ?? 0,
      ) || null;
    if (
      view.lastActivity === latest &&
      (!observed || Bun.deepEquals(observed, view.observed))
    )
      return;
    const updated = this.agentView(targetId, view.record, view.order, latest);
    if (observed) updated.observed = observed;
    target.agents.set(agent.id, updated);
    this.emit({
      type: "agents",
      target: targetId,
      upsert: [updated],
      remove: [],
    });
  }

  /**
   * Sets the model and effort that the agent's transcript names, if the
   * agent still holds the same conversation.
   */
  setModel(targetId: string, agent: RecordView, model: ModelSetting): void {
    const key = summaryKey(targetId, agent);
    const view = this.entry(targetId).agents.get(agent.id);
    if (!view || !sameConversation(targetId, view.record, agent)) return;
    if (model.model || model.effort) this.models.set(key, model);
    else this.models.delete(key);
    this.rebuild(key);
  }

  /** Sets the agent's tasks, if the agent still holds the same conversation. */
  setTasks(targetId: string, agent: RecordView, tasks: Tasks | null): void {
    const key = summaryKey(targetId, agent);
    const view = this.entry(targetId).agents.get(agent.id);
    if (!view || !sameConversation(targetId, view.record, agent)) return;
    if (tasks) this.tasks.set(key, tasks);
    else this.tasks.delete(key);
    this.rebuild(key);
  }

  setSummary(key: string, summary: StoredSummary): void {
    this.summaries.set(key, summary);
    this.manualStatuses.delete(key);
    this.errors.delete(key);
    this.rebuild(key);
  }

  /**
   * Offers Restart on the row of the runner's agent, for its runner of now,
   * or takes the offer back with null. A runner of another process, as
   * after any restart, has no offer.
   */
  offerRestart(
    targetId: string,
    agent: RecordView,
    reason: string | null,
  ): void {
    const pid = agent.runner.run?.pid;
    if (pid === undefined) return;
    const key = summaryKey(targetId, agent);
    if (reason !== null) this.restarts.set(key, { reason, pid });
    else if (!this.restarts.delete(key)) return;
    this.rebuild(key);
  }

  /**
   * Why the row offers Restart: the refusal of the runner of now, or a
   * runner that is older than the dashboard, which may lack an action.
   */
  private restartOffer(key: string, record: RecordView): string | null {
    const offer = this.restarts.get(key);
    if (offer && offer.pid === record.runner.run?.pid) return offer.reason;
    const proto = record.runner.proto;
    if (proto < PROTO) {
      return `Its runner is older than the dashboard: protocol ${proto}, not ${PROTO}.`;
    }
    const why = record.runner.needsRestart;
    return why ? `A code change needs a Restart: ${why}.` : null;
  }

  /** Wake idle agents too, even if no record or transcript changes. */
  expireSilences(now = Date.now()): void {
    for (const [key, { until }] of this.silences) {
      if (typeof until === "number" && until <= now) {
        this.silences.delete(key);
        this.rebuild(key);
      }
    }
  }

  /** Clears a silence on one agent (after machine-side unsilence-all). */
  clearSilence(targetId: string, agentId: string): void {
    const key = `${targetId} ${agentId}`;
    if (this.silences.delete(key)) this.rebuild(key);
  }

  /**
   * The labels that the summary of the agent with this key may pick from:
   * those that a listed agent carries, without the store's own, config.yaml's
   * ai-exclude, and those that Robert took off this agent. None while
   * labels.ai is off.
   */
  labelChoices(key: string): string[] {
    const { ai, aiExclude } = this.config.labels;
    if (!ai) return [];
    const not = [
      ...OWN_LABELS,
      ...aiExclude,
      ...(this.removedLabels.get(key) ?? []),
    ];
    const inUse = new Set<string>();
    for (const [id, target] of this.targets) {
      for (const view of target.agents.values()) {
        for (const label of this.agentLabels(id, view)) inUse.add(label);
      }
    }
    return [...inUse].filter((l) => !not.includes(l)).sort();
  }

  /**
   * Gives the label `from` the name `to` wherever it is stored (excluding
   * targets in `skipTargets`), also on agents and workspaces that are gone, or
   * with `to` null takes it off. Returns how many agents and workspaces had it.
   */
  renameLabel(
    from: string,
    to: string | null,
    skipTargets?: ReadonlySet<string>,
  ): number {
    const skipped = (key: string) => {
      const targetId = targetOfKey(key);
      return targetId !== null && (skipTargets?.has(targetId) ?? false);
    };
    const swap = (labels: string[]) =>
      [
        ...new Set(labels.flatMap((l) => (l !== from ? [l] : to ? [to] : []))),
      ].sort();
    const changed = new Set<string>();
    // A removal that changed shows another set of AI labels, and does not count.
    const unremoved: string[] = [];
    for (const map of [this.storedLabels, this.removedLabels]) {
      for (const [key, labels] of [...map]) {
        if (skipped(key) || !labels.includes(from)) continue;
        setOrDelete(map, key, swap(labels));
        if (map === this.storedLabels) changed.add(key);
        else unremoved.push(key);
      }
    }
    // The labels of the AI, in the stored summaries.
    for (const [key, stored] of this.summaries) {
      if (skipped(key)) continue;
      const labels = stored.summary.labels ?? [];
      if (!labels.includes(from)) continue;
      const summary = { ...stored.summary, labels: swap(labels) };
      this.summaries.set(key, { ...stored, summary });
      changed.add(key);
    }
    for (const key of new Set([...changed, ...unremoved])) this.rebuild(key);
    return changed.size;
  }

  setLine(key: string, line: StoredLine): void {
    this.lines.set(key, line);
    this.errors.delete(key);
    this.rebuild(key);
  }

  setProgress(key: string, progress: Progress | null): void {
    if (progress) this.progress.set(key, progress);
    else this.progress.delete(key);
    this.rebuild(key);
  }

  setCleanup(key: string, cleanup: Cleanup | null): void {
    if (cleanup) this.cleanups.set(key, cleanup);
    else this.cleanups.delete(key);
    this.rebuild(key);
  }

  setSwitch(key: string, pending: PendingSwitch | null): void {
    if (pending) this.switches.set(key, pending);
    else this.switches.delete(key);
    this.rebuild(key);
  }

  setError(key: string, error: string | null): void {
    if (error !== null) this.errors.set(key, error);
    else this.errors.delete(key);
    this.rebuild(key);
  }

  /** Calls `listener` with each change until the returned function is called. */
  listen(listener: (change: Change) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** config.yaml's settings now. A refresh reads its summaries section before each Codex call. */
  getConfig(): Config {
    return this.config;
  }

  configChange(): Change {
    // A profile's environment can hold a key, so the pages get only the
    // names of its variables.
    const profiles = Object.fromEntries(
      Object.entries(this.config.profiles).map(([name, profile]) => [
        name,
        {
          ...profile,
          env: Object.fromEntries(Object.keys(profile.env).map((k) => [k, ""])),
        },
      ]),
    );
    return {
      type: "config",
      config: { ...this.config, profiles },
      error: this.configError,
    };
  }

  setConfig(config: Config, error: string | null): void {
    const rulesChanged = !Bun.deepEquals(
      config.labels.rules,
      this.config.labels.rules,
    );
    this.config = config;
    this.configError = error;
    this.emit(this.configChange());
    if (!rulesChanged) return;
    for (const [id, target] of this.targets) {
      this.replaceAgents(id, target.polled);
      this.refreshClosedLabels(id);
    }
  }

  /** The snippets of the prompt box, as the snippets' folder holds them now. */
  getSnippets(): Snippet[] {
    return this.snippets.snippets;
  }

  snippetsChange(): Change {
    return { type: "snippets", problems: this.snippets.problems };
  }

  setSnippets(snippets: Snippets): void {
    this.snippets = snippets;
    this.emit(this.snippetsChange());
  }

  /** Tells the pages of a change of the org notes. */
  orgChanged(change: OrgChangeJson): void {
    this.emit({ type: "org", ...change });
  }

  /** Tells the pages of the routines that the server read. */
  routinesChanged(routines: RoutinesJson): void {
    this.emit({ type: "routines", routines });
  }

  quotaChange(): Change {
    return this.quota;
  }

  setQuota(
    quota: QuotaJson | null,
    error: string | null,
    prices: QuotaPrices = {},
  ): void {
    this.quota = { type: "quota", quota, error, ...prices };
    this.emit(this.quota);
  }

  getSettings(): Settings {
    return this.settings;
  }

  /** Which agent is Clippy, also while it does not run. */
  clippy(): Clippy | null {
    return this.clippyMark;
  }

  /** Marks the agent as Clippy, or with null no agent. The caller saves. */
  setClippy(clippy: Clippy | null): void {
    if (Bun.deepEquals(clippy, this.clippyMark)) return;
    this.clippyMark = clippy;
    this.emit({ type: "clippy", clippy });
  }

  /** Changes the settings that `patch` names. */
  setSettings(patch: Partial<Settings>): void {
    const old = this.settings;
    this.settings = { ...old, ...patch };
    if (Bun.deepEquals(this.settings, old)) return;
    this.emit({ type: "settings", ...this.settings });
    if (this.settings.showSubAgents === old.showSubAgents) return;
    for (const [id, target] of this.targets) {
      this.replaceAgents(id, target.polled);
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

  setLive(id: string, live: string): void {
    this.updateInfo(id, { live });
  }

  applySnapshot(id: string, snapshot: Snapshot): void {
    const target = this.entry(id);
    target.workspaces = snapshot.workspaces;
    this.updateInfo(id, { workspaces: this.workspaceViews(id) });
    this.applyAgents(id, snapshot.agents);
  }

  /** Applies the machine's open agents, hidden sub-agents included. */
  applyAgents(id: string, agents: RecordView[]): void {
    // A resumed agent leaves the closed list.
    this.closed?.reopened(id, agents);
    for (const agent of agents) this.learnWindow(agent);
    this.replaceAgents(id, agents);
  }

  /**
   * Records a runner's agent that closed, from its final record, with what
   * the machine reports and the last activity seen while open.
   * Sub-agents are saved in closed.json too so
   * agent links and stats reach them, while ClosedList.query hides them from
   * the Recently closed page.
   */
  recordClosedRunner(
    targetId: string,
    record: RecordView,
    workspaceLabel: string,
    tag?: string,
    meta: AgentMeta = {},
  ): void {
    this.learnWindow(record, true);
    const runner = record.runner;
    if (!runner.closed) return;
    const target = this.entry(targetId);
    this.syncAgentMeta(summaryKey(targetId, record), meta);
    const previous = target.agents.get(record.id);
    const view = this.agentView(
      targetId,
      record,
      0,
      previous?.lastActivity ?? null,
    );
    const labels = this.closedLabels(targetId, record, workspaceLabel, meta);
    this.closed?.add({
      closedAt: runner.closed.at,
      target: targetId,
      machine: target.info.label,
      record,
      workspaceLabel,
      labels,
      summary: view.summary,
      manualStatus: view.manualStatus,
      lastActivity: view.lastActivity,
      outdated: view.outdated,
      model: view.model,
      ...(tag !== undefined && { tag }),
      meta,
    });
  }

  /**
   * The context window of the harness's model, or null when no record named
   * it. A model choice names its model twice, as the program's /model takes
   * it and as the transcript names it, such as "opus" and "claude-opus-5-5",
   * and a record can hold either. The ID comes first: two IDs, such as
   * "fable[1m]" and "fable", can name one model with two windows.
   * lessismore: one window per harness's model, also for two accounts of
   * that harness whose windows differ. Revisit when a profile's account
   * shows another account's window.
   */
  modelWindow(
    harness: string,
    choice: Pick<ModelChoice, "id" | "model">,
  ): number | null {
    return (
      this.windows.get(`${harness} ${choice.id}`) ??
      this.windows.get(`${harness} ${choice.model}`) ??
      null
    );
  }

  /**
   * Remembers the window of the record's model. A closed record, which can
   * be a year old, only fills in a model that no other record named.
   * lessismore: a record keeps its context until the next turn, so after a
   * model switch it names the new model with the old window, and wins over
   * the right one, until then. Revisit when the runner's set drops the
   * context at a change of the model.
   */
  private learnWindow(record: RecordView, closed = false): void {
    const { model, context } = record.runner;
    if (!record.harness || !model || !context) return;
    const key = `${record.harness} ${model}`;
    if (!closed || !this.windows.has(key))
      this.windows.set(key, context.window);
  }

  /**
   * The agent's record on `targetId`: open, hidden, or closed, in that order.
   */
  findRecord(targetId: string, id: string): RecordView | undefined {
    const target = this.targets.get(targetId);
    return (
      target?.polled.find((a) => a.id === id) ??
      this.closed?.find(targetId, id)?.record
    );
  }

  /**
   * The agents of the target's runners, open and closed, without sub-agents.
   * The prompt search reads their prompts from their transcripts. Closed
   * runners carry a cacheKey so their immutable transcripts are scanned once.
   */
  runnerAgents(targetId: string): RunnerConversation[] {
    const open = this.entry(targetId)
      .polled.filter((a) => a.runner.parent === null)
      .map(
        (a): RunnerConversation => ({
          conversation: a.conversation,
          cwd: a.cwd,
        }),
      );
    const closed = (this.closed?.ofMachine(targetId) ?? [])
      .filter((e) => e.record.runner.parent === null)
      .map((e): RunnerConversation => {
        const s: RunnerConversation["conversation"] = e.record.conversation;
        return {
          conversation: s,
          cwd: e.record.cwd,
          cacheKey: s
            ? `${targetId}\0${e.record.id}\0${e.closedAt}\0${e.record.cwd ?? ""}\0${s.agent}\0${s.kind}\0${s.value}\0${s.configDir ?? ""}`
            : undefined,
        };
      });
    return [...open, ...closed];
  }

  /**
   * The machine's open sub-agents, also while the store hides them. Closed
   * sub-agents live in ClosedList. The stats page counts their turns (stats.ts).
   */
  subAgents(targetId: string): RecordView[] {
    return this.entry(targetId).polled.filter((a) => a.runner.parent !== null);
  }

  /** Replaces the target's agents and pushes only those that changed. */
  private replaceAgents(id: string, agents: RecordView[]): void {
    const target = this.entry(id);
    target.polled = agents;
    const swarms = this.swarmSummaries();
    const shown = this.settings.showSubAgents
      ? agents
      : agents.filter((a) => a.runner.parent === null);
    const hidden = this.settings.showSubAgents
      ? []
      : agents.filter((a) => a.runner.parent !== null);
    const next = new Map<string, AgentView>();
    const upsert: AgentView[] = [];
    for (const [order, record] of shown.entries()) {
      const old = target.agents.get(record.id);
      const swarmInfo = swarms.get(summaryKey(id, record));
      const workers = swarmInfo?.activeCount ?? 0;
      const swarm = swarmInfo?.summary;
      const workersChanged =
        (old?.workers ?? 0) !== workers || !Bun.deepEquals(old?.swarm, swarm);
      if (
        old &&
        !workersChanged &&
        Bun.deepEquals(old.record, record) &&
        old.order === order &&
        // A new workspace name or new rules can change them.
        Bun.deepEquals(old.ruleLabels, this.ruleLabels(id, record))
      ) {
        next.set(record.id, old);
        continue;
      }
      // Another conversation of the agent starts without a last activity.
      // A status change alone sets none: the machine's feed reads the
      // transcript after it (src/runner/facts.ts).
      const same =
        old !== undefined && sameConversation(id, old.record, record);
      const changed = !Bun.deepEquals(
        old?.record.runner.background,
        record.runner.background,
      );
      const lastActivity = same
        ? changed
          ? Math.max(Date.now(), old.lastActivity ?? 0)
          : old.lastActivity
        : null;
      const view = this.agentView(id, record, order, lastActivity, swarmInfo);
      next.set(record.id, view);
      upsert.push(view);
    }
    const remove = [...target.agents.keys()].filter(
      (paneId) => !next.has(paneId),
    );
    target.agents = next;

    const nextWorkers = new Map<string, AgentView>();
    const workersUpsert: AgentView[] = [];
    for (const record of hidden) {
      const old = target.workers.get(record.id);
      const view = this.hiddenWorkerView(id, record, old);
      nextWorkers.set(record.id, view);
      if (!old || !Bun.deepEquals(old, view)) workersUpsert.push(view);
    }
    const workersRemove = [...target.workers.keys()].filter(
      (paneId) => !nextWorkers.has(paneId),
    );
    target.workers = nextWorkers;

    if (
      upsert.length ||
      remove.length ||
      workersUpsert.length ||
      workersRemove.length
    ) {
      this.emit({
        type: "agents",
        target: id,
        upsert,
        remove,
        ...(workersUpsert.length ? { workersUpsert } : {}),
        ...(workersRemove.length ? { workersRemove } : {}),
      });
    }
    for (const notify of this.memberListeners.keys()) notify();
    this.showClosedKin(id);
    this.refreshSwarmLeads(id, swarms);
  }

  private hiddenWorkerView(
    targetId: string,
    record: RecordView,
    old?: AgentView,
  ): AgentView {
    const key = summaryKey(targetId, record);
    const activity = this.memberActivity.get(key);
    const same =
      old !== undefined && sameConversation(targetId, old.record, record);
    const matchesConv =
      activity !== undefined &&
      activity.conversation === (record.conversation?.value ?? null);
    const lastActivity =
      (matchesConv && activity.at > 0 ? activity.at : null) ??
      (same ? old.lastActivity : null);
    const view = this.agentView(targetId, record, -1, lastActivity, null);
    if (matchesConv && activity.action && activity.at > 0) {
      view.observed = {
        ...view.observed,
        actions: [{ at: activity.at, text: activity.action }],
      };
    }
    return view;
  }

  private swarmIndex() {
    const openNodes: (SwarmNode & { record: RecordView })[] = [];
    for (const [targetId, target] of this.targets) {
      for (const record of target.polled) {
        openNodes.push({
          targetId,
          targetLabel: target.info.label,
          id: record.id,
          parent: record.runner.parent,
          record,
        });
      }
    }
    const roots = resolveSwarmRoots(openNodes);
    return { openNodes, roots };
  }

  private recentClosedWorkers(
    targetId?: string,
    now = Date.now(),
  ): ClosedWorkerSummary[] {
    const cutoff = now - SWARM_CLOSED_WINDOW_MS;
    const ids = targetId ? [targetId] : [...this.targets.keys()];
    const result: ClosedWorkerSummary[] = [];
    for (const id of ids) {
      const target = this.targets.get(id);
      if (!target) continue;
      const openIds = new Set(target.polled.map((a) => a.id));
      for (const e of this.closed?.ofMachine(id) ?? []) {
        const parent = e.record.runner.parent;
        if (parent === null || openIds.has(e.record.id) || e.closedAt < cutoff)
          continue;
        result.push({
          id: e.record.id,
          name: e.record.name || e.record.id,
          parent,
          closedAt: e.closedAt,
          target: id,
          machine: target.info.label,
          ...(e.summary?.summary.work ? { work: e.summary.summary.work } : {}),
        });
      }
    }
    return result.sort(
      (a, b) => b.closedAt - a.closedAt || a.id.localeCompare(b.id),
    );
  }

  private swarmSummaries(): Map<
    string,
    { activeCount: number; summary: SwarmSummary }
  > {
    const { openNodes, roots } = this.swarmIndex();
    const closedByLead = groupClosedWorkers(
      openNodes,
      roots,
      this.recentClosedWorkers(),
    );
    const openByLead = new Map<
      SwarmNode & { record: RecordView },
      (SwarmNode & { record: RecordView })[]
    >();
    for (const [worker, lead] of roots) {
      const list = openByLead.get(lead);
      if (list) list.push(worker);
      else openByLead.set(lead, [worker]);
    }
    const result = new Map<
      string,
      { activeCount: number; summary: SwarmSummary }
    >();
    for (const lead of openNodes) {
      if (lead.parent !== null) continue;
      const openWorkers = openByLead.get(lead) ?? [];
      const closedCount = closedByLead.get(lead)?.length ?? 0;
      if (openWorkers.length === 0 && closedCount === 0) continue;
      let activeCount = 0;
      let active = 0;
      let blocked = 0;
      let idle = 0;
      let blockedWorker: SwarmSummary["blockedWorker"];
      const sorted = [...openWorkers].sort(
        (a, b) =>
          a.targetLabel.localeCompare(b.targetLabel) ||
          a.id.localeCompare(b.id),
      );
      for (const w of sorted) {
        if (activeWorker(w.record)) activeCount++;
        if (w.record.status === "blocked") {
          blocked++;
          if (!blockedWorker) {
            blockedWorker = {
              id: swarmAddress(w.targetLabel, w.id),
              target: w.targetId,
              machine: w.targetLabel,
              agentId: w.id,
              name: w.record.name || w.id,
            };
          }
        } else if (activeWorker(w.record)) {
          active++;
        } else {
          idle++;
        }
      }
      result.set(`${lead.targetId} ${lead.id}`, {
        activeCount,
        summary: {
          active,
          blocked,
          idle,
          closed: closedCount,
          ...(blockedWorker ? { blockedWorker } : {}),
        },
      });
    }
    return result;
  }

  private refreshSwarmLeads(
    skipTargetId: string | null,
    swarms = this.swarmSummaries(),
  ): void {
    for (const [targetId, target] of this.targets) {
      if (targetId === skipTargetId) continue;
      const upsert: AgentView[] = [];
      for (const view of target.agents.values()) {
        if (view.record.runner.parent !== null) continue;
        const info = swarms.get(summaryKey(targetId, view.record));
        const workers = info?.activeCount ?? 0;
        const swarm = info?.summary;
        if (
          (view.workers ?? 0) === workers &&
          Bun.deepEquals(view.swarm, swarm)
        )
          continue;
        const updated = this.agentView(
          targetId,
          view.record,
          view.order,
          view.lastActivity,
          info ?? null,
        );
        target.agents.set(view.record.id, updated);
        upsert.push(updated);
      }
      if (upsert.length) {
        this.emit({ type: "agents", target: targetId, upsert, remove: [] });
      }
    }
  }

  private refreshAllSwarmLeads(): void {
    this.refreshSwarmLeads(null);
  }

  /** Sets the target's closed kin (TargetInfo.closedKin) and recent closed workers from the closed list. */
  private showClosedKin(id: string): void {
    const { agents } = this.entry(id);
    const closed = new Map(
      (this.closed?.ofMachine(id) ?? [])
        // A close can reach the list before the agent leaves the machine's.
        .filter((e) => !agents.has(e.record.id))
        .map((e) => [e.record.id, e]),
    );
    const parentOf = ({ runner }: RecordView) =>
      closed.get(runner.branch?.parent ?? runner.parent ?? "");
    const parents = new Set<string>();
    for (const { record } of agents.values())
      for (
        let up = parentOf(record);
        up && !parents.has(up.record.id);
        up = parentOf(up.record)
      )
        parents.add(up.record.id);
    const kin = [...closed.values()].filter(({ record }) => {
      const from = record.runner.branch?.parent;
      return (
        parents.has(record.id) ||
        (from !== undefined && (agents.has(from) || parents.has(from)))
      );
    });
    const views = kin
      .sort((a, b) => a.record.id.localeCompare(b.record.id))
      .map((e) => ({
        ...this.agentView(id, e.record, -1, e.lastActivity, null),
        // What the dashboard knew when the agent closed.
        summary: e.summary,
        manualStatus: e.manualStatus,
        outdated: e.outdated,
      }));
    const closedWorkers = this.recentClosedWorkers(id);
    // A machine without closed kin or closed workers names none, as before there were any.
    this.updateInfo(id, {
      closedKin: views.length ? views : undefined,
      closedWorkers: closedWorkers.length ? closedWorkers : undefined,
    });
  }

  private agentView(
    targetId: string,
    record: RecordView,
    order: number,
    lastActivity: number | null,
    swarmInfo?: { activeCount: number; summary: SwarmSummary } | null,
  ): AgentView {
    const key = summaryKey(targetId, record);
    const old =
      this.agent(targetId, record.id) ??
      this.targets.get(targetId)?.workers.get(record.id);
    const previous =
      old && sameConversation(targetId, old.record, record) ? old : undefined;
    const computedSwarm =
      swarmInfo !== undefined
        ? swarmInfo
        : record.runner.closed || record.runner.parent !== null
          ? null
          : (this.swarmSummaries().get(key) ?? null);
    const workers = computedSwarm?.activeCount ?? 0;
    const swarm = computedSwarm?.summary;
    const stored = this.summaries.get(key);
    const summary =
      stored &&
      (stored.conversation === undefined ||
        stored.conversation === (record.conversation?.value ?? null))
        ? stored
        : null;
    // Every change of the last activity or the status count builds a new
    // view, so a silence ends here. Once over, it stays over. A close also
    // raises the count, but a resume carries the silence on (resume.ts).
    const silence = this.silences.get(key);
    if (
      silence &&
      !record.runner.closed &&
      !silenceHolds(silence, lastActivity, record)
    ) {
      this.silences.delete(key);
    }
    return {
      record,
      order,
      lastActivity,
      ...(previous && previous.record.status !== record.status
        ? { phaseSince: Date.now() }
        : previous?.phaseSince && { phaseSince: previous.phaseSince }),
      ...(previous?.observed && { observed: previous.observed }),
      ...(workers ? { workers } : {}),
      ...(swarm ? { swarm } : {}),
      summary,
      manualStatus: this.manualStatuses.get(key) ?? null,
      silenced: this.silences.has(key),
      labels: this.storedLabels.get(key) ?? [],
      ruleLabels: this.ruleLabels(targetId, record),
      aiLabels: (summary?.summary.labels ?? []).filter(
        (l) => !this.removedLabels.get(key)?.includes(l),
      ),
      pins: this.pins.get(key) ?? [],
      ...runnerUse(record, record.runner, this.models.get(key)),
      tasks: this.tasks.get(key) ?? null,
      cleanup: this.cleanups.get(key) ?? null,
      harnessSwitch: this.switches.get(key) ?? null,
      restart: this.restartOffer(key, record),
      outdated: isOutdated(summary, lastActivity, record.seq),
      progress: this.progress.get(key) ?? null,
      error: this.errors.get(key) ?? null,
    };
  }

  /**
   * The labels of config.yaml's rules, and the store's own (OWN_LABELS):
   * worker for an agent that another agent started, which the page lists
   * only with the sub-agents, ama for a meta agent, which "Start meta agent"
   * starts with the profile meta (meta.ts), and for a routine's keeper, and scratch for an agent whose
   * folder is under scratch-dir, where "Start scratch agent" starts one
   * (scratch.ts).
   */
  private ruleLabels(targetId: string, record: RecordView): string[] {
    const workspace = this.entry(targetId).workspaces.find(
      (w) => w.id === record.workspaceId,
    );
    return this.ruleLabelsFor(targetId, record, workspace?.label);
  }

  private ruleLabelsFor(
    _targetId: string,
    record: RecordView,
    workspaceLabel: string | undefined,
  ): string[] {
    const scratch = { label: "scratch", folder: this.config.scratchDir };
    const labels = ruleLabels(
      [...this.config.labels.rules, scratch],
      record.cwd,
      workspaceLabel,
    );
    // A worker that a meta agent started has its profile, and is none.
    if (record.runner.parent !== null) labels.push("worker");
    else if (isMetaProfile(record.runner.profile) || isKeeperId(record.id))
      labels.push("ama");
    return [...new Set(labels)].sort();
  }

  private workspaceViews(targetId: string): WorkspaceView[] {
    return this.entry(targetId)
      .workspaces.map((w) => {
        const key = lineKey(targetId, w.id);
        return {
          id: w.id,
          label: w.label,
          number: w.number,
          folder: w.folder,
          labels: this.storedLabels.get(key) ?? [],
          line: this.lines.get(key) ?? null,
          progress: this.progress.get(key) ?? null,
          error: this.errors.get(key) ?? null,
        };
      })
      .sort((a, b) => a.number - b.number);
  }

  /** Rebuilds the views of the agents and workspaces that `key` names, and pushes those that changed. */
  private rebuild(key: string): void {
    for (const [id, target] of this.targets) {
      const upsert: AgentView[] = [];
      for (const view of target.agents.values()) {
        if (summaryKey(id, view.record) !== key) continue;
        const updated = this.agentView(
          id,
          view.record,
          view.order,
          view.lastActivity,
        );
        if (Bun.deepEquals(updated, view)) continue;
        target.agents.set(view.record.id, updated);
        upsert.push(updated);
      }
      const workersUpsert: AgentView[] = [];
      for (const view of target.workers.values()) {
        if (summaryKey(id, view.record) !== key) continue;
        const updated = this.hiddenWorkerView(id, view.record, view);
        if (Bun.deepEquals(updated, view)) continue;
        target.workers.set(view.record.id, updated);
        workersUpsert.push(updated);
      }
      if (upsert.length || workersUpsert.length) {
        this.emit({
          type: "agents",
          target: id,
          upsert,
          remove: [],
          ...(workersUpsert.length ? { workersUpsert } : {}),
        });
      }
      if (target.workspaces.some((w) => lineKey(id, w.id) === key)) {
        this.updateInfo(id, { workspaces: this.workspaceViews(id) });
      }
    }
  }

  private updateInfo(id: string, patch: Partial<TargetInfo>): void {
    const target = this.entry(id);
    const info = { ...target.info, ...patch };
    if (Bun.deepEquals(info, target.info)) return;
    target.info = info;
    this.emit({ type: "target", target: info });
  }

  /**
   * The open or closed agent, workers included, whose conversation is the
   * harness session `session`, for the sessions of a quota account. A Pi
   * conversation is its session file, whose path holds the session's ID.
   */
  agentOfSession(session: string): QuotaSession["agent"] {
    const holds = (r: RecordView) =>
      r.conversation !== undefined &&
      (r.conversation.value === session ||
        (r.conversation.kind === "path" &&
          r.conversation.value.includes(session)));
    const name = (workspace: string | null | undefined, r: RecordView) =>
      [workspace, r.name || r.id].filter(Boolean).join(" · ");
    for (const { info, polled } of this.targets.values()) {
      const r = polled.find(holds);
      if (r)
        return {
          name: name(
            info.workspaces.find((w) => w.id === r.workspaceId)?.label,
            r,
          ),
          address: conversationAddress(info.label, r.id),
          closed: false,
        };
    }
    const e = this.closed?.saved().find((e) => holds(e.record));
    return e
      ? {
          name: name(e.workspaceLabel, e.record),
          address: closedAddress(e.machine, e.record.id),
          closed: true,
        }
      : null;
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

/** Sets a key's list, or drops the key when the list is empty. */
function setOrDelete<T>(map: Map<string, T[]>, key: string, list: T[]): void {
  if (list.length) map.set(key, list);
  else map.delete(key);
}

/** Updates a map entry to `value` (deleting when undefined). Returns true when changed. */
function syncMapEntry<T>(
  map: Map<string, T>,
  key: string,
  value: T | undefined,
): boolean {
  const prev = map.get(key);
  if (value === undefined) {
    if (prev === undefined) return false;
    map.delete(key);
    return true;
  }
  if (Bun.deepEquals(prev, value)) return false;
  map.set(key, value);
  return true;
}

/** Extracts the target ID prefix from a summary key or line key. */
function targetOfKey(key: string): string | null {
  const space = key.indexOf(" ");
  return space > 0 ? key.slice(0, space) : null;
}

/**
 * A runner's agent: its oldest request, its context, and its model and
 * effort come from the record. The transcript's model and effort fill in
 * only what the record does not name.
 */
function runnerUse(
  record: RecordView,
  runner: RunnerFields,
  transcript: ModelSetting | undefined,
): Pick<AgentView, "question" | "context" | "model"> {
  const model = runner.model ?? transcript?.model ?? null;
  const effort = runner.effort ?? transcript?.effort ?? null;
  const request = runner.requests[0];
  return {
    // The record names the harness that asks, also the fake one of the tests.
    question: request
      ? {
          ...request.question,
          agent: record.harness as RequestView["agent"],
          callId: request.id,
          kind: request.kind,
          endsAt: request.endsAt,
        }
      : null,
    context: runner.context,
    model: model || effort ? { model, effort } : null,
  };
}
