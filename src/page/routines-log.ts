// The Routines page's two parts (ROUTINES.org, "The pages", D39): the
// page's own, the Ledger (routines.ts) or an opened routine
// (routines-open.ts), and the routines' log book, which follows it. One
// buffer in one window holds both: routinesPage splits the view's root into
// them. The log book stands on the right while the window is wide enough,
// and under the page's own part in a narrow window (routines.css). Each
// part scrolls by itself, and has its own selection and keys: ROUTINES for
// the page's own, ROUTINES_LOG for the log book. One part has the keys at a
// time, and the other looks as a window without them. s-f and s-b step
// between the parts side by side, s-n and s-p between the parts stacked,
// and a click in a part gives it the keys.
//
// The log book shows what the routines did, by day, newest first: of
// every routine beside the Ledger, and of the opened routine beside it; t a
// switches the Ledger's to the routine that its cursor is on, and an opened
// routine's to every routine. On a phone it shows what waits for Robert
// first.
//
// A run's question shows its answers in place, and a script change that
// waits shows the approver's verdict, its diff, and apply and reject, as a
// tidy of memory.md that waits shows why it asks (D75). An outside action
// of unknown outcome asks whether it happened (P8). A day's quiet work is
// one grey line. A result has "open run", and "wrong", the correction's
// form with its three targets (routines-prompts.ts, D7). A change of the
// routine's folder, such as "Learned" after a correction or "Tidied
// memory", shows its diff and an undo. The entries that were new when the
// view showed them keep their dot, while the view tells the server that
// Robert read them.
//
// An entry with a diff folds it: TAB, RET, or a click on its mark shows
// or folds it, and S-TAB shows all, or folds all when all show. An entry
// that carries its diff, as Learned or a script change that waits, starts
// shown; the diff of a run's or a keeper's commit starts folded, and the
// first show fetches it, which the view keeps.
//
// An entry's text shows at most 6 lines. A longer one, such as a message
// that quotes a script, gets "more…", which shows it whole, and then
// "less"; TAB does the same on an entry without a diff.
//
// /routines/log, the log book's old address, which messages, the run
// pages, the browser's history, and saved layouts name, opens the Ledger
// with the log book's keys (routines.ts).
//
// The page modules of the Ledger and the opened routine call routinesPage
// in their views, which follow frame.ts's contract. The log book holds
// nothing of its own: the routines are the store's.

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import { toldText } from "../view/rich-text.ts";
import type { Delivery, LogEntry, RoutineView } from "../view/routines.ts";
import { isCommitId, routineKey, runMachine } from "../view/routines.ts";
import {
  closedAddress,
  conversationAddress,
  findMachine,
} from "../view/view.ts";
import { act, getJson } from "./agent-panel.ts";
import { type Place, readPlace } from "./buffers.ts";
import { askConfirm } from "./confirm-dialog.ts";
import {
  go,
  inActiveWindow,
  openAllNotes,
  openAllPins,
  remember,
  setAddress,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc } from "./html.ts";
import {
  checkedCount,
  echo,
  type KeyPage,
  placeOf,
  type Run,
  registerKeys,
  runPageCommand,
} from "./keyboard.ts";
import { ROUTINES_LOG } from "./keys.ts";
import { highlight } from "./markdown.ts";
import { openPalette } from "./palette.ts";
import { dragDivider } from "./part-divider.ts";
import {
  answerChange,
  markAction,
  reloadRoutines,
  routineAction,
  watchRoutinesDetail,
} from "./routines-actions.ts";
import { askCorrection } from "./routines-prompts.ts";
import {
  clock,
  counts,
  dayTitle,
  dollars,
  filterLog,
  isNew,
  type LogLine,
  localTimes,
  logBook,
  quietText,
  richHtml,
  waits,
} from "./routines-text.ts";
import {
  mountTimeline,
  type TimelineEventStore,
  type TimelinePane,
} from "./routines-timeline.ts";
import { savedKeys } from "./start.ts";
import { store } from "./store.ts";

/** Where only the active window shows (style.css): on a phone. */
const ONE_WINDOW = "(max-width: 700px)";

/** How many diffs the log book fetches at once, each a machine command: S-TAB asks for all. */
const DIFF_FETCHES = 4;

const logMarkup = (hideButton: boolean) => `
<header class="top">
  <nav class="mode-line" aria-label="Log book">
    <span class="zone">
      <h2 class="segment title">Log book</h2>
      <button type="button" class="segment" id="scope"></button>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <span class="segment" id="counts"></span>
      ${hideButton ? `<button type="button" class="segment" id="hide-log" title="Hide the log book pane" aria-label="Hide log book">×</button>` : ""}
    </span>
  </nav>
  <search class="chip-line">
    <input type="search" id="filter" class="filter-text" aria-label="Filter the log book"
      placeholder="filter by words of the text, who, files, or routine"
      spellcheck="false" autocomplete="off" />
    <span class="tools">
      <span id="matches"></span>
      <button type="button" class="tool" id="clear-filter" title="Clear the filter" hidden>× clear</button>
    </span>
  </search>
</header>
<main>
  <div id="rows" role="list"></div>
</main>`;

/** The text that `html` shows. */
function plainText(html: string): string {
  const scratch = document.createElement("template");
  scratch.innerHTML = html;
  return scratch.content.textContent ?? "";
}

/** An option of a run's question, as one answer in place. */
interface Choice {
  label: string;
  send: () => void;
}

/** The diff of a commit as the log book fetched it: the text, the fetch that runs, or why it failed. */
type Fetched = { diff: string } | { reading: true } | { error: string };

/** What became of a message, after its text: nothing for one that went out. */
function delivery(d: Delivery | undefined, error: string | undefined): string {
  switch (d) {
    case "failed":
      return ` <span class="bad">Not sent: ${esc(error ?? "the send failed")}.</span>`;
    case "not-sent":
      return ` <span class="dim">Not sent: the machine has no bot.</span>`;
    case "silenced":
      return ` <span class="dim">Silenced: not sent.</span>`;
    case "unknown":
      return ` <span class="bad">Maybe not sent: a crash came during its send.</span>`;
    case "digest":
      return ` <span class="dim">In the day's digest.</span>`;
    default:
      return "";
  }
}

