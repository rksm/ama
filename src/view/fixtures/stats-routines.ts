// Made-up rows of the fixture routines (fixtures/routines.ts) for the stats
// page's section "Routines" (src/view/stats-routines.ts): a few weeks of
// varied numbers per routine, the same at every call for the same `now`.
// Nothing here is real.

import type { Verdict } from "../routines.ts";
import type { Mark, RoutineStatsJson } from "../stats-routines.ts";
import { fixtureRoutines, TIDY_DOLLARS } from "./routines.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** What a made-up routine does each day. */
interface Plan {
  /** How long ago it started. */
  days: number;
  runsPerDay: number;
  model: string;
  /** A run's dollars, give or take a half. */
  perRun: number;
  /** A run's minutes, give or take a half. */
  minutes: number;
  /** The triage's calls per day, or 0 for none. */
  triage: number;
  /** The share of each verdict among the ended runs. */
  ends: [Verdict, number][];
  /** Failed checks per week. */
  failedChecks: number;
}

const PLANS: Record<string, Plan> = {
  "mail-filer": {
    days: 30,
    runsPerDay: 1.6,
    model: "claude-sonnet-5-5",
    perRun: 0.09,
    minutes: 3,
    triage: 14,
    ends: [
      ["done", 0.55],
      ["quiet", 0.3],
      ["needs-you", 0.08],
      ["failed", 0.07],
    ],
    failedChecks: 1,
  },
  "bike-watch": {
    days: 26,
    runsPerDay: 0.5,
    model: "claude-sonnet-5-5",
    perRun: 0.12,
    minutes: 5,
    triage: 30,
    ends: [
      ["done", 0.4],
      ["quiet", 0.5],
      ["needs-you", 0.1],
    ],
    failedChecks: 0.5,
  },
  "infra-guard": {
    days: 21,
    runsPerDay: 0.6,
    model: "claude-opus-5-5",
    perRun: 0.42,
    minutes: 9,
    triage: 0,
    ends: [
      ["done", 0.6],
      ["failed", 0.25],
      ["unknown", 0.15],
    ],
    failedChecks: 6,
  },
  "rss-digest": {
    days: 34,
    runsPerDay: 1.9,
    model: "claude-sonnet-5-5",
    perRun: 0.05,
    minutes: 2,
    triage: 0,
    ends: [
      ["done", 0.5],
      ["quiet", 0.5],
    ],
    failedChecks: 0.3,
  },
  "morning-brief": {
    days: 18,
    runsPerDay: 1,
    model: "claude-haiku-5-5",
    perRun: 0.02,
    minutes: 1,
    triage: 0,
    ends: [["done", 1]],
    failedChecks: 0,
  },
};

/** A seeded random number from 0 to 1, so that the rows stay the same. */
function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

function pick(ends: [Verdict, number][], r: number): Verdict {
  let sum = 0;
  for (const [verdict, share] of ends) {
    sum += share;
    if (r < sum) return verdict;
  }
  return ends.at(-1)?.[0] ?? "done";
}

/** The rows of the fixture routines at `now`, on the machine of each. */
export function fixtureRoutineStats(
  now: number = Date.now(),
): RoutineStatsJson[] {
  return fixtureRoutines(now).map((view, i) => {
    const plan = PLANS[view.name];
    const rows: RoutineStatsJson = {
      name: view.name,
      machine: view.machine,
      state: view.state,
      calls: [],
      runs: [],
      failedChecks: [],
      events: [],
      marks: [],
    };
    if (!plan) return rows;
    const random = seeded(i + 7);
    const vary = (n: number) => n * (0.5 + random());
    // The newest days are the busiest, so the change has a direction.
    for (let day = plan.days; day >= 0; day--) {
      const start = now - day * DAY;
      const busy = 0.6 + (0.8 * (plan.days - day)) / plan.days;
      for (let t = 0; t < Math.round(vary(plan.triage)); t++) {
        const at = start + random() * DAY;
        if (at < now) rows.calls.push([at, "triage", "gpt-6-luna", 0.0013]);
      }
      if (random() < plan.failedChecks / 7)
        rows.failedChecks.push(start + random() * DAY);
      const runs = Math.round(vary(plan.runsPerDay * busy));
      for (let k = 0; k < runs; k++) {
        const at = start + random() * DAY;
        if (at >= now - 20 * MIN) continue;
        const verdict = pick(plan.ends, random());
        const took = vary(plan.minutes) * MIN;
        const asked = verdict === "needs-you" ? 1 : 0;
        // Robert's answer took from minutes to hours; the run then ended.
        const waited = asked ? vary(2 * HOUR) : null;
        const dollars = Math.round(vary(plan.perRun) * 1e4) / 1e4;
        const ended = verdict === "needs-you" ? "done" : verdict;
        const endedAt = at + took + (waited ?? 0);
        const n = rows.runs.length + 1;
        if (endedAt > now) continue;
        rows.runs.push([n, at, endedAt, ended, dollars, asked, waited, null]);
        rows.calls.push([endedAt, "run", plan.model, dollars]);
        const found = 1 + Math.floor(random() * 4);
        // The events that woke it, and two that the gate dropped.
        for (let e = 0; e < found + 2; e++)
          rows.events.push([at - 2 * MIN, e < found ? 1 : 0]);
        const mark: Mark | null =
          ended === "done" && random() < 0.5
            ? random() < 0.85
              ? "sent"
              : "digest"
            : ended === "failed" || ended === "unknown"
              ? random() < 0.8
                ? "sent"
                : "not-sent"
              : null;
        if (mark) rows.marks.push([endedAt + MIN, mark]);
        if (ended === "done" && random() < 0.04)
          rows.marks.push([endedAt + HOUR, "wrong"]);
      }
      // Events that the gate dropped.
      const dropped = Math.round(vary(plan.triage / 3 + 2));
      const at = start + random() * DAY;
      for (let e = 0; e < dropped; e++) if (at < now) rows.events.push([at, 0]);
    }
    // A tidy of memory.md each week back from the last, of the routines that
    // tidied (fixtures/routines.ts).
    const tidied = view.record?.tidied;
    if (tidied)
      for (let at = tidied.at; at > now - plan.days * DAY; at -= WEEK)
        rows.calls.push([at, "tidy", "claude-sonnet-5-5", TIDY_DOLLARS]);
    if (view.name === "mail-filer") {
      rows.marks.push([now - 3 * DAY, "undo"]);
      rows.calls.push([now - 3 * DAY, "approver", "claude-haiku-5-5", 0.004]);
    }
    // bike-watch's open run asks Robert now (fixtures/routines.ts).
    if (view.name === "bike-watch") {
      const at = now - 40 * MIN;
      const n = rows.runs.length + 1;
      rows.runs.push([n, at, null, "needs-you", null, 1, null, at + 3 * MIN]);
    }
    if (view.name === "infra-guard")
      rows.calls.push([now - 2 * DAY, "run", "claude-opus-5-5-preview", null]);
    const time = (a: { 0: number }, b: { 0: number }) => a[0] - b[0];
    rows.calls.sort(time);
    rows.failedChecks.sort((a, b) => a - b);
    rows.events.sort(time);
    rows.marks.sort(time);
    return rows;
  });
}
