// The confirmation of a harness switch, on the conversation page: the model
// switch's pick of another profile, a model, and an effort comes here
// (HARNESS-SWITCH.org, "The server and the pages", D20). The server says
// what the next model gets (GET harness), and the dialog names it, as
// Rewind's and Close's dialogs do. An agent that holds nothing yet
// switches without it (D21). Over 90% of the next model's window it
// offers "Compact first", which has the agent's own harness compact, and
// "Switch anyway". The server sends the runner's request harness (POST
// harness), and the page then starts over with the new conversation.
// This module adds the dialog to the page, so no page holds its markup.

import { harnessName, type Side, sideName } from "../conversation/marker.ts";
import type { SwitchPlan } from "../server/harness.ts";
import { errorMessage } from "../shared/errors.ts";
import { agentUrl, postJson } from "./agent-panel.ts";
import { echo } from "./keyboard.ts";

const switchDialog = document.createElement("dialog");
switchDialog.id = "switch-dialog";
switchDialog.className = "modal confirm";
switchDialog.setAttribute("aria-labelledby", "switch-title");
// Cancel has the focus, so Enter does not switch by accident. askSwitch
// fills the texts, and shows the choice only over 90% of the window.
switchDialog.innerHTML = `
  <form method="dialog">
    <strong id="switch-title"></strong>
    <p id="switch-moves" class="close-work"></p>
    <p id="switch-profile" class="muted"></p>
    <p id="switch-gets"></p>
    <p id="switch-loses"></p>
    <p>The first turn has no prompt cache, so it pays for all of it.</p>
    <p id="switch-large" class="switch-large"></p>
    <fieldset id="switch-choice">
      <legend>Before the switch</legend>
      <label><input type="radio" name="how" value="compact" checked /> Compact first<small id="switch-compact"></small></label>
      <label><input type="radio" name="how" value="switch" /> Switch anyway<small id="switch-anyway"></small></label>
    </fieldset>
    <p id="switch-no-compact"></p>
    <div class="panel-row">
      <button type="submit" value="cancel" autofocus>Cancel</button>
      <button type="submit" value="switch">Switch</button>
    </div>
  </form>`;
document.body.append(switchDialog);

const byId = (id: string) =>
  switchDialog.querySelector(`#${id}`) as HTMLElement;

/** What a switch names: the agent, its side now, and the pick. */
export interface SwitchPick {
  machine: string;
  pane: string;
  /** The conversation that the switch was made for: the record's. */
  conversation: string;
  /** The agent's program and model now. */
  from: Side;
  profile: { name: string; harness: string };
  /** The picked model: its ID for the server, and its name for people. */
  model: { id: string; model: string };
  effort: string | null;
}

/** The switch that the open dialog asks about, and the notice and the signal of the buffer that asked. */
let switching: {
  pick: SwitchPick;
  /** Whether the dialog offers Compact first. */
  compacts: boolean;
  notice: (text: string) => void;
  signal: AbortSignal;
} | null = null;
/** Counts the asks. A slow answer for an earlier ask opens no dialog. */
let asks = 0;

const count = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** A list for a sentence, as "a, b, and c". */
const listed = (items: string[]) =>
  items.length < 3
    ? items.join(" and ")
    : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;

/**
 * Asks the server what the switch hands over, and opens the dialog. When
 * the agent cannot switch now, as while a turn runs, and when a request
 * fails, `notice` says why, the calling buffer's, with the conversation
 * when the switch of an agent that holds nothing yet failed. When the buffer's
 * `signal` aborts, the dialog does not open, or closes without a switch.
 */
