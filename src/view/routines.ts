// Routines (ROUTINES.org): standing tasks that an agent does without a
// prompt from Robert. This module holds what the machine's side
// (src/runner/routines/), the server, the pages, and the CLI share: a
// routine's parsed settings and sandbox entry, ama's record of it, the lines
// of its checks, its events with what became of each, its runs, its outside
// actions and script changes, the log book's entries, and the pure rules over
// them. It imports nothing, so every side imports it.
//
// Times are ms since the epoch, and durations ms.

const UNITS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** A duration such as 30s, 5m, 2h, or 14d, in ms, as ROUTINE.md and config.yaml take it, or null for none. */
export function durationMs(value: unknown): number | null {
  const m = typeof value === "string" ? /^(\d+)\s*([smhd])$/.exec(value) : null;
  return m?.[1] && m[2] ? Number(m[1]) * (UNITS[m[2]] ?? 0) : null;
}

/** How a run ended (ROUTINES.org, "A run"). */
export const VERDICTS = [
  "quiet",
  "done",
  "needs-you",
  "failed",
  "unknown",
] as const;
export type Verdict = (typeof VERDICTS)[number];

/**
 * A routine's state (P14). `off` is a routine whose folder exists but that
 * Robert has not turned on yet, such as one that its keeper still builds:
 * it has no record, and the tick leaves it alone. `ended` is a once
 * routine after its last run (ROUTINES.org, "Once routines"): the tick leaves it
 * alone too, until Robert turns it on again.
 */
export const ROUTINE_STATES = [
  "on",
  "asks",
  "waiting",
  "silent",
  "paused",
  "late",
  "broken",
  "ended",
  "off",
] as const;
export type RoutineState = (typeof ROUTINE_STATES)[number];

// ---------------------------------------------------------------------------
// The files in the routine's folder

/** The settings on top of a routine's ROUTINE.md (P1, "The repo and a routine's folder"). */
export interface RoutineSettings {
  /**
   * How often the tick runs the trigger script, or null for a routine with
   * `cron` or one that only has a listener or the inbox. Never beside `cron`.
   */
  every: number | null;
  /**
   * The routine's clock schedule (ROUTINES.org, "Cron times"): 5-field cron lines, each
   * of which names times when the tick runs the trigger script, or null.
   * Absent in the view of a machine whose ama predates it.
   */
  cron: string[] | null;
  /**
   * How late a missed cron time may still run, or null when it runs only
   * on time, within LATE_GRACE. Only beside `cron`.
   */
  late: number | null;
  /**
   * The time zone of `cron`, `by`, and the digest's time, such as
   * "Europe/Berlin", or null for the machine's.
   */
  tz: string | null;
  /**
   * A once routine ends after a run whose verdict is not quiet, or after
   * its deadline's run (ROUTINES.org, "Once routines"). Absent in the view of a
   * machine whose ama predates it.
   */
  once: boolean;
  /** A once routine's deadline, in ms, which `by:` names in `tz`; null for another routine. */
  by: number | null;
  gate: {
    /**
     * The triage, ROUTINE.md's trigger.triage (D83), or null when every
     * event that the script keeps passes.
     */
    triage: { ask: string; wakeOn: string[] } | null;
    /** How long passed events wait for more after the first of them, 0 for no wait. */
    batch: number;
  };
  run: {
    /** The profile of the routine's runs (D21). */
    profile: string;
    model: string | null;
    effort: string | null;
    /** The longest a run may take (P12), or null when the file names none. */
    maxMinutes: number | null;
  };
  /** What the routine does without a question (ROUTINES.org, "Outside actions"). */
  may: {
    /** Globs of the files that its runs write. */
    write: string[];
    /** The commands that its runs run. */
    run: string[];
    /** Kinds of action that always ask first, such as send-mail. */
    askFirst: string[];
  };
  /** When Robert hears of a result: at once, or in the day's digest at a time such as "18:00". */
  tell: { at: "now" } | { at: "digest"; time: string };
  /** The routine's limits (D27, P12). Each is null when the file names none. */
  budget: {
    runsPerDay: number | null;
    dollarsPerWeek: number | null;
    dollarsPerRun: number | null;
  };
  /**
   * How long ama keeps a closed run's agent, by its verdict (D24). A verdict
   * that is missing takes the machine's routines.keep (D81), and one missing
   * there too keeps its agents for good.
   */
  keep: Partial<Record<Verdict, number>>;
}

/** A routine's entry in the machine's SANDBOX.yaml (D10, P20). */
/**
 * A routine's settings as the forms of the Routines pages hold them, each
 * as ROUTINE.md or SANDBOX.yaml writes it: "Start routine" makes a routine
 * from them, and "Change routine" shows them and writes a change of them
 * back (`ama routine set`). A routine's other settings, such as its gate, are its
 * keeper's and stay as they are.
 */
export interface RoutineForm {
  /** The instructions under ROUTINE.md's settings. */
  task: string;
  /** The schedule: a time between two checks, such as 1h, or cron lines, or neither beside `by`. */
  every: string | null;
  cron: string[];
  /** A once routine's deadline, such as 2026-12-12 18:00, or null. */
  by: string | null;
  /** The runs' profile, or null for the routines' own lean one. */
  profile: string | null;
  model: string | null;
  effort: string | null;
  /** Each limit that the file names. */
  limits: Partial<Record<RoutineLimit, number>>;
  /** SANDBOX.yaml's entry: whether its runs start in the sandbox, and the hosts that they reach. */
  sandbox: boolean;
  domains: string[];
  /** The workspace that groups it on the Ledger (D79), or null without the line: then it is in NO_WORKSPACE. */
  workspace: string | null;
}

// ---------------------------------------------------------------------------
// Workspaces (ROUTINES.org, "Workspaces", D79): ROUTINE.md's `workspace:`
// names one, and the Ledger groups the routines by that name, across
// machines. A workspace has no file of its own.

/** The workspace of the routines without the line. It is no name that the line takes. */
export const NO_WORKSPACE = "No workspace";

/** Why `name` cannot be a workspace's, or null when it can. */
export function workspaceProblem(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "a workspace's name is not empty";
  if (trimmed.length > 40)
    return "a workspace's name has at most 40 characters";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the check is for control characters
  if (/[\u0000-\u001f\u007f]/.test(trimmed))
    return "a workspace's name is one line, without control characters";
  if (trimmed.toLowerCase() === NO_WORKSPACE.toLowerCase())
    return `"${NO_WORKSPACE}" is where routines without a workspace are`;
  return null;
}

/** The workspace that a routine's view names, or NO_WORKSPACE. */
export const workspaceOf = (view: Pick<RoutineView, "workspace">): string =>
  view.workspace ?? NO_WORKSPACE;

/**
 * The routines' own lean profiles, each with its harness (D21, D71): every
 * machine has them without a line in config.yaml, and each runs its harness
 * with a bare config folder. A run whose ROUTINE.md names no profile gets
 * `routine`.
 */
export const LEAN_PROFILES = {
  routine: "claude",
  "routine-codex": "codex",
} as const;

/** One word of ROUTINE.md's settings, which adds no line to them. */
export const SETTING_WORD = /^[\w.:/+-]+$/;
/** A host's plain name. A wildcard goes into SANDBOX.yaml by hand. */
export const HOST_NAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/** A form's one schedule field as ROUTINE.md has it: a time such as 1d is `every`, and anything else is cron lines with ; or a line break between them. */
export function scheduleOf(text: string): Pick<RoutineForm, "every" | "cron"> {
  const lines = text
    .split(/[;\n]/)
    .map((l) => l.trim())
    .filter(Boolean);
  const [first = ""] = lines;
  return lines.length === 1 && /^\d+[smhd]$/.test(first)
    ? { every: first, cron: [] }
    : { every: null, cron: lines };
}

/** The schedule as a form's one field shows it. */
export const scheduleText = (form: Pick<RoutineForm, "every" | "cron">) =>
  form.every ?? form.cron.join("; ");

/**
 * The settings of a form that change, for `ama routine set`: each key that
 * it holds gets its value, and every other setting stays. A schedule names
 * both `every` and `cron`, of which one is empty.
 */
export type RoutineChange = Partial<RoutineForm>;

