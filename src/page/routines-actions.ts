// What Robert does to a routine from the Routines pages (ROUTINES.org, "The
// pages"): pause or resume it, run it now, switch its trial, pick or clear
// its approver, tidy its memory.md and set how and when it tidies (D75),
// answer a script change, talk to its keeper, and read its machine's timer
// log. Its rename, move, and removal are questions in the palette
// (routines-prompts.ts). Each action goes to the server's
// route (src/server/routines.ts), which answers the routines anew; the
// store hears them through the stream too.

import type { ApproverModels } from "../server/models.ts";
import type {
  RoutineAction,
  RoutinesJson,
  TidyOutcome,
} from "../server/routines.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  folderChanges,
  isPaused,
  isSilent,
  keeperId,
  type RoutineView,
  routineKey,
  scheduleOf,
  TIDY_DEFAULT,
  type TidySetting,
} from "../view/routines.ts";
import { conversationAddress, findMachine } from "../view/view.ts";
import { logHref } from "./agent-links.ts";
import { getJson, postJson } from "./agent-panel.ts";
import { askConfirm } from "./confirm-dialog.ts";
import { followInOtherWindow, go } from "./frame.ts";
import { echo, openLinks } from "./keyboard.ts";
import { openPalette } from "./palette.ts";
import { routineFiles, tidyOf, tidySchedule } from "./routines-text.ts";
import { savedOpenFiles } from "./start.ts";
import { store } from "./store.ts";

const HOUR = 3_600_000;

/** How often an open Routines page renews its server-side detail lease. */
const WATCH_RENEW_MS = 45_000;

/**
 * Tells the server that a Routines page is open and needs full RoutineViews
 * until `signal` aborts. Renews the lease while open and releases it on abort.
 */
export function watchRoutinesDetail(signal: AbortSignal): void {
  if (signal.aborted) return;
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const send = (hold: boolean) => {
    void fetch("/api/routines/watch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, hold }),
      keepalive: !hold,
    }).catch(() => {
      // Offline or older server without /watch: ignore; next renewal retries.
    });
  };
  send(true);
  const timer = setInterval(() => send(true), WATCH_RENEW_MS);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(timer);
    send(false);
  };
  window.addEventListener(
    "pagehide",
    (e) => {
      if (!e.persisted) release();
    },
    { signal },
  );
  window.addEventListener(
    "pageshow",
    (e) => {
      if (e.persisted && !released) send(true);
    },
    { signal },
  );
  signal.addEventListener("abort", release, { once: true });
}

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

const actionUrl = (view: RoutineView, action: RoutineAction) =>
  `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/${action}`;

/** Posts an action of a routine, and says how it went. */
export async function routineAction(
  view: RoutineView,
  action: RoutineAction,
  body: object,
  done: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    // The stream brings the routines that the server answers.
    await postJson<RoutinesJson>(actionUrl(view, action), body, signal);
    if (done) echo(done, false, signal);
  } catch (err) {
    echo(`${view.name}: ${errorMessage(err)}`, false, signal);
  }
}

/**
 * Robert's answer to a change that waits for him (P21, D75): a script change,
 * or a tidy of memory.md, which the machine applies only while memory.md is
 * still the file that the tidy read.
 */
export function answerChange(
  view: RoutineView,
  change: string,
  apply: boolean,
  signal: AbortSignal,
): Promise<void> {
  const tidy = view.changes.some((c) => c.id === change && c.tidy);
  return routineAction(
    view,
    "answer",
    { change, apply },
    `${apply ? "Applied" : "Rejected"} the ${tidy ? `tidy of ${view.name}'s memory.md` : `change of ${view.name}`}`,
    signal,
  );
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
  const held =
    folderChanges(view).length > 0
      ? "; no run starts while its folder has changes that are not committed"
      : "";
  void routineAction(
    view,
    "resume",
    { catchUp: true },
    view.record
      ? `Turned ${view.name} on again`
      : `Turned ${view.name} on, on trial${held}`,
    signal,
  );
}

/**
 * Turns an off or ended routine on, pauses or silences an active one (with a confirm
 * dialog when pausing an open run, and a warning when silencing one), or
 * resumes/switches a silent or paused routine.
 */
