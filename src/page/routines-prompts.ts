// The short questions about a routine, asked in the palette (ROUTINES.org,
// "The pages"): its new name, the machine it moves to, Robert's yes to its
// removal, a command that its runs may run, a correction of a run's
// result, a workspace's new name, and the trigger's acts (D83): what a new
// one should watch, its switch, and Robert's yes to its removal. The typed
// text is the answer, and the entries are what RET does with it: each
// says live what it would do, or why it waits, so a refusal shows before
// he sends. An entry that refuses opens the box again with what he typed,
// and so does a refusal of the machine (warn and override, never lose
// input), whose entry then shows it and lets RET try again, as it may
// pass. A refusal that comes after Robert opened another list or box says
// itself in the echo area instead and leaves that one alone. A section
// over those entries holds the question, as the field's placeholder goes
// once he types. The move, the removal, and the trigger's removal end in a
// list of their yes and Cancel; a refusal of the trigger's off or removal
// shows with "Allow N" and "Change when".

import type { RoutinesJson } from "../server/routines.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  editRoutineAddress,
  maySays,
  NO_WORKSPACE,
  type RoutineView,
  routineAddress,
  routineKey,
  routineNameError,
  type TriggerChange,
  workspaceProblem,
} from "../view/routines.ts";
import { conversationAddress } from "../view/view.ts";
import { postJson } from "./agent-panel.ts";
import { go } from "./frame.ts";
import { echo } from "./keyboard.ts";
import { matchesWords } from "./keys.ts";
import {
  keepResumable,
  openPalette,
  type PaletteEntry,
  paletteDialog,
  resumeOnOpen,
} from "./palette.ts";
import { keeperOpen, routineOf, talkToKeeper } from "./routines-actions.ts";
import { WATCHES, workspaces, workspaceWords } from "./routines-editor.ts";
import { allowedRuns, triggerOf } from "./routines-text.ts";
import { apply, store } from "./store.ts";

/** Posts an action of the routine, and puts the routines that the machine answers into the store at once. */
async function post(
  view: RoutineView,
  action: string,
  body: object,
  signal?: AbortSignal,
): Promise<void> {
  const json = await postJson<RoutinesJson>(
    `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/${action}`,
    body,
    signal,
  );
  apply({ type: "routines", routines: json });
}

/**
 * Opens the palette with the entries that `answer` makes of the typed
 * text, and with `typed` in its field, as resume-list does. Without
 * `typed`, the field shows what resume-list brings back, or nothing. The
 * entries act on the text, so its words mark nothing in them, and
 * `section` heads them.
 */
function askTyped(
  question: string,
  section: string,
  typed: string | undefined,
  answer: (typed: string) => PaletteEntry[],
  options: { resume?: () => void; signal: AbortSignal },
): void {
  if (typed !== undefined) resumeOnOpen({ placeholder: question, typed });
  openPalette([], question, {
    forTyped: (text) =>
      answer(text.trim()).map((e) => ({ ...e, section, actsOnTyped: true })),
    ...options,
  });
}

/**
 * Whether a modal shows, such as a palette or the question box that Robert
 * opened while a request ran: a late refusal must not take its place and
 * act on its typed text.
 */
const takenOver = () => document.querySelector("dialog:modal") !== null;

/** An entry that refuses: it says why, and RET says it again and keeps the box open. */
const refusal = (
  why: string,
  again: () => void,
  detail?: string,
): PaletteEntry => ({
  chip: { text: "waits", status: "blocked" },
  label: why,
  detail,
  run: () => {
    echo(why);
    again();
  },
});

/** The rule of a routine's name, as the rename shows it. */
const NAME_RULE = `1 to 24 lowercase letters, digits, and "-", not "-" first`;

/**
 * Asks for a new name of the workspace `name` (D79), and sets it on each of
 * its routines, each on its own machine (ROUTINES.org, "Workspaces").
 */
export function renameWorkspace(name: string, signal: AbortSignal): void {
  askWorkspace(name, signal, name);
  (paletteDialog.querySelector("input") as HTMLInputElement).select();
}

