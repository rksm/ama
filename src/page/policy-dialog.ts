// The modal dialog for viewing and editing an agent's inter-agent communication
// and wait policy live (BRIEF.org, "Communication policies"), plus reusable
// policy field markup and bindings shared with the Start Agent dialog.
// Added to the document once, so no buffer holds its markup; keyboard.ts handles
// C-g while it is open.

import type { AgentView } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type AgentPolicy,
  formatCooldownLeft,
  formatPolicyDuration,
  hasPolicy,
  normalizePolicy,
  POLICY_PRESETS,
  parseAllowSteer,
  parseMaxWaits,
  parsePolicyDuration,
  parsePolicyList,
  policyCooldownRemaining,
  policySummaryLines,
  violatingWaits,
} from "../view/policy.ts";
import { agentUrl, postJson } from "./agent-panel.ts";
import { esc } from "./html.ts";
import { echo } from "./keyboard.ts";

/** Reusable markup for the 6 policy fields + presets, scoped by `prefix`. */
export function policyFieldsHtml(prefix: string): string {
  const presets = POLICY_PRESETS.map(
    (p) =>
      `<button type="button" class="policy-preset" data-preset="${esc(p.id)}" title="${esc(p.description)}">${esc(p.label)}</button>`,
  ).join("");
  return `
    <div class="panel-row policy-presets" aria-label="Policy presets">${presets}</div>
    <label>
      Outbound allowlist (allowPrompt)
      <input type="text" id="${prefix}-allow-prompt" placeholder='blank = any · "none" = disabled · IDs, MACHINE:ID, parent, children' spellcheck="false" autocomplete="off" />
    </label>
    <label>
      Inbound allowlist (allowFrom, human always allowed)
      <input type="text" id="${prefix}-allow-from" placeholder='blank = any · "none" = human only · IDs, MACHINE:ID, parent, children' spellcheck="false" autocomplete="off" />
    </label>
    <div class="policy-grid">
      <label>
        Prompt cooldown
        <input type="text" id="${prefix}-prompt-cooldown" placeholder="e.g. 30m, 1h" spellcheck="false" autocomplete="off" />
      </label>
      <label>
        Steer (--steer)
        <div class="policy-steer-row">
          <select id="${prefix}-allow-steer-mode">
            <option value="allow">Allow</option>
            <option value="deny">Disabled</option>
            <option value="cooldown">Cooldown</option>
          </select>
          <input type="text" id="${prefix}-allow-steer-dur" placeholder="e.g. 2h" spellcheck="false" autocomplete="off" hidden />
        </div>
      </label>
      <label>
        Max active waits
        <input type="text" id="${prefix}-max-waits" inputmode="numeric" placeholder="e.g. 1 (0 = off)" spellcheck="false" autocomplete="off" />
      </label>
      <label>
        Min wait interval
        <input type="text" id="${prefix}-min-wait-interval" placeholder="e.g. 30m, 1h" spellcheck="false" autocomplete="off" />
      </label>
    </div>
    <p id="${prefix}-error" class="error" hidden></p>`;
}

export interface PolicyFieldController {
  fill(policy: AgentPolicy | null | undefined): void;
  read(): { policy: AgentPolicy | null } | { error: string };
  reset(): void;
  setError(text: string): void;
  focusFirst(): void;
}