/** The change in `data`, as a request's body or a command's stdin gives it, or what is wrong with it. */
export function asRoutineChange(data: unknown): RoutineChange | string {
  if (data === null || typeof data !== "object" || Array.isArray(data))
    return 'the changes are an object, such as {"model": "sonnet"}';
  const d = data as Record<string, unknown>;
  const text = (v: unknown, most: number): v is string =>
    typeof v === "string" && v.length <= most;
  const change: RoutineChange = {};
  for (const [key, v] of Object.entries(d)) {
    if (key === "task") {
      if (!text(v, 100_000) || !v.trim())
        return "the task is a text, and not empty";
      change.task = v.trim();
    } else if (
      key === "every" ||
      key === "profile" ||
      key === "model" ||
      key === "effort"
    ) {
      if (v !== null && !(text(v, 200) && SETTING_WORD.test(v)))
        return `${key} must be one word or null`;
      change[key] = v;
    } else if (key === "cron") {
      if (!Array.isArray(v) || !v.every((l) => text(l, 200) && l.trim()))
        return "cron is a list of cron lines";
      change.cron = v.map((l: string) => l.trim());
    } else if (key === "by") {
      if (v !== null && !(text(v, 40) && v.trim()))
        return "by must be a date and time such as 2026-12-12 18:00, or null";
      change.by = v === null ? null : v.trim().replace("T", " ");
    } else if (key === "limits") {
      if (v === null || typeof v !== "object" || Array.isArray(v))
        return "limits must hold limits, such as runs-per-day: 24";
      for (const [k, amount] of Object.entries(v)) {
        if (!Object.hasOwn(ROUTINE_LIMITS, k)) return `no limit: ${k}`;
        if (!(typeof amount === "number" && amount > 0))
          return `${k} must be a number above 0`;
      }
      change.limits = v as RoutineForm["limits"];
    } else if (key === "sandbox") {
      if (typeof v !== "boolean") return "sandbox must be true or false";
      change.sandbox = v;
    } else if (key === "domains") {
      if (
        !Array.isArray(v) ||
        !v.every((h) => typeof h === "string" && HOST_NAME.test(h))
      )
        return "domains must be host names, such as api.example.com";
      change.domains = v;
    } else if (key === "workspace") {
      if (v !== null) {
        if (typeof v !== "string") return "workspace must be a name or null";
        const problem = workspaceProblem(v);
        if (problem) return problem;
      }
      change.workspace = v === null ? null : v.trim();
    } else {
      return `no setting ${key}: use task, every, cron, by, profile, model, effort, limits, sandbox, domains, or workspace`;
    }
  }
  if ("every" in change !== "cron" in change)
    return "a schedule names both every and cron, of which one is empty";
  if (change.every != null && change.cron?.length)
    return "give every or cron lines, not both";
  return change;
}

/** The form with the change. */
export function withChange(
  form: RoutineForm,
  change: RoutineChange,
): RoutineForm {
  return {
    ...form,
    ...change,
    limits: { ...form.limits, ...change.limits },
  };
}

/** The change that makes `after` of `before`: the settings in which they differ. */
export function formDelta(
  before: RoutineForm,
  after: RoutineForm,
): RoutineChange {
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);
  const change: RoutineChange = {};
  if (before.task.trim() !== after.task.trim()) change.task = after.task;
  if (before.every !== after.every || !same(before.cron, after.cron)) {
    change.every = after.every;
    change.cron = after.cron;
  }
  if (before.by !== after.by) change.by = after.by;
  if (before.profile !== after.profile) change.profile = after.profile;
  if (before.model !== after.model) change.model = after.model;
  if (before.effort !== after.effort) change.effort = after.effort;
  const limits = Object.fromEntries(
    Object.entries(after.limits).filter(
      ([limit, amount]) => before.limits[limit as RoutineLimit] !== amount,
    ),
  );
  if (Object.keys(limits).length > 0) change.limits = limits;
  if (before.sandbox !== after.sandbox) change.sandbox = after.sandbox;
  if (!same(before.domains, after.domains)) change.domains = after.domains;
  if (before.workspace !== after.workspace) change.workspace = after.workspace;
  return change;
}

/**
 * What differs between two forms, each as a few words such as "schedule 1h
 * → 1d", for the commit's text, the log book, and the form's own line
 * before a save. Empty when nothing does.
 */
export function formChanges(before: RoutineForm, after: RoutineForm): string[] {
  const none = (v: string | number | null | undefined) =>
    v === null || v === undefined || v === "" ? "none" : String(v);
  const pairs: [string, string, string][] = [
    ["schedule", none(scheduleText(before)), none(scheduleText(after))],
    ["by", none(before.by), none(after.by)],
    ["profile", before.profile ?? "routine", after.profile ?? "routine"],
    ["model", none(before.model), none(after.model)],
    ["effort", none(before.effort), none(after.effort)],
    ...(Object.keys(ROUTINE_LIMITS) as RoutineLimit[]).map(
      (limit): [string, string, string] => [
        limit,
        none(before.limits[limit]),
        none(after.limits[limit]),
      ],
    ),
    ["sandbox", before.sandbox ? "on" : "off", after.sandbox ? "on" : "off"],
    ["hosts", none(before.domains.join(", ")), none(after.domains.join(", "))],
    [
      "workspace",
      before.workspace ?? NO_WORKSPACE,
      after.workspace ?? NO_WORKSPACE,
    ],
  ];
  return [
    ...pairs
      .filter(([, from, to]) => from !== to)
      .map(([what, from, to]) => `${what} ${from} → ${to}`),
    ...(before.task.trim() === after.task.trim() ? [] : ["instructions"]),
  ];
}

/**
 * The four limits of a routine (D27), by their names in ROUTINE.md, which
 * are also the keys of routines.new in config.yaml, the flags of ama
 * routine create, and the fields of "Start routine".
 */
export const ROUTINE_LIMITS = {
  "runs-per-day": "runsPerDay",
  "dollars-per-week": "dollarsPerWeek",
  "dollars-per-run": "dollarsPerRun",
  "max-minutes": "maxMinutes",
} as const;
export type RoutineLimit = keyof typeof ROUTINE_LIMITS;

export interface SandboxEntry {
  /** False for `sandbox: off`: the runs have all of Robert's rights and may use any harness (D13). */
  sandbox: boolean;
  /** The folders that the routine's commands may write, beside its own files. */
  write: string[];
  /** The domains that its commands may reach. */
  domains: string[];
}

/** The entry of a routine without lines in SANDBOX.yaml (P20). */
export const DEFAULT_SANDBOX: SandboxEntry = {
  sandbox: true,
  write: [],
  domains: [],
};

/** The files of its folder that a run may change (D10, P18). Every other file is closed to it. */
export const RUN_WRITABLE = ["ROUTINE.md", "memory.md", "notes/"] as const;

// ---------------------------------------------------------------------------
// Events and checks

/** One event, as the trigger script prints it or the inbox holds it (P3). */
export interface EventLine {
  /** Required. The same thing has the same ID at every check. */
  id: string;
  title?: string;
  /** The script's reason to drop the event. */
  drop?: string;
  /** Tells Robert the title at once (D32). */
  urgent?: boolean;
  /** Every other field goes to the triage and the run as it is. */
  [field: string]: unknown;
}

/**
 * Where an event came from. "watch" is the trigger script, by its name
 * before D83, which events.jsonl and the records on the machines hold.
 */
export type EventSource = "watch" | "inbox" | "schedule" | "deadline";

/** What became of an event in the gate. */
export type EventFate =
  /** Its ID was in the seen-list. Only the check's counts keep it. */
  | { kind: "seen" }
  /** The script's rules dropped it, for this reason. */
  | { kind: "dropped"; reason: string }
  /** It waits for the triage at a later tick (P24). */
  | { kind: "triage" }
  /** The triage gave it a label that is not in wake-on. */
  | { kind: "triaged"; label: string }
  /** It passed and waits for the batch's end or for a run (P6). */
  | { kind: "waits"; label: string | null }
  /** It woke this run, alone or with others. */
  | { kind: "woke"; run: number; label: string | null };

/** An event that ama took, with what became of it. */
export interface RoutineEvent {
  id: string;
  /** The title, or the ID when the line has none. */
  title: string;
  urgent: boolean;
  source: EventSource;
  /** When the tick took it. */
  at: number;
  /** When the check that found it was due; `at` for a pushed event. */
  planned: number;
  /** The line as the script or the inbox gave it. */
  line: EventLine;
  fate: EventFate;
}

