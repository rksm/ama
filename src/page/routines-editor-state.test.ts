import { expect, test } from "bun:test";
import { fixtureRoutines } from "../view/fixtures/routines.ts";
import { type RoutineForm, TIDY_DEFAULT } from "../view/routines.ts";
import {
  addHosts,
  allowRuns,
  buildCreatePayload,
  buildEditPlan,
  buildYamlPreview,
  changeWords,
  clockOfText,
  compileDraft,
  compileSchedule,
  cronLineSays,
  diffSections,
  draftOfSetup,
  type EditorSetup,
  effectiveSandbox,
  type Fresh,
  newDraft,
  overLimit,
  rebaseDraft,
  type ScheduleEdit,
  scheduleEditOf,
  setProfile,
  setupOf,
  switchKind,
} from "./routines-editor-state.ts";
import { WEEKDAYS, WEEKENDS } from "./schedule-rules.ts";

// A Wednesday, so that "fri 18:00" is two days on.
const now = new Date(2026, 11, 9, 10, 0);
const profiles = { work: { harness: "codex" } };
const ctx = { now, profiles };
const fresh: Fresh = {
  model: "sonnet",
  effort: "medium",
  runsPerDay: 24,
  dollarsPerWeek: 5,
  dollarsPerRun: 1,
  maxMinutes: 30,
};

const form = (over: Partial<RoutineForm> = {}): RoutineForm => ({
  task: "Read Hacker News and tell me what matters.",
  every: "1h",
  cron: [],
  by: null,
  profile: null,
  model: "sonnet",
  effort: "medium",
  limits: { "runs-per-day": 24 },
  sandbox: true,
  domains: ["news.ycombinator.com"],
  workspace: null,
  ...over,
});

const setup = (over: Partial<EditorSetup> = {}): EditorSetup => ({
  machine: "storm",
  form: form(),
  trial: false,
  soft: false,
  approver: null,
  tidy: structuredClone(TIDY_DEFAULT),
  trigger: "none",
  ...over,
});

const read = (s: ScheduleEdit) => compileSchedule(s, now, null);

test("several day sets with several times each write one cron line each", () => {
  const s = switchKind(scheduleEditOf(form()), "times");
  s.sets = [
    { days: WEEKDAYS(), times: [clockOfText("7"), clockOfText("12:30")] },
    { days: WEEKENDS(), times: [clockOfText("0930")] },
  ];
  expect(read(s)).toEqual({
    value: {
      every: null,
      cron: ["0 7 * * 1-5", "30 12 * * 1-5", "30 9 * * 0,6"],
      by: null,
    },
  });
  // The lines read back as the same sets.
  const back = switchKind(switchKind(s, "cron"), "times");
  expect(back.sets.map((set) => set.days)).toEqual([WEEKDAYS(), WEEKENDS()]);
  expect(back.sets.flatMap((set) => set.times)).toEqual([
    { h: "07", m: "00" },
    { h: "12", m: "30" },
    { h: "09", m: "30" },
  ]);
  // A time that does not read names its place and shows as typed.
  s.sets[1] = { days: WEEKENDS(), times: [clockOfText("9x")] };
  expect(read(s)).toEqual({
    error: `I can't read "9x" as a time of day yet`,
    at: "t1.0",
  });
  s.sets[1] = {
    days: [false, false, false, false, false, false, false],
    times: [],
  };
  expect(read(s)).toMatchObject({ at: "days1" });
});

test("cron lines: added, edited, deleted, checked, and said in words", () => {
  const s = switchKind(scheduleEditOf(form()), "cron");
  // Every 1h, counted from the last check, has no cron line.
  expect(s.lines).toEqual([""]);
  s.lines = ["0 7 * * 1-5"];
  s.lines.push("0 10 * * 0,6");
  expect(read(s)).toEqual({
    value: { every: null, cron: ["0 7 * * 1-5", "0 10 * * 0,6"], by: null },
  });
  s.lines[1] = "0 61 * * *";
  expect(read(s)).toMatchObject({ at: "cron1" });
  expect(cronLineSays("0 61 * * *")).toHaveProperty("error");
  expect(cronLineSays("0 7 * * 1-5")).toEqual({ words: "Mon to Fri at 7am" });
  expect(cronLineSays("  ")).toBeNull();
  s.lines.splice(1, 1);
  // Blank lines are ignored; duplicate lines stay as written in ROUTINE.md.
  s.lines.push("", " 0 7 * * 1-5 ");
  expect(read(s)).toEqual({
    value: { every: null, cron: ["0 7 * * 1-5", "0 7 * * 1-5"], by: null },
  });
  s.lines = [""];
  expect(read(s)).toMatchObject({ at: "cron0" });
});

