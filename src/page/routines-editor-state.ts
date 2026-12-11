// The routine editor's state, without DOM code (routines-editor.ts shows it):
// a new routine's or an existing one's settings as Robert edits them, and
// what a start or a save sends.
//
// The one idea: the draft (EditorDraft) holds what he typed and switched, as
// raw text, and compileDraft reads it into a routine's settings
// (EditorSetup), with the problems that keep it from reading. Everything
// else compares two setups: the routine's before and the draft's after. So
// the dirty marks, the words of the changes, the YAML preview, the order of
// a save's requests, and the rebase of a draft onto the routine's newer
// settings all rest on the same two values, and a half-typed field never
// counts as a change of a setting it does not read as.
//
// The schedule draft keeps the fields of each kind (every, times, cron,
// once) side by side, so a switch between kinds and back keeps what he
// typed; `kind` picks the one that compiles. A switch to cron carries the
// lines that times or every wrote, and one back to times reads them again.
//
// The rules: a routine whose due times are runs warns when its schedule is
// due more often than its runs a day, with Allow N; only Claude Code has a
// sandbox (D13), so a run on another harness starts outside it while the
// hosts stay for a way back; an empty limit keeps the routine's own, or
// takes routines.new; and a rebase moves each setting whole, the cadence
// apart from the deadline, since a run may move the deadline by itself.

import type { ApproverModels } from "../server/models.ts";
import {
  formChanges,
  formDelta,
  HOST_NAME,
  LEAN_PROFILES,
  type ModelEffort,
  NO_WORKSPACE,
  ROUTINE_LIMITS,
  type RoutineChange,
  type RoutineForm,
  type RoutineLimit,
  type RoutineView,
  routineNameError,
  scheduleText,
  TIDY_DEFAULT,
  type TidySetting,
  type TriggerChange,
  workspaceProblem,
} from "../view/routines.ts";
import { tidyOf, tidySchedule, triggerOf } from "./routines-text.ts";
import {
  ALL_DAYS,
  type Clock,
  cronSays,
  draftOf,
  draftValue,
  dueTimes,
  parseCron,
  perDay,
  readDeadline,
  type ScheduleValue,
  scheduleWords,
  type TimesSet,
  type Unit,
  WEEKDAYS,
} from "./schedule-rules.ts";

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const clone = <T>(value: T): T => structuredClone(value);

// ---------------------------------------------------------------------------
// Names

/** The parts of the editor that an address's #focus= names, each a property row or field. */
export type RoutineEditFocus =
  | "task"
  | "machine"
  | "when"
  | "by"
  | "trigger"
  | "runs-on"
  | "workspace"
  | "limits"
  | "limits-mode"
  | "access"
  | "trial"
  | "approver"
  | "memory";

/** What a trigger may watch, with a word on each, and the last for his own hint. */
export const WATCHES: [string, string][] = [
  ["mail", "new mails in your inboxes"],
  ["Slack", "channels and direct messages"],
  ["a web page", "a page that changes, as a shop or a tracking page"],
  ["a command's output", "a command it runs, as kubectl get pods"],
  ["something else", "you tell the keeper"],
];

/** The lean profiles' names on the pages, by their names in ROUTINE.md. */
const LEAN_LABELS: Record<keyof typeof LEAN_PROFILES, string> = {
  routine: "lean (Claude Code)",
  "routine-codex": "lean (Codex)",
};

/** A profile's name as the pages show it: a lean one by what it is. */
export const profileLabel = (name: string): string =>
  Object.hasOwn(LEAN_LABELS, name)
    ? LEAN_LABELS[name as keyof typeof LEAN_LABELS]
    : name;

/** config.yaml's profiles, by name, with the harness that each runs. */
export type Profiles = Record<string, { harness: string }>;

/**
 * The harness of a run's profile, null for the routines' own lean one
 * (D21): a profile of config.yaml goes over a lean one of its name, as on
 * the machine.
 */
export function harnessOf(profile: string | null, profiles: Profiles): string {
  const name = profile ?? "routine";
  return (
    profiles[name]?.harness ??
    (Object.hasOwn(LEAN_PROFILES, name)
      ? LEAN_PROFILES[name as keyof typeof LEAN_PROFILES]
      : "claude")
  );
}

/** The profiles that a run may use, by the keys of the page's list: the lean ones first, then config.yaml's. */
export const profileKeys = (profiles: Profiles): string[] => [
  "routine",
  "routine-codex",
  ...Object.keys(profiles).filter(
    (name) => !Object.hasOwn(LEAN_PROFILES, name),
  ),
];

/**
 * The profile that a key of the list names. The lean Claude Code profile is
 * null, the default, unless the routine names it "routine" already: then a
 * pick of it is no change.
 */
export const profileOfKey = (
  key: string,
  keep: string | null | undefined,
): string | null => (key !== "routine" ? key : keep === "routine" ? key : null);

/** What a profile is, in a few words. */
export function profileNote(
  profile: string | null,
  profiles: Profiles,
): string {
  if (profile === null || profile === "routine")
    return "the routines' own: Claude Code without your instructions file, skills, plugins, hooks, and MCP servers";
  if (profile === "routine-codex") return "the routines' own, on Codex";
  return `your profile, on ${harnessOf(profile, profiles)}`;
}

/** The efforts that the page offers. A routine's other effort shows too. */
export const EFFORTS = ["low", "medium", "high", "xhigh"];

/** Why a run fails at its start: a model that only another harness lists, or null. */
export function modelWarning(
  run: { profile: string | null; model: string | null },
  lists: ApproverModels,
  profiles: Profiles,
): string | null {
  const harness = harnessOf(run.profile, profiles);
  const listed = (program: string) =>
    lists
      .find((l) => l.program === program)
      ?.models.some((m) => m.id === run.model);
  if (!run.model || listed(harness)) return null;
  const theirs = lists.find((l) => listed(l.program))?.program;
  return theirs
    ? `${run.model} is a model of ${theirs}, and this profile runs ${harness}: such a run fails at its start. Pick a profile on ${theirs}, or another model.`
    : null;
}

/** A name from the task's first words, as "hacker-news-digest". */
export function suggestName(task: string): string {
  const skip = new Set(
    "a an the and or of to in on at for with from by me my i it its is are be each every new when then that this please read check look find tell send write let know about into any all some there their them you your if as".split(
      " ",
    ),
  );
  const words = task
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !skip.has(w));
  return (
    words.slice(0, 3).join("-").slice(0, 24).replace(/-+$/, "") || "routine"
  );
}

