// The modal dialog for overriding config.yaml's stale-days dynamically, and
// resetting the override back to the config value. This module adds the dialog
// to the document once, so no buffer holds its markup, and keyboard.ts runs
// its commands from any page.

import { errorMessage } from "../shared/errors.ts";
import {
  formatStaleAge,
  formatStaleInput,
  parseStaleAge,
} from "../view/view.ts";
import { store } from "./store.ts";

const staleDialog = document.createElement("dialog");
staleDialog.id = "stale-dialog";
staleDialog.className = "modal";
staleDialog.setAttribute("aria-labelledby", "stale-title");
staleDialog.innerHTML = `
  <form method="dialog">
    <strong id="stale-title">Stale age</strong>
    <p id="stale-status" class="muted"></p>
    <label>
      Age without activity
      <input type="text" id="stale-age-input" placeholder="e.g. 7, 0.5, 12h, 3d" spellcheck="false" autocomplete="off" />
    </label>
    <p id="stale-hint" class="muted">Days by default, or use m, h, d, w (such as 30m, 12h, 3d, 2w, 0.5).</p>
    <p id="stale-error" class="error" hidden></p>
    <div class="panel-row">
      <button type="submit" value="set">Set</button>
      <button type="submit" id="stale-reset" value="reset">Reset to config</button>
      <button type="submit" value="cancel">Cancel</button>
    </div>
  </form>`;
document.body.append(staleDialog);

const statusEl = staleDialog.querySelector("#stale-status") as HTMLElement;
const ageInput = staleDialog.querySelector(
  "#stale-age-input",
) as HTMLInputElement;
const errorEl = staleDialog.querySelector("#stale-error") as HTMLElement;
const resetButton = staleDialog.querySelector(
  "#stale-reset",
) as HTMLButtonElement;

/** Echo callback supplied by the caller that opened the dialog. */
let currentEcho: (text: string) => void = () => {};

/** Sends a stale-days override (or null to reset to config) to the server. */
async function saveStaleOverride(
  days: number | null,
  onEcho: (text: string) => void,
): Promise<void> {
  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ staleDaysOverride: days }),
    });
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    const configLabel = formatStaleAge(store.configStaleDays);
    if (days === null) {
      onEcho(`Stale age reset to config (${configLabel})`);
    } else {
      onEcho(
        `Stale age set to ${formatStaleAge(days)} (overrides config's ${configLabel})`,
      );
    }
  } catch (err) {
    onEcho(`Could not change stale age: ${errorMessage(err)}`);
  }
}

/**
 * Opens the Stale age dialog pre-filled with the current effective stale age.
 * Submitting sets an override; Reset clears the override back to config.yaml.
 */
export function openStaleDialog(onEcho: (text: string) => void): void {
  currentEcho = onEcho;
  const configDays = store.configStaleDays;
  const overrideDays = store.settings.staleDaysOverride;
  const effectiveDays = store.staleDays;
  statusEl.textContent =
    overrideDays !== null
      ? `Currently ${formatStaleAge(overrideDays)} (overriding config.yaml's ${formatStaleAge(configDays)}).`
      : `Currently ${formatStaleAge(configDays)} (from config.yaml).`;
  resetButton.textContent = `Reset to config (${formatStaleAge(configDays)})`;
  resetButton.disabled = overrideDays === null;
  ageInput.value = formatStaleInput(effectiveDays);
  errorEl.textContent = "";
  errorEl.hidden = true;
  staleDialog.showModal();
  ageInput.focus();
  ageInput.select();
}

/** Resets any dynamic stale-age override back to config.yaml's stale-days. */
export async function resetStaleAge(
  onEcho: (text: string) => void,
): Promise<void> {
  if (store.settings.staleDaysOverride === null) {
    onEcho(
      `Stale age already uses config (${formatStaleAge(store.configStaleDays)})`,
    );
    return;
  }
  await saveStaleOverride(null, onEcho);
}

ageInput.addEventListener("input", () => {
  if (!errorEl.hidden) {
    errorEl.textContent = "";
    errorEl.hidden = true;
  }
});

staleDialog.querySelector("form")?.addEventListener("submit", (e) => {
  const action = (e.submitter as HTMLButtonElement | null)?.value;
  if (action === "reset") {
    ageInput.blur();
    void resetStaleAge(currentEcho);
    return;
  }
  if (action !== "set") {
    ageInput.blur();
    return;
  }
  const parsed = parseStaleAge(ageInput.value);
  if ("error" in parsed) {
    e.preventDefault();
    errorEl.textContent = parsed.error;
    errorEl.hidden = false;
    ageInput.focus();
    return;
  }
  ageInput.blur();
  void saveStaleOverride(parsed.days, currentEcho);
});

/** Closes the Stale age dialog on C-g, as ESC does. Returns whether it took the key. */
export function staleDialogKey(name: string): boolean {
  if (!staleDialog.open || name !== "C-g") return false;
  staleDialog.close("cancel");
  ageInput.blur();
  return true;
}