test("a switch from times to cron carries the lines, and one back reads them", () => {
  const s = switchKind(scheduleEditOf(form()), "times");
  s.sets = [
    { days: WEEKDAYS(), times: [clockOfText("7:00"), clockOfText("18:00")] },
  ];
  const cron = switchKind(s, "cron");
  expect(cron.lines).toEqual(["0 7,18 * * 1-5"]);
  cron.lines.push("0 10 * * 0,6");
  const times = switchKind(cron, "times");
  expect(times.sets).toEqual([
    {
      days: WEEKDAYS(),
      times: [
        { h: "07", m: "00" },
        { h: "18", m: "00" },
      ],
    },
    { days: WEEKENDS(), times: [{ h: "10", m: "00" }] },
  ]);
  // A line that times cannot show leaves its sets as they were.
  cron.lines = ["*/15 9-16 * * 1-5"];
  expect(switchKind(cron, "times").sets).toEqual(s.sets);
  // Every with a window writes a line too.
  const every = switchKind(cron, "every");
  expect(every.every).toMatchObject({ n: "15", unit: "m" });
  expect(read(every)).toEqual({
    value: { every: null, cron: ["*/15 9-16 * * 1-5"], by: null },
  });
  expect(switchKind(every, "cron").lines).toEqual(["*/15 9-16 * * 1-5"]);
});

test("every with a window, once, and until a deadline", () => {
  const s = switchKind(scheduleEditOf(form()), "every");
  expect(read(s)).toEqual({ value: { every: "1h", cron: [], by: null } });
  s.every.window = { from: clockOfText("9"), to: clockOfText("17") };
  s.every.days = WEEKDAYS();
  expect(read(s)).toEqual({
    value: { every: null, cron: ["0 9-16 * * 1-5"], by: null },
  });
  s.every.window = { from: clockOfText("9:30"), to: clockOfText("17") };
  expect(read(s)).toMatchObject({ at: "from" });
  s.every.window = null;
  s.every.days = WEEKDAYS().map(() => true);
  s.hasBy = true;
  s.byText = "fri 18:00";
  expect(read(s)).toEqual({
    value: { every: "1h", cron: [], by: "2026-12-11 18:00" },
  });
  s.byText = "yesterday-ish";
  expect(read(s)).toMatchObject({ at: "by" });
  const once = switchKind({ ...s, byText: "tomorrow 9" }, "once");
  expect(read(once)).toEqual({
    value: { every: null, cron: [], by: "2026-12-10 09:00" },
  });
  // The routine's own deadline reads, also once it passed.
  const passed = scheduleEditOf({
    every: null,
    cron: [],
    by: "2026-12-01 09:00",
  });
  expect(passed.kind).toBe("once");
  expect(compileSchedule(passed, now, "2026-12-01 09:00")).toEqual({
    value: { every: null, cron: [], by: "2026-12-01 09:00" },
  });
  expect(compileSchedule(passed, now, null)).toMatchObject({ at: "by" });
  // A routine that only its listener wakes keeps no schedule.
  expect(scheduleEditOf({ every: null, cron: [], by: null }).kind).toBe("none");
});

