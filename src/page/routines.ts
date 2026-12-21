// The routines' Ledger, the frame's buffer at /routines (ROUTINES.org, "The
// pages", D39): one row per routine with its state, the marks of its trial
// and of a trigger that is off, its name, its machine, when it looks and
// whether a trigger wakes it, the week's funnel as "events → gate →
// runs", the week's cost, and the next check. It is one part of the
// Routines page, and the log book (routines-log.ts) in the other shows
// every routine's entries, or, once t a switched it, those of the routine
// that the Ledger's cursor is on (D77). RET opens the routine
// (routines-open.ts) in the same window.
//
// The Ledger groups the routines by workspace (D79) under headings, which
// are rows of the list too: a heading folds, and its keys act on all of
// its routines. G shows one flat list instead. One sort (routine-order.ts)
// orders the headings and the routines. The browser keeps the folds, the
// sort, and the grouping, for every Ledger.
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
  groupRoutines,
  ROUTINE_SORTS,
  type RoutineSort,
  SORT_NAMES,
  sortRoutines,
  URGENCY,
  type Workspace,
} from "../view/routine-order.ts";
import {
  dayOf,
  editRoutineAddress,
  NO_WORKSPACE,
  newRoutineAddress,
  overNote,
  ROUTINE_STATES,
  type RoutineState,
  type RoutineView,
  routineAddress,
  routineKey,
  waitNote,
  workspaceOf,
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
import { closeMenu, menuAnchor, showMenu } from "./menu.ts";
import { openPalette } from "./palette.ts";
import {
  clearApprover,
  openRoutineFiles,
  pauseOrResume,
  pauseOrResumeAll,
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
import {
  type LogBook,
  type OverviewPanes,
  routinesPage,
} from "./routines-log.ts";
import {
  moveRoutine,
  removeRoutine,
  renameRoutine,
  renameWorkspace,
  toggleTrigger,
  triggerActs,
} from "./routines-prompts.ts";
import {
  batchNote,
  clock,
  dismissalsHeld,
  dollars,
  funnel,
  next,
  openRun,
  sum,
  triggerOf,
  weekCost,
  whenLine,
} from "./routines-text.ts";
import {
  createTimelineEventStore,
  type TimelinePane,
} from "./routines-timeline.ts";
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

/** The localStorage keys of the folded workspaces, the sort, and the flat list. */
const FOLDED = "ama-routines-folded-workspaces";
const SORT = "ama-routines-sort";
const FLAT = "ama-routines-flat";

/** What the browser keeps under `key`, or null. */
function kept(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Keeps `value` under `key`, or forgets the key for null. */
function keep(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // A browser without storage keeps it until the page's next render.
  }
}

const readSort = (): RoutineSort =>
  ROUTINE_SORTS.find((s) => s === kept(SORT)) ?? "needs-you";
const readFlat = () => kept(FLAT) === "flat";

/** The names of the folded workspaces. */
function readFolded(): Set<string> {
  try {
    const names: unknown = JSON.parse(kept(FOLDED) ?? "[]");
    return new Set(
      Array.isArray(names) ? names.filter((n) => typeof n === "string") : [],
    );
  } catch {
    return new Set();
  }
}

const writeFolded = (folded: Set<string>) =>
  keep(FOLDED, folded.size ? JSON.stringify([...folded]) : null);

/** A heading's selection key, which no routine's ("machine/name") can be. */
const HEADING = "workspace ";
const headingKey = (workspace: string) => `${HEADING}${workspace}`;
/** The routine that a selection key names for the log book, or null on a heading. */
const routineScope = (key: string | undefined) =>
  key && !key.startsWith(HEADING) ? key : null;

/** The counts of the routines by state in this order, each in its state's color, as "1 asks · 2 on". */
function stateCounts(
  routines: RoutineView[],
  order: readonly RoutineState[],
): string {
  return order
    .map((s) => ({
      s,
      n: routines.filter((r) => r.state === s).length,
    }))
    .filter(({ n }) => n)
    .map(({ s, n }) => `<span class="st-${s}">${n} ${s}</span>`)
    .join(" · ");
}

/** A workspace's heading: its fold, name, machines, and ⋯, then its counts, the week's dollars, and the runs today. */
function headingRow(ws: Workspace, folded: boolean, now: number): string {
  const machines = [...new Set(ws.routines.map((r) => r.machine))];
  const week = ws.routines.reduce((n, r) => n + r.cost.week, 0);
  const unpriced = ws.routines.some((r) => r.cost.weekUnpriced.length);
  // The runs as the runs-a-day limit counts them: a view lists only the
  // newest runs. lessismore: the machine's day meets the browser's, so a
  // machine in another time zone counts 0 near midnight. Revisit when a view
  // carries its machine's day.
  const day = dayOf(now);
  const today = ws.routines.reduce(
    (n, r) => n + (r.record?.use.day === day ? r.record.use.runs : 0),
    0,
  );
  const runs = today ? ` · ${today} ${today === 1 ? "run" : "runs"} today` : "";
  const key = esc(headingKey(ws.name));
  return `<div class="ws" role="listitem" data-key="${key}" data-group="${key}" data-header aria-expanded="${!folded}">
    <span class="name"><span class="fold" aria-hidden="true">${folded ? "▸" : "▾"}</span><b>${esc(ws.name)}</b> <small>${esc(machines.join(" · "))}</small></span>
    <button type="button" class="ws-menu" aria-haspopup="menu" title="The workspace's actions" aria-label="Actions of ${esc(ws.name)}">⋯</button>
    <span class="counts">${stateCounts(ws.routines, URGENCY)}</span>
    <span class="cost" title="All calls of its routines in the last 7 days, and their runs since midnight">${dollars(week)}${unpriced ? "?" : ""} wk${runs}</span>
  </div>`;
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
      <button type="button" class="segment" data-command="start-routine" title="Start a routine: a few questions, each with a default">start <span class="roomy">routine</span> <kbd data-key="start-routine"></kbd></button>
      <button type="button" class="segment" data-command="sort-routines" title="Sort the routines, and group them by workspace or not"><span id="sort-name"></span> ▾ <kbd class="roomy" data-key="sort-routines"></kbd></button>
      <button type="button" class="segment toggle" id="toggle-log" data-command="toggle-log-book" aria-pressed="true" title="Show or hide the log book on the right">log <kbd data-key="toggle-log-book"></kbd></button>
      <button type="button" class="segment toggle" id="toggle-timeline" data-command="toggle-timeline" aria-pressed="true" title="Show or hide the timeline at the bottom">timeline <kbd data-key="toggle-timeline"></kbd></button>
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

/** A routine's state as a badge, with the marks of its trial, soft limits, and a trigger that is off beside it (D26, P14, D83). Each state's color is a class in routines.css. */
export function stateBadge(view: RoutineView): string {
  const trial = view.record?.trial
    ? `<span class="trial" title="On trial: quiet runs show in the log book too">trial</span>`
    : "";
  const soft = view.record?.soft
    ? `<span class="soft" title="Soft limits: past its runs per day, dollars per week, or share, its runs go on, and you hear of it">soft</span>`
    : "";
  const off =
    triggerOf(view) === "off"
      ? `<span class="trigger-off" title="Trigger off: each due time wakes a run, without its script, its listener, or the triage">trigger off</span>`
      : "";
  const tip =
    view.state === "silent"
      ? ` title="Silent: trigger scripts and listeners still collect events, but no triage, runs, or external notifications happen"`
      : view.state === "paused"
        ? ` title="Paused: nothing runs — trigger scripts and listeners are stopped, and no runs or notifications happen"`
        : "";
  return `<span class="state st-${view.state}"${tip}>${view.state}</span>${trial}${soft}${off}`;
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
    return `<span class="silent-note">silent: trigger scripts keep collecting events; no runs or alerts${esc(running)}${esc(broken)}</span>`;
  }
  if (view.state === "paused") {
    const held = view.indicator
      ? view.indicator.waitingCount + view.indicator.pendingCount
      : r.waiting.length + r.pending.length;
    const more = held
      ? ` · ${held} ${held === 1 ? "event" : "events"} held`
      : "";
    return `paused: nothing runs${more}`;
  }
  if (r.broken)
    return `<span class="bad">broken: ${esc(r.broken.reason)}</span>`;
  if (view.state === "asks") {
    if (view.indicator) {
      const { openRun: open, asking } = view.indicator;
      const why =
        open?.verdict === "needs-you"
          ? `run ${open.n} asks`
          : !asking.changes && !asking.tidies && asking.firstUnknown
            ? `${asking.firstUnknown}: did it happen?`
            : asking.changes > 0
              ? "a script change asks"
              : "a memory tidy asks";
      return `<span class="asks">${esc(why)}</span>`;
    }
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

/** The Ledger's own commands, which an opened routine only answers (routines-open.ts). */
export const LEDGER_ONLY = {
  "group-header": () =>
    echo("Only the Ledger has workspace headings: q goes to it"),
  "sort-routines": () => echo("Only the Ledger sorts routines: q goes to it"),
  "toggle-routine-grouping": () =>
    echo("Only the Ledger groups routines: q goes to it"),
  "toggle-log-book": () =>
    echo("Only the Ledger toggles the log book pane: q goes to it"),
  "toggle-timeline": () =>
    echo(
      "Only the Ledger has the timeline pane: q goes to it, or T for full timeline",
    ),
};

/** Opens the Ledger's buffer (frame.ts, Open), also at /routines/log. */
export function openRoutines(
  _address: URL,
  bufferSignal: AbortSignal,
): BufferHandle {
  const views = new Set<{
    changed(change?: Change): void;
    activated(): void;
    render(): void;
    renderTimeline(): void;
    syncPanes(): void;
  }>();
  /** Renders every view, after a change of what the browser keeps for every Ledger. */
  const renderAll = () => {
    for (const v of views) v.render();
  };
  const syncPanesAll = () => {
    for (const v of views) v.syncPanes();
  };
  const timelineEvents = createTimelineEventStore(bufferSignal, () => {
    for (const v of views) v.renderTimeline();
  });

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
    let syncButtons: (p: OverviewPanes) => void = () => {};
    let syncingOtherViews = false;
    const parts = routinesPage(pageRoot, signal, start, {
      overview: true,
      onPanesChange: (p) => {
        syncButtons(p);
        if (!syncingOtherViews) {
          syncingOtherViews = true;
          try {
            syncPanesAll();
          } finally {
            syncingOtherViews = false;
          }
        }
      },
    });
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
    syncButtons = (p) => {
      root
        .querySelector("#toggle-log")
        ?.setAttribute("aria-pressed", String(p.log));
      root
        .querySelector("#toggle-timeline")
        ?.setAttribute("aria-pressed", String(p.timeline));
    };
    const find = (id: string) => root.querySelector(`#${id}`) as HTMLElement;
    const rows = find("rows");
    // A link to a routine shows it, also in a folded workspace, once the
    // first read of the routines brought it.
    let linked = routine;

    function render(): void {
      const now = Date.now();
      const routines = store.routines.routines;
      find("states").innerHTML = stateCounts(routines, ROUTINE_STATES);
      find("sort-name").textContent =
        `${SORT_NAMES[readSort()].name.toLowerCase()}${readFlat() ? " · flat" : ""}`;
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
      // A heading's menu of this view shows again from its new ⋯.
      const anchor = menuAnchor();
      const menuOf =
        anchor && rows.contains(anchor)
          ? anchor.closest<HTMLElement>(".ws")?.dataset.key
          : undefined;
      const link = store.routines.at ? linked : null;
      const shown = routineOf(link);
      // The flat rows show the routine without a change of the folds.
      if (shown && !readFlat()) {
        const folded = readFolded();
        if (folded.delete(workspaceOf(shown))) {
          writeFolded(folded);
          for (const v of views) if (v !== hooks) v.render();
        }
      }
      rows.innerHTML = routines.length
        ? ledger(routines, now)
        : `<p class="empty">${store.routines.at ? "No machine has routines yet. “Start routine” makes one, and its keeper builds it with you." : "Reading the routines…"}</p>`;
      updateSelection();
      // lessismore: a link whose machine failed the first read selects
      // nothing, also once the machine answers. Revisit when links to such
      // machines matter: a later select must not move a cursor that he moved.
      if (link) {
        linked = null;
        if (shown) select(link, true);
      }
      if (menuOf) {
        const button = rows.querySelector<HTMLElement>(
          `.ws[data-key="${CSS.escape(menuOf)}"] .ws-menu`,
        );
        if (button) showWorkspaceMenu(button);
        else closeMenu(false);
      }
    }

    /** The rows: the headings with their routines, or the flat list. */
    function ledger(routines: RoutineView[], now: number): string {
      const sort = readSort();
      if (readFlat())
        return sortRoutines(routines, sort)
          .map((r) => row(r, now))
          .join("");
      const folded = readFolded();
      return groupRoutines(routines, sort)
        .map((ws) => {
          const shut = folded.has(ws.name);
          const own = shut ? [] : ws.routines.map((r) => row(r, now, ws.name));
          return headingRow(ws, shut, now) + own.join("");
        })
        .join("");
    }

    function row(view: RoutineView, now: number, workspace?: string): string {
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
      const group =
        workspace === undefined
          ? ""
          : ` data-group="${esc(headingKey(workspace))}"`;
      return `<div class="routine" role="listitem" data-key="${esc(routineKey(view))}"${group}>
        <span class="name">${stateBadge(view)} <b>${esc(view.name)}</b> <small>${esc(view.machine)}</small></span>
        <span class="next" title="The next check">${esc(next(view, now))}</span>
        <span class="line2">${esc(whenLine(view))}${view.settings?.run.model ? ` · ${esc(view.settings.run.model)}` : ""}${counts ? ` · ${counts}` : ""}</span>
        <span class="cost" title="${esc(week.title)}">${view.record ? esc(week.text) : ""}</span>
        <span class="line3">${why || bar}</span>
      </div>`;
    }

    const selected = () => routineOf(selectedItem()?.key);
    /** The workspace whose heading the cursor is on. */
    const selectedWorkspace = () => {
      const item = selectedItem();
      return item?.header ? item.key.slice(HEADING.length) : undefined;
    };
    const routinesOf = (workspace: string) =>
      store.routines.routines.filter((r) => workspaceOf(r) === workspace);
    const withRoutine = (run: (view: RoutineView) => void) => () => {
      const workspace = selectedWorkspace();
      const view = selected();
      if (workspace !== undefined)
        echo(
          `That acts on a routine, and the cursor is on the heading of ${workspace}`,
          false,
          signal,
        );
      else if (view) run(view);
      else echo("No routine selected", false, signal);
    };
    /** A command that acts on the heading's workspace there, and else on the routine. */
    const onEither =
      (
        onWorkspace: (workspace: string) => void,
        onRoutine: (view: RoutineView) => void,
      ) =>
      () => {
        const workspace = selectedWorkspace();
        if (workspace !== undefined) onWorkspace(workspace);
        else withRoutine(onRoutine)();
      };
    /** Whether the Ledger is flat, which then says that G groups it. */
    const saysFlat = () => {
      const on = readFlat();
      if (on)
        echo(
          "The flat list has no workspaces: G groups it by workspace",
          false,
          signal,
        );
      return on;
    };

    /** Folds or unfolds a workspace, with the cursor on its heading. */
    function fold(workspace: string, shut: boolean): void {
      const folded = readFolded();
      if (shut) folded.add(workspace);
      else folded.delete(workspace);
      writeFolded(folded);
      renderAll();
      select(headingKey(workspace), true);
    }

    /** S-TAB: folds every workspace, or unfolds them all when all are folded. */
    function foldAll(): void {
      const names = [...new Set(store.routines.routines.map(workspaceOf))];
      const folded = readFolded();
      const all = names.every((n) => folded.has(n));
      for (const n of names) {
        if (all) folded.delete(n);
        else folded.add(n);
      }
      writeFolded(folded);
      renderAll();
    }

    function toggleGrouping(): void {
      const was = readFlat();
      keep(FLAT, was ? null : "flat");
      renderAll();
      echo(
        was
          ? "The Ledger groups the routines by workspace"
          : "The Ledger shows one flat list: G groups it again",
        false,
        signal,
      );
    }

    /** t o: the four sorts, the current one checked, and the grouping's switch below them. */
    function pickSort(): void {
      const sort = readSort();
      const flat = readFlat();
      const entries = [
        ...ROUTINE_SORTS.map((s) => ({
          label: SORT_NAMES[s].name,
          doc: SORT_NAMES[s].says,
          section: "Sort",
          checked: s === sort,
          run: () => {
            keep(SORT, s);
            renderAll();
          },
        })),
        {
          label: `Group by workspace: ${flat ? "off" : "on"}`,
          doc: flat ? "turns it on" : "turns it off: one flat list",
          keys: keyOf("toggle-routine-grouping"),
          section: "Grouping",
          run: toggleGrouping,
        },
      ];
      openPalette(entries, "Sort and group the Ledger", {
        start: ROUTINE_SORTS.indexOf(sort),
        signal,
      });
    }

    /** A heading's ⋯: its workspace's actions, each with its key. */
    function showWorkspaceMenu(button: HTMLElement): void {
      const item = (label: string, name: keyof typeof RUN) => ({
        label,
        key: keyOf(name),
        run: () => void RUN[name](),
      });
      showMenu(button, [
        item("start routine here…", "start-routine"),
        item("pause or resume all…", "pause-routine"),
        item("rename…", "change-routine"),
      ]);
    }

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
      "group-header": () => {
        if (!saysFlat()) moveSelection("group-header");
      },
      "open-routine": onEither(
        (workspace) => fold(workspace, !readFolded().has(workspace)),
        (view) => go(root, routineAddress(view)),
      ),
      "toggle-fold": () => {
        if (saysFlat()) return;
        const workspace = selectedWorkspace();
        const view = selected();
        if (workspace !== undefined)
          fold(workspace, !readFolded().has(workspace));
        else if (view) fold(workspaceOf(view), true);
        else echo("No routine selected", false, signal);
      },
      "toggle-fold-all": () => {
        if (!saysFlat()) foldAll();
      },
      "toggle-event-lines": () => echo("Only an opened routine's events fold"),
      "view-overview": noViews,
      "view-runs": noViews,
      "view-events": noViews,
      "view-checks": noViews,
      "view-access": noViews,
      "view-files": noViews,
      "next-view": noViews,
      "previous-view": noViews,
      "start-routine": () => {
        const workspace =
          selectedWorkspace() ?? selected()?.workspace ?? undefined;
        go(
          root,
          newRoutineAddress(workspace === NO_WORKSPACE ? undefined : workspace),
        );
      },
      "sort-routines": pickSort,
      "toggle-routine-grouping": toggleGrouping,
      "pause-routine": onEither(
        (workspace) =>
          pauseOrResumeAll(workspace, routinesOf(workspace), signal),
        (view) => pauseOrResume(view, signal),
      ),
      "run-routine": withRoutine((view) => runNow(view, signal)),
      "toggle-trial": withRoutine((view) => toggleTrial(view, signal)),
      "toggle-limits": withRoutine((view) => toggleLimits(view, signal)),
      "toggle-trigger": withRoutine((view) =>
        toggleTrigger(root, view, signal),
      ),
      "change-trigger": withRoutine((view) => triggerActs(root, view, signal)),
      "toggle-all-routines": () => log.switchAll(),
      "toggle-log-book": () => parts.toggleLog(),
      "toggle-timeline": () => parts.toggleTimeline(),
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
      "change-routine": onEither(
        (workspace) => renameWorkspace(workspace, signal),
        (view) => go(root, editRoutineAddress(view)),
      ),
      "rename-routine": onEither(
        (workspace) => renameWorkspace(workspace, signal),
        (view) => renameRoutine(root, view, signal),
      ),
      "remove-routine": withRoutine((view) => void removeRoutine(view, signal)),
      "move-routine": withRoutine((view) => moveRoutine(view, signal)),
      "open-link": withRoutine((view) => openRoutineFiles(view, signal)),
      reload: () => void reloadRoutines(signal),
      "show-timer-log": () => showTimerLog(root, selected()),
      "show-timeline": () => go(root, "/routines/timeline"),
      quit: () => go(root, "/"),
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    const {
      bindKeys,
      keyOf,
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
        items: "#rows > [data-key]",
        checked: (name) => {
          if (name === "toggle-log-book") return parts.panes().log;
          if (name === "toggle-timeline") return parts.panes().timeline;
          return undefined;
        },
        // The log book follows the cursor once t a switched it to one
        // routine; the embedded timeline highlights its lane too.
        onSelect: (key) => {
          const scope = routineScope(key);
          log.follow(scope);
          timeline.follow(scope);
        },
        ...parts.keys,
      },
      signal,
    );
    // Beside the Ledger, the log book shows every routine (D77), and the
    // bottom pane shows the routines timeline (both toggleable).
    const log: LogBook = parts.logBook(routineScope(place?.selected), true);
    const timeline: TimelinePane = parts.timeline({
      events: timelineEvents,
      onExpand: () => go(root, "/routines/timeline"),
    });
    syncButtons(parts.panes());
    bindKeys(savedKeys("routines"), savedKeys("palette"));
    showCommandKeys();

    rows.addEventListener(
      "click",
      (e) => {
        const target = e.target as Element;
        const row = target.closest<HTMLElement>("#rows > [data-key]");
        const key = row?.dataset.key;
        if (!key) return;
        select(key);
        const button = target.closest<HTMLElement>(".ws-menu");
        if (button) {
          if (menuAnchor() === button) closeMenu();
          else showWorkspaceMenu(button);
        } else if (key.startsWith(HEADING)) {
          const workspace = key.slice(HEADING.length);
          fold(workspace, !readFolded().has(workspace));
        }
      },
      { signal },
    );
    // The menu hangs from the document, so it goes with the view.
    signal.addEventListener("abort", () => {
      if (menuAnchor()?.closest("#rows") === rows) closeMenu(false);
    });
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
        timeline.changed(change);
      },
      activated: () => log.activated(),
      render,
      renderTimeline: () => timeline.render(),
      syncPanes: () => {
        if (syncingOtherViews) return;
        syncingOtherViews = true;
        try {
          parts.syncPanes();
        } finally {
          syncingOtherViews = false;
        }
      },
    };
    views.add(hooks);
    signal.addEventListener("abort", () => views.delete(hooks));
    const tick = setInterval(() => render(), 60_000);
    signal.addEventListener("abort", () => clearInterval(tick), { once: true });
    render();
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
