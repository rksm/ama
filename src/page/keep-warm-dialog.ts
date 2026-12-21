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

interface KeepWarmTarget {
  machine: string;
  agent: AgentView;
}

interface ActiveTarget {
  targets: KeepWarmTarget[];
  skipped: number;
  notice: (text: string) => void;
  signal: AbortSignal;
}

let active: ActiveTarget | null = null;

/** Harness in `targets` with the shortest max keep-warm window, so one duration fits every target. */
function strictestHarness(targets: readonly KeepWarmTarget[]) {
  let picked = targets[0]?.agent.record.harness;
  for (const t of targets) {
    if (
      picked !== undefined &&
      maxKeepWarmMs(t.agent.record.harness) < maxKeepWarmMs(picked)
    ) {
      picked = t.agent.record.harness;
    }
  }
  return picked;
}

function updateHint(): void {
  const target = active;
  if (!target?.targets.length) return;
  const now = Date.now();
  const harness = strictestHarness(target.targets);
  const parsed = parseKeepWarmUntil(inputEl.value, now, harness);
  if ("error" in parsed) {
    hintEl.textContent = `Enter a duration (such as 2h, 4h, 90m) or clock time (such as 18:00), up to ${formatKeepWarmLeft(maxKeepWarmMs(harness))}.`;
    return;
  }
  const untilLabel = byText(parsed.until, now);
  if (target.targets.length > 1) {
    hintEl.textContent = `Keep ${target.targets.length} agents warm until ${untilLabel}.`;
    return;
  }
  const single = target.targets[0];
  if (!single) return;
  const { cache } = single.agent.record.runner;
  if (!cache || cache.life === null) {
    hintEl.textContent = `Until ${untilLabel}.`;
    return;
  }
  const model = single.agent.model?.model ?? single.agent.record.runner.model;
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
  const { targets, skipped, notice, signal } = target;
  if (targets.length === 1) {
    const single = targets[0];
    if (!single) return;
    const { machine, agent } = single;
    const name = agent.record.name ?? agent.record.id;
    const url = agentUrl(machine, agent.record.id, "keep-warm");
    try {
      await postJson(url, { until });
      if (until === null) {
        echo(`Stopped keeping ${name} warm`, false, signal);
      } else {
        const now = Date.now();
        const extra = skipped > 0 ? ` (${skipped} skipped)` : "";
        echo(
          `Keeping ${name} warm until ${byText(until, now)} (${formatKeepWarmLeft(until - now)})${extra}`,
          false,
          signal,
        );
      }
    } catch (err) {
      notice(`Keep cache warm failed: ${errorMessage(err)}`);
    }
    return;
  }
  const now = Date.now();
  const batch =
    until === null
      ? targets.filter((t) =>
          isKeepingWarm(t.agent.record.runner.keepWarm, now),
        )
      : targets;
  const results = await Promise.all(
    batch.map(async ({ machine, agent }) => {
      const name = agent.record.name ?? agent.record.id;
      try {
        await postJson(agentUrl(machine, agent.record.id, "keep-warm"), {
          until,
        });
        return undefined;
      } catch (err) {
        return `${name}: ${errorMessage(err)}`;
      }
    }),
  );
  if (signal.aborted) return;
  const failed = results.filter((e): e is string => e !== undefined);
  const ok = batch.length - failed.length;
  if (failed.length) {
    notice(`Keep cache warm failed: ${failed.join("; ")}`);
  }
  if (ok > 0) {
    const noun = ok === 1 ? "agent" : "agents";
    const extra = skipped > 0 ? ` (${skipped} skipped)` : "";
    if (until === null) {
      echo(`Stopped keeping ${ok} ${noun} warm${extra}`, false, signal);
    } else {
      const doneNow = Date.now();
      echo(
        `Keeping ${ok} ${noun} warm until ${byText(until, doneNow)} (${formatKeepWarmLeft(until - doneNow)})${extra}`,
        false,
        signal,
      );
    }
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
  skipped = 0,
): void {
  active = { targets: [{ machine, agent }], skipped, notice, signal };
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
  if (skipped > 0) {
    parts.push(
      `${skipped} other marked ${skipped === 1 ? "agent" : "agents"} skipped (cold or unsupported).`,
    );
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

/**
 * Opens the Keep cache warm dialog for multiple eligible marked agents.
 */
export function openKeepWarmDialogForAgents(
  notice: (text: string) => void,
  signal: AbortSignal,
  targets: KeepWarmTarget[],
  skipped = 0,
): void {
  if (!targets.length) return;
  if (targets.length === 1) {
    const only = targets[0];
    if (only)
      openKeepWarmDialog(notice, signal, only.machine, only.agent, skipped);
    return;
  }
  active = { targets, skipped, notice, signal };
  const now = Date.now();
  const harness = strictestHarness(targets);
  titleEl.textContent = `Keep cache warm — ${targets.length} marked agents`;
  presets.innerHTML = keepWarmPresets(harness)
    .map(
      (p) =>
        `<button type="button" class="keep-warm-preset" data-preset="${p}">${p}</button>`,
    )
    .join("");
  const keepingCount = targets.filter((t) =>
    isKeepingWarm(t.agent.record.runner.keepWarm, now),
  ).length;
  const parts: string[] = [
    `${targets.length} eligible marked agents${keepingCount > 0 ? ` (${keepingCount} keeping warm now)` : ""}.`,
  ];
  if (skipped > 0) {
    parts.push(
      `${skipped} ${skipped === 1 ? "agent" : "agents"} skipped (cold or unsupported).`,
    );
  }
  statusEl.textContent = parts.join(" ");
  stopBtn.hidden = keepingCount === 0;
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
    strictestHarness(target.targets),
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