function askWorkspace(name: string, signal: AbortSignal, typed: string): void {
  const question = `Rename the workspace ${name} to:`;
  const again = (to: string) => askWorkspace(name, signal, to);
  // The workspaces as the store has them when he types, since a rename
  // may end meanwhile.
  const entries = (to: string): PaletteEntry[] => {
    const all = workspaces();
    const views = all.get(name) ?? [];
    const these = `${views.length === 1 ? "its routine" : `its ${views.length} routines`} (${workspaceWords(views)})`;
    if (!views.length)
      return [refusal(`No routine is in ${name}`, () => again(to))];
    const takeOut: PaletteEntry = {
      label: `${NO_WORKSPACE}: take the line out`,
      detail: `Takes the workspace: line out of ${these}`,
      run: () => void rename(null),
    };
    // Taking the lines out is also a pick below the typed name's entry.
    const below = name === NO_WORKSPACE ? [] : [takeOut];
    if (
      name !== NO_WORKSPACE &&
      to.toLowerCase() === NO_WORKSPACE.toLowerCase()
    )
      return [takeOut];
    if (!to) return [refusal("Type the new name", () => again(to)), ...below];
    if (to === name)
      return [refusal(`${to} is its name already`, () => again(to)), ...below];
    const bad = workspaceProblem(to);
    if (bad) return [refusal(bad, () => again(to)), ...below];
    const joined = all.get(to);
    return [
      joined
        ? {
            label: `Join ${to}`,
            detail: `${to} has ${workspaceWords(joined)}; ${these} join them as one workspace`,
            run: () => void rename(to),
          }
        : {
            label: `Rename to ${to}`,
            detail: `Sets workspace: ${to} in ${these}, one commit each on its machine`,
            run: () => void rename(to),
          },
      ...below,
    ];
  };
  // One routine after another, each on its own machine: one that refuses
  // or does not answer keeps the old name, and the same rename again
  // finishes the others. The posts take no signal, so a confirmed rename
  // finishes after he leaves the Ledger.
  const rename = async (to: string | null) => {
    const views = workspaces().get(name) ?? [];
    const words = to ?? NO_WORKSPACE;
    echo(`Renaming the workspace ${name} to ${words}…`, false, signal);
    const kept: string[] = [];
    for (const view of views) {
      try {
        await post(view, "set", { change: { workspace: to } });
      } catch (err) {
        kept.push(`${view.name} on ${view.machine} (${errorMessage(err)})`);
      }
    }
    const message = kept.length
      ? `Renamed ${views.length - kept.length} of ${views.length} routines of ${name} to ${words}; ${kept.join(", ")} kept ${name}: the same rename again finishes them`
      : `Renamed the workspace ${name} to ${words}: ${views.length === 1 ? "1 routine" : `${views.length} routines`}`;
    // After he left the Ledger, the echo still shows, for a moment.
    if (signal.aborted) echo(message);
    else echo(message, kept.length > 0, signal);
  };
  askTyped(question, question, typed, entries, { signal });
}

/**
 * Asks for a new name of the routine, with its name filled in and selected,
 * renames it on its machine, and shows it at its new address in the window
 * of `root`. The name's rule, a name that its machine has already, and an
 * open run or keeper show live; a refusal of the machine opens the box
 * again with the name that he typed, and RET tries again.
 */
export function renameRoutine(
  root: HTMLElement,
  view: RoutineView,
  signal: AbortSignal,
): void {
  askName(root, view, signal, view.name, null);
  (paletteDialog.querySelector("input") as HTMLInputElement).select();
}

