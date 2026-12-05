// Automatic summaries. While the page's "Auto summaries" switch is on, an
// agent gets a summary when it starts or ends a turn: when the agent's state
// changes from idle to working or blocked (a new prompt), or back (the turn
// ended). The summary waits a delay after the first such change,
// so that the transcript catches up, and the changes in that time join it.
// While a summary job of the agent runs, it waits another delay. A
// workspace's line waits for a quiet spell without an automatic summary of
// its agents, since a line costs about as much as a summary. So that a busy
// workspace gets its line too, the wait has a limit, counted from the first
// summary that the line waits for. config.yaml's auto-summaries section sets
// the three times, and each wait takes them as they are when it starts.
//
// The timers live in memory, so a restart of the server drops them. So an
// agent that the server sees for the first time gets a summary too when its
// summary is outdated: the new server catches up on the turns that ended
// while it was down, and on those whose summary the restart dropped.
//
// All Codex work goes through the refresher, like an agent's refresh with
// the page's r key. It works from the store's changes, so it never sees hidden
// sub-agents.

import { isClippy } from "../view/view.ts";
import type { LogBuffer } from "./log-buffer.ts";
import type { AgentStatus } from "./records.ts";
import type { Refresher } from "./refresh.ts";
import type { Store } from "./state.ts";

/**
 * Whether a state means a running turn or waiting for input.
 * lessismore: a turn that starts and ends between two looks of the
 * machine's watch, twice a second, shows no change and gets no summary.
 * Revisit when Robert sees a finished agent without a summary of its last
 * turn.
 */
const PHASE: Record<AgentStatus, "turn" | "waiting"> = {
  working: "turn",
  blocked: "turn",
  idle: "waiting",
};

/** Starts the automatic summaries. Returns the function that stops them. */
export function startAutoSummaries(
  store: Store,
  refresher: Pick<Refresher, "refresh" | "refreshLine">,
  log?: LogBuffer | null,
): () => void {
  /** Each agent's last known phase, by "<target> <pane>". */
  const phases = new Map<string, "turn" | "waiting">();
  /** The waiting summaries, by "<target> <pane>". */
  const agentTimers = new Map<string, Timer>();
  /** The waiting lines, by "<target> <workspace>", with the start of their wait. */
  const lines = new Map<string, { timer: Timer; since: number }>();

  function cancel(): void {
    for (const timer of agentTimers.values()) clearTimeout(timer);
    for (const { timer } of lines.values()) clearTimeout(timer);
    agentTimers.clear();
    lines.clear();
  }

  /** Summarizes the agent after the delay, unless a summary already waits. */
  function schedule(targetId: string, paneId: string): void {
    // Clippy gets no summary (CLIPPY.org).
    if (isClippy(store.clippy(), targetId, paneId)) return;
    const key = `${targetId} ${paneId}`;
    if (agentTimers.has(key)) return;
    const { delay } = store.getConfig().autoSummaries;
    agentTimers.set(
      key,
      setTimeout(() => summarize(targetId, paneId), delay * 1000),
    );
  }

  function summarize(targetId: string, paneId: string): void {
    agentTimers.delete(`${targetId} ${paneId}`);
    const view = store.agent(targetId, paneId);
    // A Refresh click may have summarized the agent in the meantime.
    if (!view || (view.summary && !view.outdated)) return;
    // A job that runs may have read the transcript before the change. This
    // request would join it and be lost, so it waits for the job to end.
    if (view.progress === "running") {
      schedule(targetId, paneId);
      return;
    }
    try {
      refresher.refresh({
        scope: "agent",
        machine: targetId,
        paneId,
        force: false,
      });
      log?.info("auto", `Auto-summary queued for ${targetId}:${paneId}`);
    } catch {
      return; // config.yaml turns the summaries off.
    }
    // Each summary starts the line's quiet spell again, up to the line's last moment.
    const workspaceId = view.record.workspaceId;
    const key = `${targetId} ${workspaceId}`;
    const waiting = lines.get(key);
    clearTimeout(waiting?.timer);
    const since = waiting?.since ?? performance.now();
    const { lineQuiet, lineMax } = store.getConfig().autoSummaries;
    const timer = setTimeout(
      () => {
        lines.delete(key);
        log?.info(
          "auto",
          `Auto workspace line queued for ${targetId}:${workspaceId}`,
        );
        refresher.refreshLine(targetId, workspaceId);
      },
      Math.min(lineQuiet * 1000, since + lineMax * 1000 - performance.now()),
    );
    lines.set(key, { timer, since });
  }

  const unlisten = store.listen((change) => {
    if (change.type === "settings" && !change.autoSummaries) cancel();
    if (change.type !== "agents") return;
    for (const pane of change.remove) {
      const key = `${change.target} ${pane}`;
      phases.delete(key);
      clearTimeout(agentTimers.get(key));
      agentTimers.delete(key);
    }
    for (const { record, outdated } of change.upsert) {
      const key = `${change.target} ${record.id}`;
      const phase = PHASE[record.status];
      const before = phases.get(key);
      phases.set(key, phase);
      const changed = before && phase !== before;
      const first = !before && outdated;
      if ((changed || first) && store.getSettings().autoSummaries)
        schedule(change.target, record.id);
    }
  });
  return () => {
    unlisten();
    cancel();
  };
}