// ---------------------------------------------------------------------------
// The schedule

/** The kinds of a schedule that the editor builds. */
export type ScheduleKind = "every" | "times" | "cron" | "once";

/** A time between due times, only between two times or on some days a cron line. */
export interface EveryDraft {
  n: string;
  unit: Unit;
  window: { from: Clock; to: Clock } | null;
  days: boolean[];
}

/**
 * The schedule as the editor holds it: each kind's fields, and the kind
 * that counts. "none" is a routine without a schedule or a deadline, which
 * only its listener or its inbox wakes; only an existing routine has it.
 * A repeating schedule with `hasBy` runs until something happens, by the
 * deadline `byText`, which is also the time of a once routine.
 */
export interface ScheduleEdit {
  kind: ScheduleKind | "none";
  every: EveryDraft;
  sets: TimesSet[];
  lines: string[];
  hasBy: boolean;
  byText: string;
}

/**
 * Why the schedule does not read, and where: "n", "unit", "days", "from",
 * and "to" of every; `days<set>`, `t<set>.<time>`, `add<set>`, and "addset"
 * of times; `cron<line>`; and "by".
 */
export interface ScheduleProblem {
  error: string;
  at: string;
}

const defaultEvery = (): EveryDraft => ({
  n: "1",
  unit: "h",
  window: null,
  days: ALL_DAYS(),
});
const defaultSets = (): TimesSet[] => [
  { days: WEEKDAYS(), times: [{ h: "07", m: "00" }] },
];

/** A routine's schedule as the editor's draft: the kind that shows it best, and defaults for the others. */
export function scheduleEditOf(value: ScheduleValue): ScheduleEdit {
  const base = {
    every: defaultEvery(),
    sets: defaultSets(),
    lines: [...value.cron],
    hasBy: value.by !== null,
    byText: value.by ?? "",
  };
  if (value.every === null && !value.cron.length)
    return { ...base, kind: value.by === null ? "none" : "once", hasBy: false };
  const draft = draftOf(value);
  if (draft.kind === "every")
    return {
      ...base,
      kind: "every",
      every: {
        n: draft.n,
        unit: draft.unit,
        window: draft.window,
        days: draft.days,
      },
    };
  // Times that would write other lines, as "0 7,8 * * 1-5" for two lines
  // of the same days, leave the routine's lines as they are, so that a
  // schedule that he does not touch is no change.
  if (draft.kind === "times") {
    const back = draftValue(draft, null);
    if ("value" in back && same(back.value.cron, value.cron))
      return { ...base, kind: "times", sets: draft.sets };
  }
  return {
    ...base,
    kind: "cron",
    lines: value.cron.length ? [...value.cron] : [value.every ?? ""],
  };
}

/** A new routine's schedule: weekdays at 07:00. */
const newSchedule = (): ScheduleEdit =>
  scheduleEditOf({ every: null, cron: ["0 7 * * 1-5"], by: null });

/**
 * A deadline as typed, read as by: takes it, in the browser's zone, or why
 * not. The routine's own deadline (`known`) reads as it is, also once it
 * passed, so a save of other settings keeps it.
 */
function readBy(
  text: string,
  now: Date,
  known: string | null,
): { by: string; words: string } | { error: string } {
  const t = text.trim();
  if (known !== null && t === known) return { by: known, words: known };
  return readDeadline(t, now);
}

/** The cadence of every or times, as cron lines or every:, without a deadline; null for the other kinds. */
function cadenceOf(s: ScheduleEdit): ScheduleValue | null {
  if (s.kind !== "every" && s.kind !== "times") return null;
  const read = draftValue(
    s.kind === "every"
      ? { kind: "every", ...s.every }
      : { kind: "times", sets: s.sets },
    null,
  );
  return "value" in read ? read.value : null;
}

/** The schedule's cron lines that say something, trimmed, in their order. */
const cronLines = (lines: string[]) =>
  lines.map((l) => l.trim()).filter(Boolean);

/** The schedule as ROUTINE.md's every:, cron:, and by:, or why it does not read. */
export function compileSchedule(
  s: ScheduleEdit,
  now: Date,
  known: string | null,
): { value: ScheduleValue } | ScheduleProblem {
  let by: string | null = null;
  if (s.kind === "once" || (s.kind !== "none" && s.hasBy)) {
    const read = readBy(s.byText, now, known);
    if ("error" in read) return { error: read.error, at: "by" };
    by = read.by;
  }
  if (s.kind === "none" || s.kind === "once")
    return { value: { every: null, cron: [], by } };
  if (s.kind === "every" || s.kind === "times") {
    const read = draftValue(
      s.kind === "every"
        ? { kind: "every", ...s.every }
        : { kind: "times", sets: s.sets },
      by,
    );
    if ("value" in read) return read;
    // A time that does not read holds his text as its hour (clockOfText).
    const time = /^t(\d+)\.(\d+)$/.exec(read.at);
    const typed =
      read.at === "from" || read.at === "to"
        ? s.every.window?.[read.at]
        : time && s.sets[Number(time[1])]?.times[Number(time[2])];
    return {
      error:
        typed && typed.m === ""
          ? `I can't read "${typed.h}" as a time of day yet`
          : read.error,
      at: read.at,
    };
  }
  for (const [i, line] of s.lines.entries()) {
    if (!line.trim()) continue;
    const read = parseCron(line);
    if (typeof read === "string") return { error: read, at: `cron${i}` };
  }
  const lines = cronLines(s.lines);
  if (!lines.length)
    return {
      error: "Write a cron line: minute hour day month weekday, as 0 7 * * 1-5",
      at: "cron0",
    };
  return { value: { every: null, cron: lines, by } };
}

/** A cron line in words, or why it does not read; null for an empty line. */
export function cronLineSays(
  line: string,
): { words: string } | { error: string } | null {
  if (!line.trim()) return null;
  const read = parseCron(line);
  if (typeof read === "string") return { error: read };
  return { words: cronSays(line) ?? `as typed: ${line.trim()}` };
}

/**
 * The draft with another kind. Cron takes the lines that times or every
 * write, so he can add his own to them; times and every take cron lines
 * that they can show. Each kind keeps its own fields otherwise.
 */
