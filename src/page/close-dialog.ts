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
    <p id="close-intro"></p>
    <div class="panel-row">
      <button type="submit" value="cancel" autofocus>Cancel</button>
      <button type="submit" id="close-confirm" class="danger"></button>
    </div>
  </form>`;
document.body.append(closeDialog);

const byId = (id: string) => document.getElementById(id) as HTMLElement;

export type CloseMode = "close" | "cleanup";
/** The agent the open dialog asks about, and the notice and the signal of the buffer that asked. */
let closing: {
  machine: string;
  pane: string;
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
  const asked = { machine, pane, mode, forget, notice, signal };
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
  const { machine, pane, mode, forget, notice, signal } = asked;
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