test("a new routine without a trigger starts whole; with one, its keeper starts", () => {
  const d = newDraft("storm", "news", fresh);
  d.task = "Read Hacker News and tell me what matters";
  const direct = buildCreatePayload(d, ctx);
  expect(direct).toEqual({
    plan: {
      name: "hacker-news-what",
      machine: "storm",
      keeper: false,
      start: {
        sandbox: true,
        task: d.task,
        workspace: "news",
        schedule: "0 7 * * 1-5",
        by: null,
        domains: [],
        trial: true,
        profile: null,
        model: "sonnet",
        effort: "medium",
        limits: {
          "runs-per-day": 24,
          "dollars-per-week": 5,
          "dollars-per-run": 1,
          "max-minutes": 30,
        },
      },
      memory: null,
      soft: null,
    },
  });
  d.wantTrigger = true;
  expect(buildCreatePayload(d, ctx)).toEqual({
    problem: expect.objectContaining({ focus: "trigger" }),
  });
  d.triggerHint = "mail";
  d.schedule = switchKind(d.schedule, "every");
  d.schedule.every.n = "5";
  d.schedule.every.unit = "m";
  const keeper = buildCreatePayload(d, ctx);
  expect(keeper).toEqual({
    plan: {
      name: "hacker-news-what",
      machine: "storm",
      keeper: true,
      start: {
        sandbox: true,
        task: d.task,
        workspace: "news",
        trigger: "mail: new mails in your inboxes",
        schedule: "5m",
        by: null,
      },
      memory: null,
      soft: null,
    },
  });
  // With a trigger, the schedule is how often it looks: no warning.
  const compiled = compileDraft(d, null, ctx);
  expect(overLimit(d, compiled.schedule.perDay, null, fresh)).toBeNull();
  // A reminder cannot have a trigger.
  d.schedule = switchKind({ ...d.schedule, byText: "fri 18:00" }, "once");
  expect(buildCreatePayload(d, ctx)).toMatchObject({ plan: { keeper: false } });
  // A tidy that is not the default, and soft limits, follow a direct start.
  d.tidy = { mode: "ask", schedule: "manual" };
  d.soft = true;
  expect(buildCreatePayload(d, ctx)).toMatchObject({
    plan: { memory: { mode: "ask", schedule: "manual" }, soft: { soft: true } },
  });
});

test("a new routine's name follows the task until he types one", () => {
  const d = newDraft("storm", null, fresh);
  expect(compileDraft(d, null, ctx).problems.map((p) => p.focus)).toEqual([
    "task",
  ]);
  d.task = "Check the shop for the blue kettle";
  expect(compileDraft(d, null, ctx).problems).toEqual([]);
  const taken = compileDraft(d, null, {
    ...ctx,
    exists: (m, n) => m === "storm" && n === "shop-blue-kettle",
  });
  expect(taken.problems).toEqual([expect.objectContaining({ focus: "name" })]);
  d.named = true;
  d.name = "Kettle!";
  expect(compileDraft(d, null, ctx).problems[0]?.focus).toBe("name");
});

test("a trigger that turns on goes before a denser schedule", () => {
  const before = setup();
  const after = setup({
    form: form({ every: "5m" }),
    trigger: "on",
  });
  expect(buildEditPlan(before, after)).toEqual([
    { action: "trigger", body: { do: "on", runsPerDay: null } },
    { action: "set", body: { change: { every: "5m", cron: [] } } },
  ]);
});

test("a trigger that goes off takes the runs a day along, or goes after set", () => {
  const before = setup({ form: form({ every: "5m" }), trigger: "on" });
  // Only the runs a day change: one act.
  const raised = setup({
    form: form({ every: "5m", limits: { "runs-per-day": 288 } }),
    trigger: "off",
  });
  expect(buildEditPlan(before, raised)).toEqual([
    { action: "trigger", body: { do: "off", runsPerDay: 288 } },
  ]);
  // A thinner schedule goes first.
  const thinner = setup({ form: form({ every: "1h" }), trigger: "none" });
  expect(buildEditPlan(before, thinner)).toEqual([
    { action: "set", body: { change: { every: "1h", cron: [] } } },
    { action: "trigger", body: { do: "remove", runsPerDay: null } },
  ]);
  // The record's switches follow, in order.
  const more = setup({
    ...thinner,
    trial: true,
    soft: true,
    approver: { model: "opus", effort: "high" },
    tidy: { mode: "ask", schedule: { every: "7d" } },
  });
  expect(buildEditPlan(before, more).map((s) => s.action)).toEqual([
    "set",
    "trigger",
    "trial",
    "limits",
    "approver",
    "memory",
  ]);
  expect(buildEditPlan(more, setup({ ...more, approver: null })).at(0)).toEqual(
    {
      action: "approver",
      body: { model: null, effort: null },
    },
  );
});

