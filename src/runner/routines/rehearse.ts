// `ama routine rehearse NAME` (ROUTINES.org, "The keeper and the rehearsal",
// D2, D27): the gate on real events and on the routine's test events, as
// the tick runs it, with the same triage seam. It starts no run and changes
// no record: the watch script runs from a copy of the working folder with
// a copy of its notes, and the seen-list stays as it is. It reads the
// working folder, so that the keeper rehearses a change before its commit.

import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EventLine,
  RoutineEvent,
  RoutineSettings,
} from "../../view/routines.ts";
import { parseLines, runCheck } from "./check.ts";
import { readRoutine, WATCH } from "./files.ts";
import { type GateItem, sortEvents } from "./gate.ts";
import type { RoutineContext, Seams } from "./seams.ts";
import { EVENTS, readLines, readRoutineRecord } from "./store.ts";

/** The file of a routine's test events: event lines, each with `wake`. */
export const TEST_EVENTS = "test-events.jsonl";

/** How far back the rehearsal takes the recorded events. */
const RECORDED_DAYS = 14;
const DAY = 86_400_000;

/**
 * The most triage calls of one rehearsal, test events first, since each
 * asks a model. The events past it count as not asked.
 */
const MAX_TRIAGE = 50;

/** What the gate made of a list of events. */
export interface Funnel {
  events: number;
  seen: number;
  dropped: Record<string, number>;
  triaged: Record<string, number>;
  /** Past MAX_TRIAGE. */
  unasked: number;
  /** Triage calls that failed. */
  failed: number;
  wakes: number;
}

/** An event that would wake a run, or a test event's result. */
export interface Wake {
  id: string;
  title: string;
  source: string;
  label: string | null;
}

export interface TestResult extends Wake {
  expected: boolean;
  woke: boolean;
  /** Why it did not wake: the script's drop, the triage's label, or the cap. */
  why: string | null;
}

export interface Rehearsal {
  name: string;
  /** The check now, or null for a routine without a watch script. */
  check: { events: number; failure: string | null } | null;
  /** The recorded events of the last RECORDED_DAYS, and the days that they cover. */
  recorded: { events: number; days: number };
  /** The check now and the recorded events. */
  funnel: Funnel;
  wakes: Wake[];
  tests: TestResult[];
  cost: Cost;
}

