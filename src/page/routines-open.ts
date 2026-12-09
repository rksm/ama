// A routine, opened: the frame's buffer at /routines/<machine>/<name>
// (ROUTINES.org, "The pages"). RET on a row of the Ledger shows it in the
// Ledger's window, and the log book, the page's other part
// (routines-log.ts), shows this routine. The page answers three questions
// in order (D73): what needs Robert now, how the routine is set up, and
// what it did. So it shows the open run with what it asks and the way to
// its agent, the script changes that wait for Robert with the approver's
// verdict (P21) and the tidies of memory.md with why they ask (D75), the
// outside actions of unknown outcome, which ask whether
// they happened (P8), the setup as rows of values (a box opens "Change
// routine" at the value's field, a pill flips at once, plain text is a
// fact), with memory.md's row, whose tidy Robert runs and sets there (D75),
// the newest runs, each with the way to its agent, the funnel of the
// last 7 days by stage with the reasons of each drop, its events, the last
// checks with the reason of each that did not run, its sandbox entry, what
// it may do by itself, whose rules of may.run Robert can take out and add
// (P10), its file, and its memory.
//
// The events are those that wait, with what they wait for, and then the
// newest that the gate decided on, with what it made of each: the first
// of each, and all on a press. The view's
// rows of those carry no line, which can be several kB: TAB on any event,
// or a click, fetches its line, one way for all, and shows it under the
// event, highlighted, and TAB again folds it; S-TAB shows or folds them
// all. Each event's row has the fold's mark, as the stats page's rows. RET
// on an event that woke a run opens the run, and so does the line under
// the event while it shows. A check's row shows the end of its stderr.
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
  isPaused,
  isSilent,
  keeperId,
  maySays,
  missingLimits,
  overNote,
  type RoutineView,
  routineAddress,
  runMachine,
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
import { checkedCount, echo, type Run, registerKeys } from "./keyboard.ts";
import { ROUTINES } from "./keys.ts";
import { highlight } from "./markdown.ts";
import { openPalette } from "./palette.ts";
import { stateBadge } from "./routines.ts";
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
  type ChangeStep,
  changeRoutine,
  profileLabel,
} from "./routines-forms.ts";
import { routinesPage } from "./routines-log.ts";
import {
  allowCommand,
  moveRoutine,
  removeRoutine,
  renameRoutine,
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
  schedule,
  span,
  sum,
  tidyOf,
  tidySays,
  tidySchedule,
  totalLine,
  waitsFor,
  weekCost,
} from "./routines-text.ts";
import { scheduleSays } from "./schedule-rules.ts";
import { savedKeys } from "./start.ts";
import { store } from "./store.ts";

const MARKUP = `
<header class="top">
  <nav class="mode-line" aria-label="Routine">
    <span class="zone">
      <a href="/routines" class="segment back" title="The routines' Ledger (q)">◀ <span class="roomy">Routines</span></a>
      <h1 class="segment title" id="title"></h1>
      <span class="segment" id="state"></span>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" data-command="pause-routine" id="pause"></button>
      <button type="button" class="segment" data-command="run-routine">run now <kbd data-key="run-routine"></kbd></button>
      <button type="button" class="segment" data-command="talk-to-keeper">keeper <kbd data-key="talk-to-keeper"></kbd></button>
      <button type="button" class="segment" data-command="change-routine">change <kbd data-key="change-routine"></kbd></button>
      <button type="button" class="segment" data-command="rename-routine">rename <kbd data-key="rename-routine"></kbd></button>
      <button type="button" class="segment" data-command="move-routine">move <kbd data-key="move-routine"></kbd></button>
      <button type="button" class="segment" data-command="remove-routine">remove <kbd data-key="remove-routine"></kbd></button>
    </span>
  </nav>
</header>
<main id="body"></main>`;