/** The part of the Routines page that has the keys. */
type Part = "main" | "log" | "timeline";

/** Overview pane visibility persisted in localStorage across reloads and windows. */
export interface OverviewPanes {
  log: boolean;
  timeline: boolean;
}

const PANES_KEY = "ama-routines-panes";

export function readOverviewPanes(): OverviewPanes {
  try {
    const raw = JSON.parse(localStorage.getItem(PANES_KEY) ?? "null");
    return {
      log: raw?.log !== false,
      timeline: raw?.timeline !== false,
    };
  } catch {
    return { log: true, timeline: true };
  }
}

function writeOverviewPanes(panes: OverviewPanes): void {
  try {
    localStorage.setItem(PANES_KEY, JSON.stringify(panes));
  } catch {
    // Storage unavailable: pane toggle lasts for this view.
  }
}

/**
 * What a view of the Routines page keeps over a reload, and in its window's
 * memory while the window shows another buffer: the part that has the
 * keys, the log book's place, and (on the overview) the embedded timeline's state.
 * The page's own place is the frame's.
 */
interface Kept {
  part: Part;
  log: Place | undefined;
  /** Whether t a switched the log book from the page's own scope (logBook's `allFirst`). */
  switched: boolean;
  /** The log book's filter, as typed. */
  filter: string;
  /** Embedded timeline pane's remembered state (zoom, pan, filters, lane/item). */
  timeline?: unknown;
}

/** What `value` keeps, from a snapshot or the untrusted sessionStorage. */
function readKept(value: unknown): Kept {
  const { part, log, switched, filter, timeline } = (value ?? {}) as Record<
    string,
    unknown
  >;
  return {
    part: part === "log" || part === "timeline" ? part : "main",
    log: readPlace(log),
    switched: switched === true,
    filter: typeof filter === "string" ? filter : "",
    timeline,
  };
}

/** The log book, as the page that holds it sees it. */
export interface LogBook {
  /** Shows the routine `key`, or with null every routine. */
  follow(key: string | null): void;
  /** Hears a change of the store, through the page's buffer. */
  changed(change?: Change): void;
  /** Hears that the page's window became the active one. */
  activated(): void;
  /** Switches between the followed routine and all routines, as t a does. */
  switchAll(): void;
}

/** The keys' rules of a part: whether it has the keys, and the step to the other. */
type PartKeys = Required<Pick<KeyPage<never>, "hasKeys" | "stepPart">>;

export interface RoutinesPageOptions {
  /** Enables the 3-pane overview layout: top-left list, top-right toggleable log book, bottom toggleable timeline. */
  overview?: boolean;
  /** Called whenever overview pane visibility changes (to sync mode-line toggle buttons). */
  onPanesChange?: (panes: OverviewPanes) => void;
}

/**
 * Splits the view's root into the Routines page's parts. On an opened routine
 * it makes two parts (`main` and `log`); on the overview (`overview: true`) it
 * builds top-left `main`, top-right toggleable `log`, and bottom toggleable
 * `timeline`. The page builds its own part in `main` and registers its keys
 * there with `keys`, and then builds `logBook` (and `timeline`): the frame
 * keeps the place of the part that registered first (keyboard.ts, placeOf).
 *
 * The address's #part=log gives the log book the keys at the start, and the
 * hash goes from the window's address, so that the next view starts from
 * what the view keeps.
 */
