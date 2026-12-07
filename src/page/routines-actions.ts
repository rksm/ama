// What Robert does to a routine from the Routines pages (ROUTINES.org, "The
// pages"): pause or resume it, run it now, switch its trial, pick or clear
// its approver, answer a script change, talk to its keeper, remove it, and
// read its machine's timer log. Its rename is a form (routines-forms.ts). Each action goes to the server's
// route (src/server/routines.ts), which answers the routines anew; the
// store hears them through the stream too.

import type { ApproverModels } from "../server/models.ts";
import type { RoutineAction, RoutinesJson } from "../server/routines.ts";
import { errorMessage } from "../shared/errors.ts";
import type { RoutineView } from "../view/routines.ts";
import { keeperId, routineKey } from "../view/routines.ts";
import { conversationAddress, findMachine } from "../view/view.ts";
import { logHref } from "./agent-links.ts";
import { getJson, postJson } from "./agent-panel.ts";
import { askConfirm } from "./confirm-dialog.ts";
import { followInOtherWindow, go } from "./frame.ts";
import { echo, openLinks } from "./keyboard.ts";
import { openPalette } from "./palette.ts";
import { routineFiles } from "./routines-text.ts";
import { savedOpenFiles } from "./start.ts";
import { apply, store } from "./store.ts";

const HOUR = 3_600_000;

/**
 * "o": a file or folder of the routine on its machine, opened with
 * config.yaml's file-opener, and the routine's folder last. While
 * open-files is off, it offers none, as the other pages do.
 */
export function openRoutineFiles(view: RoutineView, signal: AbortSignal): void {
  const on = savedOpenFiles();
  openLinks(
    [],
    on ? routineFiles(view) : [],
    on ? view.folder : null,
    view.machine,
    signal,
    "Opening files is off: config.yaml's open-files",
  );
}

/**
 * The log of the routines' timer (ROUTINES.org, "The tick's log") of the
 * routine's machine, else of the first machine with routines, in the other
 * window: beside the Ledger, the log book's. "Log book" shows the log book again.
 */
export function showTimerLog(root: HTMLElement, view?: RoutineView): void {
  const machine =
    view?.machine ?? store.routines.routines[0]?.machine ?? "local";
  followInOtherWindow(root, logHref({ kind: "routines", machine }), true);
}

/** Posts an action of a routine, and says how it went. */
export async function routineAction(
  view: RoutineView,
  action: RoutineAction,
  body: object,
  done: string,
  signal: AbortSignal,
): Promise<void> {
  const url = `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/${action}`;
  try {
    // The stream brings the routines that the server answers.
    await postJson<RoutinesJson>(url, body, signal);
    if (done) echo(done, false, signal);
  } catch (err) {
    echo(`${view.name}: ${errorMessage(err)}`, false, signal);
  }
}

/** Robert's word on an outside action of unknown outcome (P8): it happened, or it did not. */
export function markAction(
  view: RoutineView,
  key: string,
  done: boolean,
  signal: AbortSignal,
): Promise<void> {
  return routineAction(
    view,
    "mark",
    { key, done },
    done
      ? `Marked ${key} as done: it does not run again`
      : `Marked ${key} as not done: the next run that names it runs it`,
    signal,
  );
}

/** Reads the routines again, as g does. */
export async function reloadRoutines(signal: AbortSignal): Promise<void> {
  try {
    await getJson<RoutinesJson>("/api/routines", signal);
    echo("Read the routines again", false, signal);
  } catch (err) {
    echo(`Could not read the routines: ${errorMessage(err)}`, false, signal);
  }
}

/** Whether the routine is on, which an action needs; else it says how to turn it on. */
function isOn(view: RoutineView, signal: AbortSignal): boolean {
  if (!view.record)
    echo(`${view.name} is off: P turns it on, on trial`, false, signal);
  return view.record !== null;
}

/**
 * Turns a new routine on, on trial (D26), as the machine's `ama routine
 * resume` does: the step that Robert takes once its keeper committed it.
 * The machine refuses a ROUTINE.md without its four limits.
 */
function turnOn(view: RoutineView, signal: AbortSignal): void {
  const held = keeperOpen(view)
    ? `; no run starts while its keeper ${keeperId(view.name)} is open`
    : "";
  void routineAction(
    view,
    "resume",
    { catchUp: true },
    `Turned ${view.name} on, on trial${held}`,
    signal,
  );
}