function askName(
  root: HTMLElement,
  view: RoutineView,
  signal: AbortSignal,
  typed: string,
  refused: { name: string; why: string } | null,
): void {
  const question = `Rename ${view.name} to:`;
  const again = (name: string, why?: string) =>
    askName(root, view, signal, name, why ? { name, why } : refused);
  const entry = (to: string): PaletteEntry => {
    // A run may open or end while the box is open.
    const now = routineOf(routineKey(view)) ?? view;
    const open = now.record?.openRun ?? null;
    if (open !== null)
      return refusal(
        `Run ${open} is open`,
        () => again(to),
        "A rename waits until no run and no keeper are open.",
      );
    if (keeperOpen(now))
      return refusal(
        "Its keeper is open",
        () => again(to),
        "A rename waits until no run and no keeper are open: close the keeper first.",
      );
    if (!to) return refusal("Type the new name", () => again(to), NAME_RULE);
    if (to === view.name)
      return refusal(`${to} is its name already`, () => again(to), NAME_RULE);
    const bad = routineNameError(to);
    if (bad) return refusal(bad, () => again(to), NAME_RULE);
    if (
      store.routines.routines.some(
        (r) => r.machine === view.machine && r.name === to,
      )
    )
      return refusal(`${view.machine} has a routine ${to} already`, () =>
        again(to),
      );
    // The machine's refusal may pass, as a lost connection does: RET tries again.
    const was = refused?.name === to ? refused.why : null;
    return {
      ...(was && { chip: { text: "refused", status: "blocked" } }),
      label: `Rename to ${to}`,
      detail: was
        ? `${was} · RET tries again`
        : "ama moves its folder, its SANDBOX.yaml entry, and its record to the new name in one commit, and its listener starts again under it. Its past runs and its keeper keep their old names.",
      run: () => void rename(to),
    };
  };
  const rename = async (to: string) => {
    echo(`Renaming ${view.name} to ${to}…`, false, signal);
    try {
      await post(view, "rename", { to }, signal);
      echo(`Renamed ${view.name} to ${to}`, false, signal);
      go(root, routineAddress({ machine: view.machine, name: to }));
    } catch (err) {
      const why = `Could not rename ${view.name} to ${to}: ${errorMessage(err)}`;
      echo(why, false, signal);
      if (!takenOver()) again(to, why);
    }
  };
  askTyped(question, question, typed, (to) => [entry(to)], { signal });
}

/**
 * Moves the routine to another machine (`ama routine move`): asks for the
 * machine among the dashboard's others, each with its status, then for
 * Robert's yes to what moves and what stays. `after` gets the routine's new
 * machine, such as the opened routine's way to its new address. A machine
 * that is not connected refuses at once; the target's refusal and a cut
 * move show as the action's error.
 */
export function moveRoutine(
  view: RoutineView,
  signal: AbortSignal,
  after: (machine: string) => void = () => {},
): void {
  const machines = [...store.targets.values()]
    .map((t) => t.info)
    .filter((m) => m.label !== view.machine);
  if (!machines.length) {
    echo("The dashboard has no other machine", false, signal);
    return;
  }
  const question = `Move ${view.name} from ${view.machine} to`;
  const again = () => moveRoutine(view, signal, after);
  openPalette(
    machines.map((m) =>
      m.status === "online"
        ? {
            label: m.label,
            aside: m.status,
            detail: "It runs the routine's trigger script once first.",
            run: () => confirmMove(view, m.label, signal, after),
          }
        : {
            ...refusal(
              `${m.label} is ${m.status}`,
              again,
              "The move needs the machine connected, as it checks it first.",
            ),
            aside: m.status,
          },
    ),
    question,
    { signal },
  );
}

function confirmMove(
  view: RoutineView,
  to: string,
  signal: AbortSignal,
  after: (machine: string) => void,
): void {
  const question = `Move ${view.name} to ${to}?`;
  const move = async () => {
    echo(`Moving ${view.name} to ${to}…`, false, signal);
    try {
      await post(view, "move", { to }, signal);
      echo(`Moved ${view.name} to ${to}`, false, signal);
      after(to);
    } catch (err) {
      echo(`${view.name}: ${errorMessage(err)}`, false, signal);
    }
  };
  openPalette(
    [
      {
        label: `Move ${view.name} to ${to}`,
        detail: `Its folder, its SANDBOX.yaml entry, ama's record of it, and its repo's history move to ${to}, which first runs its trigger script once and refuses the move when that fails. The conversations of its past runs stay on ${view.machine}, and the log book keeps their links. Logins and tools do not move: ${to} needs its own. Its keeper starts new on ${to}.`,
        run: () => void move(),
      },
      { label: "Cancel", run: () => echo("Nothing moved", false, signal) },
    ],
    question,
    { signal },
  );
}