test("editing: a trigger that goes needs due times, and its runs a day warn with Allow N", () => {
  const keep = setup({
    form: form({ every: null, cron: [] }),
    trigger: "on",
  });
  const d = draftOfSetup(keep, "storm", "feed");
  expect(d.schedule.kind).toBe("none");
  d.removeTrigger = true;
  expect(compileDraft(d, keep, ctx).problems).toEqual([
    expect.objectContaining({ focus: "when" }),
  ]);
  d.schedule = switchKind(d.schedule, "every");
  d.schedule.every.n = "5";
  d.schedule.every.unit = "m";
  const compiled = compileDraft(d, keep, ctx);
  expect(compiled.problems).toEqual([]);
  const over = overLimit(d, compiled.schedule.perDay, keep, null);
  expect(over).toEqual({ n: 288, limit: 24 });
  allowRuns(d, 288);
  const allowed = compileDraft(d, keep, ctx);
  expect(overLimit(d, allowed.schedule.perDay, keep, null)).toBeNull();
  expect(allowed.setup.form.limits["runs-per-day"]).toBe(288);
});

test("only Claude Code has a sandbox: a run on Codex leaves it, and the hosts stay", () => {
  const d = newDraft("storm", null, fresh);
  d.domains = ["example.com"];
  setProfile(d, "work", profiles, fresh);
  expect(d).toMatchObject({
    profile: "work",
    model: null,
    effort: null,
    wantSandbox: true,
    domains: ["example.com"],
  });
  expect(effectiveSandbox(d, profiles)).toBe(false);
  setProfile(d, null, profiles, fresh);
  expect(d).toMatchObject({ model: "sonnet", effort: "medium" });
  expect(effectiveSandbox(d, profiles)).toBe(true);
  d.wantSandbox = false;
  expect(effectiveSandbox(d, profiles)).toBe(false);
  // A keeper's routine runs on Claude Code until he picks its profile, but
  // a reminder has no keeper: on Codex, it starts outside the sandbox and
  // without its hosts.
  d.wantSandbox = true;
  d.wantTrigger = true;
  d.task = "Watch the shop.";
  d.triggerHint = "a web page";
  setProfile(d, "routine-codex", profiles, fresh);
  expect(effectiveSandbox(d, profiles)).toBe(true);
  d.schedule = switchKind({ ...d.schedule, byText: "fri 18:00" }, "once");
  expect(effectiveSandbox(d, profiles)).toBe(false);
  expect(buildCreatePayload(d, ctx)).toMatchObject({
    plan: { keeper: false, start: { sandbox: false, domains: [] } },
  });
  // A rebase that turns the sandbox on keeps it off on his Codex profile.
  const keep = setup({ form: form({ sandbox: false }) });
  const e = draftOfSetup(keep, "storm", "hn");
  setProfile(e, "routine-codex", profiles, fresh);
  const next = setup({ form: form({ sandbox: true }) });
  const out = rebaseDraft(e, keep, next, now);
  expect(out.wantSandbox).toBe(true);
  expect(buildEditPlan(next, compileDraft(out, next, ctx).setup)).toEqual([
    {
      action: "set",
      body: {
        change: {
          profile: "routine-codex",
          model: null,
          effort: null,
          sandbox: false,
        },
      },
    },
  ]);
});

test("hosts are taken plain, and a word that is no host stays out", () => {
  expect(
    addHosts(["a.com"], "https://News.Ycombinator.com/item?id=1, a.com bad"),
  ).toEqual({ domains: ["a.com", "news.ycombinator.com"], bad: ["bad"] });
});

