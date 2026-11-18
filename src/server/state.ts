// The dashboard's view of all targets. The live loops, the activity tracker,
// and the refreshes write into the store; the store tells its listeners (the
// SSE streams, the activity tracker) what changed. It also records the agents
// that leave Herdr in the closed list.
//
// The page imports these types, so this file is the contract between the
// server and the page.

import type { AgentSummary } from "../ai/summary.ts";
import type { ContextUse } from "../conversation/entries.ts";
import type { ModelSetting } from "../conversation/model.ts";
import type { PendingQuestion } from "../conversation/question.ts";
import type { Tasks } from "../conversation/tasks.ts";
import type { HerdrAgent, HerdrWorkspace, Snapshot } from "../herdr/client.ts";
import { PROTO, type RequestView } from "../runner/record.ts";
import type { Snippet } from "../view/snippets.ts";
import { labelsOf } from "../view/view.ts";
import type { ClosedList } from "./closed.ts";
import { type Config, DEFAULT_CONFIG, ruleLabels } from "./config.ts";
import type { RunnerFields } from "./records.ts";
import type { Snippets } from "./snippets.ts";

/**
 * A sub-agent runs in a tab whose label starts with a tag in brackets whose
 * first word is "sub", such as "[sub cl] review" or "[sub]". Delegation
 * workers use these labels. "[subway]" and "[sub-cl]" are not such tags.
 */
export function isSubAgentTab(label: string): boolean {
  return /^\[sub(\s[^\]]*)?\]/.test(label);
}

export type TargetStatus = "connecting" | "online" | "offline";

/** A stored agent summary, with what BRIEF.org's "Storage" asks to keep. */
export interface StoredSummary {
  summary: AgentSummary;
  /** When the summary ran, in ms since the epoch. */
  ranAt: number;
  /** The agent's last activity when the summary ran. */
  lastActivity: number | null;
  /**
   * The conversation that the summary was made from. A summary of another
   * conversation than the agent's counts as none. Summaries from before the
   * runners have none.
   */
  conversation?: string | null;
  stateChangeSeq: number;
  effort: string;
  runMs: number;
}

export interface StoredLine {
  line: string;
  ranAt: number;
  effort: string;
  runMs: number;
}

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

/** A status that Robert sets by hand. The agent's next summary replaces it. */
export type ManualStatus = AgentSummary["status"];

/**
 * Robert silenced the agent at `at`, when Herdr's status count was
 * `stateChangeSeq`. It holds until the agent does something: see
 * silenceHolds.
 */
export interface Silence {
  at: number;
  stateChangeSeq: number;
}

/**
 * The question that an agent waits on, read while Herdr's state was blocked
 * at the status count `stateChangeSeq`. It holds while both stay.
 */
interface Asked {
  stateChangeSeq: number;
  question: PendingQuestion;
}

/** The saved part of the store: the summaries file. */
export interface Saved {
  summaries: Record<string, StoredSummary>;
  lines: Record<string, StoredLine>;
  /** By summary key. */
  manualStatuses: Record<string, ManualStatus>;
  /** By summary key. */
  silences: Record<string, Silence>;
  /** The labels set by hand: an agent's by summary key, a workspace's by line key. */
  labels: Record<string, string[]>;
  /** By summary key: the labels of the AI that Robert took off the agent, so its next summary does not give them again. */
  removedLabels: Record<string, string[]>;
}

export interface WorkspaceView {
  id: string;
  label: string;
  number: number;
  /** The labels stored on the workspace. Each of its agents has them too. */
  labels: string[];
  /** The AI line about the workspace. */
  line: StoredLine | null;
  progress: Progress | null;
  /** Why the last refresh of the line failed. */
  error: string | null;
}

