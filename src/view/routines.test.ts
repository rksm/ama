import { expect, test } from "bun:test";
import { fixtureEvents, fixtureRoutines } from "./fixtures/routines.ts";
import { lastActivity, sortRoutines } from "./routine-order.ts";
import {
  asRoutineChange,
  CHECKS_LISTED,
  editRoutineAddress,
  failureWait,
  formChanges,
  formDelta,
  LATE_GRACE,
  maySays,
  NO_WORKSPACE,
  newRoutineAddress,
  quietDays,
  ROUTINE_STATES,
  recentEvents,
  removedFeedKey,
  routineRowFromView,
  routineRowState,
  routineState,
  routineViewFromRow,
  runAgentId,
  runMachine,
  scheduleOf,
  waitNote,
  withChange,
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

test("a form's change holds the settings that differ, and names them", () => {
  const before = fixtureRoutines(Date.now()).find(
    (r) => r.name === "rss-digest",
  )?.form;
  if (!before) throw new Error("no rss-digest");
  expect(formDelta(before, before)).toEqual({});
  expect(formChanges(before, before)).toEqual([]);
  // A schedule is a time, or cron lines with ; or a line break between them.
  expect(scheduleOf(" 1d ")).toEqual({ every: "1d", cron: [] });
  expect(scheduleOf("0 7 * * 1-5; 0 9 * * 0,6")).toEqual({
    every: null,
    cron: ["0 7 * * 1-5", "0 9 * * 0,6"],
  });
  const after = {
    ...before,
    ...scheduleOf("0 7 * * 1-5"),
    profile: "codex",
    effort: null,
    limits: { ...before.limits, "runs-per-day": 3 },
    sandbox: false,
    task: "Sum up the feeds.",
  };
  const change = formDelta(before, after);
  expect(change).toEqual({
    task: "Sum up the feeds.",
    every: null,
    cron: ["0 7 * * 1-5"],
    profile: "codex",
    effort: null,
    limits: { "runs-per-day": 3 },
    sandbox: false,
  });
  expect(withChange(before, change)).toEqual(after);
  expect(formChanges(before, after)).toEqual([
    "schedule 60m → 0 7 * * 1-5",
    "profile routine → codex",
    "effort low → none",
    "runs-per-day 2 → 3",
    "sandbox on → off",
    "instructions",
  ]);
  // The change passes the check of a request's body, which names what is wrong.
  expect(asRoutineChange(change)).toEqual(change);
  expect(asRoutineChange({ by: "2026-12-12T18:00" })).toEqual({
    by: "2026-12-12 18:00",
  });
  for (const [bad, why] of [
    [[], "the changes are an object"],
    [{ colour: "red" }, "no setting colour"],
    [{ task: " " }, "the task is a text"],
    [{ model: "a b" }, "model must be one word or null"],
    [{ every: "1h" }, "a schedule names both every and cron"],
    [{ every: "1h", cron: ["0 7 * * *"] }, "give every or cron lines"],
    [
      { limits: { "runs-per-day": 0 } },
      "runs-per-day must be a number above 0",
    ],
    [{ limits: { runs: 1 } }, "no limit: runs"],
    [{ sandbox: "off" }, "sandbox must be true or false"],
    [{ domains: ["https://a.org"] }, "domains must be host names"],
  ] as const)
    expect(asRoutineChange(bad)).toStartWith(why);
});

test("maySays tells whether the rules of may decide what a run asks", () => {
  const says = (asks: { harness: string; asks: boolean } | null | undefined) =>
    maySays({ asks });
  expect(says({ harness: "claude", asks: true })).toBe("rules");
  // The mode that asks nothing, on any harness.
  expect(says({ harness: "claude", asks: false })).toBe("nothing");
  expect(says({ harness: "codex", asks: false })).toBe("nothing");
  // Another harness asks by its own mode.
  expect(says({ harness: "codex", asks: true })).toBe("own");
  // The machine has no such profile, or its ama predates the field.
  expect(says(null)).toBeNull();
  expect(says(undefined)).toBeNull();
});

test("the routine editor's addresses carry the workspace and the property in focus", () => {
  expect(newRoutineAddress()).toBe("/routines/new");
  expect(newRoutineAddress(null)).toBe("/routines/new");
  expect(newRoutineAddress(NO_WORKSPACE)).toBe("/routines/new");
  expect(newRoutineAddress("home & mail")).toBe(
    "/routines/new#workspace=home%20%26%20mail",
  );
  const routine = { machine: "storm one", name: "mail" };
  expect(editRoutineAddress(routine)).toBe("/routines/storm%20one/mail/edit");
  expect(editRoutineAddress(routine, "schedule")).toBe(
    "/routines/storm%20one/mail/edit#focus=schedule",
  );
});

test("routineRowFromView and routineViewFromRow match full fixture routines for state, waitNote, sort, and time transitions", () => {
  const now = Date.UTC(2026, 11, 16, 12, 0);
  const full = fixtureRoutines(now);
  const partial = full.map((v) =>
    routineViewFromRow(routineRowFromView(v, now), v.machine, now),
  );
  for (let i = 0; i < full.length; i++) {
    const f = full[i] as (typeof full)[number];
    const p = partial[i] as (typeof partial)[number];
    const row = routineRowFromView(f, now);
    expect(routineRowState(row, now)).toBe(f.state);
    expect(p.state).toBe(f.state);
    expect(waitNote(p)).toBe(waitNote(f));
    expect(lastActivity(p)).toBe(lastActivity(f));
    expect(p.cost.week).toBe(f.cost.week);
    expect(p.cost.weekUnpriced).toEqual(f.cost.weekUnpriced);
    expect(p.indicator).toBeDefined();
  }
  for (const sort of ["needs-you", "activity", "created", "name"] as const) {
    expect(sortRoutines(partial, sort).map((r) => r.name)).toEqual(
      sortRoutines(full, sort).map((r) => r.name),
    );
  }
  // State transitions with clock alone without changing the row: pause expires, and nextCheck goes late.
  const paused = full.find(
    (r) => r.state === "paused" && r.record?.paused?.until,
  );
  expect(paused).toBeDefined();
  if (paused?.record?.paused?.until) {
    const row = routineRowFromView(paused, now);
    expect(routineRowState(row, paused.record.paused.until - 1)).toBe("paused");
    expect(routineRowState(row, paused.record.paused.until + 1)).not.toBe(
      "paused",
    );
  }
  const on = full.find((r) => r.state === "on" && r.record?.nextCheck != null);
  expect(on).toBeDefined();
  if (on?.record?.nextCheck != null) {
    const row = routineRowFromView(on, now);
    expect(routineRowState(row, on.record.nextCheck + LATE_GRACE)).toBe("on");
    expect(routineRowState(row, on.record.nextCheck + LATE_GRACE + 1)).toBe(
      "late",
    );
  }
  expect(removedFeedKey({ name: "old", at: 123 })).toBe(".removed/old.123");
  // routineState and routineRowState agree: an off routine with an error is "broken".
  expect(routineState(null, null, now, null, 0, "bad ROUTINE.md")).toBe(
    "broken",
  );
  expect(routineState(null, null, now, null, 0, null)).toBe("off");
});
