// The Close dialog of the overview and the conversation page. Closing an
// agent ends its process, so a page only asks. The dialog names the agent
// that goes. A close-and-cleanup confirms in the same dialog: the server
// sends the agent "/cleanup" and closes it once the cleanup is done
// (src/server/cleanup.ts). A close with `forget` (C-u k) also forgets the
// agent, so Recently closed does not list it.
// This module adds the dialog to the page, so no page holds its markup.

import type { ClosePlan } from "../server/actions.ts";
import { errorMessage } from "../shared/errors.ts";
import { act, agentUrl } from "./agent-panel.ts";
import { echo } from "./keyboard.ts";

const closeDialog = document.createElement("dialog");
closeDialog.id = "close-dialog";
closeDialog.className = "modal confirm";
closeDialog.setAttribute("aria-labelledby", "close-title");
// Cancel has the focus, so Enter does not close by accident. askClose sets
// the texts, and the confirm button's value and label: Close, or Clean up
// and close.
closeDialog.innerHTML = `
  <form method="dialog">
    <strong id="close-title"></strong>
    <p id="close-work" class="close-work"></p>
    <p id="close-where" class="muted"></p>
    <ul id="close-list" hidden></ul>
    <p id="close-intro"></p>
    <p id="close-waits" hidden></p>
    <div class="panel-row">
      <button type="submit" value="cancel" autofocus>Cancel</button>
      <button type="submit" id="close-confirm" class="danger"></button>
    </div>
  </form>`;
document.body.append(closeDialog);

const byId = (id: string) => document.getElementById(id) as HTMLElement;

export type CloseMode = "close" | "cleanup";

/** One agent listed in a workspace close confirmation. */
export interface WorkspaceCloseAgent {
  id: string;
  name: string | null;
  agent: string | null;
  work: string | null;
  /** How many waits the agent has open. */
  waits: number;
}

/** One agent listed in a multi-agent close confirmation across machines/workspaces. */
export interface CloseTarget extends WorkspaceCloseAgent {
  machine: string;
  machineLabel: string;
  workspaceLabel: string;
}

/** The agent or batch the open dialog asks about, and the notice and the signal of the buffer that asked. */
let closing: {
  targets: { machine: string; pane: string }[];
  /** Phrase describing a batch (e.g. `in "ws"` or `marked`), or null for a single agent. */
  scope: string | null;
  mode: CloseMode;
  forget: boolean;
  notice: (text: string) => void;
  signal: AbortSignal;
} | null = null;
/** Counts close requests. A slow answer for an earlier request opens no dialog. */
let asks = 0;

/**
 * Opens the Close dialog for the agent in `pane`, after the server says what
 * closing takes with it. `machine` is the machine's ID or label, and
 * `machineLabel` the label that the dialog names. A failure shows in
 * `notice`, the calling buffer's. When the buffer's `signal` aborts, the
 * dialog does not open, or closes without closing the agent. With `forget`,
 * a close leaves no entry in Recently closed.
 */
export async function askClose(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  pane: string,
  mode: CloseMode,
  machineLabel: string,
  forget = false,
): Promise<void> {
  const ask = ++asks;
  let plan: ClosePlan | undefined;
  let error: string | undefined;
  try {
    const res = await fetch(agentUrl(machine, pane, "close"));
    const reply = await res.json();
    if (res.ok) plan = reply;
    else error = reply.error ?? `HTTP ${res.status}`;
  } catch (err) {
    error = errorMessage(err);
  }
  if (signal.aborted || ask !== asks || closeDialog.open) return;
  if (!plan) {
    notice(`Close failed: ${error}`);
    return;
  }
  const asked = {
    targets: [{ machine, pane }],
    scope: null,
    mode,
    forget,
    notice,
    signal,
  };
  closing = asked;
  signal.addEventListener("abort", () => {
    if (closing !== asked) return;
    closing = null;
    closeDialog.close();
  });
  const cleanup = mode === "cleanup";
  byId("close-title").textContent = cleanup
    ? "Clean up and close this agent?"
    : forget
      ? "Close and forget this agent?"
      : "Close this agent?";
  byId("close-intro").textContent = cleanup
    ? "It gets /cleanup first. Once its cleanup is done, its process ends with everything that it started."
    : forget
      ? "Its process ends with everything that it started. Recently closed does not list it, so it cannot be resumed."
      : "Its process ends with everything that it started.";
  const confirm = byId("close-confirm") as HTMLButtonElement;
  confirm.value = mode;
  confirm.textContent = cleanup
    ? "Clean up and close"
    : forget
      ? "Close and forget"
      : "Close";
  // On storm nearly every agent is "claude", so the dialog names the agent
  // by its work and its workspace, as the overview's row shows them.
  const who = `${plan.agent ?? "unknown"} agent${plan.name ? ` "${plan.name}"` : ""}`;
  byId("close-work").textContent = plan.work ?? "";
  byId("close-where").textContent =
    `The ${who} in workspace "${plan.workspaceLabel ?? "?"}", ID ${plan.agentId} on ${machineLabel}.`;
  const list = byId("close-list");
  list.replaceChildren();
  list.hidden = true;
  showWaits(plan.waits, mode, forget, true, plan.waitsEnd);
  closeDialog.returnValue = "";
  closeDialog.showModal();
}