export interface AgentView {
  /** The agent's fields as Herdr reports them. The AI module takes this object as its input. */
  herdr: HerdrAgent;
  /** The label of the agent's tab, from the last snapshot. */
  tabLabel: string | null;
  /** The agent's place in Herdr's agent list, which follows Herdr's sidebar. The "herdr" sort uses it. */
  order: number;
  /**
   * When the agent last did something, in ms since the epoch: its newest
   * real transcript message, or, when its transcript gives none, the last
   * status change that the activity tracker saw.
   */
  lastActivity: number | null;
  summary: StoredSummary | null;
  manualStatus: ManualStatus | null;
  /** Robert silenced the agent, and it did nothing since. */
  silenced: boolean;
  /** The agent's own labels, set by hand. Its workspace's labels come on top: labelsOf in view.ts. */
  labels: string[];
  /** The labels that config.yaml's rules give the agent. Nobody removes them by hand. */
  ruleLabels: string[];
  /** The labels that the agent's summary gave it and that Robert did not take off. */
  aiLabels: string[];
  /** The question that the blocked agent waits on, from its transcript or its screen, or a runner's oldest request. */
  question: PendingQuestion | RequestView | null;
  /** How full the model's context was after its newest call, from its transcript or a runner's record. */
  context: ContextUse | null;
  /** The model and effort that the agent's transcript names last, or null when it names neither. */
  model: ModelSetting | null;
  /** Claude's task list and background tasks, from its transcript. Null for other agents. */
  tasks: Tasks | null;
  /** A pending close-and-cleanup. */
  cleanup: Cleanup | null;
  /** Why the row offers Restart: the agent's runner is too old, or did not answer. */
  restart: string | null;
  /**
   * The agent runs in a terminal of Herdr: it has a screen to read, keys to
   * take, and a tab to focus. A runner's agent has none, so the pages hide
   * the terminal view, the keys field, and Focus.
   */
  terminal: boolean;
  /** The agent did something after its summary ran. */
  outdated: boolean;
  progress: Progress | null;
  /** Why the last refresh of the agent failed. */
  error: string | null;
}

/**
 * Stored summaries and runs belong to an agent session, so they follow a
 * session that Herdr restores into another pane. An agent without a session
 * reference has only its pane. A runner's agent keeps its ID for life, so
 * its saved state hangs on that.
 */
export function summaryKey(targetId: string, agent: HerdrAgent): string {
  if (agent.runner) return `${targetId} ${agent.pane_id}`;
  const session = agent.agent_session?.value;
  return session
    ? `${targetId} session ${session}`
    : `${targetId} pane ${agent.pane_id}`;
}

/**
 * Whether two reports of an agent hold the same conversation, so that a read
 * of one still fits the other.
 */
export function sameConversation(
  targetId: string,
  a: HerdrAgent,
  b: HerdrAgent,
): boolean {
  return (
    summaryKey(targetId, a) === summaryKey(targetId, b) &&
    a.agent_session?.value === b.agent_session?.value
  );
}

export function lineKey(targetId: string, workspaceId: string): string {
  return `${targetId} workspace ${workspaceId}`;
}

/**
 * BRIEF.org: a summary is outdated when the agent's last activity is newer.
 * A different status count also counts: it catches work while the server was
 * down for an agent without transcript times. Herdr resets the count when
 * its own server restarts, which costs one extra summary.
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
 * BRIEF.org: a silence holds until the agent does something after it: a
 * newer last activity or, as for isOutdated, a different status count. A
 * runner's count only grows, so a lower one is an older state, such as the
 * record before a resume that carried the silence (carrySilence).
 */
function silenceHolds(
  silence: Silence,
  lastActivity: number | null,
  agent: HerdrAgent,
): boolean {
  const seq = agent.state_change_seq;
  return (
    (agent.runner
      ? seq <= silence.stateChangeSeq
      : seq === silence.stateChangeSeq) &&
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
}

export interface TargetView extends TargetInfo {
  agents: AgentView[];
}

/**
 * The settings that the server owns. The page shows them as switches. Each
 * server start sets them anew: "Show sub-agents" off, and "Auto summaries"
 * as config.yaml's auto-summaries.on-at-start says.
 */
export interface Settings {
  /** The "Show sub-agents" switch. */
  showSubAgents: boolean;
  /** The "Auto summaries" switch. See auto.ts. */
  autoSummaries: boolean;
}

export interface State extends Settings {
  staleDays: number;
  targets: TargetView[];
}

/** A message on the SSE stream. */
export type Change =
  | { type: "state"; state: State }
  | { type: "target"; target: TargetInfo }
  | ({ type: "settings" } & Settings)
  /** config.yaml's settings, and why the file was last refused. The stream sends it after the state. */
  | { type: "config"; config: Config; error: string | null }
  /** The problems of the snippet files that the server skipped (snippets.ts). The stream sends it after the config. */
  | { type: "snippets"; problems: string[] }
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
  /** The workspaces of the last snapshot. */
  workspaces: HerdrWorkspace[];
  /** The panes that the dashboard's Close action closes. */
  closing: Set<string>;
  /** By pane: the labels for the agent that a start typed into the pane's shell, until Herdr lists it. */
  startLabels: Map<string, { labels: string[]; until: number }>;
}

