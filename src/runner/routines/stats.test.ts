import { expect, test } from "bun:test";
import type { QuotaSnapshot } from "../../view/quota.ts";
import type {
  CheckLine,
  LogEntry,
  RoutineEvent,
  RoutineRun,
} from "../../view/routines.ts";
import { statsRows } from "./stats.ts";
import type { UsageLine } from "./usage.ts";

const snapshot = {
  quota: null,
  error: null,
  prices: {
    "anthropic/claude-opus-5.5": {
      input: 5,
      cacheRead: 0.5,
      cacheWrite: 6.25,
      output: 25,
    },
  },
} as unknown as QuotaSnapshot;
const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
const usage: UsageLine[] = [
  { ...tokens, at: 1, run: null, model: "gpt-6-luna", input: 100 },
  { ...tokens, at: 2, run: 1, model: "claude-opus-5-5", input: 1000 },
  { ...tokens, at: 3, run: null, approver: true, model: "claude-opus-5-5" },
];
const run = (over: Partial<RoutineRun>) =>
  ({ endedAt: 20, verdict: "done", dollars: 0.005, ...over }) as RoutineRun;
const check = (over: Partial<CheckLine>) =>
  ({ outcome: "ok", events: 3, seen: 3, passed: 0, ...over }) as CheckLine;
const log: LogEntry[] = [
  {
    at: 5,
    routine: "r",
    kind: "run",
    run: 2,
    verdict: "needs-you",
    line: "?",
    dollars: null,
  },
  {
    at: 6,
    routine: "r",
    kind: "you",
    action: "correct",
    text: "Corrected run 1",
  },
  {
    at: 7,
    routine: "r",
    kind: "change",
    by: "you",
    run: null,
    files: [],
    commit: "b",
    text: "Undid a1",
  },
  {
    at: 8,
    routine: "r",
    kind: "change",
    by: "you",
    run: null,
    files: [],
    commit: "c",
    text: "applied x",
  },
  {
    at: 9,
    routine: "r",
    kind: "told",
    why: "tell",
    text: "t",
    run: 1,
    delivery: "sent",
  },
  {
    at: 10,
    routine: "r",
    kind: "told",
    why: "tell",
    text: "t",
    run: 1,
    delivery: "digest",
  },
  {
    at: 11,
    routine: "r",
    kind: "told",
    why: "failed",
    text: "t",
    run: 1,
    delivery: "failed",
  },
  // From before messages kept what became of them: not counted.
  { at: 12, routine: "r", kind: "told", why: "tell", text: "t", run: 1 },
  // A crash during the send: it may have gone out, so it counts for nothing.
  {
    at: 13,
    routine: "r",
    kind: "told",
    why: "tell",
    text: "t",
    run: 1,
    delivery: "unknown",
  },
];
const event = (id: string, at: number, fate: RoutineEvent["fate"]) =>
  ({ id, at, fate }) as RoutineEvent;

test("a routine's rows: calls priced by kind, runs with their questions, the failed checks, the events, and the marks", () => {
  const rows = statsRows(
    { name: "r", machine: "storm", state: "asks" },
    {
      usage,
      runs: [
        run({ n: 1, startedAt: 10, waited: 4000 }),
        run({
          n: 2,
          startedAt: 15,
          endedAt: null,
          verdict: "needs-you",
          dollars: null,
        }),
      ],
      checks: [
        check({ at: 1 }),
        check({ at: 2, events: 5, seen: 3, passed: 1 }),
        check({ at: 3, outcome: "failed", events: 0, seen: 0 }),
      ],
      events: [
        event("a", 2, { kind: "dropped", reason: "old" }),
        event("b", 2, { kind: "waits", label: null }),
        event("c", 4, { kind: "triaged", label: "spam" }),
        event("d", 5, { kind: "woke", run: 2, label: "bill" }),
        // resume --skip drops "b" again, which counts it no second time.
        event("b", 6, { kind: "dropped", reason: "skipped after the pause" }),
      ],
      log,
    },
    snapshot,
  );
  expect(rows.calls).toEqual([
    [1, "triage", "gpt-6-luna", null],
    [2, "run", "claude-opus-5-5", 0.005],
    [3, "approver", "claude-opus-5-5", 0],
  ]);
  expect(rows.runs).toEqual([
    [1, 10, 20, "done", 0.005, 0, 4000, null],
    // It waits for Robert since its question's entry.
    [2, 15, null, "needs-you", null, 1, null, 5],
  ]);
  expect(rows.failedChecks).toEqual([3]);
  // Each new event once, and whether it passed the gate.
  expect(rows.events).toEqual([
    [2, 0],
    [2, 1],
    [4, 0],
    [5, 1],
  ]);
  expect(rows.marks).toEqual([
    [6, "wrong"],
    [7, "undo"],
    [9, "sent"],
    [10, "digest"],
    [11, "not-sent"],
  ]);
});