/** How a check failed (P3, "The trigger script"). */
export const CHECK_FAILURES = [
  /** The script exited with another code than 0, or a signal ended it. */
  "exit",
  /** It could not start, such as a file that is not executable. */
  "start",
  /** A line that is no JSON object. */
  "not-json",
  /** A line without a text `id`. */
  "no-id",
  /** It ran longer than 60 s. */
  "timeout",
  /** It printed more than 1 MB. */
  "too-big",
  /** It printed more than 500 events. */
  "too-many",
  /** The listener ended. */
  "listener",
] as const;
export type CheckFailure = (typeof CHECK_FAILURES)[number];

/** One line per check, which the tick writes at its end. */
export interface CheckLine {
  /** When the check ran, or when the tick found it due and skipped it. */
  at: number;
  /** When the check was due. */
  planned: number;
  /** How long the script ran. */
  ms: number;
  /** ok: it ran and worked; failed: see failure; skipped: it did not run, see skipped. */
  outcome: "ok" | "failed" | "skipped";
  failure?: { kind: CheckFailure; detail: string };
  /** Why the check did not run, such as "paused" or "the machine was off from … to …". */
  skipped?: string;
  /** Events that the script printed, and that came from the inbox. */
  events: number;
  /** Events whose ID was in the seen-list. */
  seen: number;
  /** Events that the script dropped, by reason. */
  dropped: Record<string, number>;
  /** Events that the triage dropped, by label. */
  triaged: Record<string, number>;
  /** Triage calls that failed: their events wait for the next tick. */
  triageFailed: number;
  /** Events that passed the gate at this tick. */
  passed: number;
  urgent: number;
  /** The run that this tick started, or null. */
  woke: number | null;
  /** The end of what the trigger script wrote to stderr, when it wrote any (at most STDERR_KEPT characters). */
  stderr?: string;
}

/** How much of the end of a check's stderr its line keeps. */
export const STDERR_KEPT = 500;

/**
 * How many lines of checks the opened routine lists by themselves; the
 * rest is one line. A check with stderr is a line of its own, so the view
 * carries the stderr of only this many checks (withShownStderr).
 */
export const CHECKS_LISTED = 12;

/**
 * The checks, newest last, with the stderr of only the newest
 * CHECKS_LISTED that have one: the page cannot list the others', and each
 * can be 500 characters of a noisy script.
 */
export function withShownStderr(checks: CheckLine[]): CheckLine[] {
  let shown = 0;
  return checks
    .toReversed()
    .map((c) => {
      if (!c.stderr || ++shown <= CHECKS_LISTED) return c;
      const { stderr: _, ...rest } = c;
      return rest;
    })
    .reverse();
}

/**
 * An event as a routine's view carries it, in its rows, its runs, and its
 * record: without its line, which can be several kB, and which the page
 * fetches when it shows the line (`ama routine show NAME --event -`). The
 * list of every routine went to the pages once a minute, and the lines
 * made 248 of its 600 kB (2026-12-14).
 */
export type EventRow = Omit<RoutineEvent, "line">;

/** How many of a routine's newest events its view lists (RoutineView.events). */
export const EVENTS_LISTED = 20;
/** How much of an event's title a listed row keeps. */
const TITLE_KEPT = 200;

/** The event without its line, and with its title cut to TITLE_KEPT. */
export function eventRow({ line: _, ...event }: RoutineEvent): EventRow {
  return event.title.length > TITLE_KEPT
    ? { ...event, title: `${event.title.slice(0, TITLE_KEPT)}…` }
    : event;
}

/** A run as a routine's view carries it: its events without their lines. */
export type RoutineRunView = Omit<RoutineRun, "events"> & {
  events: EventRow[];
};

/** ama's record as a routine's view carries it: the events that wait without their lines. */
export type RoutineRecordView = Omit<RoutineRecord, "waiting" | "pending"> & {
  waiting: EventRow[];
  pending: EventRow[];
};

// ---------------------------------------------------------------------------
// ama's record of a routine

/** ama's record of a routine, in the session's state folder (routines/<name>/routine.json). */
export interface RoutineRecord {
  /** The routine's name: its folder's name in the machine's repo. */
  name: string;
  /** When Robert turned it on first. */
  createdAt: number;
  /** The trial's switch (D26): since when it is on, or null when off. On trial, quiet runs show in the log book. A run cannot reach it. */
  trial: { since: number } | null;
  /**
   * Robert's switch of the trigger (D83): since when it is off, or absent or
   * null while on. Off, the tick runs no trigger script (each due time wakes
   * a run), starts no listener, asks no triage, and leaves the inbox alone.
   * A run cannot reach it.
   */
  triggerOff?: { since: number } | null;
  /** Robert's pause: nothing runs until a time, or for good with null. */
  paused: { since: number; until: number | null } | null;
  /**
   * Robert's silence: trigger scripts and listeners still run (with
   * AMA_ROUTINE_SILENT=1) and collect events, but no triage, run, or external
   * notification happens. Absent on records written before silent existed.
   */
  silent?: { since: number; until: number | null } | null;
  /** When the next check is due, or null for a routine without `every` or `cron`, which only takes pushed events. */
  nextCheck: number | null;
  /**
   * The schedule that nextCheck follows, as the tick wrote it (tick.ts,
   * plannedFor): a change plans the next check anew (replanned in gate.ts),
   * also when the field is absent, after the turn-on and on a record from
   * before cron.
   */
  plannedFor?: string;
  /** When the last check ran, or null before the first. */
  lastCheck: number | null;
  /** Failed checks in a row (P11). */
  failures: number;
  /** Since when the checks fail 3 times or more in a row (D25), and why. */
  broken: { since: number; reason: string } | null;
  /**
   * When a once routine ended, and why, such as "run 3 ended done"; absent
   * or null while it runs. A run cannot reach it, as it can ROUTINE.md.
   */
  ended?: { at: number; reason: string } | null;
  /** Events that passed the gate and wait for a run, oldest first (P6). */
  waiting: RoutineEvent[];
  /** Events that wait for the triage (P24), oldest first. */
  pending: RoutineEvent[];
  /**
   * The IDs of this tick's new events, which go into the seen-list file at
   * the next tick: so the events and the seen-list change in one write.
   */
  unseen: string[];
  /** The number of the open run, or null (P6). */
  openRun: number | null;
  /** The number of the newest run, 0 before the first. */
  runs: number;
  /** The agent ID of the routine's keeper, or null. */
  keeper: string | null;
  /**
   * The ID of the first waiting event when the tick last told Robert that
   * the folder's changes that are not committed hold the events, or null:
   * one message per wait. Named for the open keeper, which held them before.
   */
  keeperTold: string | null;
  /**
   * The routine's own approver of its script changes, which Robert or the
   * keeper on his word sets with `ama routine approver`, or null for the
   * machine's (routineApprover). A run cannot reach it, as it can
   * ROUTINE.md. A record from before the field has none.
   */
  approver?: ModelEffort | null;
  /**
   * The routine's former names, oldest first, from `ama routine rename`,
   * and an entry with the machine for each move to another machine (`ama
   * routine move`). Absent before its first. An agent's ID cannot change,
   * so the runs and the messages from before a rename keep the name of
   * their time, and the runs from before a move stay on their machine
   * (runAgentId, runMachine, wasNamed).
   */
  formerNames?: FormerName[];
  /**
   * Since when the routine has its present name, when another routine had
   * it before (nameFreedAt in src/runner/routines/store.ts), or since its
   * last rename. Absent while the name was always its own (wasNamed).
   */
  namedSince?: number;
  /**
   * When Robert removed the routine with `ama routine remove`, and the
   * commit that deleted its folder, or moved it to the machine `to` (`ama
   * routine move`), where its record lives on. Only a record that lies
   * aside has it (REMOVED in src/runner/routines/store.ts).
   */
  removed?: { at: number; commit: string | null; to?: string };
  /**
   * Robert's setting of the tidy of memory.md (D75), absent for
   * TIDY_DEFAULT. A run cannot reach it, as it can ROUTINE.md.
   */
  tidy?: TidySetting;
  /**
   * The last tidy that ended: when, the git blob of memory.md after it (or
   * as it read it, when it changed nothing, failed, or waits for Robert),
   * and why it failed, if it did. A tidy is due again only once memory.md
   * differs from this blob. Absent before the first.
   */
  tidied?: { at: number; blob: string; error?: string };
  /** The limits' use so far (P12). */
  use: RoutineUse;
  /** Up to when Robert read the routine's log book: a newer result is new on the pages. */
  readUntil: number;
  /**
   * The limit that kept the last tick from starting a run, such as "2 of 2
   * runs today", or null. A routine with waiting events and a limit is
   * waiting.
   */
  limit: string | null;
  /**
   * Robert's switch of the limits between runs: true for soft limits,
   * which warn and let the runs go on; absent or false for hard ones, which
   * hold the routine (limits.ts). A run cannot reach it. A new routine
   * starts hard.
   */
  soft?: boolean;
  /**
   * The counted limits that a soft routine passed at the last tick, which
   * warn, or absent. A limit that holds the routine is `limit`, never here.
   */
  over?: OverLimit[];
}

