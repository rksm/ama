// The three forms of the Routines pages (ROUTINES.org, "The pages"):
//
// - "Start routine", from the palette: the machine, the routine's name, what
//   it should do, and whether its runs start in the sandbox (D9). Without a
//   schedule, the server makes the routine and its keeper (D2), who gets the
//   task and whose conversation then shows. With a schedule or a deadline,
//   the machine makes the routine from it and the task and turns it on,
//   without a keeper (D69), and the routine's page shows.
// - "Rename routine": its new name, by the same rule. The machine moves
//   the routine (`ama routine rename`), and the window shows it at its new
//   address.
// - A correction of a run's result, from the log book's "wrong": Robert's
//   one line, and where it goes (D6, D7): the run that erred, by default,
//   the keeper, or a new agent with a profile, a model, and an effort that
//   he picks (D19).
//
// ESC and C-g close a form, on any page. This module adds both dialogs
// to the page once, so no buffer holds their markup.

import type { RoutinesJson } from "../server/routines.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  ROUTINE_LIMITS,
  type RoutineLimit,
  type RoutineView,
  routineAddress,
  routineNameError,
} from "../view/routines.ts";
import { conversationAddress } from "../view/view.ts";
import { postJson } from "./agent-panel.ts";
import { go } from "./frame.ts";
import { esc } from "./html.ts";
import { echo } from "./keyboard.ts";
import { routineAction } from "./routines-actions.ts";
import { apply, store } from "./store.ts";

function dialog(id: string, html: string): HTMLDialogElement {
  const node = document.createElement("dialog");
  node.id = id;
  node.className = "modal confirm routine-form";
  node.innerHTML = `<form method="dialog">${html}</form>`;
  // C-g closes the form as ESC does. The page's key handler on document
  // leaves a key that a dialog took.
  node.addEventListener("keydown", (e) => {
    if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === "g") {
      e.preventDefault();
      node.close();
      // The dialog gives the focus back, and after a close inside a keydown
      // Chrome on Linux types nothing into that field until it gets the
      // focus anew (docs/lessons.md), as closePalette does.
      const back = document.activeElement;
      if (back instanceof HTMLElement && back !== document.body) {
        back.blur();
        back.focus();
      }
    }
  });
  document.body.append(node);
  return node;
}

const field = <T extends HTMLElement>(node: HTMLElement, name: string) =>
  node.querySelector(`[name="${name}"]`) as T;

const startDialog = dialog(
  "routine-start-dialog",
  `<strong>Start routine</strong>
  <p class="muted">A routine is a standing task that ama runs on the machine without a prompt from you.</p>
  <label>Machine <select name="machine"></select></label>
  <label>Name <input type="text" name="name" maxlength="24" placeholder="such as mail-filer" spellcheck="false" autocomplete="off" /></label>
  <p class="muted" data-hint></p>
  <label>What it should do <textarea name="task" rows="3" maxlength="4000" placeholder="such as: Sum up the top stories of Hacker News"></textarea></label>
  <div class="agent-fields">
    <label>Schedule <input type="text" name="schedule" maxlength="500" placeholder="1d, or 0 7 * * 1-5" spellcheck="false" autocomplete="off" /></label>
    <label>Once, by <input type="text" name="by" maxlength="40" placeholder="2026-12-12 18:00" spellcheck="false" autocomplete="off" /></label>
  </div>
  <p class="muted" data-way></p>
  <fieldset data-scheduled>
    <label>Hosts its runs reach <input type="text" name="domains" placeholder="none, or such as news.ycombinator.com, hn.algolia.com" spellcheck="false" autocomplete="off" /></label>
    <div class="agent-fields">
      <label>Model <input type="text" name="model" placeholder="routines.new's" spellcheck="false" autocomplete="off" /></label>
      <label>Effort <input type="text" name="effort" placeholder="routines.new's" spellcheck="false" autocomplete="off" /></label>
      <label>Late by <input type="text" name="late" title="How late a missed cron time may still run, such as 2h. Without it, 5 minutes." placeholder="5m, or such as 2h" spellcheck="false" autocomplete="off" /></label>
    </div>
    <p class="muted">Its limits, as routines.new in config.yaml has them. A schedule may be due at most "Runs a day" times a day: 1h needs 24.</p>
    <div class="agent-fields">
      <label>Runs a day <input type="text" name="runs-per-day" inputmode="decimal" spellcheck="false" autocomplete="off" /></label>
      <label>Dollars a week <input type="text" name="dollars-per-week" inputmode="decimal" spellcheck="false" autocomplete="off" /></label>
      <label>Dollars a run <input type="text" name="dollars-per-run" inputmode="decimal" spellcheck="false" autocomplete="off" /></label>
      <label>Minutes a run <input type="text" name="max-minutes" inputmode="decimal" spellcheck="false" autocomplete="off" /></label>
    </div>
    <label class="check"><input type="checkbox" name="trial" checked /> Starts on trial: each outside action asks you first</label>
  </fieldset>
  <label class="check"><input type="checkbox" name="sandbox" checked /> Runs start in the sandbox</label>
  <p class="muted">Outside it, a run has all your rights and may use any harness. You can change this later in SANDBOX.yaml.</p>
  <p data-refusal role="alert" hidden></p>
  <div class="panel-row">
    <button type="submit" value="start">Start</button>
    <button type="submit" value="cancel">Cancel</button>
  </div>`,
);

