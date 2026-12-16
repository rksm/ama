// Keeps each agent's last activity up to date with its transcript: the time
// of its newest real message. The tracker reads the transcript when the
// store first shows an agent and after each change of its record's seq,
// not on every look of the watch, and reads only its end where it can
// (readLastActivity). Only when the transcript gives no time
// does such a change count, with the time the tracker saw it. A change of
// seq alone is no activity: a resume raises seq too. A grep of the
// transcript gives the model and effort that it names last
// (src/conversation/model.ts).
//
// The same reads give a Claude or Antigravity agent's task list and
// background tasks (src/conversation/tasks.ts). The status stays "working"
// through a whole turn, while the agent works through its tasks, so the
// tracker also reads the tasks of each working agent whose format has them
// every TASKS_POLL_MS. While an agent works, the tracker keeps the task lines
// of its last read, so that the next read greps only the transcript's new
// bytes (readTasks); it drops them once the agent stops working or leaves.
//
// An agent's seq counts the starts and ends of its turns and the changes of
// its requests. Another conversation, as after a switch, is another
// transcript, so it starts a read too. The record names the requests, the
// context, and the model and effort, which win over the transcript's
// (state.ts).
//
// It works from the store's changes, so it never sees hidden sub-agents.
//
// A machine whose feed runs derives these facts itself, with the same reads
// (src/runner/facts.ts), and records.ts gives them to the store, so the
// tracker reads nothing of the machines in `fed`. It reads only for a
// machine whose ama has no feed yet.

import { readLastActivity } from "../ai/transcript.ts";
import { type ModelSetting, readModel } from "../conversation/model.ts";
import { readTasks, type TaskLines } from "../conversation/read.ts";
import { TASK_AGENTS, type Tasks } from "../conversation/tasks.ts";
import { errorMessage } from "../shared/errors.ts";
import type { Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import { type Store, summaryKey } from "./state.ts";

// A local read takes about 25 ms; a remote one costs an SSH round trip.
const READS_AT_ONCE = 4;
/**
 * A poll greps only the bytes since the last read. The first read of a turn
 * greps the whole transcript, about 20 ms for one of 50 MB.
 */
const TASKS_POLL_MS = 10_000;

/**
 * `tasksOnly` for a poll of a working agent's tasks. `changedAt` is when the
 * tracker saw the agent session's status change, or null when the store
 * first showed it.
 */
type Job = {
  target: Target;
  agent: RecordView;
  tasksOnly: boolean;
  changedAt: number | null;
};

/** Starts tracking. Returns the function that stops it. */
export function trackActivity(
  store: Store,
  targets: Target[],
  /** The machines whose feed derives the facts, of which the tracker reads nothing. */
  fed: ReadonlySet<string>,
  read: (
    agent: RecordView,
    ssh: Target["ssh"],
  ) => Promise<string | null> = readLastActivity,
  tasks: (
    agent: RecordView,
    ssh: Target["ssh"],
    kept?: TaskLines,
  ) => Promise<{ tasks: Tasks; kept: TaskLines } | null> = readTasks,
  model: (
    agent: RecordView,
    ssh: Target["ssh"],
  ) => Promise<ModelSetting> = readModel,
  pollMs = TASKS_POLL_MS,
): () => void {
  /** The key, conversation, and status count of each agent at its last read. */
  const seen = new Map<
    string,
    { session: string; conversation: string | null; seq: number }
  >();
  const queue: Job[] = [];
  let reading = 0;
  /** The agents whose task poll waits or runs, so a slow read does not pile up polls. */
  const polling = new Set<string>();
  /** The task lines of each working agent's last read. */
  const taskLines = new Map<string, TaskLines>();

  async function update({
    target,
    agent,
    tasksOnly,
    changedAt,
  }: Job): Promise<void> {
    if (!tasksOnly) {
      const [lastActivity, setting] = await Promise.all([
        read(agent, target.ssh),
        model(agent, target.ssh),
      ]);
      const time = lastActivity ? Date.parse(lastActivity) : changedAt;
      if (time !== null) store.addActivity(target.id, agent, time);
      store.setModel(target.id, agent, setting);
    }
    // A read takes the agent's lines, so after a failed one the next read
    // starts over.
    const pane = `${target.id} ${agent.id}`;
    const kept = taskLines.get(pane);
    taskLines.delete(pane);
    const found = await tasks(agent, target.ssh, kept);
    if (found && store.agent(target.id, agent.id)?.record.status === "working")
      taskLines.set(pane, found.kept);
    store.setTasks(target.id, agent, found?.tasks ?? null);
  }

  function finish(job: Job): void {
    if (job.tasksOnly) polling.delete(`${job.target.id} ${job.agent.id}`);
  }

  function pump(): void {
    while (reading < READS_AT_ONCE) {
      const job = queue.shift();
      if (!job) return;
      // The agent may have left, or been hidden, or its machine's feed may
      // have started, while its read waited.
      const now = store.agent(job.target.id, job.agent.id);
      const key = summaryKey(job.target.id, job.agent);
      if (
        !now ||
        summaryKey(job.target.id, now.record) !== key ||
        fed.has(job.target.id)
      ) {
        finish(job);
        continue;
      }
      reading++;
      update(job)
        .catch((err) =>
          console.error(
            `reading the transcript of ${job.agent.id} on ${job.target.label} failed: ${errorMessage(err)}`,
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
    const target = targets.find((t) => t.id === change.target);
    if (!target || fed.has(target.id)) return;
    for (const pane of change.remove) {
      seen.delete(`${target.id} ${pane}`);
      taskLines.delete(`${target.id} ${pane}`);
    }
    for (const { record } of change.upsert) {
      const pane = `${target.id} ${record.id}`;
      const session = summaryKey(target.id, record);
      const conversation = record.conversation?.value ?? null;
      const seq = record.seq;
      const old = seen.get(pane);
      const same =
        old?.session === session && old.conversation === conversation;
      if (same && old.seq === seq) continue;
      seen.set(pane, { session, conversation, seq });
      queue.push({
        target,
        agent: record,
        tasksOnly: false,
        changedAt: same ? Date.now() : null,
      });
    }
    pump();
  });
  const timer = setInterval(() => {
    for (const info of store.state().targets) {
      const target = targets.find((t) => t.id === info.id);
      if (!target || info.status !== "online" || fed.has(target.id)) continue;
      for (const { record } of info.agents) {
        const pane = `${target.id} ${record.id}`;
        if (
          record.status !== "working" ||
          !TASK_AGENTS.includes(record.conversation?.agent ?? "") ||
          polling.has(pane)
        ) {
          continue;
        }
        polling.add(pane);
        queue.push({ target, agent: record, tasksOnly: true, changedAt: null });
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