/** Turns an off routine on, pauses one that runs, for a span that Robert picks, or resumes a paused one, with or without a catch-up (P9). */
export function pauseOrResume(view: RoutineView, signal: AbortSignal): void {
  if (!view.record) {
    turnOn(view, signal);
    return;
  }
  if (view.record?.paused) {
    const resume = (catchUp: boolean) => () =>
      void routineAction(
        view,
        "resume",
        { catchUp },
        `Resumed ${view.name}`,
        signal,
      );
    openPalette(
      [
        {
          label: "Resume, and catch up",
          detail: "A run takes the events that came while it was paused",
          run: resume(true),
        },
        {
          label: "Resume without a catch-up",
          detail: "The events that came meanwhile go no further",
          run: resume(false),
        },
      ],
      `Resume ${view.name}`,
      { signal },
    );
    return;
  }
  const pause = (until: number | null, what: string) => () =>
    void routineAction(
      view,
      "pause",
      { until },
      `Paused ${view.name} ${what}`,
      signal,
    );
  const tomorrow = new Date();
  tomorrow.setHours(24 + 8, 0, 0, 0);
  openPalette(
    [
      { label: "For an hour", run: pause(Date.now() + HOUR, "for an hour") },
      {
        label: "Until tomorrow 08:00",
        run: pause(tomorrow.getTime(), "until tomorrow"),
      },
      { label: "For good", run: pause(null, "for good") },
    ],
    `Pause ${view.name}: its script still checks, and no run starts`,
    { signal },
  );
}

/** Switches the trial of a routine (D26). */
export function toggleTrial(view: RoutineView, signal: AbortSignal): void {
  if (!isOn(view, signal)) return;
  const on = !view.record?.trial;
  void routineAction(
    view,
    "trial",
    { on },
    `${view.name}: trial ${on ? "on" : "off"}`,
    signal,
  );
}

/** Switches a routine's limits between runs: soft ones warn, hard ones hold. */
export function toggleLimits(view: RoutineView, signal: AbortSignal): void {
  if (!isOn(view, signal)) return;
  const soft = !view.record?.soft;
  void routineAction(
    view,
    "limits",
    { soft },
    `${view.name}: ${soft ? "soft" : "hard"} limits`,
    signal,
  );
}

/**
 * Picks the routine's own approver of its script changes (P25) in the
 * palette, as the conversation's model switch picks: a model that claude
 * or codex lists on the routine's machine, then one of its efforts. Each
 * list starts on the approver that holds now.
 */
export async function pickApprover(
  view: RoutineView,
  signal: AbortSignal,
): Promise<void> {
  if (!isOn(view, signal)) return;
  echo("Asking claude and codex for their models…", false, signal);
  let lists: ApproverModels;
  try {
    lists = await getJson<ApproverModels>(
      `/api/routines/${encodeURIComponent(view.machine)}/models`,
      signal,
    );
  } catch (err) {
    echo(`Listing the models failed: ${errorMessage(err)}`, false, signal);
    return;
  }
  echo("", false, signal);
  if (signal.aborted) return;
  const now = view.approver;
  const models = lists.flatMap(({ program, models }) =>
    models.map((m) => ({ ...m, program })),
  );
  if (!models.length) {
    echo(`${view.machine} lists no model that can approve`, false, signal);
    return;
  }
  const current = (label: string, is: boolean) =>
    is ? `${label} · current` : label;
  const pickEffort = (m: (typeof models)[number]) => {
    const start = [now?.model === m.id ? now.effort : null, m.defaultEffort]
      .map((e) => m.efforts.indexOf(e ?? ""))
      .find((i) => i >= 0);
    openPalette(
      m.efforts.map((e) => ({
        label: current(
          e === m.defaultEffort ? `${e} · default` : e,
          now?.model === m.id && now.effort === e,
        ),
        run: () =>
          void routineAction(
            view,
            "approver",
            { model: m.id, effort: e },
            `${view.name}: approver ${m.id} · ${e}`,
            signal,
          ),
      })),
      `The approver of ${view.name}: effort for ${m.id}`,
      { start: start ?? 0, signal },
    );
  };
  openPalette(
    models.map((m) => ({
      label: current(
        m.id === m.model ? m.id : `${m.id} (${m.model})`,
        now?.model === m.id,
      ),
      section: m.program,
      run: () => pickEffort(m),
    })),
    `The approver of ${view.name}'s script changes: pick a model`,
    {
      start: Math.max(
        0,
        models.findIndex((m) => m.id === now?.model),
      ),
      signal,
    },
  );
}

/** Clears the routine's own approver: the machine's holds, or each change asks Robert (P25). */
export function clearApprover(view: RoutineView, signal: AbortSignal): void {
  if (!isOn(view, signal)) return;
  if (!view.record?.approver) {
    echo(`${view.name} has no approver of its own`, false, signal);
    return;
  }
  void routineAction(
    view,
    "approver",
    { model: null, effort: null },
    `${view.name}: no approver of its own`,
    signal,
  );
}