/** The start form's hint: the name's rule, or what is wrong with the name. */
const hint = startDialog.querySelector("[data-hint]") as HTMLElement;
const NAME_RULE = `1 to 24 lowercase letters, digits, and "-", not "-" first.`;

/** The start form's text in the field `name`, or null for none. */
const startText = (name: string) =>
  field<HTMLInputElement>(startDialog, name).value.trim() || null;

/**
 * Says which way the start form makes the routine, and opens the fields
 * that only a routine with a schedule or a deadline takes: with a keeper,
 * or from the schedule and the task.
 */
function showWay(): void {
  const scheduled = startText("schedule") !== null || startText("by") !== null;
  (startDialog.querySelector("[data-way]") as HTMLElement).textContent =
    scheduled
      ? "ama makes the routine from this and the task, with the limits of routines.new in config.yaml, and turns it on. It has no watch script: each due time wakes a run. With a deadline it ends after its first run that is not quiet, and a deadline alone is a reminder. Its page starts a keeper later."
      : "Without a schedule, ama starts the routine's keeper, who builds it with you: a watch script, the gate, and the limits. It stays off until you turn it on. Or give a time such as 1d, cron lines such as 0 7 * * 1-5 with ; between them, or a deadline.";
  (
    startDialog.querySelector("[data-scheduled]") as HTMLFieldSetElement
  ).disabled = !scheduled;
}
for (const name of ["schedule", "by"])
  field<HTMLInputElement>(startDialog, name).addEventListener("input", showWay);

const renameDialog = dialog(
  "routine-rename-dialog",
  `<strong>Rename routine</strong>
  <p class="muted">ama moves its folder, its SANDBOX.yaml entry, and its record to the new name in one commit, and its listener starts again under it. Its past runs and its keeper keep their old names. It refuses while a run or the keeper is open.</p>
  <label>Name <input type="text" name="name" maxlength="24" spellcheck="false" autocomplete="off" /></label>
  <p class="muted" data-hint></p>
  <div class="panel-row">
    <button type="submit" value="rename">Rename</button>
    <button type="submit" value="cancel">Cancel</button>
  </div>`,
);
const renameHint = renameDialog.querySelector("[data-hint]") as HTMLElement;

const correctDialog = dialog(
  "routine-correct-dialog",
  `<strong>Correct a result</strong>
  <p data-run></p>
  <label>What was wrong <textarea name="line" rows="2" maxlength="2000" placeholder="such as: Kfz letters go to Auto/Versicherung"></textarea></label>
  <fieldset>
    <legend>Send it to</legend>
    <label><input type="radio" name="to" value="run" checked /> The run that erred</label>
    <small>It still has its context, repairs what it did, and writes the rule into memory.md.</small>
    <label><input type="radio" name="to" value="keeper" /> The keeper</label>
    <small data-keeper></small>
    <label><input type="radio" name="to" value="new" /> A new agent</label>
    <small>It gets a summary of the issue and a link to the run's conversation.</small>
    <div class="agent-fields">
      <label>Profile <select name="profile"></select></label>
      <label>Model <input type="text" name="model" placeholder="the profile's" spellcheck="false" autocomplete="off" /></label>
      <label>Effort <input type="text" name="effort" placeholder="the model's" spellcheck="false" autocomplete="off" /></label>
    </div>
  </fieldset>
  <div class="panel-row">
    <button type="submit" value="send">Send</button>
    <button type="submit" value="cancel">Cancel</button>
  </div>`,
);

/**
 * Opens "Start routine". After the start, `show` shows the keeper's
 * conversation where the caller wants it.
 */
