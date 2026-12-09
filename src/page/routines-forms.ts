// The three forms of the Routines pages (ROUTINES.org, "The pages"):
//
// - "Start routine", from the palette: the machine, the routine's name, its
//   task, and who makes it. ama makes it from a schedule or a deadline and
//   the task, and turns it on without a keeper (D69): the form then takes
//   the runs' profile, model, and effort, the four limits, the trial, and
//   the sandbox with its hosts, and the routine's page shows. Or the server
//   makes the routine and its keeper (D2), who gets the task and whose
//   conversation then shows. The form holds no placeholder text: a default
//   is a field's value, a hint is a line under its field, a constraint
//   shows where it holds with the way past it, and a sentence above the
//   buttons reads back what Start does. The schedule reads in words under
//   its field, and "pick" beside it shows the segment builder that builds
//   it from days and times (schedule-builder.ts, D74).
// - "Change routine", from a routine's page: the same form with the
//   routine's settings, without the parts that only a new routine has. Its
//   sentence names what changed, and Save sends only that (`ama routine
//   set`), so a setting that he left alone keeps its line in ROUTINE.md.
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

import type { ApproverModels } from "../server/models.ts";
import type { RoutinesJson } from "../server/routines.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  formChanges,
  formDelta,
  HOST_NAME,
  LEAN_PROFILES,
  maySays,
  ROUTINE_LIMITS,
  type RoutineForm,
  type RoutineLimit,
  type RoutineView,
  routineAddress,
  routineNameError,
  scheduleOf,
  scheduleText,
} from "../view/routines.ts";
import { conversationAddress } from "../view/view.ts";
import { getJson, postJson } from "./agent-panel.ts";
import { go } from "./frame.ts";
import { esc } from "./html.ts";
import { echo } from "./keyboard.ts";
import { routineAction } from "./routines-actions.ts";
import { startReadback } from "./routines-text.ts";
import { scheduleBuilder } from "./schedule-builder.ts";
import { dueEachDay, scheduleSays } from "./schedule-rules.ts";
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
  `<strong data-title>Start routine</strong>
  <div class="rs-grid">
    <label for="rs-name" data-new>Name</label>
    <div data-new>
      <div class="rs-line">
        <input type="text" id="rs-name" name="name" maxlength="24" spellcheck="false" autocomplete="off" />
        <label class="rs-with">on <select name="machine"></select></label>
      </div>
      <p class="rs-warn" data-hint hidden></p>
    </div>
    <label for="rs-task">Task</label>
    <div>
      <textarea id="rs-task" name="task" rows="4" maxlength="4000"></textarea>
      <p class="rs-hint" data-task></p>
    </div>
    <span id="rs-way" data-new>Made by</span>
    <div role="radiogroup" aria-labelledby="rs-way" data-new>
      <label class="check"><input type="radio" name="way" value="schedule" checked /> ama, from a schedule and the task</label>
      <label class="check"><input type="radio" name="way" value="keeper" /> a keeper, an agent that builds it with you</label>
      <p class="rs-hint" data-way></p>
    </div>
  </div>
  <fieldset data-scheduled class="rs-grid">
    <label for="rs-schedule">Schedule</label>
    <div>
      <div class="rs-line">
        <input type="text" id="rs-schedule" name="schedule" maxlength="500" spellcheck="false" autocomplete="off" />
        <button type="button" class="rs-pick" data-pick aria-expanded="false" aria-controls="rs-helper" title="Pick days and times of day, or a time between checks">pick</button>
        <span class="rs-note" data-due></span>
      </div>
      <p class="rs-says" data-says></p>
      <div class="rs-helper" id="rs-helper" data-helper hidden></div>
      <p class="rs-hint"><span data-between></span>, or cron lines with ; between them:
        <button type="button" tabindex="-1" data-fill="1h">1h</button>
        <button type="button" tabindex="-1" data-fill="1d">1d</button>
        <button type="button" tabindex="-1" data-fill="0 7 * * 1-5">0 7 * * 1-5</button></p>
    </div>
    <label for="rs-by">Once, by</label>
    <div>
      <input type="text" id="rs-by" name="by" maxlength="40" spellcheck="false" autocomplete="off" />
      <p class="rs-hint">Optional, as 2026-12-12 18:00: the routine ends after its first run that is not quiet. Alone, it is a reminder at that time.</p>
    </div>
    <span id="rs-runs">Runs on</span>
    <div>
      <div class="rs-line" role="group" aria-labelledby="rs-runs">
        <label class="rs-under"><select name="profile"></select><span>profile</span></label>
        <label class="rs-under"><input type="text" name="model" list="rs-models" spellcheck="false" autocomplete="off" /><span>model</span></label>
        <label class="rs-under"><select name="effort"></select><span>effort</span></label>
        <datalist id="rs-models"></datalist>
      </div>
      <p class="rs-hint">A profile of config.yaml, as an agent's. The lean ones are the routines' own: Claude Code or Codex without your instructions file, skills, plugins, hooks, and MCP servers, so a run costs less.</p>
      <p class="rs-warn" data-harness hidden></p>
      <p class="rs-warn" data-model hidden></p>
    </div>
    <span id="rs-limits">Limits</span>
    <div>
      <div class="rs-line" role="group" aria-labelledby="rs-limits">
        <label class="rs-under"><input type="text" name="runs-per-day" inputmode="decimal" spellcheck="false" autocomplete="off" /><span>runs a day</span></label>
        <label class="rs-under"><input type="text" name="dollars-per-week" inputmode="decimal" spellcheck="false" autocomplete="off" /><span>dollars a week</span></label>
        <label class="rs-under"><input type="text" name="dollars-per-run" inputmode="decimal" spellcheck="false" autocomplete="off" /><span>dollars a run</span></label>
        <label class="rs-under"><input type="text" name="max-minutes" inputmode="decimal" spellcheck="false" autocomplete="off" /><span>minutes a run</span></label>
      </div>
      <p class="rs-warn" data-over hidden><span></span> <button type="button" data-allow></button></p>
      <label class="check" data-new><input type="checkbox" name="trial" checked /> On trial: quiet runs show in the log book too</label>
    </div>
  </fieldset>
  <div class="rs-grid">
    <span id="rs-sandbox">Sandbox</span>
    <div role="group" aria-labelledby="rs-sandbox">
      <label class="check"><input type="checkbox" name="sandbox" checked /> Runs start in the sandbox</label>
      <div data-hosts>
        <input type="text" name="domains" aria-label="Hosts its runs reach" spellcheck="false" autocomplete="off" />
        <p class="rs-hint">The hosts that its runs reach, such as news.ycombinator.com, with spaces between them. Empty for none.</p>
        <p class="rs-warn" data-host hidden></p>
      </div>
      <p class="rs-hint" data-outside>Outside the sandbox, a run has all your rights and reaches every host.</p>
    </div>
  </div>
  <p class="rs-readback" data-readback></p>
  <p data-refusal role="alert" hidden></p>
  <div class="panel-row">
    <button type="submit" value="start" class="primary" data-go>Start routine</button>
    <button type="submit" value="cancel">Cancel</button>
  </div>`,
);