export class Store {
  private readonly targets = new Map<string, TargetEntry>();
  private readonly listeners = new Set<(change: Change) => void>();
  private settings: Settings = { showSubAgents: false, autoSummaries: false };
  private config: Config = DEFAULT_CONFIG;
  private configError: string | null = null;
  private snippets: Snippets = { snippets: [], problems: [] };
  private readonly summaries: Map<string, StoredSummary>;
  private readonly lines: Map<string, StoredLine>;
  private readonly manualStatuses: Map<string, ManualStatus>;
  private readonly silences: Map<string, Silence>;
  /** By summary key or line key. No entry is empty. */
  private readonly storedLabels: Map<string, string[]>;
  /** By summary key. No entry is empty. */
  private readonly removedLabels: Map<string, string[]>;
  /** By summary key. The activity tracker reads them. */
  private readonly questions = new Map<string, Asked>();
  /** By summary key. The activity tracker reads them. */
  private readonly contexts = new Map<string, ContextUse>();
  /** By summary key. The activity tracker reads them. */
  private readonly models = new Map<string, ModelSetting>();
  /** By summary key. The activity tracker reads them. */
  private readonly tasks = new Map<string, Tasks>();
  /** Pending close-and-cleanups, by summary key. cleanup.ts keeps them. */
  private readonly cleanups = new Map<string, Cleanup>();
  /** Runs and failures, by summary key or line key. */
  private readonly progress = new Map<string, Progress>();
  private readonly errors = new Map<string, string>();
  /** Why a runner's agent needs a restart, by summary key, for the runner of the process `pid`. requests.ts sets them. */
  private readonly restarts = new Map<
    string,
    { reason: string; pid: number }
  >();

