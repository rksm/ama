// Refreshes: the AI summaries that Robert asks for, with "Refresh all", the
// page's r key, or the CLI, and those that auto.ts starts, and the summary
// of a closed agent that the Recently closed page's r asks for (closed.ts). They and the
// checks of a close-and-cleanup (cleanup.ts) are the only paths to the
// summaries' model.
//
// The store lists only visible agents for refresh. Hidden workers can
// inform their lead's summary without a job of their own. Each job reads
// the transcript to update last activity. All and workspace refreshes skip the
// model call for an agent whose summary is still current, unless "force" is
// on. An agent that is already queued or running is not queued again; a
// later forced or single-agent request makes its job call the model anyway. Up to
// `concurrency` jobs run at once. A workspace's line runs once none of its
// agents waits any more, and only when one of their summaries is newer than
// the line, or with "force".
//
// Each refresh reports when its agents and lines are done, also those it
// joined that an earlier refresh had queued. The jobs do not depend on
// anyone waiting for them.
//
// Each model call takes config.yaml's summaries section as it is right then.
// With the provider "none", a refresh is refused, and jobs that still wait
// make no call.

import {
  type AgentSummary,
  type ModelOptions,
  summarizeAgent,
  summarizeWorkspace,
} from "../ai/summary.ts";
import { readTranscript, type Transcript } from "../ai/transcript.ts";
import { onMachine } from "../conversation/query.ts";
import { readsTranscript } from "../conversation/read.ts";
import type { ClaimResult } from "../runner/meta.ts";
import type { Workspace } from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import type { AgentMeta, Outcome } from "../view/meta.ts";
import type { SummaryCall } from "../view/stats-summaries.ts";
import {
  buildView,
  DEFAULT_FILTERS,
  type Filters,
  tasksLine,
} from "../view/view.ts";
import { waitLine } from "../view/waits.ts";
import type { LogBuffer } from "./log-buffer.ts";
import type { MachineClient, Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import {
  type AgentView,
  activeWorker,
  lineKey,
  type Store,
  type StoredSummary,
  sameConversation,
  summaryKey,
} from "./state.ts";
import type { SummaryUsage } from "./summary-usage.ts";
import { readTeam } from "./team-refresh.ts";

export interface RefreshRequest {
  /** Only a manual single-agent refresh forces a call. Auto uses the machine lease. */
  scope: "all" | "workspace" | "agent" | "auto";
  /** Automatic batch during ongoing work. */
  periodic?: boolean;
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
    agent: RecordView,
    ssh: Target["ssh"],
    signal?: AbortSignal,
  ): Promise<Transcript>;
  summarizeAgent: typeof summarizeAgent;
  summarizeWorkspace: typeof summarizeWorkspace;
}

/** Reads a transcript's summary excerpt on its machine (directly for this machine, or via the excerpt query). */
export function readExcerpt(
  agent: Pick<RecordView, "id" | "status" | "conversation">,
  ssh: Target["ssh"],
  signal?: AbortSignal,
): Promise<Transcript> {
  const { conversation } = agent;
  return conversation && readsTranscript(agent)
    ? onMachine(
        ssh,
        "excerpt",
        { conversation },
        () => readTranscript(agent, null, signal),
        signal,
      )
    : readTranscript(agent, null, signal);
}

export const realClient: RefreshClient = {
  readTranscript: readExcerpt,
  summarizeAgent,
  summarizeWorkspace,
};

interface AgentJob {
  targetId: string;
  workspaceId: string;
  trigger: SummaryCall["trigger"];
  /** Call the model even when the summary is current. */
  force: boolean;
  done: Promise<void>;
}

/** A refresh that names a machine, workspace, or agent the page does not list. */
export class UnknownTarget extends Error {}

/** A refresh while config.yaml turns the summaries off. */
export class SummariesOff extends Error {}

export const SUMMARIES_OFF =
  "AI summaries are off: config.yaml sets summaries.provider to none";

/** config.yaml's summaries model as it is now, or null while it turns the summaries off. */
export function summaryModel(store: Store): ModelOptions | null {
  const { provider, model, effort, fast } = store.getConfig().summaries;
  return provider === "none"
    ? null
    : { program: provider, model, effort, fast };
}

export interface RefreshOptions {
  client: RefreshClient;
  usage?: SummaryUsage;
  concurrency: number;
  /** Machine clients for machine-side metadata persistence and summary leases. */
  machines: Map<string, MachineClient>;
  /** Unique lease owner ID for this dashboard instance. */
  owner?: string;
  /** Optional log buffer for summary job starts, finishes, and errors. */
  log?: LogBuffer | null;
}

