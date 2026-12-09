// The routines' Ledger, the frame's buffer at /routines (ROUTINES.org, "The
// pages", D39): one row per routine with its state, the trial's mark, its
// name, its machine, its trigger, the week's funnel as "events → gate →
// runs", the week's cost, and the next check. It is one part of the
// Routines page, and the log book (routines-log.ts) in the other shows
// every routine's entries, or, once t a switched it, those of the routine
// that the Ledger's cursor is on (D77). RET opens the routine
// (routines-open.ts) in the same window.
//
// The address's #routine=<machine>/<name> puts the cursor on that routine.
// /routines/log, the log book's old address, goes on to /routines with the
// log book's keys.
//
// It is a page module as frame.ts says. The buffer holds nothing of its
// own: the routines are the store's (store.routines), which the server
// sends after each read. Each view has its selection and its keys.

import type { Change } from "../server/state.ts";
import {
  overNote,
  ROUTINE_STATES,
  type RoutineState,
  type RoutineView,
  routineAddress,
  routineKey,
  waitNote,
} from "../view/routines.ts";
import {
  type BufferHandle,
  go,
  openAllNotes,
  openAllPins,
  replaceIn,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc } from "./html.ts";
import { checkedCount, echo, type Run, registerKeys } from "./keyboard.ts";
import { ROUTINES } from "./keys.ts";
import {
  clearApprover,
  openRoutineFiles,
  pauseOrResume,
  pickApprover,
  pickTidySchedule,
  reloadRoutines,
  routineOf,
  runNow,
  showTimerLog,
  talkToKeeper,
  tidyNow,
  toggleLimits,
  toggleTidyMode,
  toggleTrial,
} from "./routines-actions.ts";
import { askStartRoutine, changeRoutine } from "./routines-forms.ts";
import { type LogBook, routinesPage } from "./routines-log.ts";
import {
  moveRoutine,
  removeRoutine,
  renameRoutine,
} from "./routines-prompts.ts";
import {
  batchNote,
  clock,
  dismissalsHeld,
  funnel,
  next,
  openRun,
  sum,
  trigger,
  weekCost,
} from "./routines-text.ts";
import { savedKeys } from "./start.ts";
import { store } from "./store.ts";

/**
 * The localStorage key of the dismissed errors of the machines' reads: each
 * machine's error text as Robert dismissed it (dismissalsHeld).
 */
const DISMISSED = "ama-routines-dismissed-errors";

function readDismissed(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(DISMISSED) ?? "{}");
  } catch {
    return {};
  }
}

function writeDismissed(dismissed: Record<string, string>): void {
  try {
    if (Object.keys(dismissed).length)
      localStorage.setItem(DISMISSED, JSON.stringify(dismissed));
    else localStorage.removeItem(DISMISSED);
  } catch {
    // A browser without storage dismisses until the page's next render.
  }
}

const MARKUP = `
<header class="top">
  <nav class="mode-line" aria-label="Routines">
    <span class="zone">
      <a href="/" class="segment back" title="All agents">◀ <span class="roomy">All agents</span> <kbd data-key="quit"></kbd></a>
      <h1 class="segment title">Routines</h1>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" data-command="start-routine" title="Start a routine: a few questions, each with a default">start routine <kbd data-key="start-routine"></kbd></button>
      <button type="button" class="segment" data-command="show-timer-log" title="The log of the routines' timer on the selected routine's machine: what each tick did">timer log <kbd data-key="show-timer-log"></kbd></button>
      <button type="button" class="segment" data-command="help" title="All keys of this page">keys <kbd data-key="help"></kbd></button>
    </span>
  </nav>
  <nav class="mode-line heading" aria-label="States"><span class="segment" id="states"></span></nav>
</header>
<main>
  <p id="notice" class="notice" role="status"><span id="notice-text"></span> <button type="button" class="dismiss" id="dismiss-errors" title="Hide these errors until one changes or its machine answered" aria-label="Dismiss these errors">×</button></p>
  <div id="rows" role="list"></div>
  <!-- Each sentence reads without its key: config.yaml's key-hints false hides every kbd of a window (style.css). -->
  <p class="sub" id="lede">The log book shows every routine; <kbd data-key="toggle-all-routines"></kbd> shows only the one that the cursor is on. Open a routine <kbd data-key="open-routine"></kbd> for its setup, its runs, events, and checks. Each row's middle line counts the last 7 days: the events that its checks found, those that passed its gate, and its runs. Every action here is also an <kbd data-key="palette"></kbd> command.</p>
</main>`;

