import { expect, test } from "bun:test";
import { fixtureRoutines } from "../view/fixtures/routines.ts";
import { markdown, plain } from "../view/rich-text.ts";
import {
  type RoutineEvent,
  type RoutineRecord,
  type RoutineRun,
  type RoutineSettings,
  type RoutineView,
  routineRowFromView,
  routineViewFromRow,
  TIDY_DEFAULT,
} from "../view/routines.ts";
import {
  allowedRuns,
  batchNote,
  clock,
  counts,
  dismissalsHeld,
  filterLog,
  funnel,
  isReminder,
  localTimes,
  logBook,
  memoryLines,
  next,
  nextTimes,
  richHtml,
  routineFiles,
  runNeedsYou,
  runOf,
  sum,
  tidyOf,
  tidySays,
  tidySchedule,
  totalLine,
  triggerOf,
  waitsFor,
  weekCost,
  whenLine,
} from "./routines-text.ts";

const now = Date.now();
const json = (routines = fixtureRoutines(now)) => ({
  routines,
  errors: [],
  removed: [],
  at: now,
});

test("what waits: bike-watch's open question and its script change, slack-watch's tidy, and infra-guard's unknown action; what is new: mail-filer's result", () => {
  expect(counts(json())).toEqual({ waits: 4, new: 1 });
  const routines = fixtureRoutines(now);
  for (const c of routines.flatMap((r) => r.changes)) c.state = "applied";
  expect(counts(json(routines)).waits).toBe(2);
  // An unknown action counts also once its entry has left the log.
  for (const r of routines) r.log = r.log.filter((e) => e.kind !== "unknown");
  expect(counts(json(routines)).waits).toBe(2);
  for (const r of routines) r.unknown = [];
  expect(counts(json(routines)).waits).toBe(1);
});

test("the phone's log book shows what waits first, and a quiet run only on trial", () => {
  const routines = fixtureRoutines(now);
  const [first, ...days] = logBook(routines, true);
  expect(first?.day).toBe("waits");
  expect(first?.lines.map((l) => l.view.name)).toEqual([
    "slack-watch",
    "bike-watch",
    "infra-guard",
    "bike-watch",
  ]);
  const quietRuns = days
    .flatMap((d) => d.lines)
    .filter((l) => l.kind === "entry")
    .filter((l) => l.entry.kind === "run" && l.entry.verdict === "quiet");
  expect(quietRuns.length).toBeGreaterThan(0);
  expect(quietRuns.every((l) => l.view.record?.trial)).toBe(true);
  expect(logBook(routines)[0]?.day).not.toBe("waits");
});

test("the log book's filter keeps the lines that hold every word, without regard to case, and drops a day without a match", () => {
  const days = logBook(fixtureRoutines(now));
  const text = (line: (typeof days)[number]["lines"][number]) =>
    `${line.view.name} ${line.kind} ${line.key}`;
  expect(filterLog(days, "  ", text)).toEqual(days);
  const quiet = filterLog(days, "BIKE quiet", text);
  const lines = quiet.flatMap((d) => d.lines);
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.every((l) => l.view.name === "bike-watch")).toBe(true);
  expect(lines.every((l) => l.kind === "quiet")).toBe(true);
  const newest = days[0]?.lines[0];
  expect(filterLog(days, newest?.key ?? "", text)).toEqual([
    { day: days[0]?.day ?? "", lines: newest ? [newest] : [] },
  ]);
  expect(filterLog(days, "bike nothing-holds-this", text)).toEqual([]);
});

test("a pause's end shows in local time, as the log book's other times", () => {
  const until = now + 3_600_000;
  expect(
    localTimes(`Paused until ${new Date(until).toISOString()}.`, now),
  ).toBe(`Paused until ${clock(until, now)}.`);
  expect(localTimes("Paused for good.", now)).toBe("Paused for good.");
});