/** The start form's text in the field `name`, without the spaces around it. */
const startText = (name: string) =>
  field<HTMLInputElement>(startDialog, name).value.trim();
const startPart = (selector: string) =>
  startDialog.querySelector(selector) as HTMLElement;
const startChecked = (name: string) =>
  field<HTMLInputElement>(startDialog, name).checked;
/**
 * The panel under the schedule field that "pick" shows: the segment
 * builder (schedule-builder.ts), which writes the field's text. It starts
 * anew from the field when it opens, and when he types in the field.
 */
const helper = (() => {
  const panel = startPart("[data-helper]");
  const toggle = startPart("[data-pick]");
  const schedule = field<HTMLInputElement>(startDialog, "schedule");
  const show = (open: boolean, focus = false) => {
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (!open) return panel.replaceChildren();
    const builder = scheduleBuilder({
      value: { ...scheduleOf(schedule.value), by: null },
      onChange(value) {
        schedule.value = scheduleText(value);
        showStart();
      },
    });
    panel.replaceChildren(builder.element);
    if (focus) builder.focus();
  };
  const open = () => !panel.hasAttribute("hidden");
  toggle.addEventListener("click", () => show(!open(), true));
  schedule.addEventListener("input", () => {
    if (open()) show(true);
  });
  return { close: () => show(false), read: () => show(open()) };
})();
const startWay = () =>
  (startDialog.querySelector('[name="way"]:checked') as HTMLInputElement)
    .value as "schedule" | "keeper";

