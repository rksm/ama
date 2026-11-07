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
// It works from the store's changes, so it never sees hidden sub-agents.

import { readTranscript, type Transcript } from "../ai/transcript.ts";
import type { PendingQuestion } from "../conversation/question.ts";
import { errorMessage, type HerdrAgent, type Target } from "../herdr/client.ts";
import { waitingQuestion } from "./answer.ts";
import { type Store, summaryKey } from "./state.ts";

// A local read takes about 25 ms; a remote one costs an SSH round trip.
const READS_AT_ONCE = 4;

type Job = { target: Target; agent: HerdrAgent };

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
): () => void {
  const byId = new Map(targets.map((t) => [t.id, t]));
  /** The agent session and status count each pane had at its last read. */
  const seen = new Map<string, string>();
  const queue: Job[] = [];
  let reading = 0;

  async function update({ target, agent }: Job): Promise<void> {
    const { lastActivity, context } = await read(agent, target.ssh);
    if (lastActivity) {
      store.addActivity(target.id, agent, Date.parse(lastActivity));
    }
    store.setContext(target.id, agent, context);
    if (agent.agent_status === "blocked") {
      store.setQuestion(target.id, agent, await ask(agent, target));
    }
  }

  function pump(): void {
    while (reading < READS_AT_ONCE) {
      const job = queue.shift();
      if (!job) return;
      // The agent may have left, or been hidden, while its read waited.
      const now = store.agent(job.target.id, job.agent.pane_id);
      const key = summaryKey(job.target.id, job.agent);
      if (!now || summaryKey(job.target.id, now.herdr) !== key) continue;
      reading++;
      update(job)
        .catch((err) =>
          console.error(
            `reading the transcript of ${job.agent.pane_id} on ${job.target.label} failed: ${errorMessage(err)}`,
          ),
        )
        .finally(() => {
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
      queue.push({ target, agent: herdr });
    }
    pump();
  });
  return () => {
    unlisten();
    queue.length = 0;
  };
}