/**
 * Asks Robert's yes to the routine's removal on its machine (`ama routine
 * remove`), with what goes and what stays. `after` runs once it is gone,
 * such as the opened routine's way back to the Ledger.
 */
export async function removeRoutine(
  view: RoutineView,
  signal: AbortSignal,
  after: () => void = () => {},
): Promise<void> {
  const question = `Remove ${view.name}?`;
  const remove = async () => {
    echo(`Removing ${view.name}…`, false, signal);
    try {
      await post(view, "remove", {}, signal);
      echo(`Removed ${view.name}`, false, signal);
      after();
    } catch (err) {
      echo(`${view.name}: ${errorMessage(err)}`, false, signal);
    }
  };
  openPalette(
    [
      {
        label: `Remove ${view.name}, keep its history`,
        detail:
          "Its folder goes in one commit, which git can take back, with what git does not track in it, such as state/, and its listener stops. ama keeps its record aside, so its cost still counts on the stats page. The conversations of its runs and its keeper stay until you forget them.",
        run: () => void remove(),
      },
      { label: "Cancel", run: () => echo("Nothing removed", false, signal) },
    ],
    question,
    { signal },
  );
}

/**
 * Asks for a rule and puts it into may.run of the routine's ROUTINE.md. A
 * rule that it has already refuses live; where the routine's runs do not
 * take the rules, the entry says so and still takes the rule. A refusal of
 * the machine opens the box again with the rule, and RET tries again.
 */
export function allowCommand(view: RoutineView, signal: AbortSignal): void {
  askRule(view, signal, "", null);
}

function askRule(
  view: RoutineView,
  signal: AbortSignal,
  typed: string,
  refused: { rule: string; why: string } | null,
): void {
  const question = `Allow a command for ${view.name}:`;
  const again = (rule: string, why?: string) =>
    askRule(view, signal, rule, why ? { rule, why } : refused);
  const says = maySays(view);
  const note =
    says === "nothing"
      ? `${view.name}'s runs ask nothing now, so the rule changes nothing until they run on a profile that asks, such as lean (Claude Code).`
      : says === "own"
        ? `${view.name}'s runs are on ${view.asks?.harness}, which takes no rules: the rule changes nothing until they run on Claude Code.`
        : "A run runs a command that the rule matches without asking you, from the next run on. A * stands for any text.";
  const entry = (rule: string): PaletteEntry => {
    if (!rule)
      return refusal(
        "Give a command, such as git log *",
        () => again(rule),
        "A rule is a command as Claude Code's rules read it: git log * is git log with any arguments.",
      );
    if ((routineOf(routineKey(view)) ?? view).settings?.may.run.includes(rule))
      return refusal(`${rule} is allowed already`, () => again(rule));
    // The machine's refusal may pass, as a lost connection does: RET tries again.
    const was = refused?.rule === rule ? refused.why : null;
    return {
      ...(was && { chip: { text: "refused", status: "blocked" } }),
      label: `Allow ${rule}`,
      detail: was ? `${was} · RET tries again` : note,
      run: () => void allow(rule),
    };
  };
  const allow = async (rule: string) => {
    try {
      await post(view, "may", { rule }, signal);
      echo(
        `Allowed ${rule} for ${view.name}: from its next run on`,
        false,
        signal,
      );
    } catch (err) {
      const why = `Could not allow ${rule}: ${errorMessage(err)}`;
      echo(why, false, signal);
      if (!takenOver()) again(rule, why);
    }
  };
  askTyped(question, question, typed, (rule) => [entry(rule)], { signal });
}