export function runNow(view: RoutineView, signal: AbortSignal): void {
  if (!isOn(view, signal)) return;
  void routineAction(view, "run", {}, `Asked ${view.name} for a run`, signal);
}

/**
 * Removes the routine on its machine (`ama routine remove`) after Robert's
 * yes to what goes and what stays. `after` runs once it is gone, such as
 * the opened routine's way back to the Ledger.
 */
export async function removeRoutine(
  view: RoutineView,
  signal: AbortSignal,
  after: () => void = () => {},
): Promise<void> {
  const yes = await askConfirm(
    {
      question: `Remove the routine ${view.name}?`,
      title: `${view.name} on ${view.machine}`,
      detail:
        "Its folder goes in one commit, which git can take back, with what git does not track in it, such as state/, and its listener stops. ama keeps its record aside, so its cost still counts on the stats page. The conversations of its runs and its keeper stay until you forget them.",
      yes: "Remove",
    },
    signal,
  );
  if (!yes) return;
  echo(`Removing ${view.name}…`, false, signal);
  try {
    const json = await postJson<RoutinesJson>(
      `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/remove`,
      {},
      signal,
    );
    // The Ledger, and the address that said "removed", know it at once.
    apply({ type: "routines", routines: json });
    echo(`Removed ${view.name}`, false, signal);
    after();
  } catch (err) {
    echo(`${view.name}: ${errorMessage(err)}`, false, signal);
  }
}

/**
 * Moves the routine to another machine (`ama routine move`): asks for the
 * machine among the dashboard's other connected ones, then for Robert's yes
 * to what moves and what stays. `after` gets the routine's new machine,
 * such as the opened routine's way to its new address. The target's
 * refusal and a cut move show as the action's error.
 */
export function moveRoutine(
  view: RoutineView,
  signal: AbortSignal,
  after: (machine: string) => void = () => {},
): void {
  const machines = [...store.targets.values()]
    .map((t) => t.info)
    .filter((m) => m.label !== view.machine && m.status === "online");
  if (!machines.length) {
    echo("No other machine of the dashboard is connected", false, signal);
    return;
  }
  openPalette(
    machines.map((m) => ({
      label: m.label,
      run: () => void confirmMove(view, m.label, signal, after),
    })),
    `Move ${view.name} from ${view.machine} to`,
    { signal },
  );
}

async function confirmMove(
  view: RoutineView,
  to: string,
  signal: AbortSignal,
  after: (machine: string) => void,
): Promise<void> {
  const yes = await askConfirm(
    {
      question: `Move the routine ${view.name} to ${to}?`,
      title: `${view.name} on ${view.machine}`,
      detail: `Its folder, its SANDBOX.yaml entry, ama's record of it, and its repo's history move to ${to}, which first runs its watch script once and refuses the move when that fails. The conversations of its past runs stay on ${view.machine}, and the log book keeps their links. Logins and tools do not move: ${to} needs its own. Its keeper starts new on ${to}.`,
      yes: "Move",
    },
    signal,
  );
  if (!yes) return;
  echo(`Moving ${view.name} to ${to}…`, false, signal);
  try {
    const json = await postJson<RoutinesJson>(
      `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/move`,
      { to },
      signal,
    );
    apply({ type: "routines", routines: json });
    echo(`Moved ${view.name} to ${to}`, false, signal);
    after(to);
  } catch (err) {
    echo(`${view.name}: ${errorMessage(err)}`, false, signal);
  }
}

/** Whether the routine's keeper, by its fixed ID (D2), is open on its machine. */
export function keeperOpen(view: RoutineView): boolean {
  const infos = [...store.targets.values()].map((t) => t.info);
  const target = store.targets.get(findMachine(infos, view.machine)?.id ?? "");
  return target?.agents.has(keeperId(view.name)) ?? false;
}

/**
 * Shows the keeper's conversation. A closed keeper resumes first, and a
 * missing one starts, through the machine's `ama routine keeper`.
 */
export async function talkToKeeper(
  root: HTMLElement,
  view: RoutineView,
  signal: AbortSignal,
): Promise<void> {
  if (keeperOpen(view)) {
    go(root, conversationAddress(view.machine, keeperId(view.name)));
    return;
  }
  echo(`Waking the keeper of ${view.name}…`, false, signal);
  try {
    const { keeper } = await postJson<{ keeper: string }>(
      `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/keeper`,
      {},
      signal,
    );
    go(root, conversationAddress(view.machine, keeper));
  } catch (err) {
    echo(`${view.name}: ${errorMessage(err)}`, false, signal);
  }
}

/** The routine of a key <machine>/<name> in the store, or undefined. */
export const routineOf = (key: string | null | undefined) =>
  key ? store.routines.routines.find((r) => routineKey(r) === key) : undefined;
