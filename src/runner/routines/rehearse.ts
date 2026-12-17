// `ama routine rehearse NAME` (ROUTINES.org, "The keeper and the rehearsal",
// D2, D27): the gate on real events and on the routine's test events, as
// the tick runs it, with the same triage seam. It starts no run and changes
// no record: the trigger script runs from a copy of the working folder with
// a copy of its notes, and the seen-list stays as it is. It reads the
// working folder, so that the keeper rehearses a change before its commit.

import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallTokens, ModelUse } from "../../ai/summary.ts";
import type { QuotaSnapshot } from "../../view/quota.ts";
import type {
  EventLine,
  RoutineEvent,
  RoutineSettings,
} from "../../view/routines.ts";
import { machineModel } from "./change.ts";
import { failureText, parseLines, runCheck } from "./check.ts";
import { readRoutine, TRIGGER } from "./files.ts";
import { sortEvents } from "./gate.ts";
import type { RoutineContext, Seams } from "./seams.ts";
import {
  EVENTS,
  readLines,
  readRoutineRecord,
  readSeen,
  withLock,
} from "./store.ts";
import {
  callOf,
  dollarsOf,
  machineSnapshot,
  USAGE,
  type UsageLine,
} from "./usage.ts";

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
  /** Null when the gate could not judge it: past the cap, or a failed triage call. */
  woke: boolean | null;
  /** Why it did not wake: the script's drop, the triage's label, or why it was not judged. */
  why: string | null;
}

const NOT_ASKED = "not asked: past the rehearsal's triage calls";
const TRIAGE_FAILED = "the triage failed";
const NOT_JUDGED = [NOT_ASKED, TRIAGE_FAILED];

export interface Rehearsal {
  name: string;
  /** The check now, or null for a routine without a trigger script. */
  check: { events: number; failure: string | null } | null;
  /**
   * The recorded events of the last RECORDED_DAYS, the days that they
   * cover (0 for no rate), and how many the triage did not judge.
   */
  recorded: { events: number; days: number; unjudged: number };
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
  const tests = await readTests(join(ctx.folder, TEST_EVENTS));
  const now = Date.now();
  // A run's files stay in the folder until its end (P18), and the check
  // runs the folder's script outside the sandbox: under the routine's lock,
  // so that no run starts meanwhile.
  const { record, check, seen } = await withLock(ctx.state, async () => {
    const record = await readRoutineRecord(ctx.state);
    if (record?.openRun)
      throw new Error(
        `run ${record.openRun} of ${ctx.name} is open: rehearse after its end`,
      );
    const seen = await readSeen(ctx.state);
    for (const id of record?.unseen ?? []) seen.add(id);
    return { record, check: await checkNow(ctx), seen };
  });

  const testSorted = sortEvents(
    tests.map((t) => ({ line: t.line, source: "inbox", planned: now })),
    new Set(),
    now,
  );

  // The recorded events go through the gate again, past the seen-list; the
  // check's events stop at it, as at a tick, and at the recorded ones.
  const since = now - RECORDED_DAYS * DAY;
  const recorded = (await readLines<RoutineEvent>(ctx.state, EVENTS)).filter(
    (e) => e.at >= since,
  );
  for (const e of recorded) seen.add(e.id);
  const fromRecords = sortEvents(
    recorded.map((e) => ({
      line: e.line,
      source: e.source,
      planned: e.planned,
    })),
    new Set(),
    now,
  );
  const fromCheck = sortEvents(
    (check?.lines ?? []).map((line) => ({
      line,
      // The trigger script's events keep their source from before D83.
      source: "watch" as const,
      planned: now,
    })),
    seen,
    now,
  );
  const drops = { ...fromRecords.drops };
  for (const [reason, n] of Object.entries(fromCheck.drops))
    drops[reason] = (drops[reason] ?? 0) + n;