/** The routines' own lean profile (D21), which a run gets without a profile's name. */
const LEAN = "";

/** The lean profiles' names in the form, by their names in ROUTINE.md. */
const LEAN_LABELS: Record<keyof typeof LEAN_PROFILES, string> = {
  routine: "lean (Claude Code)",
  "routine-codex": "lean (Codex)",
};

/** A profile's name as the pages show it: a lean one by what it is. */
export const profileLabel = (name: string): string =>
  Object.hasOwn(LEAN_LABELS, name)
    ? LEAN_LABELS[name as keyof typeof LEAN_LABELS]
    : name;

/** A profile of config.yaml goes over a lean one of its name, as on the machine. */
const profileHarness = (profile: string): string | undefined =>
  store.config?.profiles[profile]?.harness ??
  (Object.hasOwn(LEAN_PROFILES, profile)
    ? LEAN_PROFILES[profile as keyof typeof LEAN_PROFILES]
    : undefined);

/** The harness of the form's profile: the default lean profile's is Claude Code. */
function startHarness(): string {
  return profileHarness(startText("profile") || "routine") ?? "claude";
}

/**
 * Fills the profile's choices: the lean ones first, then config.yaml's,
 * each with its harness where the name does not say it, and `also`, a
 * routine's profile that this dashboard's config.yaml may lack.
 */
function showProfiles(also: string = LEAN): void {
  const own = Object.keys(store.config?.profiles ?? {});
  const names = [...new Set([...own, ...(also === LEAN ? [] : [also])])].filter(
    (name) => !Object.hasOwn(LEAN_LABELS, name),
  );
  field<HTMLSelectElement>(startDialog, "profile").innerHTML = [
    ...Object.entries(LEAN_LABELS).map(
      ([name, label]) =>
        `<option value="${name === "routine" ? LEAN : name}">${label}</option>`,
    ),
    ...names.map((name) => {
      const harness = profileHarness(name) ?? name;
      return `<option value="${esc(name)}">${esc(name === harness ? name : `${name} (${harness})`)}</option>`;
    }),
  ].join("");
}

/** The model and the effort that the form gave by itself last, which a change of the harness may replace; what he typed stays. */
let given = { model: "", effort: "" };
/** Whether he wants the sandbox, also while a harness that has none holds the switch off. */
let wantsSandbox = true;
/** The machine's models by harness, with their efforts, as far as it listed them. */
let lists: ApproverModels = [];

/** The model and the effort that a run on the form's profile gets without a word from him: routines.new's on the lean profile, else the profile's own. */
function startDefaults(): { model: string; effort: string } {
  const fresh = store.config?.routines.fresh;
  return startText("profile") === LEAN
    ? { model: fresh?.model ?? "", effort: fresh?.effort ?? "" }
    : { model: "", effort: "" };
}

/** The listed models of the form's harness: one without a list has none, and its model is a text. */
function harnessModels(): ApproverModels[number]["models"] {
  return lists.find((l) => l.program === startHarness())?.models ?? [];
}

/** Fills the model's list with the models of the form's harness, since a run on another harness's model fails. */
function showModels(): void {
  startPart("#rs-models").innerHTML = harnessModels()
    .map((m) => `<option value="${esc(m.id)}"></option>`)
    .join("");
  showEfforts();
}

