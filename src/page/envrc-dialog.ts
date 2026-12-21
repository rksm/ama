// The confirmation dialog shown when starting, resuming, forking, restarting,
// or moving an agent in a folder whose direnv .envrc is not allowed yet
// (src/server/direnv.ts). It shows the .envrc path and the start of its
// contents so Robert can inspect it before running `direnv allow`.
// This module adds the dialog to the page, so no page holds its markup.

import type { UnallowedEnvrc } from "../server/direnv.ts";
import { AnswerError } from "./agent-panel.ts";

const envrcDialog = document.createElement("dialog");
envrcDialog.id = "envrc-dialog";
envrcDialog.className = "modal confirm";
envrcDialog.setAttribute("aria-labelledby", "envrc-title");
// Cancel has the focus, so Enter does not allow an unreviewed .envrc by accident.
envrcDialog.innerHTML = `
  <form method="dialog">
    <strong id="envrc-title">Allow this folder's .envrc?</strong>
    <p id="envrc-where" class="muted"></p>
    <pre id="envrc-content" class="envrc-preview" hidden></pre>
    <p id="envrc-clipped" class="muted" hidden>Showing the first 4 kB of the file.</p>
    <div class="panel-row">
      <button type="submit" value="cancel" autofocus>Cancel</button>
      <button type="submit" id="envrc-confirm" value="allow"></button>
    </div>
  </form>`;
document.body.append(envrcDialog);

const byId = (id: string) => document.getElementById(id) as HTMLElement;

/** The pending confirmation, resolved when the dialog closes or its buffer aborts. */
let asking: {
  resolve: (allowed: boolean) => void;
  cleanup: () => void;
} | null = null;

/** Extracts an UnallowedEnvrc payload from a failed JSON response or AnswerError. */
export function envrcOf(value: unknown): UnallowedEnvrc | null {
  const reply =
    value instanceof AnswerError
      ? value.reply
      : typeof value === "object" && value !== null
        ? (value as Record<string, unknown>)
        : undefined;
  const raw = reply?.envrc;
  if (typeof raw !== "object" || raw === null) return null;
  const { cwd, path, machine, content, clipped } = raw as Record<
    string,
    unknown
  >;
  if (
    typeof cwd !== "string" ||
    typeof path !== "string" ||
    typeof machine !== "string"
  ) {
    return null;
  }
  return {
    cwd,
    path,
    machine,
    ...(typeof content === "string" ? { content } : {}),
    ...(clipped === true ? { clipped: true } : {}),
  };
}

/**
 * Prompts Robert to allow `envrc` before continuing with `action` (such as
 * "start", "resume", "move", "restart", or "fork"). Resolves to true when
 * confirmed, or false when canceled or when `signal` aborts.
 */
export function askAllowEnvrc(
  envrc: UnallowedEnvrc,
  action: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (asking) {
    asking.resolve(false);
    asking.cleanup();
    if (envrcDialog.open) envrcDialog.close("cancel");
  }
  const sameDir = envrc.path === `${envrc.cwd.replace(/\/+$/, "")}/.envrc`;
  byId("envrc-where").textContent = sameDir
    ? `direnv has not allowed ${envrc.path} on ${envrc.machine}.`
    : `direnv has not allowed ${envrc.path} on ${envrc.machine} (for folder ${envrc.cwd}).`;
  const pre = byId("envrc-content");
  const hasContent =
    typeof envrc.content === "string" && envrc.content.length > 0;
  pre.hidden = !hasContent;
  pre.textContent = hasContent ? (envrc.content ?? "") : "";
  byId("envrc-clipped").hidden = !envrc.clipped;
  byId("envrc-confirm").textContent = `Allow and ${action}`;

  return new Promise((resolve) => {
    const onAbort = () => {
      if (asking !== current) return;
      asking = null;
      if (envrcDialog.open) envrcDialog.close("cancel");
      resolve(false);
    };
    const current = {
      resolve,
      cleanup: () => signal.removeEventListener("abort", onAbort),
    };
    asking = current;
    signal.addEventListener("abort", onAbort, { once: true });
    envrcDialog.returnValue = "";
    envrcDialog.showModal();
  });
}

envrcDialog.addEventListener("close", () => {
  if (envrcDialog.open) return;
  const current = asking;
  asking = null;
  if (!current) return;
  current.cleanup();
  current.resolve(envrcDialog.returnValue === "allow");
});

/** The dialog's keys while it is open: y confirms, n and C-g cancel, as ESC does. Returns whether it took the key. */
export function envrcDialogKey(name: string): boolean {
  if (!envrcDialog.open) return false;
  const answer =
    name === "y" ? "allow" : name === "n" || name === "C-g" ? "cancel" : "";
  if (answer) envrcDialog.close(answer);
  return answer !== "";
}