test("the host field's text counts before its RET, and a word there that is no host name keeps the routine from starting or saving", () => {
  const d = newDraft("storm", null, fresh);
  d.task = "Read Hacker News.";
  d.hostText = "https://news.ycombinator.com/news";
  expect(buildCreatePayload(d, ctx)).toMatchObject({
    plan: { start: { domains: ["news.ycombinator.com"] } },
  });
  d.hostText = "news.ycombinator.com github";
  expect(buildCreatePayload(d, ctx)).toEqual({
    problem: {
      focus: "access",
      at: "host",
      error: "github: no host name, as news.ycombinator.com",
    },
  });
  // Outside the sandbox the field does not show, and its text does not count.
  d.wantSandbox = false;
  expect(compileDraft(d, null, ctx).problems).toEqual([]);
  // Editing, the typed hosts are a change, and a bad word a problem.
  const keep = setup();
  const e = draftOfSetup(keep, "storm", "hn");
  e.hostText = "hn.algolia.com";
  expect(buildEditPlan(keep, compileDraft(e, keep, ctx).setup)).toEqual([
    {
      action: "set",
      body: {
        change: { domains: ["news.ycombinator.com", "hn.algolia.com"] },
      },
    },
  ]);
  e.hostText = "localhost";
  expect(compileDraft(e, keep, ctx).problems).toEqual([
    expect.objectContaining({ focus: "access", at: "host" }),
  ]);
});

test("a limit that is no number names its field; an empty one keeps the routine's", () => {
  const keep = setup();
  const d = draftOfSetup(keep, "storm", "hn");
  d.limits["runs-per-day"] = "";
  expect(compileDraft(d, keep, ctx).setup.form.limits).toEqual({
    "runs-per-day": 24,
  });
  d.limits["dollars-per-run"] = "lots";
  expect(compileDraft(d, keep, ctx).problems).toEqual([
    expect.objectContaining({ focus: "limits", at: "dollars-per-run" }),
  ]);
});

test("a keeper's routine hides its limits, so a limit that is no number holds no start back, and stays for a way back", () => {
  const d = newDraft("storm", null, fresh);
  d.task = "Watch the shop for the blue kettle.";
  d.limits["runs-per-day"] = "x";
  expect(compileDraft(d, null, ctx).problems).toEqual([
    expect.objectContaining({ focus: "limits", at: "runs-per-day" }),
  ]);
  d.wantTrigger = true;
  d.triggerHint = "a web page";
  expect(buildCreatePayload(d, ctx)).toMatchObject({ plan: { keeper: true } });
  expect(d.limits["runs-per-day"]).toBe("x");
});

test("a rebase keeps his changes and takes the routine's others", () => {
  const prev = setup();
  const d = draftOfSetup(prev, "storm", "hn");
  d.task = "Read Hacker News and Lobsters.";
  d.limits["runs-per-day"] = "48";
  // A run moved the deadline, and the page turned the trial on.
  const next = setup({
    form: form({
      by: "2026-12-20 09:00",
      limits: { "runs-per-day": 24, "dollars-per-run": 2 },
    }),
    trial: true,
  });
  const out = rebaseDraft(d, prev, next, now);
  expect(out.task).toBe("Read Hacker News and Lobsters.");
  expect(out.limits["runs-per-day"]).toBe("48");
  expect(out.limits["dollars-per-run"]).toBe("2");
  expect(out.trial).toBe(true);
  expect(out.schedule).toMatchObject({
    kind: "every",
    hasBy: true,
    byText: "2026-12-20 09:00",
  });
  // His cadence stays, with the routine's new deadline.
  const d2 = draftOfSetup(prev, "storm", "hn");
  d2.schedule.every.n = "2";
  const out2 = rebaseDraft(d2, prev, next, now);
  expect(compileSchedule(out2.schedule, now, next.form.by)).toEqual({
    value: { every: "2h", cron: [], by: "2026-12-20 09:00" },
  });
});