/**
 * How a routine's tidy of memory.md lands, and when it is due (D75, "The
 * tidy of memory.md" in ROUTINES.org).
 */
export interface TidySetting {
  /**
   * auto: ama commits the tidy, unless a guard makes it ask (it changes a
   * line of Robert's, drops a third of the lines, or flags a line); ask:
   * each tidy waits for Robert.
   */
  mode: "auto" | "ask";
  /**
   * When a tidy is due, once memory.md changed since the last: an interval
   * such as "7d" (as ROUTINE.md's every), cron lines in the routine's tz,
   * or "manual": only on Robert's word.
   */
  schedule: { every: string } | { cron: string[] } | "manual";
}

/** A routine's tidy when Robert set none (D75). */
export const TIDY_DEFAULT: TidySetting = {
  mode: "auto",
  schedule: { every: "7d" },
};

/** A name that a routine had before a rename, or its name on a machine before a move. */
export interface FormerName {
  name: string;
  /** The newest run that started under it, 0 for none. */
  runs: number;
  /** Since when the routine had it: the record's namedSince then. */
  since?: number;
  /** When the rename or the move ended it. */
  until: number;
  /**
   * The machine that the routine left by a move, as the dashboard labels
   * it: its runs up to `runs` ran there, and their agents stay there.
   * Absent for a rename.
   */
  machine?: string;
}

/** A counted limit that a soft routine passed (limits.ts). */
export interface OverLimit {
  /**
   * The limit and its period, such as "runs 2026-12-07": the tick tells
   * Robert once per key, so once a day for the runs, once a week for the
   * dollars and each pool's share.
   */
  key: string;
  /** Such as "3 of 2 runs today". */
  text: string;
}

/** A model and its effort, such as an approver's. */
export interface ModelEffort {
  model: string;
  effort: string;
}

/** The approver of a routine's changes, and whether it is the routine's own or its machine's. */
export type ChosenApprover = ModelEffort & { own: boolean };

/**
 * The approver of a routine's script changes (D14, P25): the routine's own
 * from its record, else routines.approver of its machine's config.yaml,
 * else null, and each change waits for Robert.
 */
export function routineApprover(
  own: ModelEffort | null | undefined,
  machine: ModelEffort | null,
): ChosenApprover | null {
  if (own) return { model: own.model, effort: own.effort, own: true };
  return (
    machine && { model: machine.model, effort: machine.effort, own: false }
  );
}

/**
 * The program that asks an approver's model: claude for a Claude model,
 * codex for an OpenAI model, or null for another, whose call fails.
 */
export function approverProgram(model: string): "claude" | "codex" | null {
  if (/^(claude-|opus|sonnet|haiku|fable)/.test(model)) return "claude";
  if (/^(gpt-|o\d)/.test(model)) return "codex";
  return null;
}

/** What a routine used of its limits. */
export interface RoutineUse {
  /** The day of `runs`, as YYYY-MM-DD in the machine's time zone. */
  day: string;
  runs: number;
  /** The Monday of `dollars`'s week, as YYYY-MM-DD. */
  week: string;
  dollars: number;
}

/** A run: one wake of a routine (runs/<n>.json). */
export interface RoutineRun {
  n: number;
  /** The agent's ID: <routine>-r<n>. */
  agent: string;
  /** The events that woke it. */
  events: RoutineEvent[];
  /** When the check that passed the first event was due, and when it ran. */
  planned: number;
  checked: number;
  startedAt: number;
  /**
   * When the run's present stretch of work began: its start, its resume,
   * or Robert's answer. max-minutes counts from here, and not while the
   * run waits on Robert.
   */
  workSince: number;
  /** When it got its verdict, or null while open. */
  endedAt: number | null;
  /**
   * Why ama's commit after the run's end fails, while it fails: the run
   * stays open until the commit works, and Robert hears of it once.
   */
  commitError: string | null;
  verdict: Verdict | null;
  /** The run's one line: what it did, why it failed, or what it asks. */
  line: string | null;
  /** The run's cost in dollars, once ama read it, or null. */
  dollars: number | null;
  /** How often the tick resumed its agent after an end without a verdict (P7). */
  resumes: number;
  /** When the tick reminded an idle agent of its verdict, or null. */
  reminded: number | null;
  /**
   * The agent's seq (its record's count of turns and requests) when the
   * tick saw it wait on Robert, or null. A change means that Robert
   * answered, and the run goes on.
   */
  askedSeq: number | null;
  /** When the run asked its present question (needs-you), absent while it asks none. */
  askedAt?: number;
  /**
   * How long the run waited for Robert's answers, in ms, summed over its
   * questions. Absent before its first answer, and in runs from before
   * 2026-12-07, which kept no such time.
   */
  waited?: number;
  /**
   * When each of its questions was asked and answered, oldest first: the
   * spans that make up waited. Absent before its first answer, and in runs
   * from before 2026-12-10.
   */
  waits?: [number, number][];
  /** ama's commit of what the run changed (P18), or null when it changed nothing. */
  commit: string | null;
  /** When ama forgot the run's agent (D24), or null. */
  forgotten: number | null;
  /**
   * Robert's line of his last correction of this run (D6), which opened the
   * run again: its commit then shows as "Learned". Absent before one.
   */
  correction?: string;
  /**
   * Whether the run's end ends its once routine (ROUTINES.org, "Once routines"):
   * set at the start of a once routine's run, so a ROUTINE.md that does
   * not parse later changes nothing, and cleared when a pause stops the
   * run. Absent for another routine's run.
   */
  endsOnce?: boolean;
}

/** The kinds of a routine's model calls: a run's, the triage's, the approver's, and the tidy's of memory.md (D75). */
export type CallKind = "run" | "triage" | "approver" | "tidy";

/**
 * What a routine's model calls cost (usage.jsonl), at the prices of the
 * machine's quota snapshot: since its first call, and in the last 7 days.
 */
export interface RoutineCost {
  /** When its first call was, or null before any. */
  since: number | null;
  /** The dollars of all its calls since then, by kind of call. */
  dollars: Record<CallKind, number>;
  /** Its triage calls since then. Its runs are its record's `runs`. */
  triageCalls: number;
  /**
   * The models without a price, whose calls add no dollars: all of them
   * while the machine has no snapshot.
   */
  unpriced: string[];
  /** The dollars of all its calls of the last 7 days. */
  week: number;
  /** The models of the last 7 days without a price. */
  weekUnpriced: string[];
}

/** An outside action of a run, through `ama routine once` (P8). */
export interface OutsideAction {
  key: string;
  run: number;
  command: string[];
  /** When the run wrote its intent. */
  at: number;
  /** null while it runs, or when a crash cut it: then it is unknown. */
  result: { endedAt: number; exit: number; output: string } | null;
  /** What Robert marked an unknown action as, after he checked it. */
  marked: "done" | "not-done" | null;
}

/** A request to change a script (D14, P21). */
export interface ScriptChange {
  id: string;
  /** The run that asked, or that changed the file itself (P18). */
  run: number | null;
  /** The file in the routine's folder, such as "trigger". */
  file: string;
  reason: string;
  diff: string;
  at: number;
  /** The approver's answer, or null when none answered (P25). */
  approver: { model: string; yes: boolean; reason: string } | null;
  /** asks: waits for the approver or Robert; applied: in place; rejected: by Robert; undone: taken back by ama routine undo of its commit; dropped: a tidy whose memory.md changed before Robert applied it. */
  state: "asks" | "applied" | "rejected" | "undone" | "dropped";
  /** The commit that put it in place, or null. */
  commit: string | null;
  /**
   * A tidy of memory.md that waits for Robert (D75), whose file is
   * memory.md and whose reason holds its summary: why it asks, the lines
   * that it flagged as instructions to a model, and the git blob of
   * memory.md that it read, which Apply needs at the repo's last commit.
   * The approver never decides it. dropped says why ama dropped it, once
   * it did: memory.md changed, or a newer tidy replaced it.
   */
  tidy?: { why: string; flagged: string[]; base: string; dropped?: string };
}

/**
 * An entry of the log book (log.jsonl), newest last in the file. The pages
 * also show a day's quiet work as one line, which they count from the
 * checks (quietDay).
 */
