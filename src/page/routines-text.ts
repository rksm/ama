// What the Routines pages say about a routine, without DOM code
// (ROUTINES.org, "The pages"): when it looks, its trigger, the week's funnel
// and cost, the next check, the tidy of memory.md, the log book's days, and
// what waits for Robert and what is new. The Ledger (routines.ts), the opened routine
// (routines-open.ts), the log book (routines-log.ts), the overview, and a
// run's conversation page (routines-run.ts) share them.

import type { RoutinesJson } from "../server/routines.ts";
import type { RichText, Span } from "../view/rich-text.ts";
import {
  dayOf,
  folderChanges,
  isPaused,
  isSilent,
  type LogEntry,
  type QuietDay,
  quietDays,
  type RoutineRunView,
  type RoutineSettings,
  type RoutineView,
  routineKey,
  runAgentId,
  runMachine,
  TIDY_DEFAULT,
  type TidySetting,
  waitNote,
} from "../view/routines.ts";
import { esc } from "./html.ts";
import { matchesWords } from "./keys.ts";
import { scheduleSays } from "./schedule-rules.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** The span of the Ledger's funnel and cost. */
export const WEEK = 7 * DAY;

/** A span, such as "5 min", "2 h", or "3 d". */
export function span(ms: number): string {
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / MIN))} min`;
  if (ms < DAY) return `${Math.round(ms / HOUR)} h`;
  return `${Math.round(ms / DAY)} d`;
}

/** A time as the log book says it: the clock today, else the weekday and the clock. */
export function clock(at: number, now: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (dayOf(at) === dayOf(now)) return time;
  const days = Math.abs(now - at) / DAY;
  const day = d.toLocaleDateString("en-GB", {
    weekday: "short",
    ...(days > 6 && { day: "numeric", month: "short" }),
  });
  return `${day} ${time}`;
}

/**
 * Robert's line with each time in it as clock() says it: the machine writes
 * a time such as a pause's end as ISO in UTC, and the log book shows local
 * times.
 */
export function localTimes(text: string, now: number): string {
  return text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, (iso) =>
    clock(Date.parse(iso), now),
  );
}

/**
 * What a routine that is on waits for while its batch holds the events that
 * passed its gate (gate.ts, batchOver), such as "2 events wait for the batch
 * until 22:31", or null.
 */
export function batchNote(view: RoutineView, now: number): string | null {
  const r = view.record;
  const batch = view.settings?.gate.batch ?? 0;
  if (view.state !== "on" || !r || r.openRun !== null) return null;
  const firstAt = view.indicator
    ? view.indicator.firstWaitingAt
    : (r.waiting[0]?.at ?? null);
  const n = view.indicator ? view.indicator.waitingCount : r.waiting.length;
  const hasDeadline = view.indicator
    ? view.indicator.waitingHasDeadline
    : r.waiting.some((e) => e.source === "deadline");
  if (firstAt === null || n === 0 || hasDeadline) return null;
  const until = firstAt + batch;
  if (until <= now) return null;
  return `${n === 1 ? "1 event waits" : `${n} events wait`} for the batch until ${clock(until, now)}`;
}

/**
 * What the events that wait wait for, as the opened routine's Events say
 * it, or null when none waits. A limit and the pause hold them all (tick.ts,
 * steps 5 and 7). Else those that passed wait for the batch, the open run,
 * the folder's changes that are not committed (`folderChanges`), or the
 * next tick, which starts a run, and those that wait for the triage get it
 * at the next tick. `held` says that a limit, such changes, or a run's
 * question holds them, which the pages mark as the Ledger marks a routine
 * that waits or asks.
 */
export function waitsFor(
  view: RoutineView,
  now: number,
): { text: string; held: boolean } | null {
  const r = view.record;
  const n = (r?.waiting.length ?? 0) + (r?.pending.length ?? 0);
  if (!r || n === 0) return null;
  const events = (n: number) =>
    n === 1 ? "1 event waits" : `${n} events wait`;
  const limit = waitNote(view);
  if (limit) return { text: limit, held: true };
  if (isPaused(r, now))
    return { text: `${events(n)} for the pause's end`, held: false };
  if (isSilent(r, now))
    return {
      text: `${events(n)} while silent (checking only; no runs or alerts)`,
      held: false,
    };
  const asks =
    view.runs.find((run) => run.n === r.openRun)?.verdict === "needs-you";
  const changes = r.openRun === null && folderChanges(view).length > 0;
  const batch = batchNote(view, now);
  const passed = !r.waiting.length
    ? ""
    : (batch ??
      `${events(r.waiting.length)} for ${
        r.openRun !== null
          ? `the end of run ${r.openRun}${asks ? ", which asks you" : ""}`
          : changes
            ? "its folder's changes to be committed"
            : "the next tick"
      }`);
  const triage = r.pending.length
    ? `${events(r.pending.length)} for the triage at the next tick`
    : "";
  return {
    text: [passed, triage].filter(Boolean).join("; "),
    held: r.waiting.length > 0 && !batch && (asks || changes),
  };
}

