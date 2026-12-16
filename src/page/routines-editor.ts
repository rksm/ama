// The routine editor (Design C v2, Option 1): a buffer that edits a whole
// routine as one document. /routines/new starts a new routine, alone in its
// window, and /routines/<machine>/<name>/edit changes one, beside its log
// book (routines-log.ts), as the opened routine shows it. A heading holds
// the name, the machine, and the workspace; the Properties box the
// schedule, the trigger, the runs, the limits, the access, and under More
// properties the trial, the tidy of memory.md, and the approver, as a form
// or as the YAML that a save writes; then the task in the prompt box's
// editor; and a footer that reads the routine back and starts or saves it.
//
// The one idea: the page draws the draft (routines-editor-state.ts) and
// writes what Robert does back into it, and never reads a value from the
// DOM later. The drafts live in this module, by routine, so that q and a
// trip to the keeper keep them, and the reload snapshot keeps them too. The
// frame's contract keeps no state at module level; the drafts break it on
// purpose, since a buffer ends with its last view and his draft must not.
// So do the views of each draft: an edit in one window draws every window
// that shows the draft, and a start or a save, which goes on after its
// window left, ends the draft in each of them.
//
// The rows are drawn from the draft's shape (which kind, how many times,
// which switch is on), never from typed text, and a row whose markup stays
// the same stays in the DOM. So typing never rebuilds the field that has
// the focus, nor the task's editor. What typed text changes (the schedule in
// words and its next times, the errors, the dirty marks, the footer) goes
// into the [data-out] places, and the values into the [data-field] fields
// that do not have the focus.