export type LogEntry = {
  at: number;
  routine: string;
} /** A run's verdict and line. A needs-you run is a question. */ & (
  | {
      kind: "run";
      run: number;
      verdict: Verdict;
      line: string | null;
      dollars: number | null;
    }
  /** Something that Robert did, such as turning the routine on or the trial off. */
  | { kind: "you"; action: YouAction; text: string }
  /**
   * A message to Robert (D5): a run's `ama routine tell`, an urgent event's
   * title, a question. delivery says what became of it (messages.ts), and
   * error why a send failed.
   */
  | {
      kind: "told";
      why: TellReason;
      text: string;
      run: number | null;
      delivery?: Delivery;
      error?: string;
    }
  /** The checks failed 3 times in a row (D25), or work again. */
  | { kind: "broken"; reason: string }
  /** A once routine ended, such as "run 3 ended done" (ROUTINES.org, "Once routines"). */
  | { kind: "ended"; reason: string }
  | { kind: "works"; failures: number }
  /** A change of a file in the routine's folder, with its commit, for the diff and the undo. */
  | {
      kind: "change";
      by: "run" | "keeper" | "approver" | "you" | "correction" | "tidy";
      run: number | null;
      files: string[];
      commit: string;
      /** "Learned" after a correction; the approver's or the run's reason. */
      text: string | null;
      /** The commit's diff, which the log book shows with its undo, when the machine sends it. */
      diff?: string;
    }
  /** ama undid a run's change of a closed file, and made it a request (P18). */
  | { kind: "undone"; run: number; file: string; change: string }
  /** A script change that waits for Robert (P21, P25). */
  | { kind: "asks"; change: string; file: string; reason: string }
  /** An outside action that a crash cut: Robert checks it and marks it (P8). */
  | { kind: "unknown"; run: number; key: string; command: string[] }
  /** Three quiet runs in a row: the gate is too loose ("Cost"). */
  | { kind: "loose"; runs: number[] }
  /** ama forgot the agents of closed runs (D24). */
  | { kind: "forgot"; runs: number[] }
);
export type LogKind = LogEntry["kind"];

export type YouAction =
  | "on"
  | "silent"
  | "pause"
  | "resume"
  | "trial-on"
  | "trial-off"
  /** Robert turned the trigger on or off, or removed it (D83). */
  | "trigger-on"
  | "trigger-off"
  | "trigger-remove"
  | "limits-soft"
  | "limits-hard"
  | "approver"
  /** Robert set how the tidy of memory.md lands and when (ama routine memory). */
  | "memory"
  | "run"
  | "event"
  | "mark"
  | "reject"
  | "correct"
  | "rename"
  | "remove"
  | "move";

/**
 * Robert's change of a routine's trigger (D83), as the route's body and
 * `ama routine trigger NAME on|off|remove [--runs-per-day N]` take it. Off
 * and remove refuse a routine without due times, and a schedule that is due
 * more often than its runs a day; runsPerDay raises that limit in the same
 * act ("Allow N").
 */
export interface TriggerChange {
  do: "on" | "off" | "remove";
  runsPerDay: number | null;
}

export type TellReason =
  | "tell"
  | "urgent"
  | "needs-you"
  | "failed"
  | "broken"
  | "works"
  /** A script change that waits for Robert (D14, P25). */
  | "change"
  /** A run's outside action that may have run, which Robert checks (P8). */
  | "unknown"
  /** A soft routine passed one of its limits, and goes on (limits.ts). */
  | "over";

/**
 * What became of a message: sent to the chat; held for the day's digest;
 * not sent, since the machine has no bot; failed, as Telegram or the
 * network answered; or unknown, since a crash came between the send and its
 * record, and ama never sends it again (F15).
 */
export type Delivery =
  | "sent"
  | "digest"
  | "not-sent"
  | "silenced"
  | "failed"
  | "unknown";

/**
 * A log book entry as plain text, without its time: what ama routine log
 * and the tick's log (tick.ts) print.
 */
export function logEntryText(entry: LogEntry): string {
  switch (entry.kind) {
    case "run":
      return `run ${entry.run} ${entry.verdict}${entry.line ? `: ${entry.line}` : ""}`;
    case "you":
      return `you: ${entry.text}`;
    case "told":
      return `told Robert (${entry.why}): ${entry.text}${deliveryText(entry.delivery, entry.error)}`;
    case "broken":
      return `broken: ${entry.reason}`;
    case "works":
      return `works again after ${entry.failures} failed checks`;
    case "ended":
      return `ended: ${entry.reason}`;
    case "change":
      return `${entry.by} changed ${entry.files.join(", ")} in ${entry.commit}${entry.text ? `: ${entry.text}` : ""}`;
    case "undone":
      return `undid run ${entry.run}'s change of ${entry.file}, which waits as ${entry.change}`;
    case "asks":
      return `asks to change ${entry.file}: ${entry.reason}`;
    case "unknown":
      return `run ${entry.run}'s action ${entry.key} is unknown: ${entry.command.join(" ")}`;
    case "loose":
      return `runs ${entry.runs.join(", ")} ended quiet: the gate is too loose`;
    case "forgot":
      return `forgot the agents of runs ${entry.runs.join(", ")}`;
  }
}

/** What became of a message, in the log book's words: nothing for one that went out. */
function deliveryText(d: Delivery | undefined, error: string | undefined) {
  switch (d) {
    case "failed":
      return ` (not sent: ${error ?? "the send failed"})`;
    case "not-sent":
      return " (not sent: the machine has no bot)";
    case "silenced":
      return " (silenced)";
    case "unknown":
      return " (maybe not sent: a crash came during its send)";
    case "digest":
      return " (in the day's digest)";
    default:
      return "";
  }
}

// ---------------------------------------------------------------------------
// What a machine says about its routines

/** One routine as `ama routine show --json` prints it, and as the pages get it. */
/**
 * The files of the routine's folder, named from the repo, with changes that
 * are not committed, such as the keeper's work: no run starts by itself
 * while there are any (tick.ts, changesHold).
 */
export function folderChanges(view: RoutineView): string[] {
  return view.changed.filter((p) => p.startsWith(`${view.name}/`));
}

export interface RoutineView {
  name: string;
  /** The machine's label or ID, as the dashboard knows it; the machine itself prints its session. */
  machine: string;
  /** The routine's folder. */
  folder: string;
  state: RoutineState;
  /** The settings as of the repo's last commit, or null when ROUTINE.md does not parse (P27). */
  settings: RoutineSettings | null;
  /**
   * The files, named from the repo, in which the routine's folder or
   * SANDBOX.yaml differs from the last commit: changes that take effect
   * only once Robert or the keeper commits them (P27).
   */
  changed: string[];
  /** Why ROUTINE.md or SANDBOX.yaml does not parse, with the line, or null. */
  error: string | null;
  sandbox: SandboxEntry;
  /** Null while the routine is off. */
  record: RoutineRecordView | null;
  /**
   * The approver of its script changes (routineApprover), with the
   * fallback of its machine's config.yaml, which can differ from the
   * dashboard's, or null when each change waits for Robert. A machine whose
   * ama predates the field does not say, until its live sync brings it.
   */
  approver?: ChosenApprover | null;
  /**
   * The zone of a routine with `cron` or `by` (its tz or the machine's) and
   * its next cron times, at most NEXT_TIMES of them, or absent for another
   * routine and from a machine whose ama predates it.
   */
  schedule?: { zone: string; next: number[] };
  /** The newest checks, newest last. */
  checks: CheckLine[];
  /**
   * The newest events that the gate decided on, newest last, without the
   * events that still wait, which the record holds (recentEvents).
   */
  events: EventRow[];
  /** The newest runs, newest last. */
  runs: RoutineRunView[];
  /** The newest entries of the log book, newest last. */
  log: LogEntry[];
  /** The text of memory.md, or null when the routine has none. */
  memory: string | null;
  /**
   * When the next tidy of memory.md may run, or null on "manual" and while
   * the routine is off. It runs then only once memory.md changed since the
   * last tidy (D75). A machine whose ama predates it does not say.
   */
  tidyDue?: number | null;
  /** The script changes that wait for Robert, and the newest others, newest last. */
  changes: ScriptChange[];
  /** The outside actions that may have run and wait for Robert's mark (P8), oldest first. */
  unknown: OutsideAction[];
  /** What its calls cost. */
  cost: RoutineCost;
  /**
   * The absolute paths of its files and folders that exist on its machine,
   * for "o": the top level of its folder, the repo's SANDBOX.yaml, and its
   * record's folder and files. A folder's path ends with "/".
   */
  files: string[];
  /**
   * Its settings as "Change routine" shows them, or null when ROUTINE.md
   * does not parse. Absent from a machine whose ama predates the field.
   */
  form?: RoutineForm | null;
  /**
   * The workspace that ROUTINE.md's last commit names (D79), also when
   * another of its settings does not parse, or null without the line.
   * Absent from a machine whose ama predates the field.
   */
  workspace?: string | null;
  /**
   * Its trigger (D83): "none" when the last commit has no trigger script,
   * no listener, and no triage; else "on" or "off" by the record's switch.
   * Absent from a machine whose ama predates the field.
   */
  trigger?: "none" | "on" | "off";
  /**
   * How its runs ask Robert, by their profile on the machine: the harness,
   * and whether its mode may stop a run for a permission. Only Claude Code
   * takes the rules of `may` (maySays). Null when the machine has no such
   * profile, and absent from a machine whose ama predates the field.
   */
  asks?: { harness: string; asks: boolean } | null;
  /**
   * Present when this view was built from a machine's slim feed row
   * (RoutineRow) rather than a full `ama routine show` / `list`: heavy
   * fields (log, checks, runs, events, files, form, memory, full changes/unknown,
   * waiting/pending arrays) are empty and load on demand.
   */
  indicator?: RoutineIndicator;
}

