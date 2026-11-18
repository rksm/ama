// The Close dialog of the overview and the conversation page. Closing an
// agent ends its process, so a page only asks. The dialog names what goes,
// and the server closes the pane only while it holds that agent. A runner's
// agent takes no tab or workspace with it, so its dialog names none. A
// close-and-cleanup confirms in the same dialog: the server sends the agent
// "/cleanup" and closes it once the cleanup is done (src/server/cleanup.ts).
// This module adds the dialog to the page, so no page holds its markup.

import type { ClosePlan } from "../server/actions.ts";
import { act, agentUrl } from "./agent-panel.ts";
import { esc } from "./html.ts";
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
    <p id="close-intro"></p>
    <ul id="close-items"></ul>
    <div class="panel-row">
      <button type="submit" value="cancel" autofocus>Cancel</button>
      <button type="submit" id="close-confirm" class="danger"></button>
    </div>
  </form>`;
document.body.append(closeDialog);

const byId = (id: string) => document.getElementById(id) as HTMLElement;
/** Both pages have a notice for errors. */
const notice = (text: string) => {
  byId("notice").textContent = text;
};

export type CloseMode = "close" | "cleanup";
/** The agent the open dialog asks about, and what to do once the server took the close or the cleanup. */
let closing: {
  machine: string;
  pane: string;
  plan: ClosePlan;
  mode: CloseMode;
  onTaken: (() => void) | undefined;
} | null = null;
/** Counts close requests. A slow answer for an earlier request opens no dialog. */
let asks = 0;

/**
 * Opens the Close dialog for the agent in `pane`, after the server says what
 * closing takes with it. `machine` is the machine's ID or label, and
 * `machineLabel` the label that the dialog names. `onTaken` runs once the
 * server took the close or the cleanup.
 */
export async function askClose(
  machine: string,
  pane: string,
  mode: CloseMode,
  machineLabel: string,
  onTaken?: () => void,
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
    error = err instanceof Error ? err.message : String(err);
  }
  if (ask !== asks || closeDialog.open) return;
  if (!plan) {
    notice(`Close failed: ${error}`);
    return;
  }
  closing = { machine, pane, plan, mode, onTaken };
  const cleanup = mode === "cleanup";
  byId("close-title").textContent = cleanup
    ? "Clean up and close this agent?"
    : "Close this agent?";
  byId("close-intro").textContent = plan.runner
    ? cleanup
      ? "It gets /cleanup first. Once its cleanup is done, its process ends with everything that it started."
      : "Its process ends with everything that it started."
    : cleanup
      ? "It gets /cleanup first. Once its cleanup is done, its process ends. This closes:"
      : "Its process ends. This closes:";
  const confirm = byId("close-confirm") as HTMLButtonElement;
  confirm.value = mode;
  confirm.textContent = cleanup ? "Clean up and close" : "Close";
  // On storm nearly every agent is "claude", so the dialog names the agent
  // by its work, its workspace, and its tab, as the overview's row shows them.
  const who = `${plan.agent ?? "unknown"} agent${plan.name ? ` "${plan.name}"` : ""}`;
  byId("close-work").textContent = plan.work ?? plan.title ?? "";
  byId("close-where").textContent = plan.runner
    ? `The ${who} in workspace "${plan.workspaceLabel ?? "?"}", ID ${plan.pane} on ${machineLabel}.`
    : `The ${who} in workspace "${plan.workspaceLabel ?? "?"}", tab "${plan.tabLabel ?? "?"}", pane ${plan.pane} on ${machineLabel}.`;
  // The cleanup often closes the workspace's other tabs, so the tab and the
  // workspace can go with the pane although they would not go now.
  const items = [`its pane ${plan.pane}`];
  if (plan.tab)
    items.push(`tab "${plan.tabLabel}", since the pane is its only pane`);
  else if (cleanup)
    items.push(
      `tab "${plan.tabLabel}", if the cleanup leaves the pane alone in it`,
    );
  if (plan.workspace)
    items.push(
      `workspace "${plan.workspaceLabel}", since the tab is its last tab`,
    );
  else if (cleanup)
    items.push(
      `workspace "${plan.workspaceLabel}", if the cleanup leaves the tab alone in it`,
    );
  // A runner's agent has no pane, tab, or workspace to list.
  byId("close-items").innerHTML = plan.runner
    ? ""
    : items.map((item) => `<li>${esc(item)}</li>`).join("");
  closeDialog.returnValue = "";
  closeDialog.showModal();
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
  const { machine, pane, plan, mode, onTaken } = asked;
  // What the dialog named. The server closes only while this still holds.
  const { agent, session, tab, workspace } = plan;
  const error = await act(machine, pane, mode, {
    agent,
    session,
    tab,
    workspace,
  });
  if (error) {
    notice(
      `${mode === "cleanup" ? "Cleaning up" : "Closing"} ${pane} failed: ${error}`,
    );
    return;
  }
  if (mode === "cleanup")
    echo(`Sent /cleanup to ${pane}. It closes once its cleanup is done.`);
  onTaken?.();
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

/** Ends the wait of a close-and-cleanup. The agent stays open. */
export async function cancelCleanup(
  machine: string,
  pane: string,
): Promise<void> {
  const error = await act(machine, pane, "cancel-cleanup");
  if (error) notice(`Cancelling failed: ${error}`);
  else echo(`${pane} stays open`);
}