export function switchKind(s: ScheduleEdit, kind: ScheduleKind): ScheduleEdit {
  if (kind === s.kind) return s;
  const next: ScheduleEdit = { ...clone(s), kind };
  if (kind === "cron") {
    const value = cadenceOf(s);
    if (value?.cron.length) next.lines = [...value.cron];
    if (!next.lines.length) next.lines = [""];
    return next;
  }
  const lines = cronLines(s.lines);
  if (
    s.kind !== "cron" ||
    !lines.length ||
    lines.some((l) => typeof parseCron(l) === "string")
  )
    return next;
  const draft = draftOf({ every: null, cron: lines, by: null });
  if (kind === "times" && draft.kind === "times") next.sets = draft.sets;
  if (kind === "every" && draft.kind === "every")
    next.every = {
      n: draft.n,
      unit: draft.unit,
      window: draft.window,
      days: draft.days,
    };
  return next;
}

/** A time of day as its field shows it: "07:30", or what he typed while it does not read. */
export const clockText = (c: Clock): string =>
  c.m === "" ? c.h : `${c.h.padStart(2, "0")}:${c.m}`;

/** A time of day's field as a clock: "7", "7:30", "0730", or "7.30"; else the text, which then does not read. */
export function clockOfText(text: string): Clock {
  const [, h, m] = /^\s*(\d{1,2})(?:[:.h]?(\d{2}))?\s*$/.exec(text) ?? [];
  return h === undefined ? { h: text.trim(), m: "" } : { h, m: m ?? "00" };
}

/** The schedule in words, its next due times, and how often a day it is due. */
export interface ScheduleSummary {
  value: ScheduleValue | null;
  problem: ScheduleProblem | null;
  words: string;
  next: Date[];
  perDay: number | null;
}

function scheduleSummary(
  s: ScheduleEdit,
  now: Date,
  known: string | null,
): ScheduleSummary {
  const read = compileSchedule(s, now, known);
  if (!("value" in read))
    return { value: null, problem: read, words: "", next: [], perDay: null };
  const { value } = read;
  return {
    value,
    problem: null,
    words:
      scheduleWords(value) ||
      "No schedule: only its listener or its inbox wakes it.",
    next: dueTimes(value, now, 4),
    perDay: perDay(value, now),
  };
}

// ---------------------------------------------------------------------------
// The draft and the settings

/** A routine's trigger (D83): none, or on or off by Robert's switch. */
export type TriggerState = "none" | "on" | "off";

/** A routine's settings that the editor sets: its ROUTINE.md and SANDBOX.yaml (the form), and its record's switches. */
export interface EditorSetup {
  machine: string;
  form: RoutineForm;
  trial: boolean;
  soft: boolean;
  /** Its own approver of its script changes, or null for its machine's (P25). */
  approver: ModelEffort | null;
  tidy: TidySetting;
  trigger: TriggerState;
}

/** routines.new of config.yaml: what a new routine gets, which its machine's may differ from. */
export interface Fresh {
  model: string | null;
  effort: string | null;
  runsPerDay: number;
  dollarsPerWeek: number;
  dollarsPerRun: number;
  maxMinutes: number;
}

/** The routine as Robert edits it: what he typed, as he typed it, and his switches. */
export interface EditorDraft {
  mode: "new" | "edit";
  /** The name as he typed it; while he has not (`named` false), the task names it (suggestName). */
  name: string;
  named: boolean;
  machine: string;
  /** The workspace as typed: empty or "No workspace" for none. */
  workspace: string;
  task: string;
  schedule: ScheduleEdit;
  /** A new routine: whether a keeper builds a trigger for it, and his hint of what it watches. Editing, the hint of a trigger to add. */
  wantTrigger: boolean;
  triggerHint: string;
  /** Editing: the trigger's switch, and whether a save removes it. */
  triggerState: TriggerState;
  removeTrigger: boolean;
  /** The runs' profile (null for the lean Claude Code one), model, and effort (null for the profile's own). */
  profile: string | null;
  model: string | null;
  effort: string | null;
  /** The limits' fields as typed: empty keeps the routine's, or takes routines.new. */
  limits: Record<RoutineLimit, string>;
  soft: boolean;
  /** Whether he wants the sandbox, which the runs get where they can (effectiveSandbox). The hosts stay outside it, for a way back. */
  wantSandbox: boolean;
  domains: string[];
  /** The host field's text, which RET adds to the hosts: a host there counts, and a word that is no host name keeps the routine from starting or saving. */
  hostText: string;
  trial: boolean;
  tidy: TidySetting;
  approver: ModelEffort | null;
}

/** The limits in the editor's order. */
export const LIMITS = Object.keys(ROUTINE_LIMITS) as RoutineLimit[];

/** The limits as the fields show them. */
const limitTexts = (
  limits: RoutineForm["limits"],
): Record<RoutineLimit, string> =>
  Object.fromEntries(
    LIMITS.map((limit) => [limit, String(limits[limit] ?? "")]),
  ) as Record<RoutineLimit, string>;

/** A routine's settings from its view: its ROUTINE.md and SANDBOX.yaml, and its record's switches. */
export const setupOf = (view: RoutineView, form: RoutineForm): EditorSetup => ({
  machine: view.machine,
  // A machine whose ama predates D79 sends no workspace: null, as "No
  // workspace" sets, so that only a name is a change it gets.
  form: { ...clone(form), workspace: form.workspace ?? null },
  trial: view.record?.trial != null,
  soft: view.record?.soft === true,
  approver: view.record?.approver ?? null,
  tidy: clone(tidyOf(view)),
  trigger: triggerOf(view),
});

/** The draft of an existing routine, as its settings are. */
export function draftOfSetup(
  setup: EditorSetup,
  machine: string,
  name: string,
): EditorDraft {
  const f = setup.form;
  return {
    mode: "edit",
    name,
    named: true,
    machine,
    workspace: f.workspace ?? "",
    task: f.task,
    schedule: scheduleEditOf(f),
    wantTrigger: false,
    triggerHint: "",
    triggerState: setup.trigger,
    removeTrigger: false,
    profile: f.profile,
    model: f.model,
    effort: f.effort,
    limits: limitTexts(f.limits),
    soft: setup.soft,
    wantSandbox: f.sandbox,
    domains: [...f.domains],
    hostText: "",
    trial: setup.trial,
    tidy: clone(setup.tidy),
    approver: clone(setup.approver),
  };
}