/** Rehearses the routine. Throws for a ROUTINE.md that does not parse, and while a run is open. */
export async function rehearse(
  ctx: RoutineContext,
  seams: Seams,
): Promise<Rehearsal> {
  const read = await readRoutine(ctx.folder);
  if (!read.settings)
    throw new Error(`${ctx.name} does not rehearse: ${read.error}`);
  const settings = read.settings;
  const record = await readRoutineRecord(ctx.state);
  // A run's files stay in the folder until its end (P18), and the
  // rehearsal runs the folder's script outside the sandbox.
  if (record?.openRun)
    throw new Error(
      `run ${record.openRun} of ${ctx.name} is open: rehearse after its end`,
    );
  const now = Date.now();

  const tests = await readTests(join(ctx.folder, TEST_EVENTS));
  const testSorted = sortEvents(
    tests.map((t) => ({ line: t.line, source: "inbox", planned: now })),
    new Set(),
    now,
  );

  const since = now - RECORDED_DAYS * DAY;
  const recorded = (await readLines<RoutineEvent>(ctx.state, EVENTS)).filter(
    (e) => e.at >= since,
  );
  const check = await checkNow(ctx);
  const items: GateItem[] = [
    ...recorded.map((e) => ({
      line: e.line,
      source: e.source,
      planned: e.planned,
    })),
    ...(check?.lines ?? []).map((line) => ({
      line,
      source: "watch" as const,
      planned: now,
    })),
  ];
  // The recorded events first, so that the check's events that ama has
  // already seen count as seen.
  const sorted = sortEvents(items, new Set(), now);

  // The triage, test events first, up to MAX_TRIAGE calls.
  let calls = 0;
  const judge = async (event: RoutineEvent) => {
    const triage = settings.gate.triage;
    if (!triage) return { wakes: true, label: null, why: null };
    if (calls >= MAX_TRIAGE)
      return { wakes: false, label: null, why: "not asked" };
    calls++;
    try {
      const label = await seams.triage(ctx, triage, event);
      const wakes = label === null || triage.wakeOn.includes(label);
      return { wakes, label, why: wakes ? null : `triage: ${label}` };
    } catch {
      return { wakes: false, label: null, why: "the triage failed" };
    }
  };
  const shouldWake = new Map(tests.map((t) => [t.line.id, t.wake]));
  const results: TestResult[] = [];
  const result = (
    event: RoutineEvent,
    label: string | null,
    why: string | null,
  ) =>
    results.push({
      ...wakeOf(event, label),
      source: TEST_EVENTS,
      expected: shouldWake.get(event.id) === true,
      woke: why === null,
      why,
    });
  for (const event of testSorted.dropped)
    result(
      event,
      null,
      `dropped: ${event.fate.kind === "dropped" ? event.fate.reason : ""}`,
    );
  for (const event of testSorted.fresh) {
    const { label, why } = await judge(event);
    result(event, label, why);
  }

  const funnel: Funnel = {
    events: items.length,
    seen: sorted.seen,
    dropped: sorted.drops,
    triaged: {},
    unasked: 0,
    failed: 0,
    wakes: 0,
  };
  const wakes: Wake[] = [];
  // The times of the recorded events that wake, for the runs per week.
  const recordedAt = new Map(recorded.map((e) => [e.id, e.at]));
  const wakeTimes: number[] = [];
  for (const event of sorted.fresh) {
    const { wakes: woke, label, why } = await judge(event);
    if (woke) {
      wakes.push(wakeOf(event, label));
      const at = recordedAt.get(event.id);
      if (at !== undefined) wakeTimes.push(at);
    } else if (why === "not asked") funnel.unasked++;
    else if (why === "the triage failed") funnel.failed++;
    else if (label !== null)
      funnel.triaged[label] = (funnel.triaged[label] ?? 0) + 1;
  }
  funnel.wakes = wakes.length;

  // The rates come from the recorded events alone: the check now may hold
  // a backlog. A routine that is off has none.
  const days = record
    ? Math.max(1, Math.min(RECORDED_DAYS, (now - record.createdAt) / DAY))
    : 0;
  const triageCalls = settings.gate.triage
    ? recorded.filter((e) => e.fate.kind !== "dropped").length
    : 0;
  const cost = estimateCost(settings, {
    days,
    triageCalls,
    runs: runsOf(wakeTimes, settings.gate.batch),
  });
  return {
    name: ctx.name,
    check: check && { events: check.lines.length, failure: check.failure },
    recorded: { events: recorded.length, days },
    funnel,
    wakes,
    tests: results,
    cost,
  };
}

/** A test event: its line without `wake`, and whether it must wake a run. */
interface TestEvent {
  line: EventLine;
  wake: boolean;
}

async function readTests(file: string): Promise<TestEvent[]> {
  const text = await Bun.file(file)
    .text()
    .catch(() => "");
  const lines = parseLines(text);
  if (!Array.isArray(lines)) throw new Error(`${TEST_EVENTS}: ${lines.detail}`);
  return lines.map(({ wake, ...line }, i) => {
    if (typeof wake !== "boolean")
      throw new Error(
        `${TEST_EVENTS}: the event ${i + 1} (${line.id}) needs "wake": true or false`,
      );
    return { line, wake };
  });
}

/**
 * One check of the working folder's watch script, from a copy of the folder
 * with a copy of the scripts' notes, so that it changes neither.
 */
