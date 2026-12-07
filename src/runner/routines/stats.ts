// A routine's numbers for the stats page (`ama routine stats`, BRIEF.org,
// "Stats"): its records as rows with a time and a few numbers, and no
// texts (src/view/stats-routines.ts). Nothing trims these files, so the
// rows reach back to the routine's start.

import type { QuotaSnapshot } from "../../view/quota.ts";
import type {
  CheckLine,
  LogEntry,
  RoutineEvent,
  RoutineRun,
  RoutineState,
} from "../../view/routines.ts";
import type {
  EventRow,
  Mark,
  MarkRow,
  RoutineStatsJson,
  RunRow,
} from "../../view/stats-routines.ts";
import { isUndo } from "./corrections.ts";
import { callOf, dollarsOf, type UsageLine } from "./usage.ts";

/** What a log book entry counts for, or null for nothing. */
function markOf(entry: LogEntry): Mark | null {
  if (entry.kind === "you" && entry.action === "correct") return "wrong";
  if (isUndo(entry)) return "undo";
  // A crash during the send leaves it unknown, so it counts for nothing.
  if (entry.kind !== "told") return null;
  if (entry.delivery === undefined || entry.delivery === "unknown") return null;
  if (entry.delivery === "sent" || entry.delivery === "digest")
    return entry.delivery;
  return "not-sent";
}

/** The stats page's rows of a routine's records. */
export function statsRows(
  routine: { name: string; machine: string; state: RoutineState },
  files: {
    usage: readonly UsageLine[];
    runs: readonly RoutineRun[];
    checks: readonly CheckLine[];
    events: readonly RoutineEvent[];
    log: readonly LogEntry[];
  },
  snapshot: QuotaSnapshot | null,
): RoutineStatsJson {
  // A run's questions are its log book's needs-you entries.
  const asks = new Map<number, number[]>();
  for (const e of files.log)
    if (e.kind === "run" && e.verdict === "needs-you")
      asks.set(e.run, [...(asks.get(e.run) ?? []), e.at]);
  const runs = files.runs.map((r): RunRow => {
    const asked = asks.get(r.n) ?? [];
    const asking =
      r.verdict === "needs-you" && r.endedAt === null
        ? (r.askedAt ?? asked.at(-1) ?? null)
        : null;
    return [
      r.n,
      r.startedAt,
      r.endedAt,
      r.verdict,
      r.dollars,
      asked.length,
      r.waited ?? null,
      asking,
    ];
  });
  const failedChecks = files.checks
    .filter((c) => c.outcome === "failed")
    .map((c) => c.at);
  // An event counts once, by its first line: `resume --skip` writes a second
  // one for an event that passed before the pause.
  const counted = new Set<string>();
  const events = files.events.flatMap((e): EventRow[] => {
    if (counted.has(e.id)) return [];
    counted.add(e.id);
    const passed = e.fate.kind === "waits" || e.fate.kind === "woke";
    return [[e.at, passed ? 1 : 0]];
  });
  const marks = files.log.flatMap((e): MarkRow[] => {
    const mark = markOf(e);
    return mark ? [[e.at, mark]] : [];
  });
  return {
    ...routine,
    calls: files.usage.map((line) => {
      const { dollars, unpriced } = dollarsOf([line], snapshot);
      // A millionth of a dollar is precise enough, and keeps the rows short.
      const priced = unpriced.length ? null : Math.round(dollars * 1e6) / 1e6;
      return [line.at, callOf(line), line.model, priced];
    }),
    runs,
    failedChecks,
    events,
    marks,
  };
}
