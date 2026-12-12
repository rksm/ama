// The modal dialog for keeping an agent's prompt cache warm until
// a chosen duration or clock time, or stopping an active keep-warm schedule
// (BRIEF.org, "Keep cache warm"). Added to the document once, so no buffer
// holds its markup; keyboard.ts handles C-g while it is open.

import type { AgentView } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  DEFAULT_KEEP_WARM_DURATION,
  formatKeepWarmLeft,
  isKeepingWarm,
  keepWarmEstimate,
  keepWarmPresets,
  maxKeepWarmMs,
  parseKeepWarmUntil,
} from "../view/keep-warm.ts";
import { snapshotPrice } from "../view/quota.ts";
import { fmt } from "../view/stats.ts";
import { cacheClock, cacheState } from "../view/view.ts";
import { byText } from "../view/waits.ts";
import { agentUrl, postJson } from "./agent-panel.ts";
import { echo } from "./keyboard.ts";
import { store } from "./store.ts";

const dialog = document.createElement("dialog");
dialog.id = "keep-warm-dialog";
dialog.className = "modal";
dialog.setAttribute("aria-labelledby", "keep-warm-title");
dialog.innerHTML = `
  <form method="dialog">
    <strong id="keep-warm-title">Keep cache warm</strong>
    <p id="keep-warm-status" class="muted"></p>
    <div class="panel-row keep-warm-presets" aria-label="Quick durations"></div>
    <label>
      Keep warm for / until
      <input type="text" id="keep-warm-input" placeholder="e.g. 2h, 4h, 90m, 18:00" spellcheck="false" autocomplete="off" />
    </label>
    <p id="keep-warm-hint" class="muted"></p>
    <p id="keep-warm-error" class="error" hidden></p>
    <div class="panel-row">
      <button type="submit" value="set">Keep warm</button>
      <button type="submit" id="keep-warm-stop" value="stop" hidden>Stop</button>
      <button type="submit" value="cancel">Cancel</button>
    </div>
  </form>`;
document.body.append(dialog);

const presets = dialog.querySelector(".keep-warm-presets") as HTMLElement;
const titleEl = dialog.querySelector("#keep-warm-title") as HTMLElement;
const statusEl = dialog.querySelector("#keep-warm-status") as HTMLElement;
const inputEl = dialog.querySelector("#keep-warm-input") as HTMLInputElement;
const hintEl = dialog.querySelector("#keep-warm-hint") as HTMLElement;
const errorEl = dialog.querySelector("#keep-warm-error") as HTMLElement;
const stopBtn = dialog.querySelector("#keep-warm-stop") as HTMLButtonElement;

interface ActiveTarget {
  machine: string;
  agent: AgentView;
  notice: (text: string) => void;
  signal: AbortSignal;
}

let active: ActiveTarget | null = null;

function updateHint(): void {
  const target = active;
  if (!target) return;
  const { harness, runner } = target.agent.record;
  const { cache } = runner;
  const now = Date.now();
  const parsed = parseKeepWarmUntil(inputEl.value, now, harness);
  if ("error" in parsed) {
    hintEl.textContent = `Enter a duration (such as 2h, 4h, 90m) or clock time (such as 18:00), up to ${formatKeepWarmLeft(maxKeepWarmMs(harness))}.`;
    return;
  }
  const untilLabel = byText(parsed.until, now);
  if (!cache || cache.life === null) {
    hintEl.textContent = `Until ${untilLabel}.`;
    return;
  }
  const model = target.agent.model?.model ?? runner.model;
  const price = model ? snapshotPrice(model, store.prices) : null;
  const est = keepWarmEstimate(cache, parsed.until, now, price, harness);
  if (est.pings === 0) {
    hintEl.textContent = `Until ${untilLabel} — current cache already covers this (no refresh needed).`;
    return;
  }
  const refreshes = `${est.pings} ${est.pings === 1 ? "refresh" : "refreshes"}`;
  if (est.pingUsd !== null && est.coldUsd !== null) {
    hintEl.textContent = `Until ${untilLabel} (~${refreshes}, ≈ ${fmt.usd(est.pingUsd)} vs ${fmt.usd(est.coldUsd)} cold miss).`;
  } else {
    hintEl.textContent = `Until ${untilLabel} (~${refreshes}).`;
  }
}

