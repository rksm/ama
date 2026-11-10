// Keeps each agent's last activity up to date with its transcript: the time
// of its newest real message. The tracker reads the transcript when the
// store first shows an agent and after each status change, not on every
// poll. The store itself records the time of each status change. The same
// read says how full the agent's context is.
//
// Herdr says only that an agent is blocked, not what it waits on. So for a
// blocked agent, the tracker also reads the question it waits on: a choice
// question at the end of its transcript, or else a dialog on its screen,
// such as a permission prompt (waitingQuestion in answer.ts). The store
// drops the question once the agent's status changes.
//
// The same reads give a Claude agent's task list and background tasks
// (src/conversation/tasks.ts). Herdr's status stays "working" through a
// whole turn, while the agent works through its tasks, so the tracker also
// reads the tasks of each working Claude agent every TASKS_POLL_MS.
//
// It works from the store's changes, so it never sees hidden sub-agents.

import { readTranscript, type Transcript } from "../ai/transcript.ts";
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

/** `tasksOnly` for a poll of a working agent's tasks. */
type Job = { target: Target; agent: HerdrAgent; tasksOnly: boolean };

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
  pollMs = TASKS_POLL_MS,
): () => void {
  const byId = new Map(targets.map((t) => [t.id, t]));
  /** The agent session and status count each pane had at its last read. */
  const seen = new Map<string, string>();
  const queue: Job[] = [];
  let reading = 0;
  /** The panes whose task poll waits or runs, so a slow read does not pile up polls. */
  const polling = new Set<string>();

  async function update({ target, agent, tasksOnly }: Job): Promise<void> {
    if (!tasksOnly) {
      const { lastActivity, context } = await read(agent, target.ssh);
      if (lastActivity) {
        store.addActivity(target.id, agent, Date.parse(lastActivity));
      }
      store.setContext(target.id, agent, context);
      if (agent.agent_status === "blocked") {
        store.setQuestion(target.id, agent, await ask(agent, target));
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
      const state = `${summaryKey(target.id, herdr)} ${herdr.state_change_seq}`;
      if (seen.get(pane) === state) continue;
      seen.set(pane, state);
      queue.push({ target, agent: herdr, tasksOnly: false });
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
        queue.push({ target, agent: herdr, tasksOnly: true });
      }
    }
    pump();
  }, pollMs);
  return () => {
    unlisten();
    clearInterval(timer);
    queue.length = 0;
  };
}