export async function askSwitch(
  pick: SwitchPick,
  notice: (text: string, from?: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const ask = ++asks;
  const query = new URLSearchParams({
    profile: pick.profile.name,
    model: pick.model.id,
    ...(pick.effort && { effort: pick.effort }),
  });
  echo("Counting what the next model gets…", true, signal);
  let plan: SwitchPlan;
  try {
    const res = await fetch(
      agentUrl(pick.machine, pick.pane, `harness?${query}`),
      { signal },
    );
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    plan = reply;
  } catch (err) {
    if (!signal.aborted && ask === asks) {
      echo("");
      notice(`Switching failed: ${errorMessage(err)}`);
    }
    return;
  }
  if (signal.aborted || ask !== asks || switchDialog.open) return;
  echo("");
  if (!plan.counts || plan.estimate === null) {
    notice(`The agent cannot switch now: ${plan.refused ?? "no counts"}`);
    return;
  }
  // An agent that holds nothing yet loses nothing, so no confirmation. When
  // its switch fails, its old harness starts new, in a new session.
  if (plan.empty) {
    await sendSwitch(
      pick,
      false,
      (text) => notice(text, pick.conversation),
      signal,
    );
    return;
  }
  const to = harnessName(pick.profile.harness);
  const next = pick.model.model;
  const old = pick.from.model ?? "the old model";
  const { counts, estimate, window } = plan;
  byId("switch-title").textContent =
    `Switch this agent to ${pick.profile.name} (${to})?`;
  byId("switch-moves").textContent =
    `${sideName(pick.from)} → ${to} · ${next}${pick.effort ? `, ${pick.effort}` : ""}`;
  byId("switch-profile").textContent = plan.permissionMode
    ? `Profile ${pick.profile.name}, permission mode ${plan.permissionMode}.`
    : `Profile ${pick.profile.name}.`;
  const images = counts.imagesLeftOut
    ? `${count(counts.imagesKept, "image")}, and ${count(counts.imagesLeftOut, "older image")} as a note`
    : count(counts.imagesKept, "image");
  const tokens = window
    ? `about ${count(estimate, "token")} of ${window.toLocaleString("en-US")}`
    : `about ${count(estimate, "token")}`;
  const shortened = counts.shortened
    ? `, ${counts.shortened.toLocaleString("en-US")} of them shortened`
    : "";
  byId("switch-gets").textContent =
    `${next} gets the conversation since the last compaction: ${count(counts.prompts, "prompt")}, ${count(counts.replies, "reply", "replies")}, ${count(counts.calls, "tool call")}${shortened}, and ${images}, ${tokens}.`;
  const tasks = plan.background;
  byId("switch-loses").textContent =
    `It does not get ${old}'s reasoning.${tasks.length ? ` ${tasks.length === 1 ? "The background task" : "The background tasks"} ${listed(tasks)} ${tasks.length === 1 ? "ends" : "end"}, as at a Restart.` : ""}`;
  const compacts = plan.tooLarge && plan.canCompact;
  const large = byId("switch-large");
  large.hidden = !plan.tooLarge;
  large.textContent = window
    ? `That is ${Math.round((100 * estimate) / window)}% of ${next}'s window. ${to} would compact it by itself soon, and its summary keeps only what fits.`
    : "";
  byId("switch-choice").hidden = !compacts;
  byId("switch-compact").textContent =
    `${harnessName(pick.from.harness)} compacts with all of ${old}'s window, and then the agent moves.`;
  byId("switch-anyway").textContent =
    `${to} gets all ${count(estimate, "token")} and compacts by itself.`;
  const noCompact = byId("switch-no-compact");
  noCompact.hidden = !plan.tooLarge || plan.canCompact;
  noCompact.textContent = `${harnessName(pick.from.harness)} cannot compact on a prompt, so the agent moves as it is.`;
  const asked = { pick, compacts, notice, signal };
  switching = asked;
  signal.addEventListener("abort", () => {
    if (switching !== asked) return;
    switching = null;
    switchDialog.close();
  });
  // Back to Compact first.
  switchDialog.querySelector("form")?.reset();
  switchDialog.returnValue = "";
  switchDialog.showModal();
}

// The form closes the dialog with the button's value. Escape leaves "".
switchDialog.addEventListener("close", async () => {
  // The browser fires a close event in a task of its own. When the dialog
  // opened again before it came, the event belongs to the earlier showing.
  if (switchDialog.open) return;
  const asked = switching;
  switching = null;
  if (!asked || switchDialog.returnValue !== "switch") return;
  const compact =
    asked.compacts &&
    switchDialog.querySelector<HTMLInputElement>("input[value=compact]")
      ?.checked === true;
  await sendSwitch(asked.pick, compact, asked.notice, asked.signal);
});

/** Sends the switch, or with `compact` its compaction first, and says how it went. */
async function sendSwitch(
  pick: SwitchPick,
  compact: boolean,
  notice: (text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const where = `${pick.profile.name} (${harnessName(pick.profile.harness)})`;
  echo(
    compact
      ? `Asking ${harnessName(pick.from.harness)} to compact first…`
      : `Switching to ${where}…`,
    true,
    signal,
  );
  try {
    // The page's ID goes with each resend, so the agent switches once.
    const answer = await postJson<{ ok: true; compacting?: boolean }>(
      agentUrl(pick.machine, pick.pane, "harness"),
      {
        profile: pick.profile.name,
        model: pick.model.id,
        effort: pick.effort,
        conversation: pick.conversation,
        compact,
      },
      signal,
    );
    // A switch that went through starts the page over (conversation.ts).
    echo(
      answer.compacting
        ? `The agent compacts, and then moves to ${where}.`
        : "",
      false,
      signal,
    );
  } catch (err) {
    if (signal.aborted) return;
    echo("");
    notice(`Switching to ${where} failed: ${errorMessage(err)}`);
  }
}

/** The dialog's keys while it is open: y confirms, n and C-g cancel, as ESC does. Returns whether it took the key. */
export function switchDialogKey(name: string): boolean {
  if (!switchDialog.open) return false;
  const answer =
    name === "y" ? "switch" : name === "n" || name === "C-g" ? "cancel" : "";
  if (answer) switchDialog.close(answer);
  return answer !== "";
}