/** Fills the effort's choices with those of the form's model, and keeps the chosen one. */
function showEfforts(): void {
  const select = field<HTMLSelectElement>(startDialog, "effort");
  const chosen = select.value;
  const known = harnessModels().find(
    (m) => m.id === startText("model"),
  )?.efforts;
  const efforts = known?.length
    ? known
    : ["low", "medium", "high", "xhigh", "max"];
  select.innerHTML = [
    `<option value="">its own</option>`,
    ...[...new Set([...efforts, chosen])]
      .filter(Boolean)
      .map((e) => `<option>${esc(e)}</option>`),
  ].join("");
  select.value = chosen;
}

/**
 * Brings the start form's parts in line with its fields: the fields of
 * the chosen way, the sandbox of the chosen harness, the count of a
 * schedule's runs against the limit, and the sentence that reads back what
 * Start does. Each constraint shows where it holds, with the way past it.
 */
function showStart(): void {
  const scheduled = startWay() === "schedule";
  // A routine with a script checks at each due time, and its gate wakes the runs.
  const checks = changing?.watches ?? false;
  startPart("[data-between]").textContent =
    `A time between ${checks ? "checks" : "runs"}`;
  // The name's rule shows once a name breaks it.
  const bad = startText("name") ? routineNameError(startText("name")) : null;
  startPart("[data-hint]").hidden = bad === null;
  startPart("[data-hint]").textContent = bad ?? "";
  startPart("[data-task]").textContent = scheduled
    ? "What a run does, as you would ask an agent."
    : "What the routine should do, as far as you know it. The keeper asks you about the rest.";
  (startPart("[data-scheduled]") as HTMLFieldSetElement).disabled = !scheduled;
  startPart("[data-way]").textContent = scheduled
    ? "It turns on at once, and each due time wakes a run. Its page starts a keeper later."
    : "For a routine that watches something, such as mail. The keeper writes the watch and proposes the limits. The routine stays off until you turn it on.";

  // The sandbox is Claude Code's own (D13).
  const harness = scheduled ? startHarness() : "claude";
  const sandbox = field<HTMLInputElement>(startDialog, "sandbox");
  sandbox.disabled = harness !== "claude";
  sandbox.checked = harness === "claude" && wantsSandbox;
  const outside = startPart("[data-harness]");
  outside.hidden = harness === "claude";
  outside.textContent = `The sandbox is Claude Code's own, so a run on ${harness} starts outside it, with all your rights. It asks you nothing: the commands of may and the dollars a run hold on Claude Code only.`;
  // A model that only another harness lists fails the run at its start.
  const model = startText("model");
  const theirs = harnessModels().some((m) => m.id === model)
    ? undefined
    : lists.find((l) => l.models.some((m) => m.id === model))?.program;
  const wrong = startPart("[data-model]");
  wrong.hidden = !scheduled || theirs === undefined;
  wrong.textContent = `${model} is a model of ${theirs}, and this profile runs ${harness}: such a run fails at its start. Pick a profile on ${theirs}, or another model.`;
  startPart("[data-hosts]").hidden = !sandbox.checked || !scheduled;
  startPart("[data-outside]").hidden = sandbox.checked;

  // A host is a plain name, as the machine takes it.
  const hosts = startText("domains")
    .split(/[\s,]+/)
    .filter(Boolean);
  const noHost = hosts.find((h) => !HOST_NAME.test(h));
  startPart("[data-host]").hidden = noHost === undefined;
  startPart("[data-host]").textContent =
    `${noHost} is no host name: give the name alone, as news.ycombinator.com, without https:// or a path.`;

  showEfforts();
  // The schedule in words, as cron lines are hard to read.
  startPart("[data-says]").textContent = scheduleSays(startText("schedule"));
  const due = dueEachDay(startText("schedule"));
  const what = checks ? "check" : "run";
  startPart("[data-due]").textContent =
    due === null ? "" : `${due} ${due === 1 ? what : `${what}s`} a day`;
  const limit = Number(startText("runs-per-day"));
  const over = startPart("[data-over]");
  over.hidden = !(
    scheduled &&
    !checks &&
    due !== null &&
    limit > 0 &&
    due > limit
  );
  if (due !== null) {
    (over.firstElementChild as HTMLElement).textContent =
      `${startText("schedule")} is due ${due} times a day, and the limit is ${limit} runs a day.`;
    const allow = startPart("[data-allow]");
    allow.textContent = `Allow ${due}`;
    allow.dataset.allow = String(due);
  }

  if (changing) {
    const changes = formChanges(changing.before, changedForm(changing.before));
    startPart("[data-readback]").textContent =
      changes.length === 0
        ? "Nothing changed yet."
        : `Changes: ${changes.join(", ")}. They hold from the next check and run on.`;
    return;
  }
  startPart("[data-readback]").textContent = startReadback({
    machine: startText("machine"),
    name: startText("name"),
    way: startWay(),
    schedule: startText("schedule"),
    by: startText("by"),
    profile:
      startText("profile") === LEAN
        ? "lean Claude Code"
        : startText("profile") === "routine-codex"
          ? "lean Codex"
          : startText("profile"),
    model: startText("model"),
    effort: startText("effort"),
    sandbox: sandbox.checked,
    hosts,
    trial: startChecked("trial"),
    limits: [
      startText("runs-per-day"),
      startText("dollars-per-week"),
      startText("dollars-per-run"),
      startText("max-minutes"),
    ],
  });
}

