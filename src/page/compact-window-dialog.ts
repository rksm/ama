// The modal dialog that sets an agent's auto-compact window (BRIEF.org,
// "The compact window"). It queues /autocompact as a prompt, so a
// working agent gets it when its turn ends. A click on the context segment
// of the conversation page opens it. Added to the document once, so no
// buffer holds its markup; keyboard.ts handles C-g while it is open.

import type { AgentView } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  autocompactCommand,
  setsCompactWindow,
} from "../view/compact-window.ts";
import { agentUrl, postJson } from "./agent-panel.ts";
import { echo } from "./keyboard.ts";

const PRESETS = ["auto", "200k", "300k", "500k", "800k"];

const dialog = document.createElement("dialog");
dialog.id = "compact-window-dialog";
dialog.className = "modal";
dialog.setAttribute("aria-labelledby", "compact-window-title");
dialog.innerHTML = `
  <form method="dialog">
    <strong id="compact-window-title">Auto-compact window</strong>
    <p id="compact-window-status" class="muted"></p>
    <div class="panel-row compact-window-presets" aria-label="Windows">${PRESETS.map(
      (p) =>
        `<button type="button" class="compact-window-preset" data-preset="${p}">${p}</button>`,
    ).join("")}</div>
    <label>
      Compact as the context nears
      <input type="text" id="compact-window-input" placeholder="e.g. 300k, 500000, auto" spellcheck="false" autocomplete="off" />
    </label>
    <p id="compact-window-note" class="muted"></p>
    <p id="compact-window-error" class="error" hidden></p>
    <div class="panel-row">
      <button type="submit" value="set">Set</button>
      <button type="submit" value="cancel">Cancel</button>
    </div>
  </form>`;
document.body.append(dialog);

const titleEl = dialog.querySelector("#compact-window-title") as HTMLElement;
const statusEl = dialog.querySelector("#compact-window-status") as HTMLElement;
const inputEl = dialog.querySelector(
  "#compact-window-input",
) as HTMLInputElement;
const errorEl = dialog.querySelector("#compact-window-error") as HTMLElement;
const noteEl = dialog.querySelector("#compact-window-note") as HTMLElement;

interface Target {
  machine: string;
  agent: AgentView;
  notice: (text: string) => void;
  signal: AbortSignal;
}

let active: Target | null = null;

const k = (tokens: number) => `${Math.round(tokens / 1000)}k`;

/**
 * Opens the dialog for a running Claude Code, Codex, or Pi agent. For another agent it says
 * in the echo area why not.
 */
export function compactWindowAgent(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  agent: AgentView,
): void {
  const { harness, runner } = agent.record;
  if (!setsCompactWindow(harness)) {
    echo(
      "Only a Claude Code, Codex, or Pi agent's compact window can be set",
      false,
      signal,
    );
    return;
  }
  if (runner.closed) {
    echo("Only a running agent's compact window can be set", false, signal);
    return;
  }
  active = { machine, agent, notice, signal };
  titleEl.textContent = `Auto-compact window — ${agent.record.name ?? agent.record.id}`;
  const use = agent.context;
  const parts: string[] = [];
  if (use?.window) {
    parts.push(
      `It compacts near ${k(use.window)} tokens; the context holds ${k(use.tokens)}.`,
    );
  }
  if (agent.record.status === "working") {
    parts.push("The agent works, so the window changes when its turn ends.");
  }
  statusEl.textContent = parts.join(" ");
  noteEl.textContent =
    harness === "claude"
      ? "At least 100k tokens, or auto for the window that Claude tunes for the model. It holds until Claude starts again, as at a resume or a restart."
      : "At least 100k tokens, or auto for the harness's own window. The agent keeps it across a resume or a restart.";
  inputEl.value = use?.window ? k(use.window) : "";
  errorEl.textContent = "";
  errorEl.hidden = true;
  dialog.showModal();
  inputEl.focus();
  inputEl.select();
}

async function send(target: Target, command: string): Promise<void> {
  const { machine, agent, notice, signal } = target;
  try {
    await postJson(agentUrl(machine, agent.record.id, "prompt"), {
      text: command,
      mode: "queue",
    });
    echo(`Sent ${command}`, false, signal);
  } catch (err) {
    notice(`Setting the compact window failed: ${errorMessage(err)}`);
  }
}

inputEl.addEventListener("input", () => {
  errorEl.textContent = "";
  errorEl.hidden = true;
});

dialog
  .querySelector(".compact-window-presets")
  ?.addEventListener("click", (e) => {
    if (!(e.target instanceof HTMLButtonElement) || !e.target.dataset.preset)
      return;
    inputEl.value = e.target.dataset.preset;
    inputEl.form?.requestSubmit();
  });

dialog.querySelector("form")?.addEventListener("submit", (e) => {
  const target = active;
  const action = (e.submitter as HTMLButtonElement | null)?.value;
  if (!target || action === "cancel") {
    inputEl.blur();
    return;
  }
  const parsed = autocompactCommand(inputEl.value);
  if ("error" in parsed) {
    e.preventDefault();
    errorEl.textContent = parsed.error;
    errorEl.hidden = false;
    inputEl.focus();
    return;
  }
  inputEl.blur();
  void send(target, parsed.command);
});

dialog.addEventListener("close", () => {
  if (dialog.open) return;
  active = null;
});

/** Closes the dialog on C-g, as ESC does. Returns whether it took the key. */
export function compactWindowDialogKey(name: string): boolean {
  if (!dialog.open || name !== "C-g") return false;
  dialog.close("cancel");
  inputEl.blur();
  return true;
}