export function askStartRoutine(show: (address: string) => void): void {
  const machines = [...store.targets.values()].map((t) => t.info);
  field<HTMLSelectElement>(startDialog, "machine").innerHTML = machines
    .map(
      (m) =>
        `<option value="${esc(m.label)}">${esc(m.label)}${m.status === "online" ? "" : ` (${esc(m.status)})`}</option>`,
    )
    .join("");
  const name = field<HTMLInputElement>(startDialog, "name");
  name.value = "";
  hint.textContent = NAME_RULE;
  for (const text of [
    "task",
    "schedule",
    "by",
    "domains",
    "model",
    "effort",
    "late",
  ])
    field<HTMLInputElement>(startDialog, text).value = "";
  // The limits show as the routine would get them, so that none is news
  // to him later, and each is his to change.
  const fresh = store.config?.routines.fresh;
  for (const [limit, key] of Object.entries(ROUTINE_LIMITS))
    field<HTMLInputElement>(startDialog, limit).value = fresh
      ? String(fresh[key])
      : "";
  field<HTMLInputElement>(startDialog, "trial").checked = true;
  field<HTMLInputElement>(startDialog, "sandbox").checked = true;
  showWay();
  showRefusal("");
  starting = show;
  startDialog.showModal();
  name.focus();
}

/** The caller of the open "Start routine". */
let starting: ((address: string) => void) | null = null;

/** Why the machine did not make the routine, in the form, which stays open with what he typed. */
function showRefusal(text: string): void {
  const line = startDialog.querySelector("[data-refusal]") as HTMLElement;
  line.textContent = text;
  line.hidden = text === "";
  // A small window scrolls the form, and the line is at its end.
  if (text) line.scrollIntoView({ block: "nearest" });
}

startDialog.querySelector("form")?.addEventListener("submit", async (e) => {
  const show = starting;
  if ((e.submitter as HTMLButtonElement | null)?.value !== "start" || !show)
    return;
  // The form closes only once the machine made the routine: a refusal, as
  // of a schedule that is due too often, shows in it, next to what he typed.
  e.preventDefault();
  const machine = field<HTMLSelectElement>(startDialog, "machine").value;
  const name = field<HTMLInputElement>(startDialog, "name").value.trim();
  const bad = routineNameError(name);
  if (bad) {
    hint.textContent = bad;
    return;
  }
  const schedule = startText("schedule");
  const by = startText("by");
  const task = startText("task");
  if ((schedule !== null || by !== null) && task === null) {
    // A routine without a keeper has only its task to go by.
    field<HTMLTextAreaElement>(startDialog, "task").focus();
    return;
  }
  const sandbox = field<HTMLInputElement>(startDialog, "sandbox").checked;
  const body =
    schedule === null && by === null
      ? { sandbox, task }
      : {
          sandbox,
          task,
          schedule,
          by,
          late: startText("late"),
          domains: (startText("domains") ?? "").split(/[\s,]+/).filter(Boolean),
          trial: field<HTMLInputElement>(startDialog, "trial").checked,
          model: startText("model"),
          effort: startText("effort"),
          // An empty field leaves its limit to the machine's routines.new.
          limits: Object.fromEntries(
            (Object.keys(ROUTINE_LIMITS) as RoutineLimit[])
              .filter((limit) => startText(limit) !== null)
              .map((limit) => [limit, Number(startText(limit))]),
          ),
        };
  const button = e.submitter as HTMLButtonElement;
  button.disabled = true;
  showRefusal("");
  echo(`Starting the routine ${name} on ${machine}…`);
  try {
    const { keeper } = await postJson<{ keeper: string | null }>(
      `/api/routines/${encodeURIComponent(machine)}/${encodeURIComponent(name)}/start`,
      body,
    );
    startDialog.close();
    if (keeper === null) {
      echo(`Started ${name}, without a keeper`);
      show(routineAddress({ machine, name }));
      return;
    }
    echo(`Started ${name}: its keeper ${keeper} builds it with you`);
    show(conversationAddress(machine, keeper));
  } catch (err) {
    echo("");
    showRefusal(`Could not start ${name}: ${errorMessage(err)}`);
  } finally {
    button.disabled = false;
  }
});

/** The rename that the open form asks for: its routine, and the window that shows it after. */
let renaming: {
  root: HTMLElement;
  view: RoutineView;
  signal: AbortSignal;
} | null = null;

/**
 * Asks for a new name of the routine, with its name filled in, renames it
 * on its machine, and shows it at its new address in the window of `root`.
 * A refusal of the machine shows as the action's error.
 */