/**
 * Opens the correction of run `run` of `view` (D6, D7): the typed line says
 * what was wrong, and the entries are where it goes, the run that erred
 * first. "A new agent" then asks for its profile, model, and effort (D19).
 * An empty line refuses, and a refusal of the machine opens the box again
 * with the line; resume-list brings back a line left with C-g.
 */
export function askCorrection(
  view: RoutineView,
  run: number,
  signal: AbortSignal,
): void {
  askLine(view, run, signal, undefined);
}

const correctionQuestion = (view: RoutineView, run: number) =>
  `What was wrong with run ${run} of ${view.name}?`;

/** `typed` fills the field; without it, resume-list's line shows. */
function askLine(
  view: RoutineView,
  run: number,
  signal: AbortSignal,
  typed: string | undefined,
): void {
  const question = correctionQuestion(view, run);
  const found = view.runs.find((r) => r.n === run);
  const section = `Run ${run} of ${view.name}${found?.line ? `: ${found.line}` : ""}`;
  const keeper = view.record?.keeper ?? null;
  const again = (line: string) => askLine(view, run, signal, line);
  const targets = (line: string): PaletteEntry[] => {
    const empty = () =>
      refusal("Say in one line what was wrong first", () => again(line));
    const send = (to: object) => () =>
      void sendCorrection(view, run, line, to, signal);
    return [
      {
        label: `Send it to the run that erred (run ${run})`,
        detail:
          "It still has its context, repairs what it did, and writes the rule into memory.md.",
        run: line ? send({ kind: "run" }) : empty().run,
      },
      keeper
        ? {
            label: `Send it to the keeper (${keeper})`,
            detail:
              "It gets a summary of the issue and a link to the run's conversation, and can change the scripts and the settings.",
            run: line ? send({ kind: "keeper" }) : empty().run,
          }
        : refusal("The routine has no keeper", () => again(line)),
      {
        label: "Send it to a new agent…",
        detail:
          "It gets a summary of the issue and a link to the run's conversation. You pick its profile, model, and effort next.",
        run: line ? () => askAgent(view, run, line, signal) : empty().run,
      },
    ];
  };
  askTyped(question, section, typed, targets, {
    resume: () => askCorrection(view, run, signal),
    signal,
  });
}

/** Asks for the profile, model, and effort of the new agent that gets the correction: a profile, or words such as "claude opus high". */
function askAgent(
  view: RoutineView,
  run: number,
  line: string,
  signal: AbortSignal,
): void {
  const question = "The new agent runs on: profile, then model and effort";
  const send = (profile: string, model?: string, effort?: string) => () =>
    void sendCorrection(
      view,
      run,
      line,
      { kind: "new", profile, model: model ?? null, effort: effort ?? null },
      signal,
    );
  const profiles = Object.entries(store.config?.profiles ?? {});
  openPalette(
    profiles.map(([name, profile]) => ({
      label: name,
      aside: profile.harness,
      detail: "its model and effort",
      run: send(name),
    })),
    question,
    {
      // More than one word is a profile with its model and effort.
      forTyped: (typed) => {
        const [profile, model, effort] = typed.trim().split(/\s+/);
        if (!profile || !model) return undefined;
        return {
          label: [profile, model, effort ?? "its effort"].join(" · "),
          detail: profiles.some(([name]) => name === profile)
            ? "profile · model · effort"
            : `${profile} is no profile of config.yaml here: its machine may refuse it`,
          actsOnTyped: true,
          run: send(profile, model, effort),
        };
      },
      signal,
    },
  );
}

async function sendCorrection(
  view: RoutineView,
  run: number,
  line: string,
  to: object,
  signal: AbortSignal,
): Promise<void> {
  try {
    await post(view, "correct", { run, line, to }, signal);
    echo(`Sent the correction of run ${run}`, false, signal);
  } catch (err) {
    const why = `${view.name}: ${errorMessage(err)}`;
    if (!takenOver()) {
      echo(why, false, signal);
      askLine(view, run, signal, line);
      return;
    }
    keepResumable(
      correctionQuestion(view, run),
      line,
      () => askCorrection(view, run, signal),
      signal,
    );
    echo(`${why} · s-R brings the correction back`, false, signal);
  }
}

