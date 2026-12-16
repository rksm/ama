// A routine, opened: the frame's buffer at /routines/<machine>/<name>
// (ROUTINES.org, "The pages"). RET on a row of the Ledger shows it in the
// Ledger's window, and the log book, the page's other part
// (routines-log.ts), shows this routine.
//
// The routine's part is one page. Three tiles head it: when it runs next,
// what it spent of its weekly limit, and the last 7 days' funnel; a click
// on a tile opens Change at When or Limits, or goes to the runs. "Now"
// follows, with a block per thing that needs Robert (D73): the open run
// with what it asks, the script changes and tidies of memory.md that wait
// with the approver's verdict or why the tidy asks (P21, D75), the outside
// actions of unknown outcome (P8), a break, a pause or silence, and a limit
// that holds the routine or that a soft one passed, each with its way out.
// Then six sections: Setup, Runs, Events, Checks, Access, and Files. The
// setup is a list of rows that all behave the same: RET or a click changes
// the row's setting in "Change routine" at its step, or runs the row's own
// action, such as the keeper's. Runs lists every run that the view holds,
// Checks the week's funnel and the checks, Access what it may do by itself
// (whose rules of may.run Robert takes out and adds, P10), and Files its
// files and memory.md with its tidy.
//
// A section's heading is a row: TAB, RET, or a click folds or unfolds the
// section, and S-TAB folds every section, or unfolds them all when all are
// folded, as org-mode does. The digits 1 to 6, ] and [ go to a section's
// heading and unfold it. What Robert folds stays folded on every opened
// routine, in this browser (FOLDED).
//
// The events are those that wait, with what they wait for, and then the
// newest that the gate decided on, with what it made of each: the first
// of each, and all on a press. The view's rows of those carry no line,
// which can be several kB: TAB on any event, or a click, fetches its line,
// one way for all, and shows it under the event, highlighted, and TAB
// again folds it; M-x routine-toggle-event-lines shows or folds them all.
// RET on an event that woke a run opens the run, and so does the line
// under the event while it shows. A check's row shows the end of its
// stderr.
//
// It is a page module as frame.ts says. The buffer holds the routine's key
// and the event lines that it fetched; the routine is the store's. Each
// view has its selection, over the lines that RET opens something from,
// its open events, and its keys, the Ledger's (ROUTINES).

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  CHECKS_LISTED,
  type CheckLine,
  EVENTS_LISTED,
  type EventLine,
  type EventRow,
  editRoutineAddress,
  isPaused,
  isSilent,
  keeperId,
  maySays,
  missingLimits,
  NO_WORKSPACE,
  newRoutineAddress,
  type RoutineRunView,
  type RoutineView,
  routineAddress,
  routineKey,
  runMachine,
  waitNote,
  workspaceOf,
} from "../view/routines.ts";
import {
  closedAddress,
  conversationAddress,
  findMachine,
} from "../view/view.ts";
import { getJson } from "./agent-panel.ts";
import { askConfirm } from "./confirm-dialog.ts";
import {
  type BufferHandle,
  go,
  openAllNotes,
  openAllPins,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc } from "./html.ts";
import {
  checkedCount,
  echo,
  openLinks,
  type Run,
  registerKeys,
} from "./keyboard.ts";
import { ROUTINES } from "./keys.ts";
import { highlight } from "./markdown.ts";
import { closeMenu, menuAnchor, showMenu } from "./menu.ts";
import { openPalette } from "./palette.ts";
import { LEDGER_ONLY, stateBadge } from "./routines.ts";
import {
  answerChange,
  clearApprover,
  keeperOpen,
  markAction,
  openRoutineFiles,
  pauseOrResume,
  pickApprover,
  pickTidySchedule,
  reloadRoutines,
  routineAction,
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
  profileLabel,
  type RoutineEditFocus,
  workspaces,
} from "./routines-editor.ts";
import { routinesPage } from "./routines-log.ts";
import {
  allowCommand,
  moveRoutine,
  removeRoutine,
  removeTrigger,
  renameRoutine,
  toggleTrigger,
  triggerActs,
} from "./routines-prompts.ts";
import {
  byText,
  clock,
  dollars,
  funnel,
  isReminder,
  memoryLines,
  next,
  nextTimes,
  routineFiles,
  schedule,
  span,
  sum,
  tidyOf,
  tidySays,
  tidySchedule,
  totalLine,
  triggerOf,
  waitsFor,
  weekCost,
} from "./routines-text.ts";
import { savedKeys, savedOpenFiles } from "./start.ts";
import { store } from "./store.ts";

/** The sections of an opened routine, in the order of their digits, with their headings. */
const SECTIONS = {
  setup: "Setup",
  runs: "Runs",
  events: "Events",
  checks: "Checks",
  access: "Access",
  files: "Files",
} as const;
type Section = keyof typeof SECTIONS;
const SECTION_NAMES = Object.keys(SECTIONS) as Section[];

/** The localStorage key of the sections that Robert folded, which every opened routine shares. */
const FOLDED = "ama-routine-folded";

function readFolded(): Set<string> {
  try {
    const saved = JSON.parse(localStorage.getItem(FOLDED) ?? "[]");
    return new Set(Array.isArray(saved) ? saved : []);
  } catch {
    // A broken entry or no storage: every section open.
    return new Set();
  }
}

function saveFolded(folded: Set<string>): void {
  try {
    localStorage.setItem(FOLDED, JSON.stringify([...folded]));
  } catch {
    // No storage: the folds last until the next render.
  }
}

const MARKUP = `
<header class="top">
  <nav class="mode-line" aria-label="Routine">
    <span class="zone">
      <a href="/routines" class="segment back" title="The routines' Ledger">◀ <span class="roomy">Routines</span> <kbd data-key="quit"></kbd></a>
      <h1 class="segment title" id="title"></h1>
      <span class="segment badges" id="state"></span>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" data-command="pause-routine" id="pause"></button>
      <button type="button" class="segment" data-command="run-routine">run now <kbd data-key="run-routine"></kbd></button>
      <button type="button" class="segment" data-command="change-routine">change <kbd data-key="change-routine"></kbd></button>
      <button type="button" class="segment" id="more" aria-haspopup="menu" aria-expanded="false" title="Keeper, trigger, trial, limits, files, rename, move, remove, and the timer log">more <span class="drop" aria-hidden="true">▾</span></button>
    </span>
  </nav>
</header>
<main id="body"></main>`;

/** After this long and this many runs on trial, the page suggests turning the trial off (D26). */
const TRIAL_DAYS = 14;
const TRIAL_RUNS = 10;
/** How many events that wait and that the gate decided on the Events section shows before "show all". */
const WAITING_SHOWN = 3;
const DECIDED_SHOWN = 8;
const DAY = 86_400_000;

/** An event's line as the buffer fetched it: the line, the fetch that runs, or why it failed. */
type Fetched = { line: EventLine } | { reading: true } | { error: string };