/** A new routine's draft. The limits show as it would get them, so that none is news later, and each is his to change. */
export function newDraft(
  machine: string,
  workspace: string | null,
  fresh: Fresh | null,
): EditorDraft {
  const limits: RoutineForm["limits"] = fresh
    ? Object.fromEntries(
        Object.entries(ROUTINE_LIMITS).map(([limit, key]) => [
          limit,
          fresh[key],
        ]),
      )
    : {};
  return {
    mode: "new",
    name: "",
    named: false,
    machine,
    workspace: workspace ?? "",
    task: "",
    schedule: newSchedule(),
    wantTrigger: false,
    triggerHint: "",
    triggerState: "none",
    removeTrigger: false,
    profile: null,
    model: fresh?.model ?? null,
    effort: fresh?.effort ?? null,
    limits: limitTexts(limits),
    soft: false,
    wantSandbox: true,
    domains: [],
    hostText: "",
    trial: true,
    tidy: clone(TIDY_DEFAULT),
    approver: null,
  };
}

/** The routine's name: his, or one from the task. */
export const draftName = (d: EditorDraft): string =>
  d.named && d.name.trim() ? d.name.trim() : suggestName(d.task);

/** Whether a new routine's keeper builds it: it gets a trigger, which a reminder cannot have. */
export const byKeeper = (d: EditorDraft): boolean =>
  d.mode === "new" &&
  d.wantTrigger &&
  d.schedule.kind !== "once" &&
  d.schedule.kind !== "none";

/** The trigger that a save leaves the routine with. */
const triggerAfter = (d: EditorDraft): TriggerState =>
  d.mode === "new"
    ? byKeeper(d)
      ? "on"
      : "none"
    : d.removeTrigger
      ? "none"
      : d.triggerState;

/** Whether a due time is a check of the trigger, which the runs a day do not hold back, rather than a run. */
export const checks = (d: EditorDraft): boolean => triggerAfter(d) === "on";

/**
 * Whether the runs get the sandbox: his wish, where the routine can have
 * it. A keeper's routine runs on Claude Code until he picks its profile,
 * and only Claude Code has a sandbox (D13), so a run on another harness
 * starts outside it, and one back on Claude Code goes back in.
 */
export const effectiveSandbox = (d: EditorDraft, profiles: Profiles): boolean =>
  d.wantSandbox && (byKeeper(d) || harnessOf(d.profile, profiles) === "claude");

/** Whether the access row takes hosts: in the sandbox, and not for a keeper, which adds the hosts that its trigger needs. */
export const takesHosts = (d: EditorDraft): boolean =>
  d.wantSandbox && !byKeeper(d);

/**
 * Sets the runs' profile. A profile on another harness takes its own model
 * and effort, and the lean Claude Code one routines.new's.
 */
export function setProfile(
  d: EditorDraft,
  profile: string | null,
  profiles: Profiles,
  fresh: Fresh | null,
): void {
  const moved = harnessOf(profile, profiles) !== harnessOf(d.profile, profiles);
  d.profile = profile;
  if (moved) {
    const lean = profile === null || profile === "routine";
    d.model = lean ? (fresh?.model ?? null) : null;
    d.effort = lean ? (fresh?.effort ?? null) : null;
  }
}

// ---------------------------------------------------------------------------
// Hosts

/** A host as SANDBOX.yaml takes it: the name alone, without the address's scheme and path, in lower case. */
const plainHost = (text: string): string =>
  text
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .toLowerCase();

/** The hosts in typed text, with spaces or commas between them, and the words that are no host name. */
function readHosts(text: string): { hosts: string[]; bad: string[] } {
  const hosts: string[] = [];
  const bad: string[] = [];
  for (const word of text.split(/[\s,]+/).filter(Boolean)) {
    const host = plainHost(word);
    if (HOST_NAME.test(host)) hosts.push(host);
    else bad.push(word);
  }
  return { hosts, bad };
}

/** The hosts with those of the typed text, each once; the words that are no host name stay out. */
export function addHosts(
  domains: string[],
  text: string,
): { domains: string[]; bad: string[] } {
  const { hosts, bad } = readHosts(text);
  return { domains: [...new Set([...domains, ...hosts])], bad };
}

// ---------------------------------------------------------------------------
// Reading the draft

/** Why the draft cannot start or save, and the part of the editor that it names. */
export interface Problem {
  focus: RoutineEditFocus | "name";
  /** The field within it, as a schedule problem's or a limit's name. */
  at?: string;
  error: string;
}

/** The draft read into a routine's settings, as far as it reads, with what keeps it from reading. */
export interface Compiled {
  setup: EditorSetup;
  schedule: ScheduleSummary;
  problems: Problem[];
}

/** What compileDraft needs besides the draft. */
export interface CompileContext {
  now: Date;
  /** config.yaml's profiles, for the harness that has the sandbox. */
  profiles: Profiles;
  /** Whether the routine `name` exists on `machine`, for a new routine's name or a move. */
  exists?: (machine: string, name: string) => boolean;
  /** The connection status of `machine` (e.g. "online"), for moving an existing routine. */
  machineStatus?: (machine: string) => string | undefined;
}

/** The most characters of a new routine's task that its start takes (src/server/routines.ts). */
export const NEW_TASK_MOST = 4000;

/** The limits' fields as numbers: an empty one keeps the routine's limit, or takes routines.new; or the first that is no number above 0. */
function readLimits(
  texts: Record<RoutineLimit, string>,
  keep: RoutineForm["limits"] | null,
): { limits: RoutineForm["limits"] } | { error: string; at: RoutineLimit } {
  const limits: RoutineForm["limits"] = {};
  for (const limit of LIMITS) {
    const text = texts[limit].trim();
    const n = Number(text);
    if (text !== "" && !(Number.isFinite(n) && n > 0))
      return { error: `A limit is a number above 0, not ${text}.`, at: limit };
    const value = text === "" ? keep?.[limit] : n;
    if (value !== undefined) limits[limit] = value;
  }
  return { limits };
}

/** The workspace as typed: null for none, or why it cannot be one. */
function readWorkspace(text: string): string | null | { error: string } {
  const t = text.trim();
  if (!t || t.toLowerCase() === NO_WORKSPACE.toLowerCase()) return null;
  const problem = workspaceProblem(t);
  return problem ? { error: `The workspace: ${problem}` } : t;
}