startDialog.addEventListener("input", showStart);
field(startDialog, "sandbox").addEventListener("change", () => {
  wantsSandbox = startChecked("sandbox");
});
// Another harness runs another model: the form's own model and effort
// follow it, and what he typed stays.
field(startDialog, "profile").addEventListener("change", () => {
  const next = startDefaults();
  for (const name of ["model", "effort"] as const) {
    const input = field<HTMLInputElement>(startDialog, name);
    if (input.value === given[name]) input.value = next[name];
  }
  given = next;
  showModels();
  showStart();
});
field(startDialog, "machine").addEventListener("change", () => {
  void listModels();
});
startDialog.addEventListener("click", (e) => {
  const button = (e.target as HTMLElement).closest("button");
  if (button?.dataset.fill !== undefined) {
    const schedule = field<HTMLInputElement>(startDialog, "schedule");
    schedule.value = button.dataset.fill;
    schedule.focus();
    helper.read();
  } else if (button?.dataset.allow !== undefined) {
    const runs = field<HTMLInputElement>(startDialog, "runs-per-day");
    runs.value = button.dataset.allow;
    runs.focus();
  } else return;
  showStart();
});

/** Asks the form's machine for its models, for the model's list and the efforts. The form works without them. */
async function listModels(): Promise<void> {
  const machine = startText("machine");
  let answer: ApproverModels = [];
  try {
    answer = await getJson<ApproverModels>(
      `/api/routines/${encodeURIComponent(machine)}/models`,
    );
  } catch {
    // Without the lists, the model is a text and the efforts are the usual ones.
  }
  if (startText("machine") !== machine) return;
  lists = answer;
  showModels();
  showStart();
}

/** The rule of a routine's name, as the rename form shows it. */
const NAME_RULE = `1 to 24 lowercase letters, digits, and "-", not "-" first.`;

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

const allowDialog = dialog(
  "routine-allow-dialog",
  `<strong data-title></strong>
  <p class="muted">A run runs a command that the rule matches without asking you, from the next run on. A rule is a command as Claude Code's rules read it, and a * in it stands for any text: <code>git log *</code> is git log with any arguments.</p>
  <label>Rule <input type="text" name="rule" maxlength="2000" spellcheck="false" autocomplete="off" /></label>
  <p class="muted" data-hint></p>
  <div class="panel-row">
    <button type="submit" value="allow">Allow</button>
    <button type="submit" value="cancel">Cancel</button>
  </div>`,
);
const allowHint = allowDialog.querySelector("[data-hint]") as HTMLElement;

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
 * Asks for a new routine: its machine, name, and task, and whether ama
 * makes it from a schedule or a keeper builds it. `show` shows the
 * conversation of the keeper that the server started, or the page of a
 * routine that started without a keeper.
 */