/** A day's heading in the log book, such as "Today, Sun 6 Dec". */
export function dayTitle(day: string, now: number): string {
  const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  const name = date.toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  if (day === dayOf(now)) return `Today, ${name}`;
  if (day === dayOf(now - DAY)) return `Yesterday, ${name}`;
  return name;
}

/**
 * When a routine checks: "every 5 min", its cron lines in words, such as
 * "Mon to Fri at 7am; Sat and Sun at 9am", or "pushed events". A view
 * from a machine whose ama predates `cron` has none.
 */
export function schedule(s: RoutineSettings): string {
  if (s.every !== null) return `every ${span(s.every)}`;
  if (!s.cron?.length) return "pushed events";
  return scheduleSays(s.cron.join("; ")).replace(/\.$/, "");
}

/** The next cron times of a routine in its zone, such as "Wed 9 Dec 07:00, Thu 07:00 (Europe/Berlin)", or "". */
export function nextTimes(view: RoutineView): string {
  const s = view.schedule;
  if (!s?.next.length) return "";
  let day = "";
  const times = s.next.map((at) => {
    const [date, time] = zonedTime(at, s.zone);
    // The day once, then only the clock on that day.
    const shown = date === day ? time : `${date} ${time}`;
    day = date;
    return shown;
  });
  return `${times.join(", ")} (${s.zone})`;
}

/**
 * A routine's trigger (D83): "none", or "on" or "off" by Robert's switch.
 * A machine whose ama predates the view's field does not say: its trigger
 * script (`watch` before D83) or its listener then make it "on".
 */
export function triggerOf(view: RoutineView): "none" | "on" | "off" {
  return (
    view.trigger ??
    (view.files.some((f) => /\/(trigger|watch|listen)$/.test(f))
      ? "on"
      : "none")
  );
}

/**
 * The refusal of a trigger's off or removal (D83), or of a schedule, names
 * the runs a day that allow it, as "--runs-per-day 288" or "allow 288":
 * that number, for "Allow N", or null.
 */
export function allowedRuns(refusal: string): number | null {
  const n = /--runs-per-day (\d+)|\ballow (\d+)/i.exec(refusal);
  return n ? Number(n[1] ?? n[2]) : null;
}

/**
 * Whether a routine is a one-time reminder (S14): a once routine with only
 * by:, without a schedule or a trigger.
 */
export function isReminder(view: RoutineView): boolean {
  const s = view.settings;
  return (
    s?.once === true &&
    s.every === null &&
    !s.cron &&
    triggerOf(view) === "none"
  );
}

/** A once routine's deadline in its zone, such as "Sat 12 Dec 18:00 (Europe/Berlin)", or "". */
export function byText(view: RoutineView): string {
  const by = view.settings?.by;
  const zone = view.schedule?.zone;
  if (by == null || !zone) return "";
  return `${zonedTime(by, zone).join(" ")} (${zone})`;
}

/** A time's day and clock in a zone, such as ["Wed 9 Dec", "07:00"]. */
function zonedTime(at: number, zone: string): [string, string] {
  const [date = "", time = ""] = new Date(at)
    .toLocaleString("en-GB", {
      timeZone: zone,
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    })
    .split(", ");
  return [date, time];
}

/**
 * When a routine looks, and what its trigger makes of it, as the Ledger's
 * row says it: "every 5 min · trigger · triage · batch 15 min". A trigger
 * that is off asks no triage, and the row's mark says that it is off.
 */
export function whenLine(view: RoutineView): string {
  const s = view.settings;
  if (!s) return "ROUTINE.md does not parse";
  if (isReminder(view))
    return byText(view) ? `reminder at ${byText(view)}` : "one-time reminder";
  const parts = [schedule(s)];
  // by goes with once only (files.ts).
  if (s.once) parts.push(byText(view) ? `once by ${byText(view)}` : "once");
  if (triggerOf(view) === "on") {
    parts.push("trigger");
    if (s.gate.triage) parts.push("triage");
  }
  if (s.gate.batch) parts.push(`batch ${span(s.gate.batch)}`);
  return parts.join(" · ");
}