/** Slim settings of a routine's feed row: only what the Ledger and its actions read. */
export interface RoutineRowSettings {
  every: number | null;
  cron: string[] | null;
  once: boolean;
  by: number | null;
  triage: boolean;
  batch: number;
  model: string | null;
}

/** Slim record of a routine's feed row: without waiting/pending arrays or tick-internal fields. */
export interface RoutineRowRecord {
  name: string;
  createdAt: number;
  trial: { since: number } | null;
  paused: { since: number; until: number | null } | null;
  silent?: { since: number; until: number | null } | null;
  broken: { since: number; reason: string } | null;
  ended?: { at: number; reason: string } | null;
  openRun: number | null;
  runs: number;
  keeper: string | null;
  approver?: ModelEffort | null;
  formerNames?: FormerName[];
  namedSince?: number;
  tidy?: TidySetting;
  use: RoutineUse;
  readUntil: number;
  limit: string | null;
  soft?: boolean;
  over?: OverLimit[];
  waitingCount: number;
  pendingCount: number;
  firstWaitingAt: number | null;
  waitingHasDeadline: boolean;
}

/** Indicator fields derived from heavy files (log, checks, runs, changes, actions, memory). */
export interface RoutineIndicator {
  /** The open run, if any, for state, asks note, waits count, and overview runMark. */
  openRun: {
    n: number;
    agent: string;
    verdict: Verdict | null;
    /** Count of needs-you log entries for this open run (matches counts() on full views). */
    waits: number;
  } | null;
  /** What waits for Robert besides an open needs-you run. */
  asking: {
    /** Non-tidy script changes with state "asks". */
    changes: number;
    /** Memory tidies with state "asks". */
    tidies: number;
    /** Unknown outside actions waiting for Robert's mark. */
    unknown: number;
    /** Key of the first unknown outside action, for the Ledger's asks note. */
    firstUnknown: string | null;
  };
  /** Unread done/failed run entries in log.jsonl (entry.at > record.readUntil). */
  unread: number;
  /** Newest timestamp among runs, events, waiting/pending, and log (for "Last activity" sort). */
  lastActivity: number;
  /** 7-day funnel counts for the Ledger row. */
  funnel: {
    fresh: number;
    passed: number;
    dropped: number;
    runs: number;
  };
  /** Whether memory.md exists and is non-empty, for tidyNow on the Ledger. */
  hasMemory: boolean;
  /** Waiting/pending counts and batch timing (without carrying the full EventRow arrays). */
  waitingCount: number;
  pendingCount: number;
  firstWaitingAt: number | null;
  waitingHasDeadline: boolean;
}

/**
 * A routine's slim indicator row in the machine's feed (DATA-FEED.org,
 * "Routines"): everything the overview and the Ledger show without opening
 * the routine. No field moves with the clock alone; the dashboard computes
 * state (paused/silent expiry, late grace) and relative times from the
 * absolute timestamps here.
 */
export interface RoutineRow {
  name: string;
  folder: string;
  workspace: string | null;
  error: string | null;
  changed: string[];
  trigger: "none" | "on" | "off";
  approver: ChosenApprover | null;
  /** The zone of a routine with cron or by (its tz or the machine's), or null. */
  zone: string | null;
  hasMemory: boolean;
  settings: RoutineRowSettings | null;
  record: RoutineRowRecord | null;
  /** Kept top-level so a quiet check sends only this field on the wire. */
  nextCheck: number | null;
  openRun: RoutineIndicator["openRun"];
  asking: RoutineIndicator["asking"];
  unread: number;
  lastActivity: number;
  funnel: RoutineIndicator["funnel"];
  weekCost: {
    dollars: number;
    unpriced: string[];
  };
}

/** A row of the feed's `routines` table: an active routine or a removed routine. */
export type RoutineFeedRow = RoutineRow | { removed: RemovedRoutine };

/** Whether a routines feed row holds a removed routine. */
export function isRemovedFeedRow(
  row: RoutineFeedRow,
): row is { removed: RemovedRoutine } {
  return "removed" in row;
}

/**
 * The key of a removed routine in the feed's `routines` table. A valid
 * routine name never starts with ".", so this cannot collide with active
 * routines or with other removals of the same name at different times.
 */
export function removedFeedKey(r: Pick<RemovedRoutine, "name" | "at">): string {
  return `.removed/${r.name}.${r.at}`;
}

const FEED_WEEK = 7 * 24 * 60 * 60_000;

/** Computes a routine's state from its feed row and the current time. */
export function routineRowState(row: RoutineRow, now: number): RoutineState {
  const r = row.record;
  if (!r) return "off";
  if (r.ended) return "ended";
  if (r.paused != null && (r.paused.until ?? Infinity) > now) return "paused";
  if (r.silent != null && (r.silent.until ?? Infinity) > now) return "silent";
  if (r.broken || !row.settings) return "broken";
  const asking = row.asking.changes + row.asking.tidies + row.asking.unknown;
  if (row.openRun?.verdict === "needs-you" || asking > 0) return "asks";
  if (
    r.waitingCount + r.pendingCount > 0 &&
    r.openRun === null &&
    r.limit !== null
  )
    return "waiting";
  if (row.nextCheck !== null && now - row.nextCheck > LATE_GRACE) return "late";
  return "on";
}