/** A routine's state as a badge, with the trial's mark beside it (D26, P14). Each state's color is a class in routines.css. */
export function stateBadge(view: RoutineView): string {
  const trial = view.record?.trial
    ? `<span class="trial" title="On trial: quiet runs show in the log book too">trial</span>`
    : "";
  const soft = view.record?.soft
    ? `<span class="soft" title="Soft limits: past its runs per day, dollars per week, or share, its runs go on, and you hear of it">soft</span>`
    : "";
  const tip =
    view.state === "silent"
      ? ` title="Silent: watch scripts and listeners still collect events, but no triage, runs, or external notifications happen"`
      : view.state === "paused"
        ? ` title="Paused: nothing runs — watch scripts and listeners are stopped, and no runs or notifications happen"`
        : "";
  return `<span class="state st-${view.state}"${tip}>${view.state}</span>${trial}${soft}`;
}

/** Why a routine does not run as it should, in a few words, or "". */
function note(view: RoutineView): string {
  const r = view.record;
  if (view.error) return `<span class="bad">${esc(view.error)}</span>`;
  if (!r) return "off: P turns it on once its keeper is done";
  if (r.ended)
    return `ended: ${esc(r.ended.reason)} · ${r.openRun !== null ? `run ${r.openRun}, a correction, is open` : "P turns it on again with a new by:"}`;
  if (view.state === "silent") {
    const running = r.openRun !== null ? ` · run ${r.openRun} finishing` : "";
    const broken = r.broken ? ` · broken: ${r.broken.reason}` : "";
    return `<span class="silent-note">silent: watch scripts keep collecting events; no runs or alerts${esc(running)}${esc(broken)}</span>`;
  }
  if (view.state === "paused") {
    const held = r.waiting.length + r.pending.length;
    const more = held
      ? ` · ${held} ${held === 1 ? "event" : "events"} held`
      : "";
    return `paused: nothing runs${more}`;
  }
  if (r.broken)
    return `<span class="bad">broken: ${esc(r.broken.reason)}</span>`;
  if (view.state === "asks") {
    const run = openRun(view);
    const action = view.unknown[0];
    const asking = view.changes.filter((c) => c.state === "asks");
    const why = run
      ? `run ${run.n} asks`
      : !asking.length && action
        ? `${action.key}: did it happen?`
        : asking.some((c) => !c.tidy)
          ? "a script change asks"
          : "a memory tidy asks";
    return `<span class="asks">${esc(why)}</span>`;
  }
  if (view.state === "waiting") return esc(waitNote(view) ?? "");
  if (view.state === "late") return "late: no check since its time";
  const over = overNote(r);
  if (over) return `<span class="over">${esc(over)}</span>`;
  return esc(batchNote(view, Date.now()) ?? "");
}

