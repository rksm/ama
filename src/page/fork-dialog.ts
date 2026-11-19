// The Fork dialog of the overview and the conversation page. A fork starts
// a second agent from a copy of the agent's conversation, in a new tab of
// its workspace (src/server/fork.ts). The dialog asks for the tab's name,
// and the page then opens the new agent's conversation page. This module
// adds the dialog to the page, so no page holds its markup.

import type { HerdrAgent } from "../server/records.ts";
import { agentUrl, postJson } from "./agent-panel.ts";
import { echo } from "./keyboard.ts";

const forkDialog = document.createElement("dialog");
forkDialog.id = "fork-dialog";
forkDialog.className = "modal";
forkDialog.setAttribute("aria-labelledby", "fork-title");
forkDialog.innerHTML = `
  <form method="dialog">
    <strong id="fork-title">Fork this agent</strong>
    <p id="fork-where" class="muted"></p>
    <label>
      Tab name
      <input type="text" id="fork-tab" maxlength="100" placeholder="optional" spellcheck="false" autocomplete="off" />
    </label>
    <div class="panel-row">
      <button type="submit" value="fork">Fork</button>
      <button type="submit" value="cancel">Cancel</button>
    </div>
  </form>`;
document.body.append(forkDialog);
const tabField = forkDialog.querySelector("input") as HTMLInputElement;

/** The agent that the open dialog forks. */
let forking: { machine: string; pane: string } | null = null;

/**
 * Opens the Fork dialog for the agent, or says why it has nothing to fork.
 * `machine` is the machine's ID or label, and `tab` the name of the agent's
 * tab. The field holds that name with " fork", selected, so typing
 * replaces it. An empty name leaves Herdr's own.
 */
export function askFork(
  machine: string,
  herdr: HerdrAgent,
  tab: string | null,
  where: string,
): void {
  if (!herdr.agent_session) {
    echo("Herdr knows no session of this agent to fork");
    return;
  }
  forking = { machine, pane: herdr.pane_id };
  (forkDialog.querySelector("#fork-where") as HTMLElement).textContent = where;
  tabField.value = tab ? `${tab} fork` : "";
  forkDialog.showModal();
  tabField.select();
}

// The Fork button submits the form, and so does RET in the field. The
// submit comes at once. The dialog's close event comes later, possibly
// after a quick key opened the dialog again.
forkDialog.querySelector("form")?.addEventListener("submit", async (e) => {
  const fork = forking;
  if (!fork || (e.submitter as HTMLButtonElement | null)?.value !== "fork")
    return;
  echo("Forking the agent…");
  // Both pages have a notice for errors.
  const notice = (text: string) => {
    const node = document.getElementById("notice");
    if (node) node.textContent = text;
  };
  try {
    // The server answers once it lists the new agent.
    const { conversation } = await postJson<{ conversation: string | null }>(
      agentUrl(fork.machine, fork.pane, "fork"),
      { tabLabel: tabField.value },
    );
    // A runner's fork that closed at once has no page.
    if (conversation) return location.assign(conversation);
    echo("");
    notice("The fork closed at once. Its runner's log says why.");
  } catch (err) {
    echo("");
    notice(`Forking failed: ${err instanceof Error ? err.message : err}`);
  }
});

/** The dialog's key while it is open: C-g cancels, as ESC does. Returns whether it took the key. */
export function forkDialogKey(name: string): boolean {
  if (!forkDialog.open || name !== "C-g") return false;
  forkDialog.close();
  return true;
}