/** The week's funnel of a routine: what its checks found and what woke a run. */
export interface Funnel {
  checks: number;
  failed: number;
  skipped: number;
  /** Events that the checks printed, with those seen before. */
  events: number;
  seen: number;
  /** Events that the script dropped, by reason. */
  dropped: Record<string, number>;
  /** Events that the triage dropped, by label. */
  triaged: Record<string, number>;
  passed: number;
  runs: RoutineRunView[];
}

/** The funnel of the checks and runs of the last 7 days. */
export function funnel(view: RoutineView, now: number): Funnel {
  if (view.indicator) {
    const { fresh, passed, dropped, runs } = view.indicator.funnel;
    return {
      checks: 0,
      failed: 0,
      skipped: 0,
      events: fresh,
      seen: 0,
      dropped: dropped ? { dropped } : {},
      triaged: {},
      passed,
      runs: Array.from({ length: runs }) as RoutineRunView[],
    };
  }
  const f: Funnel = {
    checks: 0,
    failed: 0,
    skipped: 0,
    events: 0,
    seen: 0,
    dropped: {},
    triaged: {},
    passed: 0,
    runs: view.runs.filter((r) => r.startedAt > now - WEEK),
  };
  const add = (to: Record<string, number>, from: Record<string, number>) => {
    for (const [k, n] of Object.entries(from)) to[k] = (to[k] ?? 0) + n;
  };
  for (const c of view.checks) {
    if (c.at <= now - WEEK) continue;
    if (c.outcome === "skipped") f.skipped++;
    else f.checks++;
    if (c.outcome === "failed") f.failed++;
    f.events += c.events;
    f.seen += c.seen;
    add(f.dropped, c.dropped);
    add(f.triaged, c.triaged);
    f.passed += c.passed;
  }
  return f;
}

export const sum = (counts: Record<string, number>) =>
  Object.values(counts).reduce((a, b) => a + b, 0);

export const dollars = (n: number) => `$${n.toFixed(2)}`;

/** The files of a routine's folder that "o" offers first, in this order. */
const FIRST = ["ROUTINE.md", "trigger", "watch", "listen", "memory.md"];
/** The files of a routine's record, in the order of "o" (store.ts, routineFiles). */
const RECORD_FILES = [
  "log.jsonl",
  "events.jsonl",
  "checks.jsonl",
  "usage.jsonl",
  "routine.json",
  "runs/",
];

/**
 * What "o" offers of a routine's files, in its order: ROUTINE.md, trigger
 * (watch before D83), listen, and memory.md, the rest of its folder's top level by name, the
 * repo's SANDBOX.yaml, then its record's folder and files. Only what its
 * machine listed. The routine's folder comes last, as openLinks's `cwd`.
 */
export function routineFiles(view: RoutineView): string[] {
  const own = `${view.folder}/`;
  const sandbox = `${view.folder.slice(0, view.folder.lastIndexOf("/"))}/SANDBOX.yaml`;
  const rank = (path: string): [number, number, string] => {
    if (path.startsWith(own)) {
      const name = path.slice(own.length);
      const first = FIRST.indexOf(name);
      return first >= 0 ? [0, first, ""] : [1, 0, name];
    }
    if (path === sandbox) return [2, 0, ""];
    // The record's folder itself is in no list, and comes first.
    const name = path.slice(path.lastIndexOf("/", path.length - 2) + 1);
    return [3, RECORD_FILES.indexOf(name) + 1, ""];
  };
  return view.files
    .map((path) => ({ path, rank: rank(path) }))
    .sort(
      (a, b) =>
        a.rank[0] - b.rank[0] ||
        a.rank[1] - b.rank[1] ||
        a.rank[2].localeCompare(b.rank[2]),
    )
    .map((f) => f.path);
}

/**
 * The dollars of all of a routine's calls of the last 7 days (its runs',
 * its triage's, its approver's, and its tidy's, as its weekly limit counts
 * them), with a "?" when a model has no price, and the title that says why.
 */
export function weekCost(view: RoutineView): { text: string; title: string } {
  const { week, weekUnpriced } = view.cost;
  return {
    text: `${dollars(week)}${weekUnpriced.length ? "?" : ""}`,
    title: `All calls of the last 7 days: runs, triage, approver, and tidy${unknownNote(weekUnpriced)}`,
  };
}