/**
 * Reads the draft into a routine's settings. A part that does not read
 * keeps the routine's setting (`keep`), or none for a new routine, and
 * says why in `problems`, in the editor's order.
 */
export function compileDraft(
  d: EditorDraft,
  keep: EditorSetup | null,
  ctx: CompileContext,
): Compiled {
  const problems: Problem[] = [];
  const kept = keep?.form;
  const name = draftName(d);
  if (d.mode === "new") {
    const bad =
      routineNameError(name) ??
      (ctx.exists?.(d.machine, name)
        ? `${d.machine} has a routine ${name} already`
        : null);
    if (bad) problems.push({ focus: "name", error: `The name: ${bad}` });
  } else if (keep && d.machine !== keep.machine) {
    const status = ctx.machineStatus?.(d.machine);
    if (status !== undefined && status !== "online")
      problems.push({
        focus: "machine",
        error: `${d.machine} is ${status}: the move needs the machine connected.`,
      });
    else if (ctx.exists?.(d.machine, d.name))
      problems.push({
        focus: "machine",
        error: `${d.machine} has a routine ${d.name} already`,
      });
  }
  const workspace = readWorkspace(d.workspace);
  if (workspace !== null && typeof workspace === "object")
    problems.push({ focus: "workspace", error: workspace.error });
  const schedule = scheduleSummary(d.schedule, ctx.now, kept?.by ?? null);
  if (schedule.problem)
    problems.push({
      focus: schedule.problem.at === "by" ? "by" : "when",
      at: schedule.problem.at,
      error: schedule.problem.error,
    });
  // A keeper's routine leaves its limits to the keeper, which proposes
  // them: the fields that it hides do not count.
  const limits = byKeeper(d)
    ? { limits: clone(kept?.limits ?? {}) }
    : readLimits(d.limits, kept?.limits ?? null);
  if ("error" in limits)
    problems.push({ focus: "limits", at: limits.at, error: limits.error });
  // The hosts that he typed and did not add yet count, as RET would add
  // them, and a word there that is no host name is no host to drop.
  const typed = takesHosts(d) ? readHosts(d.hostText) : { hosts: [], bad: [] };
  if (typed.bad.length)
    problems.push({
      focus: "access",
      at: "host",
      error: `${typed.bad.join(", ")}: no host name, as news.ycombinator.com`,
    });
  if (!d.task.trim())
    problems.push({
      focus: "task",
      error: "Say what it should do: each run starts from this text.",
    });
  else if (d.mode === "new" && d.task.trim().length > NEW_TASK_MOST)
    problems.push({
      focus: "task",
      error: `The task has ${d.task.trim().length} characters, and a new routine takes at most ${NEW_TASK_MOST}: shorten it, and add the rest once it runs.`,
    });
  if (byKeeper(d) && !d.triggerHint.trim())
    problems.push({
      focus: "trigger",
      error:
        "Say what the trigger should watch: pick one, or write a hint for the keeper.",
    });
  const value = schedule.value ?? {
    every: kept?.every ?? null,
    cron: kept?.cron ?? [],
    by: kept?.by ?? null,
  };
  const trigger = triggerAfter(d);
  const sandbox = effectiveSandbox(d, ctx.profiles);
  if (
    d.mode === "edit" &&
    keep?.trigger === "on" &&
    trigger !== "on" &&
    schedule.value &&
    value.every === null &&
    !value.cron.length &&
    value.by === null
  )
    problems.push({
      focus: "when",
      error:
        "Without its trigger, each due time wakes a run: give it a schedule or a deadline first.",
    });
  const setup: EditorSetup = {
    machine: d.machine,
    form: {
      task: d.task,
      every: value.every,
      cron: value.cron,
      by: value.by,
      profile: d.profile,
      model: d.model,
      effort: d.effort,
      limits: "limits" in limits ? limits.limits : clone(kept?.limits ?? {}),
      sandbox,
      // A new routine outside the sandbox starts without hosts; one that
      // exists keeps them, for the way back.
      domains:
        sandbox || d.mode === "edit"
          ? [...new Set([...d.domains, ...typed.hosts])]
          : [],
      workspace:
        workspace === null || typeof workspace === "string"
          ? workspace
          : (kept?.workspace ?? null),
    },
    trial: d.trial,
    soft: d.soft,
    approver: clone(d.approver),
    tidy: clone(d.tidy),
    trigger,
  };
  return { setup, schedule, problems };
}

/** The runs a day in force: the field's, the routine's for an empty one, or for a new routine routines.new's. */
export function runsLimit(
  d: EditorDraft,
  keep: EditorSetup | null,
  fresh: Fresh | null,
): number | undefined {
  const text = d.limits["runs-per-day"].trim();
  const n = Number(text);
  if (text !== "" && Number.isFinite(n) && n > 0) return n;
  if (text !== "") return undefined;
  return (
    keep?.form.limits["runs-per-day"] ??
    (d.mode === "new" ? fresh?.runsPerDay : undefined)
  );
}

/** A schedule that is due more often than the runs a day, for a routine whose due times are runs; null otherwise. */
export function overLimit(
  d: EditorDraft,
  dueEachDay: number | null,
  keep: EditorSetup | null,
  fresh: Fresh | null,
): { n: number; limit: number } | null {
  if (checks(d) || d.schedule.kind === "once" || d.schedule.kind === "none")
    return null;
  const limit = runsLimit(d, keep, fresh);
  return dueEachDay && limit && dueEachDay > limit
    ? { n: dueEachDay, limit }
    : null;
}

/** "Allow N": the runs a day that the schedule needs. */
export function allowRuns(d: EditorDraft, n: number): void {
  d.limits["runs-per-day"] = String(n);
}

// ---------------------------------------------------------------------------
// Comparing settings

/** The editor's sections, in its order, each a row with a dirty mark. */
const SECTIONS = [
  "machine",
  "workspace",
  "when",
  "trigger",
  "runs-on",
  "limits",
  "limits-mode",
  "access",
  "trial",
  "memory",
  "approver",
  "task",
] as const;
export type DiffSection = (typeof SECTIONS)[number];