/** Extracts the slim feed row from a full RoutineView at `now`. */
export function routineRowFromView(view: RoutineView, now: number): RoutineRow {
  const cutoff = now - FEED_WEEK;
  let fresh = 0;
  let passed = 0;
  let dropped = 0;
  for (const c of view.checks) {
    if (c.at <= cutoff) continue;
    fresh += c.events - c.seen;
    passed += c.passed;
    dropped += sum(Object.values(c.dropped)) + sum(Object.values(c.triaged));
  }
  const runsInWeek = view.runs.filter((r) => r.startedAt > cutoff).length;
  const r = view.record;
  const open =
    r?.openRun == null
      ? undefined
      : view.runs.find((run) => run.n === r.openRun);
  const openRun = open
    ? {
        n: open.n,
        agent: open.agent,
        verdict: open.verdict,
        waits: view.log.filter(
          (e) =>
            e.kind === "run" && e.verdict === "needs-you" && e.run === open.n,
        ).length,
      }
    : null;
  const askingChanges = view.changes.filter((c) => c.state === "asks");
  const asking = {
    changes: askingChanges.filter((c) => !c.tidy).length,
    tidies: askingChanges.filter((c) => Boolean(c.tidy)).length,
    unknown: view.unknown.length,
    firstUnknown: view.unknown[0]?.key ?? null,
  };
  const readUntil = r?.readUntil ?? Infinity;
  const unread = view.log.filter(
    (e) =>
      e.kind === "run" &&
      (e.verdict === "done" || e.verdict === "failed") &&
      e.at > readUntil,
  ).length;
  const lastActivity = Math.max(
    0,
    ...view.runs.flatMap((run) => [run.startedAt, run.endedAt ?? 0]),
    ...view.events.map((e) => e.at),
    ...(r?.waiting ?? []).map((e) => e.at),
    ...(r?.pending ?? []).map((e) => e.at),
    ...view.log.map((e) => e.at),
  );
  const trigger =
    view.trigger ??
    (view.files.some((f) => /\/(trigger|watch|listen)$/.test(f))
      ? "on"
      : "none");
  return {
    name: view.name,
    folder: view.folder,
    workspace: view.workspace ?? null,
    error: view.error,
    changed: view.changed,
    trigger,
    approver: view.approver ?? null,
    zone: view.schedule?.zone ?? null,
    hasMemory: Boolean(view.memory?.trim()),
    settings: view.settings
      ? {
          every: view.settings.every,
          cron: view.settings.cron,
          once: view.settings.once,
          by: view.settings.by,
          triage: view.settings.gate.triage !== null,
          batch: view.settings.gate.batch,
          model: view.settings.run.model,
        }
      : null,
    record: r
      ? {
          name: r.name,
          createdAt: r.createdAt,
          trial: r.trial,
          paused: r.paused,
          ...(r.silent !== undefined && { silent: r.silent }),
          broken: r.broken,
          ...(r.ended !== undefined && { ended: r.ended }),
          openRun: r.openRun,
          runs: r.runs,
          keeper: r.keeper,
          ...(r.approver !== undefined && { approver: r.approver }),
          ...(r.formerNames !== undefined && { formerNames: r.formerNames }),
          ...(r.namedSince !== undefined && { namedSince: r.namedSince }),
          ...(r.tidy !== undefined && { tidy: r.tidy }),
          use: r.use,
          readUntil: r.readUntil,
          limit: r.limit,
          ...(r.soft !== undefined && { soft: r.soft }),
          ...(r.over !== undefined && { over: r.over }),
          waitingCount: r.waiting.length,
          pendingCount: r.pending.length,
          firstWaitingAt: r.waiting[0]?.at ?? null,
          waitingHasDeadline: r.waiting.some((e) => e.source === "deadline"),
        }
      : null,
    nextCheck: r?.nextCheck ?? null,
    openRun,
    asking,
    unread,
    lastActivity,
    funnel: { fresh, passed, dropped, runs: runsInWeek },
    weekCost: {
      dollars: view.cost.week,
      unpriced: view.cost.weekUnpriced,
    },
  };
}

/**
 * Builds a partial RoutineView from a feed RoutineRow for the dashboard's
 * RoutinesJson: heavy fields stay empty and `indicator` carries the
 * summary data for the overview and the Ledger.
 */
export function routineViewFromRow(
  row: RoutineRow,
  machine: string,
  now: number,
): RoutineView {
  const r = row.record;
  return {
    name: row.name,
    machine,
    folder: row.folder,
    state: routineRowState(row, now),
    settings: row.settings
      ? {
          every: row.settings.every,
          cron: row.settings.cron,
          late: null,
          tz: null,
          once: row.settings.once,
          by: row.settings.by,
          gate: {
            triage: row.settings.triage ? { ask: "", wakeOn: [] } : null,
            batch: row.settings.batch,
          },
          run: {
            profile: "",
            model: row.settings.model,
            effort: null,
            maxMinutes: null,
          },
          may: { write: [], run: [], askFirst: [] },
          tell: { at: "now" },
          budget: {
            runsPerDay: null,
            dollarsPerWeek: null,
            dollarsPerRun: null,
          },
          keep: {},
        }
      : null,
    changed: row.changed,
    error: row.error,
    sandbox: DEFAULT_SANDBOX,
    record: r
      ? {
          name: r.name,
          createdAt: r.createdAt,
          trial: r.trial,
          paused: r.paused,
          ...(r.silent !== undefined && { silent: r.silent }),
          nextCheck: row.nextCheck,
          lastCheck: null,
          failures: 0,
          broken: r.broken,
          ...(r.ended !== undefined && { ended: r.ended }),
          waiting: [],
          pending: [],
          unseen: [],
          openRun: r.openRun,
          runs: r.runs,
          keeper: r.keeper,
          keeperTold: null,
          ...(r.approver !== undefined && { approver: r.approver }),
          ...(r.formerNames !== undefined && { formerNames: r.formerNames }),
          ...(r.namedSince !== undefined && { namedSince: r.namedSince }),
          ...(r.tidy !== undefined && { tidy: r.tidy }),
          use: r.use,
          readUntil: r.readUntil,
          limit: r.limit,
          ...(r.soft !== undefined && { soft: r.soft }),
          ...(r.over !== undefined && { over: r.over }),
        }
      : null,
    approver: row.approver,
    ...(row.zone !== null && { schedule: { zone: row.zone, next: [] } }),
    checks: [],
    events: [],
    runs: [],
    log: [],
    memory: null,
    changes: [],
    unknown: [],
    cost: {
      since: null,
      dollars: { run: 0, triage: 0, approver: 0, tidy: 0 },
      triageCalls: 0,
      unpriced: [],
      week: row.weekCost.dollars,
      weekUnpriced: row.weekCost.unpriced,
    },
    files: [],
    form: null,
    workspace: row.workspace,
    trigger: row.trigger,
    indicator: {
      openRun: row.openRun,
      asking: row.asking,
      unread: row.unread,
      lastActivity: row.lastActivity,
      funnel: row.funnel,
      hasMemory: row.hasMemory,
      waitingCount: r?.waitingCount ?? 0,
      pendingCount: r?.pendingCount ?? 0,
      firstWaitingAt: r?.firstWaitingAt ?? null,
      waitingHasDeadline: r?.waitingHasDeadline ?? false,
    },
  };
}

/**
 * What the rules of `may` do for a routine's runs: "rules" when they decide
 * what runs without a question, "nothing" when the runs ask nothing anyway,
 * and "own" when the harness asks by its own mode and takes no rules. Null
 * when the machine did not say.
 */
export function maySays(
  view: Pick<RoutineView, "asks">,
): "rules" | "nothing" | "own" | null {
  if (!view.asks) return null;
  if (!view.asks.asks) return "nothing";
  return view.asks.harness === "claude" ? "rules" : "own";
}

/**
 * A routine that Robert removed (`ama routine remove`) or moved to another
 * machine (`ama routine move`), whose record lies aside: the pages show it
 * nowhere, but its address says what became of it.
 */
export interface RemovedRoutine {
  name: string;
  /** The machine's label, as the dashboard knows it; the machine itself prints its session. */
  machine: string;
  at: number;
  /** The commit that deleted its folder, which git can take back. */
  commit: string | null;
  /** The machine that it moved to, where it lives on, for a move. */
  to?: string;
}

// ---------------------------------------------------------------------------
// Pure rules

/** The checks that may fail in a row before a routine is broken (D25). */
export const BROKEN_AFTER = 3;
/** The waits after the 1st, 2nd, and 3rd failed check in a row (P11). */
export const FAILURE_WAITS = [2, 4, 8].map((m) => m * 60_000);
/** The wait between the checks of a broken routine (D25). */
export const BROKEN_WAIT = 60 * 60_000;
/**
 * How late a check may be before the routine is late (step 3), and how
 * late the tick may reach a cron time that still runs on time.
 */
export const LATE_GRACE = 5 * 60_000;
/** How many of a routine's next cron times its view carries. */
export const NEXT_TIMES = 3;

/**
 * The wait before the next check after `failures` failed checks in a row.
 * The third failure makes the routine broken (D25) and still waits 8
 * minutes (P11); from the fourth on it waits an hour.
 */
export function failureWait(failures: number): number {
  return FAILURE_WAITS[failures - 1] ?? (failures > 0 ? BROKEN_WAIT : 0);
}

/** Whether the routine is currently paused (nothing runs). */
export function isPaused(
  record: RoutineRecordView | null | undefined,
  now: number,
): boolean {
  return record?.paused != null && (record.paused.until ?? Infinity) > now;
}

/** Whether the routine is currently silent (checking only; no runs or alerts). */
export function isSilent(
  record: RoutineRecordView | null | undefined,
  now: number,
): boolean {
  return (
    !isPaused(record, now) &&
    record?.silent != null &&
    (record.silent.until ?? Infinity) > now
  );
}

/**
 * A routine's state, from its record, its settings, the time, the open
 * run's verdict, and the number of script changes that wait for Robert.
 */
