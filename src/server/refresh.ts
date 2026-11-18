// Refreshes: the AI summaries that Robert asks for, with "Refresh all", the
// page's r key, or the CLI, and those that auto.ts starts, and the summary
// of a closed agent that the Recently closed page's r asks for (closed.ts). They and the
// checks of a close-and-cleanup (cleanup.ts) are the only paths to Codex.
//
// A refresh takes its agents from the store, so hidden sub-agents never
// take part. Each agent's job first reads its transcript, which brings its
// last activity up to date. "All" and workspace refreshes then skip the
// Codex call for an agent whose summary is still current, unless "force" is
// on. An agent that is already queued or running is not queued again; a
// later forced or single-agent request makes its job run Codex anyway. Up to
// `concurrency` jobs run at once. A workspace's line runs once none of its
// agents waits any more, and only when one of their summaries is newer than
// the line, or with "force".
//
// Each refresh reports when its agents and lines are done, also those it
// joined that an earlier refresh had queued. The jobs do not depend on
// anyone waiting for them.
//
// Each Codex call takes config.yaml's summaries section as it is right then.
// With the provider "none", a refresh is refused, and jobs that still wait
// make no call.

import {
  type AgentSummary,
  type CodexOptions,
  summarizeAgent,
  summarizeWorkspace,
} from "../ai/summary.ts";
import { readTranscript, type Transcript } from "../ai/transcript.ts";
import {
  errorMessage,
  type HerdrAgent,
  readRecentText,
  type Target,
} from "../herdr/client.ts";
import { buildView, DEFAULT_FILTERS, type Filters } from "../view/view.ts";
import {
  type AgentView,
  lineKey,
  type Store,
  type StoredSummary,
  sameConversation,
  summaryKey,
} from "./state.ts";

export interface RefreshRequest {
  scope: "all" | "workspace" | "agent";
  machine?: string;
  workspaceId?: string;
  paneId?: string;
  /** For the scope "all": only the agents that pass these filters. Without them, every agent. */
  filters?: Filters;
  force: boolean;
}

/** The calls a refresh makes. Tests pass fakes. */
export interface RefreshClient {
  readTranscript(
    agent: HerdrAgent,
    ssh: Target["ssh"],
    signal?: AbortSignal,
  ): Promise<Transcript>;
  /** The pane's recent text, for an agent without a transcript. */
  readRecent(target: Target, paneId: string): Promise<string>;
  summarizeAgent: typeof summarizeAgent;
  summarizeWorkspace: typeof summarizeWorkspace;
}

export const realClient: RefreshClient = {
  readTranscript,
  readRecent: readRecentText,
  summarizeAgent,
  summarizeWorkspace,
};

interface AgentJob {
  targetId: string;
  workspaceId: string;
  /** Run Codex even when the summary is current. */
  force: boolean;
  done: Promise<void>;
}

/** A refresh that names a machine, workspace, or agent the page does not list. */
export class UnknownTarget extends Error {}

/** A refresh while config.yaml turns the summaries off. */
export class SummariesOff extends Error {}

export const SUMMARIES_OFF =
  "AI summaries are off: config.yaml sets summaries.provider to none";

/** config.yaml's Codex settings as they are now, or null while it turns the summaries off. */
export function codexOptions(store: Store): CodexOptions | null {
  const { provider, model, effort, fast } = store.getConfig().summaries;
  return provider === "codex" ? { model, effort, fast } : null;
}

export interface RefreshOptions {
  client: RefreshClient;
  concurrency: number;
  /** Saves the store's summaries. */
  save: () => void;
}