export function askStartRoutine(show: (address: string) => void): void {
  const machines = [...store.targets.values()].map((t) => t.info);
  field<HTMLSelectElement>(startDialog, "machine").innerHTML = machines
    .map(
      (m) =>
        `<option value="${esc(m.label)}">${esc(m.label)}${m.status === "online" ? "" : ` (${esc(m.status)})`}</option>`,
    )
    .join("");
  showProfiles();
  showMode(null);
  for (const text of ["name", "task", "schedule", "by", "domains"])
    field<HTMLInputElement>(startDialog, text).value = "";
  given = startDefaults();
  field<HTMLInputElement>(startDialog, "model").value = given.model;
  // The effort's choices take a value that they do not list yet.
  field<HTMLSelectElement>(startDialog, "effort").innerHTML =
    `<option>${esc(given.effort)}</option>`;
  // The limits show as the routine would get them, so that none is news
  // to him later, and each is his to change.
  const fresh = store.config?.routines.fresh;
  for (const [limit, key] of Object.entries(ROUTINE_LIMITS))
    field<HTMLInputElement>(startDialog, limit).value = fresh
      ? String(fresh[key])
      : "";
  (
    startDialog.querySelector(
      '[name="way"][value="schedule"]',
    ) as HTMLInputElement
  ).checked = true;
  field<HTMLInputElement>(startDialog, "trial").checked = true;
  wantsSandbox = true;
  showRefusal("");
  showStart();
  void listModels();
  starting = show;
  startDialog.showModal();
  field<HTMLInputElement>(startDialog, "name").focus();
}

/** The routine that the form changes, with its settings as the form got them, or null for "Start routine". */
let changing: {
  view: RoutineView;
  before: RoutineForm;
  /** Whether a script of its folder makes its events. */
  watches: boolean;
  signal: AbortSignal;
} | null = null;

/** Shows the form's parts for a new routine, or for a change of `ask`'s. */
function showMode(ask: typeof changing): void {
  changing = ask;
  helper.close();
  startPart("[data-title]").textContent = ask
    ? `Change ${ask.view.name}`
    : "Start routine";
  startPart("[data-go]").textContent = ask ? "Save changes" : "Start routine";
  for (const part of startDialog.querySelectorAll<HTMLElement>("[data-new]"))
    part.hidden = ask !== null;
  // A keeper's instructions are longer than a task that he types here.
  const task = field<HTMLTextAreaElement>(startDialog, "task");
  task.rows = ask ? 9 : 4;
  task.maxLength = ask ? 100_000 : 4000;
}

/** The form's fields as a routine's settings, on top of `before` for what the form does not show. */
function changedForm(before: RoutineForm): RoutineForm {
  const sandbox = startChecked("sandbox");
  const limits = { ...before.limits };
  // A field that holds no amount keeps the routine's: Save says so first.
  for (const limit of Object.keys(ROUTINE_LIMITS) as RoutineLimit[])
    if (Number(startText(limit)) > 0) limits[limit] = Number(startText(limit));
  return {
    task: startText("task"),
    ...scheduleOf(startText("schedule")),
    by: startText("by") || null,
    profile: startText("profile") || null,
    model: startText("model") || null,
    effort: startText("effort") || null,
    limits,
    sandbox,
    // Outside the sandbox the hosts do not show, and stay for a way back.
    domains: sandbox
      ? startText("domains")
          .split(/[\s,]+/)
          .filter(Boolean)
      : before.domains,
  };
}

/**
 * Opens the form with the routine's settings, for a change of them. Save
 * sends what differs to the routine's machine, which changes those lines of
 * ROUTINE.md and SANDBOX.yaml in a commit that the log book shows. A
 * refusal shows in the form, which stays open.
 */
