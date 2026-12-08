// A routine, opened: the frame's buffer at /routines/<machine>/<name>
// (ROUTINES.org, "The pages"). RET on a row of the Ledger shows it in the
// Ledger's window, and the log book, the page's other part
// (routines-log.ts), shows this routine. It shows the
// routine's settings as segments, the trial's switch, the approver of its
// script changes with its pick and clear (P25), the funnel of the
// last 7 days by stage with the reasons of each drop, the last checks with
// the reason of each that did not run, the script changes that wait for
// Robert with the approver's verdict (P21), the outside actions of unknown
// outcome, which ask whether they happened (P8), its events, its sandbox
// entry, what it may do by itself, whose rules of may.run Robert can take
// out (P10), its file, its memory, and its keeper.
//
// The events are those that wait, with what they wait for, and then the
// newest that the gate decided on, with what it made of each. The view's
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
import { askConfirm, confirmDialogKey } from "./confirm-dialog.ts";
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
  clearApprover,
  keeperOpen,
  markAction,
  moveRoutine,
  openRoutineFiles,
  pauseOrResume,
  pickApprover,
  reloadRoutines,
  removeRoutine,
  routineAction,
  routineOf,
  runNow,
  showTimerLog,
  talkToKeeper,
  toggleLimits,
  toggleTrial,
} from "./routines-actions.ts";
import {
  allowCommand,
  changeRoutine,
  renameRoutine,
} from "./routines-forms.ts";
import { routinesPage } from "./routines-log.ts";
import {
  byText,
  clock,
  dollars,
  funnel,
  isReminder,
  next,
  nextTimes,
  schedule,
  span,
  sum,
  totalLine,
  waitsFor,
  weekCost,
} from "./routines-text.ts";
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
      return [
        settings(view),
        modeBanner(view, now),
        trial(view, now),
        limitsLine(view),
        approver(view),
        funnelSection(view, now),
        changes(view),
        unknown(view),
        events(view, now),
        checks(view, now),
        sandbox(view),
        files(view),
        keeper(view),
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

    const seg = (text: string, title = "") =>
      `<span class="seg"${title ? ` title="${esc(title)}"` : ""}>${text}</span>`;

    function settings(view: RoutineView): string {
      if (!view.settings)
        return `<p class="notice warn">${esc(view.error ?? "ROUTINE.md does not parse")}</p>`;
      const s = view.settings;
      const b = s.budget;
      // The tick counts them in the machine's day and week each minute.
      const use = view.record?.use;
      const reminder = isReminder(view);
      const segs = [
        ...(reminder
          ? [
              seg(
                `reminder at ${esc(byText(view))}`,
                "It runs once, at its deadline",
              ),
            ]
          : (s.cron?.map((line) => seg(`cron ${esc(line)}`)) ?? [
              seg(esc(schedule(s))),
            ])),
        s.tz ? seg(esc(s.tz), "The zone of its cron times and its digest") : "",
        s.late
          ? seg(
              `late ${span(s.late)}`,
              "How late a missed cron time may still run",
            )
          : "",
        s.once && !reminder
          ? seg(
              `once · by ${esc(byText(view))}`,
              "It ends after a run that is not quiet, or after its deadline's run",
            )
          : "",
        s.gate.batch ? seg(`batch ${span(s.gate.batch)}`) : "",
        s.gate.triage
          ? seg(
              `triage: ${esc(s.gate.triage.wakeOn.join(", "))}`,
              s.gate.triage.ask,
            )
          : "",
        seg(
          `run ${esc([s.run.model, s.run.effort].filter(Boolean).join(" · ") || s.run.profile)}`,
          `profile ${s.run.profile}`,
        ),
        s.run.maxMinutes === null ? "" : seg(`≤ ${s.run.maxMinutes} min a run`),
        seg(
          s.tell.at === "now" ? "tells at once" : `digest ${esc(s.tell.time)}`,
        ),
        seg(
          [
            b.runsPerDay === null
              ? ""
              : `${use?.runs ?? 0} of ${b.runsPerDay} runs today`,
            b.dollarsPerWeek === null
              ? ""
              : `${dollars(use?.dollars ?? 0)} of ${dollars(b.dollarsPerWeek)} this week`,
            b.dollarsPerRun === null ? "" : `${dollars(b.dollarsPerRun)}/run`,
          ]
            .filter(Boolean)
            .join(" · ") || "no limits",
          "The routine's limits and what it used of them (P12)",
        ),
      ];
      const missing = missingLimits(s);
      const total = totalLine(view);
      const times = nextTimes(view);
      return `<div class="segments">${segs.join("")}</div>${times ? `<p class="total">Next: ${esc(times)}.</p>` : ""}${total ? `<p class="total">${esc(total)}.</p>` : ""}${missing.length ? `<p class="notice warn">ROUTINE.md names no ${missing.join(", ")}: the routine does not start without its limits (D27).</p>` : ""}`;
    }

    function trial(view: RoutineView, now: number): string {
      const r = view.record;
      if (!r) return "";
      const key = `<kbd data-key="toggle-trial"></kbd>`;
      if (!r.trial)
        return `<p class="trial-line"><button type="button" class="switch" data-command="toggle-trial" aria-pressed="false">trial off ${key}</button> Turn it on, and quiet runs show in the log book too.</p>`;
      const days = Math.floor((now - r.trial.since) / DAY);
      const runs = view.runs.filter(
        (x) => x.startedAt >= (r.trial?.since ?? 0),
      ).length;
      const suggest =
        days >= TRIAL_DAYS && runs >= TRIAL_RUNS
          ? ` <b>It ran ${runs} times in ${days} days: turn the trial off?</b>`
          : "";
      return `<p class="trial-line"><button type="button" class="switch on" data-command="toggle-trial" aria-pressed="true">trial on ${key}</button> On trial since ${esc(clock(r.trial.since, now))} (${days} d, ${runs} runs): quiet runs show in the log book too.${suggest}</p>`;
    }

    /** The switch of the limits between runs, and what a soft routine passed. */
    function limitsLine(view: RoutineView): string {
      const r = view.record;
      if (!r) return "";
      const key = `<kbd data-key="toggle-limits"></kbd>`;
      if (!r.soft)
        return `<p class="trial-line"><button type="button" class="switch" data-command="toggle-limits" aria-pressed="false">limits hard ${key}</button> Its runs per day, dollars per week, and the machine's share hold it once reached.</p>`;
      const over = overNote(r);
      return `<p class="trial-line"><button type="button" class="switch on" data-command="toggle-limits" aria-pressed="true">limits soft ${key}</button> Past its runs per day, dollars per week, or the machine's share, its runs go on, and you hear of each once a day for the runs, once a week for the rest.</p>${over ? `<p class="notice over">${esc(over)}.</p>` : ""}`;
    }

    /**
     * The approver of its script changes (P25), as the machine names it:
     * the routine's own, in the switch's amber, with its clear, else the
     * machine's config.yaml's, else none. A click picks its own.
     */
    function approver(view: RoutineView): string {
      // An older machine does not say, and "none" would be wrong there.
      if (!view.record || view.approver === undefined) return "";
      const a = view.approver;
      const own = a?.own === true;
      const label = !a
        ? "approver: none"
        : own
          ? `approver: ${a.model} · ${a.effort}`
          : `approver: the machine's (${a.model} · ${a.effort})`;
      const note = own
        ? "It approves the runs' script changes; a no asks you."
        : a
          ? "From the machine's config.yaml. Pick one for this routine alone."
          : "Script changes ask you. Pick a model to approve them.";
      const clear = own
        ? `<button type="button" class="switch" data-command="clear-approver">clear <kbd data-key="clear-approver"></kbd></button>`
        : "";
      return `<p class="trial-line approver-line"><button type="button" class="switch${own ? " on" : ""}" data-command="pick-approver" title="Pick the routine's own approver">${esc(label)} <kbd data-key="pick-approver"></kbd></button>${clear} ${note}</p>`;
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
      const rows = [
        ...waiting.map((e) => eventRow(view, e, true, now)),
        ...decided.map((e) => eventRow(view, e, false, now)),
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
        <div class="fact"><span class="name">sandbox</span><span class="note">${box} <span class="dim">(SANDBOX.yaml)</span></span></div>
        ${lines.join("") || `<div class="fact"><span class="name">by itself</span><span class="note">nothing beyond its folder <span class="dim">(ROUTINE.md, may)</span></span></div>`}
        ${add}
        <div class="fact"><span class="name">asks first</span><span class="note">${asks}</span></div>`;
    }

    /** The script changes that wait for Robert, with the approver's verdict and the diff (D14, P21). */
    function changes(view: RoutineView): string {
      const asks = view.changes.filter((c) => c.state === "asks");
      if (!asks.length) return "";
      return `<h2 class="section">Script changes <span class="what">wait for you</span></h2>${asks
        .map((c) => {
          const approver = c.approver
            ? `The approver (${esc(c.approver.model)}) said ${c.approver.yes ? "yes" : "<b>no</b>"}: ${esc(c.approver.reason)}`
            : "No approver answered.";
          return `<div class="fact line" data-key="change ${esc(c.id)}" data-change="${esc(c.id)}"><span class="name">${esc(c.file)}</span><span class="note">${c.run === null ? "" : `run ${c.run}: `}${esc(c.reason)} ${approver}<pre class="diff">${esc(c.diff)}</pre><span class="segs"><button type="button" class="seg go" data-act="apply">apply</button> <button type="button" class="seg" data-act="reject">reject</button></span></span></div>`;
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

    function answerChange(view: RoutineView, change: string, apply: boolean) {
      void routineAction(
        view,
        "answer",
        { change, apply },
        `${apply ? "Applied" : "Rejected"} the change of ${view.name}`,
        signal,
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

    function files(view: RoutineView): string {
      const memory = view.memory
        ? `<pre class="memory">${esc(view.memory)}</pre>`
        : ` <span class="dim">none yet</span>`;
      return `<h2 class="section">Files</h2>
        <div class="fact"><span class="name">file</span><span class="note"><code>${esc(view.folder)}/ROUTINE.md</code></span></div>
        <div class="fact"><span class="name">memory</span><span class="note"><code>memory.md</code>${memory}</span></div>`;
    }

    function keeper(view: RoutineView): string {
      const id = keeperId(view.name);
      // A routine that is on names its keeper, unless it has none: Robert
      // made it without one, or renamed or moved it since.
      const state = keeperOpen(view)
        ? `<code>${esc(id)}</code>, open`
        : view.record && view.record.keeper === null
          ? `none: talking to it starts <code>${esc(id)}</code>, who reads the routine first`
          : `<code>${esc(id)}</code>, not open: talking to it resumes it, or starts it`;
      return `<div class="fact line" data-key="keeper"><span class="name">keeper</span><span class="note">${state} <kbd data-key="talk-to-keeper"></kbd></span></div>`;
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
        if (line === "keeper") void talkToKeeper(root, view, signal);
        else if (el?.dataset.run) openRunOf(view, Number(el.dataset.run));
        else if (el?.dataset.event !== undefined)
          echo("This event woke no run: TAB shows its line", false, signal);
        else if (el?.dataset.may) void takeOut(view, el.dataset.may);
        else if (line === "may-add") allowCommand(view, signal);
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
          openPalette(
            [
              { label: "apply", run: () => answerChange(view, change, true) },
              { label: "reject", run: () => answerChange(view, change, false) },
            ],
            "The script change",
            { signal },
          );
        } else echo("This line opens nothing", false, signal);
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
        dialogKey: confirmDialogKey,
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
        const button = target.closest<HTMLElement>("button[data-act]");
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
        const view = routineOf(key);
        if (!button || !el || !view) return;
        const { act } = button.dataset;
        if (act === "open-run" && el.dataset.run)
          openRunOf(view, Number(el.dataset.run));
        else if (act === "take-out" && el.dataset.may)
          void takeOut(view, el.dataset.may);
        else if (act === "allow-command") allowCommand(view, signal);
        else if (el.dataset.change && (act === "apply" || act === "reject"))
          answerChange(view, el.dataset.change, act === "apply");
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