/** Wires preset buttons, steer mode toggle, and parsing for a `policyFieldsHtml` block. */
export function bindPolicyFields(
  root: ParentNode,
  prefix: string,
  options?: { signal?: AbortSignal; onChange?: () => void },
): PolicyFieldController {
  const signal = options?.signal;
  const onChange = options?.onChange;
  const q = <T extends HTMLElement>(id: string): T =>
    root.querySelector(`#${prefix}-${id}`) as T;

  const allowPromptEl = q<HTMLInputElement>("allow-prompt");
  const allowFromEl = q<HTMLInputElement>("allow-from");
  const promptCooldownEl = q<HTMLInputElement>("prompt-cooldown");
  const steerModeEl = q<HTMLSelectElement>("allow-steer-mode");
  const steerDurEl = q<HTMLInputElement>("allow-steer-dur");
  const maxWaitsEl = q<HTMLInputElement>("max-waits");
  const minWaitEl = q<HTMLInputElement>("min-wait-interval");
  const errorEl = q<HTMLElement>("error");

  function syncSteerVisibility(): void {
    steerDurEl.hidden = steerModeEl.value !== "cooldown";
  }

  function setError(text: string): void {
    errorEl.textContent = text;
    errorEl.hidden = !text;
  }

  function formatList(list: string[] | null | undefined): string {
    if (list === null || list === undefined) return "";
    if (list.length === 0) return "none";
    return list.join(", ");
  }

  function fill(policy: AgentPolicy | null | undefined): void {
    const p = normalizePolicy(policy);
    allowPromptEl.value = formatList(p?.allowPrompt);
    allowFromEl.value = formatList(p?.allowFrom);
    promptCooldownEl.value =
      typeof p?.promptCooldown === "number"
        ? formatPolicyDuration(p.promptCooldown)
        : "";
    if (p?.allowSteer === false) {
      steerModeEl.value = "deny";
      steerDurEl.value = "";
    } else if (typeof p?.allowSteer === "number") {
      steerModeEl.value = "cooldown";
      steerDurEl.value = formatPolicyDuration(p.allowSteer);
    } else {
      steerModeEl.value = "allow";
      steerDurEl.value = "";
    }
    syncSteerVisibility();
    maxWaitsEl.value =
      typeof p?.maxWaits === "number" ? String(p.maxWaits) : "";
    minWaitEl.value =
      typeof p?.minWaitInterval === "number"
        ? formatPolicyDuration(p.minWaitInterval)
        : "";
    setError("");
  }

  function read(): { policy: AgentPolicy | null } | { error: string } {
    const next: AgentPolicy = {};

    const out = parsePolicyList(allowPromptEl.value, "Outbound allowlist");
    if ("error" in out) return out;
    if (out.list !== null) next.allowPrompt = out.list;

    const inc = parsePolicyList(allowFromEl.value, "Inbound allowlist");
    if ("error" in inc) return inc;
    if (inc.list !== null) next.allowFrom = inc.list;

    const cd = parsePolicyDuration(promptCooldownEl.value, "Prompt cooldown");
    if ("error" in cd) return cd;
    if (cd.ms !== null) next.promptCooldown = cd.ms;

    if (steerModeEl.value === "deny") {
      next.allowSteer = false;
    } else if (steerModeEl.value === "cooldown") {
      const rawDur = steerDurEl.value.trim();
      if (!rawDur) {
        return { error: "Steer cooldown needs a duration (e.g. 2h)" };
      }
      const st = parseAllowSteer(rawDur);
      if ("error" in st) return st;
      if (st.value !== null && st.value !== true) next.allowSteer = st.value;
    }

    const mw = parseMaxWaits(maxWaitsEl.value);
    if ("error" in mw) return mw;
    if (mw.max !== null) next.maxWaits = mw.max;

    const mi = parsePolicyDuration(minWaitEl.value, "Min wait interval");
    if ("error" in mi) return mi;
    if (mi.ms !== null) next.minWaitInterval = mi.ms;

    return { policy: normalizePolicy(next) };
  }

  function reset(): void {
    fill(null);
  }

  const notify = () => {
    setError("");
    onChange?.();
  };

  for (const el of [
    allowPromptEl,
    allowFromEl,
    promptCooldownEl,
    steerDurEl,
    maxWaitsEl,
    minWaitEl,
  ]) {
    el.addEventListener("input", notify, { signal });
  }
  steerModeEl.addEventListener(
    "change",
    () => {
      syncSteerVisibility();
      if (!steerDurEl.hidden && !steerDurEl.value.trim()) {
        steerDurEl.focus();
      }
      notify();
    },
    { signal },
  );

  const presetsRow = root.querySelector(".policy-presets");
  presetsRow?.addEventListener(
    "click",
    (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(
        ".policy-preset",
      );
      const id = btn?.dataset.preset;
      const preset = POLICY_PRESETS.find((p) => p.id === id);
      if (!preset) return;
      // Merge preset onto any allowlists the user already typed unless the preset overrides them.
      const current = read();
      const base = "error" in current ? {} : (current.policy ?? {});
      fill({ ...base, ...preset.policy });
      notify();
    },
    { signal },
  );

  return {
    fill,
    read,
    reset,
    setError,
    focusFirst: () => allowPromptEl.focus(),
  };
}

// ---------------------------------------------------------------------------
// Live policy editor modal (added once to document.body)

const dialog = document.createElement("dialog");
dialog.id = "policy-dialog";
dialog.className = "modal";
dialog.setAttribute("aria-labelledby", "policy-title");
dialog.innerHTML = `
  <form method="dialog">
    <strong id="policy-title">Communication policy</strong>
    <p id="policy-agent" class="muted"></p>
    <p id="policy-status" class="muted"></p>
    ${policyFieldsHtml("policy-edit")}
    <p id="policy-wait-preview" class="policy-wait-preview" hidden></p>
    <div class="panel-row">
      <button type="submit" value="save">Save</button>
      <button type="submit" id="policy-clear" value="clear" formnovalidate hidden>Clear all</button>
      <button type="submit" value="cancel" formnovalidate>Cancel</button>
    </div>
  </form>`;
document.body.append(dialog);

const agentEl = dialog.querySelector("#policy-agent") as HTMLElement;
const statusEl = dialog.querySelector("#policy-status") as HTMLElement;
const waitPreviewEl = dialog.querySelector(
  "#policy-wait-preview",
) as HTMLElement;
const clearBtn = dialog.querySelector("#policy-clear") as HTMLButtonElement;