export function pauseOrResume(view: RoutineView, signal: AbortSignal): void {
  if (!view.record || view.record.ended) {
    turnOn(view, signal);
    return;
  }
  const now = Date.now();
  const paused = isPaused(view.record, now);
  const silent = isSilent(view.record, now);
  const running = view.record.openRun;

  const doPause = async (until: number | null, what: string) => {
    if (running !== null) {
      const yes = await askConfirm(
        {
          question: `Pause ${view.name} and stop run ${running}?`,
          title: `${view.name} on ${view.machine}`,
          detail: `Run ${running} is currently running. Pausing stops it immediately, stops trigger scripts and listeners, and sends no notifications.`,
          yes: `Pause and stop run ${running}`,
        },
        signal,
      );
      if (!yes) return;
    }
    await routineAction(
      view,
      "pause",
      { until },
      running !== null
        ? `Paused ${view.name} ${what} (stopped run ${running})`
        : `Paused ${view.name} ${what}`,
      signal,
    );
  };

  const doSilent = (until: number | null, what: string) =>
    void routineAction(
      view,
      "silent",
      { until },
      running !== null
        ? `Silenced ${view.name} ${what} — warning: run ${running} is still running and will finish`
        : `Silenced ${view.name} ${what} (checking only, no runs or alerts)`,
      signal,
    );

  if (paused || silent) {
    const resume = (catchUp: boolean) => () =>
      void routineAction(
        view,
        "resume",
        { catchUp },
        `Resumed ${view.name}`,
        signal,
      );
    const items = [
      {
        label: "Resume, and catch up",
        detail: silent
          ? "A run takes the events collected while silent"
          : "Start checking again and take any waiting events",
        run: resume(true),
      },
      {
        label: "Resume without a catch-up",
        detail: silent
          ? "Drop the events collected while silent"
          : "Start checking again and drop any waiting events",
        run: resume(false),
      },
      silent
        ? {
            label: "Switch to paused (for good)",
            detail:
              running !== null
                ? `Stops run ${running} immediately; stops trigger scripts and listeners`
                : "Stop trigger scripts and listeners too — nothing runs",
            run: () => void doPause(null, "for good"),
          }
        : {
            label: "Switch to silent (for good)",
            detail:
              "Trigger scripts & listeners collect events (AMA_ROUTINE_SILENT=1); no runs or alerts",
            run: () => doSilent(null, "for good"),
          },
    ];
    openPalette(
      items,
      silent
        ? `${view.name} is silent (checking only; no runs or alerts)`
        : `${view.name} is paused (nothing runs)`,
      { signal },
    );
    return;
  }

  const pauseDetail =
    running !== null
      ? `Stops run ${running} immediately (asks first); stops trigger scripts, listeners, and alerts`
      : "Nothing runs: stops trigger scripts, listeners, runs, and alerts";
  const silentDetail =
    running !== null
      ? `Trigger scripts & listeners continue; no runs or alerts (warning: run ${running} will finish)`
      : "Trigger scripts & listeners keep collecting events; no runs or alerts";
  openPalette(
    [
      ...PAUSE_SPANS.map((span) => ({
        label: `Pause ${span.label}`,
        detail: pauseDetail,
        run: () => void doPause(span.until(), span.what),
      })),
      ...PAUSE_SPANS.map((span) => ({
        label: `Silence ${span.label}`,
        detail: silentDetail,
        run: () => doSilent(span.until(), span.what),
      })),
    ],
    running !== null
      ? `Pause or silence ${view.name} — warning: run ${running} is running`
      : `Pause or silence ${view.name}`,
    { signal },
  );
}

/**
 * How long P pauses or silences: the pick's words, the time it holds until
 * (null for good) from the moment of the pick, and the echo area's words.
 */
const PAUSE_SPANS: {
  label: string;
  until: () => number | null;
  what: string;
}[] = [
  { label: "for an hour", until: () => Date.now() + HOUR, what: "for an hour" },
  {
    label: "until tomorrow 08:00",
    until: () => new Date().setHours(24 + 8, 0, 0, 0),
    what: "until tomorrow",
  },
  { label: "for good", until: () => null, what: "for good" },
];