test("a rebase reads the cadence apart from the deadline: a once routine's time stays its deadline, and a half-typed one holds no new cadence back", () => {
  const prev = setup();
  // He makes it every 2h; a run makes it a once routine.
  const d = draftOfSetup(prev, "storm", "hn");
  d.schedule.every.n = "2";
  const once = setup({
    form: form({ every: null, cron: [], by: "2026-12-20 09:00" }),
  });
  const out = rebaseDraft(d, prev, once, now);
  expect(buildEditPlan(once, compileDraft(out, once, ctx).setup)).toEqual([
    { action: "set", body: { change: { every: "2h", cron: [] } } },
  ]);
  // He types a deadline, half way; a run makes it every 6h.
  const d2 = draftOfSetup(prev, "storm", "hn");
  d2.schedule.hasBy = true;
  d2.schedule.byText = "2026-12-";
  const six = setup({ form: form({ every: "6h" }) });
  const out2 = rebaseDraft(d2, prev, six, now);
  expect(out2.schedule).toMatchObject({
    kind: "every",
    every: { n: "6", unit: "h" },
    hasBy: true,
    byText: "2026-12-",
  });
  out2.schedule.byText = "fri 18:00";
  expect(buildEditPlan(six, compileDraft(out2, six, ctx).setup)).toEqual([
    { action: "set", body: { change: { by: "2026-12-11 18:00" } } },
  ]);
  // He types a cadence, half way; a run gives it a deadline.
  const d3 = draftOfSetup(prev, "storm", "hn");
  d3.schedule.every.n = "";
  const dated = setup({ form: form({ by: "2026-12-20 09:00" }) });
  expect(rebaseDraft(d3, prev, dated, now).schedule).toMatchObject({
    every: { n: "" },
    hasBy: true,
    byText: "2026-12-20 09:00",
  });
});

test("a rebase onto a routine whose trigger went leaves no switch of it to save", () => {
  const on = setup({ trigger: "on" });
  const d = draftOfSetup(on, "storm", "hn");
  d.triggerState = "off";
  const gone = setup({ trigger: "none" });
  const out = rebaseDraft(d, on, gone, now);
  expect(out).toMatchObject({ triggerState: "none", removeTrigger: false });
  expect(buildEditPlan(gone, compileDraft(out, gone, ctx).setup)).toEqual([]);
});

test("cron lines that At times would write otherwise stay as they are, so an untouched schedule is no change", () => {
  const keep = setup({
    form: form({ every: null, cron: ["0 7 * * 1-5", "0 8 * * 1-5"] }),
  });
  const d = draftOfSetup(keep, "storm", "hn");
  expect(d.schedule).toMatchObject({
    kind: "cron",
    lines: ["0 7 * * 1-5", "0 8 * * 1-5"],
  });
  expect(diffSections(keep, compileDraft(d, keep, ctx).setup)).toEqual([]);
  d.task = "Read Lobsters too.";
  expect(buildEditPlan(keep, compileDraft(d, keep, ctx).setup)).toEqual([
    { action: "set", body: { change: { task: "Read Lobsters too." } } },
  ]);
  for (const line of ["0 7 * * MON-FRI", "0 07 * * 1-5"])
    expect(
      scheduleEditOf({ every: null, cron: [line], by: null }),
    ).toMatchObject({ kind: "cron", lines: [line] });
  // Lines that At times writes back as they are show as times.
  expect(
    scheduleEditOf({
      every: null,
      cron: ["0 7 * * 1-5", "0 9 * * 0,6"],
      by: null,
    }).kind,
  ).toBe("times");
});

test("the sections that differ, and their words", () => {
  const before = setup();
  const after = setup({
    form: form({ every: "1d", domains: [] }),
    trigger: "on",
    soft: true,
  });
  expect(diffSections(before, after)).toEqual([
    "when",
    "trigger",
    "limits-mode",
    "access",
  ]);
  expect(changeWords(before, after)).toEqual([
    "schedule 1h → 1d",
    "hosts news.ycombinator.com → none",
    "trigger none → on",
    "limits hard → soft",
  ]);
  expect(changeWords(after, setup({ ...after, trigger: "none" }))).toEqual([
    "trigger removed",
  ]);
  // A routine as it is shows no change.
  const keep = setup();
  expect(
    diffSections(
      keep,
      compileDraft(draftOfSetup(keep, "storm", "hn"), keep, ctx).setup,
    ),
  ).toEqual([]);
});