test("the cost since the start, and of the week, say which models have no price", () => {
  const view = structuredClone(fixtureRoutines(now)[0]) as RoutineView;
  const since = new Date(2026, 11, 6).getTime();
  view.cost = {
    since,
    dollars: { run: 3.89, triage: 0.31, approver: 0, tidy: 0 },
    triageCalls: 120,
    unpriced: [],
    week: 1.5,
    weekUnpriced: [],
  };
  (view.record as RoutineRecord).runs = 31;
  expect(totalLine(view)).toBe(
    "$4.20 since 6 Dec in 31 runs and 120 triage calls, of which $0.31 triage",
  );
  expect(weekCost(view).text).toBe("$1.50");
  view.cost.dollars.tidy = 0.02;
  expect(totalLine(view)).toBe(
    "$4.22 since 6 Dec in 31 runs and 120 triage calls, of which $0.31 triage and $0.02 tidy",
  );
  view.cost.unpriced = ["gpt-x"];
  view.cost.weekUnpriced = ["gpt-x"];
  expect(totalLine(view)).toContain(
    "; without the calls of gpt-x, which has no price, so their dollars are unknown",
  );
  expect(weekCost(view).text).toBe("$1.50?");
  view.cost.since = null;
  expect(totalLine(view)).toBeNull();
});

test("the memory row says when a tidy is due, how one lands, the last one or why it failed, and the next", () => {
  const routines = fixtureRoutines(now);
  const named = (name: string) =>
    routines.find((r) => r.name === name) as RoutineView;
  const day = 86_400_000;
  expect(tidySchedule({ every: "7d" })).toBe("every 7 d");
  // As typed, without span()'s rounding.
  expect(tidySchedule({ every: "36h" })).toBe("every 36 h");
  expect(tidySchedule({ every: "90m" })).toBe("every 90 min");
  expect(tidySchedule({ cron: ["0 3 * * 0"] })).toBe("Sun at 3am");
  expect(tidySchedule("manual")).toBe("only on your word");
  expect(memoryLines(named("mail-filer").memory)).toBe(10);
  expect(memoryLines("\n")).toBe(0);
  expect(memoryLines(null)).toBe(0);
  expect(tidySays(named("mail-filer"), now)).toBe(
    `A tidy lands by itself, with an undo; it asks you when it changes your lines, drops over a third and at least 5 lines, or flags a line. Last tidied ${clock(now - 2 * day, now)}. Next ${clock(now + 5 * day, now)}, once memory.md changed.`,
  );
  expect(tidySays(named("infra-guard"), now)).toContain(
    `The last tidy failed ${clock(now - day, now)}: the answer held 9 lines, more than memory.md's 7.`,
  );
  expect(tidySays(named("bike-watch"), now)).toStartWith(
    "Each tidy waits for you. No tidy yet. Next",
  );
  // Only on Robert's word: no next one.
  expect(tidySays(named("rss-digest"), now)).not.toContain("Next");
  // A machine whose ama predates the tidy says nothing of it: the default
  // holds, and no next one shows.
  const older = structuredClone(named("backup-check"));
  expect(older.tidyDue).toBeUndefined();
  expect(older.record?.tidy).toBeUndefined();
  expect(tidyOf(older)).toEqual(TIDY_DEFAULT);
  expect(tidySays(older, now)).not.toContain("Next");
});

test("\"o\" offers the routine's own files first, then its folder's by name, SANDBOX.yaml, and its record", () => {
  const view = structuredClone(fixtureRoutines(now)[0]) as RoutineView;
  const f = view.folder;
  const repo = f.slice(0, f.lastIndexOf("/"));
  const state = "/state/routines/x";
  view.files = [
    `${state}/runs/`,
    `${f}/zeta.txt`,
    `${state}/routine.json`,
    `${repo}/SANDBOX.yaml`,
    `${f}/memory.md`,
    `${f}/notes/`,
    `${state}/`,
    `${f}/watch`,
    `${state}/log.jsonl`,
    `${f}/ROUTINE.md`,
  ];
  expect(routineFiles(view)).toEqual([
    `${f}/ROUTINE.md`,
    `${f}/watch`,
    `${f}/memory.md`,
    `${f}/notes/`,
    `${f}/zeta.txt`,
    `${repo}/SANDBOX.yaml`,
    `${state}/`,
    `${state}/log.jsonl`,
    `${state}/routine.json`,
    `${state}/runs/`,
  ]);
});