async function checkNow(
  ctx: RoutineContext,
): Promise<{ lines: EventLine[]; failure: string | null } | null> {
  if (!(await Bun.file(join(ctx.folder, WATCH)).exists())) return null;
  const scratch = await mkdtemp(join(tmpdir(), "ama-rehearse-"));
  try {
    const copy = join(scratch, ctx.name);
    await cp(ctx.folder, copy, { recursive: true });
    await rm(join(copy, "state"), { recursive: true, force: true });
    await cp(join(ctx.state, "state"), join(copy, "state"), {
      recursive: true,
    }).catch(() => {});
    const result = await runCheck(join(copy, WATCH), copy, {
      ...ctx.env,
      AMA_ROUTINE_FOLDER: ctx.folder,
    });
    return result.ok
      ? { lines: result.lines, failure: null }
      : {
          lines: [],
          failure: `${result.failure.kind}: ${result.failure.detail}`,
        };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function wakeOf(event: RoutineEvent, label: string | null): Wake {
  return { id: event.id, title: event.title, source: event.source, label };
}

/**
 * How many runs the wakes at these times start: a run takes every wake
 * within the batch's time after its first.
 */
function runsOf(times: number[], batch: number): number {
  let runs = 0;
  let until = -Infinity;
  for (const at of [...times].sort((a, b) => a - b)) {
    if (at <= until) continue;
    runs++;
    until = at + batch;
  }
  return runs;
}

/** The rehearsal's cost: per run, per triage call, and per week when ama has recorded events. */
export interface Cost {
  perRun: number;
  perTriage: number;
  /** Null while ama has no recorded events, as for a new routine. */
  perWeek: number | null;
  runsPerWeek: number | null;
  triagePerWeek: number | null;
}

/**
 * A plain estimate of a routine's cost, from fixed prices: a run as a short
 * Claude Code session, and a triage call as one small call of a cheap
 * model. The routine's runs-per-day caps its runs.
 * lessismore: fixed prices. Revisit when the cost of runs and triage calls
 * (worker routines-triage, usage.ts) can price the routine's own model and
 * its recorded runs.
 */
export function estimateCost(
  settings: RoutineSettings,
  seen: { days: number; triageCalls: number; runs: number },
): Cost {
  const perRun = RUN_DOLLARS;
  const perTriage = TRIAGE_DOLLARS;
  if (seen.days === 0)
    return {
      perRun,
      perTriage,
      perWeek: null,
      runsPerWeek: null,
      triagePerWeek: null,
    };
  const week = (n: number) => (n / seen.days) * 7;
  const cap = settings.budget.runsPerDay;
  const runsPerWeek = Math.min(
    week(seen.runs),
    cap === null ? Infinity : cap * 7,
  );
  const triagePerWeek = week(seen.triageCalls);
  return {
    perRun,
    perTriage,
    perWeek: runsPerWeek * perRun + triagePerWeek * perTriage,
    runsPerWeek,
    triagePerWeek,
  };
}

const RUN_DOLLARS = 0.25;
const TRIAGE_DOLLARS = 0.002;

/** The rehearsal as text, for the keeper's conversation. */
export function rehearsalText(r: Rehearsal): string {
  const counts = (c: Record<string, number>) =>
    Object.entries(c)
      .map(([k, n]) => `${k}: ${n}`)
      .join(", ");
  const sum = (c: Record<string, number>) =>
    Object.values(c).reduce((a, b) => a + b, 0);
  const f = r.funnel;
  const lines = [`Rehearsal of ${r.name}: it starts no run.`];
  lines.push(
    r.check === null
      ? "Check now: none, without a watch script."
      : r.check.failure
        ? `Check now: failed: ${r.check.failure}`
        : `Check now: ${r.check.events} events.`,
  );
  lines.push(
    `Recorded: ${r.recorded.events} events of the last ${Math.round(r.recorded.days)} days.`,
  );
  lines.push(
    `Funnel: ${f.events} events, ${f.seen} seen, ${sum(f.dropped)} dropped${sum(f.dropped) ? ` (${counts(f.dropped)})` : ""}, ${sum(f.triaged)} triaged out${sum(f.triaged) ? ` (${counts(f.triaged)})` : ""}${f.unasked ? `, ${f.unasked} not asked` : ""}${f.failed ? `, ${f.failed} triage failed` : ""}, ${f.wakes} would wake.`,
  );
  if (r.wakes.length > 0) {
    lines.push("Would wake:");
    for (const w of r.wakes)
      lines.push(
        `  ${w.title} (${w.source}, ${w.id})${w.label ? ` [${w.label}]` : ""}`,
      );
  }
  if (r.tests.length === 0) lines.push(`Test events: none in ${TEST_EVENTS}.`);
  else {
    const wrong = r.tests.filter((t) => t.woke !== t.expected);
    lines.push(
      `Test events: ${r.tests.length - wrong.length} of ${r.tests.length} right.`,
    );
    for (const t of wrong)
      lines.push(
        `  wrong: ${t.title} (${t.id}) should ${t.expected ? "wake" : "not wake"}, but ${t.woke ? "wakes" : `does not: ${t.why}`}`,
      );
  }
  const c = r.cost;
  const money = (d: number) => `$${d.toFixed(2)}`;
  lines.push(
    c.perWeek === null
      ? `Cost: no recorded events yet, so no rate. About ${money(c.perRun)} a run and $${c.perTriage} a triage call.`
      : `Cost: about ${money(c.perWeek)} a week: ${c.runsPerWeek?.toFixed(1)} runs at ${money(c.perRun)} and ${c.triagePerWeek?.toFixed(0)} triage calls at $${c.perTriage}.`,
  );
  return lines.join("\n");
}
