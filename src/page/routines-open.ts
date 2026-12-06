// A routine, opened: the frame's buffer at /routines/<machine>/<name>
// (ROUTINES.org, "The pages"). RET on a row of the Ledger shows it in the
// Ledger's window, and the log book beside it follows it. It shows the
// routine's settings as segments, the trial's switch, the funnel of the
// last 7 days by stage with the reasons of each drop, the last checks with
// the reason of each that did not run, its sandbox entry, what it may do by
// itself, its file, its memory, and its keeper.
//
// It is a page module as frame.ts says. The buffer holds the routine's key;
// the routine is the store's. Each view has its selection, over the lines
// that RET opens something from, and its keys, the Ledger's (ROUTINES).

import type { Change } from "../server/state.ts";
import {
  type CheckLine,
  missingLimits,
  type RoutineView,
} from "../view/routines.ts";
import {
  closedAddress,
  conversationAddress,
  findMachine,
} from "../view/view.ts";
import {
  type BufferHandle,
  followIn,
  go,
  openAllNotes,
  openAllPins,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc } from "./html.ts";
import { checkedCount, echo, type Run, registerKeys } from "./keyboard.ts";
import { ROUTINES } from "./keys.ts";
import { stateBadge } from "./routines.ts";
import {
  pauseOrResume,
  reloadRoutines,
  routineOf,
  runNow,
  talkToKeeper,
  toggleTrial,
} from "./routines-actions.ts";
import {
  clock,
  dollars,
  funnel,
  logAddress,
  next,
  span,
  sum,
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
    </span>
  </nav>
</header>
<main id="body"></main>`;

/** How many checks the page lists by themselves; the rest is one line. */
const CHECKS = 12;
/** After this long and this many runs on trial, the page suggests turning the trial off (D26). */
const TRIAL_DAYS = 14;
const TRIAL_RUNS = 10;
const DAY = 86_400_000;

/** Opens the buffer of an opened routine (frame.ts, Open). */
export function openRoutine(address: URL, _signal: AbortSignal): BufferHandle {
  const [, , machine = "", name = ""] = address.pathname
    .split("/")
    .map(decodeURIComponent);
  const key = `${machine}/${name}`;
  const views = new Set<{ changed(change?: Change): void }>();

  function view(
    root: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): ViewHandle {
    root.classList.add("routines", "routine-open");
    root.innerHTML = MARKUP;
    bindReferences(root);
    const find = (id: string) => root.querySelector(`#${id}`) as HTMLElement;
    const body = find("body");
    // The log book beside shows this routine (D4), once the frame mounted
    // this view: a change of the windows now would mount it again.
    queueMicrotask(() => {
      if (!signal.aborted) followIn(logAddress(key));
    });

    function render(): void {
      const view = routineOf(key);
      find("title").textContent = name;
      if (!view) {
        find("state").textContent = machine;
        body.innerHTML = `<p class="empty">${store.routines.at ? `No routine ${esc(name)} on ${esc(machine)}.` : "Reading the routines…"}</p>`;
        updateSelection();
        return;
      }
      find("state").innerHTML = `${stateBadge(view)} · ${esc(view.machine)}`;
      const pause = find("pause");
      pause.hidden = !view.record;
      pause.innerHTML = `${view.record?.paused ? "resume" : "pause"} <kbd data-key="pause-routine"></kbd>`;
      body.innerHTML = page(view, Date.now());
      showCommandKeys();
      updateSelection();
    }

    function page(view: RoutineView, now: number): string {
      return [
        settings(view),
        trial(view, now),
        funnelSection(view, now),
        checks(view, now),
        sandbox(view),
        files(view),
        keeper(view),
      ].join("");
    }

    const seg = (text: string, title = "") =>
      `<span class="seg"${title ? ` title="${esc(title)}"` : ""}>${text}</span>`;

    function settings(view: RoutineView): string {
      if (!view.settings)
        return `<p class="notice warn">${esc(view.error ?? "ROUTINE.md does not parse")}</p>`;
      const s = view.settings;
      const b = s.budget;
      const segs = [
        seg(s.every === null ? "pushed events" : `every ${span(s.every)}`),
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
            b.runsPerDay === null ? "" : `${b.runsPerDay} runs/day`,
            b.dollarsPerWeek === null
              ? ""
              : `${dollars(b.dollarsPerWeek)}/week`,
            b.dollarsPerRun === null ? "" : `${dollars(b.dollarsPerRun)}/run`,
          ]
            .filter(Boolean)
            .join(" · ") || "no limits",
          "The routine's limits (P12)",
        ),
      ];
      const missing = missingLimits(s);
      return `<div class="segments">${segs.join("")}</div>${missing.length ? `<p class="notice warn">ROUTINE.md names no ${missing.join(", ")}: the routine does not start without its limits (D27).</p>` : ""}`;
    }

    function trial(view: RoutineView, now: number): string {
      const r = view.record;
      if (!r) return "";
      const key = `<kbd data-key="toggle-trial"></kbd>`;
      if (!r.trial)
        return `<p class="trial-line"><button type="button" class="switch" data-command="toggle-trial" aria-pressed="false">trial off ${key}</button> Turn it on, and quiet runs show in the log book, and every outside action asks first.</p>`;
      const days = Math.floor((now - r.trial.since) / DAY);
      const runs = view.runs.filter(
        (x) => x.startedAt >= (r.trial?.since ?? 0),
      ).length;
      const suggest =
        days >= TRIAL_DAYS && runs >= TRIAL_RUNS
          ? ` <b>It ran ${runs} times in ${days} days: turn the trial off?</b>`
          : "";
      return `<p class="trial-line"><button type="button" class="switch on" data-command="toggle-trial" aria-pressed="true">trial on ${key}</button> On trial since ${esc(clock(r.trial.since, now))} (${days} d, ${runs} runs): quiet runs show in the log book, and every outside action asks first.${suggest}</p>`;
    }

    function funnelSection(view: RoutineView, now: number): string {
      const f = funnel(view, now);
      const fresh = f.events - f.seen;
      const dropped = sum(f.dropped);
      const triaged = sum(f.triaged);
      const cost = f.runs.reduce((a, r) => a + (r.dollars ?? 0), 0);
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
      return `<h2 class="section">Last 7 days <span class="what">${dollars(cost)} in ${f.runs.length} runs</span></h2>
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
        if (lines.length >= CHECKS) break;
        if (c.outcome === "ok" && c.events === c.seen && c.woke === null) {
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
      return `<div class="check line${c.outcome === "ok" ? "" : ` ${c.outcome}`}" data-key="check ${c.at}"${c.woke === null ? "" : ` data-run="${c.woke}"`}><span class="t">${esc(clock(c.at, now))}</span><span>${checkText(c)}</span></div>`;
    }

    function sandbox(view: RoutineView): string {
      const s = view.sandbox;
      const may = view.settings?.may;
      const box = s.sandbox
        ? `in the sandbox: its commands write only its own files${s.write.length ? ` and ${s.write.map((w) => `<code>${esc(w)}</code>`).join(", ")}` : ""}, and reach ${s.domains.length ? s.domains.map((d) => `<code>${esc(d)}</code>`).join(", ") : "no domain"}`
        : `<span class="bad">outside the sandbox</span>: its runs have all of Robert's rights, on any harness`;
      const items = [
        ...(may?.write ?? []).map((w) => `write <code>${esc(w)}</code>`),
        ...(may?.run ?? []).map((r) => `run <code>${esc(r)}</code>`),
      ];
      return `<h2 class="section">May do by itself</h2>
        <div class="fact"><span class="name">sandbox</span><span class="note">${box} <span class="dim">(SANDBOX.yaml)</span></span></div>
        <div class="fact"><span class="name">by itself</span><span class="note">${items.length ? items.join(" · ") : "nothing beyond its folder"} <span class="dim">(ROUTINE.md, may)</span></span></div>
        <div class="fact"><span class="name">asks first</span><span class="note">${may?.askFirst.length ? `${may.askFirst.map(esc).join(", ")}, and ` : ""}everything else${view.record?.trial ? "; on trial, every outside action asks" : ""}</span></div>`;
    }

    function files(view: RoutineView): string {
      const memory = view.memory
        ? `<pre class="memory">${esc(view.memory)}</pre>`
        : `<span class="dim">none yet</span>`;
      return `<h2 class="section">Files</h2>
        <div class="fact"><span class="name">file</span><span class="note"><code>${esc(view.folder)}/ROUTINE.md</code></span></div>
        <div class="fact"><span class="name">memory</span><span class="note"><code>memory.md</code>${memory}</span></div>`;
    }

    function keeper(view: RoutineView): string {
      const id = view.record?.keeper;
      return `<div class="fact line" data-key="keeper"><span class="name">keeper</span><span class="note">${id ? `<code>${esc(id)}</code>, ${keeperOpen(view) ? "open" : "closed: talking to it resumes it"} <kbd data-key="talk-to-keeper"></kbd>` : "none"}</span></div>`;
    }

    /** The keeper's machine label and whether its agent is open there. */
    function keeperOpen(view: RoutineView): boolean {
      const id = view.record?.keeper;
      const infos = [...store.targets.values()].map((t) => t.info);
      const target = store.targets.get(
        findMachine(infos, view.machine)?.id ?? "",
      );
      return Boolean(id && target?.agents.has(id));
    }

    /** The run of a check line, opened: its conversation while open, else its closed page. */
    function openRunOf(view: RoutineView, n: number): void {
      const run = view.runs.find((r) => r.n === n);
      if (!run) {
        echo(`Run ${n} is not among the newest runs`, false, signal);
        return;
      }
      const infos = [...store.targets.values()].map((t) => t.info);
      const target = store.targets.get(
        findMachine(infos, view.machine)?.id ?? "",
      );
      const label = target?.info.label ?? view.machine;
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
        if (line === "keeper") talkToKeeper(root, view, signal);
        else if (el?.dataset.run) openRunOf(view, Number(el.dataset.run));
        else echo("This line opens nothing", false, signal);
      }),
      "pause-routine": withRoutine((view) => pauseOrResume(view, signal)),
      "run-routine": withRoutine((view) => runNow(view, signal)),
      "toggle-trial": withRoutine((view) => toggleTrial(view, signal)),
      "talk-to-keeper": withRoutine((view) => talkToKeeper(root, view, signal)),
      reload: () => void reloadRoutines(signal),
      quit: () => go(root, "/routines"),
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    const {
      bindKeys,
      moveSelection,
      recenter,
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
      },
      signal,
    );
    bindKeys(savedKeys("routines"), savedKeys("palette"));

    const hooks = {
      changed(change?: Change) {
        if (change?.type === "routines" || change?.type === "agents") render();
        if (change?.type === "config")
          bindKeys(change.config.keys.routines, change.config.keys.palette);
      },
    };
    views.add(hooks);
    signal.addEventListener("abort", () => views.delete(hooks));
    render();
    return { snapshot: () => undefined, restored: Promise.resolve() };
  }

  return {
    title: () => `${name} · Routines`,
    view,
    live: () => routineOf(key),
    snapshot: () => undefined,
    changed: (change) => {
      for (const view of views) view.changed(change);
    },
  };
}