test("events that wait for the batch say until when", () => {
  const view = structuredClone(
    fixtureRoutines(now).find(
      (r) => r.state === "on" && r.record?.openRun === null,
    ),
  ) as RoutineView;
  const record = view.record as RoutineRecord;
  view.settings = {
    ...(view.settings as RoutineSettings),
    gate: { triage: null, batch: 600_000 },
  };
  record.waiting = [];
  expect(batchNote(view, now)).toBeNull();
  record.waiting = [{ id: "a", at: now - 60_000 } as RoutineEvent];
  expect(batchNote(view, now)).toBe(
    `1 event waits for the batch until ${clock(now + 540_000, now)}`,
  );
  // Once the batch is over, the next tick wakes the run.
  expect(batchNote(view, now + 600_000)).toBeNull();
});

test("the events that wait say what they wait for", () => {
  const routines = fixtureRoutines(now);
  const named = (name: string) =>
    structuredClone(routines.find((r) => r.name === name)) as RoutineView;
  // A limit, uncommitted changes, and a run's question hold them (held); the
  // batch, the pause, a run, and the triage are the normal course.
  const says = (text: string, held = false) => ({ text, held });
  expect(waitsFor(named("rss-digest"), now)).toEqual(
    says("4 events wait: 2 of 2 runs today", true),
  );
  const mail = named("mail-filer");
  expect(waitsFor(mail, now)?.text).toMatch(
    /^1 event waits for the batch until .*; 1 event waits for the triage at the next tick$/,
  );
  // The batch comes before the folder's changes.
  mail.changed = ["mail-filer/watch", "SANDBOX.yaml"];
  expect(waitsFor(mail, now)?.held).toBe(false);
  const record = mail.record as RoutineRecord;
  const { pending } = record;
  record.pending = [];
  record.openRun = 32;
  expect(waitsFor(mail, now)).toEqual(
    says("1 event waits for the end of run 32"),
  );
  record.openRun = 31;
  (mail.runs.find((r) => r.n === 31) as RoutineRun).verdict = "needs-you";
  expect(waitsFor(mail, now)).toEqual(
    says("1 event waits for the end of run 31, which asks you", true),
  );
  record.openRun = null;
  // Past the batch, the folder's changes hold the run (tick.ts,
  // changesHold); SANDBOX.yaml's alone hold nothing.
  expect(waitsFor(mail, now + 3_600_000)).toEqual(
    says("1 event waits for its folder's changes to be committed", true),
  );
  mail.changed = ["SANDBOX.yaml"];
  expect(waitsFor(mail, now + 3_600_000)).toEqual(
    says("1 event waits for the next tick"),
  );
  record.paused = { since: now, until: null };
  expect(waitsFor(mail, now)).toEqual(
    says("1 event waits for the pause's end"),
  );
  record.paused = null;
  record.silent = { since: now, until: null };
  expect(waitsFor(mail, now)).toEqual(
    says("1 event waits while silent (checking only; no runs or alerts)"),
  );
  record.silent = null;
  record.waiting = [];
  record.pending = pending;
  expect(waitsFor(mail, now)).toEqual(
    says("1 event waits for the triage at the next tick"),
  );
  record.pending = [];
  expect(waitsFor(mail, now)).toBeNull();
});

test("a dismissed error stays away while its machine fails with the same text", () => {
  const error = (machine: string, text: string) => ({
    machine,
    error: text,
    since: null,
  });
  const dismissed = { tuxedo: "no route", "agent-2": "timed out" };
  // tuxedo fails as before, agent-2 fails in another way, and agent-1 is new.
  expect(
    dismissalsHeld(
      [
        error("tuxedo", "no route"),
        error("agent-2", "refused"),
        error("agent-1", "timed out"),
      ],
      dismissed,
    ),
  ).toEqual({ tuxedo: "no route" });
  // A machine that answered loses its dismissal, so its next failure shows.
  expect(dismissalsHeld([], dismissed)).toEqual({});
});