/**
 * Opens the Close dialog for all agents in a workspace. Lists every agent that
 * will be closed or cleaned up, and runs the action on each once confirmed.
 */
export function askCloseWorkspace(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  workspaceLabel: string,
  agents: WorkspaceCloseAgent[],
  mode: CloseMode,
  machineLabel: string,
  forget = false,
  alreadyCleaning = 0,
): void {
  if (signal.aborted || closeDialog.open || !agents.length) return;
  ++asks;
  const asked = {
    targets: agents.map((a) => ({ machine, pane: a.id })),
    scope: `in "${workspaceLabel}"`,
    mode,
    forget,
    notice,
    signal,
  };
  closing = asked;
  signal.addEventListener("abort", () => {
    if (closing !== asked) return;
    closing = null;
    closeDialog.close();
  });
  const cleanup = mode === "cleanup";
  const count = agents.length;
  const one = count === 1;
  const which = one
    ? "1 agent"
    : alreadyCleaning > 0
      ? `${count} agents`
      : `all ${count} agents`;
  byId("close-title").textContent = cleanup
    ? `Clean up and close ${which} in "${workspaceLabel}"?`
    : forget
      ? `Close and forget ${which} in "${workspaceLabel}"?`
      : `Close ${which} in "${workspaceLabel}"?`;
  byId("close-work").textContent = "";
  const extra =
    alreadyCleaning > 0
      ? ` ${alreadyCleaning} ${alreadyCleaning === 1 ? "agent already cleans up" : "agents already clean up"}.`
      : "";
  byId("close-where").textContent =
    `In workspace "${workspaceLabel}" on ${machineLabel}.${extra}`;
  const list = byId("close-list");
  list.replaceChildren(
    ...agents.map((a) => {
      const item = document.createElement("li");
      const name = a.name || a.id;
      item.textContent = `${
        a.work ? `${name}: ${a.work}` : a.agent ? `${name} (${a.agent})` : name
      }${a.waits ? ` (${waitCount(a.waits)})` : ""}`;
      return item;
    }),
  );
  list.hidden = false;
  showWaits(
    agents.reduce((sum, a) => sum + a.waits, 0),
    mode,
    forget,
    one,
    null,
  );
  byId("close-intro").textContent = cleanup
    ? one
      ? "It gets /cleanup first. Once its cleanup is done, its process ends with everything that it started."
      : "Each gets /cleanup first. Once its cleanup is done, its process ends with everything that it started."
    : forget
      ? one
        ? "Its process ends with everything that it started. Recently closed does not list it, so it cannot be resumed."
        : "Their processes end with everything that they started. Recently closed does not list them, so they cannot be resumed."
      : one
        ? "Its process ends with everything that it started."
        : "Their processes end with everything that they started.";
  const confirm = byId("close-confirm") as HTMLButtonElement;
  confirm.value = mode;
  confirm.textContent = cleanup
    ? "Clean up and close"
    : forget
      ? "Close and forget"
      : "Close";
  closeDialog.returnValue = "";
  closeDialog.showModal();
}

/**
 * Opens the Close dialog for an arbitrary set of marked agents across one or
 * more machines and workspaces. Lists every agent that will be closed or
 * cleaned up, and runs the action on each once confirmed.
 */