/**
 * P on a workspace's heading (D79): pauses each of its routines that is on
 * and not paused, with one question for how long and, when that stops open
 * runs, one confirm that names them all (D51), or resumes them all when all
 * are paused. The echo area names what it did, and each routine that its
 * machine refused.
 */
export function pauseOrResumeAll(
  workspace: string,
  views: RoutineView[],
  signal: AbortSignal,
): void {
  const now = Date.now();
  const on = views.filter((v) => v.record && !v.record.ended);
  if (!on.length) {
    echo(
      `No routine of ${workspace} is on: P on a routine turns it on`,
      false,
      signal,
    );
    return;
  }
  const paused = (v: RoutineView) => !!v.record && isPaused(v.record, now);
  if (on.every(paused)) {
    const resume = (catchUp: boolean) => () =>
      void actOnAll(on, "resume", { catchUp }, "Resumed", "");
    openPalette(
      [
        {
          label: "Resume all, and catch up",
          detail: "Start checking again and take any waiting events",
          run: resume(true),
        },
        {
          label: "Resume all without a catch-up",
          detail: "Start checking again and drop any waiting events",
          run: resume(false),
        },
      ],
      `Every routine of ${workspace} is paused`,
      { signal },
    );
    return;
  }
  const pausing = on.filter((v) => !paused(v));
  /** The open runs of `views`, as "run 4 of feed-watch". */
  const openRuns = (views: RoutineView[]) =>
    views.flatMap((v) =>
      v.record?.openRun != null ? [`run ${v.record.openRun} of ${v.name}`] : [],
    );
  const runs = openRuns(pausing);
  const detail = runs.length
    ? `Stops ${runs.join(", ")} immediately (asks first); stops trigger scripts, listeners, runs, and alerts`
    : "Nothing runs: stops trigger scripts, listeners, runs, and alerts";
  const pause = async (span: (typeof PAUSE_SPANS)[number]) => {
    // A run may have started while the list showed: the confirm asks about
    // the routines as they are when he picks.
    const current = pausing.map((v) => routineOf(routineKey(v)) ?? v);
    const running = openRuns(current);
    const until = span.until();
    if (
      running.length &&
      !(await askConfirm(
        {
          question: `Pause ${workspace} and stop ${running.join(", ")}?`,
          title: `${current.length} ${current.length === 1 ? "routine" : "routines"} of ${workspace}`,
          detail: `Pausing stops ${running.join(", ")} immediately, stops trigger scripts and listeners, and sends no notifications.`,
          yes: `Pause and stop ${running.length === 1 ? "1 run" : `${running.length} runs`}`,
        },
        signal,
      ))
    )
      return;
    await actOnAll(current, "pause", { until }, "Paused", ` ${span.what}`);
  };
  openPalette(
    PAUSE_SPANS.map((span) => ({
      label: `Pause ${span.label}`,
      detail,
      run: () => void pause(span),
    })),
    `Pause ${pausing.map((v) => v.name).join(", ")} of ${workspace}${runs.length ? ` — warning: ${runs.join(", ")} running` : ""}`,
    { signal },
  );
}

/**
 * Posts one action to each routine, one after another, each to its own
 * machine, and says in the echo area which it did and which a machine
 * refused, such as "Paused a, b for an hour; agent-1 refused c: …". Once
 * Robert confirmed it, it runs to its end and says so also after he left
 * the Ledger, so it takes no view's signal.
 */
