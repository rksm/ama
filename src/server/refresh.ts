// Refreshes: the AI summaries that Robert asks for with a Refresh button.
// They are the only path to Codex.
//
// A refresh takes its agents from the store, so hidden sub-agents never
// take part. "All" and workspace refreshes skip agents without activity since
// their last summary, unless "force" is on. An agent that is already queued
// or running is not queued again. Up to `concurrency` Codex calls run at
// once. A workspace's line runs once none of its agents waits any more, and
// only when one of their summaries is newer than the line, or with "force".

import {
  type AgentSummary,
  type Effort,
  summarizeAgent,
  summarizeWorkspace,
} from "../ai/summary.ts";
import { readTranscript, type Transcript } from "../ai/transcript.ts";
import {
  errorMessage,
  type HerdrAgent,
  readPane,
  type Target,
} from "../herdr/client.ts";
import { type AgentView, lineKey, type Store, summaryKey } from "./state.ts";

export interface RefreshRequest {
  scope: "all" | "workspace" | "agent";
  machine?: string;
  workspaceId?: string;
  paneId?: string;
  force: boolean;
}

/** The calls a refresh makes. Tests pass fakes. */
export interface RefreshClient {
  readTranscript(agent: HerdrAgent, ssh: Target["ssh"]): Promise<Transcript>;
  /** The pane's recent text, for an agent without a transcript. */
  readRecent(target: Target, paneId: string): Promise<string>;
  summarizeAgent: typeof summarizeAgent;
  summarizeWorkspace: typeof summarizeWorkspace;
}

export const realClient: RefreshClient = {
  readTranscript,
  readRecent: (target, paneId) => readPane(target, paneId, "recent_unwrapped"),
  summarizeAgent,
  summarizeWorkspace,
};

/** A refresh that names a machine, workspace, or agent the page does not list. */
export class UnknownTarget extends Error {}

export interface RefreshOptions {
  client: RefreshClient;
  effort: Effort;
  concurrency: number;
  /** Saves the store's summaries. */
  save: () => void;
}

export class Refresher {
  /** Agents that are queued or running, by summary key. */
  private readonly agentJobs = new Map<
    string,
    { targetId: string; workspaceId: string; done: Promise<void> }
  >();
  /** Workspace lines with a job, by line key. */
  private readonly lineJobs = new Map<
    string,
    { again: boolean; force: boolean }
  >();
  private readonly abort = new AbortController();
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly store: Store,
    private readonly targets: Target[],
    private readonly options: RefreshOptions,
  ) {}

  /** Starts a refresh. Returns how many agents it queued. */
  refresh(request: RefreshRequest): number {
    const { agents, workspaces } = this.plan(request);
    let queued = 0;
    for (const { target, view } of agents) {
      const key = summaryKey(target.id, view.herdr);
      if (this.agentJobs.has(key)) continue;
      const skip = request.scope !== "agent" && !request.force;
      if (skip && view.summary && !view.outdated) continue;
      this.store.setProgress(key, "queued");
      const job = {
        targetId: target.id,
        workspaceId: view.herdr.workspace_id,
        done: Promise.resolve(),
      };
      this.agentJobs.set(key, job);
      job.done = this.runAgent(target, view.herdr.pane_id, key);
      queued++;
    }
    for (const [target, workspaceId] of workspaces) {
      this.queueLine(target, workspaceId, request.force);
    }
    return queued;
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
      for (const t of this.targets) {
        const ofTarget = views.find((v) => v.id === t.id)?.agents ?? [];
        for (const view of ofTarget) agents.push({ target: t, view });
        const ids = new Set(ofTarget.map((v) => v.herdr.workspace_id));
        for (const id of ids) workspaces.push([t, id]);
      }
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
  ): Promise<void> {
    const { store } = this;
    const { client, effort } = this.options;
    const signal = this.abort.signal;
    const free = await this.slot();
    try {
      // The agent may be gone, hidden, or replaced since the refresh began.
      const view = store.agent(target.id, paneId);
      if (
        signal.aborted ||
        !view ||
        summaryKey(target.id, view.herdr) !== key
      ) {
        return;
      }
      const agent = view.herdr;
      store.setProgress(key, "running");
      const start = performance.now();
      const transcript = await client.readTranscript(agent, target.ssh);
      if (transcript.lastActivity) {
        store.addActivity(
          target.id,
          agent,
          Date.parse(transcript.lastActivity),
        );
      }
      const text =
        transcript.excerpt ?? (await client.readRecent(target, paneId));
      // What the agent had done when the summary ran.
      const lastActivity = store.agent(target.id, paneId)?.lastActivity ?? null;
      const summary = await client.summarizeAgent(
        {
          agent,
          workspace: this.workspaceLabel(target.id, agent.workspace_id),
          text,
          from: transcript.excerpt ? "transcript" : "pane",
          firstPrompt: transcript.firstPrompt,
        },
        effort,
        signal,
      );
      store.setSummary(key, {
        summary,
        ranAt: Date.now(),
        lastActivity,
        stateChangeSeq: agent.state_change_seq,
        effort,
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
   * it to check once more, so one line never runs twice at once.
   */
  private queueLine(target: Target, workspaceId: string, force: boolean) {
    const key = lineKey(target.id, workspaceId);
    const job = this.lineJobs.get(key);
    if (job) {
      job.again = true;
      job.force ||= force;
      return;
    }
    this.lineJobs.set(key, { again: true, force });
    this.runLine(target, workspaceId, key);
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
    const { client, effort } = this.options;
    const signal = this.abort.signal;
    const info = store.state().targets.find((t) => t.id === target.id);
    const line = info?.workspaces.find((w) => w.id === workspaceId)?.line;
    const summaries = (info?.agents ?? [])
      .filter((a) => a.herdr.workspace_id === workspaceId)
      .flatMap((a) => (a.summary ? [a.summary] : []));
    if (summaries.length === 0) return;
    if (!force && line && summaries.every((s) => s.ranAt <= line.ranAt)) {
      return;
    }
    const free = await this.slot();
    try {
      if (signal.aborted) return;
      store.setProgress(key, "running");
      const start = performance.now();
      const text = await client.summarizeWorkspace(
        this.workspaceLabel(target.id, workspaceId),
        summaries.map((s): AgentSummary => s.summary),
        effort,
        signal,
      );
      store.setLine(key, {
        line: text,
        ranAt: Date.now(),
        effort,
        runMs: Math.round(performance.now() - start),
      });
      this.options.save();
    } catch (err) {
      if (!signal.aborted) store.setError(key, errorMessage(err));
    } finally {
      free();
    }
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