test("a told text renders the phone's spans, and escapes everything else", () => {
  expect(
    richHtml(
      markdown(
        '# PRs <b>\n- [**Fix** "it"](https://x.org/?a=1&b=2) by **Zach `z` _now_**\n```\n<i>\n```',
      ),
    ),
  ).toBe(
    '<b>PRs &lt;b&gt;</b><br>- <a href="https://x.org/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">**Fix** &quot;it&quot;</a> by <b>Zach </b><code>z</code><b> <i>now</i></b><br><pre>&lt;i&gt;</pre>',
  );
  expect(richHtml(plain("<script> & **raw**"))).toBe(
    "&lt;script&gt; &amp; **raw**",
  );
});

test("runOf finds a run from before a rename by its agent, under the routine's new name", () => {
  const routines = fixtureRoutines(now);
  const mail = routines.find((r) => r.name === "mail-filer");
  const run = mail?.runs[0];
  if (!mail || !run) throw new Error("the fixture has no mail-filer run");
  mail.name = "mail-sorter";
  const found = runOf(json(routines), mail.machine, {
    name: "mail-filer",
    run: run.n,
  });
  expect(found?.view.name).toBe("mail-sorter");
  expect(found?.run).toBe(run);
  // A run of the new name with that number is another run.
  expect(
    runOf(json(routines), mail.machine, { name: "mail-sorter", run: run.n }),
  ).toBeUndefined();
});

test("a cron routine's when says its lines in words, and its next times show in its zone", () => {
  const routines = fixtureRoutines(now);
  const brief = routines.find((r) => r.name === "morning-brief");
  if (!brief) throw new Error("no morning-brief");
  brief.trigger = "none";
  expect(whenLine(brief)).toBe("Mon to Fri at 7am; Sat and Sun at 9am");
  const at = Date.parse("2026-12-11T06:00:00Z");
  brief.schedule = {
    zone: "Europe/Berlin",
    next: [at, at + 2 * 3_600_000, at + 24 * 3_600_000],
  };
  expect(nextTimes(brief)).toBe(
    "Fri 11 Dec 07:00, 09:00, Sat 12 Dec 07:00 (Europe/Berlin)",
  );
  // A machine whose ama predates cron sends no schedule.
  const old = routines.find((r) => r.name === "backup-check");
  if (!old) throw new Error("no backup-check");
  expect(nextTimes(old)).toBe("");
  old.trigger = "none";
  expect(whenLine(old)).toBe("every 15 min");
});

test("a routine's trigger (D83): the Ledger names it while on, with its triage; an older machine's script or listener makes it on", () => {
  const bike = fixtureRoutines(now).find((r) => r.name === "bike-watch");
  if (!bike?.settings) throw new Error("no bike-watch");
  bike.settings.gate.batch = 0;
  // A machine before D83 sends no trigger: its script watch is one.
  delete bike.trigger;
  expect(triggerOf(bike)).toBe("on");
  expect(whenLine(bike)).toBe("every 30 min · trigger · triage");
  bike.files = bike.files.map((f) => f.replace(/\/watch$/, "/trigger"));
  expect(triggerOf(bike)).toBe("on");
  bike.files = bike.files.filter((f) => !f.endsWith("/trigger"));
  expect(triggerOf(bike)).toBe("none");
  // The view's word wins; off asks no triage, and the row's mark says off.
  bike.trigger = "off";
  expect(triggerOf(bike)).toBe("off");
  expect(whenLine(bike)).toBe("every 30 min");
});

test("a refusal of the trigger's off names the runs a day that allow it", () => {
  expect(
    allowedRuns(
      "the schedule is due 288 times a day, above its 12 runs a day: allow 288 with --runs-per-day 288, or change the schedule",
    ),
  ).toBe(288);
  expect(allowedRuns("Allow 24 runs a day, or change when")).toBe(24);
  expect(
    allowedRuns("mail-filer has no every, cron, or by: give it a schedule"),
  ).toBeNull();
});