interface ActivePolicyTarget {
  machine: string;
  agent: AgentView;
  notice: (text: string) => void;
  signal: AbortSignal;
}

let active: ActivePolicyTarget | null = null;
let countdownTimer: ReturnType<typeof setInterval> | null = null;

function stopCountdown(): void {
  if (countdownTimer !== null) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function updateStatus(): void {
  const target = active;
  if (!target) return;
  const { policy, policyState } = target.agent.record.runner;
  const lines = policySummaryLines(policy);
  if (lines.length === 0) {
    statusEl.textContent = "Currently unrestricted.";
    return;
  }
  const rem = policyCooldownRemaining(policy, policyState, Date.now());
  const parts: string[] = [];
  if (rem.promptMs > 0) {
    parts.push(`Prompt cooldown: ${formatCooldownLeft(rem.promptMs)} left`);
  }
  if (rem.steerMs > 0) {
    parts.push(`Steer cooldown: ${formatCooldownLeft(rem.steerMs)} left`);
  }
  statusEl.textContent =
    parts.length > 0
      ? `Active (${lines.length} ${lines.length === 1 ? "rule" : "rules"}) · ${parts.join(" · ")}`
      : `Active (${lines.length} ${lines.length === 1 ? "rule" : "rules"}) · no cooldown active`;
}

function updateWaitPreview(): void {
  const target = active;
  if (!target) return;
  const waits = target.agent.record.runner.waits ?? [];
  if (waits.length === 0) {
    waitPreviewEl.hidden = true;
    return;
  }
  const parsed = fields.read();
  if ("error" in parsed) {
    waitPreviewEl.hidden = true;
    return;
  }
  const cancelled = violatingWaits(waits, parsed.policy);
  if (cancelled.length === 0) {
    waitPreviewEl.hidden = true;
    return;
  }
  const noun = cancelled.length === 1 ? "wait" : "waits";
  waitPreviewEl.textContent = `Saving will cancel ${cancelled.length} active ${noun}: ${cancelled.join(", ")}`;
  waitPreviewEl.hidden = false;
}

const fields = bindPolicyFields(dialog, "policy-edit", {
  onChange: updateWaitPreview,
});

dialog.querySelector("form")?.addEventListener("submit", async (e) => {
  const submitter = (e.submitter as HTMLButtonElement | null)?.value;
  const target = active;
  if (!target || submitter === "cancel") return;

  if (submitter === "clear") {
    e.preventDefault();
    try {
      await postJson(
        agentUrl(target.machine, target.agent.record.id, "policy"),
        {
          clear: true,
        },
      );
      dialog.close();
      if (!target.signal.aborted) {
        const name = target.agent.record.name ?? target.agent.record.id;
        echo(`Cleared policy for ${name}`, false, target.signal);
      }
    } catch (err) {
      fields.setError(errorMessage(err));
    }
    return;
  }

  e.preventDefault();
  const parsed = fields.read();
  if ("error" in parsed) {
    fields.setError(parsed.error);
    return;
  }
  try {
    const res = await postJson<{
      policy: AgentPolicy | null;
      cancelledWaits?: string[];
    }>(agentUrl(target.machine, target.agent.record.id, "policy"), {
      policy: parsed.policy,
    });
    dialog.close();
    if (!target.signal.aborted) {
      const name = target.agent.record.name ?? target.agent.record.id;
      const cancelled = res.cancelledWaits ?? [];
      const extra =
        cancelled.length > 0
          ? ` (cancelled ${cancelled.length} ${cancelled.length === 1 ? "wait" : "waits"})`
          : "";
      echo(
        res.policy
          ? `Updated policy for ${name}${extra}`
          : `Cleared policy for ${name}`,
        false,
        target.signal,
      );
    }
  } catch (err) {
    fields.setError(errorMessage(err));
  }
});

dialog.addEventListener("close", () => {
  if (dialog.open) return;
  stopCountdown();
  active = null;
});

/** Opens the Communication Policy modal for a live agent. */
export function openPolicyDialog(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  agent: AgentView,
): void {
  if (agent.record.runner.closed) {
    notice(
      "Cannot edit policy of a closed agent from the page (use `ama agent policy`).",
    );
    return;
  }
  active = { machine, agent, notice, signal };
  const name = agent.record.name ?? agent.record.id;
  agentEl.textContent =
    name === agent.record.id ? name : `${name} (${agent.record.id})`;
  fields.fill(agent.record.runner.policy);
  clearBtn.hidden = !hasPolicy(agent.record.runner.policy);
  updateStatus();
  updateWaitPreview();
  stopCountdown();
  countdownTimer = setInterval(updateStatus, 1000);
  signal.addEventListener(
    "abort",
    () => {
      if (active?.signal === signal && dialog.open) dialog.close();
    },
    { once: true },
  );
  dialog.showModal();
  fields.focusFirst();
}