export function changeRoutine(
  view: RoutineView,
  signal: AbortSignal,
  focus = "task",
): void {
  const form = view.form;
  if (!form) {
    echo(
      form === null
        ? `${view.name}'s ROUTINE.md does not parse: its keeper or a hand mends it first`
        : `${view.machine}'s ama sends no settings yet: its next live sync brings them`,
      false,
      signal,
    );
    return;
  }
  field<HTMLSelectElement>(startDialog, "machine").innerHTML =
    `<option>${esc(view.machine)}</option>`;
  const profile = form.profile ?? LEAN;
  showProfiles(profile);
  const values: Record<string, string> = {
    name: view.name,
    task: form.task,
    schedule: scheduleText(form),
    by: form.by ?? "",
    domains: form.domains.join(" "),
    profile,
    model: form.model ?? "",
    ...Object.fromEntries(
      Object.keys(ROUTINE_LIMITS).map((limit) => [
        limit,
        String(form.limits[limit as RoutineLimit] ?? ""),
      ]),
    ),
  };
  for (const [name, value] of Object.entries(values))
    field<HTMLInputElement>(startDialog, name).value = value;
  // The effort's choices take a value that they do not list yet.
  field<HTMLSelectElement>(startDialog, "effort").innerHTML =
    `<option>${esc(form.effort ?? "")}</option>`;
  given = { model: form.model ?? "", effort: form.effort ?? "" };
  (
    startDialog.querySelector(
      '[name="way"][value="schedule"]',
    ) as HTMLInputElement
  ).checked = true;
  wantsSandbox = form.sandbox;
  showMode({
    view,
    before: form,
    watches: view.files.some((f) =>
      [`${view.folder}/watch`, `${view.folder}/listen`].includes(f),
    ),
    signal,
  });
  showRefusal("");
  showStart();
  void listModels();
  signal.addEventListener("abort", () => {
    if (changing?.signal === signal) startDialog.close();
  });
  startDialog.showModal();
  // The field of the value that he pressed on the routine's page.
  field<HTMLInputElement>(startDialog, focus).focus();
}

/** Sends the open form's changes of `ask`'s routine, and closes the form once its machine took them. */
async function saveChange(
  e: SubmitEvent,
  ask: NonNullable<typeof changing>,
): Promise<void> {
  e.preventDefault();
  const { view, before, signal } = ask;
  if (!startText("task"))
    return showRefusal("Say what a run does: its instructions.", "task");
  for (const limit of Object.keys(ROUTINE_LIMITS) as RoutineLimit[])
    if (startText(limit) !== "" && !(Number(startText(limit)) > 0))
      return showRefusal(
        `A limit is a number above 0, not ${startText(limit)}.`,
        limit,
      );
  const after = changedForm(before);
  const noHost = after.domains.find((h) => !HOST_NAME.test(h));
  if (noHost !== undefined)
    return showRefusal(`${noHost} is no host name.`, "domains");
  const changes = formChanges(before, after);
  if (changes.length === 0) {
    startDialog.close();
    echo(`${view.name}: nothing changed`, false, signal);
    return;
  }
  const button = e.submitter as HTMLButtonElement;
  button.disabled = true;
  showRefusal("");
  echo(`Changing ${view.name}…`, false, signal);
  try {
    const json = await postJson<RoutinesJson>(
      `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/set`,
      { change: formDelta(before, after) },
      signal,
    );
    apply({ type: "routines", routines: json });
    startDialog.close();
    echo(`Changed ${view.name}: ${changes.join(", ")}`, false, signal);
  } catch (err) {
    echo("", false, signal);
    showRefusal(`Could not change ${view.name}: ${errorMessage(err)}`);
  } finally {
    button.disabled = false;
  }
}

/** The caller of the open "Start routine". */
let starting: ((address: string) => void) | null = null;

/** Why the routine did not start, in the form, which stays open with what he typed. The cursor goes to the field `at`. */
function showRefusal(text: string, at?: string): void {
  const line = startPart("[data-refusal]");
  line.textContent = text;
  line.hidden = text === "";
  // A small window scrolls the form, and the line is at its end.
  if (text) line.scrollIntoView({ block: "nearest" });
  if (at) field<HTMLInputElement>(startDialog, at).focus();
}