export class Refresher {
  /** Agents that are queued or running, by summary key. */
  private readonly agentJobs = new Map<string, AgentJob>();
  /** Workspace lines with a job, by line key. */
  private readonly lineJobs = new Map<
    string,
    {
      again: boolean;
      force: boolean;
      trigger: SummaryCall["trigger"];
      done: Promise<void>;
    }
  >();
  private readonly abort = new AbortController();
  private readonly owner: string;
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly store: Store,
    private readonly targets: Target[],
    private readonly options: RefreshOptions,
  ) {
    this.owner = options.owner ?? crypto.randomUUID();
  }

  /**
   * Starts a refresh. Returns how many agents it queued for a check, and a
   * promise that resolves when its agents and workspace lines are done.
   */
  refresh(request: RefreshRequest): { queued: number; done: Promise<void> } {
    if (!this.model()) throw new SummariesOff(SUMMARIES_OFF);
    const { agents, workspaces } = this.plan(request);
    const force = request.force || request.scope === "agent";
    let queued = 0;
    const jobs: Promise<void>[] = [];
    for (const { target, view } of agents) {
      const key = summaryKey(target.id, view.record);
      const waiting = this.agentJobs.get(key);
      if (waiting) {
        waiting.force ||= force;
        jobs.push(waiting.done);
        continue;
      }
      this.store.setProgress(key, "queued");
      const job: AgentJob = {
        targetId: target.id,
        workspaceId: view.record.workspaceId,
        trigger:
          request.scope === "auto"
            ? request.periodic
              ? "periodic"
              : "auto"
            : "manual",
        force,
        done: Promise.resolve(),
      };
      this.agentJobs.set(key, job);
      job.done = this.runAgent(target, view.record.id, key, job);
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
    if (target && this.model())
      this.queueLine(target, workspaceId, false, "auto");
  }

  /**
   * Summarizes a closed agent from its transcript, under the label its
   * workspace had, and returns the summary and the agent's last activity.
   * The pane is gone, so without a transcript there is nothing to read.
   * It waits for a slot, as the jobs do.
   */
  async summarizeClosed(
    agent: RecordView,
    workspace: string,
    target: Target,
    request: AbortSignal,
  ): Promise<{ summary: StoredSummary; lastActivity: number | null }> {
    if (!this.model()) throw new SummariesOff(SUMMARIES_OFF);
    const { client } = this.options;
    const signal = AbortSignal.any([this.abort.signal, request]);
    const free = await this.slot();
    try {
      signal.throwIfAborted();
      const start = performance.now();
      const transcript = await client.readTranscript(agent, target.ssh, signal);
      const run = this.model();
      if (!run) throw new SummariesOff(SUMMARIES_OFF);
      if (!transcript.excerpt) throw new Error("found no transcript");
      const lastActivity = transcript.lastActivity
        ? Date.parse(transcript.lastActivity)
        : null;
      this.options.log?.info(
        "refresh",
        `Summarizing closed agent ${target.id}:${agent.id}`,
      );
      const summary = await client.summarizeAgent(
        {
          agent,
          workspace,
          text: transcript.excerpt,
          firstPrompt: transcript.firstPrompt,
          nameFiles: this.store.getConfig().openFiles,
          instructions: this.store.getConfig().summaries.prompt,
          // A closed agent's entry keeps the labels that it had.
          labels: [],
          ssh: target.ssh,
        },
        this.options.usage?.track(run, target.label, "closed", "manual") ?? run,
        signal,
      );
      const runMs = Math.round(performance.now() - start);
      this.options.log?.info(
        "refresh",
        `Summarized closed agent ${target.id}:${agent.id} in ${runMs} ms (${summary.status})`,
      );
      return {
        summary: {
          summary,
          ranAt: Date.now(),
          lastActivity,
          conversation: agent.conversation?.value ?? null,
          stateChangeSeq: agent.seq,
          effort: run.effort,
          runMs,
        },
        lastActivity,
      };
    } catch (err) {
      if (!signal.aborted) {
        this.options.log?.error(
          "refresh",
          `Closed summary failed for ${target.id}:${agent.id}: ${errorMessage(err)}`,
        );
      }
      throw err;
    } finally {
      free();
    }
  }

  /** Running and queued summary job counts, for /status. */
  counts(): {
    running: number;
    queued: number;
    agents: number;
    lines: number;
  } {
    return {
      running: this.running,
      queued: this.waiting.length,
      agents: this.agentJobs.size,
      lines: this.lineJobs.size,
    };
  }

  /** Aborts the running model calls and ends the refreshes. */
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
        const id = row.agent.record.workspaceId;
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
        if (view.record.workspaceId === id) agents.push({ target, view });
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
    const current = (first: RecordView | null) => {
      const view = store.agent(target.id, paneId);
      if (!view || summaryKey(target.id, view.record) !== key) return null;
      return !first || sameConversation(target.id, view.record, first)
        ? view
        : null;
    };
    const free = await this.slot();
    const machine = this.options.machines.get(target.id);
    let leaseHeld = false;
    try {
      if (!machine) throw new Error("no such machine");
      const first = current(null);
      if (signal.aborted || !first) return;
      store.setProgress(key, "running");
      const start = performance.now();
      const transcript = await client.readTranscript(
        first.record,
        target.ssh,
        signal,
      );
      if (transcript.lastActivity) {
        const time = Date.parse(transcript.lastActivity);
        store.addActivity(target.id, first.record, time);
      }
      const checked = current(first.record);
      if (!checked) return;
      if (!job.force && checked.summary && !checked.outdated) return;
      // Without a transcript, an agent gets no summary.
      const text = transcript.excerpt;
      if (!text) return;
      const view = current(first.record);
      if (!view || !this.model()) return;
      const agent = view.record;
      let progress: Outcome[] | undefined;
      // Coordinate with other dashboards via a machine-side lease for non-forced refreshes.
      if (!job.force) {
        const claimed = JSON.parse(
          await machine.run(
            ["agent", "meta", "claim"],
            JSON.stringify({
              kind: "agent",
              id: paneId,
              owner: this.owner,
              seq: first.record.seq,
              conversation: agent.conversation?.value ?? null,
              lastActivity: view.lastActivity,
            }),
          ),
        ) as ClaimResult;
        if (!claimed.ok) {
          if (claimed.reason === "current" && claimed.summary) {
            store.setSummary(key, claimed.summary);
          }
          return;
        }
        leaseHeld = true;
        progress = claimed.progress;
      }
      this.options.log?.info(
        "refresh",
        `Summarizing agent ${target.id}:${paneId}`,
      );
      const { input, digests, assigned } = await readTeam(
        view,
        transcript,
        store,
        this.targets,
        client,
        signal,
      );
      const run = this.model();
      if (signal.aborted || !current(first.record) || !run) return;
      const use = input?.workers.length
        ? "workers"
        : input?.roster.length
          ? "topics"
          : "agent";
      const answer = await client.summarizeAgent(
        {
          agent,
          workspace: this.workspaceLabel(target.id, agent.workspaceId),
          text,
          firstPrompt: transcript.firstPrompt,
          background: agent.runner.background,
          ...(input && { team: input }),
          workers:
            view.team?.filter((m) => m.active).map((m) => m.name) ??
            store
              .workers(target.id, agent.id)
              .filter(activeWorker)
              .map((w) => w.name ?? w.id),
          evidence: {
            previous: view.summary,
            progress,
            messages: transcript.sources ?? [],
            actions: view.observed?.actions ?? [],
            context: [
              tasksLine(view.tasks),
              ...(agent.runner.waits ?? []).map((w) => waitLine(w, Date.now())),
            ].filter((line) => line !== null),
          },
          nameFiles: store.getConfig().openFiles,
          instructions: store.getConfig().summaries.prompt,
          labels: store.labelChoices(key),
          ssh: target.ssh,
        },
        this.options.usage?.track(run, target.label, use, job.trigger) ?? run,
        signal,
      );
      const {
        milestone,
        team,
        teamTopics,
        teamMilestone,
        outcomes,
        ...summary
      } = answer;
      // The labels may have changed while the model ran: a rename, a removal, or
      // a switch in config.yaml. The summary keeps the labels that are still
      // a choice.
      const choices = store.labelChoices(key);
      const labels = (summary.labels ?? []).filter((l) => choices.includes(l));
      const runMs = Math.round(performance.now() - start);
      for (const digest of team ?? []) digests.set(digest.id, digest);
      const topics = { ...teamTopics, ...assigned };
      const stored: StoredSummary = {
        ...(Object.keys(topics).length && { teamTopics: topics }),
        ...(digests.size && { team: [...digests.values()] }),
        ...(teamMilestone && agent.conversation && { teamMilestone }),
        ...(outcomes?.length && agent.conversation && { outcomes }),
        summary: { ...summary, labels },
        ...(milestone && agent.conversation && { milestone }),
        ranAt: Date.now(),
        // What the agent had done when the summary ran.
        lastActivity: view.lastActivity,
        conversation: agent.conversation?.value ?? null,
        // The status count from before the read: the text may predate a
        // change during the read, so such a change leaves the summary outdated.
        stateChangeSeq: first.record.seq,
        effort: run.effort,
        runMs,
      };
      const meta = JSON.parse(
        await machine.run(
          ["agent", "meta", "set", paneId],
          JSON.stringify({
            action: "summary",
            summary: stored,
            ...(leaseHeld ? { owner: this.owner } : {}),
          }),
        ),
      ) as AgentMeta;
      leaseHeld = false;
      store.applyAgentMeta(target.id, paneId, meta);
      store.setError(key, null);
      this.options.log?.info(
        "refresh",
        `Summarized agent ${target.id}:${paneId} in ${runMs} ms (${summary.status})`,
      );
    } catch (err) {
      if (!signal.aborted) {
        const msg = errorMessage(err);
        store.setError(key, msg);
        this.options.log?.error(
          "refresh",
          `Summary failed for ${target.id}:${paneId}: ${msg}`,
        );
      }
    } finally {
      if (leaseHeld && machine) {
        void machine
          .run(
            ["agent", "meta", "release"],
            JSON.stringify({ kind: "agent", id: paneId, owner: this.owner }),
          )
          .catch(() => {});
      }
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
    trigger: SummaryCall["trigger"] = "manual",
  ): Promise<void> {
    const key = lineKey(target.id, workspaceId);
    const waiting = this.lineJobs.get(key);
    if (waiting) {
      waiting.again = true;
      waiting.force ||= force;
      if (!waiting.force || force) waiting.trigger = trigger;
      return waiting.done;
    }
    const job = { again: true, force, trigger, done: Promise.resolve() };
    this.lineJobs.set(key, job);
    job.done = this.runLine(target, workspaceId, key);
    return job.done;
  }

  private async runLine(target: Target, workspaceId: string, key: string) {
    const job = this.lineJobs.get(key);
    try {
      while (job?.again && !this.abort.signal.aborted) {
        job.again = false;
        const { force, trigger } = job;
        job.force = false;
        this.store.setProgress(key, "queued");
        await this.agentsDone(target.id, workspaceId);
        await this.writeLine(target, workspaceId, key, force, trigger);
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
    trigger: SummaryCall["trigger"],
  ) {
    const { store } = this;
    const { client } = this.options;
    const signal = this.abort.signal;
    const free = await this.slot();
    const machine = this.options.machines.get(target.id);
    let leaseHeld = false;
    try {
      if (!machine) throw new Error("no such machine");
      const run = this.model();
      if (signal.aborted || !run) return;
      // Collected with the slot in hand, and the line is stamped with this
      // time, so a summary that lands during the call counts as newer.
      const collectedAt = Date.now();
      const info = store.state().targets.find((t) => t.id === target.id);
      const line = info?.workspaces.find((w) => w.id === workspaceId)?.line;
      // A status set by hand stands in for the AI's.
      const summaries = (info?.agents ?? []).flatMap((a) =>
        a.record.workspaceId === workspaceId && a.summary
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
      const latestAgentRanAt = Math.max(...summaries.map((s) => s.ranAt));
      if (!force && line && latestAgentRanAt <= line.ranAt) {
        return;
      }
      if (!force) {
        const claimed = JSON.parse(
          await machine.run(
            ["agent", "meta", "claim"],
            JSON.stringify({
              kind: "workspace",
              id: workspaceId,
              owner: this.owner,
              latestAgentRanAt,
            }),
          ),
        ) as ClaimResult;
        if (!claimed.ok) {
          if (claimed.reason === "current" && claimed.line) {
            store.setLine(key, claimed.line);
          }
          return;
        }
        leaseHeld = true;
      }
      store.setProgress(key, "running");
      const start = performance.now();
      this.options.log?.info(
        "refresh",
        `Summarizing workspace ${target.id}:${workspaceId}`,
      );
      const text = await client.summarizeWorkspace(
        this.workspaceLabel(target.id, workspaceId),
        summaries.map((s): AgentSummary => s.summary),
        this.options.usage?.track(run, target.label, "workspace", trigger) ??
          run,
        signal,
      );
      const runMs = Math.round(performance.now() - start);
      const storedLine = {
        line: text,
        ranAt: collectedAt,
        effort: run.effort,
        runMs,
      };
      const ws = JSON.parse(
        await machine.run(
          ["agent", "meta", "line", workspaceId],
          JSON.stringify({
            line: storedLine,
            ...(leaseHeld ? { owner: this.owner } : {}),
          }),
        ),
      ) as Workspace;
      leaseHeld = false;
      store.applyWorkspaceMeta(target.id, ws);
      store.setError(key, null);
      this.options.log?.info(
        "refresh",
        `Summarized workspace ${target.id}:${workspaceId} in ${runMs} ms`,
      );
    } catch (err) {
      if (!signal.aborted) {
        const msg = errorMessage(err);
        store.setError(key, msg);
        this.options.log?.error(
          "refresh",
          `Workspace line failed for ${target.id}:${workspaceId}: ${msg}`,
        );
      }
    } finally {
      if (leaseHeld && machine) {
        void machine
          .run(
            ["agent", "meta", "release"],
            JSON.stringify({
              kind: "workspace",
              id: workspaceId,
              owner: this.owner,
            }),
          )
          .catch(() => {});
      }
      free();
    }
  }

  /** The summaries' model now, from config.yaml, or null while the summaries are off. */
  private model(): ModelOptions | null {
    return summaryModel(this.store);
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
