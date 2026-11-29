// The Fork dialog of the overview and the conversation page. A fork starts
// a second agent from a copy of the agent's conversation, in its workspace
// (forkRunner in src/server/resume.ts). The dialog asks for the new agent's
// name, and the window then shows the new agent's conversation. A fork can
// keep the open side chat, as its first prompt. This module
// adds the dialog to the page, so no page holds its markup.

import type { RecordView } from "../server/records.ts";
import { agentUrl, postJson } from "./agent-panel.ts";
import { askAllowEnvrc, envrcOf } from "./envrc-dialog.ts";
import { go } from "./frame.ts";
import { echo } from "./keyboard.ts";

const forkDialog = document.createElement("dialog");
forkDialog.id = "fork-dialog";
forkDialog.className = "modal";
forkDialog.setAttribute("aria-labelledby", "fork-title");
forkDialog.innerHTML = `
  <form method="dialog">
    <strong id="fork-title">Fork this agent</strong>
    <p id="fork-where" class="muted"></p>
    <p id="fork-side" hidden>The new agent starts with the side questions and their answers as its first prompt, and the side question closes here.</p>
    <label>
      Name
      <input type="text" id="fork-tab" maxlength="100" placeholder="optional" spellcheck="false" autocomplete="off" />
    </label>
    <div class="panel-row">
      <button type="submit" value="fork">Fork</button>
      <button type="submit" value="cancel">Cancel</button>
    </div>
  </form>`;
document.body.append(forkDialog);
const tabField = forkDialog.querySelector("input") as HTMLInputElement;
const sideNote = forkDialog.querySelector("#fork-side") as HTMLElement;

/** The agent that the open dialog forks, and the notice and the signal of the buffer that asked. */
let forking: {
  /** The calling buffer's root: the fork shows in its window. */
  root: HTMLElement;
  machine: string;
  pane: string;
  notice: (text: string) => void;
  signal: AbortSignal;
  /** The side chat that the fork keeps (side.ts), or null. */
  side: { prompt: string; close: () => void } | null;
} | null = null;

/**
 * Opens the Fork dialog for the agent, or says why it has nothing to fork.
 * `machine` is the machine's ID or label, and `name` the agent's name. The
 * field holds that name with " fork", selected, so typing replaces it. A
 * failure shows in `notice`, and the fork in the window of `root`, the
 * calling buffer's. When the buffer's
 * `signal` aborts, the dialog closes without a fork, and a fork that the
 * server still makes shows nowhere. With `side`, the fork keeps the open
 * side chat: its first prompt holds the side questions and their answers,
 * the field holds the name with " side", and the side chat closes once the
 * fork took it.
 */
export function askFork(
  root: HTMLElement,
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  record: RecordView,
  name: string | null,
  where: string,
  side: { prompt: string; close: () => void } | null = null,
): void {
  if (!record.conversation) {
    echo("This agent has no conversation to fork yet");
    return;
  }
  const asked = { root, machine, pane: record.id, notice, signal, side };
  forking = asked;
  signal.addEventListener("abort", () => {
    if (forking !== asked) return;
    forking = null;
    forkDialog.close();
  });
  (forkDialog.querySelector("#fork-where") as HTMLElement).textContent = where;
  (forkDialog.querySelector("#fork-title") as HTMLElement).textContent = side
    ? "Fork this agent with the side questions"
    : "Fork this agent";
  sideNote.hidden = side === null;
  tabField.value = name ? `${name} ${side ? "side" : "fork"}` : "";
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
  const { notice, signal } = fork;
  const body = {
    name: tabField.value,
    ...(fork.side && { prompt: fork.side.prompt }),
  };
  const url = agentUrl(fork.machine, fork.pane, "fork");
  const send = async (allowEnvrc = false): Promise<void> => {
    echo(
      allowEnvrc
        ? "Allowing .envrc and forking the agent…"
        : "Forking the agent…",
    );
    try {
      // The server answers once it lists the new agent.
      const { conversation } = await postJson<{ conversation: string | null }>(
        url,
        allowEnvrc ? { ...body, allowEnvrc: true } : body,
      );
      fork.side?.close();
      if (signal.aborted) return;
      // A runner's fork that closed at once has no page.
      if (conversation) return go(fork.root, conversation);
      echo("");
      notice("The fork closed at once. Its runner's log says why.");
    } catch (err) {
      if (signal.aborted) return;
      const envrc = !allowEnvrc ? envrcOf(err) : null;
      if (envrc) {
        echo("");
        if (await askAllowEnvrc(envrc, "fork", signal)) return send(true);
        return;
      }
      echo("");
      notice(`Forking failed: ${err instanceof Error ? err.message : err}`);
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