test("a once routine with only by: reads as a one-time reminder", () => {
  const parcel = fixtureRoutines(now).find((r) => r.name === "parcel-wait");
  if (!parcel?.settings) throw new Error("no parcel-wait");
  expect(isReminder(parcel)).toBe(false);
  parcel.settings.every = null;
  // Its trigger still looks.
  parcel.trigger = "on";
  expect(isReminder(parcel)).toBe(false);
  parcel.trigger = "none";
  expect(isReminder(parcel)).toBe(true);
  parcel.schedule = { zone: "Europe/Berlin", next: [] };
  parcel.settings.by = Date.parse("2026-12-12T17:00:00Z");
  expect(whenLine(parcel)).toBe("reminder at Sat 12 Dec 18:00 (Europe/Berlin)");
});

test("indicator-backed feed views match full views for overview counts, runNeedsYou, funnel, batchNote, next, whenLine, and weekCost", () => {
  const full = fixtureRoutines(now);
  const partial = full.map((v) =>
    routineViewFromRow(routineRowFromView(v, now), v.machine, now),
  );
  expect(counts(json(partial))).toEqual(counts(json(full)));
  for (let i = 0; i < full.length; i++) {
    const f = full[i] as RoutineView;
    const p = partial[i] as RoutineView;
    expect(whenLine(p)).toBe(whenLine(f));
    expect(next(p, now)).toBe(next(f, now));
    expect(weekCost(p)).toEqual(weekCost(f));
    expect(batchNote(p, now)).toBe(batchNote(f, now));
    const ff = funnel(f, now);
    const pf = funnel(p, now);
    expect(pf.events - pf.seen).toBe(ff.events - ff.seen);
    expect(pf.passed).toBe(ff.passed);
    expect(pf.runs.length).toBe(ff.runs.length);
    expect(sum(pf.dropped) + sum(pf.triaged)).toBe(
      sum(ff.dropped) + sum(ff.triaged),
    );
    for (const run of f.runs) {
      const link = { name: f.name, run: run.n };
      expect(runNeedsYou(json(partial), f.machine, link)).toEqual(
        runNeedsYou(json(full), f.machine, link),
      );
    }
  }

  // Older runs (outside the newest 20 in view.runs) and past runs with needs-you
  // must return identical results in full and indicator modes.
  const withRuns = full.find((v) => v.record && v.runs.length > 0);
  expect(withRuns).toBeDefined();
  if (withRuns?.record) {
    const pastRun = withRuns.runs[0] as (typeof withRuns.runs)[number];
    const syntheticFull: RoutineView = {
      ...withRuns,
      record: { ...withRuns.record, runs: 50, openRun: null },
      runs: [
        {
          ...pastRun,
          n: 49,
          agent: `${withRuns.name}-r49`,
          verdict: "needs-you",
        },
      ],
    };
    const syntheticPartial = routineViewFromRow(
      routineRowFromView(syntheticFull, now),
      syntheticFull.machine,
      now,
    );
    // Past run (not openRun) with needs-you: both return { needsYou: false }.
    expect(
      runNeedsYou(json([syntheticPartial]), syntheticFull.machine, {
        name: withRuns.name,
        run: 49,
      }),
    ).toEqual(
      runNeedsYou(json([syntheticFull]), syntheticFull.machine, {
        name: withRuns.name,
        run: 49,
      }),
    );
    expect(
      runNeedsYou(json([syntheticFull]), syntheticFull.machine, {
        name: withRuns.name,
        run: 49,
      }),
    ).toEqual({ needsYou: false });
    // Older run (#1, not in view.runs): both return { needsYou: false }.
    expect(
      runNeedsYou(json([syntheticPartial]), syntheticFull.machine, {
        name: withRuns.name,
        run: 1,
      }),
    ).toEqual(
      runNeedsYou(json([syntheticFull]), syntheticFull.machine, {
        name: withRuns.name,
        run: 1,
      }),
    );
    expect(
      runNeedsYou(json([syntheticFull]), syntheticFull.machine, {
        name: withRuns.name,
        run: 1,
      }),
    ).toEqual({ needsYou: false });
  }
});