export class Refresher {
  /** Agents that are queued or running, by summary key. */
  private readonly agentJobs = new Map<string, AgentJob>();
  /** Workspace lines with a job, by line key. */
  private readonly lineJobs = new Map<
    string,
    { again: boolean; force: boolean; done: Promise<void> }
  >();
  private readonly abort = new AbortController();
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly store: Store,
    private readonly targets: Target[],
    private readonly options: RefreshOptions,
  ) {}

  /**
   * Starts a refresh. Returns how many agents it queued for a check, and a
   * promise that resolves when its agents and workspace lines are done.
   */
  refresh(request: RefreshRequest): { queued: number; done: Promise<void> } {
    if (!this.codex()) throw new SummariesOff(SUMMARIES_OFF);
    const { agents, workspaces } = this.plan(request);
    const force = request.force || request.scope === "agent";
    let queued = 0;
    const jobs: Promise<void>[] = [];
    for (const { target, view } of agents) {
      const key = summaryKey(target.id, view.herdr);
      const waiting = this.agentJobs.get(key);
      if (waiting) {
        waiting.force ||= force;
        jobs.push(waiting.done);
        continue;
      }
      this.store.setProgress(key, "queued");
      const job: AgentJob = {
        targetId: target.id,
        workspaceId: view.herdr.workspace_id,
        force,
        done: Promise.resolve(),
      };
      this.agentJobs.set(key, job);
      job.done = this.runAgent(target, view.herdr.pane_id, key, job);
      jobs.push(job.done);
      queued++;
    }
    for (const [target, workspaceId] of workspaces) {
      jobs.push(this.queueLine(target, workspaceId, request.force));
    }
    // The jobs never reject: they record their errors in the store.
    return { queued, done: Promise.all(jobs).then(() => {}) };
  }

  /**
   * Refreshes a workspace's line alone, for auto.ts. Like the line of a
   * workspace refresh, it runs once none of the workspace's agents waits, and
   * only when one of their summaries is newer than the line.
   */
  refreshLine(targetId: string, workspaceId: string): void {
    const target = this.targets.find((t) => t.id === targetId);
    if (target && this.codex()) this.queueLine(target, workspaceId, false);
  }

  /**
   * Summarizes a closed agent from its transcript, under the label its
   * workspace had, and returns the summary and the agent's last activity.
   * The pane is gone, so without a transcript there is nothing to read.
   * It waits for a slot, as the jobs do.
   */
  async summarizeClosed(
    agent: HerdrAgent,
    workspace: string,
    target: Target,
    request: AbortSignal,
  ): Promise<{ summary: StoredSummary; lastActivity: number | null }> {
    if (!this.codex()) throw new SummariesOff(SUMMARIES_OFF);
    const { client } = this.options;
    const signal = AbortSignal.any([this.abort.signal, request]);
    const free = await this.slot();
    try {
      signal.throwIfAborted();
      const start = performance.now();
      const transcript = await client.readTranscript(agent, target.ssh, signal);
      const codex = this.codex();
      if (!codex) throw new SummariesOff(SUMMARIES_OFF);
      if (!transcript.excerpt) throw new Error("found no transcript");
      const lastActivity = transcript.lastActivity
        ? Date.parse(transcript.lastActivity)
        : null;
      const summary = await client.summarizeAgent(
        {
          agent,
          workspace,
          text: transcript.excerpt,
          from: "transcript",
          firstPrompt: transcript.firstPrompt,
          nameFiles: this.store.getConfig().openFiles,
          instructions: this.store.getConfig().summaries.prompt,
          // A closed agent's entry keeps the labels that it had.
          labels: [],
          ssh: target.ssh,
        },
        codex,
        signal,
      );
      return {
        summary: {
          summary,
          ranAt: Date.now(),
          lastActivity,
          conversation: agent.agent_session?.value ?? null,
          stateChangeSeq: agent.state_change_seq,
          effort: codex.effort,
          runMs: Math.round(performance.now() - start),
        },
        lastActivity,
      };
    } finally {
      free();
    }
  }

  /** Aborts the running Codex calls and ends the refreshes. */
  stop(): void {
    this.abort.abort();
  }

  private plan(request: RefreshRequest) {
    const views = this.store.state().targets;
    const target = this.targets.find((t) => t.id === request.machine);
    const agents: { target: Target; view: AgentView }[] = [];
    const workspaces: [Target, string][] = [];
    if (request.scope === "all") {
      const { rows, shown } = buildView(
        this.store.state(),
        request.filters ?? DEFAULT_FILTERS,
        Date.now(),
      );
      const lines = new Map<string, [Target, string]>();
      for (const row of request.filters ? shown : rows) {
        const t = this.targets.find((t) => t.id === row.target.id);
        if (!t) continue;
        agents.push({ target: t, view: row.agent });
        const id = row.agent.herdr.workspace_id;
        lines.set(`${t.id} ${id}`, [t, id]);
      }
      workspaces.push(...lines.values());
    } else if (request.scope === "workspace") {
      const info = views.find((v) => v.id === target?.id);
      const id = request.workspaceId;
      if (!target || !info?.workspaces.some((w) => w.id === id) || !id) {
        throw new UnknownTarget("no such workspace");
      }
      for (const view of info.agents) {
        if (view.herdr.workspace_id === id) agents.push({ target, view });
      }
      workspaces.push([target, id]);
    } else {
      const view = target && this.store.agent(target.id, request.paneId ?? "");
      if (!target || !view) throw new UnknownTarget("no such agent");
      agents.push({ target, view });
    }
    return { agents, workspaces };
  }

  private async runAgent(
    target: Target,
    paneId: string,
    key: string,
    job: AgentJob,
  ): Promise<void> {
    const { store } = this;
    const { client } = this.options;
    const signal = this.abort.signal;
    // The agent may be gone, hidden, or another session since the refresh
    // began, or in another conversation than at the first read.
    const current = (first: HerdrAgent | null) => {
      const view = store.agent(target.id, paneId);
      if (!view || summaryKey(target.id, view.herdr) !== key) return null;
      return !first || sameConversation(target.id, view.herdr, first)
        ? view
        : null;
    };
    const free = await this.slot();
    try {
      const first = current(null);
      if (signal.aborted || !first) return;
      store.setProgress(key, "running");
      const start = performance.now();
      const transcript = await client.readTranscript(
        first.herdr,
        target.ssh,
        signal,
      );
      if (transcript.lastActivity) {
        const time = Date.parse(transcript.lastActivity);
        store.addActivity(target.id, first.herdr, time);
      }
      const checked = current(first.herdr);
      if (!checked) return;
      if (!job.force && checked.summary && !checked.outdated) return;
      // A runner's agent has no pane: without a transcript, it gets no summary.
      if (!transcript.excerpt && checked.herdr.runner) return;
      const text =
        transcript.excerpt ?? (await client.readRecent(target, paneId));
      const view = current(first.herdr);
      const codex = this.codex();
      if (!view || !codex) return;
      const agent = view.herdr;
      const summary = await client.summarizeAgent(
        {
          agent,
          workspace: this.workspaceLabel(target.id, agent.workspace_id),
          text,
          from: transcript.excerpt ? "transcript" : "pane",
          firstPrompt: transcript.firstPrompt,
          nameFiles: store.getConfig().openFiles,
          instructions: store.getConfig().summaries.prompt,
          labels: store.labelChoices(key),
          ssh: target.ssh,
        },
        codex,
        signal,
      );
      // The labels may have changed while Codex ran: a rename, a removal, or
      // a switch in config.yaml. The summary keeps the labels that are still
      // a choice.
      const choices = store.labelChoices(key);
      const labels = (summary.labels ?? []).filter((l) => choices.includes(l));
      store.setSummary(key, {
        summary: { ...summary, labels },
        ranAt: Date.now(),
        // What the agent had done when the summary ran.
        lastActivity: view.lastActivity,
        conversation: agent.agent_session?.value ?? null,
        // The status count from before the read: the text may predate a
        // change during the read, so such a change leaves the summary outdated.
        stateChangeSeq: first.herdr.state_change_seq,
        effort: codex.effort,
        runMs: Math.round(performance.now() - start),
      });
      this.options.save();
    } catch (err) {
      if (!signal.aborted) store.setError(key, errorMessage(err));
    } finally {
      free();
      this.agentJobs.delete(key);
      store.setProgress(key, null);
    }
  }

  /**
   * Queues a workspace's line. While its job runs, a later refresh only asks
   * it to check once more, so one line never runs twice at once. Returns
   * the job's end, which comes after that extra check.
   */
  private queueLine(
    target: Target,
    workspaceId: string,
    force: boolean,
  ): Promise<void> {
    const key = lineKey(target.id, workspaceId);
    const waiting = this.lineJobs.get(key);
    if (waiting) {
      waiting.again = true;
      waiting.force ||= force;
      return waiting.done;
    }
    const job = { again: true, force, done: Promise.resolve() };
    this.lineJobs.set(key, job);
    job.done = this.runLine(target, workspaceId, key);
    return job.done;
  }

  private async runLine(target: Target, workspaceId: string, key: string) {
    const job = this.lineJobs.get(key);
    try {
      while (job?.again && !this.abort.signal.aborted) {
        job.again = false;
        const force = job.force;
        job.force = false;
        this.store.setProgress(key, "queued");
        await this.agentsDone(target.id, workspaceId);
        await this.writeLine(target, workspaceId, key, force);
      }
    } finally {
      this.lineJobs.delete(key);
      this.store.setProgress(key, null);
    }
  }

  /** Waits until no agent of the workspace is queued or running, also those that later refreshes add. */
  private async agentsDone(targetId: string, workspaceId: string) {
    for (;;) {
      const pending = [...this.agentJobs.values()]
        .filter((j) => j.targetId === targetId && j.workspaceId === workspaceId)
        .map((j) => j.done);
      if (pending.length === 0) return;
      await Promise.all(pending);
    }
  }

  private async writeLine(
    target: Target,
    workspaceId: string,
    key: string,
    force: boolean,
  ) {
    const { store } = this;
    const { client } = this.options;
    const signal = this.abort.signal;
    const free = await this.slot();
    try {
      const codex = this.codex();
      if (signal.aborted || !codex) return;
      // Collected with the slot in hand, and the line is stamped with this
      // time, so a summary that lands during the call counts as newer.
      const collectedAt = Date.now();
      const info = store.state().targets.find((t) => t.id === target.id);
      const line = info?.workspaces.find((w) => w.id === workspaceId)?.line;
      // A status set by hand stands in for the AI's.
      const summaries = (info?.agents ?? []).flatMap((a) =>
        a.herdr.workspace_id === workspaceId && a.summary
          ? [
              {
                ranAt: a.summary.ranAt,
                summary: {
                  ...a.summary.summary,
                  status: a.manualStatus ?? a.summary.summary.status,
                },
              },
            ]
          : [],
      );
      if (summaries.length === 0) return;
      if (!force && line && summaries.every((s) => s.ranAt <= line.ranAt)) {
        return;
      }
      store.setProgress(key, "running");
      const start = performance.now();
      const text = await client.summarizeWorkspace(
        this.workspaceLabel(target.id, workspaceId),
        summaries.map((s): AgentSummary => s.summary),
        codex,
        signal,
      );
      store.setLine(key, {
        line: text,
        ranAt: collectedAt,
        effort: codex.effort,
        runMs: Math.round(performance.now() - start),
      });
      this.options.save();
    } catch (err) {
      if (!signal.aborted) store.setError(key, errorMessage(err));
    } finally {
      free();
    }
  }

  /** How Codex runs now, from config.yaml, or null while the summaries are off. */
  private codex(): CodexOptions | null {
    return codexOptions(this.store);
  }

  private workspaceLabel(targetId: string, workspaceId: string): string {
    const info = this.store.state().targets.find((t) => t.id === targetId);
    return (
      info?.workspaces.find((w) => w.id === workspaceId)?.label ?? workspaceId
    );
  }

  /**
   * Waits for one of the `concurrency` slots and returns the function that
   * frees it. A freed slot passes straight to the next waiter, so the limit
   * holds even between the hand-over and the waiter's next step.
   */
  private async slot(): Promise<() => void> {
    if (this.running < this.options.concurrency) this.running++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    let freed = false;
    return () => {
      if (freed) return;
      freed = true;
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    };
  }
}
