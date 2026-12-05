// The branch dialog of the overview, the conversation page, and the branch
// menus (branch-commands.ts). A branch is a fork with a link back: a second
// agent with a copy of the agent's conversation, in its workspace, whose
// record names the agent and where it left (forkRunner in
// src/server/resume.ts; BRIEF.org, "On the conversation page"). The dialog
// names the block after whose turn the branch leaves, and asks for the new
// agent's name. The caller then shows the new agent's conversation. A branch
// can keep the open side chat, as its first prompt. This module adds the
// dialog to the page, so no page holds its markup.

import { agentUrl, postJson } from "./agent-panel.ts";
import { askAllowEnvrc, envrcOf } from "./envrc-dialog.ts";
import { echo } from "./keyboard.ts";

const forkDialog = document.createElement("dialog");
forkDialog.id = "fork-dialog";
forkDialog.className = "modal";
forkDialog.setAttribute("aria-labelledby", "fork-title");
forkDialog.innerHTML = `
  <form method="dialog">
    <strong id="fork-title">New branch</strong>
    <p id="fork-where" class="muted"></p>
    <p id="fork-after"></p>
    <p id="fork-side" hidden>The branch starts with the side questions and their answers as its first prompt, and the side question closes here.</p>
    <label>
      Name
      <input type="text" id="fork-tab" maxlength="100" placeholder="optional" spellcheck="false" autocomplete="off" />
    </label>
    <div class="panel-row">
      <button type="submit" value="fork">Branch</button>
      <button type="submit" value="cancel">Cancel</button>
    </div>
  </form>`;
document.body.append(forkDialog);
const tabField = forkDialog.querySelector("input") as HTMLInputElement;
const sideNote = forkDialog.querySelector("#fork-side") as HTMLElement;
const afterNote = forkDialog.querySelector("#fork-after") as HTMLElement;

/** What the branch dialog asks for. */
export interface BranchAsk {
  /** Shows the new branch's page where the caller wants it. */
  show: (address: string) => void;
  /** The calling buffer's notice, for a failure. */
  notice: (text: string) => void;
  /** The calling buffer's signal: the dialog closes when it aborts, and a branch that the server still makes shows nowhere. */
  signal: AbortSignal;
  /** The machine's ID or label. */
  machine: string;
  /** The agent whose conversation the branch copies, by its ID, its name, and whether it has a conversation yet. */
  agent: { id: string; name: string | null; conversation: boolean };
  /** Where the agent is, such as its workspace and machine. */
  where: string;
  /**
   * The byte offset of the block after whose turn the branch leaves, as the
   * agent's conversation page names it, with what the dialog says of it,
   * such as "After the reply of 10:24". Without it, the branch leaves after
   * the agent's last finished turn.
   */
  at?: { at: number; text: string };
  /** The side chat that the branch keeps (side.ts), as its first prompt. */
  side?: { prompt: string; close: () => void } | null;
}

/** The branch that the open dialog makes. */
let forking: BranchAsk | null = null;

/**
 * Opens the branch dialog, or says why the agent has nothing to branch.
 * The field holds the agent's name with " branch", or " side" for a side
 * chat, selected, so typing replaces it.
 */
export function askFork(ask: BranchAsk): void {
  if (!ask.agent.conversation) {
    echo("This agent has no conversation to branch yet");
    return;
  }
  forking = ask;
  ask.signal.addEventListener("abort", () => {
    if (forking !== ask) return;
    forking = null;
    forkDialog.close();
  });
  (forkDialog.querySelector("#fork-where") as HTMLElement).textContent =
    ask.where;
  afterNote.textContent = ask.at?.text ?? "After the agent's last turn.";
  (forkDialog.querySelector("#fork-title") as HTMLElement).textContent =
    ask.side ? "New branch with the side questions" : "New branch";
  sideNote.hidden = !ask.side;
  const { name } = ask.agent;
  tabField.value = name ? `${name} ${ask.side ? "side" : "branch"}` : "";
  forkDialog.showModal();
  tabField.select();
}

// The Branch button submits the form, and so does RET in the field. The
// submit comes at once. The dialog's close event comes later, possibly
// after a quick key opened the dialog again.
forkDialog.querySelector("form")?.addEventListener("submit", async (e) => {
  const fork = forking;
  if (!fork || (e.submitter as HTMLButtonElement | null)?.value !== "fork")
    return;
  const { notice, signal } = fork;
  const body = {
    name: tabField.value,
    ...(fork.side && { prompt: fork.side.prompt }),
    ...(fork.at && { at: fork.at.at }),
  };
  const url = agentUrl(fork.machine, fork.agent.id, "fork");
  const send = async (allowEnvrc = false): Promise<void> => {
    echo(
      allowEnvrc
        ? "Allowing .envrc and starting the branch…"
        : "Starting the branch…",
    );
    try {
      // The server answers once it lists the new agent.
      const { conversation } = await postJson<{ conversation: string | null }>(
        url,
        allowEnvrc ? { ...body, allowEnvrc: true } : body,
      );
      fork.side?.close();
      if (signal.aborted) return;
      // A runner's branch that closed at once has no page.
      if (conversation) return fork.show(conversation);
      echo("");
      notice("The branch closed at once. Its runner's log says why.");
    } catch (err) {
      if (signal.aborted) return;
      const envrc = !allowEnvrc ? envrcOf(err) : null;
      if (envrc) {
        echo("");
        if (await askAllowEnvrc(envrc, "fork", signal)) return send(true);
        return;
      }
      echo("");
      notice(`The branch failed: ${err instanceof Error ? err.message : err}`);
    }
  };
  await send();
});

/** The dialog's key while it is open: C-g cancels, as ESC does. Returns whether it took the key. */
export function forkDialogKey(name: string): boolean {
  if (!forkDialog.open || name !== "C-g") return false;
  forkDialog.close();
  return true;
}