/** After this long and this many runs on trial, the page suggests turning the trial off (D26). */
const TRIAL_DAYS = 14;
const TRIAL_RUNS = 10;
/** How many runs, events that wait, and decided events show before "show all". */
const RUNS_SHOWN = 5;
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
    /** The events whose line this view shows, by ID. */
    const opened = new Set<string>();
    /** Whether this view lists every event and every run, or the newest. */
    let allEvents = false;
    let allRuns = false;

    function render(): void {
      const view = routineOf(key);
      find("title").textContent = name;
      if (!view) {
        find("state").textContent = machine;
        body.innerHTML = `<p class="empty">${store.routines.at ? goneText() : "Reading the routines…"}</p>`;
        updateSelection();
        return;
      }
      find("state").innerHTML = `${stateBadge(view)} · ${esc(view.machine)}`;
      const pause = find("pause");
      const now = Date.now();
      const verb =
        !view.record || view.record.ended
          ? "turn on"
          : isPaused(view.record, now) || isSilent(view.record, now)
            ? "resume"
            : "pause / silent";
      pause.innerHTML = `${verb} <kbd data-key="pause-routine"></kbd>`;
      body.innerHTML = page(view, now);
      showCommandKeys();
      updateSelection();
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

    function page(view: RoutineView, now: number): string {
      // What needs Robert now, how it is set up, what it did, and its files.
      return [
        modeBanner(view, now),
        openRun(view, now),
        changes(view),
        unknown(view),
        setup(view, now),
        runs(view, now),
        funnelSection(view, now),
        events(view, now),
        checks(view, now),
        sandbox(view),
        files(view),
      ].join("");
    }

    function modeBanner(view: RoutineView, now: number): string {
      const r = view.record;
      if (!r) return "";
      if (r.ended)
        return `<p class="notice mode-paused"><b>Ended ${esc(clock(r.ended.at, now))}:</b> ${esc(r.ended.reason)}. ${r.openRun !== null ? `Run ${r.openRun}, a correction, is open; once it ends, give` : "Nothing runs. Give"} it a by: in the future, and turn it on again.</p>`;
      if (isPaused(r, now)) {
        const until =
          r.paused?.until != null
            ? ` until ${esc(clock(r.paused.until, now))}`
            : "";
        return `<p class="notice mode-paused"><b>Paused${until}:</b> nothing runs — watch scripts and listeners are stopped, and no runs or external notifications happen.</p>`;
      }
      if (isSilent(r, now)) {
        const until =
          r.silent?.until != null
            ? ` until ${esc(clock(r.silent.until, now))}`
            : "";
        const openNote =
          r.openRun !== null
            ? ` Run ${r.openRun} is still running and will finish.`
            : "";
        return `<p class="notice mode-silent"><b>Silent${until}:</b> watch scripts and listeners keep collecting events (with <code>AMA_ROUTINE_SILENT=1</code>), but no triage, runs, or external notifications happen.${esc(openNote)}</p>`;
      }
      return "";
    }

    /** A value of the setup that opens "Change routine" at its field: a box is a button. */
    const chip = (field: string, text: string, title = "") =>
      `<button type="button" class="seg" data-field="${field}"${title ? ` title="${esc(title)}"` : ""}>${text}</button>`;
    /** A value that the page cannot change: plain text. */
    const plain = (text: string, title = "") =>
      `<span class="plain"${title ? ` title="${esc(title)}"` : ""}>${text}</span>`;
    /** A switch that flips at once: a pill. */
    const flip = (command: string, on: boolean, text: string) =>
      `<button type="button" class="switch${on ? " on" : ""}" data-command="${command}" aria-pressed="${on}">${text} <kbd data-key="${command}"></kbd></button>`;
    /** A value whose press runs a command, such as one that picks in the palette: a box. */
    const button = (command: string, text: string, title: string) =>
      `<button type="button" class="seg" data-command="${command}" title="${title}">${esc(text)} <kbd data-key="${command}"></kbd></button>`;
    /** A row of the setup: its name, its values, and a sentence on them. RET presses its first button. */
    const row = (name: string, values: string[], say = "") =>
      `<div class="fact setup line" data-key="setup ${name}"><span class="name">${name}</span><span class="note">${values.join("")}${say ? `<span class="say">${say}</span>` : ""}</span></div>`;

    /**
     * The routine's setup, a row per question: when it checks, what its
     * runs are on, its limits, the trial, the approver of its script
     * changes (P25), how it tells Robert, and its keeper. A value in a box
     * opens "Change routine" at its field, a pill flips at once, and plain
     * text is a fact that only ROUTINE.md changes.
     */
    function setup(view: RoutineView, now: number): string {
      if (!view.settings)
        return `<p class="notice warn">${esc(view.error ?? "ROUTINE.md does not parse")}</p>`;
      const s = view.settings;
      const b = s.budget;
      const r = view.record;
      // The tick counts them in the machine's day and week each minute.
      const use = r?.use;
      const reminder = isReminder(view);
      const times = nextTimes(view);
      const when = row(
        "when",
        [
          ...(reminder
            ? [
                chip(
                  "by",
                  `once, at ${esc(byText(view))}`,
                  "It runs once, at its deadline",
                ),
              ]
            : (s.cron?.map((line) => chip("schedule", `cron ${esc(line)}`)) ?? [
                chip("schedule", esc(schedule(s))),
              ])),
          s.tz
            ? plain(esc(s.tz), "The zone of its cron times and its digest")
            : "",
          s.late
            ? plain(
                `late ${span(s.late)}`,
                "How late a missed cron time may still run",
              )
            : "",
          s.once && !reminder
            ? chip(
                "by",
                `once, by ${esc(byText(view))}`,
                "It ends after a run that is not quiet, or after its deadline's run",
              )
            : "",
          s.gate.batch ? plain(`batch ${span(s.gate.batch)}`) : "",
          s.gate.triage
            ? plain(
                `triage: ${esc(s.gate.triage.wakeOn.join(", "))}`,
                s.gate.triage.ask,
              )
            : "",
        ],
        [
          // Cron lines in words; `every` says itself.
          s.cron ? esc(scheduleSays(s.cron.join("; "))) : "",
          times
            ? `Next: ${esc(times)}.`
            : r
              ? `Next: ${esc(next(view, now))}.`
              : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
      const on = row("runs on", [
        chip(
          "profile",
          esc(profileLabel(s.run.profile)),
          "The profile of config.yaml that its runs start with",
        ),
        chip("model", esc(s.run.model ?? "its own model")),
        chip(
          "effort",
          esc(s.run.effort ? `${s.run.effort} effort` : "its own effort"),
        ),
      ]);
      const missing = missingLimits(s);
      const over = r?.soft ? overNote(r) : null;
      const limits = `${row(
        "limits",
        [
          b.runsPerDay === null
            ? ""
            : chip(
                "runs-per-day",
                `${use?.runs ?? 0} of ${b.runsPerDay} runs today`,
              ),
          b.dollarsPerWeek === null
            ? ""
            : chip(
                "dollars-per-week",
                `${dollars(use?.dollars ?? 0)} of ${dollars(b.dollarsPerWeek)} this week`,
              ),
          b.dollarsPerRun === null
            ? ""
            : chip("dollars-per-run", `${dollars(b.dollarsPerRun)} a run`),
          s.run.maxMinutes === null
            ? ""
            : chip("max-minutes", `${s.run.maxMinutes} min a run`),
          r
            ? flip("toggle-limits", r.soft === true, r.soft ? "soft" : "hard")
            : "",
        ],
        !r
          ? ""
          : r.soft
            ? "Past its runs a day, dollars a week, or the machine's share, its runs go on, and you hear of each."
            : "Its runs a day, dollars a week, and the machine's share hold it once reached.",
      )}${missing.length ? `<p class="notice warn">ROUTINE.md names no ${missing.join(", ")}: the routine does not start without its limits (D27).</p>` : ""}${over ? `<p class="notice over">${esc(over)}.</p>` : ""}`;
      return [
        when,
        on,
        limits,
        r ? trial(view, r, now) : "",
        approver(view),
        memory(view, now),
        row("tells you", [
          plain(
            s.tell.at === "now"
              ? "at once"
              : `in the day's digest at ${esc(s.tell.time)}`,
          ),
        ]),
        keeper(view),
      ].join("");
    }

    function trial(
      view: RoutineView,
      r: NonNullable<RoutineView["record"]>,
      now: number,
    ): string {
      if (!r.trial)
        return row(
          "trial",
          [flip("toggle-trial", false, "off")],
          "Turn it on, and quiet runs show in the log book too.",
        );
      const since = r.trial.since;
      const days = Math.floor((now - since) / DAY);
      const runs = view.runs.filter((x) => x.startedAt >= since).length;
      const suggest =
        days >= TRIAL_DAYS && runs >= TRIAL_RUNS
          ? ` <b>It ran ${runs} times in ${days} days: turn the trial off?</b>`
          : "";
      return row(
        "trial",
        [flip("toggle-trial", true, "on")],
        `Since ${esc(clock(since, now))} (${days} d, ${runs} runs): quiet runs show in the log book too.${suggest}`,
      );
    }

    /**
     * The approver of its script changes (P25), as the machine names it:
     * the routine's own, with its clear, else the machine's config.yaml's,
     * else none. Its button picks the routine's own.
     */
    function approver(view: RoutineView): string {
      // An older machine does not say, and "none" would be wrong there.
      if (!view.record || view.approver === undefined) return "";
      const a = view.approver;
      const own = a?.own === true;
      const label = !a
        ? "none"
        : own
          ? `${a.model} · ${a.effort}`
          : `the machine's (${a.model} · ${a.effort})`;
      return row(
        "approver",
        [
          button("pick-approver", label, "Pick the routine's own approver"),
          own
            ? button(
                "clear-approver",
                "clear",
                "Back to the machine's approver",
              )
            : "",
        ],
        own
          ? "It approves the runs' script changes; a no asks you."
          : a
            ? "From the machine's config.yaml. Pick one for this routine alone."
            : "Script changes ask you. Pick a model to approve them.",
      );
    }

    /**
     * memory.md and its tidy (D75): its lines, when it tidies, which a box
     * picks, how a tidy lands, which a pill flips, and "tidy now", with the
     * last tidy or why it failed, and when the next may run.
     */
    function memory(view: RoutineView, now: number): string {
      if (!view.record) return "";
      const tidy = tidyOf(view);
      const lines = memoryLines(view.memory);
      return row(
        "memory",
        [
          plain(
            lines
              ? `${lines} ${lines === 1 ? "line" : "lines"}`
              : "no memory.md yet",
          ),
          button(
            "pick-tidy-schedule",
            `tidies ${tidySchedule(tidy.schedule)}`,
            "Pick when it tidies memory.md",
          ),
          flip(
            "toggle-tidy-mode",
            tidy.mode === "ask",
            tidy.mode === "ask" ? "ask" : "auto",
          ),
          button(
            "tidy-memory",
            "tidy now",
            "Tidy memory.md now, as your word: also on manual",
          ),
        ],
        esc(tidySays(view, now)),
      );
    }

    function keeper(view: RoutineView): string {
      const id = keeperId(view.name);
      // A routine that is on names its keeper, unless it has none: Robert
      // made it without one, or renamed or moved it since.
      const open = keeperOpen(view);
      const none = view.record !== null && view.record.keeper === null;
      return row(
        "keeper",
        [
          `<button type="button" class="seg" data-command="talk-to-keeper">${open ? "open" : none ? "start" : "resume"} ${esc(id)} <kbd data-key="talk-to-keeper"></kbd></button>`,
        ],
        open
          ? "It is open: it changes the routine with you."
          : none
            ? "It has none. A keeper reads the routine first, and changes it with you."
            : "Not open. It changes the routine with you.",
      );
    }

    /**
     * The open run, first on the page: what it asks, or that it is at
     * work, and the way to its agent, where Robert answers.
     */
    function openRun(view: RoutineView, now: number): string {
      const n = view.record?.openRun ?? null;
      const run = view.runs.find((r) => r.n === n);
      if (n === null || !run) return "";
      const asks = run.verdict === "needs-you";
      const max = view.settings?.run.maxMinutes;
      const minutes = Math.floor((now - run.workSince) / 60_000);
      const head = asks
        ? `Run ${n} asks you`
        : run.verdict === null
          ? `Run ${n} is at work`
          : `Run ${n} ends: ${run.verdict}`;
      const since = asks
        ? `since ${esc(clock(run.askedAt ?? run.startedAt, now))}`
        : `since ${esc(clock(run.startedAt, now))}${run.verdict === null && max ? `, ${minutes} of ${max} min` : ""}`;
      return `<div class="now line${asks ? " needs" : ""}" data-key="now" data-run="${n}">
        <p class="now-head"><b>${head}</b> <span class="dim">${since}</span></p>
        ${run.line && run.verdict !== null ? `<p class="now-say">${esc(run.line)}</p>` : ""}
        <p class="now-acts"><button type="button" class="seg go" data-act="open-run">${asks ? `open run ${n} to answer` : `open run ${n}`}</button></p>
      </div>`;
    }

    /** A line that shows the rest of a list, or the newest again. */
    const rest = (key: string, act: string, text: string) =>
      `<div class="check rest line" data-key="${key}"><span class="t"></span><span><button type="button" class="seg" data-act="${act}">${text}</button></span></div>`;

    /** The newest runs, each with the way to its agent. */
    function runs(view: RoutineView, now: number): string {
      if (!view.record) return "";
      const newest = [...view.runs].sort((a, b) => b.n - a.n);
      const shown = allRuns ? newest : newest.slice(0, RUNS_SHOWN);
      const rows = shown.map((run) => {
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
        return `<div class="check run line" data-key="run ${run.n}" data-run="${run.n}"><span class="t">${esc(clock(run.startedAt, now))}</span><span class="what${tone}">${run.verdict ?? "at work"}</span><span><b>run ${run.n}</b> ${esc(run.line ?? "")}${cost}</span><button type="button" class="seg" data-act="open-run" title="Its agent's conversation">open</button></div>`;
      });
      const total = totalLine(view);
      const more =
        newest.length > RUNS_SHOWN
          ? rest(
              "runs-rest",
              "more-runs",
              allRuns
                ? `show the newest ${RUNS_SHOWN}`
                : `show all ${newest.length} runs`,
            )
          : "";
      return `<h2 class="section">Runs${total ? ` <span class="what">${esc(total)}</span>` : ""}</h2>${rows.join("") || `<p class="empty">No run yet.</p>`}${more}`;
    }

    function funnelSection(view: RoutineView, now: number): string {
      const f = funnel(view, now);
      const fresh = f.events - f.seen;
      const dropped = sum(f.dropped);
      const triaged = sum(f.triaged);
      const cost = f.runs.reduce((a, r) => a + (r.dollars ?? 0), 0);
      const week = weekCost(view);
      const told = view.log.filter(
        (e) => e.kind === "told" && e.at > now - 7 * DAY,
      ).length;
      const reasons = (counts: Record<string, number>) =>
        Object.entries(counts)
          .sort((a, b) => b[1] - a[1])
          .map(([k, n]) => `${esc(k)} (${n})`)
          .join(", ");
      const stage = (name: string, n: number, note: string) =>
        `<div class="stage line" data-key="stage ${name}"><span class="name">${name}</span><span class="n">${n}</span><span class="note">${note}</span></div>`;
      return `<h2 class="section">Last 7 days <span class="what" title="${esc(week.title)}">${esc(week.text)}, ${f.runs.length} ${f.runs.length === 1 ? "run" : "runs"}</span></h2>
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
      const record = view.record;
      return `<h2 class="section">Last checks <span class="what">${record?.lastCheck ? `last ${esc(clock(record.lastCheck, now))}` : "none yet"}${record ? ` · next ${esc(next(view, now))}` : ""}</span></h2>${lines.join("") || `<p class="empty">No check yet.</p>`}`;
    }

    function checkLine(c: CheckLine, now: number): string {
      const stderr = c.stderr
        ? `<pre class="diff stderr" title="The end of what the watch script wrote to stderr"><span class="dim">stderr </span>${esc(c.stderr)}</pre>`
        : "";
      return `<div class="check line${c.outcome === "ok" ? "" : ` ${c.outcome}`}" data-key="check ${c.at}"${c.woke === null ? "" : ` data-run="${c.woke}"`}><span class="t">${esc(clock(c.at, now))}</span><span>${checkText(c)}${stderr}</span></div>`;
    }

    /**
     * The events: those that wait, under what they wait for, then the
     * newest that the gate decided on, newest first.
     */
    function events(view: RoutineView, now: number): string {
      const r = view.record;
      if (!r) return "";
      const waiting: EventRow[] = [...r.waiting, ...r.pending];
      const decided = [...view.events].reverse();
      const note = waitsFor(view, now, keeperOpen(view));
      const what = [
        waiting.length ? `${waiting.length} waiting` : "",
        // The machine lists only the newest EVENTS_LISTED.
        decided.length >= EVENTS_LISTED
          ? `the newest ${decided.length} decided`
          : decided.length
            ? `${decided.length} decided`
            : "",
      ]
        .filter(Boolean)
        .join(" · ");
      // Those that wait can be many, such as one per "run now".
      const cut = <T>(list: T[], n: number) =>
        allEvents ? list : list.slice(0, n);
      const more = (key: string, hidden: number, what: string) =>
        hidden > 0
          ? [rest(`events-rest ${key}`, "more-events", `show all ${what}`)]
          : [];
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
          ? [rest("events-rest", "more-events", "show the newest only")]
          : []),
      ];
      return `<h2 class="section">Events${what ? ` <span class="what">${what}</span>` : ""}</h2>${note ? `<p class="wait-note">${note.held ? `<span class="asks">${esc(note.text)}.</span>` : `${esc(note.text)}.`}</p>` : ""}${rows.join("") || `<p class="empty">No event yet.</p>`}`;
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
      const extra = [note, e.source === "watch" ? "" : e.source]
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

    function sandbox(view: RoutineView): string {
      const s = view.sandbox;
      const may = view.settings?.may;
      const box = s.sandbox
        ? `in the sandbox: its commands write only its own files${s.write.length ? ` and ${s.write.map((w) => `<code>${esc(w)}</code>`).join(", ")}` : ""}, and reach ${s.domains.length ? s.domains.map((d) => `<code>${esc(d)}</code>`).join(", ") : "no domain"}`
        : `<span class="bad">outside the sandbox</span>: its runs have all of Robert's rights, on any harness`;
      // The rules of may.run, which "allow for this routine" adds to (P10),
      // with RET or its button to take one out, and a line that adds one.
      // The writes come only from ROUTINE.md, which Robert or the keeper edits.
      const lines = [
        ...(may?.write ?? []).map(
          (w) =>
            `<div class="fact"><span class="name">write</span><span class="note"><code>${esc(w)}</code></span></div>`,
        ),
        ...(may?.run ?? []).map(
          (r) =>
            `<div class="fact line" data-key="may ${esc(r)}" data-may="${esc(r)}"><span class="name">run</span><span class="note"><code>${esc(r)}</code> <button type="button" class="seg" data-act="take-out" title="Take the rule out of may.run in ROUTINE.md">take out</button></span></div>`,
        ),
      ];
      const add = may
        ? `<div class="fact line" data-key="may-add"><span class="name">run</span><span class="note"><button type="button" class="seg" data-act="allow-command" title="Put a rule into may.run in ROUTINE.md">allow a command</button></span></div>`
        : "";
      // Only a run on Claude Code in a mode that asks takes the lines above.
      const says = maySays(view);
      const asks =
        says === "nothing"
          ? `<span class="bad">nothing</span>: its runs are on the profile <code>${esc(view.settings?.run.profile ?? "")}</code> in the mode that asks nothing, so they run every command and write every file with your rights, whatever the lines above say.`
          : says === "own"
            ? `as ${esc(view.asks?.harness ?? "")}'s own mode says: only Claude Code takes the lines above.`
            : `${may?.askFirst.length ? `${may.askFirst.map(esc).join(", ")}, and ` : ""}everything else. "Allow for this routine" on a run's question adds a line here too.`;
      return `<h2 class="section">May do by itself</h2>
        <div class="fact"><span class="name">sandbox</span><span class="note">${box} <span class="dim">(SANDBOX.yaml)</span> <button type="button" class="seg" data-field="sandbox">change</button></span></div>
        ${lines.join("") || `<div class="fact"><span class="name">by itself</span><span class="note">nothing beyond its folder <span class="dim">(ROUTINE.md, may)</span></span></div>`}
        ${add}
        <div class="fact"><span class="name">asks first</span><span class="note">${asks}</span></div>`;
    }

    /**
     * The changes that wait for Robert, each with its diff: a script change
     * with the approver's verdict (D14, P21), and a tidy of memory.md with
     * why it asks and the lines that it flagged as instructions to a model,
     * which no approver decides (D75).
     */
    function changes(view: RoutineView): string {
      const asks = view.changes.filter((c) => c.state === "asks");
      if (!asks.length) return "";
      // At most one tidy waits: a newer one is due only once memory.md
      // changed, and that change drops the one that waits.
      const tidies = asks.filter((c) => c.tidy).length;
      const head =
        tidies === 0
          ? 'Script changes <span class="what">wait for you</span>'
          : tidies === asks.length
            ? 'Memory tidy <span class="what">waits for you</span>'
            : 'Script changes and memory tidy <span class="what">wait for you</span>';
      return `<h2 class="section">${head}</h2>${asks
        .map((c) => {
          const what = c.tidy
            ? `<b>Memory tidy:</b> ${esc(c.reason)} <span class="asks">Why it asks:</span> ${esc(c.tidy.why)}${
                c.tidy.flagged.length
                  ? `<span class="detail">Lines that it flagged as instructions to a model:</span><pre class="memory flagged">${esc(c.tidy.flagged.join("\n"))}</pre>`
                  : ""
              }`
            : `${c.run === null ? "" : `run ${c.run}: `}${esc(c.reason)} ${
                c.approver
                  ? `The approver (${esc(c.approver.model)}) said ${c.approver.yes ? "yes" : "<b>no</b>"}: ${esc(c.approver.reason)}`
                  : "No approver answered."
              }`;
          return `<div class="fact line" data-key="change ${esc(c.id)}" data-change="${esc(c.id)}"><span class="name">${esc(c.file)}</span><span class="note">${what}<pre class="diff">${esc(c.diff)}</pre><span class="segs"><button type="button" class="seg go" data-act="apply">apply</button> <button type="button" class="seg" data-act="reject">reject</button></span></span></div>`;
        })
        .join("")}`;
    }

    /** The outside actions of unknown outcome, which ask whether they happened (P8). */
    function unknown(view: RoutineView): string {
      if (!view.unknown.length) return "";
      return `<h2 class="section">Unknown outcomes <span class="what">wait for you</span></h2>${view.unknown
        .map(
          (a) =>
            `<div class="fact line" data-key="unknown ${esc(a.key)}" data-unknown="${esc(a.key)}"><span class="name">${esc(a.key)}</span><span class="note">run ${a.run}: <code>${esc(a.command.join(" "))}</code> may have run: a crash cut it. Check whether it happened. <span class="segs"><button type="button" class="seg go" data-act="happened">it happened</button> <button type="button" class="seg" data-act="not-happened">it did not</button></span></span></div>`,
        )
        .join("")}`;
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

    function files(view: RoutineView): string {
      const memory = view.memory
        ? `<pre class="memory">${esc(view.memory)}</pre>`
        : ` <span class="dim">none yet</span>`;
      return `<h2 class="section">Files</h2>
        <div class="fact"><span class="name">file</span><span class="note"><code>${esc(view.folder)}/ROUTINE.md</code></span></div>
        <div class="fact"><span class="name">memory</span><span class="note"><code>memory.md</code>${memory}</span></div>`;
    }

    /**
     * The run of a check line, opened: its conversation while open, else its
     * closed page, on the machine where it ran (runMachine).
     */
    function openRunOf(view: RoutineView, n: number): void {
      const run = view.runs.find((r) => r.n === n);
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
      "open-routine": withRoutine((view) => {
        const line = selectedItem()?.key ?? "";
        const el = root.querySelector<HTMLElement>(
          `.line[data-key="${CSS.escape(line)}"]`,
        );
        if (el?.dataset.run) openRunOf(view, Number(el.dataset.run));
        else if (el?.dataset.event !== undefined)
          echo("This event woke no run: TAB shows its line", false, signal);
        else if (el?.dataset.may) void takeOut(view, el.dataset.may);
        else if (el?.dataset.unknown) {
          const key = el.dataset.unknown;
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
        } else if (el?.dataset.change) {
          const change = el.dataset.change;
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
        } else {
          // A row with a button, such as the setup's: RET presses its first.
          const button = el?.querySelector<HTMLElement>("button");
          if (button) button.click();
          else echo("This line opens nothing", false, signal);
        }
      }),
      "toggle-fold": () => {
        const id = root.querySelector<HTMLElement>(
          `.line[data-key="${CSS.escape(selectedItem()?.key ?? "")}"]`,
        )?.dataset.event;
        if (id === undefined) echo("Only an event folds", false, signal);
        else toggleEvent(id);
      },
      "toggle-fold-all": () => toggleEvents(),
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
      quit: () => go(root, ledger),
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
        place: start.place,
        run: RUN,
        items: ".line[data-key]",
        ...parts.keys,
      },
      signal,
    );
    bindKeys(savedKeys("routines"), savedKeys("palette"));
    const log = parts.logBook(key);

    body.addEventListener(
      "click",
      (e) => {
        const target = e.target as Element;
        // The document's listener selected nothing here while the log book
        // had the keys, which this click took (routines-log.ts).
        const line = target.closest<HTMLElement>(".line[data-key]");
        if (line) select(line.dataset.key);
        const view = routineOf(key);
        const field =
          target.closest<HTMLElement>("button[data-field]")?.dataset.field;
        if (field && view) {
          // The question of the setting that the button shows.
          const step: ChangeStep = ["schedule", "by"].includes(field)
            ? "when"
            : ["profile", "model", "effort"].includes(field)
              ? "runs-on"
              : field === "sandbox"
                ? "access"
                : "limits";
          changeRoutine(view, signal, step);
          return;
        }
        const button = target.closest<HTMLElement>("button[data-act]");
        if (button?.dataset.act === "more-events") allEvents = !allEvents;
        if (button?.dataset.act === "more-runs") allRuns = !allRuns;
        if (button?.dataset.act?.startsWith("more-")) {
          render();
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
        const el = button?.closest<HTMLElement>(".line");
        if (!button || !el || !view) return;
        const { act } = button.dataset;
        if (act === "open-run" && el.dataset.run)
          openRunOf(view, Number(el.dataset.run));
        else if (act === "take-out" && el.dataset.may)
          void takeOut(view, el.dataset.may);
        else if (act === "allow-command") allowCommand(view, signal);
        else if (el.dataset.change && (act === "apply" || act === "reject"))
          void answerChange(view, el.dataset.change, act === "apply", signal);
        else if (
          el.dataset.unknown &&
          (act === "happened" || act === "not-happened")
        )
          void markAction(view, el.dataset.unknown, act === "happened", signal);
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