export function askCloseAgents(
  notice: (text: string) => void,
  signal: AbortSignal,
  agents: CloseTarget[],
  mode: CloseMode,
  forget = false,
  alreadyCleaning = 0,
): void {
  if (signal.aborted || closeDialog.open || !agents.length) return;
  ++asks;
  const asked = {
    targets: agents.map((a) => ({ machine: a.machine, pane: a.id })),
    scope: "marked",
    mode,
    forget,
    notice,
    signal,
  };
  closing = asked;
  signal.addEventListener("abort", () => {
    if (closing !== asked) return;
    closing = null;
    closeDialog.close();
  });
  const cleanup = mode === "cleanup";
  const count = agents.length;
  const one = count === 1;
  const which = one ? "1 marked agent" : `${count} marked agents`;
  byId("close-title").textContent = cleanup
    ? `Clean up and close ${which}?`
    : forget
      ? `Close and forget ${which}?`
      : `Close ${which}?`;
  byId("close-work").textContent = "";
  const machines = new Set(agents.map((a) => a.machineLabel));
  const workspaces = new Set(
    agents.map((a) => `${a.machineLabel}:${a.workspaceLabel}`),
  );
  const extra =
    alreadyCleaning > 0
      ? ` ${alreadyCleaning} ${alreadyCleaning === 1 ? "marked agent already cleans up" : "marked agents already clean up"}.`
      : "";
  const where =
    machines.size === 1 && workspaces.size === 1
      ? `In workspace "${agents[0]?.workspaceLabel}" on ${agents[0]?.machineLabel}.`
      : machines.size === 1
        ? `Across ${workspaces.size} workspaces on ${agents[0]?.machineLabel}.`
        : `Across ${machines.size} machines (${[...machines].join(", ")}).`;
  byId("close-where").textContent = `${where}${extra}`;
  const showWhere = machines.size > 1 || workspaces.size > 1;
  const list = byId("close-list");
  list.replaceChildren(
    ...agents.map((a) => {
      const item = document.createElement("li");
      const name = a.name || a.id;
      const place = showWhere
        ? machines.size > 1
          ? ` [${a.machineLabel} · ${a.workspaceLabel}]`
          : ` [${a.workspaceLabel}]`
        : "";
      item.textContent = `${
        a.work ? `${name}: ${a.work}` : a.agent ? `${name} (${a.agent})` : name
      }${place}${a.waits ? ` (${waitCount(a.waits)})` : ""}`;
      return item;
    }),
  );
  list.hidden = false;
  showWaits(
    agents.reduce((sum, a) => sum + a.waits, 0),
    mode,
    forget,
    one,
    null,
  );
  byId("close-intro").textContent = cleanup
    ? one
      ? "It gets /cleanup first. Once its cleanup is done, its process ends with everything that it started."
      : "Each gets /cleanup first. Once its cleanup is done, its process ends with everything that it started."
    : forget
      ? one
        ? "Its process ends with everything that it started. Recently closed does not list it, so it cannot be resumed."
        : "Their processes end with everything that they started. Recently closed does not list them, so they cannot be resumed."
      : one
        ? "Its process ends with everything that it started."
        : "Their processes end with everything that they started.";
  const confirm = byId("close-confirm") as HTMLButtonElement;
  confirm.value = mode;
  confirm.textContent = cleanup
    ? "Clean up and close"
    : forget
      ? "Close and forget"
      : "Close";
  closeDialog.returnValue = "";
  closeDialog.showModal();
}

const waitCount = (n: number) => `${n} open wait${n === 1 ? "" : "s"}`;

/**
 * Says what becomes of the open waits of the agent, or of the workspace's
 * agents (S22): a close keeps them, a close-and-cleanup cancels them, and a
 * forget takes them with the agent. `end` says whether this close removes
 * the agent's folder and so ends its waits too (S28), or is null for a
 * workspace's close, where the line names the case.
 */
function showWaits(
  n: number,
  mode: CloseMode,
  forget: boolean,
  one: boolean,
  end: boolean | null,
): void {
  const line = byId("close-waits");
  line.hidden = n === 0;
  const has = `${one ? "It has" : "They have"} ${waitCount(n)}`;
  line.textContent =
    mode === "cleanup"
      ? `${has}, which the cleanup cancels.`
      : forget
        ? `${has}, which ${n === 1 ? "goes" : "go"} with ${one ? "it" : "them"}.`
        : end
          ? `${has}, which ${n === 1 ? "ends" : "end"} with this close, since the close removes its folder.`
          : end === null
            ? `${has}. A close keeps an agent's waits, and when a wait fires, ama resumes its agent and prompts it. Only the waits of a scratch agent, and of a meta agent whose worktree goes, end with the close.`
            : `${has}, which ${n === 1 ? "stays" : "stay"}: when a wait fires, ama resumes its agent and prompts it.`;
}

