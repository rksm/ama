// Automatic summaries. While the page's "Auto summaries" switch is on, an
// agent gets a summary when it starts or ends a turn: when Herdr's status
// changes from idle or done to working or blocked (a new prompt), or back
// (the turn ended). The summary waits AGENT_MS after the first such change,
// so that the transcript catches up, and the changes in that time join it.
// While a summary job of the agent runs, it waits another AGENT_MS.
// A workspace's line waits until no automatic summary of its agents has
// started for LINE_MS, since a line costs about as much as a summary.
//
// All Codex work goes through the refresher, like a click on an agent's
// Refresh button. It works from the store's changes, so it never sees hidden
// sub-agents.

import type { AgentStatus } from "../herdr/client.ts";
import type { Refresher } from "./refresh.ts";
import type { Store } from "./state.ts";

export const AGENT_MS = 30_000;
export const LINE_MS = 5 * 60_000;

/** Whether a Herdr status means a running turn or waiting for input. Unknown means neither. */
const PHASE: Record<AgentStatus, "turn" | "waiting" | null> = {
  working: "turn",
  blocked: "turn",
  idle: "waiting",
  done: "waiting",
  unknown: null,
};

/** Starts the automatic summaries. Returns the function that stops them. */
export function startAutoSummaries(
  store: Store,
  refresher: Pick<Refresher, "refresh" | "refreshLine">,
): () => void {
  /** Each agent's last known phase, by "<target> <pane>". */
  const phases = new Map<string, "turn" | "waiting">();
  /** The waiting summaries, by "<target> <pane>", and lines, by "<target> <workspace>". */
  const agentTimers = new Map<string, Timer>();
  const lineTimers = new Map<string, Timer>();

  function cancel(): void {
    for (const timer of [...agentTimers.values(), ...lineTimers.values()])
      clearTimeout(timer);
    agentTimers.clear();
    lineTimers.clear();
  }

  /** Summarizes the agent AGENT_MS from now, unless a summary already waits. */
  function schedule(targetId: string, paneId: string): void {
    const key = `${targetId} ${paneId}`;
    if (agentTimers.has(key)) return;
    agentTimers.set(
      key,
      setTimeout(() => summarize(targetId, paneId), AGENT_MS),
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
    } catch {
      return; // config.yaml turns the summaries off.
    }
    const workspaceId = view.herdr.workspace_id;
    const line = `${targetId} ${workspaceId}`;
    clearTimeout(lineTimers.get(line));
    lineTimers.set(
      line,
      setTimeout(() => {
        lineTimers.delete(line);
        refresher.refreshLine(targetId, workspaceId);
      }, LINE_MS),
    );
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
    for (const { herdr } of change.upsert) {
      const key = `${change.target} ${herdr.pane_id}`;
      const phase = PHASE[herdr.agent_status];
      const before = phases.get(key);
      if (phase) phases.set(key, phase);
      if (!phase || !before || phase === before) continue;
      if (store.getSettings().autoSummaries)
        schedule(change.target, herdr.pane_id);
    }
  });
  return () => {
    unlisten();
    cancel();
  };
}