/**
 * RET on the trigger's Setup row, and M-x routine-trigger (D83): a routine
 * without a trigger asks what it should watch, for its keeper; one with a
 * trigger offers its acts: its switch, its removal, and its keeper.
 */
export function triggerActs(
  root: HTMLElement,
  view: RoutineView,
  signal: AbortSignal,
): void {
  const trigger = triggerOf(view);
  if (trigger === "none") {
    askTriggerHint(root, view, signal, undefined, null);
    return;
  }
  const on = trigger === "on";
  openPalette(
    [
      {
        label: on ? "Turn the trigger off" : "Turn the trigger on",
        detail: on
          ? "Each due time then wakes a run, without its script, its listener, or the triage."
          : "Its script looks at each due time again, and what it finds goes through the gate.",
        run: () => switchTrigger(root, view, on ? "off" : "on", signal),
      },
      {
        label: "Remove the trigger…",
        detail:
          "Deletes its script, its listener, and its triage; each due time then wakes a run",
        run: () => removeTrigger(root, view, signal),
      },
      {
        label: "Talk to its keeper",
        detail: "It changes the trigger with you",
        run: () => void talkToKeeper(root, view, signal),
      },
    ],
    `${view.name}'s trigger is ${trigger}`,
    { signal },
  );
}

/**
 * Asks what the new trigger should watch, as Start does, and hands it to
 * the routine's keeper, which builds it while the routine runs on its
 * schedule (D83); the keeper's conversation then shows. A refusal of the
 * machine opens the box again with what he typed.
 */
function askTriggerHint(
  root: HTMLElement,
  view: RoutineView,
  signal: AbortSignal,
  typed: string | undefined,
  refused: { hint: string; why: string } | null,
): void {
  const question = `What should ${view.name}'s trigger watch?`;
  const add = async (hint: string) => {
    echo(
      `Waking the keeper of ${view.name} to add its trigger…`,
      false,
      signal,
    );
    try {
      const { keeper } = await postJson<{ keeper: string }>(
        `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/keeper`,
        { addTrigger: hint },
        signal,
      );
      echo(
        `The keeper of ${view.name} builds its trigger with you; it runs on its schedule meanwhile`,
        false,
        signal,
      );
      go(root, conversationAddress(view.machine, keeper));
    } catch (err) {
      const why = `Could not add a trigger to ${view.name}: ${errorMessage(err)}`;
      echo(why, false, signal);
      if (!takenOver()) askTriggerHint(root, view, signal, hint, { hint, why });
    }
  };
  const detail =
    "The keeper writes the trigger with you, and turns it on once you agree; the routine runs on its schedule meanwhile.";
  const entries = (text: string): PaletteEntry[] => {
    // The machine's refusal may pass, as a lost connection does: RET tries again.
    const was = (hint: string) =>
      refused?.hint === hint
        ? {
            chip: { text: "refused", status: "blocked" },
            detail: `${refused.why} · RET tries again`,
          }
        : {};
    const kinds = WATCHES.filter(([kind, words]) =>
      matchesWords(`${kind} ${words}`, text),
    ).map(([kind, words]) => ({
      label: kind,
      detail: words,
      run: () => void add(`${kind}: ${words}`),
      ...was(`${kind}: ${words}`),
    }));
    if (kinds.length || !text) return kinds;
    return [
      {
        label: text,
        detail,
        run: () => void add(text),
        actsOnTyped: true,
        ...was(text),
      },
    ];
  };
  if (typed !== undefined) resumeOnOpen({ placeholder: question, typed });
  openPalette([], question, {
    forTyped: (text) =>
      entries(text.trim()).map((e) => ({
        ...e,
        section: `What it watches, a hint for the keeper. ${detail}`,
      })),
    signal,
  });
}

