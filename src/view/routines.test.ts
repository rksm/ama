import { expect, test } from "bun:test";
import { fixtureEvents, fixtureRoutines } from "./fixtures/routines.ts";
import {
  CHECKS_LISTED,
  failureWait,
  quietDays,
  ROUTINE_STATES,
  recentEvents,
  routineState,
  runAgentId,
  runMachine,
  withShownStderr,
} from "./routines.ts";

test("the fixtures show every state once or more", () => {
  const states = new Set(fixtureRoutines(Date.now()).map((r) => r.state));
  expect([...states].sort()).toEqual([...ROUTINE_STATES].sort());
});

test("a script change that waits for Robert makes a routine ask (P14)", () => {
  const now = Date.now();
  const mail = fixtureRoutines(now).find((r) => r.name === "mail-filer");
  if (!mail?.record) throw new Error("no mail-filer");
  const state = (changes: number) =>
    routineState(mail.record, mail.settings, now, null, changes);
  expect([state(0), state(1)]).toEqual(["on", "asks"]);
});

test("bike-watch's checks pass and wake its two runs", () => {
  const bike = fixtureRoutines(Date.now()).find((r) => r.name === "bike-watch");
  const checks = bike?.checks ?? [];
  expect(checks.reduce((n, c) => n + c.passed, 0)).toBe(2);
  expect(checks.flatMap((c) => (c.woke === null ? [] : [c.woke]))).toEqual([
    6, 7,
  ]);
});

test("a failed check waits 2, 4, and 8 minutes, then an hour", () => {
  expect([0, 1, 2, 3, 4, 9].map((n) => failureWait(n) / 60_000)).toEqual([
    0, 2, 4, 8, 60, 60,
  ]);
});

test("a day's quiet line counts the new events and the drops", () => {
  const bike = fixtureRoutines(Date.now()).find((r) => r.name === "bike-watch");
  const days = quietDays(bike?.checks ?? []);
  expect(days.length).toBeGreaterThan(0);
  expect(days.reduce((n, d) => n + d.dropped, 0)).toBe(2);
});

test("the view carries the stderr of only the newest checks that the page can list", () => {
  const bike = fixtureRoutines(Date.now()).find((r) => r.name === "bike-watch");
  const checks = (bike?.checks ?? []).map((c, i) => ({
    ...c,
    stderr: `warning ${i}`,
  }));
  const kept = withShownStderr(checks);
  expect(kept).toHaveLength(checks.length);
  expect(kept.filter((c) => c.stderr).map((c) => c.stderr)).toEqual(
    checks.slice(-CHECKS_LISTED).map((c) => c.stderr),
  );
});

test("the view's events: the newest first decided, the run that each woke, without those that wait", () => {
  const now = Date.now();
  const all = fixtureRoutines(now);
  const mail = all.find((r) => r.name === "mail-filer");
  const lines = fixtureEvents(now)["mail-filer"] ?? [];
  if (!mail) throw new Error("no mail-filer");
  const rows = recentEvents(lines, mail.runs, mail.record);
  // msg-8820 waits, so the record lists it; the run's file names the run of
  // msg-8812, of which events.jsonl only says that it passed.
  expect(rows.map((e) => [e.id, e.fate.kind])).toEqual([
    ["msg-8807", "dropped"],
    ["msg-8811", "triaged"],
    ["msg-8812", "woke"],
    ["msg-8813", "woke"],
    ["msg-8818", "dropped"],
  ]);
  expect(rows[2]?.fate).toEqual({ kind: "woke", run: 31, label: "invoice" });
  expect(rows[0]).not.toHaveProperty("line");
  // The newest `most`, and an event's last line wins.
  const [first] = lines;
  if (!first) throw new Error("no event");
  const again = {
    ...first,
    fate: { kind: "dropped" as const, reason: "skipped" },
  };
  expect(
    recentEvents([...lines, again], [], null, 2).map((e) => [e.id, e.fate]),
  ).toEqual([
    ["msg-8820", { kind: "waits", label: "contract" }],
    ["msg-8807", { kind: "dropped", reason: "skipped" }],
  ]);
  // A long title is cut.
  const long = { ...first, title: "x".repeat(300) };
  expect(recentEvents([long], [], null)[0]?.title).toHaveLength(201);
});

test("a run before a move ran on the machine that the routine left, under its name there", () => {
  const routine = {
    name: "post",
    formerNames: [
      { name: "mail", runs: 2, since: 0, until: 1 },
      { name: "post", runs: 5, since: 1, until: 2, machine: "agent-1" },
    ],
  };
  expect([1, 3, 5, 6].map((n) => runMachine(routine, n))).toEqual([
    "agent-1",
    "agent-1",
    "agent-1",
    null,
  ]);
  expect(runAgentId(routine, 2)).toBe("mail-r2");
  expect(runAgentId(routine, 5)).toBe("post-r5");
  expect(runMachine({ name: "post" }, 1)).toBeNull();
});