export function renameRoutine(
  root: HTMLElement,
  view: RoutineView,
  signal: AbortSignal,
): void {
  const name = field<HTMLInputElement>(renameDialog, "name");
  name.value = view.name;
  renameHint.textContent = NAME_RULE;
  renaming = { root, view, signal };
  signal.addEventListener("abort", () => {
    if (renaming?.signal === signal) renameDialog.close();
  });
  renameDialog.showModal();
  name.select();
}

renameDialog.querySelector("form")?.addEventListener("submit", (e) => {
  const ask = renaming;
  if ((e.submitter as HTMLButtonElement | null)?.value !== "rename" || !ask)
    return;
  const to = field<HTMLInputElement>(renameDialog, "name").value.trim();
  const bad =
    to === ask.view.name ? `${to} is its name already.` : routineNameError(to);
  if (bad) {
    // The dialog stays open with what is wrong.
    e.preventDefault();
    renameHint.textContent = bad;
    return;
  }
  void (async () => {
    const { root, view, signal } = ask;
    echo(`Renaming ${view.name} to ${to}…`, false, signal);
    try {
      const json = await postJson<RoutinesJson>(
        `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/rename`,
        { to },
        signal,
      );
      // The new address finds the routine at once, before the stream
      // brings the routines to every view.
      apply({ type: "routines", routines: json });
      echo(`Renamed ${view.name} to ${to}`, false, signal);
      go(root, routineAddress({ machine: view.machine, name: to }));
    } catch (err) {
      echo(`${view.name}: ${errorMessage(err)}`, false, signal);
    }
  })();
});

/** The correction that the open form sends. */
let correcting: { view: RoutineView; run: number; signal: AbortSignal } | null =
  null;

/** Opens the correction of run `run` of `view`, with the run that erred as the target (D6). */
export function askCorrection(
  view: RoutineView,
  run: number,
  signal: AbortSignal,
): void {
  const found = view.runs.find((r) => r.n === run);
  (correctDialog.querySelector("[data-run]") as HTMLElement).innerHTML =
    `Run ${run} of <b>${esc(view.name)}</b>${found?.line ? `: ${esc(found.line)}` : ""}`;
  field<HTMLTextAreaElement>(correctDialog, "line").value = "";
  const keeper = view.record?.keeper ?? null;
  const toKeeper = correctDialog.querySelector(
    'input[value="keeper"]',
  ) as HTMLInputElement;
  toKeeper.disabled = keeper === null;
  (correctDialog.querySelector("[data-keeper]") as HTMLElement).textContent =
    keeper
      ? `${keeper} gets a summary of the issue and a link to the run's conversation, and can change the scripts and the settings.`
      : "The routine has no keeper.";
  (
    correctDialog.querySelector('input[value="run"]') as HTMLInputElement
  ).checked = true;
  const profiles = Object.keys(store.config?.profiles ?? {});
  field<HTMLSelectElement>(correctDialog, "profile").innerHTML = profiles
    .map((p) => `<option>${esc(p)}</option>`)
    .join("");
  field<HTMLInputElement>(correctDialog, "model").value = "";
  field<HTMLInputElement>(correctDialog, "effort").value = "";
  correcting = { view, run, signal };
  signal.addEventListener("abort", () => {
    if (correcting?.signal === signal) correctDialog.close();
  });
  correctDialog.showModal();
  field<HTMLTextAreaElement>(correctDialog, "line").focus();
}

correctDialog.querySelector("form")?.addEventListener("submit", (e) => {
  const ask = correcting;
  if ((e.submitter as HTMLButtonElement | null)?.value !== "send" || !ask)
    return;
  const line = field<HTMLTextAreaElement>(correctDialog, "line").value.trim();
  if (!line) {
    e.preventDefault();
    field<HTMLTextAreaElement>(correctDialog, "line").focus();
    return;
  }
  const kind = (
    correctDialog.querySelector('input[name="to"]:checked') as HTMLInputElement
  ).value;
  const text = (name: string) =>
    field<HTMLInputElement>(correctDialog, name).value.trim() || null;
  const to =
    kind === "new"
      ? {
          kind,
          profile: field<HTMLSelectElement>(correctDialog, "profile").value,
          model: text("model"),
          effort: text("effort"),
        }
      : { kind };
  void routineAction(
    ask.view,
    "correct",
    { run: ask.run, line, to },
    `Sent the correction of run ${ask.run}`,
    ask.signal,
  );
});