async function sendKeepWarm(
  target: ActiveTarget,
  until: number | null,
): Promise<void> {
  const { machine, agent, notice, signal } = target;
  const name = agent.record.name ?? agent.record.id;
  const url = agentUrl(machine, agent.record.id, "keep-warm");
  try {
    await postJson(url, { until });
    if (until === null) {
      echo(`Stopped keeping ${name} warm`, false, signal);
    } else {
      const now = Date.now();
      echo(
        `Keeping ${name} warm until ${byText(until, now)} (${formatKeepWarmLeft(until - now)})`,
        false,
        signal,
      );
    }
  } catch (err) {
    notice(`Keep cache warm failed: ${errorMessage(err)}`);
  }
}

/**
 * Opens the Keep cache warm dialog for an agent with a warm cache
 * (or an already-active keep-warm schedule).
 */
export function openKeepWarmDialog(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  agent: AgentView,
): void {
  active = { machine, agent, notice, signal };
  const now = Date.now();
  const name = agent.record.name ?? agent.record.id;
  const { cache, keepWarm } = agent.record.runner;
  titleEl.textContent = `Keep cache warm — ${name}`;

  presets.innerHTML = keepWarmPresets(agent.record.harness)
    .map(
      (p) =>
        `<button type="button" class="keep-warm-preset" data-preset="${p}">${p}</button>`,
    )
    .join("");
  const parts: string[] = [];
  if (cache) {
    const k = `${Math.round(cache.prompt / 1000)}k`;
    const state = cacheState(cache, agent.record.status === "working", now);
    if (state.kind === "warm") {
      const tilde = state.estimated ? "~" : "";
      parts.push(
        `Cache (${k} tokens) is ${state.estimated ? "estimated " : ""}warm until ${tilde}${cacheClock(state.until)} (${tilde}${formatKeepWarmLeft(state.until - now)}).`,
      );
    } else if (state.kind === "share") {
      parts.push(`Cache (${k} tokens) is active while the agent works.`);
    } else {
      parts.push(`Cache (${k} tokens) is cold.`);
    }
  }
  const keeping = isKeepingWarm(keepWarm, now);
  if (keeping) {
    const pings =
      keepWarm.pings > 0
        ? ` (${keepWarm.pings} ${keepWarm.pings === 1 ? "refresh" : "refreshes"} so far)`
        : "";
    parts.push(`Keeping warm until ${byText(keepWarm.until, now)}${pings}.`);
  }
  statusEl.textContent = parts.join(" ");
  stopBtn.hidden = !keeping;
  inputEl.value = DEFAULT_KEEP_WARM_DURATION;
  errorEl.textContent = "";
  errorEl.hidden = true;
  updateHint();
  dialog.showModal();
  inputEl.focus();
  inputEl.select();
}

inputEl.addEventListener("input", () => {
  if (!errorEl.hidden) {
    errorEl.textContent = "";
    errorEl.hidden = true;
  }
  updateHint();
});

presets.addEventListener("click", (e) => {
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
  if (action === "stop") {
    inputEl.blur();
    void sendKeepWarm(target, null);
    return;
  }
  const parsed = parseKeepWarmUntil(
    inputEl.value,
    Date.now(),
    target.agent.record.harness,
  );
  if ("error" in parsed) {
    e.preventDefault();
    errorEl.textContent = parsed.error;
    errorEl.hidden = false;
    inputEl.focus();
    return;
  }
  inputEl.blur();
  void sendKeepWarm(target, parsed.until);
});

dialog.addEventListener("close", () => {
  if (dialog.open) return;
  active = null;
});

/** Closes the Keep cache warm dialog on C-g, as ESC does. Returns whether it took the key. */
export function keepWarmDialogKey(name: string): boolean {
  if (!dialog.open || name !== "C-g") return false;
  dialog.close("cancel");
  inputEl.blur();
  return true;
}