test("setupOf reads a routine's view", () => {
  const view = fixtureRoutines(now.getTime()).find((v) => v.form);
  if (!view?.form) throw new Error("the fixtures have a routine with a form");
  const s = setupOf(view, view.form);
  expect(s.form.task).toBe(view.form.task);
  expect(s.trial).toBe(view.record?.trial != null);
  expect(diffSections(s, setupOf(view, view.form))).toEqual([]);
});

test("the YAML preview writes more than one cron line as a list, and marks a change", () => {
  const before = setup();
  const d = draftOfSetup(before, "storm", "hn");
  d.schedule = switchKind(d.schedule, "cron");
  d.schedule.lines = ["0 7 * * 1-5", "0 10 * * 0,6"];
  const lines = buildYamlPreview(d, before, ctx);
  const changed = lines.filter((l) => l.kind === "add" || l.kind === "del");
  expect(changed).toEqual([
    { text: "every: 1h", kind: "del" },
    { text: "cron:", kind: "add" },
    { text: '  - "0 7 * * 1-5"', kind: "add" },
    { text: '  - "0 10 * * 0,6"', kind: "add" },
  ]);
  expect(lines[0]).toEqual({ text: "# ROUTINE.md · storm/hn", kind: "header" });
  // In a block, only the lines that change are marked, and a cron line
  // that stays in the list stays plain.
  d.model = "opus";
  d.schedule.lines = ["0 10 * * 0,6", "0 18 * * 5"];
  const run = buildYamlPreview(d, before, ctx);
  const at = run.findIndex((l) => l.text === "run:");
  expect(run.slice(at, at + 4)).toEqual([
    { text: "run:", kind: "plain" },
    { text: "  model: sonnet", kind: "del" },
    { text: "  model: opus", kind: "add" },
    { text: "  effort: medium", kind: "plain" },
  ]);
  const before2 = setup({
    form: form({ every: null, cron: ["0 7 * * 1-5", "0 10 * * 0,6"] }),
  });
  const cron = buildYamlPreview(d, before2, ctx).filter((l) =>
    l.text.startsWith('  - "'),
  );
  expect(cron).toEqual([
    { text: '  - "0 7 * * 1-5"', kind: "del" },
    { text: '  - "0 10 * * 0,6"', kind: "plain" },
    { text: '  - "0 18 * * 5"', kind: "add" },
  ]);
  // A new routine's lines show as they are.
  const fresh_ = newDraft("storm", null, fresh);
  fresh_.task = "x";
  expect(
    buildYamlPreview(fresh_, null, ctx).some(
      (l) => l.kind === "add" || l.kind === "del",
    ),
  ).toBe(false);
  // Outside the sandbox, a new routine starts without its hosts.
  fresh_.domains = ["a.com"];
  fresh_.wantSandbox = false;
  const texts = buildYamlPreview(fresh_, null, ctx).map((l) => l.text);
  expect(texts).toContain("sandbox: off");
  expect(texts).not.toContain("domains:");
});

test("the YAML preview adds and drops a block's heading with the whole block", () => {
  const blocks = (lines: ReturnType<typeof buildYamlPreview>) =>
    lines.filter(
      (l) =>
        l.text === "run:" ||
        l.text.startsWith("  model:") ||
        l.text.startsWith("  effort:"),
    );
  const bare = setup({ form: form({ model: null, effort: null }) });
  const d = draftOfSetup(bare, "storm", "hn");
  d.model = "opus";
  expect(blocks(buildYamlPreview(d, bare, ctx))).toEqual([
    { text: "run:", kind: "add" },
    { text: "  model: opus", kind: "add" },
  ]);
  const keep = setup();
  const e = draftOfSetup(keep, "storm", "hn");
  e.model = null;
  e.effort = null;
  expect(blocks(buildYamlPreview(e, keep, ctx))).toEqual([
    { text: "run:", kind: "del" },
    { text: "  model: sonnet", kind: "del" },
    { text: "  effort: medium", kind: "del" },
  ]);
});