export function routinesPage(
  root: HTMLElement,
  signal: AbortSignal,
  start: ViewStart,
  options?: RoutinesPageOptions,
): {
  main: HTMLElement;
  keys: PartKeys;
  logBook(scope: string | null, allFirst?: boolean): LogBook;
  timeline(opts: {
    events: TimelineEventStore;
    onExpand: () => void;
  }): TimelinePane;
  panes(): OverviewPanes;
  toggleLog(): boolean;
  toggleTimeline(): boolean;
  syncPanes(): void;
  handle: ViewHandle;
} {
  const overview = options?.overview === true;
  watchRoutinesDetail(signal);
  root.classList.add("routines-page");
  if (overview) root.classList.add("routines-overview");

  const main = document.createElement("div");
  const divider = document.createElement("div");
  const log = document.createElement("div");
  main.className = "part routines";
  divider.setAttribute("role", "separator");
  divider.setAttribute("aria-label", "Resize the log book");
  log.className = "part routines routines-log";

  const topRow = overview ? document.createElement("div") : root;
  let bottomDivider: HTMLDivElement | null = null;
  let timelineEl: HTMLDivElement | null = null;

  if (overview) {
    topRow.className = "routines-top";
    topRow.replaceChildren(main, divider, log);
    bottomDivider = document.createElement("div");
    bottomDivider.setAttribute("role", "separator");
    bottomDivider.setAttribute("aria-label", "Resize the timeline");
    timelineEl = document.createElement("div");
    timelineEl.className = "part";
    root.replaceChildren(topRow, bottomDivider, timelineEl);
    dragDivider(topRow, [main, divider, log], signal, {
      key: "ama-routines-split",
      share: 0.4,
      minFirst: 480,
    });
    dragDivider(root, [topRow, bottomDivider, timelineEl], signal, {
      key: "ama-routines-timeline-split",
      share: 0.65,
      minFirst: 160,
    });
    bottomDivider.classList.add("bottom-divider");
  } else {
    root.replaceChildren(main, divider, log);
    dragDivider(root, [main, divider, log], signal, {
      key: "ama-routines-split",
      share: 0.4,
      minFirst: 480,
    });
  }

  // An address with a hash, as a link to /routines/log has, says which part
  // has the keys, and its log book starts afresh.
  const linked = start.address.hash !== "";
  const hash = new URLSearchParams(start.address.hash.slice(1));
  const kept: Kept = linked
    ? {
        part: hash.get("part") === "log" ? "log" : "main",
        log: undefined,
        switched: false,
        filter: "",
      }
    : readKept(start.saved ?? start.memory);
  let panes: OverviewPanes = overview
    ? readOverviewPanes()
    : { log: true, timeline: false };
  if (overview && linked && hash.get("part") === "log" && !panes.log) {
    panes = { ...panes, log: true };
    writeOverviewPanes(panes);
  }
  let part: Part =
    kept.part === "timeline" && (!overview || !panes.timeline)
      ? "main"
      : kept.part === "log" && !panes.log
        ? "main"
        : kept.part;
  let lastTopPart: "main" | "log" = part === "log" ? "log" : "main";
  let mountedTimeline: TimelinePane | null = null;
  if (linked) {
    setAddress(root, start.address.pathname);
    remember(root, kept);
  }

  const state = (): Kept => ({
    part,
    log: placeOf(log),
    switched: kept.switched,
    filter: kept.filter,
    ...(overview && {
      timeline: mountedTimeline ? mountedTimeline.snapshot() : kept.timeline,
    }),
  });
  const keep = () => remember(root, state());
  function showPart(): void {
    main.classList.toggle("inactive-part", part !== "main");
    log.classList.toggle("inactive-part", part !== "log");
    timelineEl?.classList.toggle("inactive-part", part !== "timeline");
  }
  function setPart(next: Part): void {
    if (next === "log" && !panes.log) return;
    if (next === "timeline" && (!overview || !panes.timeline)) return;
    if (next === "main" || next === "log") lastTopPart = next;
    if (next === part) return;
    part = next;
    showPart();
    keep();
  }
  function applyPanes(): void {
    if (!overview) return;
    const wasTimelineHidden = timelineEl?.hidden ?? false;
    log.hidden = !panes.log;
    divider.hidden = !panes.log;
    topRow.classList.toggle("no-log", !panes.log);
    if (timelineEl) timelineEl.hidden = !panes.timeline;
    if (bottomDivider) bottomDivider.hidden = !panes.timeline;
    root.classList.toggle("no-timeline", !panes.timeline);
    if (
      (part === "log" && !panes.log) ||
      (part === "timeline" && !panes.timeline)
    ) {
      part = "main";
      lastTopPart = "main";
      showPart();
      keep();
    }
    if (wasTimelineHidden && panes.timeline) {
      mountedTimeline?.render();
    }
    options?.onPanesChange?.({ ...panes });
  }
  function toggleLog(): boolean {
    if (!overview) return true;
    panes = { ...panes, log: !panes.log };
    writeOverviewPanes(panes);
    applyPanes();
    echo(panes.log ? "Log book shown" : "Log book hidden", false, signal);
    return panes.log;
  }
  function toggleTimeline(): boolean {
    if (!overview) return false;
    panes = { ...panes, timeline: !panes.timeline };
    writeOverviewPanes(panes);
    applyPanes();
    echo(panes.timeline ? "Timeline shown" : "Timeline hidden", false, signal);
    return panes.timeline;
  }
  function syncPanes(): void {
    if (!overview) return;
    panes = readOverviewPanes();
    applyPanes();
  }

  showPart();
  applyPanes();

  // A click (or pointerdown for drag/wheel) in a part gives it the keys, before the part's own click acts.
  const capture = { capture: true, signal };
  main.addEventListener("click", () => setPart("main"), capture);
  log.addEventListener("click", () => setPart("log"), capture);
  if (timelineEl) {
    timelineEl.addEventListener(
      "pointerdown",
      () => setPart("timeline"),
      capture,
    );
    timelineEl.addEventListener("click", () => setPart("timeline"), capture);
  }

  /** Steps keyboard focus between visible panes: top-left list, top-right log book, bottom timeline. */
  function stepPart(direction: "up" | "down" | "left" | "right"): boolean {
    const stacked = panes.log && log.offsetTop > main.offsetTop;
    if (part === "main") {
      if (!stacked && direction === "right" && panes.log) setPart("log");
      else if (stacked && direction === "down" && panes.log) setPart("log");
      else if (direction === "down" && overview && panes.timeline) {
        lastTopPart = "main";
        setPart("timeline");
      } else return false;
      return true;
    }
    if (part === "log") {
      if (!stacked && direction === "left") setPart("main");
      else if (stacked && direction === "up") setPart("main");
      else if (direction === "down" && overview && panes.timeline) {
        lastTopPart = "log";
        setPart("timeline");
      } else return false;
      return true;
    }
    // part === "timeline"
    if (direction === "up") {
      if (stacked && panes.log) setPart("log");
      else if (lastTopPart === "log" && panes.log) setPart("log");
      else setPart("main");
      return true;
    }
    return false;
  }

  return {
    main,
    keys: { hasKeys: () => part === "main", stepPart },
    logBook: (scope, allFirst = false) => {
      const book = mountLogBook(log, signal, scope, allFirst, kept, {
        hasKeys: () => part === "log",
        stepPart,
        keep,
        main,
        overview,
        onToggleLog: toggleLog,
        onToggleTimeline: toggleTimeline,
        paneChecked: (name) =>
          name === "toggle-log-book" ? panes.log : panes.timeline,
      });
      // Both parts' heads stand now.
      padUnderHead(main, signal);
      padUnderHead(log, signal);
      return book;
    },
    timeline: ({ events, onExpand }) => {
      if (!timelineEl) {
        return {
          follow: () => {},
          changed: () => {},
          render: () => {},
          snapshot: () => undefined,
        };
      }
      mountedTimeline = mountTimeline(timelineEl, signal, {
        embedded: true,
        initial: kept.timeline,
        onSave: (tlState) => {
          kept.timeline = tlState;
          keep();
        },
        events,
        hasKeys: () => part === "timeline",
        stepPart,
        onQuit: () => runPageCommand(main, "quit"),
        onExpand,
        onToggleLog: toggleLog,
        onToggleTimeline: toggleTimeline,
        paneChecked: (name) =>
          name === "toggle-log-book" ? panes.log : panes.timeline,
      });
      return mountedTimeline;
    },
    panes: () => ({ ...panes }),
    toggleLog,
    toggleTimeline,
    syncPanes,
    handle: { snapshot: state, restored: Promise.resolve() },
  };
}