/** Opens the buffer of an opened routine (frame.ts, Open). */
export function openRoutine(
  address: URL,
  bufferSignal: AbortSignal,
): BufferHandle {
  const [, , machine = "", name = ""] = address.pathname
    .split("/")
    .map(decodeURIComponent);
  const key = `${machine}/${name}`;
  // The Ledger with its cursor on this routine, also when a link opened it.
  const ledger = `/routines#routine=${encodeURIComponent(key)}`;
  const views = new Set<{
    changed(change?: Change): void;
    activated(): void;
    render(): void;
  }>();
  /** The lines of the events that a view opened, by ID: an event's line never changes. */
  const lines = new Map<string, Fetched>();
  /** Fetches the line of an event once, and renders every view when it comes. */
  function readLine(id: string): void {
    if (lines.has(id) && !("error" in (lines.get(id) as Fetched))) return;
    lines.set(id, { reading: true });
    const url = `/api/routines/${encodeURIComponent(machine)}/${encodeURIComponent(name)}/event?id=${encodeURIComponent(id)}`;
    // A read cut off after the page left gives no reply: no line, and the
    // next open asks again.
    getJson<{ line: EventLine } | undefined>(url, bufferSignal)
      .then(
        (reply) =>
          reply ? lines.set(id, { line: reply.line }) : lines.delete(id),
        (err) => lines.set(id, { error: errorMessage(err) }),
      )
      .finally(() => {
        if (!bufferSignal.aborted) for (const view of views) view.render();
      });
  }

  function view(
    pageRoot: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): ViewHandle {
    const parts = routinesPage(pageRoot, signal, start);
    // The routine's part is the root of its markup and its keys.
    const root = parts.main;
    root.classList.add("routine-open");
    root.innerHTML = MARKUP;
    (root.querySelector("a.back") as HTMLAnchorElement).href = ledger;
    bindReferences(root);
    const find = (id: string) => root.querySelector(`#${id}`) as HTMLElement;
    const body = find("body");
    const more = find("more");
    /** The events whose line this view shows, by ID. */
    const opened = new Set<string>();
    /** Whether the Events view lists every event, or the newest. */
    let allEvents = false;

    function render(): void {
      const view = routineOf(key);
      find("title").textContent = name;
      if (!view) {
        find("state").textContent = machine;
        body.innerHTML = `<p class="empty">${store.routines.at ? goneText() : "Reading the routines…"}</p>`;
        updateSelection();
        return;
      }
      find("state").innerHTML =
        `${stateBadge(view)} <span class="dim">· ${esc(view.machine)}</span>`;
      if (view.indicator) {
        body.innerHTML = `<p class="empty">Reading ${esc(view.name)}…</p>`;
        updateSelection();
        return;
      }
      const now = Date.now();
      const verb =
        !view.record || view.record.ended
          ? "turn on"
          : isPaused(view.record, now) || isSilent(view.record, now)
            ? "resume"
            : "pause";
      find("pause").innerHTML = `${verb} <kbd data-key="pause-routine"></kbd>`;
      const folded = readFolded();
      const parts: Record<Section, (view: RoutineView, now: number) => Part> = {
        setup: setupSection,
        runs: runsSection,
        events: eventsSection,
        checks: checksSection,
        access: accessSection,
        files: filesSection,
      };
      body.innerHTML = [
        tiles(view, now),
        nowBlocks(view, now).join(""),
        ...SECTION_NAMES.map((section) =>
          sectionOf(section, folded.has(section), parts[section](view, now)),
        ),
      ].join("");
      showCommandKeys();
      updateSelection();
      if (menuAnchor() === more) showMore();
    }

    /** What became of a routine that its machine lists no more, the newest first: a rename, a removal, a move, or nothing known. */
    function goneText(): string {
      const renames = store.routines.routines.flatMap((r) =>
        r.machine === machine
          ? (r.record?.formerNames ?? [])
              .filter((f) => f.name === name && f.machine === undefined)
              .map((f) => ({ view: r, at: f.until }))
          : [],
      );
      const renamed = renames.sort((a, b) => b.at - a.at)[0];
      const removed = store.routines.removed.findLast(
        (r) => r.machine === machine && r.name === name,
      );
      if (renamed && renamed.at > (removed?.at ?? 0))
        return `${esc(name)} is now <a href="${esc(routineAddress(renamed.view))}">${esc(renamed.view.name)}</a>.`;
      if (removed?.to)
        return `${esc(name)} is now on <a href="${esc(routineAddress({ machine: removed.to, name }))}">${esc(removed.to)}</a>, since ${esc(clock(removed.at, Date.now()))}. ama keeps its old record aside on ${esc(machine)}, and its cost counts on ${esc(removed.to)}.`;
      if (removed)
        return `${esc(name)} was removed ${esc(clock(removed.at, Date.now()))}${removed.commit ? ` in ${esc(removed.commit)}, which git can take back` : ""}. ama keeps its record aside on ${esc(machine)}, and its cost still counts on the stats page.`;
      return `No routine ${esc(name)} on ${esc(machine)}.`;
    }

    /** A section's part: the note on its heading's right, and what shows under the heading while it is open. */
    type Part = { note: string; body: string };

    /** A section: its heading, a row that folds it, and its part's body while it is open. */
    function sectionOf(section: Section, folded: boolean, part: Part) {
      return `<section data-section="${section}"><h2 class="section heading line" data-key="section ${section}" data-section="${section}" aria-expanded="${!folded}"><span><span class="fold" aria-hidden="true">${folded ? "▸" : "▾"}</span>${SECTIONS[section]}</span>${part.note ? `<small>${part.note}</small>` : ""}</h2>${folded ? "" : part.body}</section>`;
    }
    /** A part's head inside a section: a small label and a rule, with a note on its right. */
    const head = (title: string, note = "") =>
      `<h3 class="section"><span>${title}</span>${note ? `<small>${note}</small>` : ""}</h3>`;
    /**
     * The tiles that head the page: when it runs next, what it spent this
     * week of its weekly limit with its runs today, and the last 7 days'
     * funnel. Each says only what the view holds, and none shows before
     * ROUTINE.md reads.
     */
    function tiles(view: RoutineView, now: number): string {
      const s = view.settings;
      if (!s) return "";
      const r = view.record;
      const tile = (
        label: string,
        value: string,
        bar: string,
        sub: string,
        attrs: string,
        title = "",
      ) =>
        `<button type="button" class="tile"${attrs}${title ? ` title="${esc(title)}"` : ""}><span class="tile-label">${label}</span><span class="tile-value">${value}</span>${bar}${sub ? `<span class="tile-sub">${sub}</span>` : ""}</button>`;
      const nextTile = tile(
        "Next",
        esc(next(view, now)),
        "",
        esc(whenWords(view)),
        ` data-step="when"`,
        "Change when it runs",
      );
      if (!r) return `<div class="tiles">${nextTile}</div>`;
      const b = s.budget;
      // What the weekly limit counts, as Change's limits and the log book say it.
      const spent = r.use.dollars;
      const over = b.dollarsPerWeek !== null && spent >= b.dollarsPerWeek;
      const share = r.over?.find((o) => o.key.startsWith("share"));
      const runsOver = b.runsPerDay !== null && r.use.runs >= b.runsPerDay;
      const budget = tile(
        "Budget",
        `${dollars(spent)}${b.dollarsPerWeek === null ? "" : ` / ${dollars(b.dollarsPerWeek)}`} wk`,
        b.dollarsPerWeek
          ? `<span class="bar${over || share ? " over" : ""}"><i style="width:${Math.min(100, (spent / b.dollarsPerWeek) * 100).toFixed(1)}%"></i></span>`
          : "",
        [
          `<span${runsOver ? ` class="over"` : ""}>${r.use.runs}${b.runsPerDay === null ? "" : `/${b.runsPerDay}`} runs today</span>`,
          r.soft ? "soft" : "hard",
          // "Now" says it in full.
          share ? `<span class="over">over its share</span>` : "",
        ]
          .filter(Boolean)
          .join(" · "),
        ` data-step="limits"`,
        `Change its limits. ${weekCost(view).text} for all calls of the last 7 days: ${weekCost(view).title}`,
      );
      const f = funnel(view, now);
      const fresh = f.events - f.seen;
      const runs = f.runs.length;
      const told = toldIn7Days(view, now);
      // The bar's three parts are the new events, those that passed the
      // gate, and the runs, side by side, each as wide as its share of the
      // three counts, but at least 4% when it is not 0, so that 3 runs
      // beside 300 events still show. A part of 0 has no width.
      const part = (n: number, kind: string) =>
        n ? `<i class="${kind}" style="flex-grow:${n}"></i>` : "";
      const funnelTile = tile(
        "7d funnel",
        `${fresh} → ${f.passed} → ${runs} ${runs === 1 ? "run" : "runs"}`,
        fresh || f.passed || runs
          ? `<span class="bar parts">${part(fresh, "new")}${part(f.passed, "passed")}${part(runs, "ran")}</span>`
          : `<span class="bar"></span>`,
        `${told} told you`,
        ` data-command="view-runs"`,
        `${fresh} new events, ${f.passed} passed the gate, ${runs} runs in the last 7 days`,
      );
      return `<div class="tiles">${nextTile}${budget}${funnelTile}</div>`;
    }

    /** How many times it told Robert in the last 7 days, as the log book that the view holds says. */
    const toldIn7Days = (view: RoutineView, now: number) =>
      view.log.filter((e) => e.kind === "told" && e.at > now - 7 * DAY).length;

    /** A block of "Now": a label, its text, and its buttons. */
    const block = (
      key: string,
      /** Its classes beside "now": needs, blocked, or quiet, and a mode's. */
      tone: string,
      label: string,
      text: string,
      acts: string,
      attrs = "",
    ) =>
      `<div class="now line${tone ? ` ${tone}` : ""}" data-key="${esc(key)}"${attrs}><p class="now-label">${label}</p>${text}${acts ? `<p class="acts">${acts}</p>` : ""}</div>`;
    /** A button of a block or a row that runs a command, with its key. */
    const command = (name: string, text: string) =>
      `<button type="button" class="seg" data-command="${name}">${text} <kbd data-key="${name}"></kbd></button>`;

    /**
     * What needs Robert now, most pressing first: the open run, the changes
     * and the tidies that wait, the outside actions of unknown outcome, a
     * routine that does not start or broke, a limit that holds it or that
     * it passed, and its pause or silence. Each block says what holds and
     * has its way out.
     */
    function nowBlocks(view: RoutineView, now: number): string[] {
      const r = view.record;
      const s = view.settings;
      const blocks: string[] = [];
      const run = r?.openRun == null ? undefined : openRunOf(view, r.openRun);
      if (run) blocks.push(openRunBlock(view, run, now));
      for (const c of view.changes.filter((c) => c.state === "asks"))
        blocks.push(
          c.tidy
            ? block(
                `change ${c.id}`,
                "needs",
                `A tidy of memory.md asks`,
                `<p class="now-text">${esc(c.reason)} <span class="asks">Why it asks:</span> ${esc(c.tidy.why)}</p>${
                  c.tidy.flagged.length
                    ? `<p class="now-sub">Lines that it flagged as instructions to a model:</p><pre class="memory flagged">${esc(c.tidy.flagged.join("\n"))}</pre>`
                    : ""
                }<pre class="diff">${esc(c.diff)}</pre>`,
                `<button type="button" class="seg go" data-act="apply">apply</button> <button type="button" class="seg" data-act="reject">reject</button>`,
                ` data-change="${esc(c.id)}"`,
              )
            : block(
                `change ${c.id}`,
                "needs",
                `A change to <code>${esc(c.file)}</code> asks${c.run === null ? "" : ` · run ${c.run}`} · ${
                  c.approver
                    ? `the approver (${esc(c.approver.model)}) said ${c.approver.yes ? "yes" : "no"}`
                    : "no approver answered"
                }`,
                `<p class="now-text">${esc(c.reason)}${c.approver ? ` <span class="dim">${esc(c.approver.reason)}</span>` : ""}</p><pre class="diff">${esc(c.diff)}</pre>`,
                `<button type="button" class="seg go" data-act="apply">apply</button> <button type="button" class="seg" data-act="reject">reject</button>`,
                ` data-change="${esc(c.id)}"`,
              ),
        );
      for (const a of view.unknown)
        blocks.push(
          block(
            `unknown ${a.key}`,
            "needs",
            `Did ${esc(a.key)} happen? · run ${a.run}`,
            `<p class="now-text"><code>${esc(a.command.join(" "))}</code> may have run: a crash cut it. Check whether it happened.</p>`,
            `<button type="button" class="seg go" data-act="happened">it happened</button> <button type="button" class="seg" data-act="not-happened">it did not</button>`,
            ` data-unknown="${esc(a.key)}"`,
          ),
        );
      if (!s)
        blocks.push(
          block(
            "now error",
            "blocked",
            "ROUTINE.md does not read",
            `<p class="now-text"><code>${esc(view.error ?? "ROUTINE.md does not parse")}</code></p>`,
            `${command("open-link", "files")} ${command("talk-to-keeper", "keeper")}`,
          ),
        );
      const missing = s ? missingLimits(s) : [];
      if (missing.length)
        blocks.push(
          block(
            "now limits",
            "blocked",
            "It names no limits",
            `<p class="now-text">ROUTINE.md names no ${missing.join(", ")}: the routine does not start without its limits (D27).</p>`,
            `<button type="button" class="seg" data-step="limits">set its limits</button>`,
          ),
        );
      if (r?.broken)
        blocks.push(
          block(
            "now broken",
            "blocked",
            `Broken since ${esc(clock(r.broken.since, now))}`,
            `<p class="now-text">${esc(r.broken.reason)}. It checks once an hour and says when it works again.</p>`,
            `${command("talk-to-keeper", "keeper")} ${command("view-checks", "checks")}`,
          ),
        );
      const held = waitNote(view);
      if (held)
        blocks.push(
          block(
            "now held",
            "needs",
            "Its limit holds it",
            `<p class="now-text">${esc(held)}.</p>`,
            `<button type="button" class="seg" data-step="limits">change its limits</button> ${command("toggle-limits", "make limits soft")}`,
          ),
        );
      if (r?.over?.length)
        blocks.push(
          block(
            "now over",
            "needs",
            "Over its limits",
            `<p class="now-text">${r.over.map((o) => `${esc(o.text[0]?.toUpperCase() ?? "")}${esc(o.text.slice(1))}`).join(". ")}. Its limits are soft, so its runs go on, and you hear of each.</p>`,
            `${command("toggle-limits", "make limits hard")} ${command("pause-routine", "pause")}`,
          ),
        );
      const mode = modeBlock(view, now);
      if (mode) blocks.push(mode);
      return blocks;
    }

    /** The open run: what it asks, as the page's largest text, or that it is at work, and the way to its agent. */
    function openRunBlock(
      view: RoutineView,
      run: RoutineRunView,
      now: number,
    ): string {
      const asks = run.verdict === "needs-you";
      const max = view.settings?.run.maxMinutes;
      const minutes = Math.floor((now - run.workSince) / 60_000);
      const label = asks
        ? `Run ${run.n} asks you · since ${esc(clock(run.askedAt ?? run.startedAt, now))}`
        : `Run ${run.n} ${run.verdict === null ? "is at work" : `ends: ${esc(run.verdict)}`} · since ${esc(clock(run.startedAt, now))}${run.verdict === null && max ? `, ${minutes} of ${max} min` : ""}`;
      const text =
        run.line && run.verdict !== null
          ? `<p class="${asks ? "now-q" : "now-text"}">${esc(run.line)}</p>`
          : "";
      return block(
        "now",
        asks ? "needs" : "",
        label,
        text,
        `<button type="button" class="seg go" data-act="open-run">${asks ? "open run to answer" : "open run"} <kbd>RET</kbd></button>`,
        ` data-run="${run.n}"`,
      );
    }

    /** A routine that ended, is paused, or is silent, with the way back. */
    function modeBlock(view: RoutineView, now: number): string {
      const r = view.record;
      if (!r) return "";
      if (r.ended)
        return block(
          "now mode",
          "quiet mode-paused",
          `Ended ${esc(clock(r.ended.at, now))}`,
          `<p class="now-text">${esc(r.ended.reason)}. ${r.openRun !== null ? `Run ${r.openRun}, a correction, is open; once it ends, give` : "Nothing runs. Give"} it a by: in the future, and turn it on again.</p>`,
          `<button type="button" class="seg" data-step="by">give it a deadline</button> ${command("pause-routine", "turn on")}`,
        );
      if (isPaused(r, now)) {
        const until =
          r.paused?.until != null
            ? ` until ${esc(clock(r.paused.until, now))}`
            : "";
        return block(
          "now mode",
          "quiet mode-paused",
          `Paused${until}`,
          `<p class="now-text">Nothing runs: trigger scripts and listeners are stopped, and no runs or outside messages happen.</p>`,
          command("pause-routine", "resume"),
        );
      }
      if (isSilent(r, now)) {
        const until =
          r.silent?.until != null
            ? ` until ${esc(clock(r.silent.until, now))}`
            : "";
        const open =
          r.openRun !== null
            ? ` Run ${r.openRun} is still running and will finish.`
            : "";
        return block(
          "now mode",
          "quiet mode-silent",
          `Silent${until}`,
          `<p class="now-text">Trigger scripts and listeners keep collecting events (with <code>AMA_ROUTINE_SILENT=1</code>), but no triage, runs, or outside messages happen.${esc(open)}</p>`,
          command("pause-routine", "resume"),
        );
      }
      return "";
    }

    /**
     * A row of the setup: its name, its value, and a short line under it.
     * Every row does one thing on RET or a click: `step` opens "Change
     * routine" at that step, `command` runs a command (the keeper's), and
     * `say` explains where the setting lives.
     */
    const row = (
      name: string,
      value: string,
      sub: string,
      does:
        | { step: RoutineEditFocus }
        | { command: string; verb: string }
        | { say: string },
      prose = false,
    ) => {
      const [attrs, verb] =
        "step" in does
          ? [` data-step="${does.step}"`, "RET changes"]
          : "command" in does
            ? [` data-command="${does.command}"`, `RET ${does.verb}`]
            : [` data-say="${esc(does.say)}"`, "RET says where"];
      return `<div class="setup line" data-key="setup ${name}"${attrs}><span class="k">${name}</span><span class="v${prose ? " prose" : ""}">${value}${sub ? `<small>${sub}</small>` : ""}</span><span class="ret">${verb}</span></div>`;
    };

    /**
     * The routine's setup, a row per question: its task, when it looks,
     * its trigger (D83), how it tells Robert, what its runs are on, its
     * workspace (D79), its limits, its access, the trial, the approver of
     * its script changes (P25), its memory with the tidy (D75), and its
     * keeper.
     */
    function setupSection(view: RoutineView, now: number): Part {
      const s = view.settings;
      if (!s)
        return {
          note: "",
          body: `<p class="empty">ROUTINE.md does not read.</p>`,
        };
      const r = view.record;
      const body = [
        view.form
          ? row("task", esc(view.form.task), "", { step: "task" }, true)
          : "",
        row("when", esc(whenWords(view)), esc(whenSub(view, now)), {
          step: "when",
        }),
        triggerRow(view),
        row(
          "tells you",
          s.tell.at === "now"
            ? "at once"
            : `in the day's digest at ${esc(s.tell.time)}`,
          "",
          {
            say: "ROUTINE.md's tell: sets it: its keeper (K) changes it with you, or o opens the file",
          },
        ),
        row(
          "runs on",
          esc(
            `${profileLabel(s.run.profile)} · ${s.run.model ?? "its own model"} · ${s.run.effort ?? "its own effort"}`,
          ),
          esc(runCost(view)),
          { step: "runs-on" },
        ),
        workspaceRow(view),
        row(
          "limits",
          esc(limitsWords(view)),
          !r
            ? ""
            : r.soft
              ? "soft: past a limit it warns and goes on"
              : "hard: a limit holds it once reached",
          { step: "limits" },
        ),
        row(
          "access",
          view.sandbox.sandbox
            ? `in the sandbox, ${view.sandbox.domains.length ? `reaching ${view.sandbox.domains.map(esc).join(", ")}` : "no hosts"}`
            : `<span class="bad">outside the sandbox</span>`,
          view.sandbox.sandbox
            ? view.sandbox.write.length
              ? `writes its own files and ${view.sandbox.write.map(esc).join(", ")}`
              : "writes only its own files"
            : "its runs have all your rights",
          { step: "access" },
        ),
        r ? trialRow(view, r, now) : "",
        approverRow(view),
        memoryRow(view, now),
        keeperRow(view),
      ].join("");
      return {
        note: `<kbd>RET</kbd> on a row changes it · <kbd data-key="change-routine"></kbd> all`,
        body,
      };
    }

    /**
     * Its trigger (D83): none, on, or off, with what that makes of a due
     * time. RET adds one through the keeper, or offers its acts.
     */
    function triggerRow(view: RoutineView): string {
      const trigger = triggerOf(view);
      const triage = view.settings?.gate.triage;
      const sub =
        trigger === "none"
          ? "each due time wakes a run; a trigger looks first, and wakes one only for what it finds"
          : trigger === "on"
            ? `its script looks at each due time, and a run wakes only for what passes the gate${triage ? `; the triage wakes on ${triage.wakeOn.join(", ")}` : ""}`
            : "each due time wakes a run, without its script, its listener, or the triage";
      return row("trigger", trigger, esc(sub), {
        command: "change-trigger",
        verb: trigger === "none" ? "adds one" : "offers its acts",
      });
    }

    /** Its workspace (D79), with the other routines in it. */
    function workspaceRow(view: RoutineView): string {
      const name = workspaceOf(view);
      const others = (workspaces().get(name) ?? []).filter(
        (r) => routineKey(r) !== routineKey(view),
      );
      const sub =
        name === NO_WORKSPACE
          ? "ROUTINE.md names none"
          : others.length
            ? `with ${others.map((r) => r.name).join(", ")}`
            : "the only routine in it";
      return row("workspace", esc(name), esc(sub), { step: "workspace" });
    }

    /** When it looks, in words: "checks every 5 min" while its trigger is on, a cron line's words, a reminder's time, and a once routine's deadline. */
    function whenWords(view: RoutineView): string {
      const s = view.settings;
      if (!s) return "";
      if (isReminder(view)) return `once, at ${byText(view)}`;
      const words = schedule(s);
      // "checks every day at 9am", but "checks Mon to Fri at 7am".
      const lower =
        triggerOf(view) === "on"
          ? `checks ${words.replace(/^Every\b/, "every")}`
          : words;
      return `${lower}${s.once ? `, once, by ${byText(view)}` : ""}`;
    }

    /** The next times, its zone and lateness, and its gate. */
    function whenSub(view: RoutineView, now: number): string {
      const s = view.settings;
      if (!s) return "";
      const times = nextTimes(view);
      return [
        times ? `next ${times}` : view.record ? `next ${next(view, now)}` : "",
        s.cron?.length ? `cron ${s.cron.join("; ")}` : "",
        s.tz && !times ? s.tz : "",
        s.late ? `late up to ${span(s.late)}` : "",
        s.gate.batch ? `batch ${span(s.gate.batch)}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
    }

    function limitsWords(view: RoutineView): string {
      const s = view.settings;
      if (!s) return "";
      const b = s.budget;
      return [
        b.runsPerDay === null ? "" : `${b.runsPerDay} a day`,
        b.dollarsPerWeek === null ? "" : `${dollars(b.dollarsPerWeek)} a week`,
        b.dollarsPerRun === null ? "" : `${dollars(b.dollarsPerRun)} a run`,
        s.run.maxMinutes === null ? "" : `${s.run.maxMinutes} min a run`,
        view.record ? (view.record.soft ? "soft" : "hard") : "",
      ]
        .filter(Boolean)
        .join(" · ");
    }

    /** What its runs cost on average, from its own priced runs, or "". */
    function runCost(view: RoutineView): string {
      const priced = view.runs.flatMap((r) =>
        r.dollars === null ? [] : [r.dollars],
      );
      if (!priced.length) return "";
      const mean = priced.reduce((a, b) => a + b, 0) / priced.length;
      return `about ${dollars(mean)} a run, over its last ${priced.length} priced ${priced.length === 1 ? "run" : "runs"}`;
    }

    function trialRow(
      view: RoutineView,
      r: NonNullable<RoutineView["record"]>,
      now: number,
    ): string {
      if (!r.trial)
        return row("trial", "off", "quiet runs stay out of the log book", {
          step: "trial",
        });
      const since = r.trial.since;
      const days = Math.floor((now - since) / DAY);
      const runs = view.runs.filter((x) => x.startedAt >= since).length;
      const suggest =
        days >= TRIAL_DAYS && runs >= TRIAL_RUNS
          ? ` <b>It ran ${runs} times in ${days} days: turn the trial off?</b>`
          : "";
      return row(
        "trial",
        `on, since ${esc(clock(since, now))}`,
        `quiet runs show in the log book too · ${days} d, ${runs} ${runs === 1 ? "run" : "runs"}${suggest}`,
        { step: "trial" },
      );
    }

    /**
     * The approver of its script changes (P25), as the machine names it:
     * the routine's own, else the machine's config.yaml's, else none.
     */
    function approverRow(view: RoutineView): string {
      // An older machine does not say, and "none" would be wrong there.
      if (!view.record || view.approver === undefined) return "";
      const a = view.approver;
      const own = a?.own === true;
      return row(
        "approver",
        !a
          ? "none"
          : own
            ? `${esc(a.model)} · ${esc(a.effort)}`
            : `the machine's (${esc(a.model)} · ${esc(a.effort)})`,
        own
          ? "the routine's own: it approves the runs' script changes, and a no asks you"
          : a
            ? "from the machine's config.yaml"
            : "script changes ask you",
        { step: "approver" },
      );
    }

    /** memory.md and its tidy (D75): its lines, when and how it tidies, and the last tidy. */
    function memoryRow(view: RoutineView, now: number): string {
      if (!view.record) return "";
      const tidy = tidyOf(view);
      const n = memoryLines(view.memory);
      return row(
        "memory",
        `${n ? `${n} ${n === 1 ? "line" : "lines"}` : "no memory.md yet"} · tidies ${esc(tidySchedule(tidy.schedule))} · ${tidy.mode}`,
        esc(tidySays(view, now)),
        { step: "memory" },
      );
    }

    function keeperRow(view: RoutineView): string {
      const id = keeperId(view.name);
      // A routine that is on names its keeper, unless it has none: Robert
      // made it without one, or renamed or moved it since.
      const open = keeperOpen(view);
      const none = view.record !== null && view.record.keeper === null;
      return row(
        "keeper",
        none ? "none" : `${esc(id)}, ${open ? "open" : "not open"}`,
        none
          ? "a keeper reads the routine first, and changes it with you"
          : "it changes the routine with you",
        {
          command: "talk-to-keeper",
          verb: open ? "opens" : none ? "starts one" : "resumes",
        },
      );
    }

    /** A run's row: its time, its verdict, its line and cost, and the way to its agent. */
    function runRow(run: RoutineRunView, now: number): string {
      const tone =
        run.verdict === "failed" || run.verdict === "unknown"
          ? " bad"
          : run.verdict === "needs-you"
            ? " asks"
            : "";
      const cost =
        run.dollars === null
          ? ""
          : ` <span class="dim">· ${dollars(run.dollars)}</span>`;
      return `<div class="check run line" data-key="run ${run.n}" data-run="${run.n}"><span class="t">${esc(clock(run.startedAt, now))}</span><span class="what${tone}">${run.verdict ?? "at work"}</span><span class="txt"><b>run ${run.n}</b> ${esc(run.line ?? "")}${cost}</span><button type="button" class="seg" data-act="open-run" title="Its agent's conversation">open</button></div>`;
    }

    /** Every run that the view holds, newest first, with what they cost since the first. */
    function runsSection(view: RoutineView, now: number): Part {
      const newest = [...view.runs].sort((a, b) => b.n - a.n);
      return {
        note: esc(totalLine(view) ?? ""),
        body:
          newest.map((run) => runRow(run, now)).join("") ||
          `<p class="empty">No run yet.</p>`,
      };
    }

    /** What the events that wait wait for, marked as the Ledger marks a held routine. */
    function waitNoteLine(view: RoutineView, now: number): string {
      const note = waitsFor(view, now);
      return note
        ? `<p class="wait-note">${note.held ? `<span class="asks">${esc(note.text)}.</span>` : `${esc(note.text)}.`}</p>`
        : "";
    }

    /** The week's funnel by its stages, and the newest checks. */
    function checksSection(view: RoutineView, now: number): Part {
      const r = view.record;
      return {
        note: r?.lastCheck
          ? `last ${esc(clock(r.lastCheck, now))} · next ${esc(next(view, now))}`
          : "none yet",
        body: `${funnelStages(view, now)}${checks(view, now)}`,
      };
    }

    function funnelStages(view: RoutineView, now: number): string {
      const f = funnel(view, now);
      const fresh = f.events - f.seen;
      const dropped = sum(f.dropped);
      const triaged = sum(f.triaged);
      const cost = f.runs.reduce((a, r) => a + (r.dollars ?? 0), 0);
      const week = weekCost(view);
      const told = toldIn7Days(view, now);
      const reasons = (counts: Record<string, number>) =>
        Object.entries(counts)
          .sort((a, b) => b[1] - a[1])
          .map(([k, n]) => `${esc(k)} (${n})`)
          .join(", ");
      const stage = (name: string, n: number, note: string) =>
        `<div class="stage line" data-key="stage ${name}"><span class="name">${name}</span><span class="n">${n}</span><span class="note">${note}</span></div>`;
      return `${head("Last 7 days", `<span title="${esc(week.title)}">${esc(week.text)}, ${f.runs.length} ${f.runs.length === 1 ? "run" : "runs"}</span>`)}
        ${stage("checks", f.checks, `${f.failed ? `${f.failed} failed · ` : ""}${f.skipped ? `${f.skipped} skipped · ` : ""}script, no model`)}
        ${stage("new", fresh, `${f.seen} seen before, of ${f.events} events`)}
        ${stage("passed rules", fresh - dropped, dropped ? `dropped: ${reasons(f.dropped)}` : "the script dropped none")}
        ${view.settings?.gate.triage ? stage("triage woke", fresh - dropped - triaged, triaged ? `dropped by the triage: ${reasons(f.triaged)}` : "the triage dropped none") : ""}
        ${stage("agent runs", f.runs.length, f.runs.length ? `${f.runs.map((r) => `run ${r.n}${r.verdict ? ` ${r.verdict}` : " open"}`).join(", ")} · ${dollars(cost)}` : "none")}
        ${stage("told you", told, told ? "messages" : "nothing")}`;
    }

    function checkText(c: CheckLine): string {
      if (c.outcome === "skipped")
        return `<span class="what">skipped</span> ${esc(c.skipped ?? "")}`;
      if (c.outcome === "failed")
        return `<span class="bad">failed</span> ${esc(c.failure?.kind ?? "")}: ${esc(c.failure?.detail ?? "")}`;
      const fresh = c.events - c.seen;
      const parts = [`${c.events} events · ${fresh} new`];
      const dropped = sum(c.dropped) + sum(c.triaged);
      if (dropped)
        parts.push(
          `dropped: ${[...Object.entries(c.dropped), ...Object.entries(c.triaged)].map(([k, n]) => `${esc(k)} (${n})`).join(", ")}`,
        );
      if (c.woke !== null) parts.push(`<b>woke run ${c.woke}</b>`);
      return `<span class="what">check</span> ${parts.join(" · ")}`;
    }

    function checks(view: RoutineView, now: number): string {
      // Newest first. A check that found nothing new is quiet, and quiet
      // checks in a row are one line, so the lines that say something show.
      const lines: string[] = [];
      let quiet: CheckLine[] = [];
      const fold = () => {
        if (!quiet.length) return;
        const [last] = quiet;
        const first = quiet.at(-1);
        lines.push(
          quiet.length === 1 && last
            ? checkLine(last, now)
            : `<div class="check quiet"><span class="t">${esc(clock(first?.at ?? 0, now))}</span><span><span class="what">quiet</span> ${quiet.length} checks to ${esc(clock(last?.at ?? 0, now))}, nothing new</span></div>`,
        );
        quiet = [];
      };
      for (const c of [...view.checks].reverse()) {
        if (lines.length >= CHECKS_LISTED) break;
        // A check that wrote to stderr is never quiet: its row shows it.
        if (
          c.outcome === "ok" &&
          c.events === c.seen &&
          c.woke === null &&
          !c.stderr
        ) {
          quiet.push(c);
          continue;
        }
        fold();
        lines.push(checkLine(c, now));
      }
      fold();
      return `${head("Newest checks")}${lines.join("") || `<p class="empty">No check yet.</p>`}`;
    }

    function checkLine(c: CheckLine, now: number): string {
      const stderr = c.stderr
        ? `<pre class="diff stderr" title="The end of what the trigger script wrote to stderr"><span class="dim">stderr </span>${esc(c.stderr)}</pre>`
        : "";
      return `<div class="check line${c.outcome === "ok" ? "" : ` ${c.outcome}`}" data-key="check ${c.at}"${c.woke === null ? "" : ` data-run="${c.woke}"`}><span class="t">${esc(clock(c.at, now))}</span><span>${checkText(c)}${stderr}</span></div>`;
    }

    /** A line that shows the rest of a list, or the newest again. */
    const rest = (key: string, text: string) =>
      `<div class="check rest line" data-key="${key}"><span class="t"></span><span><button type="button" class="seg" data-act="more-events">${text}</button></span></div>`;

    /**
     * The events: those that wait, under what they wait for, then the
     * newest that the gate decided on, newest first.
     */
    function eventsSection(view: RoutineView, now: number): Part {
      const r = view.record;
      if (!r)
        return {
          note: "",
          body: `<p class="empty">It is off: it has no events yet.</p>`,
        };
      const waiting: EventRow[] = [...r.waiting, ...r.pending];
      const decided = [...view.events].reverse();
      const what = [
        waiting.length ? `${waiting.length} waiting` : "",
        // The machine lists only the newest EVENTS_LISTED.
        decided.length >= EVENTS_LISTED
          ? `the newest ${decided.length} decided`
          : decided.length
            ? `${decided.length} decided`
            : "",
        waiting.length || decided.length
          ? "<kbd>TAB</kbd> on one shows its line"
          : "",
      ]
        .filter(Boolean)
        .join(" · ");
      // Those that wait can be many, such as one per "run now".
      const cut = <T>(list: T[], n: number) =>
        allEvents ? list : list.slice(0, n);
      const more = (key: string, hidden: number, what: string) =>
        hidden > 0 ? [rest(`events-rest ${key}`, `show all ${what}`)] : [];
      const rows = [
        ...cut(waiting, WAITING_SHOWN).map((e) => eventRow(view, e, true, now)),
        ...more(
          "waiting",
          allEvents ? 0 : waiting.length - WAITING_SHOWN,
          `${waiting.length} that wait`,
        ),
        ...cut(decided, DECIDED_SHOWN).map((e) =>
          eventRow(view, e, false, now),
        ),
        ...more(
          "decided",
          allEvents ? 0 : decided.length - DECIDED_SHOWN,
          `${decided.length} decided`,
        ),
        ...(allEvents &&
        (waiting.length > WAITING_SHOWN || decided.length > DECIDED_SHOWN)
          ? [rest("events-rest", "show the newest only")]
          : []),
      ];
      return {
        note: what,
        body: `${waitNoteLine(view, now)}${rows.join("") || `<p class="empty">No event yet.</p>`}`,
      };
    }

    /** What the gate made of an event: a word, and what follows its title. */
    function fateOf(
      e: EventRow,
      waits: boolean,
    ): { word: string; note: string } {
      const label = (l: string | null) => (l ? `triage: ${esc(l)}` : "");
      switch (e.fate.kind) {
        case "triage":
          return { word: "waits", note: "for the triage" };
        case "waits":
          // One of the newest that waits no more woke a run older than
          // those that the view holds.
          return {
            word: waits ? "waits" : "passed",
            note: label(e.fate.label),
          };
        case "woke":
          return {
            word: "woke",
            note: [`run ${e.fate.run}`, label(e.fate.label)]
              .filter(Boolean)
              .join(" · "),
          };
        case "dropped":
          return { word: "dropped", note: esc(e.fate.reason) };
        case "triaged":
          return { word: "triaged", note: label(e.fate.label) };
        case "seen":
          return { word: "seen", note: "" };
      }
    }

    /**
     * An event's row, with its line under it while it is open, and then,
     * for one that woke a run, the line that opens the run.
     */
    function eventRow(
      view: RoutineView,
      e: EventRow,
      waits: boolean,
      now: number,
    ): string {
      const { word, note } = fateOf(e, waits);
      // The trigger's events need no word: their source is "watch" from a
      // machine before D83, and may be "trigger" after it.
      const source: string = e.source;
      const extra = [
        note,
        source === "watch" || source === "trigger" ? "" : source,
      ]
        .filter(Boolean)
        .join(" · ");
      const open = opened.has(e.id);
      const fetched = open ? lines.get(e.id) : undefined;
      const line = !fetched
        ? ""
        : "line" in fetched
          ? `<pre class="diff event-line">${highlight(JSON.stringify(fetched.line, null, 2), "json")}</pre>`
          : "error" in fetched
            ? `<span class="detail bad">${esc(fetched.error)}</span>`
            : `<span class="detail dim">Reading the event…</span>`;
      const woke = e.fate.kind === "woke" ? ` data-run="${e.fate.run}"` : "";
      const row = `<div class="check event line${waits ? " waits" : ""}${open ? " open" : ""}" data-key="event ${esc(e.id)}" data-event="${esc(e.id)}"${woke} aria-expanded="${open}"><span class="t">${esc(clock(e.at, now))}</span><span><span class="fold" aria-hidden="true">${open ? "▾" : "▸"}</span><span class="what">${word}</span> ${e.urgent ? `<b class="bad">urgent</b> ` : ""}${esc(e.title)}${extra ? ` <span class="dim">· ${extra}</span>` : ""}${line}</span></div>`;
      if (!open || e.fate.kind !== "woke") return row;
      const n = e.fate.run;
      const run = view.runs.find((r) => r.n === n);
      const said = run
        ? `${esc(run.verdict ?? "open")}${run.line ? `: ${esc(run.line)}` : ""}`
        : "older than the newest runs";
      return `${row}<div class="check event-run line" data-key="event-run ${esc(e.id)}" data-run="${n}"><span class="t">↳ run ${n}</span><span>${said} <button type="button" class="seg" data-act="open-run">open run</button></span></div>`;
    }

    /** Shows an event's line, fetched once, or folds it. */
    function toggleEvent(id: string): void {
      if (opened.delete(id)) {
        render();
        return;
      }
      opened.add(id);
      readLine(id);
      render();
    }

    /** Shows every event's line, or folds them all when all show. */
    function toggleEvents(): void {
      const ids = [
        ...body.querySelectorAll<HTMLElement>(".event[data-event]"),
      ].map((e) => e.dataset.event ?? "");
      if (ids.every((id) => opened.has(id))) opened.clear();
      else
        for (const id of ids) {
          opened.add(id);
          readLine(id);
        }
      render();
    }

    /**
     * What its runs may do by itself: its sandbox and hosts, which Change
     * sets, what it writes, the rules of may.run, which "allow for this
     * routine" adds to (P10) and RET takes out, and what asks first.
     */
    function accessSection(view: RoutineView): Part {
      const s = view.sandbox;
      const may = view.settings?.may;
      // A row's key is unique, as a move by keys goes by it.
      const fact = (name: string, value: string, key = name) =>
        `<div class="setup line" data-key="access ${esc(key)}"><span class="k">${esc(name)}</span><span class="v">${value}</span><span class="ret"></span></div>`;
      const sandbox = row(
        "sandbox",
        s.sandbox
          ? "in the sandbox"
          : `<span class="bad">outside the sandbox</span>`,
        s.sandbox
          ? `its commands write only its own files${s.write.length ? ` and ${s.write.map(esc).join(", ")}` : ""} <span class="dim">(SANDBOX.yaml)</span>`
          : "its runs have all your rights, on any harness",
        { step: "access" },
      );
      const hosts = row(
        "hosts",
        s.domains.length ? s.domains.map(esc).join(", ") : "none",
        s.sandbox ? "the hosts that its runs may reach" : "",
        { step: "access" },
      );
      // The writes come only from ROUTINE.md, which Robert or the keeper edits.
      const writes = (may?.write ?? []).map((w) =>
        fact("write", `<code>${esc(w)}</code>`, `write ${w}`),
      );
      const runs = (may?.run ?? []).map(
        (r) =>
          `<div class="setup line" data-key="may ${esc(r)}" data-may="${esc(r)}"><span class="k">run</span><span class="v"><code>${esc(r)}</code><small>runs without asking</small></span><span class="ret">RET takes it out</span></div>`,
      );
      const add = may
        ? `<div class="setup line" data-key="may-add" data-act="allow-command"><span class="k">run</span><span class="v">allow a command<small>puts a rule into may.run in ROUTINE.md</small></span><span class="ret">RET allows</span></div>`
        : "";
      // Only a run on Claude Code in a mode that asks takes the lines above.
      const says = maySays(view);
      const asks =
        says === "nothing"
          ? `<span class="bad">nothing</span><small>its runs are on the profile <code>${esc(view.settings?.run.profile ?? "")}</code> in the mode that asks nothing, so they run every command and write every file with your rights, whatever the lines above say</small>`
          : says === "own"
            ? `as ${esc(view.asks?.harness ?? "")}'s own mode says<small>only Claude Code takes the lines above</small>`
            : `${may?.askFirst.length ? `${may.askFirst.map(esc).join(", ")}, and ` : ""}everything else<small>"allow for this routine" on a run's question adds a line here too</small>`;
      return {
        note: `<kbd>RET</kbd> on a row changes it`,
        body: `${sandbox}${hosts}
        ${head("May do by itself")}${writes.join("")}${runs.join("") || fact("by itself", "nothing beyond its folder")}${add}
        ${fact("asks first", asks)}`,
      };
    }

    /** Its files, which RET opens on its machine, and memory.md with its tidy, whose setting the setup's memory row holds. */
    function filesSection(view: RoutineView): Part {
      // Its own files by their names in its folder, the others in full.
      const own = `${view.folder}/`;
      const files = routineFiles(view).map(
        (path) =>
          `<div class="file line" data-key="file ${esc(path)}" data-file="${esc(path)}" title="${esc(path)}">${esc(path.startsWith(own) ? path.slice(own.length) : path)}</div>`,
      );
      const memory = view.memory
        ? `<pre class="memory">${esc(view.memory)}</pre>`
        : `<p class="empty">No memory.md yet.</p>`;
      return {
        note: `<kbd>RET</kbd> opens one · <kbd data-key="open-link"></kbd> picks`,
        body: `<p class="wait-note">In <code>${esc(view.folder)}</code>, its record's files after them.</p>${files.join("") || `<p class="empty">Its machine lists no files.</p>`}
        ${head("memory.md", "what it learned")}${
          view.record
            ? `<div class="setup line" data-key="tidy now" data-command="tidy-memory"><span class="k">tidy</span><span class="v">tidy now<small>also on manual: it runs on your word</small></span><span class="ret">RET tidies</span></div>`
            : ""
        }${memory}`,
      };
    }

    /** Opens one of the routine's files on its machine, as "o" does. */
    function openFile(view: RoutineView, path: string): void {
      openLinks(
        [],
        savedOpenFiles() ? [path] : [],
        null,
        view.machine,
        signal,
        "Opening files is off: config.yaml's open-files",
      );
    }

    async function takeOut(view: RoutineView, rule: string) {
      const yes = await askConfirm(
        {
          question: `Take the rule out of ${view.name}'s may.run?`,
          title: rule,
          detail: "The next run asks first again for what this rule allowed.",
          yes: "Take out",
        },
        signal,
      );
      if (yes)
        await routineAction(
          view,
          "disallow",
          { rule },
          `Took ${rule} out of ${view.name}'s may.run`,
          signal,
        );
    }

    /** The run `n` among the newest runs, or undefined. */
    function openRunOf(
      view: RoutineView,
      n: number,
    ): RoutineRunView | undefined {
      return view.runs.find((r) => r.n === n);
    }

    /**
     * The run of a line, opened: its conversation while open, else its
     * closed page, on the machine where it ran (runMachine).
     */
    function showRun(view: RoutineView, n: number): void {
      const run = openRunOf(view, n);
      if (!run) {
        echo(`Run ${n} is not among the newest runs`, false, signal);
        return;
      }
      const ran = (view.record && runMachine(view.record, n)) ?? view.machine;
      const infos = [...store.targets.values()].map((t) => t.info);
      const target = store.targets.get(findMachine(infos, ran)?.id ?? "");
      const label = target?.info.label ?? ran;
      go(
        root,
        target?.agents.has(run.agent)
          ? conversationAddress(label, run.agent)
          : closedAddress(label, run.agent),
      );
    }

    /** Asks in the palette whether to apply or reject a change that waits. */
    function askChange(view: RoutineView, change: string): void {
      const answer = (apply: boolean) => () =>
        void answerChange(view, change, apply, signal);
      openPalette(
        [
          { label: "apply", run: answer(true) },
          { label: "reject", run: answer(false) },
        ],
        view.changes.find((c) => c.id === change)?.tidy
          ? "The tidy of memory.md"
          : "The script change",
        { signal },
      );
    }

    /** Asks in the palette whether an outside action happened (P8). */
    function askUnknown(view: RoutineView, key: string): void {
      openPalette(
        [
          {
            label: "it happened",
            run: () => void markAction(view, key, true, signal),
          },
          {
            label: "it did not",
            run: () => void markAction(view, key, false, signal),
          },
        ],
        `Did ${key} happen?`,
        { signal },
      );
    }

    /**
     * What RET on a line does, and a click on a setup row: open its run,
     * ask on a change or an action, change a setting, run a command, open
     * a file, take a rule out, or say where a setting lives.
     */
    function actOn(view: RoutineView, el: HTMLElement | null): void {
      const d = el?.dataset ?? {};
      if (d.run) showRun(view, Number(d.run));
      else if (d.change) askChange(view, d.change);
      else if (d.unknown) askUnknown(view, d.unknown);
      else if (d.step)
        go(root, editRoutineAddress(view, d.step as RoutineEditFocus));
      else if (d.command) runCommand(d.command);
      else if (d.file) openFile(view, d.file);
      else if (d.may) void takeOut(view, d.may);
      else if (d.act === "allow-command") allowCommand(view, signal);
      else if (d.say) echo(d.say, false, signal);
      else if (d.section) toggleSection(d.section as Section);
      else if (d.event !== undefined)
        echo("This event woke no run: TAB shows its line", false, signal);
      else {
        // A line with a button, such as "show all": RET presses its first.
        const button = el?.querySelector<HTMLElement>("button");
        if (button) button.click();
        else echo("This line opens nothing", false, signal);
      }
    }

    /** Folds or unfolds a section in every opened routine, which keeps its selection. */
    function toggleSection(section: Section): void {
      const folded = readFolded();
      if (!folded.delete(section)) folded.add(section);
      saveFolded(folded);
      for (const view of views) view.render();
    }

    /**
     * S-TAB, as org-mode's: folds every section, or unfolds them all when
     * all are folded. The selection goes to the heading of its section.
     */
    function toggleSections(): void {
      const section = selectedSection();
      const folded = readFolded();
      saveFolded(
        SECTION_NAMES.every((s) => folded.has(s))
          ? new Set()
          : new Set(SECTION_NAMES),
      );
      for (const view of views) view.render();
      if (section) select(`section ${section}`, true);
    }

    /** The section that holds the selected line, if one does. */
    function selectedSection(): Section | undefined {
      const line = root.querySelector<HTMLElement>(
        `.line[data-key="${CSS.escape(selectedItem()?.key ?? "")}"]`,
      );
      return line?.closest<HTMLElement>("[data-section]")?.dataset.section as
        | Section
        | undefined;
    }

    /** Goes to a section's heading, at the top of the part, and unfolds the section. */
    function goToSection(section: Section): void {
      const folded = readFolded();
      if (folded.delete(section)) {
        saveFolded(folded);
        for (const view of views) view.render();
      }
      select(`section ${section}`);
      root
        .querySelector(`h2[data-section="${section}"]`)
        ?.scrollIntoView({ block: "start" });
    }
    /** ] and [: the section after or before the selection's, around the end. */
    function stepSection(by: 1 | -1): void {
      const current = selectedSection();
      const n = SECTION_NAMES.length;
      // Outside the sections, as in "Now", ] goes to the first and [ to the last.
      const at = current ? SECTION_NAMES.indexOf(current) : by > 0 ? -1 : 0;
      goToSection(SECTION_NAMES[(at + by + n) % n] ?? "setup");
    }

    /** "more ▾": the routine's other commands, each with its key. */
    function showMore(): void {
      const view = routineOf(key);
      const item = (
        label: string,
        name: keyof typeof RUN,
        checked?: boolean,
      ) => ({
        label,
        key: keyOf(name),
        ...(checked === undefined ? {} : { checked }),
        run: () => void RUN[name](),
      });
      const trigger = view ? triggerOf(view) : "none";
      showMenu(more, [
        item("keeper", "talk-to-keeper"),
        ...(trigger === "none"
          ? [item("add trigger…", "change-trigger")]
          : [
              item("trigger", "toggle-trigger", trigger === "on"),
              {
                label: "remove trigger…",
                run: () => {
                  if (view) removeTrigger(root, view, signal);
                },
              },
            ]),
        item("trial", "toggle-trial", !!view?.record?.trial),
        item("soft limits", "toggle-limits", !!view?.record?.soft),
        item("files", "open-link"),
        item("rename…", "rename-routine"),
        item("move…", "move-routine"),
        item("remove…", "remove-routine"),
        item("timeline", "show-timeline"),
        item("timer log", "show-timer-log"),
      ]);
    }

    const withRoutine = (run: (view: RoutineView) => void) => () => {
      const view = routineOf(key);
      if (view) run(view);
      else echo(`No routine ${name}`, false, signal);
    };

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
      "open-routine": withRoutine((view) =>
        actOn(
          view,
          root.querySelector<HTMLElement>(
            `.line[data-key="${CSS.escape(selectedItem()?.key ?? "")}"]`,
          ),
        ),
      ),
      "toggle-fold": () => {
        const d =
          root.querySelector<HTMLElement>(
            `.line[data-key="${CSS.escape(selectedItem()?.key ?? "")}"]`,
          )?.dataset ?? {};
        if (d.event !== undefined) toggleEvent(d.event);
        else if (d.section) toggleSection(d.section as Section);
        else
          echo(
            "TAB folds a section on its heading, and an event's line",
            false,
            signal,
          );
      },
      "toggle-fold-all": () => toggleSections(),
      "toggle-event-lines": () => toggleEvents(),
      "view-overview": () => goToSection("setup"),
      "view-runs": () => goToSection("runs"),
      "view-events": () => goToSection("events"),
      "view-checks": () => goToSection("checks"),
      "view-access": () => goToSection("access"),
      "view-files": () => goToSection("files"),
      "next-view": () => stepSection(1),
      "previous-view": () => stepSection(-1),
      "start-routine": () => {
        const view = routineOf(key);
        go(root, newRoutineAddress(view ? workspaceOf(view) : undefined));
      },
      "pause-routine": withRoutine((view) => pauseOrResume(view, signal)),
      "run-routine": withRoutine((view) => runNow(view, signal)),
      "toggle-trial": withRoutine((view) => toggleTrial(view, signal)),
      "toggle-limits": withRoutine((view) => toggleLimits(view, signal)),
      "toggle-trigger": withRoutine((view) =>
        toggleTrigger(root, view, signal),
      ),
      "change-trigger": withRoutine((view) => triggerActs(root, view, signal)),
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
      "change-routine": withRoutine((view) =>
        go(root, editRoutineAddress(view)),
      ),
      "rename-routine": withRoutine((view) =>
        renameRoutine(root, view, signal),
      ),
      "move-routine": withRoutine((view) =>
        moveRoutine(view, signal, (machine) =>
          go(root, routineAddress({ machine, name: view.name })),
        ),
      ),
      "remove-routine": withRoutine(
        (view) => void removeRoutine(view, signal, () => go(root, "/routines")),
      ),
      "open-link": withRoutine((view) => openRoutineFiles(view, signal)),
      reload: () => void reloadRoutines(signal),
      "show-timer-log": () => showTimerLog(root, routineOf(key)),
      "show-timeline": () => go(root, "/routines/timeline"),
      quit: () => go(root, ledger),
      pins: openAllPins,
      "list-notes": openAllNotes,
      ...LEDGER_ONLY,
    };

    const {
      bindKeys,
      keyOf,
      moveSelection,
      recenter,
      runCommand,
      select,
      selectedItem,
      showCommandKeys,
      updateSelection,
    } = registerKeys(
      root,
      {
        table: ROUTINES,
        place: start.place,
        run: RUN,
        items: ".line[data-key]",
        ...parts.keys,
      },
      signal,
    );
    bindKeys(savedKeys("routines"), savedKeys("palette"));
    const log = parts.logBook(key);

    more.addEventListener(
      "click",
      () => (menuAnchor() === more ? closeMenu() : showMore()),
      { signal },
    );
    // The menu hangs from the document, so it goes with the view.
    signal.addEventListener("abort", () => {
      if (menuAnchor() === more) closeMenu(false);
    });

    body.addEventListener(
      "click",
      (e) => {
        const target = e.target as Element;
        // The document's listener selected nothing here while the log book
        // had the keys, which this click took (routines-log.ts).
        const line = target.closest<HTMLElement>(".line[data-key]");
        if (line) select(line.dataset.key);
        const view = routineOf(key);
        if (!view) return;
        const button = target.closest<HTMLElement>("button");
        // A button with a command runs it by keyboard.ts's listener.
        if (button?.dataset.command) return;
        if (button?.dataset.act === "more-events") {
          allEvents = !allEvents;
          render();
          return;
        }
        if (button?.dataset.step) {
          go(
            root,
            editRoutineAddress(view, button.dataset.step as RoutineEditFocus),
          );
          return;
        }
        // A click on a section's heading folds or unfolds the section.
        if (line?.dataset.section) {
          toggleSection(line.dataset.section as Section);
          return;
        }
        // A click on an event shows or folds its line, but not one that
        // selects text in the line.
        const event = target.closest<HTMLElement>(".event[data-event]");
        if (
          !button &&
          event?.dataset.event !== undefined &&
          !target.closest("pre") &&
          getSelection()?.isCollapsed !== false
        ) {
          toggleEvent(event.dataset.event);
          return;
        }
        // A click on a setup row, a file, or a rule acts as RET does; a
        // row with a command runs it by keyboard.ts's listener.
        if (
          !button &&
          line?.matches(".setup, .file") &&
          !line.dataset.command &&
          getSelection()?.isCollapsed !== false
        ) {
          actOn(view, line);
          return;
        }
        const act = button?.dataset.act;
        if (!button || !line || !act) return;
        if (act === "open-run" && line.dataset.run)
          showRun(view, Number(line.dataset.run));
        else if (line.dataset.change && (act === "apply" || act === "reject"))
          void answerChange(view, line.dataset.change, act === "apply", signal);
        else if (
          line.dataset.unknown &&
          (act === "happened" || act === "not-happened")
        )
          void markAction(
            view,
            line.dataset.unknown,
            act === "happened",
            signal,
          );
      },
      { signal },
    );

    const hooks = {
      render,
      changed(change?: Change) {
        if (change?.type === "routines" || change?.type === "agents") render();
        if (change?.type === "config")
          bindKeys(change.config.keys.routines, change.config.keys.palette);
        log.changed(change);
      },
      activated: () => log.activated(),
    };
    views.add(hooks);
    signal.addEventListener("abort", () => views.delete(hooks));
    render();
    return parts.handle;
  }

  return {
    title: () => `${name} · Routines`,
    view,
    live: () => routineOf(key),
    snapshot: () => undefined,
    changed: (change) => {
      for (const view of views) view.changed(change);
    },
    activated: () => {
      for (const view of views) view.activated();
    },
  };
}