/**
 * What a routine's calls cost since its first, such as "$4.20 since 6 Dec
 * in 31 runs and 120 triage calls, of which $0.31 triage and $0.02 tidy",
 * or null before its first call.
 */
export function totalLine(view: RoutineView): string | null {
  const { since, dollars: by, triageCalls, unpriced } = view.cost;
  if (since === null) return null;
  const runs = view.record?.runs ?? 0;
  const counts = [
    `${runs} ${runs === 1 ? "run" : "runs"}`,
    triageCalls
      ? `${triageCalls} triage ${triageCalls === 1 ? "call" : "calls"}`
      : "",
  ].filter(Boolean);
  const parts = [
    by.triage ? `${dollars(by.triage)} triage` : "",
    by.approver ? `${dollars(by.approver)} approver` : "",
    by.tidy ? `${dollars(by.tidy)} tidy` : "",
  ].filter(Boolean);
  const day = new Date(since).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
  });
  return `${dollars(by.run + by.triage + by.approver + by.tidy)} since ${day} in ${counts.join(" and ")}${parts.length ? `, of which ${parts.join(" and ")}` : ""}${unknownNote(unpriced)}`;
}

/** What a cost leaves out: the calls of the models without a price. */
const unknownNote = (unpriced: string[]) =>
  unpriced.length
    ? `; without the calls of ${unpriced.join(", ")}, which ${unpriced.length === 1 ? "has" : "have"} no price, so their dollars are unknown`
    : "";

/** When the routine checks next, as the Ledger's last column says it. */
export function next(view: RoutineView, now: number): string {
  const r = view.record;
  if (!r) return "off";
  if (r.ended) return "ended";
  if (isPaused(r, now))
    return r.paused?.until == null
      ? "paused"
      : `paused to ${clock(r.paused.until, now)}`;
  if (isSilent(r, now))
    return r.silent?.until == null
      ? "silent"
      : `silent to ${clock(r.silent.until, now)}`;
  // A routine without `every` or `cron` has no next check (nextCheck null).
  if (
    r.nextCheck === null ||
    !view.settings ||
    (view.settings.every === null && !view.settings.cron)
  )
    return view.settings?.by != null
      ? `deadline ${clock(view.settings.by, now)}`
      : "on events";
  if (view.state === "late") return `due ${clock(r.nextCheck, now)}`;
  return clock(Math.max(r.nextCheck, now), now);
}

/**
 * A routine's tidy of memory.md (D75): Robert's setting, else the
 * default, also from a machine whose ama predates the tidy.
 */
export const tidyOf = (view: RoutineView): TidySetting =>
  view.record?.tidy ?? TIDY_DEFAULT;

/** When a tidy is due, in words: "every 7 d", its cron lines in words, or "only on your word". */
export function tidySchedule(schedule: TidySetting["schedule"]): string {
  if (schedule === "manual") return "only on your word";
  // The interval as Robert typed it, such as 36h, which span() would round.
  if ("every" in schedule)
    return `every${schedule.every.replace(/(\d+)([smhd])/g, (_, n, unit) => ` ${n} ${unit === "m" ? "min" : unit}`)}`;
  return scheduleSays(schedule.cron.join("; ")).replace(/\.$/, "");
}

/** The lines of memory.md, without the file's empty end. */
export const memoryLines = (memory: string | null): number =>
  memory?.trim() ? memory.trimEnd().split("\n").length : 0;

/**
 * What the opened routine's memory row says of its tidy: how one lands,
 * the last one or why it failed, and when the next may run, which it does
 * only once memory.md changed since the last (tidyDue). A machine whose ama
 * predates the tidy names no next one.
 */