/** Asks Robert's yes to the removal of the routine's trigger, without its keeper (D83). */
export function removeTrigger(
  root: HTMLElement,
  view: RoutineView,
  signal: AbortSignal,
): void {
  openPalette(
    [
      {
        label: `Remove ${view.name}'s trigger`,
        detail:
          "Its script, its listener, and the trigger: section of ROUTINE.md go in one commit, which the log book can undo, and its listener stops. Each due time then wakes a run.",
        run: () => switchTrigger(root, view, "remove", signal),
      },
      { label: "Cancel", run: () => echo("Nothing removed", false, signal) },
    ],
    `Remove ${view.name}'s trigger?`,
    { signal },
  );
}

/**
 * Turns the routine's trigger on or off, or removes it (D83). Off and the
 * removal make each due time a run, so the machine refuses them for a
 * routine without due times, and for a schedule that is due more often
 * than its runs a day. The refusal shows in the palette with its ways on:
 * "Allow N", which acts again with those runs a day, and "Change when".
 */
function switchTrigger(
  root: HTMLElement,
  view: RoutineView,
  act: TriggerChange["do"],
  signal: AbortSignal,
  runsPerDay: number | null = null,
): void {
  const did =
    act === "remove"
      ? `Removed ${view.name}'s trigger: each due time wakes a run`
      : act === "off"
        ? `Turned ${view.name}'s trigger off: each due time wakes a run`
        : `Turned ${view.name}'s trigger on`;
  const change: TriggerChange = { do: act, runsPerDay };
  void post(view, "trigger", change, signal).then(
    () =>
      echo(
        runsPerDay === null ? did : `${did}, up to ${runsPerDay} a day`,
        false,
        signal,
      ),
    (err) => {
      const why = errorMessage(err);
      echo(`${view.name}: ${why}`, false, signal);
      if (act !== "on" && !takenOver())
        triggerRefused(root, view, act, why, signal);
    },
  );
}

/**
 * A refusal of the trigger's off or removal, with "Allow N" where it names
 * the runs a day that allow it, and "Change when"; "Allow N" comes first.
 */
function triggerRefused(
  root: HTMLElement,
  view: RoutineView,
  act: "off" | "remove",
  why: string,
  signal: AbortSignal,
): void {
  const n = allowedRuns(why);
  const verb = act === "off" ? "turn it off" : "remove it";
  const again = () => triggerRefused(root, view, act, why, signal);
  const entries: PaletteEntry[] = [
    {
      ...refusal(`${view.machine} refused to ${verb}`, again, why),
      chip: { text: "refused", status: "blocked" },
    },
    ...(n === null
      ? []
      : [
          {
            label: `Allow ${n} runs a day, and ${verb}`,
            detail: `Sets its runs a day to ${n} in ROUTINE.md in the same act`,
            run: () => switchTrigger(root, view, act, signal, n),
          },
        ]),
    {
      label: "Change when",
      detail: "Opens the routine editor at schedule: fewer due times may fit",
      run: () => go(root, editRoutineAddress(view, "when")),
    },
    {
      label: "Cancel",
      run: () => echo(`${view.name}'s trigger stays as it is`, false, signal),
    },
  ];
  openPalette(
    entries,
    `${act === "off" ? "Turn off" : "Remove"} ${view.name}'s trigger?`,
    { start: 1, signal },
  );
}

/**
 * The switch's key (t r): turns the trigger off or on. A routine without
 * one says where one is added.
 */
export function toggleTrigger(
  root: HTMLElement,
  view: RoutineView,
  signal: AbortSignal,
): void {
  const trigger = triggerOf(view);
  if (trigger === "none")
    echo(
      `${view.name} has no trigger: RET on its Setup row "trigger", or M-x routine-trigger, adds one through its keeper`,
      false,
      signal,
    );
  else switchTrigger(root, view, trigger === "on" ? "off" : "on", signal);
}