// The dialog's form closes it with the button's value: the mode from the
// confirm button, "cancel" from Cancel. Escape leaves the "" set above.
closeDialog.addEventListener("close", async () => {
  // The browser fires a close event in a task of its own. When the dialog
  // opened again before it came, the event belongs to the earlier showing,
  // and must not take the new showing's agent.
  if (closeDialog.open) return;
  const asked = closing;
  closing = null;
  if (!asked || closeDialog.returnValue !== asked.mode) return;
  const { targets, scope, mode, forget, notice, signal } = asked;
  if (scope === null) {
    const [{ machine = "", pane = "" } = {}] = targets;
    const error = await act(machine, pane, mode, forget ? { forget } : {});
    if (signal.aborted) return;
    if (error) {
      notice(
        `${mode === "cleanup" ? "Cleaning up" : "Closing"} ${pane} failed: ${error}`,
      );
      return;
    }
    if (mode === "cleanup")
      echo(`Sent /cleanup to ${pane}. It closes once its cleanup is done.`);
    return;
  }
  const results = await Promise.all(
    targets.map(async ({ machine, pane }) => ({
      pane,
      error: await act(machine, pane, mode, forget ? { forget } : {}),
    })),
  );
  if (signal.aborted) return;
  const failed = results.filter((r) => r.error);
  const ok = results.length - failed.length;
  const where = scope === "marked" ? "" : ` ${scope}`;
  const markWord = scope === "marked" ? " marked" : "";
  if (failed.length) {
    const verb = mode === "cleanup" ? "Cleaning up" : "Closing";
    notice(
      `${verb} ${failed.length} of ${results.length}${markWord} agents${where} failed: ${failed.map((r) => `${r.pane}: ${r.error}`).join("; ")}`,
    );
  }
  if (ok) {
    const noun = ok === 1 ? "agent" : "agents";
    if (mode === "cleanup") {
      echo(
        `Sent /cleanup to ${ok}${markWord} ${noun}${where}. ${ok === 1 ? "It closes once its cleanup is done." : "They close once their cleanup is done."}`,
      );
    } else {
      echo(
        `${forget ? "Closed and forgot" : "Closed"} ${ok}${markWord} ${noun}${where}`,
      );
    }
  }
});

/** The dialog's keys while it is open: y confirms, n and C-g cancel, as ESC does. Returns whether it took the key. */
export function closeDialogKey(name: string): boolean {
  if (!closeDialog.open) return false;
  const answer =
    name === "y"
      ? (closing?.mode ?? "")
      : name === "n" || name === "C-g"
        ? "cancel"
        : "";
  if (answer) closeDialog.close(answer);
  return answer !== "";
}

/** Ends the wait of a close-and-cleanup. The agent stays open. A failure shows in `notice`. */
export async function cancelCleanup(
  notice: (text: string) => void,
  machine: string,
  pane: string,
): Promise<void> {
  const error = await act(machine, pane, "cancel-cleanup");
  if (error) notice(`Cancelling failed: ${error}`);
  else echo(`${pane} stays open`);
}

/** Ends the wait of close-and-cleanup for every cleaning agent in a workspace. */
export async function cancelWorkspaceCleanup(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  workspace: string,
  panes: string[],
): Promise<void> {
  const results = await Promise.all(
    panes.map(async (pane) => ({
      pane,
      error: await act(machine, pane, "cancel-cleanup"),
    })),
  );
  if (signal.aborted) return;
  const failed = results.filter((r) => r.error);
  const ok = results.length - failed.length;
  if (failed.length) {
    notice(
      `Cancelling ${failed.length} of ${results.length} agents in "${workspace}" failed: ${failed.map((r) => `${r.pane}: ${r.error}`).join("; ")}`,
    );
  }
  if (ok) {
    echo(
      `${ok} ${ok === 1 ? "agent" : "agents"} in "${workspace}" ${ok === 1 ? "stays" : "stay"} open`,
    );
  }
}

/** Ends the wait of close-and-cleanup for every cleaning marked agent. */
export async function cancelAgentsCleanup(
  notice: (text: string) => void,
  signal: AbortSignal,
  targets: { machine: string; id: string }[],
): Promise<void> {
  const results = await Promise.all(
    targets.map(async ({ machine, id }) => ({
      id,
      error: await act(machine, id, "cancel-cleanup"),
    })),
  );
  if (signal.aborted) return;
  const failed = results.filter((r) => r.error);
  const ok = results.length - failed.length;
  if (failed.length) {
    notice(
      `Cancelling ${failed.length} of ${results.length} marked agents failed: ${failed.map((r) => `${r.id}: ${r.error}`).join("; ")}`,
    );
  }
  if (ok) {
    echo(`${ok} marked ${ok === 1 ? "agent stays" : "agents stay"} open`);
  }
}