/** The sections whose settings differ, in the editor's order. */
export function diffSections(
  before: EditorSetup,
  after: EditorSetup,
): DiffSection[] {
  const a = before.form;
  const b = after.form;
  const differs: Record<DiffSection, boolean> = {
    machine: before.machine !== after.machine,
    workspace: a.workspace !== b.workspace,
    when: a.every !== b.every || !same(a.cron, b.cron) || a.by !== b.by,
    trigger: before.trigger !== after.trigger,
    "runs-on":
      a.profile !== b.profile || a.model !== b.model || a.effort !== b.effort,
    limits: Object.keys(formDelta(a, b)).includes("limits"),
    "limits-mode": before.soft !== after.soft,
    access: a.sandbox !== b.sandbox || !same(a.domains, b.domains),
    trial: before.trial !== after.trial,
    memory: !same(before.tidy, after.tidy),
    approver: !same(before.approver, after.approver),
    task: a.task.trim() !== b.task.trim(),
  };
  return SECTIONS.filter((s) => differs[s]);
}

const tidyWords = (tidy: TidySetting) =>
  `${tidySchedule(tidy.schedule)}, ${tidy.mode === "auto" ? "lands by itself" : "waits for your Apply"}`;

const approverWords = (a: ModelEffort | null) =>
  a ? `${a.model} · ${a.effort}` : "the machine's";

/** What changed, as a few words each, such as "schedule 1h → 1d", for the footer, the echo, and the commit. */
export function changeWords(before: EditorSetup, after: EditorSetup): string[] {
  const words = formChanges(before.form, after.form);
  if (before.machine !== after.machine)
    words.unshift(`machine ${before.machine} → ${after.machine}`);
  if (before.trigger !== after.trigger)
    words.push(
      after.trigger === "none"
        ? "trigger removed"
        : `trigger ${before.trigger} → ${after.trigger}`,
    );
  if (before.trial !== after.trial)
    words.push(
      `trial ${before.trial ? "on" : "off"} → ${after.trial ? "on" : "off"}`,
    );
  if (before.soft !== after.soft)
    words.push(
      `limits ${before.soft ? "soft" : "hard"} → ${after.soft ? "soft" : "hard"}`,
    );
  if (!same(before.approver, after.approver))
    words.push(
      `approver ${approverWords(before.approver)} → ${approverWords(after.approver)}`,
    );
  if (!same(before.tidy, after.tidy))
    words.push(`memory: ${tidyWords(before.tidy)} → ${tidyWords(after.tidy)}`);
  return words;
}

/** His `now` where it differs from `was`, else `then`: one setting of a draft over the routine's settings now. */
const onTop = <T>(now: T, was: T, then: T): T =>
  clone(same(now, was) ? then : now);

/**
 * Puts his changes in `d` on top of `next`, the routine's settings now,
 * where `prev` is what the draft started from, as after a save of an older
 * draft, a switch on the routine's page, or a run that wrote ROUTINE.md.
 * Each setting moves whole: the cadence (every or cron) apart from the
 * deadline, the profile with its model and effort, and each limit. A part
 * that does not read counts as changed, so what he typed stays.
 */
export function rebaseDraft(
  d: EditorDraft,
  prev: EditorSetup,
  next: EditorSetup,
  now: Date,
): EditorDraft {
  const fresh = draftOfSetup(next, d.machine, d.name);
  const p = prev.form;
  const n = next.form;
  const out = clone(d);
  out.machine = onTop(d.machine, prev.machine, next.machine);
  if (d.task.trim() === p.task.trim()) out.task = n.task;
  out.schedule = rebaseSchedule(d.schedule, prev, fresh.schedule, now);
  const runsOn = (x: { profile: unknown; model: unknown; effort: unknown }) => [
    x.profile,
    x.model,
    x.effort,
  ];
  if (same(runsOn(d), runsOn(p))) {
    out.profile = n.profile;
    out.model = n.model;
    out.effort = n.effort;
  }
  if (d.workspace.trim() === (p.workspace ?? ""))
    out.workspace = fresh.workspace;
  const prevLimits = limitTexts(p.limits);
  for (const limit of LIMITS)
    if (d.limits[limit].trim() === prevLimits[limit])
      out.limits[limit] = fresh.limits[limit];
  out.soft = onTop(d.soft, prev.soft, next.soft);
  out.trial = onTop(d.trial, prev.trial, next.trial);
  out.approver = onTop(d.approver, prev.approver, next.approver);
  out.tidy = {
    mode: onTop(d.tidy.mode, prev.tidy.mode, next.tidy.mode),
    schedule: onTop(d.tidy.schedule, prev.tidy.schedule, next.tidy.schedule),
  };
  out.wantSandbox = onTop(d.wantSandbox, p.sandbox, n.sandbox);
  out.domains = onTop(d.domains, p.domains, n.domains);
  out.triggerState = onTop(d.triggerState, prev.trigger, next.trigger);
  // A trigger that went leaves nothing of it to switch or remove.
  if (next.trigger === "none") {
    out.triggerState = "none";
    out.removeTrigger = false;
  }
  return out;
}

const repeats = (kind: ScheduleEdit["kind"]) =>
  kind !== "once" && kind !== "none";

/**
 * The schedule part of rebaseDraft: the cadence and the deadline each move
 * whole. Each reads apart, so that a half-typed deadline never holds back
 * the routine's new cadence, nor a half-typed cadence its new deadline.
 */
function rebaseSchedule(
  s: ScheduleEdit,
  prev: EditorSetup,
  next: ScheduleEdit,
  now: Date,
): ScheduleEdit {
  const p = prev.form;
  const cadence = repeats(s.kind)
    ? compileSchedule({ ...s, hasBy: false }, now, null)
    : { value: { every: null, cron: [], by: null } };
  const sameCadence =
    "value" in cadence &&
    cadence.value.every === p.every &&
    same(cadence.value.cron, p.cron);
  const wantBy = s.kind === "once" || (repeats(s.kind) && s.hasBy);
  const by = wantBy ? readBy(s.byText, now, p.by) : { by: null };
  const sameBy = "by" in by && by.by === p.by;
  if (sameCadence && sameBy) return clone(next);
  if (sameCadence)
    // His deadline on the routine's cadence now.
    return {
      ...clone(next),
      kind: repeats(next.kind) ? next.kind : wantBy ? "once" : "none",
      hasBy: repeats(next.kind) ? wantBy : false,
      byText: wantBy ? s.byText : "",
    };
  // His cadence with the routine's deadline now, where a once routine's
  // time is a deadline too.
  if (sameBy && repeats(s.kind))
    return {
      ...clone(s),
      hasBy: next.hasBy || next.kind === "once",
      byText: next.byText,
    };
  if (sameBy && s.kind === "once" && (next.hasBy || next.kind === "once"))
    return { ...clone(s), byText: next.byText };
  return clone(s);
}