async function actOnAll(
  views: RoutineView[],
  action: RoutineAction,
  body: object,
  did: string,
  how: string,
): Promise<void> {
  const done: string[] = [];
  const refused: string[] = [];
  for (const view of views) {
    try {
      await postJson<RoutinesJson>(actionUrl(view, action), body);
      done.push(view.name);
    } catch (err) {
      refused.push(
        `${view.machine} refused ${view.name}: ${errorMessage(err)}`,
      );
    }
  }
  echo(
    [done.length ? `${did} ${done.join(", ")}${how}` : "", ...refused]
      .filter(Boolean)
      .join("; "),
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

/** The routines whose tidy at Robert's word runs, by key: a second press sends none. */
const tidying = new Set<string>();

/**
 * "Tidy now" (D75): a tidy of memory.md at once, also on manual and with an
 * unchanged file. It takes as long as a model's call, and then echoes what
 * it came to until the next echo.
 */
export async function tidyNow(
  view: RoutineView,
  signal: AbortSignal,
): Promise<void> {
  if (!isOn(view, signal)) return;
  const hasMemory = view.indicator
    ? view.indicator.hasMemory
    : Boolean(view.memory?.trim());
  if (!hasMemory) {
    echo(`${view.name} has no memory.md to tidy`, false, signal);
    return;
  }
  const key = routineKey(view);
  if (tidying.has(key)) {
    echo(`The tidy of ${view.name}'s memory.md still runs`, false, signal);
    return;
  }
  tidying.add(key);
  echo(`Tidying ${view.name}'s memory.md…`, true, signal);
  // The tidy runs on when Robert leaves the routine, so the guard and the
  // echo of its outcome outlive the view.
  try {
    const { text } = await postJson<RoutinesJson & TidyOutcome>(
      `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/tidy`,
      {},
    );
    echo(text, true);
  } catch (err) {
    echo(`${view.name}: ${errorMessage(err)}`, true);
  } finally {
    tidying.delete(key);
  }
}

/** Switches how a routine's tidy lands: by itself (auto), or after Robert's Apply (ask). */
export function toggleTidyMode(view: RoutineView, signal: AbortSignal): void {
  if (!isOn(view, signal)) return;
  const mode = tidyOf(view).mode === "auto" ? "ask" : "auto";
  void routineAction(
    view,
    "memory",
    { mode },
    mode === "ask"
      ? `${view.name}: each tidy of memory.md waits for you`
      : `${view.name}: a tidy of memory.md lands by itself`,
    signal,
  );
}

/**
 * Picks when a routine tidies memory.md, in the palette: every day, week,
 * or 30 days, or only on Robert's word, with the one that holds checked.
 * Typed words filter the list; a time such as 3d, or cron lines in the
 * routine's zone, make an entry of their own, as the schedule field of
 * "Start routine" reads them (scheduleOf).
 */
export function pickTidySchedule(view: RoutineView, signal: AbortSignal): void {
  if (!isOn(view, signal)) return;
  const now = tidyOf(view).schedule;
  const same = (a: TidySetting["schedule"], b: TidySetting["schedule"]) =>
    JSON.stringify(a) === JSON.stringify(b);
  const entry = (schedule: TidySetting["schedule"], detail = "") => ({
    label: `${tidySchedule(schedule)}${same(schedule, TIDY_DEFAULT.schedule) ? " · default" : ""}`,
    detail,
    checked: same(schedule, now),
    run: () =>
      void routineAction(
        view,
        "memory",
        { schedule },
        `${view.name} tidies memory.md ${tidySchedule(schedule)}`,
        signal,
      ),
  });
  const offered: TidySetting["schedule"][] = [
    { every: "1d" },
    { every: "7d" },
    { every: "30d" },
  ];
  const entries = [
    ...offered.map((schedule) => entry(schedule)),
    entry("manual", "manual: Tidy now, or ama routine tidy"),
  ];
  // A schedule that Robert typed before stays on the list.
  if (!entries.some((e) => e.checked)) entries.unshift(entry(now));
  openPalette(
    entries,
    `When ${view.name} tidies memory.md: pick, or type a time such as 3d, or cron lines`,
    {
      start: Math.max(
        0,
        entries.findIndex((e) => e.checked),
      ),
      forTyped: (typed) => {
        // Words filter the list: no cron line is only letters.
        if (/^[a-z\s;]*$/i.test(typed)) return undefined;
        const { every, cron } = scheduleOf(typed);
        const schedule = every ? { every } : { cron };
        return entry(schedule, every ? `every ${every}` : cron.join("; "));
      },
      signal,
    },
  );
}

export function runNow(view: RoutineView, signal: AbortSignal): void {
  if (!isOn(view, signal)) return;
  if (view.record?.ended) {
    echo(
      `${view.name} ended: give it a new by:, and turn it on`,
      false,
      signal,
    );
    return;
  }
  void routineAction(view, "run", {}, `Asked ${view.name} for a run`, signal);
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