test("rebaseSchedule keeps an unchecked deadline gone and adopts external deadline updates in Once mode", () => {
  // 1. User unchecks "until a deadline" (leaving stale byText), and external cadence disappears.
  const prev = setup({
    form: form({ every: "1h", cron: [], by: "2026-12-20 09:00" }),
  });
  const d1 = draftOfSetup(prev, "storm", "hn");
  d1.schedule.hasBy = false;
  const nextOnce = setup({
    form: form({ every: null, cron: [], by: "2026-12-25 09:00" }),
  });
  const r1 = rebaseDraft(d1, prev, nextOnce, now);
  expect(r1.schedule.kind).toBe("none");
  expect(r1.schedule.hasBy).toBe(false);
  expect(r1.schedule.byText).toBe("");
  expect(compileDraft(r1, nextOnce, ctx).setup.form.by).toBeNull();

  // 2. User switches repeating-with-deadline routine to Once, and external deadline moves.
  const d2 = draftOfSetup(prev, "storm", "hn");
  d2.schedule = switchKind(d2.schedule, "once");
  const nextMoved = setup({
    form: form({ every: "1h", cron: [], by: "2026-12-25 09:00" }),
  });
  const r2 = rebaseDraft(d2, prev, nextMoved, now);
  expect(r2.schedule.kind).toBe("once");
  expect(r2.schedule.byText).toBe("2026-12-25 09:00");
  expect(compileDraft(r2, nextMoved, ctx).setup.form.by).toBe(
    "2026-12-25 09:00",
  );
  // 3. Duplicate cron lines in ROUTINE.md stay untouched and clean on open.
  const dup = setup({
    form: form({ every: null, cron: ["0 7 * * 1-5", "0 7 * * 1-5"] }),
  });
  const d3 = draftOfSetup(dup, "storm", "hn");
  expect(d3.schedule.kind).toBe("cron");
  expect(diffSections(dup, compileDraft(d3, dup, ctx).setup)).toEqual([]);
});

test("changing machine while editing plans a move first, checks target status and conflicts, and survives rebase", () => {
  const keep = setup({ machine: "agent-1" });
  const d = draftOfSetup(keep, "agent-1", "hyper-activity");
  d.machine = "storm";
  d.workspace = "ops";
  const onlineCtx = {
    ...ctx,
    machineStatus: (m: string) => (m === "storm" ? "online" : "offline"),
    exists: (m: string, n: string) => m === "agent-1" && n === "hyper-activity",
  };
  const compiled = compileDraft(d, keep, onlineCtx);
  expect(compiled.problems).toEqual([]);
  expect(diffSections(keep, compiled.setup)).toEqual(["machine", "workspace"]);
  expect(changeWords(keep, compiled.setup)).toEqual([
    "machine agent-1 → storm",
    "workspace No workspace → ops",
  ]);
  expect(buildEditPlan(keep, compiled.setup)).toEqual([
    { action: "move", body: { to: "storm" } },
    { action: "set", body: { change: { workspace: "ops" } } },
  ]);
  expect(buildYamlPreview(d, keep, onlineCtx).slice(0, 3)).toEqual([
    { text: "# move", kind: "header" },
    { text: "machine: agent-1", kind: "del" },
    { text: "machine: storm", kind: "add" },
  ]);
  // Rebase keeps the chosen destination machine while taking external edits.
  const next = setup({
    machine: "agent-1",
    form: form({ every: "2h", cron: [] }),
  });
  const rebased = rebaseDraft(d, keep, next, now);
  expect(rebased.machine).toBe("storm");
  expect(rebased.workspace).toBe("ops");
  expect(rebased.schedule.every.n).toBe("2");
  // An offline target machine or duplicate routine name blocks the save.
  const offline = compileDraft(d, keep, {
    ...ctx,
    machineStatus: () => "offline",
  });
  expect(offline.problems).toEqual([
    {
      focus: "machine",
      error: "storm is offline: the move needs the machine connected.",
    },
  ]);
  const taken = compileDraft(d, keep, {
    ...ctx,
    machineStatus: () => "online",
    exists: (m, n) => m === "storm" && n === "hyper-activity",
  });
  expect(taken.problems).toEqual([
    { focus: "machine", error: "storm has a routine hyper-activity already" },
  ]);
});