  // The triage, test events first, up to MAX_TRIAGE calls.
  let calls = 0;
  const judge = async (event: RoutineEvent) => {
    const triage = settings.gate.triage;
    if (!triage) return { wakes: true, label: null, why: null };
    if (calls >= MAX_TRIAGE)
      return { wakes: false, label: null, why: NOT_ASKED };
    calls++;
    try {
      const label = await seams.triage(ctx, triage, event);
      const wakes = label === null || triage.wakeOn.includes(label);
      return { wakes, label, why: wakes ? null : `triage: ${label}` };
    } catch {
      return { wakes: false, label: null, why: TRIAGE_FAILED };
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
      woke: why === null ? true : NOT_JUDGED.includes(why) ? null : false,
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
    events: recorded.length + (check?.lines.length ?? 0),
    seen: fromRecords.seen + fromCheck.seen,
    dropped: drops,
    triaged: {},
    unasked: 0,
    failed: 0,
    wakes: 0,
  };
  const wakes: Wake[] = [];
  // The times of the recorded events that wake, for the runs per week.
  const recordedAt = new Map(recorded.map((e) => [e.id, e.at]));
  const wakeTimes: number[] = [];
  // The recorded events that the triage did not judge leave the rate unknown.
  let unjudged = 0;
  for (const event of [...fromRecords.fresh, ...fromCheck.fresh]) {
    const { wakes: woke, label, why } = await judge(event);
    if (why !== null && NOT_JUDGED.includes(why) && recordedAt.has(event.id))
      unjudged++;
    if (woke) {
      wakes.push(wakeOf(event, label));
      const at = recordedAt.get(event.id);
      if (at !== undefined) wakeTimes.push(at);
    } else if (why === NOT_ASKED) funnel.unasked++;
    else if (why === TRIAGE_FAILED) funnel.failed++;
    else if (label !== null)
      funnel.triaged[label] = (funnel.triaged[label] ?? 0) + 1;
  }
  funnel.wakes = wakes.length;

  // The rates come from the recorded events alone: the check now may hold
  // a backlog. A routine that is off has none.
  const days =
    record && unjudged === 0
      ? Math.max(1, Math.min(RECORDED_DAYS, (now - record.createdAt) / DAY))
      : 0;
  const triageCalls = settings.gate.triage
    ? recorded.filter((e) => e.fate.kind !== "dropped").length
    : 0;
  const cost = estimateCost(
    settings,
    { days, triageCalls, runs: runsOf(wakeTimes, settings.gate.batch) },
    await readLines<UsageLine>(ctx.state, USAGE),
    await machineSnapshot(ctx.session, ctx.env),
    machineModel(ctx, "triage").model,
  );
  return {
    name: ctx.name,
    check: check && { events: check.lines.length, failure: check.failure },
    recorded: { events: recorded.length, days, unjudged },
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
  const ids = new Set<string>();
  return lines.map(({ wake, ...line }, i) => {
    if (typeof wake !== "boolean")
      throw new Error(
        `${TEST_EVENTS}: the event ${i + 1} (${line.id}) needs "wake": true or false`,
      );
    if (ids.has(line.id))
      throw new Error(
        `${TEST_EVENTS}: the event ${i + 1} has the ID ${line.id} of an earlier one`,
      );
    ids.add(line.id);
    return { line, wake };
  });
}

/**
 * One check of the working folder's trigger script, from a copy of the folder
 * with a copy of the scripts' notes, so that it changes neither. The copy
 * keeps its links as they are, and a script that writes through
 * $AMA_ROUTINE_FOLDER writes the working folder, as at a tick.
 */
async function checkNow(
  ctx: RoutineContext,
): Promise<{ lines: EventLine[]; failure: string | null } | null> {
  // cp would copy a link in the folder's place as a link, and the writes
  // into the copy would go where it points.
  if (!(await lstat(ctx.folder)).isDirectory())
    throw new Error(`${ctx.folder} is no folder`);
  if (!(await Bun.file(join(ctx.folder, TRIGGER)).exists())) return null;
  const scratch = await mkdtemp(join(tmpdir(), "ama-rehearse-"));
  try {
    const copy = join(scratch, ctx.name);
    await cp(ctx.folder, copy, { recursive: true, verbatimSymlinks: true });
    await rm(join(copy, "state"), { recursive: true, force: true });
    // A routine that never ticked has no notes yet, but has ./state/.
    const notes = join(ctx.state, "state");
    if (existsSync(notes))
      await cp(notes, join(copy, "state"), {
        recursive: true,
        verbatimSymlinks: true,
      });
    else await mkdir(join(copy, "state"));
    const result = await runCheck(join(copy, TRIGGER), copy, {
      ...ctx.env,
      AMA_ROUTINE_FOLDER: ctx.folder,
    });
    return result.ok
      ? { lines: result.lines, failure: null }
      : {
          lines: [],
          failure: failureText(result),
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

/** The tokens of one run or one triage call, by model, and their dollars. */
export interface Estimate {
  use: ModelUse[];
  /** Null without a quota snapshot, or without a price for a model. */
  dollars: number | null;
  /** own: the average of the routine's own recorded ones; measured: ama's measurement of one. */
  from: "own" | "measured";
}

/** The rehearsal's cost: per run, per triage call, and per week when ama has recorded events and prices. */
export interface Cost {
  perRun: Estimate;
  /** Null for a routine without a triage. */
  perTriage: Estimate | null;
  /** Null while ama has no recorded events, as for a new routine, or no price. */
  perWeek: number | null;
  runsPerWeek: number | null;
  triagePerWeek: number | null;
}

/**
 * A triage call of gpt-6-luna and a run of Haiku on the lean profile, as
 * the live check measured them (ROUTINES.org, step 5, "First real runs"):
 * the run read its files, wrote a line, and gave its verdict.
 *
 * lessismore: another triage model (routines.triage) gets gpt-6-luna's
 * tokens at its own price, though claude sends its system prompt too.
 * Revisit when a routine's estimate on such a model misleads Robert.
 */
const MEASURED_TRIAGE = {
  input: 12_700,
  cacheRead: 0,
  cacheWrite: 0,
  output: 15,
};
const MEASURED_RUN = {
  input: 10,
  cacheRead: 78_500,
  cacheWrite: 10_100,
  output: 1_000,
};

/**
 * A routine's cost, from its usage lines and the quota snapshot's prices
 * (usage.ts): a triage call and a run at the average of the routine's own,
 * or else at ama's measurement on the triage's model, `triageModel` of
 * the machine's config.yaml, and the run's model.
 * A model alias, such as haiku, takes the price of the snapshot's newest
 * model of its name, as Claude Code's alias does. The routine's
 * runs-per-day caps its runs.
 */
export function estimateCost(
  settings: RoutineSettings,
  seen: { days: number; triageCalls: number; runs: number },
  lines: readonly UsageLine[],
  snapshot: QuotaSnapshot | null,
  triageModel: string,
): Cost {
  const estimate = (
    own: readonly UsageLine[],
    count: number,
    model: string,
    measured: CallTokens,
  ): Estimate => {
    if (count === 0) {
      const prices = Object.keys(snapshot?.prices ?? {});
      const named = prices
        .filter((key) => key.includes(`claude-${model}-`))
        .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
        .at(-1);
      const use = [{ model: named ?? model, ...measured }];
      return { use, dollars: priced(use), from: "measured" };
    }
    const byModel = new Map<string, ModelUse>();
    for (const line of own) {
      const sum = byModel.get(line.model) ?? {
        model: line.model,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
      };
      sum.input += line.input / count;
      sum.cacheRead += line.cacheRead / count;
      sum.cacheWrite += line.cacheWrite / count;
      sum.output += line.output / count;
      byModel.set(line.model, sum);
    }
    const use = [...byModel.values()];
    return { use, dollars: priced(use), from: "own" };
  };
  const priced = (use: ModelUse[]) => {
    const { dollars, unpriced } = dollarsOf(use, snapshot);
    return snapshot && unpriced.length === 0 ? dollars : null;
  };
  const triages = lines.filter((line) => callOf(line) === "triage");
  const runs = lines.filter((line) => line.run !== null);
  const perTriage = settings.gate.triage
    ? estimate(triages, triages.length, triageModel, MEASURED_TRIAGE)
    : null;
  const perRun = estimate(
    runs,
    new Set(runs.map((line) => line.run)).size,
    settings.run.model ?? "the profile's own model",
    MEASURED_RUN,
  );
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
  // A week without runs or triage calls needs no price for them.
  const times = (n: number, each: Estimate | null) =>
    n === 0 || each === null
      ? 0
      : each.dollars === null
        ? null
        : n * each.dollars;
  const forRuns = times(runsPerWeek, perRun);
  const forTriage = times(triagePerWeek, perTriage);
  return {
    perRun,
    perTriage,
    perWeek:
      forRuns === null || forTriage === null ? null : forRuns + forTriage,
    runsPerWeek,
    triagePerWeek,
  };
}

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
      ? "Check now: none, without a trigger script."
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
    const open = r.tests.filter((t) => t.woke === null);
    const wrong = r.tests.filter(
      (t) => t.woke !== null && t.woke !== t.expected,
    );
    const right = r.tests.length - open.length - wrong.length;
    lines.push(
      `Test events: ${right} of ${r.tests.length} right${open.length ? `, ${open.length} not judged` : ""}.`,
    );
    for (const t of wrong)
      lines.push(
        `  wrong: ${t.title} (${t.id}) should ${t.expected ? "wake" : "not wake"}, but ${t.woke ? "wakes" : `does not: ${t.why}`}`,
      );
    for (const t of open)
      lines.push(`  not judged: ${t.title} (${t.id}): ${t.why}`);
  }
  const c = r.cost;
  const money = (d: number) => `$${d.toFixed(d < 0.1 ? 4 : 2)}`;
  const rates = `${c.runsPerWeek?.toFixed(1)} runs${c.perTriage ? ` and ${c.triagePerWeek?.toFixed(0)} triage calls` : ""}`;
  lines.push(
    c.perWeek !== null
      ? `Cost: about ${money(c.perWeek)} a week: ${rates}.`
      : c.runsPerWeek !== null
        ? `Cost: ${rates} a week, at a price that ama does not know.`
        : r.recorded.unjudged
          ? `Cost: the triage did not judge ${r.recorded.unjudged} of the recorded events, so no rate.`
          : "Cost: no recorded events yet, so no rate.",
  );
  const each = (what: string, e: Estimate) => {
    const tokens = e.use
      .map(
        (u) =>
          `${u.model}: ${Math.round(u.input)} input, ${Math.round(u.cacheRead)} cache read, ${Math.round(u.cacheWrite)} cache write, ${Math.round(u.output)} output tokens`,
      )
      .join("; ");
    const price =
      e.dollars === null
        ? "price unknown: no quota snapshot, or no price for the model"
        : `about ${money(e.dollars)}`;
    const from =
      e.from === "own"
        ? "the average of the routine's own"
        : "ama's measurement, as the routine has none of its own yet";
    return `  ${what}: ${price} (${from}; ${tokens}).`;
  };
  lines.push(each("A run", c.perRun));
  if (c.perTriage) lines.push(each("A triage call", c.perTriage));
  return lines.join("\n");
}