  constructor(
    readonly staleDays: number,
    targets: { id: string; label: string }[],
    saved: Saved = {
      summaries: {},
      lines: {},
      manualStatuses: {},
      silences: {},
      labels: {},
      removedLabels: {},
    },
    /** Where the store records closed agents. The server always passes one. */
    private readonly closed?: ClosedList,
  ) {
    this.summaries = new Map(Object.entries(saved.summaries));
    this.lines = new Map(Object.entries(saved.lines));
    this.manualStatuses = new Map(Object.entries(saved.manualStatuses));
    this.silences = new Map(Object.entries(saved.silences));
    this.storedLabels = new Map(Object.entries(saved.labels));
    this.removedLabels = new Map(Object.entries(saved.removedLabels));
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
        workspaces: [],
        closing: new Set(),
        startLabels: new Map(),
      });
    }
  }

  state(): State {
    const targets = [...this.targets.values()].map((t) => ({
      ...t.info,
      agents: [...t.agents.values()],
    }));
    return { staleDays: this.staleDays, ...this.settings, targets };
  }

  agent(targetId: string, paneId: string): AgentView | undefined {
    return this.targets.get(targetId)?.agents.get(paneId);
  }

  /** All the agent's labels: its own and its workspace's. */
  agentLabels(targetId: string, agent: AgentView): string[] {
    const workspace = this.entry(targetId).info.workspaces.find(
      (w) => w.id === agent.herdr.workspace_id,
    );
    return labelsOf(agent, workspace);
  }

  /** The labels of the agent's workspace and tab, from the last snapshot. */
  labels(
    targetId: string,
    agent: HerdrAgent,
  ): { workspace: string | null; tab: string | null } {
    const target = this.entry(targetId);
    const workspace = target.workspaces.find(
      (w) => w.workspace_id === agent.workspace_id,
    );
    return {
      workspace: workspace?.label ?? null,
      tab: target.tabs.get(agent.tab_id) ?? null,
    };
  }

  saved(): Saved {
    return {
      summaries: Object.fromEntries(this.summaries),
      lines: Object.fromEntries(this.lines),
      manualStatuses: Object.fromEntries(this.manualStatuses),
      silences: Object.fromEntries(this.silences),
      labels: Object.fromEntries(this.storedLabels),
      removedLabels: Object.fromEntries(this.removedLabels),
    };
  }

  /**
   * Moves the agent's last activity forward to `time`, if the pane still
   * holds the same agent session.
   */
  addActivity(targetId: string, agent: HerdrAgent, time: number): void {
    const target = this.entry(targetId);
    const view = target.agents.get(agent.pane_id);
    if (!view || !sameConversation(targetId, view.herdr, agent)) return;
    if (view.lastActivity !== null && view.lastActivity >= time) return;
    const updated = this.agentView(targetId, view.herdr, view.order, time);
    target.agents.set(agent.pane_id, updated);
    this.emit({
      type: "agents",
      target: targetId,
      upsert: [updated],
      remove: [],
    });
  }

  /**
   * Sets the question that a blocked agent waits on, or null for none. A
   * read that ends after the agent's status changed sets nothing.
   */
  setQuestion(
    targetId: string,
    agent: HerdrAgent,
    question: PendingQuestion | null,
  ): void {
    const key = summaryKey(targetId, agent);
    const view = this.entry(targetId).agents.get(agent.pane_id);
    if (
      !view ||
      !sameConversation(targetId, view.herdr, agent) ||
      view.herdr.state_change_seq !== agent.state_change_seq ||
      view.herdr.agent_status !== "blocked"
    ) {
      return;
    }
    if (question) {
      this.questions.set(key, {
        stateChangeSeq: agent.state_change_seq,
        question,
      });
    } else this.questions.delete(key);
    this.rebuild(key);
  }

  /**
   * Sets how full the agent's context is and the model and effort it uses,
   * if the pane still holds the same agent session.
   */
  setModelUse(
    targetId: string,
    agent: HerdrAgent,
    context: ContextUse | null,
    model: ModelSetting,
  ): void {
    const key = summaryKey(targetId, agent);
    const view = this.entry(targetId).agents.get(agent.pane_id);
    if (!view || !sameConversation(targetId, view.herdr, agent)) return;
    if (context) this.contexts.set(key, context);
    else this.contexts.delete(key);
    if (model.model || model.effort) this.models.set(key, model);
    else this.models.delete(key);
    this.rebuild(key);
  }

  /** Sets the agent's tasks, if the pane still holds the same agent session. */
  setTasks(targetId: string, agent: HerdrAgent, tasks: Tasks | null): void {
    const key = summaryKey(targetId, agent);
    const view = this.entry(targetId).agents.get(agent.pane_id);
    if (!view || !sameConversation(targetId, view.herdr, agent)) return;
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

  /** Sets a status by hand. It also ends a silence. */
  setManualStatus(key: string, status: ManualStatus): void {
    this.manualStatuses.set(key, status);
    this.silences.delete(key);
    this.rebuild(key);
  }

  /**
   * Offers Restart on the row of the runner's agent, for its runner of now,
   * or takes the offer back with null. A runner of another process, as
   * after any restart, has no offer.
   */
  offerRestart(
    targetId: string,
    agent: HerdrAgent,
    reason: string | null,
  ): void {
    const pid = agent.runner?.run?.pid;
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
  private restartOffer(key: string, herdr: HerdrAgent): string | null {
    const offer = this.restarts.get(key);
    if (offer && offer.pid === herdr.runner?.run?.pid) return offer.reason;
    const proto = herdr.runner?.proto ?? PROTO;
    return proto < PROTO
      ? `Its runner is older than the dashboard: protocol ${proto}, not ${PROTO}.`
      : null;
  }

  /**
   * The agent's silence, which a resume carries over (resume.ts): the
   * runner's new status count would end it.
   */
  silenceOf(key: string): Silence | undefined {
    return this.silences.get(key);
  }

  /** Puts back a silence that a resume carried, at the resumed agent's status count. */
  carrySilence(key: string, silence: Silence, stateChangeSeq: number): void {
    this.silences.set(key, { ...silence, stateChangeSeq });
    this.rebuild(key);
  }

  /** Silences the agent until it does something. A summary keeps the silence. */
  silence(key: string, agent: AgentView, now = Date.now()): void {
    this.silences.set(key, {
      // A transcript time from a machine whose clock runs ahead can be later
      // than now. The silence covers all activity the store knows of.
      at: Math.max(now, agent.lastActivity ?? now),
      stateChangeSeq: agent.herdr.state_change_seq,
    });
    this.rebuild(key);
  }

  /**
   * Ends every silence, also those of agents that are gone, and sets no
   * status. Returns how many listed agents it unsilenced.
   */
  unsilenceAll(): number {
    let unsilenced = 0;
    for (const target of this.targets.values()) {
      for (const view of target.agents.values()) {
        if (view.silenced) unsilenced++;
      }
    }
    const keys = [...this.silences.keys()];
    this.silences.clear();
    for (const key of keys) this.rebuild(key);
    return unsilenced;
  }

  /**
   * Adds labels to the agent or workspace that `key` names, a summary key or
   * a line key, and removes others. Returns its labels.
   */
  changeLabels(
    key: string,
    add: readonly string[],
    remove: readonly string[],
  ): string[] {
    const old = this.storedLabels.get(key) ?? [];
    const labels = [...new Set([...old, ...add])]
      .filter((l) => !remove.includes(l))
      .sort();
    setOrDelete(this.storedLabels, key, labels);
    // A label that is taken off an agent stays off, also for the AI, until
    // it is added again. A workspace's key remembers nothing: the route
    // takes the label off each of its agents.
    const ofWorkspace = [...this.targets.keys()].some((id) =>
      key.startsWith(lineKey(id, "")),
    );
    if (!ofWorkspace) {
      const removed = [
        ...(this.removedLabels.get(key) ?? []),
        ...remove,
      ].filter((l) => !add.includes(l));
      setOrDelete(this.removedLabels, key, [...new Set(removed)].sort());
    }
    this.rebuild(key);
    return labels;
  }

  /**
   * Gives the agent that a start typed into the pane's shell these labels,
   * once Herdr lists it. Herdr needs some seconds to see a started agent, and
   * a command that fails starts none, so the wait ends after a minute: Herdr
   * can give a later pane the same ID.
   */
  labelStarted(
    targetId: string,
    paneId: string,
    labels: string[],
    now = Date.now(),
  ): void {
    const until = now + 60_000;
    this.entry(targetId).startLabels.set(paneId, { labels, until });
  }

  /**
   * The labels that the summary of the agent with this key may pick from:
   * those that a listed agent carries, without config.yaml's ai-exclude and
   * those that Robert took off this agent. None while labels.ai is off.
   */
  labelChoices(key: string): string[] {
    const { ai, aiExclude } = this.config.labels;
    if (!ai) return [];
    const not = [...aiExclude, ...(this.removedLabels.get(key) ?? [])];
    const inUse = new Set<string>();
    for (const [id, target] of this.targets) {
      for (const view of target.agents.values()) {
        for (const label of this.agentLabels(id, view)) inUse.add(label);
      }
    }
    return [...inUse].filter((l) => !not.includes(l)).sort();
  }

  /**
   * Gives the label `from` the name `to` wherever it is stored, also on
   * sessions and workspaces that are gone, or with `to` null takes it off.
   * Returns how many agents and workspaces had it.
   */
  renameLabel(from: string, to: string | null): number {
    const swap = (labels: string[]) =>
      [
        ...new Set(labels.flatMap((l) => (l !== from ? [l] : to ? [to] : []))),
      ].sort();
    const changed = new Set<string>();
    // A removal that changed shows another set of AI labels, and does not count.
    const unremoved: string[] = [];
    for (const map of [this.storedLabels, this.removedLabels]) {
      for (const [key, labels] of [...map]) {
        if (!labels.includes(from)) continue;
        setOrDelete(map, key, swap(labels));
        if (map === this.storedLabels) changed.add(key);
        else unremoved.push(key);
      }
    }
    // The labels of the AI, in the stored summaries.
    for (const [key, stored] of this.summaries) {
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

  setError(key: string, error: string): void {
    this.errors.set(key, error);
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

  getSettings(): Settings {
    return this.settings;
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

  /**
   * Marks the pane as closed by the dashboard, before the Close action asks
   * Herdr to close it, or drops the mark when that failed.
   */
  setClosing(targetId: string, paneId: string, closing: boolean): void {
    const marks = this.entry(targetId).closing;
    if (closing) marks.add(paneId);
    else marks.delete(paneId);
  }

  applySnapshot(id: string, snapshot: Snapshot, now = Date.now()): void {
    const target = this.entry(id);
    // Before the labels change, so that an entry keeps the labels of the
    // last snapshot that held its agent.
    this.recordClosed(id, snapshot.agents, now);
    target.workspaces = snapshot.workspaces;
    this.updateInfo(id, { workspaces: this.workspaceViews(id) });
    target.tabs = new Map(snapshot.tabs.map((tab) => [tab.tab_id, tab.label]));
    this.movePaneLabels(id, snapshot.agents, now);
    this.replaceAgents(id, snapshot.agents);
  }

  /** Applies Herdr's agent list, hidden sub-agents included. */
  applyAgents(id: string, agents: HerdrAgent[], now = Date.now()): void {
    this.recordClosed(id, agents, now);
    this.movePaneLabels(id, agents, now);
    this.replaceAgents(id, agents);
  }

  /**
   * Records the agents that the store shows and whose pane holds no agent in
   * Herdr's list any more: closed, or exited to a shell. Sub-agents never
   * count, nor do agents in a tab that no snapshot has named, since it may be
   * a sub-agent's. A runner's agent comes with its final record instead
   * (recordClosedRunner). Then drops the entries of the agents that the list
   * holds again. Pane IDs can repeat, so entries without a session stay.
   */
  private recordClosed(id: string, agents: HerdrAgent[], now: number): void {
    const target = this.entry(id);
    const panes = new Set(agents.map((a) => a.pane_id));
    for (const view of target.agents.values()) {
      const pane = view.herdr.pane_id;
      if (panes.has(pane) || view.herdr.runner) continue;
      const labels = this.labels(id, view.herdr);
      if (labels.tab === null || isSubAgentTab(labels.tab)) continue;
      this.closed?.add({
        closedAt: now,
        closedBy: target.closing.has(pane) ? "dashboard" : "herdr",
        target: id,
        machine: target.info.label,
        herdr: view.herdr,
        workspaceLabel: labels.workspace,
        tabLabel: labels.tab,
        labels: this.agentLabels(id, view),
        summary: view.summary,
        manualStatus: view.manualStatus,
        lastActivity: view.lastActivity,
        outdated: view.outdated,
      });
    }
    // A mark ends with its pane, also when the store stopped showing the
    // pane first, as when sub-agents were hidden again.
    for (const pane of target.closing) {
      if (!panes.has(pane)) target.closing.delete(pane);
    }
    this.closed?.reopened(id, agents);
  }

  /**
   * Records a runner's agent that closed, from its final record, with what
   * the store knows about it: its view while the store shows it, or else
   * its saved state, as for a close that the dashboard did not see. Then
   * its last activity is unknown. Sub-agents never count, as with Herdr.
   */
  recordClosedRunner(
    targetId: string,
    herdr: HerdrAgent,
    workspaceLabel: string,
  ): void {
    const runner = herdr.runner;
    if (!runner?.closed || runner.parent !== null) return;
    const target = this.entry(targetId);
    const view =
      target.agents.get(herdr.pane_id) ??
      this.agentView(targetId, herdr, 0, null);
    this.closed?.add({
      closedAt: runner.closed.at,
      // A close request comes from a dashboard or from ama agent close.
      closedBy: runner.closed.by === "request" ? "dashboard" : "herdr",
      target: targetId,
      machine: target.info.label,
      herdr,
      workspaceLabel,
      tabLabel: herdr.name ?? herdr.pane_id,
      labels: this.agentLabels(targetId, view),
      summary: view.summary,
      manualStatus: view.manualStatus,
      lastActivity: view.lastActivity,
      outdated: view.outdated,
    });
  }

  /**
   * The agents of the target's runners, open and closed, without sub-agents.
   * The prompt search reads their prompts from their transcripts.
   */
  runnerAgents(targetId: string): HerdrAgent[] {
    const closed = this.closed?.runners(targetId).map((e) => e.herdr) ?? [];
    return [...this.entry(targetId).polled, ...closed].filter(
      (a) => a.runner?.parent === null,
    );
  }

  /** Replaces the target's agents and pushes only those that changed. */
  private replaceAgents(id: string, agents: HerdrAgent[]): void {
    const target = this.entry(id);
    target.polled = agents;
    // A tab that no snapshot has named yet might be a sub-agent's. The event
    // for the new tab brings a snapshot a moment later.
    const shown = this.settings.showSubAgents
      ? agents
      : agents.filter((a) => {
          if (a.runner) return a.runner.parent === null;
          const label = target.tabs.get(a.tab_id);
          return label !== undefined && !isSubAgentTab(label);
        });
    const next = new Map<string, AgentView>();
    const upsert: AgentView[] = [];
    for (const [order, raw] of shown.entries()) {
      const herdr = pickAgent(raw);
      const tabLabel = target.tabs.get(herdr.tab_id) ?? null;
      const old = target.agents.get(herdr.pane_id);
      if (
        old &&
        Bun.deepEquals(old.herdr, herdr) &&
        old.tabLabel === tabLabel &&
        old.order === order &&
        // A new workspace name or new rules can change them.
        Bun.deepEquals(old.ruleLabels, this.ruleLabels(id, herdr))
      ) {
        next.set(herdr.pane_id, old);
        continue;
      }
      // Another agent session in the same pane starts without a last activity.
      // A status change alone sets none: the activity tracker reads the
      // transcript after it (activity.ts).
      const same = old !== undefined && sameConversation(id, old.herdr, herdr);
      const lastActivity = same ? old.lastActivity : null;
      const view = this.agentView(id, herdr, order, lastActivity);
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

  /**
   * An agent without a session keeps its labels with its pane. They move to
   * its session once Herdr reports one, as for a Codex agent at its first
   * prompt. They end when the pane holds no agent any more, since Herdr can
   * give a later pane the same ID. So `agents` is Herdr's own list, never
   * the store's copy, which is empty before the first one arrives.
   * A started agent gets the labels of its start first (labelStarted).
   * lessismore: the labels of a start, the move, and the end reach
   * summaries.json only with the next save, and a start's labels that still
   * wait end with the server. Revisit when such labels go missing or come
   * back after a server restart.
   */
  private movePaneLabels(
    targetId: string,
    agents: HerdrAgent[],
    now: number,
  ): void {
    const { startLabels } = this.entry(targetId);
    for (const [pane, { labels, until }] of [...startLabels]) {
      const agent = agents.find((a) => a.pane_id === pane);
      if (agent || now > until) startLabels.delete(pane);
      if (!agent) continue;
      const key = summaryKey(targetId, agent);
      const merged = new Set([
        ...(this.storedLabels.get(key) ?? []),
        ...labels,
      ]);
      this.storedLabels.set(key, [...merged].sort());
    }
    const prefix = `${targetId} pane `;
    // The labels that Robert took off the agent go the same way.
    for (const map of [this.storedLabels, this.removedLabels]) {
      for (const [key, labels] of [...map]) {
        if (!key.startsWith(prefix)) continue;
        const pane = key.slice(prefix.length);
        const agent = agents.find((a) => a.pane_id === pane);
        if (agent && !agent.agent_session) continue;
        map.delete(key);
        if (!agent) continue;
        const session = summaryKey(targetId, agent);
        const merged = new Set([...(map.get(session) ?? []), ...labels]);
        map.set(session, [...merged].sort());
      }
    }
  }

  private agentView(
    targetId: string,
    herdr: HerdrAgent,
    order: number,
    lastActivity: number | null,
  ): AgentView {
    const key = summaryKey(targetId, herdr);
    const stored = this.summaries.get(key);
    const summary =
      stored &&
      (stored.conversation === undefined ||
        stored.conversation === (herdr.agent_session?.value ?? null))
        ? stored
        : null;
    // Every change of the last activity or the status count builds a new
    // view, so a silence ends here. Once over, it stays over. A close also
    // raises the count, but a resume carries the silence on (resume.ts).
    const silence = this.silences.get(key);
    if (
      silence &&
      !herdr.runner?.closed &&
      !silenceHolds(silence, lastActivity, herdr)
    ) {
      this.silences.delete(key);
    }
    // A question ends when the agent stops waiting.
    const asked = this.questions.get(key);
    if (
      asked &&
      (herdr.agent_status !== "blocked" ||
        herdr.state_change_seq !== asked.stateChangeSeq)
    ) {
      this.questions.delete(key);
    }
    return {
      herdr,
      tabLabel: this.entry(targetId).tabs.get(herdr.tab_id) ?? null,
      order,
      lastActivity,
      summary,
      manualStatus: this.manualStatuses.get(key) ?? null,
      silenced: this.silences.has(key),
      labels: this.storedLabels.get(key) ?? [],
      ruleLabels: this.ruleLabels(targetId, herdr),
      aiLabels: (summary?.summary.labels ?? []).filter(
        (l) => !this.removedLabels.get(key)?.includes(l),
      ),
      ...(herdr.runner
        ? runnerUse(herdr, herdr.runner, this.models.get(key))
        : {
            question: this.questions.get(key)?.question ?? null,
            context: this.contexts.get(key) ?? null,
            model: this.models.get(key) ?? null,
          }),
      tasks: this.tasks.get(key) ?? null,
      cleanup: this.cleanups.get(key) ?? null,
      restart: this.restartOffer(key, herdr),
      terminal: !herdr.runner,
      outdated: isOutdated(summary, lastActivity, herdr.state_change_seq),
      progress: this.progress.get(key) ?? null,
      error: this.errors.get(key) ?? null,
    };
  }

  private ruleLabels(targetId: string, herdr: HerdrAgent): string[] {
    const workspace = this.entry(targetId).workspaces.find(
      (w) => w.workspace_id === herdr.workspace_id,
    );
    return ruleLabels(this.config.labels.rules, herdr.cwd, workspace?.label);
  }

  private workspaceViews(targetId: string): WorkspaceView[] {
    return this.entry(targetId)
      .workspaces.map((w) => {
        const key = lineKey(targetId, w.workspace_id);
        return {
          id: w.workspace_id,
          label: w.label,
          number: w.number,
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
        if (summaryKey(id, view.herdr) !== key) continue;
        const updated = this.agentView(
          id,
          view.herdr,
          view.order,
          view.lastActivity,
        );
        if (Bun.deepEquals(updated, view)) continue;
        target.agents.set(view.herdr.pane_id, updated);
        upsert.push(updated);
      }
      if (upsert.length) {
        this.emit({ type: "agents", target: id, upsert, remove: [] });
      }
      if (target.workspaces.some((w) => lineKey(id, w.workspace_id) === key)) {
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
function setOrDelete(
  map: Map<string, string[]>,
  key: string,
  list: string[],
): void {
  if (list.length) map.set(key, list);
  else map.delete(key);
}

/**
 * Copies the fields the dashboard uses. Leaving out fields that change often
 * but do not show, such as `revision` and `focused`, keeps quiet agents quiet.
 */
/**
 * A runner's agent: its oldest request, its context, and its model and
 * effort come from the record. The transcript's model and effort fill in
 * only what the record does not name.
 */
function runnerUse(
  herdr: HerdrAgent,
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
          agent: herdr.agent as RequestView["agent"],
          callId: request.id,
          kind: request.kind,
          endsAt: request.endsAt,
        }
      : null,
    context: runner.context,
    model: model || effort ? { model, effort } : null,
  };
}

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
    ...(a.runner && { runner: a.runner }),
  };
}