startDialog.querySelector("form")?.addEventListener("submit", async (e) => {
  const show = starting;
  if ((e.submitter as HTMLButtonElement | null)?.value !== "start") return;
  if (changing) return void saveChange(e, changing);
  if (!show) return;
  // The form closes only once the machine made the routine: a refusal, as
  // of a schedule that is due too often, shows in it, next to what he typed.
  e.preventDefault();
  const machine = startText("machine");
  const name = startText("name");
  const bad = routineNameError(name);
  if (bad) return showRefusal(`The name: ${bad}`, "name");
  const scheduled = startWay() === "schedule";
  const task = startText("task") || null;
  const sandbox = startChecked("sandbox");
  if (scheduled && task === null)
    return showRefusal(
      "Say what a run does: without a keeper, the task is all that a run has.",
      "task",
    );
  if (scheduled && !startText("schedule") && !startText("by"))
    return showRefusal(
      'Give a schedule, or a date and time under "Once, by".',
      "schedule",
    );
  const body = scheduled
    ? {
        sandbox,
        task,
        schedule: startText("schedule") || null,
        by: startText("by") || null,
        domains: sandbox
          ? startText("domains")
              .split(/[\s,]+/)
              .filter(Boolean)
          : [],
        trial: startChecked("trial"),
        profile: startText("profile") || null,
        model: startText("model") || null,
        effort: startText("effort") || null,
        // An empty field leaves its limit to the machine's routines.new.
        limits: Object.fromEntries(
          (Object.keys(ROUTINE_LIMITS) as RoutineLimit[])
            .filter((limit) => startText(limit) !== "")
            .map((limit) => [limit, Number(startText(limit))]),
        ),
      }
    : { sandbox, task };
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

/** The routine that the open form allows a command for. */
let allowing: { view: RoutineView; signal: AbortSignal } | null = null;

/**
 * Asks for a rule and puts it into may.run of the routine's ROUTINE.md.
 * Where the routine's runs do not take the rules, the form says so and
 * still takes the rule. It stays open, with the machine's refusal, until
 * the machine took the rule.
 */
export function allowCommand(view: RoutineView, signal: AbortSignal): void {
  const rule = field<HTMLInputElement>(allowDialog, "rule");
  rule.value = "";
  (allowDialog.querySelector("[data-title]") as HTMLElement).textContent =
    `Allow a command for ${view.name}`;
  const says = maySays(view);
  allowHint.textContent =
    says === "nothing"
      ? `${view.name}'s runs ask nothing now, so the rule changes nothing until they run on a profile that asks, such as lean (Claude Code).`
      : says === "own"
        ? `${view.name}'s runs are on ${view.asks?.harness}, which takes no rules: the rule changes nothing until they run on Claude Code.`
        : "";
  allowing = { view, signal };
  signal.addEventListener("abort", () => {
    if (allowing?.signal === signal) allowDialog.close();
  });
  allowDialog.showModal();
  rule.focus();
}

allowDialog.querySelector("form")?.addEventListener("submit", (e) => {
  const ask = allowing;
  if ((e.submitter as HTMLButtonElement | null)?.value !== "allow" || !ask)
    return;
  e.preventDefault();
  const rule = field<HTMLInputElement>(allowDialog, "rule").value.trim();
  if (!rule) {
    allowHint.textContent = "Give a command, such as git log *.";
    return;
  }
  void (async () => {
    const { view, signal } = ask;
    try {
      const json = await postJson<RoutinesJson>(
        `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/may`,
        { rule },
        signal,
      );
      apply({ type: "routines", routines: json });
      allowDialog.close();
      echo(
        `Allowed ${rule} for ${view.name}: from its next run on`,
        false,
        signal,
      );
    } catch (err) {
      allowHint.textContent = `Could not allow ${rule}: ${errorMessage(err)}`;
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