import type { ApproverModels } from "../server/models.ts";
import type { RoutinesJson } from "../server/routines.ts";
import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  editRoutineAddress,
  NO_WORKSPACE,
  type RoutineLimit,
  type RoutineView,
  routineAddress,
  routineKey,
  type TidySetting,
  workspaceOf,
  workspaceProblem,
} from "../view/routines.ts";
import { conversationAddress } from "../view/view.ts";
import { createTextEditor, getJson, postJson } from "./agent-panel.ts";
import { askConfirm } from "./confirm-dialog.ts";
import {
  type BufferHandle,
  go,
  inActiveWindow,
  openAllNotes,
  openAllPins,
  setAddress,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import { ACCEPT_BUTTON, esc } from "./html.ts";
import { echo, registerKeys } from "./keyboard.ts";
import { COPILOT, type PrefixArg, ROUTINE_EDITOR } from "./keys.ts";
import { closeMenu, type MenuItem, menuAnchor, showMenu } from "./menu.ts";
import { routineOf, talkToKeeper, tidyNow } from "./routines-actions.ts";
import {
  addHosts,
  allowRuns,
  buildCreatePayload,
  buildEditPlan,
  buildYamlPreview,
  byKeeper,
  type CompileContext,
  type Compiled,
  changeWords,
  checks,
  clockOfText,
  clockText,
  compileDraft,
  cronLineSays,
  diffSections,
  draftName,
  draftOfSetup,
  type EditorDraft,
  type EditorSetup,
  EFFORTS,
  type Fresh,
  harnessOf,
  LIMITS,
  modelWarning,
  NEW_TASK_MOST,
  newDraft,
  overLimit,
  type Problem,
  type Profiles,
  profileKeys,
  profileLabel,
  profileNote,
  profileOfKey,
  rebaseDraft,
  runsLimit,
  type ScheduleKind,
  setProfile,
  setupOf,
  suggestName,
  switchKind,
  takesHosts,
  triggerHintText,
  WATCHES,
} from "./routines-editor-state.ts";
import { routinesPage } from "./routines-log.ts";
import { allowedRuns, clock, tidySchedule } from "./routines-text.ts";
import {
  ALL_DAYS,
  DAYS,
  readDeadline,
  UNITS,
  type Unit,
  WEEKENDS,
} from "./schedule-rules.ts";
import { savedCompletion, savedKeys } from "./start.ts";
import { apply, store } from "./store.ts";

export {
  profileLabel,
  type RoutineEditFocus,
  WATCHES,
} from "./routines-editor-state.ts";

// ---------------------------------------------------------------------------
// The Ledger's workspaces

/** The workspaces of the routines by name, each with its routines. */
export function workspaces(): Map<string, RoutineView[]> {
  const out = new Map<string, RoutineView[]>();
  for (const view of store.routines.routines) {
    const name = workspaceOf(view);
    out.set(name, [...(out.get(name) ?? []), view]);
  }
  return out;
}

/** A workspace's routines and their machines, as "rss-digest, feed-watch · storm, agent-1". */
export const workspaceWords = (views: RoutineView[]): string =>
  `${views.map((v) => v.name).join(", ")} · ${[...new Set(views.map((v) => v.machine))].join(", ")}`;

// ---------------------------------------------------------------------------
// The drafts and the machines' models

/** A draft as the module keeps it, by "new" or by the routine's key, with what every view of it shows. */
interface Entry {
  draft: EditorDraft;
  /** The routine's settings that the draft started from, or was rebased onto; null for a new routine. */
  keep: EditorSetup | null;
  /** How many edits he made: a new routine's draft without one follows the page, and a start or a save ends only the draft that it sent. */
  rev: number;
  /** A new routine's draft: whether it has the page's machines and routines.new, which come after the first render. */
  seeded: boolean;
  /** Whether the Properties box shows YAML, and whether More is open. */
  yaml: boolean;
  more: boolean;
  /** While a start or a save runs, no view of the draft edits, starts, saves, or drops it. */
  busy: boolean;
  /** The machine's last refusal, and whether he tried to start or save. */
  refusal: string | null;
  tried: boolean;
  /** Editing a routine without a trigger: whether the row asks what a new one should watch. */
  addingTrigger: boolean;
  /** Bumped each time an external routine update rebases the draft. */
  rebaseRev: number;
}

const drafts = new Map<string, Entry>();

/** A draft's entry as it starts. More starts open on a routine that exists, so its switches show. */
const entryOfDraft = (draft: EditorDraft, keep: EditorSetup | null): Entry => ({
  draft,
  keep,
  rev: 0,
  seeded: true,
  yaml: false,
  more: keep !== null,
  busy: false,
  refusal: null,
  tried: false,
  addingTrigger: false,
  rebaseRev: 0,
});

/** The mounted views of each draft, by its key (see the header). */
const mounted = new Map<string, Set<ViewHooks>>();
const viewsOf = (key: string): ViewHooks[] => [...(mounted.get(key) ?? [])];
/** Routines whose "Open the keeper" request is in flight, across entry teardowns. */
const askingKeepers = new Set<string>();

/** The models of each machine by harness, as far as it listed them; the editor works without them. */
const models = new Map<string, ApproverModels>();
/** When the editor last asked each machine for its models, so that a failed ask waits before the next. */
const modelsAsked = new Map<string, number>();
const MODELS_RETRY_MS = 60_000;

/** The machine's models; the first call asks the machine, and `then` hears when they come. */
function modelsOf(machine: string, then: () => void): ApproverModels {
  const known = models.get(machine);
  if (known) return known;
  const asked = modelsAsked.get(machine);
  if (asked === undefined || Date.now() - asked > MODELS_RETRY_MS) {
    modelsAsked.set(machine, Date.now());
    getJson<ApproverModels>(
      `/api/routines/${encodeURIComponent(machine)}/models`,
    ).then(
      (list) => {
        models.set(machine, list);
        then();
      },
      () => {},
    );
  }
  return [];
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const profilesOf = (): Profiles => store.config?.profiles ?? {};
const freshOf = (): Fresh | null => store.config?.routines.fresh ?? null;
const machinesOf = () =>
  [...store.targets.values()].map(({ info }) => info.label);
const context = (): CompileContext => ({
  now: new Date(),
  profiles: profilesOf(),
  exists: (machine, name) =>
    store.routines.routines.some(
      (r) => r.machine === machine && r.name === name,
    ),
  machineStatus: (machine) => store.targets.get(machine)?.info.status,
});

/**
 * Takes a draft from the reload snapshot, unless the module holds one. A
 * start or a save in flight ended with the page, and a snapshot of an
 * older page lacks the newer parts, which take their start values.
 * lessismore: the check reads only the draft's mode and two of its parts,
 * as the snapshot is this module's own. Revisit when the draft's shape
 * changes in a way that an older snapshot breaks.
 */
function restore(key: string, mode: "new" | "edit", saved: unknown): void {
  if (drafts.has(key) || typeof saved !== "object" || saved === null) return;
  const entry = saved as Partial<Entry> & { touched?: boolean };
  const d = entry.draft;
  if (d?.mode !== mode || !d.schedule || !d.limits || entry.keep === undefined)
    return;
  const keep = entry.keep
    ? { ...entry.keep, machine: entry.keep.machine ?? d.machine }
    : null;
  drafts.set(key, {
    ...entryOfDraft(d, keep),
    ...entry,
    keep,
    draft: { ...d, hostText: d.hostText ?? "" },
    rev: entry.rev ?? (entry.touched ? 1 : 0),
    addingTrigger: entry.addingTrigger ?? d.triggerHint.trim() !== "",
    busy: false,
  });
}

/** Puts an edit's draft on top of the routine's settings now, as after a save or a run that wrote ROUTINE.md. */
function rebaseOnStore(key: string): void {
  const entry = drafts.get(key);
  const view = routineOf(key);
  if (entry?.draft.mode !== "edit" || !view?.form) return;
  const next = setupOf(view, view.form);
  if (entry.keep && !same(entry.keep, next)) {
    entry.draft = rebaseDraft(entry.draft, entry.keep, next, new Date());
    entry.rebaseRev++;
  }
  entry.keep = next;
}

/** Whether an existing routine without a trigger holds an unsent trigger hint. */
const hasTriggerHint = (entry: Entry): boolean =>
  entry.keep?.trigger === "none" && entry.draft.triggerHint.trim() !== "";

/** Whether a draft holds something that a quit would lose, or a start or a save of it runs. */
function isDirty(entry: Entry): boolean {
  if (entry.busy) return true;
  if (entry.draft.mode === "new") return entry.rev > 0;
  if (!entry.keep) return false;
  // The hint of a trigger to add is his text too, though no setting.
  if (hasTriggerHint(entry)) return true;
  const c = compileDraft(entry.draft, entry.keep, context());
  return c.problems.length > 0 || diffSections(entry.keep, c.setup).length > 0;
}

/**
 * Why an existing routine has no settings to edit: its ROUTINE.md does not
 * parse (form null), or its machine's ama predates them (form absent).
 */
const noFormNotice = (view: RoutineView): string =>
  view.indicator
    ? `Reading ${esc(view.name)}…`
    : view.form === undefined
      ? `${esc(view.name)}'s machine sends no settings to edit: update ama there.`
      : `${esc(view.name)}'s ROUTINE.md does not parse: ${esc(view.error ?? "unknown error")}`;

// ---------------------------------------------------------------------------
// The buffers

/** Opens the editor of a new routine (frame.ts, Open). */
export function openNewRoutine(
  address: URL,
  bufferSignal: AbortSignal,
  saved?: unknown,
): BufferHandle {
  return openEditor("new", address, bufferSignal, saved);
}

/** Opens the editor of an existing routine, at /routines/<machine>/<name>/edit (frame.ts, Open). */
export function openEditRoutine(
  address: URL,
  bufferSignal: AbortSignal,
  saved?: unknown,
): BufferHandle {
  return openEditor("edit", address, bufferSignal, saved);
}

interface ViewHooks {
  handle: ViewHandle;
  changed(change?: Change): void;
  activated(): void;
  /** Draws the view from the draft, as after an edit in any view of it. */
  render(): void;
  /** Goes to `to` or back, as after a start, a save, or a drop in another view. */
  leave(to?: string, redirect?: { from: string; to: string }): void;
  /** Whether this view sits in the active window. */
  active(): boolean;
}

function openEditor(
  mode: "new" | "edit",
  address: URL,
  bufferSignal: AbortSignal,
  saved: unknown,
): BufferHandle {
  const [, , machine = "", name = ""] = address.pathname
    .split("/")
    .map(decodeURIComponent);
  const key = mode === "new" ? "new" : routineKey({ machine, name });
  restore(key, mode, saved);
  // A draft that waited while no window showed it missed the routine's changes.
  rebaseOnStore(key);
  // A clean draft goes with the buffer; one with changes waits for him.
  bufferSignal.addEventListener("abort", () => {
    const entry = drafts.get(key);
    if (entry && !isDirty(entry)) drafts.delete(key);
  });
  return {
    title: () =>
      mode === "new" ? "New routine · Routines" : `Edit ${name} · Routines`,
    view(pageRoot, signal, start) {
      const hooks = editorView(pageRoot, signal, start, mode, key, {
        machine,
        name,
      });
      const views = mounted.get(key) ?? new Set();
      views.add(hooks);
      mounted.set(key, views);
      signal.addEventListener("abort", () => {
        views.delete(hooks);
        if (!views.size && mounted.get(key) === views) mounted.delete(key);
      });
      return hooks.handle;
    },
    live: () => drafts.get(key),
    snapshot: () => drafts.get(key),
    changed(change) {
      if (!change || change.type === "routines") rebaseOnStore(key);
      for (const view of viewsOf(key)) view.changed(change);
    },
    activated() {
      for (const view of viewsOf(key)) view.activated();
    },
  };
}

// ---------------------------------------------------------------------------
// Markup

/** Quick picks of a time between due times. */
const EVERY_PICKS = ["15m", "1h", "6h", "1d"];
/** Cron lines to add, with their words. */
const CRON_PICKS: [string, string][] = [
  ["0 7 * * 1-5", "weekdays 7am"],
  ["0 10 * * 0,6", "weekends 10am"],
  ["*/15 9-16 * * 1-5", "every 15 min, work hours"],
];
/** Quick picks of a once routine's time, as readDeadline reads them. */
const BY_PICKS = ["in 2h", "tomorrow 9", "fri 18:00"];
/** The tidy's schedules that the memory row offers, by key (tidyKey). */
const TIDY_PICKS: [string, string][] = [
  ["every 1d", "every day"],
  ["every 7d", "every 7 days"],
  ["every 30d", "every 30 days"],
  ["manual", "only on your word"],
];

const tidyKey = (s: TidySetting["schedule"]): string =>
  s === "manual"
    ? "manual"
    : "every" in s
      ? `every ${s.every}`
      : `cron ${s.cron.join("; ")}`;
const tidyOfKey = (key: string): TidySetting["schedule"] =>
  key === "manual"
    ? "manual"
    : key.startsWith("every ")
      ? { every: key.slice(6) }
      : { cron: key.slice(5).split("; ") };
const approverKey = (a: EditorDraft["approver"]) =>
  a ? `${a.model} · ${a.effort}` : "";
const approverOfKey = (key: string): EditorDraft["approver"] => {
  const [model, effort] = key.split(" · ");
  return model && effort ? { model, effort } : null;
};

/** A row of buttons, one of which is on; a value in `warn` shows on as a warning. */
const seg = (
  act: string,
  options: [string, string][],
  on: string,
  { warn = [] as string[], disabled = false, at = "" } = {},
) =>
  `<span class="re-seg" role="group"${at ? ` data-at="${at}"` : ""}>${options
    .map(
      ([value, label]) =>
        `<button type="button" data-act="${act}" data-arg="${esc(value)}" class="${value === on ? (warn.includes(value) ? "on warn" : "on") : ""}" aria-pressed="${value === on}"${disabled ? " disabled" : ""}>${esc(label)}</button>`,
    )
    .join("")}</span>`;

const chip = (act: string, arg: string, label: string) =>
  `<button type="button" class="re-chip" data-act="${act}" data-arg="${esc(arg)}">${esc(label)}</button>`;

/** A day strip: a button per day, each with its act and the day's place (and its set's). */
const dayStrip = (act: string, days: boolean[], at: string, set?: number) =>
  `<span class="re-days" data-at="${at}">${DAYS.map(
    (day, i) =>
      `<button type="button" class="re-day${days[i] ? " on" : ""}${i === 5 ? " re-weekend" : ""}" data-act="${act}" data-arg="${set === undefined ? i : `${set}.${i}`}" aria-pressed="${days[i] === true}" title="${day.name}">${day.name.charAt(0)}</button>`,
  ).join("")}</span>`;

/** A property row: its key with the dirty mark, and its value. */
const row = (section: string, label: string, body: string, dirty = section) =>
  `<div class="re-row" data-row="${section}" data-section="${section}" data-dirty="${dirty}"><div class="re-key"><i class="re-pip"></i>${esc(label)}</div><div class="re-val">${body}</div></div>`;

const MARKUP = `
<header class="re-top">
  <nav class="mode-line" aria-label="Routine editor">
    <span class="zone">
      <button type="button" class="segment" data-command="quit" title="Back; the draft stays">◀ <span data-out="back"></span> <kbd data-key="quit"></kbd></button>
      <span class="segment re-title" data-out="title"></span>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet"><span class="segment" data-out="status"></span></span>
  </nav>
</header>
<div class="re-doc">
  <div class="re-notice" data-out="notice"></div>
  <div class="re-headbox"></div>
  <div class="re-error" data-out="err-head"></div>
  <div data-out="move-note"></div>
  <section class="re-props">
    <div class="re-props-head">
      <span>Properties</span>
      <span class="re-tabs" role="group">
        <button type="button" data-act="view" data-arg="form">Form</button>
        <button type="button" data-act="view" data-arg="yaml">Preview YAML<span data-out="yaml-dot"></span></button>
        <kbd data-key="toggle-yaml"></kbd>
      </span>
    </div>
    <div class="re-rows"></div>
  </section>
  <section class="re-task-section" data-section="task" data-dirty="task">
    <div class="re-task-head"><span class="re-label"><i class="re-pip"></i>Task</span><small data-out="counts"></small></div>
    <div class="task-editor text-editor" data-at="task"></div>
    <div class="re-error" data-out="err-task"></div>
  </section>
</div>
<footer class="re-foot">
  <div class="re-readback" data-out="readback"></div>
  <div class="re-foot-error" data-out="footer-error"></div>
  <span class="re-buttons">
    <button type="button" class="re-secondary" data-command="drop-routine"><span data-out="drop-label"></span> <kbd data-key="drop-routine"></kbd></button>
    <button type="button" class="re-primary" data-command="commit-routine"><span data-out="commit-label"></span> <kbd data-key="commit-routine"></kbd></button>
  </span>
</footer>`;

/** The problems that show before he tried to start or save: not those of what he has not written yet. */
const QUIET_UNTIL_TRIED = new Set(["task", "trigger"]);

/** The row whose error line shows a problem. */
const errorPlace = (p: Problem): string =>
  p.focus === "name" || p.focus === "workspace" || p.focus === "machine"
    ? "err-head"
    : p.focus === "by"
      ? "err-when"
      : `err-${p.focus}`;

// ---------------------------------------------------------------------------
// The view

function editorView(
  pageRoot: HTMLElement,
  signal: AbortSignal,
  start: ViewStart,
  mode: "new" | "edit",
  key: string,
  routine: { machine: string; name: string },
): ViewHooks {
  const editing = mode === "edit";
  // routinesPage takes the hash from the address, so it is read first.
  const hash = new URLSearchParams(start.address.hash.slice(1));
  const parts = editing ? routinesPage(pageRoot, signal, start) : null;
  const root = parts?.main ?? pageRoot;
  if (!editing && start.address.hash) setAddress(root, start.address.pathname);
  root.classList.add("routine-editor");
  root.innerHTML = MARKUP;
  const headBox = root.querySelector(".re-headbox") as HTMLElement;
  const rowsBox = root.querySelector(".re-rows") as HTMLElement;
  const taskHost = root.querySelector(".task-editor") as HTMLElement;

  /** Whether the task's editor holds the draft's task: it reports an empty text while it starts. */
  let ready = false;
  /** Whether the view puts the draft's task into the task's editor, which reports it as a change. */
  let settingTask = false;
  /** Whether the task editor is mid-IME composition. */
  let composingTask = false;
  /** The last rebase revision this view synced, and each field's last synced value. */
  let syncedRebase = -1;
  const lastFieldValues = new Map<string, string>();
  /** Editing a routine with a trigger: whether the row asks its yes to remove it. */
  let confirmingRemove = false;
  /** Whether the workspace or model picker currently shows a text field for a new/custom entry. */
  let typingWorkspace = false;
  let workspaceBeforeTyping = "";
  let typingModel = false;
  let modelBeforeTyping: string | null = null;

  /** The view's draft, which a new routine's view makes and an edit's makes from the routine. */
  function entryOf(): Entry | undefined {
    const known = drafts.get(key);
    if (!editing) {
      const machines = machinesOf();
      const fresh = freshOf();
      const entry = known ?? entryOfDraft(newDraft("", null, null), null);
      if (entry.rev === 0) {
        // Until he edits it, a new routine's draft follows what the page
        // learns: the machines and routines.new come after the first render,
        // and the workspace with the address (kept when a split window opens
        // without the stripped hash).
        const workspace =
          hash.get("workspace") ?? (known?.draft.workspace || null);
        entry.draft = newDraft(machines[0] ?? "", workspace, fresh);
        entry.seeded = machines.length > 0 && fresh !== null;
      } else if (!entry.seeded && machines[0] !== undefined && fresh) {
        // He typed before they came: they fill what he left as it started.
        const d = entry.draft;
        const seed = newDraft(machines[0], null, fresh);
        if (!machines.includes(d.machine)) d.machine = seed.machine;
        if (d.profile === null) {
          d.model ??= seed.model;
          d.effort ??= seed.effort;
        }
        for (const limit of LIMITS)
          if (!d.limits[limit].trim()) d.limits[limit] = seed.limits[limit];
        entry.seeded = true;
      }
      drafts.set(key, entry);
      return entry;
    }
    if (known) return known;
    const view = routineOf(key);
    if (!view?.form) return undefined;
    const keep = setupOf(view, view.form);
    const entry = entryOfDraft(
      draftOfSetup(keep, routine.machine, routine.name),
      keep,
    );
    drafts.set(key, entry);
    return entry;
  }

  /** Marks an edit of his, and draws every view of the draft. */
  function edited(entry: Entry): void {
    entry.rev += 1;
    entry.refusal = null;
    renderAll();
  }

  const renderAll = () => {
    for (const view of viewsOf(key)) view.render();
  };

  // The task's editor, the prompt box's.
  taskHost.innerHTML = `<div class="prompt-box"><div class="prompt-editor"></div></div>${ACCEPT_BUTTON}`;
  const text = createTextEditor({
    parent: taskHost.querySelector(".prompt-editor") as HTMLElement,
    label: "The routine's task",
    placeholder:
      "What each run should do, as you would prompt an agent. Markdown.",
    onChange: (value) => {
      const entry = drafts.get(key);
      // Only his typing changes the task: not the editor's own start, nor
      // the draft's task that the view puts in.
      if (
        !ready ||
        settingTask ||
        !entry ||
        entry.busy ||
        entry.draft.task === value
      )
        return;
      entry.draft.task = value;
      edited(entry);
    },
    // No agent: the completion offers the text's words and the snippets.
    agent: () => null,
    entries: () => [],
    completion: savedCompletion,
    minHeight: () => 220,
    maxHeight: () => Math.max(320, root.clientHeight * 0.7),
    acceptButton: taskHost.querySelector("button.accept") as HTMLButtonElement,
    refusal: () =>
      drafts.get(key)?.busy ? "The routine is being saved" : null,
    owner: () => key,
  });
  taskHost.prepend(text.completion.node);
  text.box.addEventListener(
    "compositionstart",
    () => {
      composingTask = true;
    },
    { signal },
  );
  text.box.addEventListener(
    "compositionend",
    () => {
      composingTask = false;
      render();
    },
    { signal },
  );
  signal.addEventListener("abort", () => {
    const anchor = menuAnchor();
    if (anchor && root.contains(anchor)) closeMenu(false);
    text.reset();
    text.destroy();
  });

  // ---- Drawing

  /** Replaces the box's rows whose markup changed, in the given order, and keeps the rest. */
  const drawn = new Map<string, string>();
  function reconcile(box: HTMLElement, rows: [string, string][]): boolean {
    let changed = false;
    const wanted = new Set(rows.map(([k]) => k));
    for (const el of [...box.children] as HTMLElement[])
      if (!wanted.has(el.dataset.row ?? "")) {
        el.remove();
        drawn.delete(el.dataset.row ?? "");
        changed = true;
      }
    let prev: Element | null = null;
    for (const [k, html] of rows) {
      let el = [...box.children].find(
        (c) => (c as HTMLElement).dataset.row === k,
      );
      if (!el || drawn.get(k) !== html) {
        const template = document.createElement("template");
        template.innerHTML = html;
        const fresh = template.content.firstElementChild as Element;
        if (el) el.replaceWith(fresh);
        else if (prev) prev.after(fresh);
        else box.prepend(fresh);
        el = fresh;
        drawn.set(k, html);
        changed = true;
      } else if (el.previousElementSibling !== prev) {
        if (prev) prev.after(el);
        else box.prepend(el);
      }
      prev = el;
    }
    return changed;
  }

  function headHtml(d: EditorDraft): string {
    const ws = d.workspace.trim();
    const wsControl = typingWorkspace
      ? `<label class="re-pill" data-section="workspace" data-dirty="workspace"><i class="re-pip"></i><span class="re-k">workspace</span><input data-field="workspace" placeholder="new workspace" spellcheck="false" autocomplete="off"></label>`
      : `<button type="button" class="re-pill re-menu-btn" data-act="pick-workspace" data-field="workspace" value="${esc(d.workspace)}" data-section="workspace" data-dirty="workspace" aria-label="Workspace" aria-haspopup="menu" aria-expanded="false"><i class="re-pip"></i><span class="re-k">workspace</span><span class="re-v${ws ? "" : " re-placeholder"}">${esc(ws || "none")}</span><span class="re-caret" aria-hidden="true">▾</span></button>`;
    return `<div class="re-head" data-row="head">
  <input class="re-name" data-field="name" aria-label="The routine's name" spellcheck="false" autocomplete="off"${editing ? " readonly" : ""}>
  <span class="re-pills">
    <button type="button" class="re-pill re-menu-btn" data-act="pick-machine" data-field="machine" value="${esc(d.machine)}" data-section="machine" data-dirty="machine" aria-label="Machine" aria-haspopup="menu" aria-expanded="false"><i class="re-pip"></i><span class="re-k">machine</span><span class="re-v">${esc(d.machine || "—")}</span><span class="re-caret" aria-hidden="true">▾</span></button>
    ${wsControl}
  </span>
</div>`;
  }

  function scheduleControls(d: EditorDraft): string {
    const s = d.schedule;
    if (s.kind === "none")
      return `<div class="re-info">No schedule: only its listener or its inbox wakes it. Pick a kind to give it one.</div>`;
    if (s.kind === "once")
      return `<div class="re-line"><span class="re-dim">at</span><input class="re-input re-when" data-field="by" placeholder="fri 18:00" aria-label="When it runs" spellcheck="false" autocomplete="off"><span class="re-chips">${BY_PICKS.map((p) => chip("by-pick", p, p)).join("")}</span></div>`;
    if (s.kind === "every") {
      const e = s.every;
      const units = (Object.keys(UNITS) as Unit[]).filter(
        (u) => u !== "s" || e.unit === "s",
      );
      const ruled = e.unit === "m" || e.unit === "h";
      const shaped = e.window !== null || !e.days.every(Boolean);
      return `<div class="re-line"><span class="re-dim">every</span><input class="re-input re-n" data-field="n" inputmode="numeric" aria-label="How many" autocomplete="off">${seg(
        "unit",
        units.map((u): [string, string] => [u, `${UNITS[u]}s`]),
        e.unit,
        { at: "unit" },
      )}<span class="re-chips">${EVERY_PICKS.map((p) => chip("every-pick", p, p)).join("")}</span></div>${
        ruled || shaped
          ? `<div class="re-rule">${dayStrip("every-day", e.days, "days")}${
              e.window
                ? `<span class="re-dim">from</span><input class="re-input re-clock" data-field="from" aria-label="From" autocomplete="off"><span class="re-dim">to</span><input class="re-input re-clock" data-field="to" aria-label="To" autocomplete="off"><button type="button" class="re-del" data-act="no-window" title="All day again">× window</button>`
                : `<button type="button" class="re-add" data-act="window">+ between two times</button>`
            }</div>`
          : ""
      }`;
    }
    if (s.kind === "times")
      return `<div class="re-rules">${s.sets
        .map(
          (set, si) =>
            `<div class="re-rule">${dayStrip("set-day", set.days, `days${si}`, si)}<span class="re-dim">at</span>${set.times
              .map(
                (_, ti) =>
                  `<span class="re-time"><input data-field="t${si}.${ti}" aria-label="Time ${ti + 1}" spellcheck="false" autocomplete="off">${set.times.length > 1 ? `<button type="button" class="re-x" data-act="del-time" data-arg="${si}.${ti}" title="Remove this time" aria-label="Remove this time">×</button>` : ""}</span>`,
              )
              .join(
                "",
              )}<button type="button" class="re-add" data-act="add-time" data-arg="${si}" data-at="add${si}">+ time</button>${s.sets.length > 1 ? `<button type="button" class="re-del" data-act="del-set" data-arg="${si}" title="Remove these days">×</button>` : ""}</div>`,
        )
        .join(
          "",
        )}</div><div class="re-line"><button type="button" class="re-add" data-act="add-set" data-at="addset">+ other days</button><span class="re-dim">Each row writes cron lines.</span></div>`;
    return `<div class="re-rules">${s.lines
      .map(
        (_, i) =>
          `<div class="re-cron"><input class="re-input" data-field="cron${i}" placeholder="0 7 * * 1-5" aria-label="Cron line ${i + 1}" spellcheck="false" autocomplete="off"><span class="re-says" data-out="says${i}"></span>${s.lines.length > 1 ? `<button type="button" class="re-del" data-act="del-cron" data-arg="${i}" title="Remove this line">×</button>` : ""}</div>`,
      )
      .join(
        "",
      )}</div><div class="re-line"><button type="button" class="re-add" data-act="add-cron">+ cron line</button><span class="re-chips">${CRON_PICKS.map(([line, words]) => chip("cron-pick", line, `+ ${words}`)).join("")}</span></div>`;
  }

  function whenRow(d: EditorDraft): string {
    const s = d.schedule;
    const repeats = s.kind !== "once" && s.kind !== "none";
    const kinds: [ScheduleKind, string][] = [
      ["every", "Every …"],
      ["times", "At times"],
      ["cron", "Cron"],
      ["once", "Once"],
    ];
    return row(
      "when",
      "schedule",
      `<div class="re-line">${seg("kind", kinds, s.kind)}${
        repeats
          ? `<label class="re-until" data-section="by"><input type="checkbox" data-field="has-by"> until a deadline</label>${s.hasBy ? `<input class="re-input re-when" data-field="by" placeholder="fri 18:00" aria-label="Deadline" spellcheck="false" autocomplete="off">` : ""}`
          : ""
      }</div>${scheduleControls(d)}<div class="re-summary" data-out="summary"></div><div data-out="over"></div><div class="re-error" data-out="err-when"></div>`,
    );
  }

  const watchChips = () =>
    `<span class="re-chips">${WATCHES.slice(0, 4)
      .map(([kind, words]) =>
        chip("hint", kind, kind).replace(
          "<button ",
          `<button title="${esc(words)}" `,
        ),
      )
      .join("")}</span>`;
  const hintField = `<input class="re-input re-wide" data-field="hint" data-at="trigger" placeholder="or tell the keeper what the trigger should watch" aria-label="What the trigger should watch" spellcheck="false" autocomplete="off">`;

  function triggerRow(d: EditorDraft, entry: Entry): string {
    let body: string;
    if (!editing) {
      body = `<div class="re-line">${seg(
        "want-trigger",
        [
          ["0", "None (run on schedule)"],
          ["1", "Add trigger (via keeper)"],
        ],
        d.wantTrigger ? "1" : "0",
      )}</div>${
        d.wantTrigger
          ? `${watchChips()}<div class="re-line">${hintField}</div><div class="re-info">The schedule says how often the trigger looks. The routine stays off while its keeper builds the trigger with you, and proposes its runs and limits.</div>`
          : ""
      }`;
    } else if (entry.keep?.trigger !== "none") {
      body = d.removeTrigger
        ? `<div class="re-warn">The save removes the trigger and its triage: each due time then wakes a run. <button type="button" class="re-mini" data-act="keep-trigger">Keep it</button></div>`
        : confirmingRemove
          ? `<div class="re-warn">Remove the trigger, its script, its listener, and its triage when you save? Each due time then wakes a run. <button type="button" class="re-mini re-danger" data-act="remove-trigger" data-arg="yes">Yes, remove</button><button type="button" class="re-mini" data-act="remove-trigger" data-arg="no">Cancel</button></div>`
          : `<div class="re-line">${seg(
              "trigger-state",
              [
                ["on", "On (script + triage)"],
                ["off", "Off"],
              ],
              d.triggerState,
              { warn: ["off"] },
            )}<button type="button" class="re-mini" data-act="talk-keeper">Talk to keeper</button><button type="button" class="re-mini re-danger" data-act="remove-trigger">Remove…</button></div>${
              d.triggerState === "off"
                ? `<div class="re-info">Off: each due time wakes a run, without the trigger or its triage.</div>`
                : ""
            }`;
    } else
      body = `<div class="re-line"><span class="re-dim">None: each due time wakes a run.</span>${entry.addingTrigger ? "" : `<button type="button" class="re-mini" data-act="add-trigger"${askingKeepers.has(key) ? " disabled" : ""}>+ Add trigger via keeper</button>`}</div>${
        entry.addingTrigger
          ? `${watchChips()}<div class="re-line">${hintField}<button type="button" class="re-mini" data-act="ask-keeper"${askingKeepers.has(key) ? " disabled" : ""}>Open the keeper</button><button type="button" class="re-mini" data-act="add-trigger"${askingKeepers.has(key) ? " disabled" : ""}>Cancel</button></div><div class="re-info">The keeper writes the trigger with you and turns it on once you agree; the routine runs on its schedule meanwhile.</div>`
          : ""
      }`;
    return row(
      "trigger",
      "trigger",
      `${body}<div class="re-error" data-out="err-trigger"></div>`,
    );
  }

  function runsRow(d: EditorDraft, lists: ApproverModels): string {
    const profiles = profilesOf();
    const shown = d.profile ?? "routine";
    const harness = harnessOf(d.profile, profiles);
    const efforts = [
      ...new Set([
        ...EFFORTS,
        ...(lists
          .find((l) => l.program === harness)
          ?.models.flatMap((m) => m.efforts) ?? []),
        ...(d.effort ? [d.effort] : []),
      ]),
    ];
    const modelControl = typingModel
      ? `<input class="re-input re-model" data-field="model" placeholder="its own model" aria-label="Model" spellcheck="false" autocomplete="off">`
      : `<button type="button" class="re-select re-menu-btn re-model-btn" data-act="pick-model" data-field="model" value="${esc(d.model ?? "")}" aria-label="Model" aria-haspopup="menu" aria-expanded="false"><span class="re-v${d.model ? "" : " re-placeholder"}">${esc(d.model || "its own model")}</span><span class="re-caret" aria-hidden="true">▾</span></button>`;
    return row(
      "runs-on",
      "runs on",
      `<div class="re-line"><button type="button" class="re-select re-menu-btn" data-act="pick-profile" data-field="profile" value="${esc(shown)}" aria-label="Profile" aria-haspopup="menu" aria-expanded="false"><span class="re-v">${esc(profileLabel(shown))}</span><span class="re-caret" aria-hidden="true">▾</span></button>${modelControl}${seg(
        "effort",
        [["", "own"], ...efforts.map((e): [string, string] => [e, e])],
        d.effort ?? "",
      )}</div><div class="re-dim" data-out="runs-note"></div><div data-out="model-warning"></div>`,
    );
  }

  function limitsRow(d: EditorDraft, recordless: boolean): string {
    const cell = (limit: RoutineLimit, before: string, after: string) =>
      `<label class="re-cell">${before ? `<span>${before}</span>` : ""}<input data-field="${limit}" inputmode="decimal" aria-label="${limit}" autocomplete="off"><span>${after}</span></label>`;
    return row(
      "limits",
      "limits",
      `<div class="re-line">${cell("runs-per-day", "", "/day")}${cell("dollars-per-week", "$", "/week")}${cell("dollars-per-run", "$", "/run")}${cell("max-minutes", "", "min")}<span data-section="limits-mode">${seg(
        "soft",
        [
          ["0", "Hard"],
          ["1", "Soft"],
        ],
        d.soft ? "1" : "0",
        { warn: ["1"], disabled: recordless },
      )}</span></div><div class="re-dim" data-out="limits-note"></div><div class="re-error" data-out="err-limits"></div>`,
      "limits limits-mode",
    );
  }

  function accessRow(d: EditorDraft, keeper: boolean): string {
    const harness = harnessOf(d.profile, profilesOf());
    const hosts = takesHosts(d)
      ? `<span class="re-hosts">${d.domains.map((h) => `<span class="re-host">${esc(h)}<button type="button" class="re-x" data-act="del-host" data-arg="${esc(h)}" title="Remove ${esc(h)}" aria-label="Remove ${esc(h)}">×</button></span>`).join("")}<input class="re-input re-host-field" data-field="host" placeholder="+ host, RET" aria-label="Add hosts" spellcheck="false" autocomplete="off"></span>`
      : d.wantSandbox
        ? `<span class="re-dim">The keeper adds the hosts that its trigger needs.</span>`
        : "";
    const warning =
      !keeper && d.wantSandbox && harness !== "claude"
        ? `<div class="re-warn">Only Claude Code has a sandbox: a run on ${esc(harness)} starts outside it, with all your rights. The hosts stay for a way back.</div>`
        : !d.wantSandbox
          ? `<div class="re-warn">A run outside the sandbox reads and writes every file that you can, and reaches every host.</div>`
          : "";
    return row(
      "access",
      "access",
      `<div class="re-line">${seg(
        "sandbox",
        [
          ["1", "Sandbox"],
          ["0", "Outside sandbox"],
        ],
        d.wantSandbox ? "1" : "0",
        { warn: ["0"] },
      )}${hosts}</div>${warning}<div class="re-error" data-out="err-access"></div>`,
    );
  }

  function moreRows(
    d: EditorDraft,
    entry: Entry,
    lists: ApproverModels,
    recordless: boolean,
  ): [string, string][] {
    const toggle: [string, string] = [
      "more",
      `<button type="button" class="re-more" data-row="more" data-act="more" aria-expanded="${entry.more}"><span>${entry.more ? "▾" : "▸"} More properties</span><span class="re-dim" data-out="more-words"></span></button>`,
    ];
    if (!entry.more) return [toggle];
    const off = recordless
      ? `<div class="re-dim">These switches are ama's record of a routine that is on: they wait until it is.</div>`
      : "";
    const tidy = tidyKey(d.tidy.schedule);
    const rows: [string, string][] = [
      toggle,
      [
        "trial",
        row(
          "trial",
          "trial",
          `<div class="re-line">${seg(
            "trial",
            [
              ["1", "On"],
              ["0", "Off"],
            ],
            d.trial ? "1" : "0",
            { disabled: recordless },
          )}<span class="re-dim">${d.trial ? "Each run shows in the log book, also a quiet one." : "A quiet run stays out of the log book."}</span></div>${off}`,
        ),
      ],
      [
        "memory",
        row(
          "memory",
          "memory",
          `<div class="re-line"><button type="button" class="re-select re-menu-btn" data-act="pick-tidy" data-field="tidy" value="${esc(tidy)}" aria-label="When memory.md is tidied" aria-haspopup="menu" aria-expanded="false"${recordless ? " disabled" : ""}><span class="re-v">tidy ${esc(tidySchedule(d.tidy.schedule))}</span><span class="re-caret" aria-hidden="true">▾</span></button>${seg(
            "tidy-mode",
            [
              ["auto", "Lands by itself"],
              ["ask", "Asks first"],
            ],
            d.tidy.mode,
            { disabled: recordless },
          )}${editing && !recordless ? `<button type="button" class="re-mini" data-act="tidy-now">Tidy now</button>` : ""}</div>${off}`,
        ),
      ],
    ];
    if (editing) {
      const own = approverKey(d.approver);
      rows.push([
        "approver",
        row(
          "approver",
          "approver",
          `<div class="re-line"><button type="button" class="re-select re-menu-btn" data-act="pick-approver" data-field="approver" value="${esc(own)}" aria-label="The approver of its script changes" aria-haspopup="menu" aria-expanded="false"${recordless ? " disabled" : ""}><span class="re-v">${esc(own || "the machine's")}</span><span class="re-caret" aria-hidden="true">▾</span></button><span class="re-dim">approves its script changes</span></div>${off}`,
        ),
      ]);
    }
    void lists;
    return rows;
  }

  function propRows(
    d: EditorDraft,
    entry: Entry,
    view: RoutineView | undefined,
  ): [string, string][] {
    const keeper = byKeeper(d);
    const lists = listsOf(d);
    const recordless = editing && !view?.record;
    const showTrigger =
      d.schedule.kind !== "once" || (editing && entry.keep?.trigger !== "none");
    return [
      ["when", whenRow(d)],
      ...(showTrigger
        ? [["trigger", triggerRow(d, entry)] as [string, string]]
        : []),
      ...(keeper
        ? [
            [
              "runs",
              row(
                "runs",
                "runs, limits",
                `<div class="re-dim">The keeper proposes them once it rehearsed the routine with you; config.yaml's routines.new holds until then.</div>`,
              ),
            ] as [string, string],
          ]
        : [
            ["runs-on", runsRow(d, lists)] as [string, string],
            ["limits", limitsRow(d, recordless)] as [string, string],
          ]),
      ["access", accessRow(d, keeper)],
      ...(keeper ? [] : moreRows(d, entry, lists, recordless)),
    ];
  }

  /** The draft's machine's models, once the page knows the machine. */
  const listsOf = (d: EditorDraft): ApproverModels =>
    machinesOf().includes(d.machine) ? modelsOf(d.machine, renderAll) : [];

  function yamlHtml(d: EditorDraft, entry: Entry): string {
    const lines = buildYamlPreview(d, entry.keep, context());
    const mark = { header: "", plain: "  ", add: "+ ", del: "- " };
    return `<div class="re-yaml" data-row="yaml">${lines.map((l) => `<div class="re-y-${l.kind}">${mark[l.kind]}${esc(l.text)}</div>`).join("")}</div>`;
  }

  // ---- Values and outputs

  function fieldValue(d: EditorDraft, field: string): string {
    const s = d.schedule;
    const time = /^t(\d+)\.(\d+)$/.exec(field);
    if (time) {
      const c = s.sets[Number(time[1])]?.times[Number(time[2])];
      return c ? clockText(c) : "";
    }
    const cron = /^cron(\d+)$/.exec(field);
    if (cron) return s.lines[Number(cron[1])] ?? "";
    if ((LIMITS as string[]).includes(field))
      return d.limits[field as RoutineLimit];
    switch (field) {
      case "name":
        return d.named || editing ? d.name : "";
      case "machine":
        return d.machine;
      case "workspace":
        return d.workspace;
      case "n":
        return s.every.n;
      case "from":
      case "to":
        return s.every.window ? clockText(s.every.window[field]) : "";
      case "by":
        return s.byText;
      case "hint":
        return d.triggerHint;
      case "host":
        return d.hostText;
      case "profile":
        return d.profile ?? "routine";
      case "model":
        return d.model ?? "";
      case "tidy":
        return tidyKey(d.tidy.schedule);
      case "approver":
        return approverKey(d.approver);
      default:
        return "";
    }
  }

  function setField(entry: Entry, field: string, el: HTMLElement): void {
    const d = entry.draft;
    const s = d.schedule;
    const value = (el as HTMLInputElement).value;
    const time = /^t(\d+)\.(\d+)$/.exec(field);
    const cron = /^cron(\d+)$/.exec(field);
    if (time) {
      const set = s.sets[Number(time[1])];
      if (set) set.times[Number(time[2])] = clockOfText(value);
    } else if (cron) s.lines[Number(cron[1])] = value;
    else if ((LIMITS as string[]).includes(field))
      d.limits[field as RoutineLimit] = value;
    else if (field === "name") {
      d.name = value;
      d.named = value.trim() !== "";
    } else if (field === "machine") d.machine = value;
    else if (field === "workspace") d.workspace = value;
    else if (field === "has-by") s.hasBy = (el as HTMLInputElement).checked;
    else if (field === "by") s.byText = value;
    else if (field === "n") s.every.n = value;
    else if ((field === "from" || field === "to") && s.every.window)
      s.every.window[field] = clockOfText(value);
    else if (field === "hint") d.triggerHint = value;
    else if (field === "host") d.hostText = value;
    else if (field === "profile")
      setProfile(
        d,
        profileOfKey(value, entry.keep?.form.profile),
        profilesOf(),
        freshOf(),
      );
    else if (field === "model") d.model = value.trim() || null;
    else if (field === "tidy") d.tidy.schedule = tidyOfKey(value);
    else if (field === "approver") d.approver = approverOfKey(value);
  }

  /**
   * Puts the draft's values into the fields. A focused field stays as typed,
   * except when an external rebase changed an untouched value (so the next
   * keystroke never overwrites what changed elsewhere). For the task editor,
   * local typing always keeps `text.box.value === d.task`, so any mismatch
   * outside IME composition came from a rebase or another split view.
   */
  function syncValues(d: EditorDraft, entry: Entry): void {
    const rebased = syncedRebase !== entry.rebaseRev;
    syncedRebase = entry.rebaseRev;
    for (const el of root.querySelectorAll<HTMLElement>("[data-field]")) {
      if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement))
        continue;
      const field = el.dataset.field ?? "";
      if (el instanceof HTMLInputElement && el.type === "checkbox") {
        const value = d.schedule.hasBy ? "1" : "0";
        const was = lastFieldValues.get(field);
        const cur = el.checked ? "1" : "0";
        if (el !== document.activeElement || (rebased && cur === was))
          el.checked = d.schedule.hasBy;
        lastFieldValues.set(field, value);
      } else {
        const value = fieldValue(d, field);
        const was = lastFieldValues.get(field);
        if (
          el !== document.activeElement ||
          (rebased && el.value === was && el.value !== value)
        ) {
          if (el.value !== value) el.value = value;
        }
        lastFieldValues.set(field, value);
      }
    }
    if (!composingTask && text.box.value !== d.task) {
      settingTask = true;
      try {
        text.editor.setValue(d.task);
      } finally {
        settingTask = false;
      }
    }
  }

  /** The texts of the [data-out] places, as last written, so that an unchanged one stays. */
  const written = new WeakMap<Element, string>();

  function outputs(
    entry: Entry,
    c: Compiled,
    view: RoutineView | undefined,
    visible: Problem[],
  ): Record<string, string> {
    const d = entry.draft;
    const now = new Date();
    const out: Record<string, string> = {};
    const name = editing ? routine.name : draftName(d);
    const keeper = byKeeper(d);
    const changes = entry.keep ? changeWords(entry.keep, c.setup) : [];
    out.back = editing ? esc(routine.name) : "Routines";
    out.title = editing ? `Edit ${esc(routine.name)}` : "New routine";
    out.status = entry.busy
      ? editing
        ? entry.keep && d.machine !== entry.keep.machine
          ? "moving…"
          : "saving…"
        : "starting…"
      : editing
        ? changes.length
          ? `${changes.length} changed`
          : visible.length
            ? `${visible.length} problem${visible.length === 1 ? "" : "s"}`
            : hasTriggerHint(entry)
              ? "trigger hint"
              : "no changes"
        : keeper
          ? "built by its keeper"
          : "turns on at once";
    if (editing && entry.keep && d.machine !== entry.keep.machine)
      out["move-note"] =
        `<div class="re-warn">Moves <b>${esc(routine.name)}</b> from <b>${esc(entry.keep.machine)}</b> to <b>${esc(d.machine)}</b> on Save: ${esc(d.machine)} tests its trigger script first; logins and tools stay on ${esc(entry.keep.machine)}, past runs stay there, and its keeper starts new on ${esc(d.machine)}.</div>`;
    const lists = listsOf(d);
    // The schedule: in words, its next times, and how often a day.
    const sum = c.schedule;
    if (sum.value) {
      const limit = runsLimit(d, entry.keep, freshOf());
      const n = sum.perDay;
      const often =
        d.schedule.kind === "once"
          ? "one run, at its time"
          : n === null
            ? ""
            : !n
              ? "not due in the next 7 days"
              : checks(d)
                ? `${n} check${n === 1 ? "" : "s"} a day: a run wakes only when events pass the gate`
                : `${n} run${n === 1 ? "" : "s"} a day${limit ? ` · the limit is ${limit}` : ""}`;
      out.summary = `<span class="re-words">${esc(sum.words)}</span>${sum.next.length ? `<span class="re-meta">next: ${sum.next.map((t) => esc(clock(t.getTime(), now.getTime()))).join(" · ")}</span>` : ""}${often ? `<span class="re-meta">${often}</span>` : ""}`;
    }
    const over = overLimit(d, sum.perDay, entry.keep, freshOf());
    if (over)
      out.over = `<div class="re-warn"><span>${esc(sum.words.replace(/\.$/, ""))} is <b>${over.n} runs a day</b>, and the limit is ${over.limit}.</span><button type="button" class="re-mini" data-act="allow" data-arg="${over.n}">Allow ${over.n}</button></div>`;
    for (const [i, line] of d.schedule.lines.entries()) {
      const says = cronLineSays(line);
      out[`says${i}`] = !says
        ? `<span class="re-dim">minute hour day month weekday</span>`
        : "error" in says
          ? `<span class="re-bad-text">${esc(says.error)}</span>`
          : esc(says.words);
    }
    // The runs.
    out["runs-note"] = esc(profileNote(d.profile, profilesOf()));
    const warning = modelWarning(d, lists, profilesOf());
    if (warning)
      out["model-warning"] = `<div class="re-warn">${esc(warning)}</div>`;
    out["limits-note"] = d.soft
      ? "Soft: a run past a limit goes on, and tells you."
      : "Hard: a limit holds the routine until the day or the week ends.";
    out["more-words"] = esc(
      `trial ${d.trial ? "on" : "off"} · memory ${tidySchedule(d.tidy.schedule)}, ${d.tidy.mode === "auto" ? "lands by itself" : "asks first"}${editing ? ` · approver ${d.approver ? approverKey(d.approver) : "the machine's"}` : ""}`,
    );
    // The task.
    const task = d.task.trim();
    out.counts = `${task ? d.task.split("\n").length : 0} lines · ${task.length}${editing ? "" : ` of ${NEW_TASK_MOST}`} characters · Markdown · RET is a newline`;
    // The errors, each in its row.
    for (const p of visible) {
      const place = errorPlace(p);
      out[place] = out[place]
        ? `${out[place]}<br>${esc(p.error)}`
        : esc(p.error);
    }
    // The footer.
    out.readback = editing
      ? changes.length
        ? `<b>${changes.length} change${changes.length === 1 ? "" : "s"}:</b> <span class="re-changes">${esc(changes.join(" · "))}</span>`
        : `Editing <b>${esc(routine.name)}</b> beside its log book: s-f goes there.`
      : keeper
        ? `Creates <b>${esc(name)}</b> on <b>${esc(d.machine)}</b>, and opens its keeper to build the trigger with you.`
        : `Creates and starts <b>${esc(name)}</b> on <b>${esc(d.machine)}</b>${sum.words ? ` · ${esc(sum.words)}` : ""}`;
    const { refusal } = entry;
    const n = refusal ? allowedRuns(refusal) : null;
    const first = entry.tried ? c.problems[0] : undefined;
    out["footer-error"] = refusal
      ? `${esc(refusal)}${n ? ` <button type="button" class="re-mini" data-act="allow" data-arg="${n}">Allow ${n}</button>` : ""}`
      : first
        ? esc(first.error)
        : "";
    out["drop-label"] = editing ? "Discard" : "Cancel";
    out["commit-label"] = editing
      ? changes.length
        ? `Save ${changes.length} change${changes.length === 1 ? "" : "s"}`
        : "Save changes"
      : keeper
        ? "Start &amp; open keeper"
        : "Start routine";
    out["yaml-dot"] = changes.length ? " ●" : "";
    if (editing && view && !view.form) out.notice = noFormNotice(view);
    return out;
  }

  /**
   * Whether a render runs. A focused field that it draws anew fires change
   * as it goes, and the render of that change comes after this one.
   */
  let rendering = false;

  /** Draws the view from the draft. */
  function render(): void {
    if (signal.aborted) return;
    if (rendering) {
      queueMicrotask(() => !signal.aborted && render());
      return;
    }
    rendering = true;
    try {
      draw();
    } finally {
      rendering = false;
    }
  }

  function draw(): void {
    const entry = entryOf();
    root.classList.toggle("re-missing", !entry);
    if (!entry) {
      const view = routineOf(key);
      writeOutputs({
        title: `Edit ${esc(routine.name)}`,
        back: esc(routine.name),
        notice: view
          ? noFormNotice(view)
          : `${esc(routine.machine)} has no routine ${esc(routine.name)}${store.routines.at ? "" : " yet: the routines are still loading"}.`,
      });
      return;
    }
    const d = entry.draft;
    const view = editing ? routineOf(key) : undefined;
    const c = compileDraft(d, entry.keep, context());
    const visible = c.problems.filter(
      (p) => entry.tried || !QUIET_UNTIL_TRIED.has(p.focus),
    );
    const focused = placeOfFocus();
    const openAnchor = menuAnchor();
    const openMenuAct =
      openAnchor && root.contains(openAnchor)
        ? (openAnchor.dataset.act ?? null)
        : null;
    let moved = reconcile(headBox, [["head", headHtml(d)]]);
    moved =
      reconcile(
        rowsBox,
        entry.yaml ? [["yaml", yamlHtml(d, entry)]] : propRows(d, entry, view),
      ) || moved;
    syncValues(d, entry);
    // A new routine's name follows its task until he types one.
    const nameField = root.querySelector<HTMLInputElement>(
      '[data-field="name"]',
    );
    if (nameField && !editing) nameField.placeholder = suggestName(d.task);
    writeOutputs(outputs(entry, c, view, visible));
    // The marks that follow from typed text.
    const bad = new Set(visible.map((p) => p.at ?? p.focus));
    for (const el of root.querySelectorAll<HTMLElement>(
      "[data-field], [data-at]",
    ))
      el.classList.toggle(
        "re-bad",
        bad.has(el.dataset.at ?? el.dataset.field ?? ""),
      );
    const dirty = new Set<string>(
      entry.keep ? diffSections(entry.keep, c.setup) : [],
    );
    for (const el of root.querySelectorAll<HTMLElement>("[data-dirty]"))
      el.classList.toggle(
        "dirty",
        (el.dataset.dirty ?? "").split(" ").some((s) => dirty.has(s)),
      );
    const hint = d.triggerHint.trim().toLowerCase();
    const every = d.schedule.every;
    const plain = every.window === null && every.days.every(Boolean);
    for (const el of root.querySelectorAll<HTMLElement>(".re-chip")) {
      const arg = el.dataset.arg ?? "";
      const on =
        (el.dataset.act === "hint" && hint === arg.toLowerCase()) ||
        (el.dataset.act === "every-pick" &&
          plain &&
          `${Number(every.n)}${every.unit}` === arg);
      el.classList.toggle("on", on);
    }
    for (const el of root.querySelectorAll<HTMLElement>('[data-act="view"]')) {
      const on = (el.dataset.arg === "yaml") === entry.yaml;
      el.classList.toggle("on", on);
      el.setAttribute("aria-pressed", String(on));
    }
    const primary = root.querySelector(".re-primary") as HTMLButtonElement;
    primary.classList.toggle("re-keeper", byKeeper(d));
    primary.disabled =
      entry.busy ||
      (editing
        ? dirty.size === 0
        : !machinesOf().includes(d.machine) || store.config === null);
    // While a start or a save runs, the form takes no edit; an edit's log
    // book beside it stays. A field that had the focus gives it up, as
    // Chrome leaves it there, where its keys, such as q, would go nowhere.
    root.inert = entry.busy;
    if (entry.busy && root.contains(document.activeElement))
      (document.activeElement as HTMLElement).blur();
    if (openMenuAct) {
      const btn = entry.busy
        ? null
        : root.querySelector<HTMLButtonElement>(
            `[data-act="${CSS.escape(openMenuAct)}"]`,
          );
      if (btn && !btn.disabled) openPicker(openMenuAct, btn, entry, false);
      else closeMenu(false);
    } else if (moved) restoreFocus(focused);
    if (pendingFocus) {
      const target = pendingFocus;
      pendingFocus = null;
      requestAnimationFrame(() => !signal.aborted && goTo(target));
    }
  }

  function writeOutputs(out: Record<string, string>): void {
    for (const el of root.querySelectorAll<HTMLElement>("[data-out]")) {
      const html = out[el.dataset.out ?? ""] ?? "";
      if (written.get(el) === html) continue;
      el.innerHTML = html;
      written.set(el, html);
      el.hidden = html === "";
    }
  }

  /** What has the focus in the rows, so that a row drawn anew gives it back: its field, or its act. */
  function placeOfFocus(): {
    selector: string;
    start: number | null;
    end: number | null;
  } | null {
    const el = document.activeElement;
    if (!(el instanceof HTMLElement) || !root.contains(el)) return null;
    const field = el.dataset.field;
    const selector = field
      ? `[data-field="${CSS.escape(field)}"]`
      : el.dataset.act
        ? `[data-act="${CSS.escape(el.dataset.act)}"]${el.dataset.arg !== undefined ? `[data-arg="${CSS.escape(el.dataset.arg)}"]` : ""}`
        : null;
    if (!selector) return null;
    const input = el instanceof HTMLInputElement ? el : null;
    let start: number | null = null;
    let end: number | null = null;
    try {
      start = input?.selectionStart ?? null;
      end = input?.selectionEnd ?? null;
    } catch {}
    return { selector, start, end };
  }

  function restoreFocus(
    place: {
      selector: string;
      start: number | null;
      end: number | null;
    } | null,
  ): void {
    if (!place || root.contains(document.activeElement)) return;
    const el = root.querySelector<HTMLElement>(place.selector);
    if (!el) return;
    el.focus({ preventScroll: true });
    if (el instanceof HTMLInputElement && place.start !== null)
      try {
        el.setSelectionRange(place.start, place.end ?? place.start);
      } catch {}
  }

  /** Focuses a field once a render drew it, with its text selected, as after "+ time". */
  function focusField(field: string): void {
    const el = root.querySelector<HTMLInputElement>(
      `[data-field="${CSS.escape(field)}"]`,
    );
    el?.focus();
    el?.select();
  }

  /** Goes to a part of the editor: a section's row or field, or a problem's place. */
  function goTo(section: string, at?: string): void {
    const entry = drafts.get(key);
    if (!entry) return;
    if (
      entry.yaml &&
      section !== "name" &&
      section !== "workspace" &&
      section !== "machine"
    ) {
      entry.yaml = false;
      renderAll();
    }
    if (["trial", "memory", "approver"].includes(section) && !entry.more) {
      entry.more = true;
      renderAll();
    }
    if (section === "task") {
      taskHost.scrollIntoView({ behavior: "smooth", block: "center" });
      text.box.focus({ preventScroll: true });
      return;
    }
    const find = (selector: string) =>
      root.querySelector<HTMLElement>(selector);
    // A part's own field goes first, as the deadline's before its checkbox.
    const place =
      (at &&
        find(
          `[data-field="${CSS.escape(at)}"], [data-at="${CSS.escape(at)}"]`,
        )) ||
      find(`[data-field="${CSS.escape(section)}"]`) ||
      find(`[data-section="${CSS.escape(section)}"]`);
    if (!place) return;
    place.scrollIntoView({ behavior: "smooth", block: "center" });
    const focusable = "input, select, button:not([disabled])";
    const target = place.matches(focusable)
      ? place
      : place.querySelector<HTMLElement>(focusable);
    target?.focus({ preventScroll: true });
  }

  // ---- Acts

  /** Runs a button's act on the draft; returns a field to focus after the render. */
  function act(entry: Entry, name: string, arg: string): string | undefined {
    const d = entry.draft;
    const s = d.schedule;
    const [a = 0, b = 0] = arg.split(".").map(Number);
    switch (name) {
      case "kind":
        d.schedule = switchKind(s, arg as ScheduleKind);
        if (d.schedule.kind === "cron" && d.schedule.lines.every((l) => !l))
          return "cron0";
        if (d.schedule.kind === "once") return "by";
        return;
      case "unit":
        s.every.unit = arg as Unit;
        return;
      case "every-pick": {
        const [, n = "1", unit = "h"] = /^(\d+)(\w)$/.exec(arg) ?? [];
        s.every = { n, unit: unit as Unit, window: null, days: ALL_DAYS() };
        return;
      }
      case "window":
        s.every.window = { from: clockOfText("9"), to: clockOfText("17") };
        return "from";
      case "no-window":
        s.every.window = null;
        return;
      case "every-day":
        s.every.days[a] = !s.every.days[a];
        return;
      case "set-day": {
        const set = s.sets[a];
        if (set) set.days[b] = !set.days[b];
        return;
      }
      case "add-time": {
        const set = s.sets[a];
        if (!set) return;
        set.times.push(clockOfText("12"));
        return `t${a}.${set.times.length - 1}`;
      }
      case "del-time":
        s.sets[a]?.times.splice(b, 1);
        return;
      case "add-set": {
        const taken = s.sets.map((set) => set.days);
        const free = DAYS.map((_, i) => !taken.some((days) => days[i]));
        s.sets.push({
          days: free.some(Boolean) ? free : WEEKENDS(),
          times: [clockOfText("10")],
        });
        return `t${s.sets.length - 1}.0`;
      }
      case "del-set":
        s.sets.splice(a, 1);
        return;
      case "add-cron":
        s.lines.push("");
        return `cron${s.lines.length - 1}`;
      case "del-cron":
        s.lines.splice(a, 1);
        return;
      case "cron-pick":
        if (s.lines.length === 1 && !s.lines[0]?.trim()) s.lines = [arg];
        else if (!s.lines.includes(arg)) s.lines.push(arg);
        return;
      case "by-pick": {
        const read = readDeadline(arg, new Date());
        s.byText = "by" in read ? read.by : arg;
        return;
      }
      case "allow":
        allowRuns(d, Number(arg));
        return;
      case "want-trigger":
        d.wantTrigger = arg === "1";
        return d.wantTrigger ? "hint" : undefined;
      case "hint":
        d.triggerHint = arg;
        return;
      case "trigger-state":
        d.triggerState = arg as "on" | "off";
        return;
      case "remove-trigger":
        // Remove… asks in place; its yes marks the removal, which the save sends.
        confirmingRemove = arg === "";
        if (arg === "yes") d.removeTrigger = true;
        return;
      case "keep-trigger":
        d.removeTrigger = false;
        return;
      case "add-trigger":
        if (askingKeepers.has(key)) return;
        // Its Cancel drops the hint too.
        entry.addingTrigger = !entry.addingTrigger;
        if (!entry.addingTrigger) d.triggerHint = "";
        return entry.addingTrigger ? "hint" : undefined;
      case "effort":
        d.effort = arg || null;
        return;
      case "soft":
        d.soft = arg === "1";
        return;
      case "sandbox":
        d.wantSandbox = arg === "1";
        return;
      case "del-host":
        d.domains = d.domains.filter((h) => h !== arg);
        return;
      case "more":
        entry.more = !entry.more;
        return;
      case "trial":
        d.trial = arg === "1";
        return;
      case "tidy-mode":
        d.tidy.mode = arg as TidySetting["mode"];
        return;
      case "view":
        entry.yaml = arg === "yaml";
        return;
    }
  }

  /** Opens ama's popover menu for a picker button; returns true if `name` is a picker. */
  function openPicker(
    name: string,
    button: HTMLElement,
    entry: Entry,
    toggle = true,
  ): boolean {
    if (!name.startsWith("pick-")) return false;
    if (toggle && menuAnchor() === button) {
      closeMenu(true);
      return true;
    }
    const d = entry.draft;
    if (name === "pick-machine") {
      const targets = [...store.targets.values()].map((t) => t.info);
      if (d.machine && !targets.some((t) => t.label === d.machine))
        targets.unshift({
          label: d.machine,
          status: "online",
        } as (typeof targets)[number]);
      const items: MenuItem[] = editing
        ? targets.map((m) =>
            m.label === routine.machine
              ? {
                  label: m.label,
                  checked: d.machine === m.label,
                  detail: "current machine",
                  run: () => {
                    d.machine = m.label;
                    edited(entry);
                  },
                }
              : m.status === "online"
                ? {
                    label: m.label,
                    checked: d.machine === m.label,
                    detail: "online · moves routine on Save",
                    run: () => {
                      d.machine = m.label;
                      edited(entry);
                    },
                  }
                : {
                    label: m.label,
                    checked: d.machine === m.label,
                    disabled: true,
                    detail: `${m.status} · needs the machine connected`,
                    run: () => {},
                  },
          )
        : targets.map((m) => ({
            label: m.label,
            checked: d.machine === m.label,
            detail: m.status === "online" ? undefined : m.status,
            run: () => {
              d.machine = m.label;
              edited(entry);
            },
          }));
      showMenu(button, items, {
        ...(editing && {
          note:
            targets.length > 1
              ? "Moving runs the routine's trigger script once on the target machine first. Logins and tools do not move; its keeper starts new there."
              : "The dashboard has no other machine.",
        }),
      });
      return true;
    }
    if (name === "pick-workspace") {
      const current = d.workspace.trim();
      const none =
        !current || current.toLowerCase() === NO_WORKSPACE.toLowerCase();
      const existing = [...workspaces()]
        .filter(([w]) => w !== NO_WORKSPACE)
        .sort(([a], [b]) => a.localeCompare(b));
      const items: MenuItem[] = [];
      if (!none && !existing.some(([w]) => w === current))
        items.push({
          label: current,
          detail: "new workspace",
          checked: true,
          run: () => {
            d.workspace = current;
            edited(entry);
          },
        });
      for (const [w, views] of existing)
        items.push({
          label: w,
          detail: workspaceWords(views),
          checked: !none && current === w,
          run: () => {
            d.workspace = w;
            edited(entry);
          },
        });
      items.push({
        label: NO_WORKSPACE,
        className: items.length ? "part" : undefined,
        checked: none,
        run: () => {
          d.workspace = "";
          edited(entry);
        },
      });
      items.push({
        label: "New workspace…",
        className: "part",
        run: () => {
          workspaceBeforeTyping = d.workspace;
          typingWorkspace = true;
          render();
          focusField("workspace");
        },
      });
      showMenu(button, items);
      return true;
    }
    if (name === "pick-profile") {
      const profiles = profilesOf();
      const keys = profileKeys(profiles);
      const shown = d.profile ?? "routine";
      if (!keys.includes(shown)) keys.push(shown);
      showMenu(
        button,
        keys.map((k) => ({
          label: profileLabel(k),
          detail: profileNote(k === "routine" ? null : k, profiles),
          checked: shown === k,
          run: () => {
            setProfile(
              d,
              profileOfKey(k, entry.keep?.form.profile),
              profilesOf(),
              freshOf(),
            );
            edited(entry);
          },
        })),
      );
      return true;
    }
    if (name === "pick-model") {
      const lists = listsOf(d);
      const harness = harnessOf(d.profile, profilesOf());
      const available = lists.find((l) => l.program === harness)?.models ?? [];
      const current = d.model ?? "";
      const items: MenuItem[] = [
        {
          label: "Profile's own model",
          checked: current === "",
          run: () => {
            d.model = null;
            edited(entry);
          },
        },
        ...available.map((m) => ({
          label: m.id,
          detail: m.model !== m.id ? m.model : undefined,
          checked: current === m.id,
          run: () => {
            d.model = m.id;
            edited(entry);
          },
        })),
      ];
      if (current && !available.some((m) => m.id === current))
        items.push({
          label: current,
          detail: "custom model",
          checked: true,
          run: () => {
            d.model = current;
            edited(entry);
          },
        });
      items.push({
        label: "Other model…",
        className: "part",
        run: () => {
          modelBeforeTyping = d.model;
          typingModel = true;
          render();
          focusField("model");
        },
      });
      showMenu(button, items);
      return true;
    }
    if (name === "pick-tidy") {
      const tidy = tidyKey(d.tidy.schedule);
      const tidies = TIDY_PICKS.some(([k]) => k === tidy)
        ? TIDY_PICKS
        : [
            ...TIDY_PICKS,
            [tidy, tidySchedule(d.tidy.schedule)] as [string, string],
          ];
      showMenu(
        button,
        tidies.map(([k, words]) => ({
          label: `tidy ${words}`,
          checked: tidy === k,
          run: () => {
            d.tidy.schedule = tidyOfKey(k);
            edited(entry);
          },
        })),
      );
      return true;
    }
    if (name === "pick-approver") {
      const lists = listsOf(d);
      const own = approverKey(d.approver);
      const items: MenuItem[] = [
        {
          label: "the machine's",
          checked: own === "",
          run: () => {
            d.approver = null;
            edited(entry);
          },
        },
      ];
      const listed = new Set<string>();
      for (const l of lists)
        for (const m of l.models)
          for (const e of m.efforts.length ? m.efforts : ["medium"]) {
            const c = approverKey({ model: m.id, effort: e });
            listed.add(c);
            items.push({
              label: c,
              section: l.program,
              checked: own === c,
              run: () => {
                d.approver = approverOfKey(c);
                edited(entry);
              },
            });
          }
      if (own && !listed.has(own))
        items.splice(1, 0, {
          label: own,
          checked: true,
          run: () => {
            d.approver = approverOfKey(own);
            edited(entry);
          },
        });
      showMenu(button, items);
      return true;
    }
    return false;
  }

  /** The acts that leave the draft alone and go elsewhere. */
  function goOut(name: string): boolean {
    const view = routineOf(key);
    if (name === "talk-keeper" && view) void talkToKeeper(root, view, signal);
    else if (name === "tidy-now" && view) void tidyNow(view, signal);
    else if (name === "ask-keeper" && view) void askKeeper(view);
    else return false;
    return true;
  }

  /** Hands what the new trigger should watch to the routine's keeper, and shows its conversation (D83). */
  async function askKeeper(view: RoutineView): Promise<void> {
    const entry = drafts.get(key);
    if (!entry || askingKeepers.has(key)) return;
    const hint = triggerHintText(entry.draft.triggerHint);
    if (!hint) {
      entry.refusal =
        "Say what the trigger should watch: pick one, or write a hint.";
      renderAll();
      goTo("trigger", "hint");
      return;
    }
    askingKeepers.add(key);
    renderAll();
    echo(
      `Waking the keeper of ${view.name} to add its trigger…`,
      false,
      signal,
    );
    try {
      // No view signal: the server does not cancel a keeper wake on client
      // disconnect, so keeping askingKeepers populated until it settles
      // prevents duplicate prompts across quits, discards, saves, and splits.
      const { keeper } = await postJson<{ keeper: string }>(
        `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/keeper`,
        { addTrigger: hint },
      );
      if (!signal.aborted) {
        echo(
          `The keeper of ${view.name} builds its trigger with you; your draft here stays`,
        );
        go(root, conversationAddress(view.machine, keeper));
      }
    } catch (err) {
      const live = drafts.get(key);
      if (live) live.refusal = `Could not add a trigger: ${errorMessage(err)}`;
    } finally {
      askingKeepers.delete(key);
      renderAll();
    }
  }

  /** Adds the hosts of the host field; the words that are no host name stay there, to fix. */
  function addTypedHosts(entry: Entry, field: HTMLInputElement): void {
    const d = entry.draft;
    if (!d.hostText.trim()) {
      render();
      return;
    }
    const { domains, bad } = addHosts(d.domains, d.hostText);
    d.domains = domains;
    d.hostText = bad.join(" ");
    // The field keeps the focus, so the render leaves its value alone.
    field.value = d.hostText;
    edited(entry);
  }

  // ---- Start, save, drop, and quit

  const url = (machine: string, name: string, action: string) =>
    `/api/routines/${encodeURIComponent(machine)}/${encodeURIComponent(name)}/${action}`;

  async function commit(): Promise<void> {
    const entry = drafts.get(key);
    if (!entry || entry.busy) return;
    entry.tried = true;
    entry.refusal = null;
    const c = compileDraft(entry.draft, entry.keep, context());
    const [problem] = c.problems;
    if (problem) {
      renderAll();
      goTo(problem.focus, problem.at ?? problem.focus);
      return;
    }
    if (
      !editing &&
      (!machinesOf().includes(entry.draft.machine) || store.config === null)
    ) {
      entry.refusal = !machinesOf().length
        ? "The page is still loading its machines: start it in a moment."
        : store.config === null
          ? "The page is still loading its settings: start it in a moment."
          : `The dashboard has no machine ${entry.draft.machine}: pick one.`;
      renderAll();
      return;
    }
    if (editing) await save(entry, c);
    else await startNew(entry);
  }

  async function save(entry: Entry, c: Compiled): Promise<void> {
    const keep = entry.keep;
    if (!keep) return;
    const { machine, name } = routine;
    const steps = buildEditPlan(keep, c.setup);
    const words = changeWords(keep, c.setup);
    if (!steps.length) {
      echo(`${name}: nothing changed`, false, signal);
      return;
    }
    const rev = entry.rev;
    entry.busy = true;
    renderAll();
    // The posts go on when he leaves the editor: the save is his.
    let target = machine;
    if (keep.machine !== c.setup.machine)
      echo(`Moving ${name} to ${c.setup.machine}…`, false, signal);
    try {
      for (const step of steps) {
        const json = await postJson<RoutinesJson>(
          url(target, name, step.action),
          step.body,
        );
        apply({ type: "routines", routines: json });
        if (step.action === "move") target = step.body.to;
      }
    } catch (err) {
      entry.busy = false;
      entry.refusal = `Could not save ${name}: ${errorMessage(err)}`;
      if (target !== machine) {
        // The move succeeded before a follow-up step failed: carry the draft to
        // the routine's new machine so the editor keeps working there.
        const movedKey = routineKey({ machine: target, name });
        const movedView = routineOf(movedKey);
        if (movedView?.form) {
          const next = setupOf(movedView, movedView.form);
          entry.draft = rebaseDraft(entry.draft, keep, next, new Date());
          entry.keep = next;
          entry.rebaseRev++;
        } else {
          entry.draft.machine = target;
        }
        drafts.delete(key);
        drafts.set(movedKey, entry);
        end(
          editRoutineAddress({ machine: target, name }),
          { text: entry.refusal, stay: true },
          undefined,
          true,
        );
        return;
      }
      // What went through is the routine's now, and the rest stays his.
      rebaseOnStore(key);
      renderAll();
      return;
    }
    const oldAddr = routineAddress({ machine, name });
    const newAddr = routineAddress({ machine: target, name });
    const redirect =
      target !== machine ? { from: oldAddr, to: newAddr } : undefined;
    const dest = back();
    finish(
      entry,
      rev,
      redirect && dest === redirect.from ? redirect.to : dest,
      { text: `Changed ${name}: ${words.join(", ")}` },
      redirect,
    );
  }

  async function startNew(entry: Entry): Promise<void> {
    const made = buildCreatePayload(entry.draft, context());
    if ("problem" in made) return;
    const { plan } = made;
    const rev = entry.rev;
    entry.busy = true;
    renderAll();
    echo(
      `Starting the routine ${plan.name} on ${plan.machine}…`,
      false,
      signal,
    );
    let keeper: string | null;
    try {
      ({ keeper } = await postJson<{ keeper: string | null }>(
        url(plan.machine, plan.name, "start"),
        plan.start,
      ));
    } catch (err) {
      echo("", false, signal);
      entry.busy = false;
      entry.refusal = `Could not start ${plan.name}: ${errorMessage(err)}`;
      renderAll();
      return;
    }
    if (keeper !== null) {
      finish(entry, rev, conversationAddress(plan.machine, keeper), {
        text: `Started ${plan.name}: its keeper ${keeper} builds it with you`,
      });
      return;
    }
    // The record's switches, which the routine has once it is on.
    const failed: string[] = [];
    for (const [action, body] of [
      ["memory", plan.memory],
      ["limits", plan.soft],
    ] as const)
      if (body)
        await postJson<RoutinesJson>(
          url(plan.machine, plan.name, action),
          body,
        ).then(
          (json) => apply({ type: "routines", routines: json }),
          (err) => failed.push(`${action}: ${errorMessage(err)}`),
        );
    // A failure stays in the echo area on the routine's page.
    finish(entry, rev, routineAddress(plan), {
      text: failed.length
        ? `Started ${plan.name}, but could not set its ${failed.join("; ")}`
        : `Started ${plan.name}`,
      stay: failed.length > 0,
    });
  }

  /**
   * After a start or a save: the draft ends, unless an edit came after the
   * one that it sent, which then stays on top of the routine as it is now.
   */
  function finish(
    entry: Entry,
    rev: number,
    to: string,
    announce?: { text: string; stay?: boolean },
    redirect?: { from: string; to: string },
  ): void {
    entry.busy = false;
    if (drafts.get(key) === entry && entry.rev === rev)
      end(to, announce, redirect);
    else {
      if (announce) echo(announce.text, announce.stay ?? false, signal);
      rebaseOnStore(key);
      renderAll();
    }
  }

  /** Drops the draft, and each view of it goes back; the primary view goes to `to`. */
  function end(
    to = back(),
    announce?: { text: string; stay?: boolean },
    redirect?: { from: string; to: string },
    keepDraft = false,
  ): void {
    if (!keepDraft) drafts.delete(key);
    const others = viewsOf(key).filter((v) => v !== hooks);
    if (!signal.aborted) {
      // Omit `signal`: `go()` synchronously aborts the leaving view's signal,
      // which would otherwise immediately clear a sticky `announce` warning.
      if (announce) echo(announce.text, announce.stay ?? false);
      for (const view of others) view.leave(undefined, redirect);
      go(root, to);
      return;
    }
    const primary = others.find((v) => v.active()) ?? others[0];
    if (primary && announce) echo(announce.text, announce.stay ?? false);
    for (const view of others)
      view.leave(view === primary ? to : undefined, redirect);
  }

  /** Where q and a drop go: where the window came from, else the routine or the Ledger. */
  function back(): string {
    const own = start.address.pathname;
    if (start.from && !start.from.startsWith(own)) return start.from;
    return editing ? routineAddress(routine) : "/routines";
  }

  /** Goes back; a draft with changes stays, and a clean one goes with the buffer's last view. */
  function quit(): void {
    const entry = drafts.get(key);
    if (entry && isDirty(entry))
      echo(
        `Your draft of ${editing ? routine.name : "the new routine"} stays until you start, save, or drop it`,
      );
    go(root, back());
  }

  async function drop(): Promise<void> {
    const entry = drafts.get(key);
    if (entry?.busy) return;
    if (entry && isDirty(entry)) {
      const c = compileDraft(entry.draft, entry.keep, context());
      const changes = entry.keep ? changeWords(entry.keep, c.setup) : [];
      const yes = await askConfirm(
        editing
          ? {
              question: `Discard your changes to ${routine.name}?`,
              title: routine.name,
              // An edit that does not read yet is no change, but goes too.
              detail: changes.length
                ? changes.join(", ")
                : c.problems.length
                  ? c.problems.map((p) => p.error).join(" ")
                  : hasTriggerHint(entry)
                    ? "Your unsent trigger hint goes."
                    : "",
              yes: "Discard",
            }
          : {
              question: "Drop the new routine?",
              title: draftName(entry.draft),
              detail: "Its task and its settings go.",
              yes: "Drop it",
            },
        signal,
      );
      if (!yes) return;
    }
    end();
  }

  // ---- Keys and events

  const RUN = {
    "commit-routine": () => void commit(),
    "drop-routine": () => void drop(),
    "toggle-yaml": () => {
      const entry = drafts.get(key);
      if (!entry) return;
      entry.yaml = !entry.yaml;
      renderAll();
    },
    quit,
    pins: openAllPins,
    "list-notes": openAllNotes,
    // The writing aids, in the task's editor.
    newline: (arg?: PrefixArg) => text.newline(arg),
    "complete-word": () => text.completeWord(),
    ...(Object.fromEntries(
      COPILOT.map(({ name }) => [name, () => text.copilotCommands[name]()]),
    ) as Record<(typeof COPILOT)[number]["name"], () => unknown>),
    "insert-snippet": () => void text.insertSnippet(),
    "insert-note-links": () => text.insertNoteLinks(),
    indent: () => text.shiftLines("in"),
    outdent: () => text.shiftLines("out"),
  };

  const keys = registerKeys(
    root,
    {
      table: ROUTINE_EDITOR,
      place: start.place,
      run: RUN,
      // The rows are a form, not a list: nothing to select.
      items: ":not(*)",
      editor: ".task-editor",
      ...parts?.keys,
    },
    signal,
  );
  keys.bindKeys(savedKeys("routine-editor"), savedKeys("palette"));
  keys.showCommandKeys();
  const log = parts?.logBook(key) ?? null;

  const HOST = '[data-field="host"]';
  root.addEventListener(
    "input",
    (e) => {
      const el = e.target as HTMLElement;
      const field = el.dataset?.field;
      const entry = drafts.get(key);
      if (!field || !entry || entry.busy) return;
      setField(entry, field, el);
      edited(entry);
    },
    { signal },
  );
  // A field that he leaves shows its value as the draft reads it, as 07:00
  // for 7, and the host field adds its hosts.
  root.addEventListener(
    "change",
    (e) => {
      const el = e.target as HTMLElement;
      const entry = drafts.get(key);
      if (!entry || entry.busy) return;
      if (el.matches(HOST)) addTypedHosts(entry, el as HTMLInputElement);
      else render();
    },
    { signal },
  );
  root.addEventListener(
    "keydown",
    (e) => {
      const el = e.target as HTMLElement;
      const entry = drafts.get(key);
      if (!entry || entry.busy) return;
      if (
        e.key === "ArrowDown" &&
        el.matches(".re-menu-btn") &&
        el.dataset.act
      ) {
        e.preventDefault();
        openPicker(el.dataset.act, el, entry);
        return;
      }
      if (typingWorkspace && el.matches('input[data-field="workspace"]')) {
        if (e.key === "Enter") {
          e.preventDefault();
          const ws = entry.draft.workspace.trim();
          const empty = !ws || ws.toLowerCase() === NO_WORKSPACE.toLowerCase();
          if (empty || !workspaceProblem(ws)) {
            if (empty) entry.draft.workspace = "";
            typingWorkspace = false;
            edited(entry);
            root
              .querySelector<HTMLElement>('[data-field="workspace"]')
              ?.focus();
          }
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          entry.draft.workspace = workspaceBeforeTyping;
          typingWorkspace = false;
          edited(entry);
          root.querySelector<HTMLElement>('[data-field="workspace"]')?.focus();
          return;
        }
      }
      if (typingModel && el.matches('input[data-field="model"]')) {
        if (e.key === "Enter") {
          e.preventDefault();
          typingModel = false;
          render();
          root.querySelector<HTMLElement>('[data-field="model"]')?.focus();
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          entry.draft.model = modelBeforeTyping;
          typingModel = false;
          edited(entry);
          root.querySelector<HTMLElement>('[data-field="model"]')?.focus();
          return;
        }
      }
      if (e.key !== "Enter" || !el.matches(HOST)) return;
      e.preventDefault();
      addTypedHosts(entry, el as HTMLInputElement);
    },
    { signal },
  );
  root.addEventListener(
    "focusout",
    (e) => {
      const el = e.target as HTMLElement;
      const entry = drafts.get(key);
      if (!entry || entry.busy) return;
      if (typingWorkspace && el.matches('input[data-field="workspace"]')) {
        const ws = entry.draft.workspace.trim();
        const empty = !ws || ws.toLowerCase() === NO_WORKSPACE.toLowerCase();
        if (empty || !workspaceProblem(ws)) {
          if (empty) entry.draft.workspace = "";
          typingWorkspace = false;
          render();
        }
      } else if (typingModel && el.matches('input[data-field="model"]')) {
        typingModel = false;
        render();
      }
    },
    { signal },
  );
  root.addEventListener(
    "click",
    (e) => {
      const button = (e.target as Element).closest<HTMLElement>("[data-act]");
      const entry = drafts.get(key);
      if (!button || !entry || entry.busy || !root.contains(button)) return;
      const name = button.dataset.act ?? "";
      // The button takes the focus, as a click gives it in Chrome but not in
      // Safari or Firefox on a Mac, so that a field that it fills, such as
      // the deadline from a pick, shows its new value.
      if (document.activeElement !== button)
        button.focus({ preventScroll: true });
      if (openPicker(name, button, entry)) return;
      if (goOut(name)) return;
      const field = act(entry, name, button.dataset.arg ?? "");
      if (name === "view" || name === "more") renderAll();
      else edited(entry);
      if (field) focusField(field);
    },
    { signal },
  );

  // #focus= names the part to go to (applied once the draft is ready), and a
  // new routine starts at its task.
  let pendingFocus = hash.get("focus");
  render();
  ready = true;
  if (start.place) root.scrollTop = start.place.scrollY;
  if (!pendingFocus && !hash.get("focus") && !editing && inActiveWindow(root))
    text.box.focus({ preventScroll: true });

  const hooks: ViewHooks = {
    handle: parts?.handle ?? {
      snapshot: () => undefined,
      restored: Promise.resolve(),
    },
    changed(change) {
      // The machines come with the state and a target, routines.new and
      // the profiles with the config.
      if (
        !change ||
        change.type === "routines" ||
        change.type === "config" ||
        change.type === "state" ||
        change.type === "target"
      )
        render();
      if (change?.type === "config")
        keys.bindKeys(
          change.config.keys["routine-editor"],
          change.config.keys.palette,
        );
      log?.changed(change);
    },
    activated: () => log?.activated(),
    render,
    leave: (to?: string, redirect?: { from: string; to: string }) => {
      const dest = to ?? back();
      go(root, redirect && dest === redirect.from ? redirect.to : dest);
    },
    active: () => inActiveWindow(root),
  };
  return hooks;
}
