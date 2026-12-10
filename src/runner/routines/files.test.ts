import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRoutine,
  type FreshRoutine,
  freshRoutineText,
  listRoutines,
  mayCommands,
  movedTriage,
  parseRoutine,
  parseSandbox,
  readRoutine,
  repoDir,
  routineForm,
  routineWorkspace,
  sandboxEntryText,
  unwrittenText,
  withAddedEntry,
  withMayCommands,
  withoutTrigger,
  withRoutineChange,
  withSandboxSettings,
} from "./files.ts";
import { git } from "./git.ts";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-files-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const MAIL_FILER = `---
every: 5m
trigger:
  triage:
    ask: Does this mail carry a document worth keeping?
    wake-on: [invoice, contract, tax, insurance, official]
gate:
  batch: 15m
run:
  profile: routine
  model: sonnet
  effort: low
  max-minutes: 10
may:
  write: [~/Documents/**]
  ask-first: [delete, send-mail]
tell: digest 18:00
budget:
  runs-per-day: 12
  dollars-per-week: 5
keep:
  quiet: 14d
---

File the documents of new mail.
`;

test("ROUTINE.md's settings and instructions", () => {
  const { settings, instructions } = parseRoutine(MAIL_FILER);
  expect(settings).toEqual({
    every: 300_000,
    cron: null,
    late: null,
    tz: null,
    once: false,
    by: null,
    gate: {
      triage: {
        ask: "Does this mail carry a document worth keeping?",
        wakeOn: ["invoice", "contract", "tax", "insurance", "official"],
      },
      batch: 900_000,
    },
    run: { profile: "routine", model: "sonnet", effort: "low", maxMinutes: 10 },
    may: {
      write: ["~/Documents/**"],
      run: [],
      askFirst: ["delete", "send-mail"],
    },
    tell: { at: "digest", time: "18:00" },
    budget: { runsPerDay: 12, dollarsPerWeek: 5, dollarsPerRun: null },
    keep: { quiet: 14 * 86_400_000 },
  });
  expect(instructions).toBe("File the documents of new mail.");
});