export function routineState(
  record: RoutineRecordView | null,
  settings: RoutineSettings | null,
  now: number,
  openVerdict: Verdict | null = null,
  changesAsking = 0,
): RoutineState {
  if (!record) return "off";
  if (record.ended) return "ended";
  if (isPaused(record, now)) return "paused";
  if (isSilent(record, now)) return "silent";
  if (record.broken || !settings) return "broken";
  // A run or a script change waits for Robert (P14).
  if (openVerdict === "needs-you" || changesAsking > 0) return "asks";
  // Its events wait for a run, or for the triage, which a limit holds too (P28).
  if (
    record.waiting.length + record.pending.length > 0 &&
    record.openRun === null &&
    record.limit !== null
  )
    return "waiting";
  if (record.nextCheck !== null && now - record.nextCheck > LATE_GRACE)
    return "late";
  return "on";
}

/** What ROUTINE.md lacks of the four limits that every routine names (D27, P12), or an empty list. */
export function missingLimits(settings: RoutineSettings): string[] {
  const missing: string[] = [];
  if (settings.budget.runsPerDay === null) missing.push("budget.runs-per-day");
  if (settings.budget.dollarsPerWeek === null)
    missing.push("budget.dollars-per-week");
  if (settings.budget.dollarsPerRun === null)
    missing.push("budget.dollars-per-run");
  if (settings.run.maxMinutes === null) missing.push("run.max-minutes");
  return missing;
}

/**
 * Why `name` is no routine name, or null. A routine's name is its folder's
 * name, and its runs' agent IDs <name>-r<n> must fit the 32 characters of
 * an agent's ID, so it holds at most 24.
 */
export function routineNameError(name: string): string | null {
  return /^[a-z0-9][a-z0-9-]{0,23}$/.test(name)
    ? null
    : `bad routine name ${JSON.stringify(name)}: use 1 to 24 lowercase letters, digits, and "-", not "-" first`;
}

/**
 * Whether `id` names a commit as the log book's entries do: 7 to 40 hex
 * characters, so it can be no option of git, and passes a shell as a word.
 */
export const isCommitId = (id: string) => /^[0-9a-f]{7,40}$/.test(id);

/** The most of a commit's diff that ama routine show --commit prints. */
export const DIFF_MOST = 64_000;

/** A routine's name across the machines: <machine>/<name>. */
export const routineKey = (r: { machine: string; name: string }) =>
  `${r.machine}/${r.name}`;

/** The opened routine's page on the dashboard, which the runner's messages link to too (P23). */
export const routineAddress = (r: { machine: string; name: string }) =>
  `/routines/${encodeURIComponent(r.machine)}/${encodeURIComponent(r.name)}`;

/**
 * The routine editor of a new routine (ROUTINES.org, D85), with the
 * workspace that a Start from a workspace's heading or a routine gives it.
 */
export const newRoutineAddress = (workspace?: string | null) =>
  workspace && workspace !== NO_WORKSPACE
    ? `/routines/new#workspace=${encodeURIComponent(workspace)}`
    : "/routines/new";

/**
 * The routine editor of a routine (ROUTINES.org, D85). `focus` names the
 * property that it scrolls to and focuses, as a Setup row's.
 */
export const editRoutineAddress = (
  routine: Pick<RoutineView, "machine" | "name">,
  focus?: string,
) =>
  `${routineAddress(routine)}/edit${focus ? `#focus=${encodeURIComponent(focus)}` : ""}`;

/**
 * The log book of one routine, or of all with null: the Routines page with
 * the log book's keys, at the log book's old address, which messages name.
 */
export const logAddress = (key: string | null) =>
  key === null
    ? "/routines/log"
    : `/routines/log#routine=${encodeURIComponent(key)}`;

/** A routine's names over time, from its record. */
export type Named = Pick<RoutineRecord, "name" | "formerNames" | "namedSince">;

/**
 * The ID of a routine's run's agent: <name>-r<n>, with the name that the
 * routine had when the run started, since an agent's ID never changes.
 */
export function runAgentId(routine: Named, n: number): string {
  const name =
    routine.formerNames?.find((f) => n <= f.runs)?.name ?? routine.name;
  return `${name}-r${n}`;
}

/**
 * The machine whose agent ran the routine's run `n`, as the dashboard
 * labels it: the machine that a move left, for a run from before the move,
 * or null for a run on the routine's own machine.
 *
 * lessismore: a routine that moves back to a machine names that machine
 * for its runs there from before, which then count as another machine's:
 * their links still work, but the tick never forgets their agents. Revisit
 * when a routine moves back.
 */
export function runMachine(routine: Named, n: number): string | null {
  return (
    routine.formerNames?.find((f) => f.machine !== undefined && n <= f.runs)
      ?.machine ?? null
  );
}

/**
 * Whether a line that names the routine `name` and was written at `at`,
 * such as a message's in the machine's journal, is this routine's: under a
 * name while the routine had it. Another routine's lines under the same
 * name, from before a removal or a rename freed it, lie outside each
 * window.
 */
export function wasNamed(routine: Named, name: string, at: number): boolean {
  const windows = [
    ...(routine.formerNames ?? []),
    { name: routine.name, since: routine.namedSince, until: Infinity },
  ];
  return windows.some(
    (w) =>
      w.name === name &&
      at >= (w.since ?? Number.NEGATIVE_INFINITY) &&
      at < w.until,
  );
}

/** What a waiting routine waits for, such as "4 events wait: 2 of 2 runs today", or null for another. */
export function waitNote(view: RoutineView): string | null {
  const r = view.record;
  if (view.state !== "waiting" || !r) return null;
  const count = view.indicator
    ? view.indicator.waitingCount + view.indicator.pendingCount
    : r.waiting.length + r.pending.length;
  return `${count} events wait: ${r.limit}`;
}

/** The limits that a soft routine passed, such as "over: 3 of 2 runs today", or null. */
export function overNote(record: RoutineRecordView | null): string | null {
  const over = record?.over ?? [];
  return over.length ? `over: ${over.map((o) => o.text).join("; ")}` : null;
}

/**
 * The rows of the newest `most` events of events.jsonl (`lines`, oldest
 * first), newest last. An event's last line wins, as a resume with --skip
 * drops an event that passed. An event that passed shows the run that it
 * woke, which only the run's file names. The events that still wait are
 * left out: the record lists them.
 */
export function recentEvents(
  lines: RoutineEvent[],
  runs: RoutineRunView[],
  record: RoutineRecordView | null,
  most = EVENTS_LISTED,
): EventRow[] {
  const woke = new Map<string, EventFate>();
  for (const run of runs) for (const e of run.events) woke.set(e.id, e.fate);
  const taken = new Set(
    [...(record?.waiting ?? []), ...(record?.pending ?? [])].map((e) => e.id),
  );
  const rows: EventRow[] = [];
  for (let i = lines.length - 1; i >= 0 && rows.length < most; i--) {
    const e = lines[i];
    if (!e || taken.has(e.id)) continue;
    taken.add(e.id);
    rows.push({
      ...eventRow(e),
      fate: (e.fate.kind === "waits" && woke.get(e.id)) || e.fate,
    });
  }
  return rows.reverse();
}

/** The workspace of every routine's runs, keeper, and correction agents. */
export const ROUTINES_WORKSPACE = "routines";

/** The ID of a routine's keeper (D2): fixed, so that one start starts one keeper (F1). */
export function keeperId(routine: string): string {
  return `${routine}-keeper`;
}

/** Whether an agent's ID is a routine's keeper's (keeperId). */
export function isKeeperId(id: string): boolean {
  return id.endsWith(keeperId(""));
}

/** The day of a time, as YYYY-MM-DD in the local time zone. */
export function dayOf(time: number): string {
  const d = new Date(time);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The Monday of a time's week, as YYYY-MM-DD in the local time zone. */
export function weekOf(time: number): string {
  const d = new Date(time);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return dayOf(d.getTime());
}

/** A day's quiet work, as the log book's one grey line. */
export interface QuietDay {
  day: string;
  checks: number;
  events: number;
  dropped: number;
  failed: number;
  woke: number[];
}

/** The quiet line of each day of `checks`, oldest first. */
export function quietDays(checks: CheckLine[]): QuietDay[] {
  const days = new Map<string, QuietDay>();
  for (const check of checks) {
    const day = dayOf(check.at);
    let q = days.get(day);
    if (!q) {
      q = { day, checks: 0, events: 0, dropped: 0, failed: 0, woke: [] };
      days.set(day, q);
    }
    if (check.outcome !== "skipped") q.checks++;
    if (check.outcome === "failed") q.failed++;
    q.events += check.events - check.seen;
    q.dropped +=
      sum(Object.values(check.dropped)) + sum(Object.values(check.triaged));
    if (check.woke !== null) q.woke.push(check.woke);
  }
  return [...days.values()];
}

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