// ---------------------------------------------------------------------------
// What a save and a start send

/** One request of a save: an action of the routine and its body (src/server/routines.ts). */
export type EditStep =
  | { action: "move"; body: { to: string } }
  | { action: "set"; body: { change: RoutineChange } }
  | { action: "trigger"; body: TriggerChange }
  | { action: "trial"; body: { on: boolean } }
  | { action: "limits"; body: { soft: boolean } }
  | {
      action: "approver";
      body: ModelEffort | { model: null; effort: null };
    }
  | { action: "memory"; body: Partial<TidySetting> };

/**
 * The requests that make `after` of `before`, in a safe order. A move to
 * another machine goes first so a target's refusal leaves the source
 * untouched, and every change after it goes to the new machine. A trigger
 * that turns on goes before `set`: its due times are checks then, which
 * the runs a day do not hold back, so the machine takes a denser schedule
 * after it. A trigger that turns off or goes goes after `set`, which can
 * raise the runs a day or thin the schedule that the machine then checks
 * against them; when the runs a day are the only change, they go with the
 * trigger in one act. The record's switches follow.
 */
export function buildEditPlan(
  before: EditorSetup,
  after: EditorSetup,
): EditStep[] {
  const steps: EditStep[] = [];
  if (before.machine !== after.machine)
    steps.push({ action: "move", body: { to: after.machine } });
  const change = formDelta(before.form, after.form);
  const trigger: TriggerChange["do"] | null =
    before.trigger === after.trigger
      ? null
      : after.trigger === "none"
        ? "remove"
        : after.trigger;
  if (trigger === "on")
    steps.push({ action: "trigger", body: { do: "on", runsPerDay: null } });
  const runs = change.limits?.["runs-per-day"];
  const onlyRuns =
    Object.keys(change).length === 1 &&
    Object.keys(change.limits ?? {}).length === 1 &&
    runs !== undefined &&
    Number.isInteger(runs);
  if (trigger !== null && trigger !== "on" && onlyRuns)
    steps.push({
      action: "trigger",
      body: { do: trigger, runsPerDay: runs ?? null },
    });
  else {
    if (Object.keys(change).length)
      steps.push({ action: "set", body: { change } });
    if (trigger !== null && trigger !== "on")
      steps.push({
        action: "trigger",
        body: { do: trigger, runsPerDay: null },
      });
  }
  if (before.trial !== after.trial)
    steps.push({ action: "trial", body: { on: after.trial } });
  if (before.soft !== after.soft)
    steps.push({ action: "limits", body: { soft: after.soft } });
  if (!same(before.approver, after.approver))
    steps.push({
      action: "approver",
      body: clone(after.approver) ?? { model: null, effort: null },
    });
  const memory: Partial<TidySetting> = {
    ...(before.tidy.mode !== after.tidy.mode && { mode: after.tidy.mode }),
    ...(!same(before.tidy.schedule, after.tidy.schedule) && {
      schedule: clone(after.tidy.schedule),
    }),
  };
  if (Object.keys(memory).length)
    steps.push({ action: "memory", body: memory });
  return steps;
}

/** What the trigger should watch, for the keeper: a picked kind with its words, or his own hint. */
export function triggerHintText(hint: string): string {
  const t = hint.trim();
  const kind = WATCHES.find(([k]) => k.toLowerCase() === t.toLowerCase());
  return kind ? `${kind[0]}: ${kind[1]}` : t;
}

/** A new routine's start: its name and machine, the body of POST …/start, and what goes to the routine once it is on. */
export interface CreatePlan {
  name: string;
  machine: string;
  /** Whether a keeper builds it, whose conversation then shows. */
  keeper: boolean;
  start: Record<string, unknown>;
  /** The body of POST …/memory, for a tidy that is not the default. */
  memory: TidySetting | null;
  /** The body of POST …/limits, for soft limits: a new routine starts hard. */
  soft: { soft: true } | null;
}

/**
 * The requests that start the new routine (D69, D83): with a trigger, the
 * keeper's start with the task, the hint, the schedule as how often the
 * trigger looks, and the sandbox, which the keeper fills; without one, the
 * whole routine, which turns on at once. Or the first problem.
 */
export function buildCreatePayload(
  d: EditorDraft,
  ctx: CompileContext,
): { plan: CreatePlan } | { problem: Problem } {
  const { setup, schedule, problems } = compileDraft(d, null, ctx);
  const [problem] = problems;
  if (problem) return { problem };
  const f = setup.form;
  const value = schedule.value ?? { every: null, cron: [], by: null };
  const text = scheduleText(value);
  const task = f.task.trim();
  const keeper = byKeeper(d);
  const start: Record<string, unknown> = keeper
    ? {
        sandbox: d.wantSandbox,
        task,
        workspace: f.workspace,
        trigger: triggerHintText(d.triggerHint),
        schedule: text,
        by: value.by,
      }
    : {
        sandbox: f.sandbox,
        task,
        workspace: f.workspace,
        schedule: text || null,
        by: value.by,
        domains: f.domains,
        trial: setup.trial,
        profile: f.profile,
        model: f.model,
        effort: f.effort,
        limits: f.limits,
      };
  return {
    plan: {
      name: draftName(d),
      machine: d.machine,
      keeper,
      start,
      memory: keeper || same(setup.tidy, TIDY_DEFAULT) ? null : setup.tidy,
      soft: !keeper && setup.soft ? { soft: true } : null,
    },
  };
}

// ---------------------------------------------------------------------------
// The YAML preview

/** A line of the preview: a file's heading, a line as it stays, or one that a save adds or drops. */
export interface YamlLine {
  text: string;
  kind: "header" | "plain" | "add" | "del";
}

/** A text as a YAML value: plain where YAML reads it back so, else quoted. */
const yamlText = (text: string) =>
  /^[\w.@/+-][\w .@/+-]*$/.test(text) && !/\s$/.test(text)
    ? text
    : JSON.stringify(text);

