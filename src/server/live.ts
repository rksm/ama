// Keeps the store in sync with one Herdr target.
//
// Each connection follows Herdr's recipe for a local cache: subscribe first,
// wait until the subscription starts, then load a snapshot. Events only mark
// the cache stale; they never patch it. One loop makes every read, one at a
// time, so a slow snapshot and a poll never race:
//
// - after an event: reload the snapshot
// - otherwise, every `pollMs`: poll `agent.list` for status changes
//
// When anything fails or the subscription ends (for example with
// `events_lost`), the loop drops the connection, waits, and starts over. The
// target shows as offline only when a connection attempt fails.

import {
  errorMessage,
  type HerdrAgent,
  type Snapshot,
  type Subscription,
  type Target,
} from "../herdr/client.ts";
import type { Store } from "./state.ts";

/** Structure changes. Agent status changes come from polling: Herdr offers them only per pane, at a high CPU cost. */
export const STRUCTURE_EVENTS = [
  "workspace.created",
  "workspace.updated",
  "workspace.renamed",
  "workspace.moved",
  "workspace.reordered",
  "workspace.closed",
  "tab.created",
  "tab.closed",
  "tab.renamed", // a rename can move an agent in or out of the sub-agents
  "tab.moved",
  "pane.created",
  "pane.closed",
  "pane.updated",
  "pane.moved",
  "pane.exited",
  "pane.agent_detected",
];

/** The Herdr calls the loop makes. Tests pass a fake. */
export interface HerdrClient {
  snapshot(target: Target): Promise<Snapshot>;
  listAgents(target: Target): Promise<HerdrAgent[]>;
  subscribe(
    target: Target,
    types: string[],
    onEvent: () => void,
  ): Promise<Subscription>;
}

export interface FollowOptions {
  pollMs: number;
  /** The first retry delay. It doubles with each failed attempt, up to `MAX_RETRY_MS`. */
  retryMs: number;
}

const MAX_RETRY_MS = 60_000;

export function follow(
  target: Target,
  store: Store,
  client: HerdrClient,
  options: FollowOptions,
): { stop(): void } {
  let isStopped = false;
  let subscription: Subscription | undefined;
  let reachedOnline = false;
  let wake = () => {};

  /** Waits `ms`, or less when `wake()` runs: on an event, when the subscription ends, or on `stop()`. */
  function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async function connectAndSync(): Promise<string> {
    let stale = true;
    subscription = await client.subscribe(target, STRUCTURE_EVENTS, () => {
      stale = true;
      wake();
    });
    let reason: string | undefined;
    subscription.ended.then((r) => {
      reason = r;
      wake();
    });

    // Deadlines use performance.now(): unlike Date.now(), a clock change does not move it.
    let nextPoll = 0;
    while (reason === undefined && !isStopped) {
      if (stale) {
        stale = false;
        store.applySnapshot(target.id, await client.snapshot(target));
        store.setStatus(target.id, "online");
        reachedOnline = true;
        nextPoll = performance.now() + options.pollMs;
      } else if (performance.now() >= nextPoll) {
        store.applyAgents(target.id, await client.listAgents(target));
        nextPoll = performance.now() + options.pollMs;
      }
      // An event, the end, or stop() during the reads above has no pause to wake, so check before pausing.
      if (!stale && reason === undefined && !isStopped) {
        await pause(Math.max(0, nextPoll - performance.now()));
      }
    }
    return reason ?? "stopped";
  }

  async function run(): Promise<void> {
    let failures = 0;
    while (!isStopped) {
      let reason: string;
      reachedOnline = false;
      try {
        reason = await connectAndSync();
      } catch (err) {
        reason = errorMessage(err);
      } finally {
        subscription?.close();
        subscription = undefined;
      }
      if (isStopped) return;
      // A connection that got online starts the backoff over. The page shows
      // it as reconnecting, not as an outage, since a dropped subscription or
      // `events_lost` usually recovers at once.
      failures = reachedOnline ? 1 : failures + 1;
      const delay = Math.min(
        options.retryMs * 2 ** (failures - 1),
        MAX_RETRY_MS,
      );
      const status = reachedOnline ? "connecting" : "offline";
      store.setStatus(target.id, status, reason, Date.now() + delay);
      // The subscription that just closed may still call wake() when it ends.
      const retryAt = performance.now() + delay;
      while (!isStopped && performance.now() < retryAt) {
        await pause(retryAt - performance.now());
      }
    }
  }

  run();
  return {
    stop() {
      isStopped = true;
      subscription?.close();
      wake();
    },
  };
}
