// Keeps each agent's last activity up to date with its transcript: the time
// of its newest real message. The tracker reads the transcript when the
// store first shows an agent and after each status change, not on every
// poll. Only when the transcript gives no time does a status change count,
// with the time the tracker saw it. A status change alone is no activity: a
// Herdr restart resets every agent's status count and detects each restored
// agent anew, and a mark unread changes the status too. The same read says
// how full the agent's context is, and a grep of the transcript gives the
// model and effort that it names last (src/conversation/model.ts).
//
// Herdr says only that an agent is blocked, not what it waits on. So for a
// blocked agent, the tracker also reads the question it waits on: a choice
// question at the end of its transcript, or else a dialog on its screen,
// such as a permission prompt (waitingQuestion in answer.ts). The store
// drops the question once the agent's status changes. Claude can write a
// question's call to its transcript after Herdr reports the agent blocked,
// so a read without a question runs once more, QUESTION_RETRY_MS later.
//
// The same reads give a Claude agent's task list and background tasks
// (src/conversation/tasks.ts). Herdr's status stays "working" through a
// whole turn, while the agent works through its tasks, so the tracker also
// reads the tasks of each working Claude agent every TASKS_POLL_MS.
//
// A runner's agent has no screen and no Herdr status: its seq counts the
// changes of its activity and requests, and its record names the requests,
// the context, and the model and effort, which win over the transcript's
// (state.ts). So the tracker reads only the transcript for it.
//
// It works from the store's changes, so it never sees hidden sub-agents.

import { readTranscript, type Transcript } from "../ai/transcript.ts";
import { type ModelSetting, readModel } from "../conversation/model.ts";
import type { PendingQuestion } from "../conversation/question.ts";
import { readTasks } from "../conversation/read.ts";
import type { Tasks } from "../conversation/tasks.ts";
import { errorMessage, type HerdrAgent, type Target } from "../herdr/client.ts";
import { waitingQuestion } from "./answer.ts";
import { type Store, summaryKey } from "./state.ts";

// A local read takes about 25 ms; a remote one costs an SSH round trip.
const READS_AT_ONCE = 4;
/** A grep of the whole transcript takes about 20 ms for one of 50 MB. */
const TASKS_POLL_MS = 10_000;
/**
 * On 2026-11-13, Claude wrote a question's call about 0.9 s after it made
 * the call, together with the result of a Bash call next to it.
 */
const QUESTION_RETRY_MS = 3_000;

/**
 * `tasksOnly` for a poll of a working agent's tasks. `changedAt` is when the
 * tracker saw the agent session's status change, or null when the store
 * first showed it.
 */
type Job = {
  target: Target;
  agent: HerdrAgent;
  tasksOnly: boolean;
  changedAt: number | null;
};

/** Starts tracking. Returns the function that stops it. */
export function trackActivity(
  store: Store,
  targets: Target[],
  read: (
    agent: HerdrAgent,
    ssh: Target["ssh"],
  ) => Promise<Transcript> = readTranscript,
  ask: (
    agent: HerdrAgent,
    target: Target,
  ) => Promise<PendingQuestion | null> = waitingQuestion,
  tasks: (
    agent: HerdrAgent,
    ssh: Target["ssh"],
  ) => Promise<Tasks | null> = readTasks,
  model: (
    agent: HerdrAgent,
    ssh: Target["ssh"],
  ) => Promise<ModelSetting> = readModel,
  pollMs = TASKS_POLL_MS,
  retryMs = QUESTION_RETRY_MS,
): () => void {
  const byId = new Map(targets.map((t) => [t.id, t]));
  /** The agent session and status count each pane had at its last read. */
  const seen = new Map<string, { session: string; seq: number }>();
  const queue: Job[] = [];
  let reading = 0;
  /** The panes whose task poll waits or runs, so a slow read does not pile up polls. */
  const polling = new Set<string>();
  /** The waiting second reads of a question. */
  const retries = new Set<Timer>();

  /**
   * Reads the question once more, outside the queue: it is one read. The
   * store drops the answer when the agent's status changed meanwhile.
   */
  function askAgain(agent: HerdrAgent, target: Target): void {
    const timer = setTimeout(() => {
      retries.delete(timer);
      ask(agent, target)
        .then((question) => {
          if (question) store.setQuestion(target.id, agent, question);
        })
        .catch((err) =>
          console.error(
            `reading the question of ${agent.pane_id} on ${target.label} failed: ${errorMessage(err)}`,
          ),
        );
    }, retryMs);
    retries.add(timer);
  }

  async function update({
    target,
    agent,
    tasksOnly,
    changedAt,
  }: Job): Promise<void> {
    if (!tasksOnly) {
      const [{ lastActivity, context }, setting] = await Promise.all([
        read(agent, target.ssh),
        model(agent, target.ssh),
      ]);
      const time = lastActivity ? Date.parse(lastActivity) : changedAt;
      if (time !== null) store.addActivity(target.id, agent, time);
      store.setModelUse(target.id, agent, context, setting);
      // A runner's record holds its requests, so its screen stays unread.
      if (agent.agent_status === "blocked" && !agent.runner) {
        const question = await ask(agent, target);
        store.setQuestion(target.id, agent, question);
        if (!question) askAgain(agent, target);
      }
    }
    store.setTasks(target.id, agent, await tasks(agent, target.ssh));
  }

  function finish(job: Job): void {
    if (job.tasksOnly) polling.delete(`${job.target.id} ${job.agent.pane_id}`);
  }

  function pump(): void {
    while (reading < READS_AT_ONCE) {
      const job = queue.shift();
      if (!job) return;
      // The agent may have left, or been hidden, while its read waited.
      const now = store.agent(job.target.id, job.agent.pane_id);
      const key = summaryKey(job.target.id, job.agent);
      if (!now || summaryKey(job.target.id, now.herdr) !== key) {
        finish(job);
        continue;
      }
      reading++;
      update(job)
        .catch((err) =>
          console.error(
            `reading the transcript of ${job.agent.pane_id} on ${job.target.label} failed: ${errorMessage(err)}`,
          ),
        )
        .finally(() => {
          finish(job);
          reading--;
          pump();
        });
    }
  }

  const unlisten = store.listen((change) => {
    if (change.type !== "agents") return;
    const target = byId.get(change.target);
    if (!target) return;
    for (const pane of change.remove) seen.delete(`${target.id} ${pane}`);
    for (const { herdr } of change.upsert) {
      const pane = `${target.id} ${herdr.pane_id}`;
      const session = summaryKey(target.id, herdr);
      const seq = herdr.state_change_seq;
      const old = seen.get(pane);
      if (old?.session === session && old.seq === seq) continue;
      seen.set(pane, { session, seq });
      queue.push({
        target,
        agent: herdr,
        tasksOnly: false,
        changedAt: old?.session === session ? Date.now() : null,
      });
    }
    pump();
  });
  const timer = setInterval(() => {
    for (const info of store.state().targets) {
      const target = byId.get(info.id);
      if (!target || info.status !== "online") continue;
      for (const { herdr } of info.agents) {
        const pane = `${target.id} ${herdr.pane_id}`;
        if (
          herdr.agent_status !== "working" ||
          herdr.agent_session?.agent !== "claude" ||
          polling.has(pane)
        ) {
          continue;
        }
        polling.add(pane);
        queue.push({ target, agent: herdr, tasksOnly: true, changedAt: null });
      }
    }
    pump();
  }, pollMs);
  return () => {
    unlisten();
    clearInterval(timer);
    for (const retry of retries) clearTimeout(retry);
    queue.length = 0;
  };
}