test("an error in ROUTINE.md names the file's line", () => {
  const error = (text: string) => {
    try {
      parseRoutine(text);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };
  expect(error(MAIL_FILER.replace("every: 5m", "every: often"))).toBe(
    'line 2: every must be a duration such as 5m, 2h, or 14d, not "often"',
  );
  expect(
    error(MAIL_FILER.replace("  max-minutes: 10", "  max-minutez: 10")),
  ).toStartWith("line 13: no setting run.max-minutez");
  expect(
    error(MAIL_FILER.replace("dollars-per-week: 5", "dollars-per-week: -1")),
  ).toBe("line 20: dollars-per-week must be a number above 0");
  expect(
    error(MAIL_FILER.replace("tell: digest 18:00", "tell: [later")),
  ).toStartWith("line 17: ");
  expect(
    error(MAIL_FILER.replace("tell: digest 18:00", "tell: digest 25:00")),
  ).toBe(
    'line 17: tell is "now" or "digest HH:MM", a time from 00:00 to 23:59',
  );
  expect(error("every: 5m\n")).toStartWith("line 1: ");
  expect(error("---\nevery: 5m\n")).toBe(
    'line 3: the settings end with a "---" line',
  );
  expect(error("---\nevery: 30s\n---\n")).toBe(
    "line 2: every is a minute or longer",
  );
  expect(
    error(MAIL_FILER.replace("wake-on: [invoice,", "wake-on: [none,")),
  ).toBe(
    'line 6: wake-on cannot hold "none", the answer for an event that fits no label',
  );
});

test("the trigger's triage, its old place under gate:, and its removal (D83)", async () => {
  const error = (text: string) => {
    try {
      parseRoutine(text);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };
  expect(parseRoutine(MAIL_FILER).settings.gate).toMatchObject({
    batch: 900_000,
    triage: { ask: "Does this mail carry a document worth keeping?" },
  });
  // The old place, and a key that is no setting, name the fix.
  const old = MAIL_FILER.replace(
    "trigger:\n  triage:",
    "gate:\n  triage:",
  ).replace("gate:\n  batch: 15m", "  batch: 15m");
  expect(error(old)).toBe(
    "line 4: gate.triage is trigger.triage since D83: move triage under a section trigger:",
  );
  expect(error(MAIL_FILER.replace("  batch: 15m", "  batches: 15m"))).toBe(
    "line 8: no setting gate.batches: use batch",
  );
  expect(error(MAIL_FILER.replace("  triage:", "  triages:"))).toStartWith(
    "line 4: no setting trigger.triages: use triage",
  );

  // The tick's one-time move puts the triage's lines in gate's place, and
  // keeps batch under gate.
  expect(movedTriage(old)).toBe(MAIL_FILER);
  const alone = old.replace("  batch: 15m\n", "");
  expect(movedTriage(alone)).toBe(
    MAIL_FILER.replace("gate:\n  batch: 15m\n", ""),
  );
  expect(movedTriage(MAIL_FILER)).toBe(MAIL_FILER);
  expect(() =>
    movedTriage(
      "---\nevery: 5m\ngate: {triage: {ask: x, wake-on: [y]}}\n---\n",
    ),
  ).toThrow(
    "ama cannot move gate.triage to trigger.triage (gate is written on one line): move it by hand, and commit it",
  );

  // The removal takes the section's lines and no other.
  const without = MAIL_FILER.replace(/trigger:\n( {2}.*\n)+/, "");
  expect(withoutTrigger(MAIL_FILER)).toBe(without);
  expect(parseRoutine(without).settings.gate).toEqual({
    batch: 900_000,
    triage: null,
  });
  const flow = MAIL_FILER.replace(
    /trigger:\n( {2}.*\n)+/,
    "trigger: {triage: {ask: x, wake-on: [y]}}\n",
  );
  expect(withoutTrigger(flow)).toBe(without);

  // A trigger script of the old name breaks the routine with the fix.
  const repo = join(dir, "storm");
  const folder = await createRoutine(repo, "mail", process.env);
  await Bun.write(join(folder, "ROUTINE.md"), MAIL_FILER);
  await Bun.write(join(folder, "watch"), "#!/bin/sh\n");
  expect((await readRoutine(folder)).error).toBe(
    "the file watch is the trigger script's name from before D83: rename it to trigger, and commit it",
  );
});

test("a clock schedule: cron lines, their zone, and their grace, with their errors", () => {
  const read = (yaml: string) => parseRoutine(`---\n${yaml}\n---\n`).settings;
  const error = (yaml: string) => {
    try {
      read(yaml);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };
  expect(read("cron: 0 7 * * 1-5")).toMatchObject({
    every: null,
    cron: ["0 7 * * 1-5"],
    late: null,
    tz: null,
  });
  expect(
    read(
      "cron:\n  - 0 7 * * MON-FRI\n  - '@daily'\ntz: America/New_York\nlate: 2h",
    ),
  ).toMatchObject({
    cron: ["0 7 * * MON-FRI", "@daily"],
    late: 2 * 3_600_000,
    tz: "America/New_York",
  });
  // The zone also goes with every, for the digest's time (S4).
  expect(read("every: 5m\ntz: UTC")).toMatchObject({
    every: 300_000,
    tz: "UTC",
  });
  expect(error("every: 5m\ncron: 0 7 * * *")).toBe(
    "line 3: give every or cron, not both",
  );
  expect(error("every: 5m\nlate: 1h")).toBe(
    "line 3: late goes with cron only: after a time off, every runs one check",
  );
  expect(error("late: 1h")).toStartWith("line 2: late goes with cron only");
  expect(error("cron: 0 7 * *")).toStartWith(
    'line 2: the cron line "0 7 * *": Invalid cron expression',
  );
  expect(error("cron: 0 7 30 2 *")).toBe(
    'line 2: the cron line "0 7 30 2 *" names no time',
  );
  expect(error("cron: []")).toBe(
    "line 2: cron is a cron line or a list of them, such as 0 7 * * 1-5",
  );
  expect(error("cron: 7")).toStartWith("line 2: cron is a cron line or a list");
  expect(read("cron: 0 7 * * *\ntz: europe/berlin").tz).toBe("Europe/Berlin");
  expect(error("cron: 0 7 * * *\ntz: Mars/Olympus")).toBe(
    'line 3: tz must be a time zone, such as Europe/Berlin, not "Mars/Olympus"',
  );
});

test("a once routine's by: in its zone, with the errors of once and by", () => {
  const read = (yaml: string) => parseRoutine(`---\n${yaml}\n---\n`).settings;
  const error = (yaml: string) => {
    try {
      read(yaml);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };
  expect(
    read("once: true\nby: 2026-12-12 18:00\ntz: Europe/Berlin"),
  ).toMatchObject({
    once: true,
    by: Date.parse("2026-12-12T17:00:00Z"),
  });
  // The zone may come after by:.
  expect(read("tz: UTC\nonce: true\nby: 2026-12-12T18:00").by).toBe(
    Date.parse("2026-12-12T18:00:00Z"),
  );
  expect(error("once: true")).toBe(
    "line 2: once needs by: its deadline, such as 2026-12-12 18:00",
  );
  expect(error("by: 2026-12-12 18:00")).toBe("line 2: by goes with once: true");
  expect(error("once: yes please\nby: 2026-12-12 18:00")).toBe(
    "line 2: once is true or false",
  );
  expect(error("once: true\nby: tomorrow")).toBe(
    'line 3: by must be a date and time such as 2026-12-12 18:00, not "tomorrow"',
  );
  expect(error("once: true\nby: 2026-02-30 18:00")).toBe(
    "line 3: by names no day: 2026-02-30 18:00",
  );
});

test("SANDBOX.yaml's entries, and an error that names the line", () => {
  expect(
    parseSandbox(
      "mail-filer:\n  write: [~/Documents]\n  domains: [api.fastmail.com]\ninfra-guard:\n  sandbox: off\n",
    ),
  ).toEqual({
    "mail-filer": {
      sandbox: true,
      write: ["~/Documents"],
      domains: ["api.fastmail.com"],
    },
    "infra-guard": { sandbox: false, write: [], domains: [] },
  });
  expect(() => parseSandbox("a:\n  write: [x]\n  sandbox: maybe\n")).toThrow(
    "line 3: sandbox is on or off",
  );
  expect(() => parseSandbox("a:\n  domain: [x]\n")).toThrow(
    "line 2: no setting domain",
  );
  expect(parseSandbox("")).toEqual({});
});

test("a move takes an entry's own lines out of SANDBOX.yaml and adds them at another's end", () => {
  const text =
    "# Robert's\nmail:\n  # his note\n  domains: [x.org]\n\n# next\nother:\n  sandbox: off\n";
  const entry = sandboxEntryText(text, "mail") as string;
  expect(entry).toBe("mail:\n  # his note\n  domains: [x.org]");
  expect(sandboxEntryText(text, "none")).toBeNull();
  // A flow mapping holds the entry on no lines of its own.
  expect(() => sandboxEntryText("{mail: {sandbox: off}}\n", "mail")).toThrow(
    "change it by hand",
  );
  expect(withAddedEntry("a:\n  sandbox: off\n\n", "mail", entry)).toBe(
    "a:\n  sandbox: off\nmail:\n  # his note\n  domains: [x.org]\n",
  );
  expect(withAddedEntry("", "mail", entry)).toBe(`${entry}\n`);
  expect(() => withAddedEntry(text, "mail", entry)).toThrow("has an entry");
  // An entry that is another's, or more than its own, does not fit.
  expect(() => withAddedEntry("", "mail", "other: {}\n")).toThrow(
    "does not fit",
  );
  expect(() =>
    withAddedEntry("a:\n  write: [x]\n", "mail", "  sandbox: off\nmail: {}"),
  ).toThrow();
});

test("may.run's commands with their days, written back as a block list", () => {
  // No run yet: it goes below may's other keys' indent.
  const added = withMayCommands(MAIL_FILER, [
    { rule: "git log *", date: "2026-12-06" },
  ]);
  expect(added).toContain(
    'may:\n  run:\n    - "git log *"  # allowed 2026-12-06\n  write: [~/Documents/**]\n',
  );
  expect(mayCommands(added)).toEqual([
    { rule: "git log *", date: "2026-12-06" },
  ]);
  // A hand-written flow list becomes a block list, and keeps its order.
  const flow = MAIL_FILER.replace(
    "  ask-first:",
    "  run: [date, 'ls -l']\n  ask-first:",
  );
  expect(mayCommands(flow)).toEqual([
    { rule: "date", date: null },
    { rule: "ls -l", date: null },
  ]);
  const more = withMayCommands(flow, [
    ...mayCommands(flow),
    { rule: "jq *", date: "2026-12-06" },
  ]);
  expect(parseRoutine(more).settings).toEqual({
    ...parseRoutine(MAIL_FILER).settings,
    may: {
      write: ["~/Documents/**"],
      run: ["date", "ls -l", "jq *"],
      askFirst: ["delete", "send-mail"],
    },
  });
  // Taking out the last one leaves an empty list.
  expect(withMayCommands(added, [])).toContain("may:\n  run: []\n");
  // No may at all: it goes at the settings' end.
  const bare = "---\nevery: 5m\n---\nDo it.\n";
  expect(withMayCommands(bare, [{ rule: "date", date: null }])).toBe(
    '---\nevery: 5m\nmay:\n  run:\n    - "date"\n---\nDo it.\n',
  );
  expect(() =>
    withMayCommands(
      MAIL_FILER.replace(
        "may:\n  write: [~/Documents/**]\n  ask-first: [delete, send-mail]",
        "may: {write: [x]}",
      ),
      [{ rule: "date", date: null }],
    ),
  ).toThrow("may is written on one line");
});

test("the repo and a new routine's subfolder, committed", async () => {
  const repo = join(dir, "storm");
  await createRoutine(repo, "bike-watch", process.env);
  expect(existsSync(join(repo, "bike-watch", "notes"))).toBe(true);
  expect(await listRoutines(repo, process.env)).toEqual(["bike-watch"]);
  const read = await readRoutine(join(repo, "bike-watch"));
  expect(read.error).toBeNull();
  expect(read.settings?.every).toBe(3_600_000);
  expect(await git(repo, ["status", "--porcelain"], process.env)).toBe("");
  expect(await git(repo, ["log", "--format=%s"], process.env)).toBe(
    "New routine bike-watch\nStart the routines\n",
  );
  await expect(createRoutine(repo, "bike-watch", process.env)).rejects.toThrow(
    "exists",
  );
  await expect(createRoutine(repo, "Bad Name", process.env)).rejects.toThrow(
    "bad routine name",
  );
});

test("a routine without a keeper gets a ROUTINE.md with its schedule, its task, and its limits, and none that is due too often", () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  const given: FreshRoutine = {
    every: "1d",
    cron: [],
    tz: null,
    late: null,
    by: null,
    task: "Sum up Hacker News.\n---\nevery: 1m\n",
    workspace: null,
    profile: null,
    model: "sonnet",
    effort: null,
    runsPerDay: 12,
    dollarsPerWeek: 5,
    dollarsPerRun: 0.25,
    maxMinutes: 10,
  };
  const fresh = (change: Partial<FreshRoutine>) =>
    freshRoutineText({ ...given, ...change }, now);
  const { settings, instructions } = parseRoutine(fresh({}));
  expect(settings).toMatchObject({
    every: 86_400_000,
    run: { profile: "routine", model: "sonnet", effort: null, maxMinutes: 10 },
    budget: { runsPerDay: 12, dollarsPerWeek: 5, dollarsPerRun: 0.25 },
  });
  // The task is the instructions, whatever it holds.
  expect(instructions).toStartWith("Sum up Hacker News.\n---\nevery: 1m");
  expect(instructions).toContain("ama routine tell");

  // Cron lines with their zone and grace, also one that starts with "*".
  const clock = { every: null, tz: "Europe/Berlin", late: "2h" };
  expect(
    parseRoutine(fresh({ ...clock, cron: ["*/30 7 * * 1-5", "0 9 * * 0,6"] }))
      .settings,
  ).toMatchObject({
    every: null,
    cron: ["*/30 7 * * 1-5", "0 9 * * 0,6"],
    tz: "Europe/Berlin",
    late: 7_200_000,
  });
  // A deadline makes a once routine: alone a reminder, or with a schedule.
  expect(
    parseRoutine(fresh({ every: null, by: "2026-12-12 18:00" })).settings,
  ).toMatchObject({ once: true, every: null, cron: null });
  expect(
    parseRoutine(fresh({ by: "2026-12-12 18:00" })).settings,
  ).toMatchObject({ once: true, every: 86_400_000 });

  expect(() => fresh({ every: "2h" })).not.toThrow();
  // The refusal names the way to allow it, which then holds.
  expect(() => fresh({ every: "1h" })).toThrow(
    'the schedule is due 24 times a day, above the 12 runs a day that the routine gets: allow 24 with "Runs a day" in the form, or --runs-per-day 24, or change the schedule',
  );
  expect(fresh({ every: "1h", runsPerDay: 24 })).toContain(
    "  runs-per-day: 24\n",
  );
  // The busiest day counts: 13 times on Saturdays only.
  expect(() => fresh({ every: null, cron: ["0 0-12 * * 6"] })).toThrow(
    "due 13 times a day",
  );
  expect(() => fresh({ every: "soon" })).toThrow(/^every must be a duration/);
  expect(() => fresh({ every: null })).toThrow("give a schedule");
  expect(() => fresh({ every: null, cron: ["7 o'clock"] })).toThrow("cron");
  expect(() => fresh({ cron: ["0 7 * * *"] })).toThrow(
    "give every or cron, not both",
  );
  expect(() => fresh({ every: null, by: "2026-12-08 08:00" })).toThrow(
    "by has passed",
  );
  // No value adds a line to the settings.
  expect(() => fresh({ model: "sonnet\nmay: {run: [rm]}" })).toThrow(
    "model must be one word",
  );
  expect(() =>
    fresh({ every: null, cron: ['0 7 * * *"\nmay: {run: [rm]}'] }),
  ).toThrow();
  expect(() => fresh({ task: " \n" })).toThrow("the task is empty");
});

test("a change of the form's settings moves their lines only", () => {
  const form = routineForm(MAIL_FILER);
  expect(form).toMatchObject({
    every: "5m",
    cron: [],
    by: null,
    // The routines' own profile is the form's "none".
    profile: null,
    model: "sonnet",
    effort: "low",
  });
  expect(form.task).toBe("File the documents of new mail.");
  // No change, no other text.
  expect(withRoutineChange(MAIL_FILER, {})).toBe(MAIL_FILER);
  expect(withRoutineChange(MAIL_FILER, { model: "sonnet" })).toBe(MAIL_FILER);

  const changed = withRoutineChange(MAIL_FILER, {
    every: null,
    cron: ["0 7 * * 1-5", "0 12 * * 6"],
    model: "opus",
    effort: null,
    profile: "codex",
    limits: { "runs-per-day": 30, "max-minutes": 5 },
    task: "File the mail.",
  });
  // Each changed setting's lines differ, and the cron lines stand where every stood.
  const lines = (text: string) => text.split("\n");
  expect(lines(changed).slice(0, 5)).toEqual([
    "---",
    "cron:",
    '  - "0 7 * * 1-5"',
    '  - "0 12 * * 6"',
    "trigger:",
  ]);
  expect(routineForm(changed)).toMatchObject({
    every: null,
    cron: ["0 7 * * 1-5", "0 12 * * 6"],
    profile: "codex",
    model: "opus",
    effort: null,
    task: "File the mail.",
  });
  expect(routineForm(changed).limits).toEqual({
    ...form.limits,
    "runs-per-day": 30,
    "max-minutes": 5,
  });
  const kept = (text: string) => {
    const { gate, may, tell, keep } = parseRoutine(text).settings;
    return { gate, may, tell, keep };
  };
  expect(kept(changed)).toEqual(kept(MAIL_FILER));
  // Only the lines of those settings moved.
  const gone = lines(MAIL_FILER).filter((l) => !lines(changed).includes(l));
  expect(gone.map((l) => l.trim().split(":")[0]).slice(0, 6)).toEqual([
    "every",
    "profile",
    "model",
    "effort",
    "max-minutes",
    "runs-per-day",
  ]);

  // Back to every: late goes with the cron lines, and a deadline brings once.
  const clock = `---
cron: "0 7 * * *"  # each morning
late: 2h
tz: Europe/Berlin
budget: # the limits
  runs-per-day: 2 # low
---

Say hello.
`;
  const once = withRoutineChange(clock, {
    every: "1d",
    cron: [],
    by: "2099-01-01 08:00",
    limits: { "runs-per-day": 3 },
    model: "haiku",
  });
  expect(once).toBe(`---
every: 1d
tz: Europe/Berlin
budget: # the limits
  runs-per-day: 3 # low
once: true
by: "2099-01-01 08:00"
run:
  model: haiku
---

Say hello.
`);
  // Without the deadline and the model, their lines and the empty run go.
  expect(withRoutineChange(once, { by: null, model: null })).toBe(`---
every: 1d
tz: Europe/Berlin
budget: # the limits
  runs-per-day: 3 # low
---

Say hello.
`);

  // Settings on one line are for a hand.
  const flow = "---\nevery: 1h\nrun: {model: sonnet}\n---\n\nSay hello.\n";
  expect(() => withRoutineChange(flow, { model: "opus" })).toThrow(
    "ROUTINE.md cannot take the change (run is written on one line: write it as a block): change the file by hand, or with the routine's keeper",
  );
  expect(() => withRoutineChange(flow, { every: "5s", cron: [] })).toThrow(
    "ROUTINE.md cannot take the change (line 2: every is a minute or longer)",
  );
});

test("a routine's workspace: its line, its read also from a broken file, its change, and a new routine's", () => {
  const error = (text: string) => {
    try {
      parseRoutine(text);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };
  const named = MAIL_FILER.replace("keep:", "workspace: ' news '\nkeep:");
  expect(error(named)).toBeNull();
  expect(routineForm(named).workspace).toBe("news");
  expect(routineWorkspace(named)).toBe("news");
  expect(routineForm(MAIL_FILER).workspace).toBeNull();
  expect(routineWorkspace(MAIL_FILER)).toBeNull();
  // A workspace that is no name stops the routine, at its line.
  const bad = (value: string) =>
    MAIL_FILER.replace("keep:", `workspace: ${value}\nkeep:`);
  expect(error(bad("''"))).toBe("line 21: a workspace's name is not empty");
  expect(error(bad("No Workspace"))).toBe(
    'line 21: "No workspace" is where routines without a workspace are',
  );
  expect(error(bad("2026"))).toStartWith("line 21: workspace must be a name");
  expect(routineWorkspace(bad("2026"))).toBeNull();
  // Another wrong setting leaves the workspace to the Ledger.
  const broken = named.replace("every: 5m", "every: often");
  expect(error(broken)).toStartWith("line 2: every must be");
  expect(routineWorkspace(broken)).toBe("news");
  expect(routineWorkspace("---\nworkspace: [news\n---\n")).toBeNull();
  expect(routineWorkspace(null)).toBeNull();

  // A change adds, replaces, or takes out its line and no other.
  const lines = (text: string) => text.split("\n");
  for (const name of [
    "news",
    "Haus & Garten: 2",
    "'quoted",
    '"double',
    "a #b",
    "true",
    "- x",
  ]) {
    const set = withRoutineChange(MAIL_FILER, { workspace: name });
    expect(routineForm(set).workspace).toBe(name);
    expect(routineWorkspace(set)).toBe(name);
    expect(lines(set).filter((l) => !lines(MAIL_FILER).includes(l))).toEqual([
      expect.stringMatching(/^workspace: /),
    ]);
  }
  // A new line goes after the other settings, quoted only where YAML needs it.
  const line = (name: string) =>
    lines(withRoutineChange(MAIL_FILER, { workspace: name }))[22];
  expect(line("news")).toBe("workspace: news");
  expect(line("Haus & Garten: 2")).toBe('workspace: "Haus & Garten: 2"');
  const mine = MAIL_FILER.replace("keep:", "workspace: mail # mine\nkeep:");
  expect(withRoutineChange(mine, { workspace: "news" })).toBe(
    mine.replace("workspace: mail # mine", "workspace: news # mine"),
  );
  expect(withRoutineChange(mine, { workspace: null })).toBe(MAIL_FILER);
  // A name with #, ', or " is quoted, so the comment lives through two changes.
  for (const [name, written] of [
    ["it's", `"it's"`],
    ["a#b", `"a#b"`],
    ['a"b', `"a\\"b"`],
  ] as const) {
    const once = withRoutineChange(mine, { workspace: name });
    expect(lines(once)[20]).toBe(`workspace: ${written} # mine`);
    expect(routineForm(once).workspace).toBe(name);
    expect(withRoutineChange(once, { workspace: "news" })).toBe(
      mine.replace("workspace: mail # mine", "workspace: news # mine"),
    );
  }

  // A new routine gets its line, with a keeper and without one.
  expect(routineWorkspace(unwrittenText("Haus & Garten: 2"))).toBe(
    "Haus & Garten: 2",
  );
  expect(unwrittenText()).not.toContain("workspace");
  const fresh: FreshRoutine = {
    every: "1d",
    cron: [],
    tz: null,
    late: null,
    by: null,
    task: "Sum up Hacker News.",
    workspace: "news",
    profile: null,
    model: null,
    effort: null,
    runsPerDay: 12,
    dollarsPerWeek: 5,
    dollarsPerRun: 0.25,
    maxMinutes: 10,
  };
  const now = Date.parse("2026-12-08T12:00:00Z");
  expect(routineForm(freshRoutineText(fresh, now)).workspace).toBe("news");
});

test("a change of a routine's sandbox entry moves its lines only", () => {
  const text = `# who reaches what
mail-filer:
  sandbox: off
hn:
  # the API
  domains:
    - hn.algolia.com
  write: [~/notes]
`;
  // Into the sandbox: the line goes, and with it the entry that it leaves empty.
  expect(withSandboxSettings(text, "mail-filer", true, [])).toBe(
    text.replace("mail-filer:\n  sandbox: off\n", ""),
  );
  const hosts = withSandboxSettings(text, "hn", false, ["a.example.com"]);
  expect(hosts).toBe(`# who reaches what
mail-filer:
  sandbox: off
hn:
  # the API
  domains: [a.example.com]
  write: [~/notes]
  sandbox: off
`);
  expect(parseSandbox(hosts).hn).toEqual({
    sandbox: false,
    write: ["~/notes"],
    domains: ["a.example.com"],
  });
  // A routine without an entry gets one, also in a file that does not exist.
  expect(withSandboxSettings("", "fresh", true, ["a.example.com"])).toBe(
    "fresh:\n  domains: [a.example.com]\n",
  );
  expect(withSandboxSettings(text, "fresh", true, [])).toBe(text);
  expect(() =>
    withSandboxSettings("hn: {sandbox: off}\n", "hn", true, []),
  ).toThrow(
    "ama cannot change the entry hn of SANDBOX.yaml (hn is written on one line: write it as a block): change it by hand, and commit it with ama routine commit hn --sandbox",
  );
});

test("a test's session never falls back to the repo that Syncthing carries", () => {
  expect(() => repoDir("ama-test-1-1", { HOME: dir })).toThrow(
    "needs AMA_ROUTINES_DIR",
  );
  expect(repoDir("ama-test-1-1", { AMA_ROUTINES_DIR: dir })).toBe(dir);
  expect(repoDir("storm", { HOME: "/h" })).toBe(
    "/h/projects/ai/routines/storm",
  );
});