/** The lines of a schedule in ROUTINE.md: one cron line inline, more as a list. */
function scheduleYaml(v: ScheduleValue): string[] {
  if (v.every !== null) return [`every: ${v.every}`];
  if (v.cron.length === 1) return [`cron: ${JSON.stringify(v.cron[0])}`];
  if (v.cron.length)
    return ["cron:", ...v.cron.map((l) => `  - ${JSON.stringify(l)}`)];
  return [];
}

const runYaml = (f: RoutineForm): string[] => [
  ...(f.profile ? [`  profile: ${f.profile}`] : []),
  ...(f.model ? [`  model: ${f.model}`] : []),
  ...(f.effort ? [`  effort: ${f.effort}`] : []),
  ...(f.limits["max-minutes"] !== undefined
    ? [`  max-minutes: ${f.limits["max-minutes"]}`]
    : []),
];

const budgetYaml = (f: RoutineForm): string[] =>
  (["runs-per-day", "dollars-per-week", "dollars-per-run"] as const)
    .filter((limit) => f.limits[limit] !== undefined)
    .map((limit) => `  ${limit}: ${f.limits[limit]}`);

const tidyYaml = (t: TidySetting) =>
  `memory: ${t.schedule === "manual" ? "manual" : "every" in t.schedule ? `every ${t.schedule.every}` : t.schedule.cron.join("; ")}, ${t.mode}`;

/**
 * `was` and `now` as a diff: the lines that both have, in their order,
 * stay, and the others go or come around them (a longest common
 * subsequence, which a few lines make cheap).
 */
function diffLines(was: string[], now: string[]): YamlLine[] {
  // at(i, j): how many lines was[i..] and now[j..] share, in order.
  const width = now.length + 1;
  const common = new Array<number>((was.length + 1) * width).fill(0);
  const at = (i: number, j: number) => common[i * width + j] ?? 0;
  for (let i = was.length - 1; i >= 0; i--)
    for (let j = now.length - 1; j >= 0; j--)
      common[i * width + j] =
        was[i] === now[j]
          ? at(i + 1, j + 1) + 1
          : Math.max(at(i + 1, j), at(i, j + 1));
  const out: YamlLine[] = [];
  let i = 0;
  let j = 0;
  while (i < was.length || j < now.length) {
    const gone = was[i];
    const come = now[j];
    if (gone !== undefined && gone === come) {
      out.push({ text: gone, kind: "plain" });
      i++;
      j++;
    } else if (
      gone !== undefined &&
      (come === undefined || at(i + 1, j) >= at(i, j + 1))
    ) {
      out.push({ text: gone, kind: "del" });
      i++;
    } else {
      out.push({ text: come ?? "", kind: "add" });
      j++;
    }
  }
  return out;
}

/**
 * The files and switches that the draft writes, as YAML: ROUTINE.md's
 * settings, SANDBOX.yaml's entry, and ama's record of the routine. Against
 * `before`, a line that changes shows as the line it drops and the one it
 * adds, and a line that stays as it is; a new routine's lines all show as
 * they are.
 */
export function buildYamlPreview(
  d: EditorDraft,
  before: EditorSetup | null,
  ctx: CompileContext,
): YamlLine[] {
  const { setup, schedule } = compileDraft(d, before, ctx);
  const f = setup.form;
  const b = before?.form ?? null;
  const out: YamlLine[] = [];
  const header = (text: string) => out.push({ text, kind: "header" });
  const plain = (text: string) => out.push({ text, kind: "plain" });
  /** A setting's lines, as they stay, or as a change. */
  const lines = (now: string[], was: string[] | null) => {
    if (was === null) for (const text of now) plain(text);
    else out.push(...diffLines(was, now));
  };
  /** A block, as run:, whose heading comes and goes with its lines. */
  const block = (head: string, now: string[], was: string[] | null) => {
    const headed = (body: string[]) => (body.length ? [head, ...body] : []);
    lines(headed(now), was && headed(was));
  };
  const name = draftName(d);
  if (before && d.machine !== before.machine) {
    header("# move");
    out.push({ text: `machine: ${before.machine}`, kind: "del" });
    out.push({ text: `machine: ${d.machine}`, kind: "add" });
    plain("");
  }
  header(`# ROUTINE.md · ${d.machine}/${name}`);
  plain("---");
  const wsLine = (w: string | null) =>
    w === null ? [] : [`workspace: ${yamlText(w)}`];
  lines(wsLine(f.workspace), b && wsLine(b.workspace));
  if (schedule.problem)
    header(`# the schedule does not read yet: ${schedule.problem.error}`);
  const byLines = (by: string | null) =>
    by === null ? [] : ["once: true", `by: ${JSON.stringify(by)}`];
  lines(scheduleYaml(f), b && scheduleYaml(b));
  lines(byLines(f.by), b && byLines(b.by));
  if (byKeeper(d))
    header(
      "# the keeper writes the trigger, and proposes the runs and the limits",
    );
  else {
    block("run:", runYaml(f), b && runYaml(b));
    block("budget:", budgetYaml(f), b && budgetYaml(b));
  }
  plain("---");
  plain("");
  header(`# SANDBOX.yaml · ${name}`);
  const sandboxLines = (form: RoutineForm) => [
    `sandbox: ${form.sandbox ? "on" : "off"}`,
    ...(form.domains.length
      ? ["domains:", ...form.domains.map((h) => `  - ${h}`)]
      : []),
  ];
  if (byKeeper(d))
    lines(
      [
        `sandbox: ${d.wantSandbox ? "on" : "off"}`,
        "# the keeper adds the hosts that its trigger needs",
      ],
      null,
    );
  else lines(sandboxLines(f), b && sandboxLines(b));
  plain("");
  header("# ama's record of it");
  const trigger = (s: EditorSetup) => [`trigger: ${s.trigger}`];
  lines(trigger(setup), before && trigger(before));
  if (!byKeeper(d)) {
    const switches = (s: EditorSetup) => [
      `trial: ${s.trial ? "on" : "off"}`,
      `limits: ${s.soft ? "soft" : "hard"}`,
      tidyYaml(s.tidy),
      `approver: ${s.approver ? `${s.approver.model} · ${s.approver.effort}` : "the machine's"}`,
    ];
    const now = switches(setup);
    const was = before && switches(before);
    for (const [i, line] of now.entries()) lines([line], was && [was[i] ?? ""]);
  }
  return out;
}
