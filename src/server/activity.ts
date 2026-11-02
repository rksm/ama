// Keeps each agent's last activity up to date with its transcript: the time
// of its newest real message. The tracker reads the transcript when the
// store first shows an agent and after each status change, not on every
// poll. The store itself records the time of each status change.
//
// It works from the store's changes, so it never sees hidden sub-agents.

import { readTranscript, type Transcript } from "../ai/transcript.ts";
import { errorMessage, type HerdrAgent, type Target } from "../herdr/client.ts";
import { type Store, summaryKey } from "./state.ts";

// A local read takes about 25 ms; a remote one costs an SSH round trip.
const READS_AT_ONCE = 4;

/** Starts tracking. Returns the function that stops it. */
export function trackActivity(
  store: Store,
  targets: Target[],
  read: (
    agent: HerdrAgent,
    ssh: Target["ssh"],
  ) => Promise<Transcript> = readTranscript,
): () => void {
  const byId = new Map(targets.map((t) => [t.id, t]));
  /** The agent session and status count each pane had at its last read. */
  const seen = new Map<string, string>();
  const queue: { target: Target; agent: HerdrAgent }[] = [];
  let reading = 0;

  function pump(): void {
    while (reading < READS_AT_ONCE) {
      const job = queue.shift();
      if (!job) return;
      reading++;
      read(job.agent, job.target.ssh)
        .then(({ lastActivity }) => {
          if (lastActivity) {
            store.addActivity(
              job.target.id,
              job.agent,
              Date.parse(lastActivity),
            );
          }
        })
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

  return store.listen((change) => {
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
}