/** Opens the Ledger's buffer (frame.ts, Open), also at /routines/log. */
export function openRoutines(
  _address: URL,
  _signal: AbortSignal,
): BufferHandle {
  const views = new Set<{
    changed(change?: Change): void;
    activated(): void;
  }>();

  function view(
    pageRoot: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): ViewHandle {
    const hash = new URLSearchParams(start.address.hash.slice(1));
    // The log book's old address, /routines/log (logAddress), which
    // messages, the run pages, the history, and saved layouts name, goes on
    // in place to the Ledger with the log book's keys.
    // The frame mounts its other windows first, with their reload snapshot.
    if (start.address.pathname !== "/routines") {
      hash.set("part", "log");
      queueMicrotask(() => {
        if (!signal.aborted) replaceIn(pageRoot, `/routines#${hash}`);
      });
      return { snapshot: () => undefined, restored: Promise.resolve() };
    }
    const parts = routinesPage(pageRoot, signal, start);
    // A link starts the Ledger's cursor on its #routine=, or else on none,
    // and the log book then shows every routine.
    const routine = hash.get("routine");
    const place = start.address.hash
      ? routine
        ? { selected: routine, scrollY: 0 }
        : undefined
      : start.place;
    // The Ledger's part is the root of its markup and its keys.
    const root = parts.main;
    root.innerHTML = MARKUP;
    bindReferences(root);
    const find = (id: string) => root.querySelector(`#${id}`) as HTMLElement;
    const rows = find("rows");

    function render(): void {
      const now = Date.now();
      const routines = store.routines.routines;
      const by = (s: RoutineState) =>
        routines.filter((r) => r.state === s).length;
      const parts = ROUTINE_STATES.filter((s) => by(s)).map(
        (s) => `<span class="st-${s}">${by(s)} ${s}</span>`,
      );
      find("states").innerHTML = parts.join(" · ");
      // Before the first read, no machine has an error yet, and the
      // dismissals stay as they are.
      if (store.routines.at) {
        const held = dismissalsHeld(store.routines.errors, readDismissed());
        writeDismissed(held);
        const text = store.routines.errors
          .filter((e) => held[e.machine] === undefined)
          .map(
            (e) =>
              `${e.machine}: ${e.error}${e.since ? `. Its routines are as of ${clock(e.since, now)}` : ""}`,
          )
          .join(". ");
        find("notice-text").textContent = text;
        find("notice").hidden = !text;
      } else find("notice").hidden = true;
      rows.innerHTML = routines.length
        ? routines.map((r) => row(r, now)).join("")
        : `<p class="empty">${store.routines.at ? "No machine has routines yet. “Start routine” makes one, and its keeper builds it with you." : "Reading the routines…"}</p>`;
      updateSelection();
    }

    function row(view: RoutineView, now: number): string {
      const f = funnel(view, now);
      const fresh = f.events - f.seen;
      const passed = f.passed;
      const runs = f.runs.length;
      // Runs that a schedule or "run now" started can outnumber the events.
      const most = Math.max(fresh, passed, runs);
      const width = (n: number) =>
        most ? Math.max(n ? 2 : 0, (n / most) * 100) : 0;
      const counts = view.record
        ? `${fresh} → ${passed} → ${runs} ${runs === 1 ? "run" : "runs"}`
        : "";
      const why = note(view);
      // All calls, as the weekly limit counts them, and not only the runs'.
      const week = weekCost(view);
      const bar =
        view.record && fresh
          ? `<span class="fbar" title="${fresh} new events, ${passed} passed the gate, ${runs} runs; ${sum(f.dropped) + sum(f.triaged)} dropped"><i style="width:${width(fresh)}%"></i><i style="width:${width(passed)}%"></i><i style="width:${width(runs)}%"></i></span>`
          : "";
      return `<div class="routine" role="listitem" data-key="${esc(routineKey(view))}">
        <span class="name">${stateBadge(view)} <b>${esc(view.name)}</b> <small>${esc(view.machine)}</small></span>
        <span class="next" title="The next check">${esc(next(view, now))}</span>
        <span class="line2">${esc(trigger(view))}${view.settings?.run.model ? ` · ${esc(view.settings.run.model)}` : ""}${counts ? ` · ${counts}` : ""}</span>
        <span class="cost" title="${esc(week.title)}">${view.record ? esc(week.text) : ""}</span>
        <span class="line3">${why || bar}</span>
      </div>`;
    }

    const selected = () => routineOf(selectedItem()?.key);
    const withRoutine = (run: (view: RoutineView) => void) => () => {
      const view = selected();
      if (view) run(view);
      else echo("No routine selected", false, signal);
    };

    const noViews = () =>
      echo("Only an opened routine has sections: RET opens one");
    const screen = () =>
      root.clientHeight -
      (root.querySelector<HTMLElement>(".top")?.offsetHeight ?? 0);
    const RUN: Run<typeof ROUTINES> = {
      "next-row": (arg) => moveSelection("next-row", arg),
      "previous-row": (arg) => moveSelection("previous-row", arg),
      "first-row": () => moveSelection("first-row"),
      "last-row": () => moveSelection("last-row"),
      "page-down": (arg) => {
        const n = checkedCount(arg);
        if (n) root.scrollTop += n * screen();
      },
      "page-up": (arg) => {
        const n = checkedCount(arg);
        if (n) root.scrollTop -= n * screen();
      },
      recenter: () => recenter(),
      "open-routine": withRoutine((view) => go(root, routineAddress(view))),
      "toggle-fold": () =>
        echo("Only an opened routine's sections and events fold"),
      "toggle-fold-all": () => echo("Only an opened routine's sections fold"),
      "toggle-event-lines": () => echo("Only an opened routine's events fold"),
      "view-overview": noViews,
      "view-runs": noViews,
      "view-events": noViews,
      "view-checks": noViews,
      "view-access": noViews,
      "view-files": noViews,
      "next-view": noViews,
      "previous-view": noViews,
      "start-routine": () => askStartRoutine((address) => go(root, address)),
      "pause-routine": withRoutine((view) => pauseOrResume(view, signal)),
      "run-routine": withRoutine((view) => runNow(view, signal)),
      "toggle-trial": withRoutine((view) => toggleTrial(view, signal)),
      "toggle-limits": withRoutine((view) => toggleLimits(view, signal)),
      "toggle-all-routines": () => log.switchAll(),
      "pick-approver": withRoutine((view) => void pickApprover(view, signal)),
      "clear-approver": withRoutine((view) => clearApprover(view, signal)),
      "tidy-memory": withRoutine((view) => void tidyNow(view, signal)),
      "toggle-tidy-mode": withRoutine((view) => toggleTidyMode(view, signal)),
      "pick-tidy-schedule": withRoutine((view) =>
        pickTidySchedule(view, signal),
      ),
      "talk-to-keeper": withRoutine(
        (view) => void talkToKeeper(root, view, signal),
      ),
      "change-routine": withRoutine((view) => changeRoutine(view, signal)),
      "rename-routine": withRoutine((view) =>
        renameRoutine(root, view, signal),
      ),
      "remove-routine": withRoutine((view) => void removeRoutine(view, signal)),
      "move-routine": withRoutine((view) => moveRoutine(view, signal)),
      "open-link": withRoutine((view) => openRoutineFiles(view, signal)),
      reload: () => void reloadRoutines(signal),
      "show-timer-log": () => showTimerLog(root, selected()),
      quit: () => go(root, "/"),
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    const {
      bindKeys,
      moveSelection,
      recenter,
      select,
      selectedItem,
      showCommandKeys,
      updateSelection,
    } = registerKeys(
      root,
      {
        table: ROUTINES,
        place,
        run: RUN,
        items: "#rows .routine[data-key]",
        // The log book follows the cursor once t a switched it to one routine.
        onSelect: (key) => log.follow(key ?? null),
        ...parts.keys,
      },
      signal,
    );
    // Beside the Ledger, the log book shows every routine (D77).
    const log: LogBook = parts.logBook(place?.selected ?? null, true);
    bindKeys(savedKeys("routines"), savedKeys("palette"));
    showCommandKeys();

    rows.addEventListener(
      "click",
      (e) => {
        const row = (e.target as Element).closest<HTMLElement>(".routine");
        if (row?.dataset.key) select(row.dataset.key);
      },
      { signal },
    );
    find("dismiss-errors").addEventListener(
      "click",
      () => {
        writeDismissed(
          Object.fromEntries(
            store.routines.errors.map((e) => [e.machine, e.error]),
          ),
        );
        render();
      },
      { signal },
    );
    rows.addEventListener(
      "dblclick",
      (e) => {
        const row = (e.target as Element).closest<HTMLElement>(".routine");
        const view = routineOf(row?.dataset.key);
        if (view) go(root, routineAddress(view));
      },
      { signal },
    );

    const hooks = {
      changed(change?: Change) {
        if (change?.type === "routines") render();
        if (change?.type === "config")
          bindKeys(change.config.keys.routines, change.config.keys.palette);
        log.changed(change);
      },
      activated: () => log.activated(),
    };
    views.add(hooks);
    signal.addEventListener("abort", () => views.delete(hooks));
    render();
    if (routine) select(routine, true);
    return parts.handle;
  }

  return {
    title: () => "Routines",
    view,
    live: () => store.routines,
    snapshot: () => undefined,
    changed: (change) => {
      for (const view of views) view.changed(change);
    },
    activated: () => {
      for (const view of views) view.activated();
    },
  };
}