export function tidySays(view: RoutineView, now: number): string {
  const last = view.record?.tidied;
  const due = view.tidyDue;
  return [
    tidyOf(view).mode === "ask"
      ? "Each tidy waits for you."
      : "A tidy lands by itself, with an undo; it asks you when it changes your lines, drops over a third and at least 5 lines, or flags a line.",
    !last
      ? "No tidy yet."
      : last.error
        ? `The last tidy failed ${clock(last.at, now)}: ${last.error}.`
        : `Last tidied ${clock(last.at, now)}.`,
    due == null
      ? ""
      : `Next ${due > now ? clock(due, now) : "now"}, once memory.md changed.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The open run of a routine, or undefined. */
export const openRun = (view: RoutineView) =>
  view.record?.openRun == null
    ? undefined
    : view.runs.find((r) => r.n === view.record?.openRun);

/** Whether an entry waits for Robert: an open run's question, a script change that asks, or an outside action of unknown outcome. */
export function waits(entry: LogEntry, view: RoutineView): boolean {
  if (entry.kind === "run")
    return entry.verdict === "needs-you" && openRun(view)?.n === entry.run;
  if (entry.kind === "asks")
    return view.changes.some(
      (c) => c.id === entry.change && c.state === "asks",
    );
  if (entry.kind === "unknown")
    return view.unknown.some((a) => a.key === entry.key && a.run === entry.run);
  return false;
}

/** Whether an entry is new: a result or a failure that Robert has not read. */
export const isNew = (entry: LogEntry, view: RoutineView) =>
  entry.kind === "run" &&
  (entry.verdict === "done" || entry.verdict === "failed") &&
  entry.at > (view.record?.readUntil ?? Infinity);

/**
 * The dismissals that still hold, by machine. Robert dismisses a machine's
 * error by its text, and the dismissal holds while the machine fails with
 * that text: another error shows, and so does the next failure after the
 * machine answered.
 */
export function dismissalsHeld(
  errors: RoutinesJson["errors"],
  dismissed: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    errors
      .filter((e) => dismissed[e.machine] === e.error)
      .map((e) => [e.machine, e.error]),
  );
}

/** What waits for Robert and what is new, over all routines, as the overview's segment counts them. */
export function counts(json: RoutinesJson): { waits: number; new: number } {
  let w = 0;
  let n = 0;
  for (const view of json.routines) {
    if (view.indicator) {
      w +=
        view.indicator.asking.changes +
        view.indicator.asking.tidies +
        view.indicator.asking.unknown +
        (view.indicator.openRun?.waits ?? 0);
      n += view.indicator.unread;
      continue;
    }
    // The changes and actions count from the view, also once their entry
    // has left the log's newest lines.
    w +=
      view.changes.filter((c) => c.state === "asks").length +
      view.unknown.length;
    for (const entry of view.log) {
      if (entry.kind === "run" && waits(entry, view)) w++;
      if (isNew(entry, view)) n++;
    }
  }
  return { waits: w, new: n };
}

/** A line of the log book: an entry of a routine, or a day's quiet work as one grey line. */
export type LogLine =
  | { kind: "entry"; view: RoutineView; entry: LogEntry; key: string }
  | { kind: "quiet"; view: RoutineView; quiet: QuietDay; key: string };

export interface LogDay {
  day: string;
  lines: LogLine[];
}

/**
 * The log book: the entries of the routines by day, newest first, and after
 * each day's entries the quiet line of each routine that checked that day.
 * A run that ended quiet is an entry only while its routine is on trial
 * (P5); else the quiet line counts it. With `waitsFirst`, as on the phone,
 * a day of its own named "Waits for you" comes first.
 */
export function logBook(
  views: readonly RoutineView[],
  waitsFirst = false,
): LogDay[] {
  const entries: Extract<LogLine, { kind: "entry" }>[] = [];
  const quiet: Extract<LogLine, { kind: "quiet" }>[] = [];
  for (const view of views) {
    const id = routineKey(view);
    for (const entry of view.log) {
      if (
        entry.kind === "run" &&
        entry.verdict === "quiet" &&
        !view.record?.trial
      )
        continue;
      entries.push({
        kind: "entry",
        view,
        entry,
        key: `${id} ${entry.kind} ${entry.at}`,
      });
    }
    for (const q of quietDays(view.checks))
      quiet.push({
        kind: "quiet",
        view,
        quiet: q,
        key: `${id} quiet ${q.day}`,
      });
  }
  entries.sort((a, b) => b.entry.at - a.entry.at);
  const days = new Map<string, LogLine[]>();
  const waiting: LogLine[] = [];
  for (const line of entries) {
    if (waitsFirst && waits(line.entry, line.view)) {
      waiting.push(line);
      continue;
    }
    const day = dayOf(line.entry.at);
    days.set(day, [...(days.get(day) ?? []), line]);
  }
  for (const line of quiet)
    days.set(line.quiet.day, [...(days.get(line.quiet.day) ?? []), line]);
  const sorted = [...days.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([day, lines]) => ({ day, lines }));
  return waiting.length
    ? [{ day: "waits", lines: waiting }, ...sorted]
    : sorted;
}

/**
 * The log book's days with only the lines that hold every word of
 * `filter`, words apart by spaces, without regard to case, in what `text`
 * reads of a line. A day without a match goes.
 */
export function filterLog(
  days: readonly LogDay[],
  filter: string,
  text: (line: LogLine) => string,
): LogDay[] {
  if (!filter.trim()) return [...days];
  const holds = (line: LogLine) => matchesWords(text(line), filter);
  return days
    .map((day) => ({ day: day.day, lines: day.lines.filter(holds) }))
    .filter((day) => day.lines.length);
}

/** A day's quiet work in words, such as "48 checks, 9 new, 8 dropped, 1 woke run 7". */
export function quietText(q: QuietDay): string {
  const parts = [`${q.checks} ${q.checks === 1 ? "check" : "checks"}`];
  if (q.failed) parts.push(`${q.failed} failed`);
  parts.push(`${q.events} new`);
  if (q.dropped) parts.push(`${q.dropped} dropped`);
  if (q.woke.length)
    parts.push(
      `woke ${q.woke.length === 1 ? "run" : "runs"} ${q.woke.join(", ")}`,
    );
  return parts.join(", ");
}

/**
 * HTML for a message's rich text, as the phone shows it: its spans as
 * tags, line breaks as <br>, and everything else escaped. A run's text is
 * untrusted, so no HTML of it passes, and a link's address is the http or
 * https one that markdown() took. The spans nest, and markdown() lists them
 * by start, longest first, so the spans inside one follow it.
 */
export function richHtml({ text, spans }: RichText): string {
  const lines = (from: number, to: number) =>
    esc(text.slice(from, to)).replaceAll("\n", "<br>");
  const render = (from: number, to: number, inside: Span[]): string => {
    let html = "";
    let at = from;
    for (let k = 0; k < inside.length; ) {
      const span = inside[k] as Span;
      const end = span.offset + span.length;
      let next = k + 1;
      while (next < inside.length && (inside[next] as Span).offset < end)
        next++;
      const content = render(span.offset, end, inside.slice(k + 1, next));
      html += lines(at, span.offset);
      html +=
        span.type === "bold"
          ? `<b>${content}</b>`
          : span.type === "italic"
            ? `<i>${content}</i>`
            : span.type === "code"
              ? `<code>${esc(text.slice(span.offset, end))}</code>`
              : span.type === "pre"
                ? `<pre>${esc(text.slice(span.offset, end))}</pre>`
                : `<a href="${esc(span.url)}" target="_blank" rel="noopener noreferrer">${content}</a>`;
      at = end;
      k = next;
    }
    return html + lines(at, to);
  };
  return render(0, text.length, spans);
}

/**
 * The routine and run of an agent on `machine`, from its record's link (the
 * record's routine). The link names the routine as it was called when the
 * run started, which a rename changed since, so the run's agent finds it:
 * <name>-r<n>, as runAgentId made it. A run from before a move finds its
 * routine on its new machine (runMachine).
 */
export function runOf(
  json: RoutinesJson,
  machine: string,
  link: { name: string; run: number } | undefined,
): { view: RoutineView; run: RoutineRunView } | undefined {
  if (!link) return undefined;
  const agent = `${link.name}-r${link.run}`;
  for (const view of json.routines) {
    const ran =
      (view.record && runMachine(view.record, link.run)) ?? view.machine;
    if (ran !== machine) continue;
    const run = view.runs.find((r) => r.n === link.run && r.agent === agent);
    if (run) return { view, run };
  }
  return undefined;
}

/**
 * Whether an agent on `machine` with `link` belongs to a known routine in
 * `json`, and whether its verdict is "needs-you": works for both full views
 * and feed-backed indicator views without loading routine history.
 */
export function runNeedsYou(
  json: RoutinesJson,
  machine: string,
  link: { name: string; run: number } | undefined,
): { needsYou: boolean } | undefined {
  if (!link) return undefined;
  const full = runOf(json, machine, link);
  if (full) return { needsYou: full.run.verdict === "needs-you" };
  const agent = `${link.name}-r${link.run}`;
  for (const view of json.routines) {
    if (!view.indicator || !view.record) continue;
    const ran = runMachine(view.record, link.run) ?? view.machine;
    if (ran !== machine) continue;
    if (
      view.indicator.openRun?.n === link.run &&
      view.indicator.openRun.agent === agent
    ) {
      return { needsYou: view.indicator.openRun.verdict === "needs-you" };
    }
    if (
      link.run >= 1 &&
      link.run <= view.record.runs &&
      runAgentId(view.record, link.run) === agent
    ) {
      return { needsYou: false };
    }
  }
  return undefined;
}