/**
 * Keeps a part's scroll padding at the height of its head, which sticks at
 * its top, so that an item that the keys select scrolls into view under
 * the head, as the overview's rows do (main.ts). The padding at the
 * bottom, the echo area's room, is routines.css's.
 */
function padUnderHead(part: HTMLElement, signal: AbortSignal): void {
  const head = part.querySelector<HTMLElement>(":scope > .top");
  if (!head) return;
  const observer = new ResizeObserver(() => {
    part.style.scrollPaddingTop = `${head.offsetHeight}px`;
  });
  observer.observe(head);
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
}

/**
 * Builds the log book in its part, `root`, of a Routines page's view, with
 * `first` as the routine that it follows, or null for none. With
 * `allFirst`, as beside the Ledger, it shows every routine until t a
 * switches it to the followed one. `kept` holds its place, that switch,
 * and its filter, which the log book changes.
 */
function mountLogBook(
  root: HTMLElement,
  signal: AbortSignal,
  first: string | null,
  allFirst: boolean,
  kept: Kept,
  part: PartKeys & {
    keep(): void;
    main: HTMLElement;
    overview: boolean;
    onToggleLog(): boolean;
    onToggleTimeline(): boolean;
    paneChecked(name: "toggle-log-book" | "toggle-timeline"): boolean;
  },
): LogBook {
  const place = kept.log;
  /**
   * The entries that were new when the log book showed them first. They
   * keep their dot while the view lives, though the log book tells the
   * server at once that Robert read them.
   */
  const shownNew = new Set<string>();
  /** The questions answered in place, by call ID, so a second click sends nothing. */
  const answered = new Set<string>();
  /**
   * Whether an entry's diff shows, by the entry's key, as Robert last
   * folded it. Without his fold, a diff that the entry carries shows, and
   * one that the log book fetches does not.
   */
  const folds = new Map<string, boolean>();
  /** The entries whose long text shows whole ("more…"), by key, while the view lives. */
  const opened = new Set<string>();
  /** The diffs that the view fetched, by "<routine> <commit>": a commit's diff never changes. */
  const diffs = new Map<string, Fetched>();
  /** The diffs' highlighted HTML, by their text: every render shows them again, and highlight.js is slow on a long one. */
  const highlighted = new Map<string, string>();
  root.innerHTML = logMarkup(part.overview);
  bindReferences(root);
  const find = (id: string) => root.querySelector(`#${id}`) as HTMLElement;
  const rows = find("rows");
  /** The routine that the page selects, which the log book follows, or null for none. */
  let followed = first;
  /** The reads that this view sent, as "<routine> <until>", so a render sends each once. */
  const sent = new Set<string>();
  const narrow = matchMedia(ONE_WINDOW);
  narrow.addEventListener("change", () => render(), { signal });
  // A tab that shows again marks what it shows read (markRead).
  document.addEventListener("visibilitychange", () => render(), { signal });

  /** Whether it shows every routine: the page's own scope, or the other one once t a switched it. */
  const showsAll = () => allFirst !== kept.switched;
  /** The routine that the log book shows, or null for all. */
  const shownScope = () => (showsAll() ? null : followed);
  const scoped = () =>
    store.routines.routines.filter(
      (r) => shownScope() === null || routineKey(r) === shownScope(),
    );

  /** The days that the log book shows: the scope's, narrowed by the filter. */
  const shownDays = () =>
    filterLog(logBook(scoped(), narrow.matches), kept.filter, filterText);

  /** The agent of a run, while its machine lists it: the machine where it ran (runMachine). */
  function agentOf(view: RoutineView, run: number) {
    const id = view.runs.find((r) => r.n === run)?.agent;
    const ran = (view.record && runMachine(view.record, run)) ?? view.machine;
    const infos = [...store.targets.values()].map((t) => t.info);
    const target = store.targets.get(findMachine(infos, ran)?.id ?? "");
    return id && target
      ? { label: target.info.label, id, agent: target.agents.get(id) }
      : undefined;
  }

  /** The answers of a run's question in place: one per option of a single question with single picks. */
  function choices(view: RoutineView, run: number): Choice[] {
    const found = agentOf(view, run);
    const question = found?.agent?.question;
    const [only, ...more] = question?.questions ?? [];
    if (!found || !question || !only || more.length || only.multiSelect)
      return [];
    return only.options.map((option, i) => ({
      label: option.label,
      send: () => {
        if (answered.has(question.callId)) return;
        answered.add(question.callId);
        void act(found.label, found.id, "answer", {
          callId: question.callId,
          answers: [{ picks: [i], text: "" }],
        }).then((error) => {
          if (error) answered.delete(question.callId);
          echo(error ?? `Answered run ${run}: ${option.label}`, false, signal);
        });
      },
    }));
  }

  /** The answers of a script change or a tidy that waits (P21, D75). */
  function changeChoices(view: RoutineView, change: string): Choice[] {
    const send = (apply: boolean) => () =>
      void answerChange(view, change, apply, signal);
    return [
      { label: "apply", send: send(true) },
      { label: "reject", send: send(false) },
    ];
  }

  /** Robert's word on an outside action that may have run (P8). */
  function markChoices(view: RoutineView, key: string): Choice[] {
    const send = (done: boolean) => () =>
      void markAction(view, key, done, signal);
    return [
      { label: "it happened", send: send(true) },
      { label: "it did not", send: send(false) },
    ];
  }

  /** The answers that an entry offers in place, or none. */
  function answers(line: LogLine): Choice[] {
    if (line.kind !== "entry" || !waits(line.entry, line.view)) return [];
    const { entry, view } = line;
    if (entry.kind === "run") return choices(view, entry.run);
    if (entry.kind === "asks") return changeChoices(view, entry.change);
    if (entry.kind === "unknown") return markChoices(view, entry.key);
    return [];
  }

  function render(): void {
    const shown = scoped();
    const scope = shownScope();
    const one = scope === null ? null : (shown[0] ?? null);
    find("scope").textContent = scope === null ? "all routines" : scope;
    find("scope").title = showsAll()
      ? "Show the log of the selected routine only"
      : "Show the log of all routines together";
    const days = logBook(shown, narrow.matches);
    const lines = days.flatMap((day) => day.lines);
    for (const line of lines)
      if (line.kind === "entry" && isNew(line.entry, line.view))
        shownNew.add(line.key);
    const fresh = lines.filter((line) => shownNew.has(line.key)).length;
    const { waits: waiting } = counts({ ...store.routines, routines: shown });
    find("counts").innerHTML = [
      waiting
        ? `<span class="asks">${waiting} ${waiting === 1 ? "waits" : "wait"}</span>`
        : "",
      fresh
        ? `<span class="unread-dot" aria-hidden="true"></span>${fresh} new`
        : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const now = Date.now();
    const found = filterLog(days, kept.filter, filterText);
    const matching = found.flatMap((day) => day.lines).length;
    find("matches").textContent = kept.filter.trim()
      ? `${matching} of ${lines.length} match`
      : "";
    find("clear-filter").hidden = !kept.filter;
    let html = "";
    for (const day of found) {
      html += `<h2 class="day">${day.day === "waits" ? "Waits for you" : esc(dayTitle(day.day, now))}</h2>`;
      for (const line of day.lines) html += lineHtml(line, one, now);
    }
    rows.innerHTML =
      html ||
      `<p class="empty">${lines.length && kept.filter.trim() ? `No entry matches “${esc(kept.filter.trim())}”.` : scope !== null && !one ? `No routine ${esc(scope)}.` : shown.length && shown.every((v) => v.indicator) ? "Reading the log book…" : "Nothing in the log book yet."}</p>`;
    markLong();
    updateSelection();
    // A filter hides entries, which stay unread until it goes.
    if (!kept.filter.trim()) markRead(shown);
  }

  function lineHtml(
    line: LogLine,
    one: RoutineView | null,
    now: number,
  ): string {
    if (line.kind === "quiet")
      return `<div class="entry quiet" role="listitem" data-key="${esc(line.key)}"><span class="t"></span><span class="mark"></span><span class="who">${one ? "quiet" : esc(line.view.name)}</span><span class="txt">${one ? "" : "quiet: "}${esc(quietText(line.quiet))}</span><span class="cost"></span></div>`;
    const { entry, view } = line;
    const waiting = waits(entry, view);
    const mark = waiting
      ? `<span class="asks" title="Waits for you">!</span>`
      : shownNew.has(line.key)
        ? `<span class="unread-dot" title="New"></span>`
        : "";
    const who = one ? whoOf(entry) : `${view.name} · ${whoOf(entry)}`;
    const segs = segments(line, waiting).join("");
    // The machine writes a run's entry at its verdict, and its dollars
    // only after the run closed, into the run.
    const spent =
      entry.kind === "run"
        ? (entry.dollars ??
          view.runs.find((r) => r.n === entry.run)?.dollars ??
          null)
        : null;
    const cost = spent === null ? "" : dollars(spent);
    return `<div class="entry k-${entry.kind}${waiting ? " waits" : ""}" role="listitem" data-key="${esc(line.key)}"><span class="t">${esc(clock(entry.at, now))}</span><span class="mark">${mark}</span><span class="who">${esc(who)}</span><span class="txt"><span class="body${opened.has(line.key) ? " open" : ""}">${foldMark(line)}${textOf(entry, view)}</span>${diffHtml(line)}${segs ? `<span class="segs">${segs}</span>` : ""}</span><span class="cost">${cost}</span></div>`;
  }

  /** The diff of an entry: the text that it carries, the commit whose diff the log book fetches, or none. */
  function diffOf(line: LogLine): { text: string } | { commit: string } | null {
    if (line.kind !== "entry") return null;
    const { entry, view } = line;
    if (entry.kind === "asks") {
      const diff = view.changes.find((c) => c.id === entry.change)?.diff;
      return diff ? { text: diff } : null;
    }
    if (entry.kind !== "change") return null;
    if (entry.diff) return { text: entry.diff };
    return isCommitId(entry.commit) ? { commit: entry.commit } : null;
  }

  function diffShows(line: LogLine): boolean {
    const diff = diffOf(line);
    return diff !== null && (folds.get(line.key) ?? "text" in diff);
  }

  /** The fold's mark of an entry with a diff, which a click toggles. */
  function foldMark(line: LogLine): string {
    if (!diffOf(line)) return "";
    const shows = diffShows(line);
    return `<span class="fold" role="button" aria-expanded="${shows}" title="${shows ? "Fold" : "Show"} the diff">${shows ? "▾" : "▸"}</span>`;
  }

  /** The diff under an entry while it shows: highlighted, or that it loads, or why it failed. */
  function diffHtml(line: LogLine): string {
    const diff = diffOf(line);
    if (!diff || line.kind !== "entry" || !diffShows(line)) return "";
    const got =
      "text" in diff
        ? { diff: diff.text }
        : diffs.get(`${routineKey(line.view)} ${diff.commit}`);
    if (got && "diff" in got) {
      const html = highlighted.get(got.diff) ?? highlight(got.diff, "diff");
      highlighted.set(got.diff, html);
      return `<pre class="diff">${html}</pre>`;
    }
    if (got && "error" in got)
      return `<span class="detail bad">The diff did not load: ${esc(got.error)}</span>`;
    return `<span class="detail dim">Loading the diff…</span>`;
  }

  /**
   * The key hint of `command`, with its key as it binds now. The rows hold
   * their keys as they are written, since every render writes them anew,
   * and bindKeys names them again when the keys change.
   */
  const kbd = (command: string) =>
    `<kbd data-key="${command}">${esc(keyOf(command) ?? "")}</kbd>`;

  /** The segments of an entry: its answers in place, then what it opens. */
  function segments(
    line: Extract<LogLine, { kind: "entry" }>,
    waiting: boolean,
  ): string[] {
    const { entry } = line;
    const segs = answers(line).map(
      (c, i) =>
        `<button type="button" class="seg${i === 0 ? " go" : ""}" data-answer="${i}">${esc(c.label)}</button>`,
    );
    if (entry.kind === "run") {
      segs.push(
        `<button type="button" class="seg" data-act="open-run">open run ${kbd("open-run")}</button>`,
      );
      if (entry.verdict === "done")
        segs.push(
          `<button type="button" class="seg warn" data-act="wrong-result" title="Correct this result: your line, to the run, the keeper, or a new agent">wrong ${kbd("wrong-result")}</button>`,
        );
    }
    if (entry.kind === "change")
      segs.push(
        `<button type="button" class="seg" data-act="undo-change" title="Undo the commit ${esc(entry.commit)}">undo ${kbd("undo-change")}</button>`,
      );
    if (waiting && entry.kind === "run" && segs.length === 1)
      segs.unshift(`<span class="dim">answer in the run</span>`);
    return segs;
  }

  /** What the filter reads of a line: its routine's name, who made it, and its text. */
  function filterText(line: LogLine): string {
    const text =
      line.kind === "quiet"
        ? `quiet ${quietText(line.quiet)}`
        : `${whoOf(line.entry)} ${plainText(textOf(line.entry, line.view))}${line.entry.kind === "change" ? ` ${line.entry.files.join(" ")}` : ""}`;
    return `${line.view.name} ${text}`;
  }

  function whoOf(entry: LogEntry): string {
    switch (entry.kind) {
      case "run":
        return `run ${entry.run}`;
      case "you":
        return "you";
      case "told":
        return "told you";
      case "change":
        return entry.by === "run" && entry.run !== null
          ? `run ${entry.run}`
          : entry.by === "correction"
            ? "learned"
            : entry.by;
      case "undone":
        return `run ${entry.run}`;
      case "asks":
        return "asks";
      default:
        return entry.kind;
    }
  }

  function textOf(entry: LogEntry, view: RoutineView): string {
    switch (entry.kind) {
      case "run": {
        const line = esc(entry.line ?? "");
        if (entry.verdict === "needs-you") return `<b>Asks:</b> ${line}`;
        if (entry.verdict === "failed")
          return `<b class="bad">Failed:</b> ${line}`;
        if (entry.verdict === "quiet") return `<b>Ended quiet:</b> ${line}`;
        if (entry.verdict === "unknown")
          return `<b class="bad">Unknown:</b> ${line}`;
        return line;
      }
      case "you":
        return esc(localTimes(entry.text, Date.now()));
      case "told":
        return `${entry.why === "urgent" ? "<b>Urgent:</b> " : ""}${richHtml(toldText(entry.why, entry.text))}${delivery(entry.delivery, entry.error)}`;
      case "broken":
        return `<b class="bad">Broke:</b> ${esc(entry.reason)}. It checks once an hour and says when it works again.`;
      case "works":
        return `Works again, after ${entry.failures} failed checks.`;
      case "ended":
        return `<b>Ended:</b> ${esc(entry.reason)}. Give it a new by: and turn it on to start it again.`;
      case "change": {
        const commit = `<span class="dim">commit ${esc(entry.commit)}</span>`;
        // A tidy's text is its summary, such as "52 → 31 lines. …" (D75).
        if (entry.by === "tidy")
          return `<b>Tidied memory:</b> ${esc(entry.text ?? entry.files.join(", "))} ${commit}`;
        const files = entry.files.map((f) => `<code>${esc(f)}</code>`);
        // A Learned entry's text is its title.
        const text =
          entry.text && entry.by !== "correction" ? `: ${esc(entry.text)}` : "";
        return `${entry.by === "correction" ? "<b>Learned:</b> " : "Changed "}${files.join(", ")}${text} ${commit}`;
      }
      case "undone":
        return `Undid run ${entry.run}'s change of <code>${esc(entry.file)}</code>, and made it a request.`;
      case "asks": {
        const change = view.changes.find((c) => c.id === entry.change);
        // The machine keeps only the newest changes beside those that wait
        // (readChanges), so an old entry's change may be gone.
        const state = !change
          ? ""
          : change.state === "dropped"
            ? ` <span class="dim">dropped: memory.md changed before your answer</span>`
            : change.state !== "asks"
              ? ` <span class="dim">${change.state}</span>`
              : "";
        // No approver decides a tidy (D75): it says why it asks you.
        if (change?.tidy)
          return `<b>Asks to tidy <code>${esc(entry.file)}</code>:</b> ${esc(entry.reason)} Why it asks: ${esc(change.tidy.why)}${change.tidy.flagged.length ? ` Flagged: ${change.tidy.flagged.map((l) => `<code>${esc(l)}</code>`).join(", ")}` : ""}${state}`;
        const approver = !change
          ? ""
          : change.approver
            ? ` The approver (${esc(change.approver.model)}) said ${change.approver.yes ? "yes" : "no"}: ${esc(change.approver.reason)}`
            : " No approver answered.";
        return `<b>Asks to change <code>${esc(entry.file)}</code>:</b> ${esc(entry.reason)}${approver}${state}`;
      }
      case "unknown":
        return `<b class="bad">Unknown outcome</b> of <code>${esc(entry.command.join(" "))}</code> in run ${entry.run}: a crash cut it. Check whether it happened.`;
      case "loose":
        return `Runs ${entry.runs.join(", ")} ended quiet in a row: the gate lets too much through.`;
      case "forgot":
        return `Forgot the agents of runs ${entry.runs.join(", ")}.`;
    }
  }

  /**
   * Tells the server that Robert read the shown routines' new entries,
   * while the view shows: in a tab that shows, and on a phone, where only
   * the active window shows, in that window.
   */
  function markRead(shown: RoutineView[]): void {
    if (document.visibilityState !== "visible") return;
    if (narrow.matches && !inActiveWindow(root)) return;
    for (const view of shown) {
      const newest = Math.max(
        0,
        ...view.log.filter((e) => isNew(e, view)).map((e) => e.at),
      );
      const read = `${routineKey(view)} ${newest}`;
      if (!newest || sent.has(read)) continue;
      sent.add(read);
      void routineAction(view, "read", { until: newest }, "", signal);
    }
  }

  // -----------------------------------------------------------------------
  // Keys

  const selectedLine = (): Extract<LogLine, { kind: "entry" }> | undefined => {
    const key = selectedItem()?.key;
    for (const day of logBook(scoped(), narrow.matches))
      for (const line of day.lines)
        if (line.key === key && line.kind === "entry") return line;
    return undefined;
  };

  function openRun(line = selectedLine()): void {
    const found =
      line?.entry.kind === "run"
        ? agentOf(line.view, line.entry.run)
        : undefined;
    if (!found) {
      echo("No run with an agent selected", false, signal);
      return;
    }
    go(
      root,
      found.agent
        ? conversationAddress(found.label, found.id)
        : closedAddress(found.label, found.id),
    );
  }

  function answer(line = selectedLine()): void {
    const all = line ? answers(line) : [];
    if (!all.length) {
      echo("Nothing to answer here", false, signal);
      return;
    }
    openPalette(
      all.map((c) => ({ label: c.label, run: c.send })),
      "Answer",
      { signal },
    );
  }

  function wrong(line = selectedLine()): void {
    if (line?.entry.kind !== "run" || line.entry.verdict !== "done") {
      echo("No result selected", false, signal);
      return;
    }
    askCorrection(line.view, line.entry.run, signal);
  }

  async function undo(line = selectedLine()): Promise<void> {
    if (line?.entry.kind !== "change") {
      echo("No change selected", false, signal);
      return;
    }
    const { view, entry } = line;
    const yes = await askConfirm(
      {
        question: `Undo the change of ${view.name}?`,
        title: `${entry.files.join(", ")}, commit ${entry.commit}`,
        detail:
          "ama commits the change's reverse in the routine's folder, and the log book shows it.",
        yes: "Undo",
      },
      signal,
    );
    if (yes)
      await routineAction(
        view,
        "undo",
        { commit: entry.commit },
        `Undid ${entry.commit} of ${view.name}`,
        signal,
      );
  }

  /** The fetches of diffs that wait for one of the DIFF_FETCHES that may run at once. */
  const waitingFetches: (() => Promise<unknown>)[] = [];
  let fetching = 0;
  function startFetches(): void {
    while (fetching < DIFF_FETCHES) {
      const next = waitingFetches.shift();
      if (!next) return;
      fetching++;
      void next().finally(() => {
        fetching--;
        startFetches();
      });
    }
  }

  /**
   * Fetches the diff of `commit` once, and renders when it comes. While
   * the entry `entry` is still selected then, it scrolls into view as a
   * move's does.
   */
  function readDiff(view: RoutineView, commit: string, entry?: string): void {
    const key = `${routineKey(view)} ${commit}`;
    const got = diffs.get(key);
    if (got && !("error" in got)) return;
    diffs.set(key, { reading: true });
    const url = `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/diff?commit=${encodeURIComponent(commit)}`;
    // getJson gives no reply for a body that is no JSON, or one cut off
    // as the view ended, and the entry then says so; a failed fetch says
    // why. The next show asks again.
    waitingFetches.push(() =>
      getJson<{ diff: string } | undefined>(url, signal)
        .then(
          (reply) =>
            diffs.set(
              key,
              typeof reply?.diff === "string"
                ? { diff: reply.diff }
                : { error: "the reply held no diff" },
            ),
          (err) => diffs.set(key, { error: errorMessage(err) }),
        )
        .finally(() => {
          if (signal.aborted) return;
          render();
          if (entry !== undefined && selectedItem()?.key === entry) reveal();
        }),
    );
    startFetches();
  }

  /**
   * Gives each entry whose text overflows its 6 lines "more…", and each
   * opened one "less". It measures, so a log book that is not shown gets
   * its buttons at its next render.
   */
  function markLong(): void {
    const long = [...rows.querySelectorAll<HTMLElement>(".entry .body")].filter(
      (body) =>
        body.classList.contains("open") ||
        body.scrollHeight > body.clientHeight + 1,
    );
    for (const body of long) {
      const open = body.classList.contains("open");
      body.classList.toggle("clipped", !open);
      body.insertAdjacentHTML(
        "afterend",
        `<button type="button" class="seg more" data-act="more" title="${open ? "Show the first lines only" : "Show the whole text"} (TAB)">${open ? "less" : "more…"}</button>`,
      );
    }
  }

  /** Whether the entry's text is longer than its 6 lines (markLong). */
  function isLong(line: LogLine): boolean {
    return !!rows.querySelector(
      `.entry[data-key="${CSS.escape(line.key)}"] [data-act="more"]`,
    );
  }

  /** Shows the entry's whole text, or its first lines again. */
  function toggleLong(line: LogLine): void {
    if (!opened.delete(line.key)) opened.add(line.key);
    render();
    // Also a fold, which may leave the entry above the view.
    reveal();
  }

  /** Shows the entry's diff, fetched once, or folds it. */
  function toggleDiff(line: LogLine): void {
    const diff = diffOf(line);
    if (!diff) return;
    const shows = !diffShows(line);
    folds.set(line.key, shows);
    if (shows && line.kind === "entry" && "commit" in diff)
      readDiff(line.view, diff.commit, line.key);
    render();
    // Also a fold, which may leave the entry above the view.
    reveal();
  }

  /** Shows every shown entry's diff, or folds them all when all show. */
  function toggleDiffs(): void {
    const lines = shownDays()
      .flatMap((day) => day.lines)
      .filter((line) => diffOf(line));
    const shows = !lines.every(diffShows);
    for (const line of lines) {
      folds.set(line.key, shows);
      const diff = diffOf(line);
      if (shows && line.kind === "entry" && diff && "commit" in diff)
        readDiff(line.view, diff.commit);
    }
    render();
    reveal();
  }

  const screen = () =>
    root.clientHeight -
    (root.querySelector<HTMLElement>(".top")?.offsetHeight ?? 0);
  /**
   * Scrolls the selected entry into view after a move, between the head
   * and the echo area's room at the bottom (padUnderHead, routines.css): all
   * of it, or the top of one taller than that. After a click, `tall` false,
   * one taller stays where it is, so that a click in a long diff keeps the
   * lines under the pointer.
   */
  function reveal(tall = true): void {
    const entry = root.querySelector<HTMLElement>("#rows .entry.selected");
    if (!entry) return;
    const padding = getComputedStyle(root);
    const room =
      root.clientHeight -
      Number.parseFloat(padding.scrollPaddingTop) -
      Number.parseFloat(padding.scrollPaddingBottom);
    if (entry.offsetHeight <= room) entry.scrollIntoView({ block: "nearest" });
    else if (tall) entry.scrollIntoView({ block: "start" });
  }

  /** Switches the log book between the followed routine and all routines. */
  function switchAll(): void {
    kept.switched = !kept.switched;
    // The other scope starts at its top, as another routine's does (follow).
    select(undefined);
    root.scrollTop = 0;
    render();
    part.keep();
  }

  const filterBox = find("filter") as HTMLInputElement;
  filterBox.value = kept.filter;
  /** Narrows the entries to those that hold the filter's words, at once. */
  function setFilter(text: string): void {
    kept.filter = text;
    render();
    // The selection may have moved off an entry that the filter hid.
    reveal();
    part.keep();
  }

  const RUN: Run<typeof ROUTINES_LOG> = {
    "next-row": (arg) => {
      moveSelection("next-row", arg);
      reveal();
    },
    "previous-row": (arg) => {
      moveSelection("previous-row", arg);
      reveal();
    },
    // The top also shows the first day's heading.
    "first-row": () => {
      moveSelection("first-row");
      root.scrollTop = 0;
    },
    "last-row": () => {
      moveSelection("last-row");
      reveal();
    },
    "page-down": (arg) => {
      const n = checkedCount(arg);
      if (n) root.scrollTop += n * screen();
    },
    "page-up": (arg) => {
      const n = checkedCount(arg);
      if (n) root.scrollTop -= n * screen();
    },
    recenter: () => recenter(),
    // RET on an entry with a diff does what TAB does.
    "open-run": () => {
      const line = selectedLine();
      if (line && diffOf(line)) toggleDiff(line);
      else openRun(line);
    },
    "toggle-fold": () => {
      const line = selectedLine();
      if (line && diffOf(line)) toggleDiff(line);
      else if (line && isLong(line)) toggleLong(line);
      else
        echo("Only an entry with a diff or a long text folds", false, signal);
    },
    "toggle-fold-all": () => toggleDiffs(),
    "answer-entry": () => answer(),
    "wrong-result": () => wrong(),
    "undo-change": () => void undo(),
    search: () => filterBox.select(),
    "toggle-all-routines": switchAll,
    "toggle-log-book": () => {
      if (part.overview) part.onToggleLog();
      else echo("Only the Routines overview toggles panes", false, signal);
    },
    "toggle-timeline": () => {
      if (part.overview) part.onToggleTimeline();
      else
        echo("Only the Routines overview has the timeline pane", false, signal);
    },
    "show-timeline": () => go(root, "/routines/timeline"),
    reload: () => void reloadRoutines(signal),
    // As the page's own q: from an opened routine to the Ledger.
    quit: () => runPageCommand(part.main, "quit"),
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
      table: ROUTINES_LOG,
      place,
      run: RUN,
      items: "#rows .entry[data-key]",
      hasKeys: part.hasKeys,
      stepPart: part.stepPart,
      checked: (name) =>
        part.overview &&
        (name === "toggle-log-book" || name === "toggle-timeline")
          ? part.paneChecked(name)
          : undefined,
      // onSelect runs before the selection changes.
      onSelect: () => queueMicrotask(part.keep),
    },
    signal,
  );
  bindKeys(savedKeys("routines-log"), savedKeys("palette"));

  rows.addEventListener(
    "click",
    (e) => {
      const target = e.target as Element;
      const row = target.closest<HTMLElement>(".entry");
      if (!row?.dataset.key) return;
      select(row.dataset.key);
      reveal(!target.closest(".diff"));
      part.keep();
      const line = selectedLine();
      const button = target.closest<HTMLElement>("button");
      if (!line || !button) return;
      if (button.dataset.answer !== undefined)
        answers(line)[Number(button.dataset.answer)]?.send();
      else if (button.dataset.act === "open-run") openRun(line);
      else if (button.dataset.act === "wrong-result") wrong(line);
      else if (button.dataset.act === "undo-change") void undo(line);
      else if (button.dataset.act === "more") toggleLong(line);
    },
    { signal },
  );

  filterBox.addEventListener("input", () => setFilter(filterBox.value), {
    signal,
  });
  find("clear-filter").addEventListener(
    "click",
    () => {
      filterBox.value = "";
      setFilter("");
    },
    { signal },
  );
  find("scope").addEventListener("click", switchAll, { signal });
  root
    .querySelector("#hide-log")
    ?.addEventListener("click", () => part.onToggleLog(), { signal });

  // A click on an entry's fold mark, after the click above selected it.
  rows.addEventListener(
    "click",
    (e) => {
      const key = (e.target as Element)
        .closest(".fold")
        ?.closest<HTMLElement>(".entry")?.dataset.key;
      const line = key === undefined ? undefined : selectedLine();
      if (line?.key === key && line) toggleDiff(line);
    },
    { signal },
  );

  // The frame keeps only the place of the page's own part, so the log book
  // keeps its scroll in the window's memory once a scroll ends.
  root.addEventListener("scrollend", () => part.keep(), { signal });

  render();
  showCommandKeys();
  return {
    follow(key) {
      if (key === followed) return;
      // Another routine's log book starts at its top.
      followed = key;
      // While it shows all routines, the log book only notes the routine.
      if (showsAll()) return;
      select(undefined);
      root.scrollTop = 0;
      render();
      part.keep();
    },
    changed(change) {
      if (change?.type === "routines" || change?.type === "agents") render();
      if (change?.type === "config")
        bindKeys(
          change.config.keys["routines-log"],
          change.config.keys.palette,
        );
    },
    activated: render,
    switchAll,
  };
}
