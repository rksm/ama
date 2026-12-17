// Automatic summaries. Prompt and completion events wait a short delay so
// that the transcript can catch up. During long turns and bursts of worker
// reports we batch new evidence for up to fifteen minutes instead. A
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

import { hasOngoingWork, isClippy, isWorking } from "../view/view.ts";
import type { LogBuffer } from "./log-buffer.ts";
import type { Refresher } from "./refresh.ts";
import type { AgentView, Store } from "./state.ts";

const INTERVAL = 15 * 60_000;

/** A scheduled wait pauses the lead's heartbeat. Its workers can still report
 * independently. Only new evidence from them permits a batch during the wait. */
function waiting(view: AgentView) {
  if (!view.record.runner.waits?.some((wait) => !wait.fired)) return false;
  const since = view.summary?.lastActivity ?? view.summary?.ranAt ?? 0;
  return !view.team?.some((m) => m.state !== "State unknown" && m.at > since);
}

function periodic(view: AgentView) {
  return (isWorking(view) || hasOngoingWork(view)) && !waiting(view);
}

/** Starts the automatic summaries. Returns the function that stops them. */
export function startAutoSummaries(
  store: Store,
  refresher: Pick<Refresher, "refresh" | "refreshLine">,
  log?: LogBuffer | null,
): () => void {
  const started = Date.now();
  const previous = new Map<string, AgentView>();
  /** The waiting summaries, by "<target> <pane>". */
  const agentTimers = new Map<string, { timer: Timer; batch: boolean }>();
  /** The waiting lines, by "<target> <workspace>", with the start of their wait. */
  const lines = new Map<string, { timer: Timer; since: number }>();

  function cancel(): void {
    for (const { timer } of agentTimers.values()) clearTimeout(timer);
    for (const { timer } of lines.values()) clearTimeout(timer);
    agentTimers.clear();
    lines.clear();
  }

  // An immediate refresh can bring a periodic one forward. More activity
  // never puts off a pending refresh.
  function schedule(targetId: string, paneId: string, batch = false): void {
    if (isClippy(store.clippy(), targetId, paneId)) return;
    const key = `${targetId} ${paneId}`;
    const waiting = agentTimers.get(key);
    const now = Date.now();
    const last = store.agent(targetId, paneId)?.summary?.ranAt;
    const delay = store.getConfig().autoSummaries.delay * 1000;
    const due = batch ? Math.max(now, (last ?? now) + INTERVAL) : now + delay;
    if (waiting && (!waiting.batch || batch)) return;
    clearTimeout(waiting?.timer);
    const timer = setTimeout(
      () => summarize(targetId, paneId, batch),
      due - now,
    );
    agentTimers.set(key, { timer, batch });
  }

  function summarize(targetId: string, paneId: string, batch: boolean): void {
    agentTimers.delete(`${targetId} ${paneId}`);
    const view = store.agent(targetId, paneId);
    if (!view || (view.summary && !view.outdated)) return;
    if (
      !store
        .state()
        .targets.some((t) => t.id === targetId && t.status === "online")
    )
      return;
    const prompt = view.observed?.lastPrompt;
    const worker =
      prompt?.origin === "worker" &&
      prompt.at > (view.summary?.lastActivity ?? 0);
    // The prompt origin usually arrives with the facts after the turn
    // starts. Decide whether to batch at the end of the short delay.
    if (batch && !periodic(view)) return;
    if (batch && view.summary && Date.now() < view.summary.ranAt + INTERVAL) {
      schedule(targetId, paneId, true);
      return;
    }
    if (
      !batch &&
      worker &&
      view.summary &&
      (isWorking(view) || hasOngoingWork(view))
    ) {
      if (periodic(view)) schedule(targetId, paneId, true);
      return;
    }
    // A job that runs may have read the transcript before the change. This
    // request would join it and be lost, so it waits for the job to end.
    if (view.progress === "running") {
      schedule(targetId, paneId);
      return;
    }
    try {
      refresher.refresh({
        scope: "auto",
        periodic: batch,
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
      previous.delete(key);
      clearTimeout(agentTimers.get(key)?.timer);
      agentTimers.delete(key);
    }
    for (const view of change.upsert) {
      const { record, observed } = view;
      const key = `${change.target} ${record.id}`;
      const before = previous.get(key);
      previous.set(key, view);
      if (!store.getSettings().autoSummaries) continue;
      const prompt = observed?.lastPrompt;
      const reply =
        prompt?.origin === "user" &&
        prompt.at >
          (before?.observed?.lastPrompt?.at ?? before?.lastActivity ?? 0) &&
        prompt.at > (view.summary?.lastActivity ?? view.summary?.ranAt ?? 0);
      const turn =
        before &&
        ((record.status === "idle") !== (before.record.status === "idle") ||
          record.runner.turns > before.record.runner.turns);
      // A linked worker can report without prompting the lead or changing
      // its active count. Ignore old reports arriving with initial snapshots.
      const report =
        before &&
        view.team !== before.team &&
        view.team?.some(
          (m) => m.at >= started && m.at > (before.lastActivity ?? 0),
        );
      const settled =
        before &&
        record.status === "idle" &&
        (hasOngoingWork(before) || report) &&
        !hasOngoingWork(view) &&
        !waiting(view);
      if (
        (!before && (view.outdated || (!view.summary && isWorking(view)))) ||
        turn ||
        settled ||
        (reply &&
          before &&
          (isWorking(view) || view.summary?.summary.status === "needs_you"))
      ) {
        schedule(change.target, record.id);
      } else if (
        periodic(view) &&
        view.lastActivity !== null &&
        (!view.team || (before && view.lastActivity >= started)) &&
        view.lastActivity > (before?.lastActivity ?? 0) &&
        (view.outdated || !view.summary)
      ) {
        schedule(change.target, record.id, true);
      }
    }
  });
  return () => {
    unlisten();
    cancel();
  };
}
