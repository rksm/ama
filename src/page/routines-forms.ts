// Starting and changing a routine (ROUTINES.org, "The pages"); its rename,
// move, removal, allowed commands, and corrections are palette prompts
// (routines-prompts.ts):
//
// - "Start routine" (the palette's routine-start, c on the Ledger) is a
//   short run of questions in the question box (routine-ask.ts), each with
//   a default, so RET walks the quick path: the task, the name and the
//   machine, how it repeats, whether it gets a trigger, when, what its
//   runs use, its limits, what they reach, and a review of the whole
//   routine before it starts. ama makes a routine from a schedule or a
//   deadline and the task, and turns it on without a keeper (D69). With a
//   trigger (D83), the server makes the routine with its schedule and
//   starts its keeper, who gets the task and what the trigger should watch,
//   builds the trigger, and proposes the runs and the limits; its
//   conversation then shows. Leaving keeps the answers, and routine-start
//   brings them back.
// - "Change routine" (e on a routine) lists its settings with their values;
//   picking one asks its question, and RET comes back to the list, which
//   then offers to save what changed. Save sends only that: `ama routine
//   set` for ROUTINE.md and SANDBOX.yaml, and the actions of the switches
//   that its record holds (trial, soft limits, approver, and the tidy of
//   memory.md, D75), so a setting that he left alone keeps its line.
// Every answer that waits says why in the box, which stays open with what
// he typed; a constraint, such as a schedule due more often than the runs
// a day, shows where it holds with the way past it.

import type { ApproverModels } from "../server/models.ts";
import type { RoutinesJson } from "../server/routines.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  formChanges,
  formDelta,
  HOST_NAME,
  LEAN_PROFILES,
  type ModelEffort,
  NO_WORKSPACE,
  ROUTINE_LIMITS,
  type RoutineForm,
  type RoutineLimit,
  type RoutineView,
  routineAddress,
  routineKey,
  routineNameError,
  scheduleText,
  TIDY_DEFAULT,
  type TidySetting,
  workspaceOf,
  workspaceProblem,
} from "../view/routines.ts";
import { conversationAddress } from "../view/view.ts";
import { getJson, postJson } from "./agent-panel.ts";
import { esc } from "./html.ts";
import { echo } from "./keyboard.ts";
import { matchesWords } from "./keys.ts";
import {
  ask,
  askAgain,
  askOpen,
  askSay,
  askType,
  type Choice,
  closeAsk,
  type Flow,
  type Question,
  type TrailStep,
} from "./routine-ask.ts";
import { tidyNow } from "./routines-actions.ts";
import { clock, tidyOf, tidySchedule, triggerOf } from "./routines-text.ts";
import { scheduleBuilder } from "./schedule-builder.ts";
import {
  dueTimes,
  perDay,
  readDeadline,
  readSchedule,
  SCHEDULE_PRESETS,
  type ScheduleValue,
  scheduleWords,
} from "./schedule-rules.ts";
import { apply, store } from "./store.ts";

// ---------------------------------------------------------------------------
// A routine's settings, as the questions hold them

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

/** The harness of a run's profile, null for the routines' own lean one (D21): a profile of config.yaml goes over a lean one of its name, as on the machine. */
const harnessOf = (profile: string | null): string =>
  store.config?.profiles[profile ?? "routine"]?.harness ??
  (Object.hasOwn(LEAN_PROFILES, profile ?? "routine")
    ? LEAN_PROFILES[(profile ?? "routine") as keyof typeof LEAN_PROFILES]
    : "claude");

/** A routine's settings that Start sets and Change changes: its ROUTINE.md and SANDBOX.yaml, and the switches that its record holds. */
interface Setup {
  form: RoutineForm;
  trial: boolean;
  soft: boolean;
  /** Its own approver of its script changes, or null for its machine's (P25). */
  approver: ModelEffort | null;
  tidy: TidySetting;
}

/** What a run uses: the profile (null for the lean Claude Code one), the model, and the effort (null for the profile's or the model's own). */
type RunsOn = Pick<RoutineForm, "profile" | "model" | "effort">;

/** What a step's question reads and writes: the answers of a start, or a change. */
interface Answers {
  setup: Setup;
  /** The routine's settings before the change, which its questions offer to keep; null for a new routine. */
  keep: Setup | null;
  machine: string;
  /** Whether a trigger makes its events: a due time is a check then, which the runs a day do not hold back. */
  checks: boolean;
  /** What he typed in each question, kept when he leaves. */
  typed: Record<string, string>;
  /** The limits' fields as he typed them. */
  limits: Record<RoutineLimit, string>;
  /** The schedule that he built in the segments and did not take yet, which the "When" question offers. */
  built: ScheduleValue | null;
  /** While the segments show: their RET, which takes what they build, or says why not and gives false. C-c C-c takes it first. */
  segments: (() => boolean) | null;
  /** Whether he wants the sandbox: his answer in Access, or the routine's. The form has it where its runs can have one (fitSandbox). */
  sandbox: boolean;
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const clone = <T>(value: T): T => structuredClone(value);
const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

const limitTexts = (form: RoutineForm) =>
  Object.fromEntries(
    Object.keys(ROUTINE_LIMITS).map((limit) => [
      limit,
      String(form.limits[limit as RoutineLimit] ?? ""),
    ]),
  ) as Record<RoutineLimit, string>;

const scheduleOfForm = (form: RoutineForm): ScheduleValue | null =>
  form.every || form.cron.length
    ? { every: form.every, cron: form.cron, by: form.by }
    : null;

/** A routine's schedule, or a once routine's deadline alone. */
const whenOfForm = (form: RoutineForm): ScheduleValue | null =>
  scheduleOfForm(form) ??
  (form.by ? { every: null, cron: [], by: form.by } : null);

/** What a schedule writes into ROUTINE.md. */
const writes = (value: ScheduleValue) =>
  [
    value.every
      ? `every: ${value.every}`
      : value.cron.length
        ? `cron: ${value.cron.join("; ")}`
        : "",
    value.by ? `by: ${value.by}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

/** A routine's schedule and deadline in words. */
const whenWords = (form: RoutineForm): string =>
  scheduleWords({ every: form.every, cron: form.cron, by: form.by }) ||
  "no schedule";

const runsOnWords = (r: RunsOn) =>
  [
    profileLabel(r.profile ?? "routine"),
    r.model ?? "its own model",
    r.effort ?? "its own effort",
  ].join(" · ");

function limitsWords(form: RoutineForm): string {
  const n = (limit: RoutineLimit) => String(form.limits[limit] ?? "–");
  return `${n("runs-per-day")} runs a day · $${n("dollars-per-week")} a week · $${n("dollars-per-run")} a run · ${n("max-minutes")} min a run`;
}

function accessWords(form: RoutineForm): string {
  if (!form.sandbox) return "outside the sandbox, with all your rights";
  return form.domains.length
    ? `in the sandbox, reaching ${form.domains.join(", ")}`
    : "in the sandbox, no hosts";
}

const tidyWords = (tidy: TidySetting) =>
  `tidies ${tidySchedule(tidy.schedule)}, ${tidy.mode === "auto" ? "lands by itself" : "waits for your Apply"}`;

/** The keeper that a new routine's start gives it: routines.new of the dashboard's config.yaml, which the machine's may differ from. */
function keeperWords(): string {
  const k = store.config?.routines.keeper;
  return [k?.profile ?? "claude", k?.model, k?.effort]
    .filter(Boolean)
    .join(" · ");
}

/** The settings that Change lists, each with its question's step; "by" is the deadline, which comes after "when". */
export type ChangeStep =
  | "task"
  | "when"
  | "by"
  | "runs-on"
  | "workspace"
  | "limits"
  | "access"
  | "trial"
  | "limits-mode"
  | "approver"
  | "memory";

const SETTINGS: {
  step: ChangeStep;
  name: string;
  words(s: Setup, view?: RoutineView): string;
  /** Its words in the trail. */
  short(s: Setup): string;
  differs(a: Setup, b: Setup): boolean;
}[] = [
  {
    step: "task",
    name: "task",
    words: (s) => s.form.task.trim().split("\n")[0]?.slice(0, 200) ?? "",
    short: () => "",
    differs: (a, b) => a.form.task.trim() !== b.form.task.trim(),
  },
  {
    step: "when",
    name: "when",
    words: (s) => whenWords(s.form),
    short: (s) => whenWords(s.form),
    differs: (a, b) =>
      a.form.every !== b.form.every ||
      !same(a.form.cron, b.form.cron) ||
      a.form.by !== b.form.by,
  },
  {
    step: "runs-on",
    name: "runs on",
    words: (s) => runsOnWords(s.form),
    short: (s) => runsOnWords(s.form),
    differs: (a, b) =>
      a.form.profile !== b.form.profile ||
      a.form.model !== b.form.model ||
      a.form.effort !== b.form.effort,
  },
  {
    step: "workspace",
    name: "workspace",
    words: (s) => s.form.workspace ?? NO_WORKSPACE,
    short: (s) => s.form.workspace ?? "none",
    differs: (a, b) => a.form.workspace !== b.form.workspace,
  },
  {
    step: "limits",
    name: "limits",
    words: (s) => limitsWords(s.form),
    short: (s) =>
      `${s.form.limits["runs-per-day"] ?? "–"}/day $${s.form.limits["dollars-per-week"] ?? "–"}/week`,
    differs: (a, b) => !same(a.form.limits, b.form.limits),
  },
  {
    step: "limits-mode",
    name: "soft or hard",
    words: (s) =>
      s.soft
        ? "soft: past a limit it warns and goes on"
        : "hard: a limit holds the routine",
    short: (s) => (s.soft ? "soft" : "hard"),
    differs: (a, b) => a.soft !== b.soft,
  },
  {
    step: "access",
    name: "access",
    words: (s) => accessWords(s.form),
    short: (s) =>
      !s.form.sandbox
        ? "outside"
        : s.form.domains.length
          ? `sandbox, ${plural(s.form.domains.length, "host")}`
          : "sandbox",
    differs: (a, b) =>
      a.form.sandbox !== b.form.sandbox ||
      !same(a.form.domains, b.form.domains),
  },
  {
    step: "trial",
    name: "trial",
    words: (s) =>
      s.trial
        ? "on: quiet runs show in the log book too"
        : "off: quiet runs stay out of the log book",
    short: (s) => (s.trial ? "on" : "off"),
    differs: (a, b) => a.trial !== b.trial,
  },
  {
    step: "approver",
    name: "approver",
    words: (s, view) =>
      s.approver
        ? `${s.approver.model} · ${s.approver.effort}`
        : view?.approver && !view.approver.own
          ? `the machine's: ${view.approver.model} · ${view.approver.effort}`
          : "the machine's",
    short: (s) => (s.approver ? s.approver.model : "the machine's"),
    differs: (a, b) => !same(a.approver, b.approver),
  },
  {
    step: "memory",
    name: "memory",
    words: (s) => tidyWords(s.tidy),
    short: (s) =>
      `${tidySchedule(s.tidy.schedule).replace(/^every /, "")}, ${s.tidy.mode}`,
    differs: (a, b) => !same(a.tidy, b.tidy),
  },
];

/** What changed, as a few words each, such as "schedule 1h → 1d", for the list's Save and the echo. */
function changeWords(before: Setup, after: Setup): string[] {
  const words = formChanges(before.form, after.form);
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
      `approver ${before.approver?.model ?? "the machine's"} → ${after.approver ? `${after.approver.model} · ${after.approver.effort}` : "the machine's"}`,
    );
  if (!same(before.tidy, after.tidy))
    words.push(`memory: ${tidyWords(before.tidy)} → ${tidyWords(after.tidy)}`);
  return words;
}

/** The runs a day in force: the form's, or for a new routine without one, the routines.new that its machine then gives it. */
const runsLimit = (a: Answers): number | undefined =>
  a.setup.form.limits["runs-per-day"] ??
  (a.keep ? undefined : store.config?.routines.fresh.runsPerDay);

/** A schedule that is due more often than the runs a day, for a routine whose due times are runs. */
function overLimit(
  a: Answers,
  value = scheduleOfForm(a.setup.form),
): { n: number; limit: number } | null {
  const n = value && perDay(value);
  const limit = runsLimit(a);
  return !a.checks && n && limit && n > limit ? { n, limit } : null;
}

/**
 * Puts his answer about the sandbox into the form where the routine can
 * have one: a keeper's routine runs on Claude Code until he picks its
 * profile, and only Claude Code has a sandbox (D13), so a run on another
 * harness starts outside it, and a run back on Claude Code goes back in.
 */
function fitSandbox(a: Answers, keeper: boolean): void {
  const form = a.setup.form;
  form.sandbox = a.sandbox && (keeper || harnessOf(form.profile) === "claude");
}

/** "Allow N": the runs a day that the schedule needs. */
function allowRuns(a: Answers, n: number): void {
  a.setup.form.limits["runs-per-day"] = n;
  a.limits["runs-per-day"] = String(n);
}

// ---------------------------------------------------------------------------
// The machines' models

/** The models of each machine by harness, with their efforts, as far as it listed them. The questions work without them. */
const models = new Map<string, ApproverModels>();
const asked = new Set<string>();

/** The machine's models; the first call asks the machine, and the box shows them once they come. */
function modelsOf(machine: string): ApproverModels {
  if (!asked.has(machine)) {
    asked.add(machine);
    void getJson<ApproverModels>(
      `/api/routines/${encodeURIComponent(machine)}/models`,
    )
      .then((answer) => {
        models.set(machine, answer);
        askAgain();
      })
      .catch(() => asked.delete(machine));
  }
  return models.get(machine) ?? [];
}

// ---------------------------------------------------------------------------
// The questions of the steps, which Start and Change share

/** How a step's question goes on: the flow, its answers, and where an answer leads. */
interface Asking {
  flow: Flow;
  answers: Answers;
  /** After an answer: the next question, or Change's list. */
  done(): void;
  /** The step's question again, as after the schedule's segments. */
  again(): void;
  /** C-g and ESC in a step of Change: back to its list. */
  back?: () => void;
  /** The keys that the box names, after a step's own. */
  hints: [string, string][];
}

/** A question of a step, with the flow's ways back and its keys. */
const question = (
  k: Asking,
  q: Omit<Question, "hints">,
  own: [string, string][] = [],
): Question => ({
  back: k.back,
  ...q,
  hints: [...own, ...k.hints],
});

function taskQuestion(k: Asking, onTyped?: () => void): Question {
  const { setup } = k.answers;
  return question(
    k,
    {
      id: "task",
      prompt: "What should it do?",
      sub: "As you would ask an agent: each run starts from this text.",
      field: "text",
      text: setup.form.task,
      typed: (text) => {
        setup.form.task = text;
        onTyped?.();
      },
      enter: () => {
        if (!setup.form.task.trim())
          return askSay(
            "Say what it should do first: a run starts from this text.",
          );
        setup.form.task = setup.form.task.trim();
        k.done();
      },
    },
    [
      ["RET", "take"],
      ["S-RET", "new line"],
    ],
  );
}

/** The schedule in words, what it writes, its next due times, and how often a day it wakes, against the limit. */
function schedulePreview(a: Answers, value: ScheduleValue): Node {
  const now = Date.now();
  const words = scheduleWords(value);
  const box = document.createElement("div");
  const head = document.createElement("div");
  const b = document.createElement("span");
  b.className = "words";
  b.textContent = words;
  const code = document.createElement("code");
  code.textContent = writes(value);
  head.append(b, code);
  box.append(head);
  const next = dueTimes(value, new Date(now), 5);
  if (next.length) {
    const times = document.createElement("div");
    times.className = "dim";
    times.textContent = `next ${next.map((d) => clock(d.getTime(), now)).join(" · ")}`;
    box.append(times);
  }
  const n = perDay(value);
  if (n !== null) {
    const count = document.createElement("div");
    const over = overLimit(a, value);
    const limit = runsLimit(a);
    count.className = over ? "warn" : "dim";
    count.textContent = !n
      ? "not due in the next 7 days"
      : a.checks
        ? `${plural(n, "check")} a day: a run wakes only when events pass the gate`
        : over
          ? `${words} is ${n} runs a day, and the limit is ${over.limit}.`
          : `${plural(n, "run")} a day${limit ? ` · the limit is ${limit}` : ""}`;
    if (over) {
      const allow = document.createElement("button");
      allow.type = "button";
      allow.textContent = `Allow ${n}`;
      allow.addEventListener("click", () => {
        allowRuns(a, n);
        askAgain();
      });
      count.append(" ", allow);
    }
    box.append(count);
  }
  return box;
}

/** The schedule's question; `took` hears each schedule that it takes, as Start does to repeat by a deadline typed here; `sub` is the line under the prompt. */
function whenQuestion(
  k: Asking,
  prompt: string,
  took?: (value: ScheduleValue) => void,
  sub = "type 7, 7:30, 9 12 19, weekdays 7, 2h, 7am, or a cron line",
): Question {
  const a = k.answers;
  const form = a.setup.form;
  // A deadline typed here goes over the one before; a schedule without one
  // keeps it. Each choice holds what it writes, deadline and all, and its
  // detail, preview, segments, and take use that.
  const keepBy = (value: ScheduleValue): ScheduleValue => ({
    ...value,
    by: value.by ?? form.by,
  });
  const take = (value: ScheduleValue) => {
    form.every = value.every;
    form.cron = value.cron;
    form.by = value.by;
    a.built = null;
    took?.(value);
    k.done();
  };
  const build = (from: ScheduleValue) => {
    // What the segments read now: null while one does not read.
    let value: ScheduleValue | null = clone(from);
    const builder = scheduleBuilder({
      value,
      onChange: (next) => {
        value = next;
        if (next) a.built = next;
        askAgain();
      },
    });
    // RET and C-c C-c take what the segments build, and wait while one
    // does not read: its own line says why.
    const takeIt = () => {
      if (value?.every || value?.cron.length) {
        take(value);
        return true;
      }
      askSay(
        "The schedule does not read yet: the line under the segments says why.",
      );
      return false;
    };
    a.segments = takeIt;
    ask(
      k.flow,
      question(
        k,
        {
          id: "when-builder",
          prompt,
          sub: "in segments: ←/→ between them, ↑/↓ change one, 1–7 the days, + a time",
          body: builder,
          foot: () =>
            value?.every || value?.cron.length
              ? schedulePreview(a, value)
              : null,
          enter: takeIt,
          back: () => k.again(),
        },
        [
          ["RET", "take it"],
          ["ESC", "back to the choices"],
        ],
      ),
    );
  };
  const offer = (
    pre: string | undefined,
    value: ScheduleValue,
    label = scheduleWords(value),
  ): Choice => {
    const n = perDay(value);
    return {
      pre,
      label,
      detail: writes(value),
      aside: !n
        ? undefined
        : a.checks
          ? `${plural(n, "check")} a day`
          : `${n} a day`,
      preview: () => schedulePreview(a, value),
      take: () => take(value),
      // The segments build a cadence: a reminder has none.
      tab: value.every || value.cron.length ? () => build(value) : undefined,
    };
  };
  return question(
    k,
    {
      id: "when",
      prompt,
      sub,
      field: "line",
      text: a.typed.when ?? "",
      typed: (text) => {
        a.typed.when = text;
      },
      choices: (text) => {
        const out: Choice[] = [];
        const read = text.trim() ? readSchedule(text, new Date()) : null;
        if (read && "error" in read)
          out.push({
            label: read.error,
            detail:
              "What you typed stays: keep typing, or TAB on a choice builds it in segments.",
            tone: "warn",
            take: () => askSay(read.error),
          });
        if (read && "value" in read) {
          const value = keepBy(read.value);
          out.push(offer("Your reading:", value, read.words));
          const over = overLimit(a, value);
          if (over)
            out.push({
              ...offer(undefined, value),
              label: `Allow ${over.n} runs a day`,
              detail: `and take ${read.words}: the limit is ${over.limit} now`,
              aside: undefined,
              tone: "fix",
              take: () => {
                allowRuns(a, over.n);
                take(value);
              },
            });
        }
        const now = whenOfForm(form);
        const kept = a.keep && whenOfForm(a.keep.form);
        if (a.built) out.push(offer("Built:", keepBy(a.built)));
        if (now) out.push(offer("Now:", now));
        if (kept) out.push(offer("Keep:", kept));
        // Presets that the typed words name, as "weekdays"; digits are a reading.
        const words = text.replace(/[^a-z\s]/gi, " ");
        for (const preset of SCHEDULE_PRESETS)
          if (matchesWords(preset.label, words))
            out.push(offer(undefined, keepBy(preset.value), preset.label));
        // One choice per effect: the first that offers it.
        return out.filter(
          (c, i) =>
            c.tone ||
            !out.slice(0, i).some((d) => !d.tone && d.detail === c.detail),
        );
      },
      start: (choices, text) => {
        if (text.trim()) return 0;
        const now = whenOfForm(form);
        const at = choices.findIndex(
          (c) => c.detail === (now ? writes(now) : "cron: 0 9 * * *"),
        );
        return Math.max(0, at);
      },
    },
    [
      ["↑/↓", "move"],
      ["RET", "take"],
      ["TAB", "build it in segments"],
    ],
  );
}

function byQuestion(k: Asking, prompt: string, sub: string): Question {
  const a = k.answers;
  const form = a.setup.form;
  const take = (by: string | null) => () => {
    form.by = by;
    k.done();
  };
  return question(
    k,
    {
      id: "by",
      prompt,
      sub,
      field: "line",
      text: a.typed.by ?? "",
      typed: (text) => {
        a.typed.by = text;
      },
      choices: (text) => {
        const out: Choice[] = [];
        const read = text.trim() ? readDeadline(text, new Date()) : null;
        if (read && "error" in read)
          out.push({
            label: read.error,
            detail: "What you typed stays: keep typing.",
            tone: "warn",
            take: () => askSay(read.error),
          });
        if (read && "by" in read)
          out.push({
            pre: "Your reading:",
            label: read.words,
            detail: `by: ${read.by}`,
            take: take(read.by),
          });
        if (form.by)
          out.push({ pre: "Now:", label: form.by, take: take(form.by) });
        if (a.keep?.form.by && a.keep.form.by !== form.by)
          out.push({
            pre: "Keep:",
            label: a.keep.form.by,
            take: take(a.keep.form.by),
          });
        if (a.keep && form.by && scheduleOfForm(form))
          out.push({
            label: "No deadline",
            detail: "it runs on its schedule until you pause it",
            take: take(null),
          });
        return out;
      },
      enter: () =>
        askSay(
          "Give a day and a time, as fri 18:00, tomorrow 9, or 12 dec 18:00.",
        ),
    },
    [["RET", "take"]],
  );
}

/** The routines' own lean profiles first, then config.yaml's. */
const profiles = (): (string | null)[] => [
  null,
  "routine-codex",
  ...Object.keys(store.config?.profiles ?? {}).filter(
    (name) => !Object.hasOwn(LEAN_PROFILES, name),
  ),
];

const profileNote = (profile: string | null) =>
  profile === null || profile === "routine"
    ? "the routines' own: Claude Code without your instructions file, skills, plugins, hooks, and MCP servers"
    : profile === "routine-codex"
      ? "the routines' own, on Codex"
      : `your profile, on ${harnessOf(profile)}`;

/** Why a run on `r` fails: a model that only another harness lists. */
function modelWarning(r: RunsOn, lists: ApproverModels): string | null {
  const harness = harnessOf(r.profile);
  const listed = (program: string) =>
    lists
      .find((l) => l.program === program)
      ?.models.some((m) => m.id === r.model);
  if (!r.model || listed(harness)) return null;
  const theirs = lists.find((l) => listed(l.program))?.program;
  return theirs
    ? `${r.model} is a model of ${theirs}, and this profile runs ${harness}: such a run fails at its start. Pick a profile on ${theirs}, or another model.`
    : null;
}

/** The words that the field takes for `r`, which TAB puts there to edit. */
const runsOnTyping = (r: RunsOn) =>
  [
    r.profile === null || r.profile === "routine"
      ? "lean"
      : r.profile === "routine-codex"
        ? "lean codex"
        : r.profile,
    r.model,
    r.effort,
  ]
    .filter(Boolean)
    .join(" ");

/**
 * The run that typed words name, on top of `base`: a profile's name
 * ("lean", "lean codex", or one of config.yaml's), an effort that a model
 * of `lists` takes, and a model, which is the first other word; `model` is
 * that word, and `extra` the next such word, which it does not read.
 * Another harness than the base's takes its own model and effort, unless he
 * names them.
 */
function readRunsOn(
  text: string,
  base: RunsOn,
  lists: ApproverModels,
): {
  run: RunsOn;
  model: string | undefined;
  extra: string | undefined;
} | null {
  const words = text
    .toLowerCase()
    .split(/[\s·,]+/)
    .filter(Boolean);
  if (!words.length) return null;
  const own = Object.keys(store.config?.profiles ?? {});
  // The usual efforts also before the machine listed its models.
  const efforts = new Set([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    ...lists.flatMap((l) => l.models.flatMap((m) => m.efforts)),
  ]);
  const lean = words.includes("lean");
  let profile: string | null | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let extra: string | undefined;
  for (const word of words) {
    if (word === "lean" || word === "routine") profile ??= null;
    else if (word === "routine-codex") profile = "routine-codex";
    // "lean codex" and "lean claude" name the lean profile's harness.
    else if (lean && (word === "codex" || word === "claude")) continue;
    else if (own.includes(word)) profile = word;
    else if (efforts.has(word)) effort = word;
    else if (model === undefined) model = word;
    else extra ??= word;
  }
  if (lean) profile = words.includes("codex") ? "routine-codex" : null;
  const fresh = store.config?.routines.fresh;
  const next = profile === undefined ? base.profile : profile;
  const moved = harnessOf(next) !== harnessOf(base.profile);
  // The lean Claude Code profile's run takes routines.new's model and effort.
  const leanOwn = (fresh_: string | null | undefined) =>
    next === null || next === "routine" ? (fresh_ ?? null) : null;
  return {
    run: {
      profile: next,
      model: model ?? (moved ? leanOwn(fresh?.model) : base.model),
      effort: effort ?? (moved || model ? leanOwn(fresh?.effort) : base.effort),
    },
    model,
    extra,
  };
}

function runsOnQuestion(k: Asking): Question {
  const a = k.answers;
  const form = a.setup.form;
  const pick = (r: RunsOn): RunsOn => ({
    profile: r.profile,
    model: r.model,
    effort: r.effort,
  });
  return question(
    k,
    {
      id: "runs-on",
      prompt: "What should its runs use?",
      sub: "profile · model · effort; type opus high, lean codex, haiku",
      field: "line",
      text: a.typed["runs-on"] ?? "",
      typed: (text) => {
        a.typed["runs-on"] = text;
      },
      marks: true,
      choices: (text) => {
        const lists = modelsOf(a.machine);
        const fresh = store.config?.routines.fresh;
        const presets: RunsOn[] = [];
        const add = (r: RunsOn) => {
          if (!presets.some((p) => same(p, r))) presets.push(r);
        };
        add(pick(form));
        if (a.keep) add(pick(a.keep.form));
        add({
          profile: null,
          model: fresh?.model ?? null,
          effort: fresh?.effort ?? null,
        });
        for (const profile of profiles()) {
          const listed =
            lists.find((l) => l.program === harnessOf(profile))?.models ?? [];
          if (!listed.length) add({ profile, model: null, effort: null });
          for (const m of listed)
            add({ profile, model: m.id, effort: m.defaultEffort });
        }
        // Only Claude Code has a sandbox (D13): a run on another harness
        // takes the routine out of it, as the machine wants.
        const outside = (r: RunsOn) =>
          a.sandbox && harnessOf(r.profile) !== "claude";
        const choice = (
          pre: string | undefined,
          r: RunsOn,
          warning = modelWarning(r, lists),
        ): Choice => ({
          pre,
          label: runsOnWords(r),
          detail:
            warning ??
            `${profileNote(r.profile)}${outside(r) ? `; its runs leave the sandbox, which only Claude Code has` : ""}`,
          tone: warning ? "warn" : undefined,
          take: () => {
            Object.assign(form, r);
            fitSandbox(a, false);
            k.done();
          },
          tab: () => askType(runsOnTyping(r)),
        });
        const read = readRunsOn(text, form, lists);
        const named = presets.filter((r) => matchesWords(runsOnWords(r), text));
        // The machine lists the models of some harnesses only, as of
        // Claude Code and Codex.
        const known =
          read && lists.find((l) => l.program === harnessOf(read.run.profile));
        const listed =
          read?.model === undefined ||
          known?.models.some((m) => m.id === read.model) === true;
        const reading = read
          ? [
              choice(
                "Your reading:",
                read.run,
                modelWarning(read.run, lists) ??
                  (read.extra
                    ? `${read.extra} is no profile or effort, and ${read.model} is its model already: keep typing, or pick one below.`
                    : undefined) ??
                  (listed || !known
                    ? undefined
                    : `${read.model} is no model that ${a.machine} lists: a run on it may fail at its start. Keep typing, or pick one below.`),
              ),
            ]
          : [];
        const offered = (read && !named.length ? presets : named).map((r) =>
          choice(
            same(r, pick(form))
              ? "Now:"
              : a.keep && same(r, pick(a.keep.form))
                ? "Keep:"
                : undefined,
            r,
          ),
        );
        // A word that is no listed model, as "son" on the way to sonnet,
        // or no effort yet, as "med", filters the presets, which come
        // first then.
        return (listed && !read?.extra) || !named.length
          ? [...reading, ...offered]
          : [...offered, ...reading];
      },
      start: (choices, text) =>
        text.trim()
          ? 0
          : Math.max(
              0,
              choices.findIndex((c) => c.label === runsOnWords(form)),
            ),
    },
    [
      ["↑/↓", "move"],
      ["RET", "take"],
      ["TAB", "edit its words"],
    ],
  );
}

/** The routines of each workspace that the store's routines name, NO_WORKSPACE among them, by name. */
export function workspaces(): Map<string, RoutineView[]> {
  const out = new Map<string, RoutineView[]>();
  for (const view of store.routines.routines) {
    const name = workspaceOf(view);
    out.set(name, [...(out.get(name) ?? []), view]);
  }
  return out;
}

/** A workspace's routines and their machines, as "rss-digest, feed-watch · storm, agent-1". */
export const workspaceWords = (views: RoutineView[]): string =>
  `${views.map((v) => v.name).join(", ")} · ${[...new Set(views.map((v) => v.machine))].join(", ")}`;

/**
 * Which workspace groups the routine on the Ledger (D79): the workspaces by
 * name and NO_WORKSPACE last; a typed name that none has comes first as a
 * new one, and one that workspaceProblem refuses says why.
 */
/** Whether he typed the name of the routines without a workspace, in any case. */
const isNoWorkspace = (typed: string) =>
  typed.toLowerCase() === NO_WORKSPACE.toLowerCase();

function workspaceQuestion(k: Asking): Question {
  const a = k.answers;
  const form = a.setup.form;
  const set = (workspace: string | null) => () => {
    form.workspace = workspace;
    k.done();
  };
  return question(
    k,
    {
      id: "workspace",
      prompt: "Which workspace?",
      sub: "It groups the routine on the Ledger. Type a new name to start one.",
      field: "line",
      text: a.typed.workspace ?? "",
      typed: (text) => {
        a.typed.workspace = text;
      },
      marks: true,
      choices: (text) => {
        const all = workspaces();
        const none = all.get(NO_WORKSPACE);
        all.delete(NO_WORKSPACE);
        // A new workspace that he took before is no routine's yet.
        if (form.workspace && !all.has(form.workspace))
          all.set(form.workspace, []);
        const out: Choice[] = [...all.keys()]
          .sort((x, y) => x.localeCompare(y))
          .map((name) => {
            const views = all.get(name) ?? [];
            return {
              label: name,
              detail: views.length ? workspaceWords(views) : "a new workspace",
              take: set(name),
            };
          });
        out.push({
          label: NO_WORKSPACE,
          detail: `${none ? `${workspaceWords(none)}: ` : ""}routines without a workspace: line`,
          take: set(null),
        });
        const named = out.filter((c) => matchesWords(c.label, text));
        const typed = text.trim();
        if (!typed || all.has(typed) || isNoWorkspace(typed)) return named;
        const problem = workspaceProblem(typed);
        return [
          problem
            ? {
                label: problem,
                detail: "What you typed stays: keep typing.",
                tone: "warn",
                take: () => askSay(`The workspace: ${problem}`),
              }
            : {
                label: `New workspace: ${typed}`,
                detail: "ROUTINE.md names it, and the Ledger shows it",
                take: set(typed),
              },
          ...named,
        ];
      },
      // The workspace that he typed in full, else the routine's; else the first.
      start: (choices, text) => {
        const want = text.trim() || (form.workspace ?? NO_WORKSPACE);
        const label = isNoWorkspace(want) ? NO_WORKSPACE : want;
        return Math.max(
          0,
          choices.findIndex((c) => c.label === label),
        );
      },
    },
    [
      ["↑/↓", "move"],
      ["RET", "take"],
    ],
  );
}

/** The limits' names on the pages. */
const LIMIT_WORDS: Record<RoutineLimit, string> = {
  "runs-per-day": "runs a day",
  "dollars-per-week": "dollars a week",
  "dollars-per-run": "dollars a run",
  "max-minutes": "minutes a run",
};
const LIMITS = Object.keys(LIMIT_WORDS) as RoutineLimit[];

/** Whether a limit's field is a number above 0. */
const limitNumber = (text: string): boolean => {
  const n = Number(text);
  return Number.isFinite(n) && n > 0;
};

/** The first limit's field that is no number above 0, or null. */
const badLimit = (a: Answers): RoutineLimit | null =>
  LIMITS.find((limit) => {
    const text = a.limits[limit].trim();
    return text !== "" && !limitNumber(text);
  }) ?? null;

const limitRefusal = (a: Answers, limit: RoutineLimit) =>
  `A limit is a number above 0, not ${a.limits[limit].trim()}.`;

/**
 * Takes the limits' fields into the form: an empty one keeps the limit
 * that the routine had, or takes the machine's routines.new. A field that
 * is no number above 0 keeps the form's limit, and comes back.
 */
function takeLimits(a: Answers): RoutineLimit | null {
  const limits = { ...a.setup.form.limits };
  for (const limit of LIMITS) {
    const text = a.limits[limit].trim();
    const kept = a.keep?.form.limits[limit];
    if (limitNumber(text)) limits[limit] = Number(text);
    else if (text !== "") continue;
    else if (kept === undefined) delete limits[limit];
    else limits[limit] = kept;
  }
  a.setup.form.limits = limits;
  return badLimit(a);
}

function limitsQuestion(k: Asking): Question {
  const a = k.answers;
  const form = a.setup.form;
  const element = document.createElement("div");
  element.innerHTML = `<div class="ask-limits">${Object.entries(LIMIT_WORDS)
    .map(
      ([limit, words]) =>
        `<label><input class="ask-field" type="text" inputmode="decimal" name="${limit}" value="${esc(a.limits[limit as RoutineLimit])}" spellcheck="false" autocomplete="off" /><span class="under">${words}</span></label>`,
    )
    .join("")}</div>
    <p class="ask-note"></p>
    <p class="ask-warn" hidden><span></span> <button type="button"></button></p>`;
  const input = (limit: RoutineLimit) =>
    element.querySelector(`[name="${limit}"]`) as HTMLInputElement;
  const note = element.querySelector(".ask-note") as HTMLElement;
  const warn = element.querySelector(".ask-warn") as HTMLElement;
  const allow = warn.querySelector("button") as HTMLButtonElement;
  const value = scheduleOfForm(form);
  const n = value && perDay(value);
  /** The schedule's count beside the limits, and a warning with its way out while the runs a day are fewer. */
  const show = () => {
    note.textContent =
      n === null
        ? form.by
          ? `It runs once, at ${form.by}.`
          : ""
        : n === 0
          ? "This schedule is not due in the next 7 days."
          : a.checks
            ? `This schedule checks ${plural(n, "time")} a day; a run wakes only when events pass the gate.`
            : `This schedule wakes ${plural(n, "time")} a day.`;
    // The runs a day in force: an empty field's is the kept one.
    const over = overLimit(a);
    warn.hidden = !over;
    (warn.firstElementChild as HTMLElement).textContent =
      `${value ? scheduleWords(value) : ""} is ${n} runs a day, and the limit is ${over?.limit}.`;
    allow.textContent = `Allow ${n}`;
  };
  // Each field goes into the form as he types, so that every way on from
  // here, as M-n, the trail, or C-c C-c, has it; Start and Save refuse a
  // field that is no number.
  element.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    a.limits[target.name as RoutineLimit] = target.value;
    takeLimits(a);
    show();
  });
  allow.addEventListener("click", () => {
    if (n === null) return;
    input("runs-per-day").value = String(n);
    a.limits["runs-per-day"] = String(n);
    takeLimits(a);
    show();
    input("runs-per-day").focus();
  });
  show();
  return question(
    k,
    {
      id: "limits",
      prompt: "What may it spend?",
      sub: a.keep
        ? "an empty field keeps its limit"
        : "an empty field takes the machine's routines.new",
      body: {
        element,
        focus: () => {
          const field = input(badLimit(a) ?? "runs-per-day");
          field.focus();
          field.select();
        },
      },
      enter: () => {
        const bad = takeLimits(a);
        if (!bad) return k.done();
        input(bad).focus();
        askSay(limitRefusal(a, bad));
      },
    },
    [
      ["TAB", "next field"],
      ["RET", "take all"],
    ],
  );
}

function accessQuestion(k: Asking, keeper: boolean): Question {
  const a = k.answers;
  const form = a.setup.form;
  const keep = a.keep?.form;
  const harness = harnessOf(form.profile);
  // A run on another harness than Claude Code starts outside the sandbox
  // (D13), as the choices say: the hosts stay for a way back.
  const set = (sandbox: boolean, domains: string[]) => () => {
    a.sandbox = sandbox;
    fitSandbox(a, keeper);
    form.domains = domains;
    k.done();
  };
  const outside: Choice = {
    label: "Outside the sandbox, with all your rights",
    detail: "its runs can read and change all your files and reach any host",
    tone: "warn",
    // The hosts stay for a way back, as SANDBOX.yaml keeps them.
    take: set(false, form.domains),
  };
  if (keeper)
    return question(k, {
      id: "access",
      prompt: "Where should its runs work?",
      choices: () => [
        {
          num: "1",
          label: "In the sandbox",
          detail:
            "its commands write only its own files; the keeper adds the hosts that its trigger needs",
          take: set(true, []),
        },
        { ...outside, num: "2" },
      ],
      start: () => (a.sandbox ? 0 : 1),
    });
  const note =
    harness === "claude"
      ? ""
      : `. Only Claude Code has a sandbox: a run on ${harness} starts outside it, with all your rights.`;
  return question(
    k,
    {
      id: "access",
      prompt: "What may its runs reach?",
      sub: "type hosts with spaces between them, as news.ycombinator.com api.github.com",
      field: "line",
      text: a.typed.access ?? form.domains.join(" "),
      typed: (text) => {
        a.typed.access = text;
      },
      choices: (text) => {
        const out: Choice[] = [];
        const hosts = text.split(/[\s,]+/).filter(Boolean);
        // A host is a plain name: the address's scheme and path go.
        const plain = hosts.map((h) =>
          h
            .replace(/^[a-z]+:\/\//i, "")
            .replace(/[/?#].*$/, "")
            .toLowerCase(),
        );
        const bad = hosts.findIndex((h) => !HOST_NAME.test(h));
        const worse = plain.find((h) => !HOST_NAME.test(h));
        if (worse !== undefined)
          out.push({
            label: `${worse} is no host name`,
            detail:
              "Give the name alone, as news.ycombinator.com, without https:// or a path.",
            tone: "warn",
            take: () => askSay(`${worse} is no host name.`),
          });
        else if (bad >= 0)
          out.push({
            label: `In the sandbox, reaching ${plain.join(", ")}`,
            detail: `A host is a plain name: this reads ${hosts[bad]} as ${plain[bad]}${note}`,
            tone: "warn",
            take: set(true, plain),
          });
        else if (hosts.length)
          out.push({
            pre: "Your reading:",
            label: `In the sandbox, reaching ${hosts.join(", ")}`,
            detail: `its commands write only its own files and reach only these hosts${note}`,
            tone: note ? "warn" : undefined,
            take: set(true, hosts),
          });
        out.push({
          label: "In the sandbox, no hosts",
          detail: `its commands write only its own files and reach no host${note}`,
          tone: note ? "warn" : undefined,
          take: set(true, []),
        });
        if (
          keep &&
          !same([keep.sandbox, keep.domains], [form.sandbox, form.domains])
        )
          out.push({
            pre: "Keep:",
            label: accessWords(keep),
            take: set(keep.sandbox, keep.domains),
          });
        out.push(outside);
        return out;
      },
      // The field starts with the hosts that SANDBOX.yaml keeps also
      // outside the sandbox: only typed hosts pick the sandbox.
      start: (choices) =>
        a.sandbox || a.typed.access ? 0 : choices.length - 1,
    },
    [
      ["↑/↓", "move"],
      ["RET", "take"],
    ],
  );
}

/** A question of two answers, each with its digit, as the trial's on and off. */
function switchQuestion(
  k: Asking,
  id: string,
  prompt: string,
  on: boolean,
  [yes, no]: [Omit<Choice, "take">, Omit<Choice, "take">],
  set: (on: boolean) => void,
): Question {
  const take = (value: boolean) => () => {
    set(value);
    k.done();
  };
  return question(k, {
    id,
    prompt,
    choices: () => [
      { ...yes, num: "1", take: take(true) },
      { ...no, num: "2", take: take(false) },
    ],
    start: () => (on ? 0 : 1),
  });
}

function approverQuestion(k: Asking, view: RoutineView): Question {
  const a = k.answers;
  const set = (approver: ModelEffort | null) => () => {
    a.setup.approver = approver;
    k.done();
  };
  const machine = view.approver && !view.approver.own ? view.approver : null;
  return question(
    k,
    {
      id: "approver",
      prompt: `Who approves ${view.name}'s script changes?`,
      sub: "a model, or the machine's routines.approver; type opus high",
      field: "line",
      text: a.typed.approver ?? "",
      typed: (text) => {
        a.typed.approver = text;
      },
      marks: true,
      choices: (text) => {
        const out: Choice[] = [
          {
            label: "The machine's approver",
            detail: machine
              ? `routines.approver: ${machine.model} · ${machine.effort}`
              : "the machine names none: each change asks you",
            take: set(null),
          },
          ...modelsOf(a.machine).flatMap(({ program, models: listed }) =>
            listed.flatMap((m) =>
              m.efforts.map((effort) => ({
                label: `${m.id} · ${effort}`,
                aside: program,
                detail:
                  effort === m.defaultEffort ? "its default effort" : undefined,
                take: set({ model: m.id, effort }),
              })),
            ),
          ),
        ];
        return out.filter((c) =>
          matchesWords(`${c.label} ${c.aside ?? ""}`, text),
        );
      },
      start: (choices) =>
        Math.max(
          0,
          choices.findIndex(
            (c) =>
              c.label ===
              (a.setup.approver
                ? `${a.setup.approver.model} · ${a.setup.approver.effort}`
                : "The machine's approver"),
          ),
        ),
    },
    [
      ["↑/↓", "move"],
      ["RET", "take"],
    ],
  );
}

/** When the tidy of memory.md runs (D75), and how it lands; on a routine that exists, also "Tidy now". */
function memoryQuestion(
  k: Asking,
  now: { view: RoutineView; signal: AbortSignal } | null,
): Question {
  const tidy = k.answers.setup.tidy;
  const schedules: TidySetting["schedule"][] = [
    { every: "1d" },
    { every: "7d" },
    { every: "30d" },
    "manual",
  ];
  return question(
    k,
    {
      id: "memory",
      prompt: "How should it tidy memory.md?",
      sub: "a model merges and drops what memory.md says twice; type a time such as 3d, or cron lines",
      field: "line",
      text: k.answers.typed.memory ?? "",
      typed: (text) => {
        k.answers.typed.memory = text;
      },
      marks: true,
      choices: (text) => {
        const out: Choice[] = [];
        if (now)
          out.push({
            label: "Tidy now",
            detail:
              "a tidy at once, also on manual; the echo line says what it came to",
            take: () => {
              void tidyNow(now.view, now.signal);
              k.done();
            },
          });
        for (const schedule of schedules)
          out.push({
            name: "when",
            label: `${tidySchedule(schedule)}${same(schedule, TIDY_DEFAULT.schedule) ? " (default)" : ""}`,
            detail: same(schedule, tidy.schedule)
              ? "now"
              : schedule === "manual"
                ? "Tidy now, or ama routine tidy"
                : "once memory.md changed since the last tidy",
            take: () => {
              tidy.schedule = schedule;
              k.done();
            },
          });
        if (!schedules.some((s) => same(s, tidy.schedule)))
          out.push({
            name: "when",
            label: tidySchedule(tidy.schedule),
            detail: "now",
            take: () => k.done(),
          });
        for (const mode of ["auto", "ask"] as const)
          out.push({
            name: "lands",
            label:
              mode === "auto"
                ? "auto: by itself, with an undo (default)"
                : "ask: after your Apply",
            detail: `${mode === tidy.mode ? "now · " : ""}${mode === "auto" ? "it asks you when it changes your lines, drops over a third, or flags a line" : "each tidy waits for you in the routine's Now"}`,
            take: () => {
              tidy.mode = mode;
              k.done();
            },
          });
        const named = out.filter((c) =>
          matchesWords(`${c.name ?? ""} ${c.label}`, text),
        );
        // A time or cron lines, read as When reads them, come first; the
        // choices that the words match stay below, as "7" for every 7 d.
        // Words without a digit, as auto, filter the choices, and what
        // they do not read says why only when no choice is left.
        const read = text.trim() ? readSchedule(text, new Date()) : null;
        const why =
          read && "error" in read
            ? read.error
            : read?.value.by
              ? "A tidy takes no deadline: give a time between tidies, or cron lines."
              : null;
        if (why)
          return /\d|^\s*@/.test(text) || !named.length
            ? [
                {
                  label: why,
                  detail: "What you typed stays: keep typing.",
                  tone: "warn",
                  take: () => askSay(why),
                },
                ...named,
              ]
            : named;
        if (!read || "error" in read) return named;
        const { every, cron } = read.value;
        const schedule = every ? { every } : { cron };
        return [
          {
            pre: "Your reading:",
            name: "when",
            label: tidySchedule(schedule),
            detail: every ? `every ${every}` : cron.join("; "),
            take: () => {
              tidy.schedule = schedule;
              k.done();
            },
          },
          ...named,
        ];
      },
      start: (choices, text) =>
        text.trim()
          ? 0
          : Math.max(
              0,
              choices.findIndex((c) => c.name === "when" && c.detail === "now"),
            ),
    },
    [
      ["↑/↓", "move"],
      ["RET", "take"],
    ],
  );
}

// ---------------------------------------------------------------------------
// Start routine

/** How a new routine repeats: on a schedule, until something happens by a deadline, or once at a time. */
type Repeats = "schedule" | "until" | "reminder";
type StartStep =
  | "task"
  | "name"
  | "workspace"
  | "repeats"
  | "trigger"
  | "watches"
  | "when"
  | "by"
  | "runs-on"
  | "limits"
  | "access"
  | "review"
  | "memory";

const REPEATS: { id: Repeats; label: string; detail: string; words: string }[] =
  [
    {
      id: "schedule",
      label: "On a schedule",
      detail: "at set times, until you pause it",
      words: "on a schedule",
    },
    {
      id: "until",
      label: "Until something happens, by a deadline",
      detail:
        "on a schedule until its first run that is not quiet, or the deadline",
      words: "until, by a deadline",
    },
    {
      id: "reminder",
      label: "Once, at a time",
      detail: "a reminder: one run at that time",
      words: "once",
    },
  ];

/** What a trigger may watch, with a word on each, and the last for his own hint. */
export const WATCHES: [string, string][] = [
  ["mail", "new mails in your inboxes"],
  ["Slack", "channels and direct messages"],
  ["a web page", "a page that changes, as a shop or a tracking page"],
  ["a command's output", "a command it runs, as kubectl get pods"],
  ["something else", "you tell the keeper"],
];

const STEP_LABELS: Record<StartStep, string> = {
  task: "task",
  name: "name",
  workspace: "workspace",
  repeats: "repeats",
  trigger: "trigger",
  watches: "watches",
  when: "when",
  by: "by",
  "runs-on": "runs on",
  limits: "limits",
  access: "access",
  review: "review",
  memory: "memory",
};

interface Start extends Answers {
  name: string;
  /** Whether he gave the name; else it follows the task. */
  named: boolean;
  repeats: Repeats;
  /** Whether he wants a trigger, which a keeper builds (D83); a reminder has none. */
  trigger: boolean;
  /** What the trigger watches, one of WATCHES, and his hint for the keeper. */
  watch: string;
  hint: string;
  at: StartStep;
  seen: Set<StartStep>;
  /** Shows the new routine's page, or its keeper's conversation. */
  show: (address: string) => void;
  busy: boolean;
}

/** Whether the keeper builds the routine: it gets a trigger, which a reminder cannot have. */
const byKeeper = (s: Start) => s.trigger && s.repeats !== "reminder";

/** The answers of the routine that he started last, which a leave keeps for the next routine-start. */
let start: Start | null = null;

/**
 * The answers whose questions the box shows, Start's or a Change's, or
 * null once he left it: a machine's answer that comes later closes the
 * box or speaks in it only while it is still theirs.
 */
let shown: Start | Change | null = null;

/** Closes the box of the answers that it shows. */
function close(): void {
  shown = null;
  closeAsk();
}

/**
 * The steps of a start, by how it repeats and whether a keeper builds its
 * trigger: the keeper proposes the runs and the limits, and a reminder has
 * no trigger.
 */
function stepsOf(s: Start): StartStep[] {
  const head: StartStep[] = ["task", "name", "workspace", "repeats"];
  if (s.repeats === "reminder")
    return [...head, "by", "runs-on", "access", "review"];
  const when: StartStep[] = s.repeats === "until" ? ["when", "by"] : ["when"];
  return byKeeper(s)
    ? [...head, "trigger", "watches", ...when, "access", "review"]
    : [...head, "trigger", ...when, "runs-on", "limits", "access", "review"];
}

/** A name from the task's first words, as "hacker-news-digest". */
function suggestName(task: string): string {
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

/** What is wrong with the name on `machine`: its rule, or a routine of that name there. */
const nameProblem = (name: string, machine: string): string | null =>
  routineNameError(name) ??
  (store.routines.routines.some((r) => r.name === name && r.machine === machine)
    ? `${machine} has a routine ${name} already`
    : null);

/** A step's answer in the trail. */
function startValue(s: Start, step: StartStep): string {
  const form = s.setup.form;
  const setting = SETTINGS.find((x) => x.step === step);
  if (step === "task") return form.task ? "✓" : "";
  if (step === "name") return s.name;
  if (step === "repeats")
    return REPEATS.find((r) => r.id === s.repeats)?.words ?? "";
  if (step === "trigger") return byKeeper(s) ? "yes" : "no";
  if (step === "when") {
    const value = scheduleOfForm(form);
    return value ? scheduleWords(value) : "";
  }
  if (step === "by") return form.by ?? "";
  if (step === "watches") return s.hint || s.watch;
  return setting?.short(s.setup) ?? "";
}

const startFlow: Flow = {
  trail: (): TrailStep[] => {
    const s = start;
    if (!s) return [];
    return stepsOf(s).map((step) => ({
      id: step,
      label: STEP_LABELS[step],
      value: step !== s.at && s.seen.has(step) ? startValue(s, step) : "",
      now: step === s.at,
      ahead: !s.seen.has(step) && step !== s.at,
      warn: (step === "when" || step === "limits") && overLimit(s) !== null,
    }));
  },
  go: (step) => showStart(step as StartStep),
  move: (by) => {
    const s = start;
    if (!s) return;
    const steps = stepsOf(s);
    // The memory's question, which the review opens, is off the trail.
    if (!steps.includes(s.at)) return showStart("review");
    const next = steps[steps.indexOf(s.at) + by];
    if (!next) return;
    if (by > 0 && !s.seen.has(next))
      return askSay("Answer this one first: RET takes the selected answer.");
    showStart(next);
  },
  commit: () => {
    if (start?.segments?.() !== false) void startIt();
  },
  drop: () => {
    start = null;
    close();
    echo("Dropped the answers of the routine you started");
  },
  leave: () => {
    close();
    if (start)
      echo(
        `Your answers stay: routine-start brings them back, and C-c C-k there drops them`,
      );
  },
};

/**
 * After an answer: the next step. After one that the review opened, or
 * one off the way that it goes now, the first step that he has not seen
 * yet, as the deadline of a new way to repeat, or else the review.
 */
function nextStep(): void {
  const s = start;
  if (!s) return;
  const steps = stepsOf(s);
  const at = steps.indexOf(s.at);
  const unseen = steps.find((step) => !s.seen.has(step)) ?? "review";
  showStart(
    at < 0 || s.seen.has("review") ? unseen : (steps[at + 1] ?? "review"),
  );
}

const stillStarting = (s: Start) =>
  `${s.name} is still starting on ${s.machine}: if it refuses, routine-start brings its answers back`;

function showStart(step: StartStep): void {
  const s = start;
  if (!s) return;
  shown = s;
  s.segments = null;
  // What he changed while the machine starts it would not go with it, and
  // its answers are the machine's until it answers: only C-g leaves.
  if (s.busy) {
    const waiting: Flow = {
      trail: () => [],
      go: () => {},
      move: () => {},
      commit: () => {},
      drop: () =>
        askSay(
          "The machine has its answers now: they come back if it refuses. C-g leaves.",
        ),
      leave: () => {
        close();
        echo(stillStarting(s));
      },
    };
    ask(waiting, {
      id: "starting",
      prompt: `Starting ${s.name} on ${s.machine}…`,
      sub: "its answers wait for the machine: they go back to you if it refuses",
      hints: [["C-g", "leave"]],
    });
    return;
  }
  s.at = step;
  s.seen.add(step);
  const k: Asking = {
    flow: startFlow,
    answers: s,
    // A taken answer leaves no half answer behind.
    done: () => {
      delete s.typed[step];
      nextStep();
    },
    again: () => showStart(step),
    hints: [
      ["M-p/M-n", "step"],
      ["C-c C-c", "start"],
      ["C-g", "leave (answers stay)"],
    ],
  };
  ask(startFlow, startQuestion(s, step, k));
}

function startQuestion(s: Start, step: StartStep, k: Asking): Question {
  const form = s.setup.form;
  switch (step) {
    case "task":
      return taskQuestion(k, () => {
        if (!s.named) s.name = suggestName(form.task);
      });
    case "name":
      return question(
        k,
        {
          id: "name",
          prompt: "What do we call it?",
          sub: "a name from the task; type to change it",
          field: "line",
          text: s.name,
          select: !s.named,
          typed: (text) => {
            s.name = text.trim();
            s.named = true;
          },
          choices: (text) =>
            [...store.targets.values()].map(({ info }) => {
              const name = text.trim();
              const problem = nameProblem(name, info.label);
              return {
                label: `${name || "…"} on ${info.label}`,
                aside: info.status === "online" ? undefined : info.status,
                detail:
                  problem ??
                  "its folder, its log book, and its keeper's name start with it",
                tone: problem ? "warn" : undefined,
                take: () => {
                  if (problem) return askSay(`The name: ${problem}`);
                  s.name = name;
                  s.machine = info.label;
                  modelsOf(s.machine);
                  k.done();
                },
              };
            }),
          start: (choices) =>
            Math.max(
              0,
              choices.findIndex((c) => c.label.endsWith(` on ${s.machine}`)),
            ),
        },
        [["RET", "take"]],
      );
    case "workspace":
      return workspaceQuestion(k);
    case "repeats":
      return question(k, {
        id: "repeats",
        prompt: "How does it repeat?",
        sub: "1–3 pick one",
        choices: () =>
          REPEATS.map((r, i) => ({
            num: String(i + 1),
            label: r.label,
            detail: r.detail,
            take: () => {
              s.repeats = r.id;
              s.checks = byKeeper(s);
              // A routine on a schedule alone has no deadline, also in
              // the segments that he built.
              if (r.id === "schedule") {
                form.by = null;
                if (s.built) s.built = { ...s.built, by: null };
              }
              fitSandbox(s, byKeeper(s));
              k.done();
            },
          })),
        start: () => REPEATS.findIndex((r) => r.id === s.repeats),
      });
    case "trigger":
      return switchQuestion(
        k,
        "trigger",
        "Add a trigger?",
        s.trigger,
        [
          {
            label: "Yes: a keeper builds it with you",
            detail:
              "a script that looks at each due time, as at mail, Slack, or a web page, and wakes a run only when it finds something; the routine stays off until you turn it on",
          },
          {
            label: "No",
            detail: "each due time wakes a run; you can add a trigger later",
          },
        ],
        (on) => {
          s.trigger = on;
          s.checks = on;
          fitSandbox(s, on);
        },
      );
    case "when":
      // A deadline typed here makes it repeat until it: a schedule with
      // one checks until it, and a deadline alone is a reminder.
      return whenQuestion(
        k,
        byKeeper(s)
          ? "How often should the trigger look?"
          : s.repeats === "until"
            ? "How often should it check until the deadline?"
            : "When should it run?",
        (value) => {
          if (value.by)
            s.repeats = value.every || value.cron.length ? "until" : "reminder";
        },
        byKeeper(s)
          ? "The schedule is how often the trigger looks, and the keeper may propose another. Type 7, 9 12 19, weekdays 7, 2h, or a cron line."
          : undefined,
      );
    case "by":
      return s.repeats === "reminder"
        ? byQuestion(
            k,
            "When should it remind you?",
            "a date and time, as 2026-12-12 18:00, fri 18:00, or tomorrow 9",
          )
        : byQuestion(
            k,
            "By when?",
            "it ends after its first run that is not quiet, or then",
          );
    case "runs-on":
      return runsOnQuestion(k);
    case "limits":
      return limitsQuestion(k);
    case "access":
      return accessQuestion(k, byKeeper(s));
    case "memory":
      return memoryQuestion(k, null);
    case "watches":
      return question(
        k,
        {
          id: "watches",
          prompt: "What should the trigger watch?",
          sub: "the keeper writes the trigger with you; what you type goes to it as a hint",
          field: "line",
          text: s.typed.watches ?? s.hint,
          typed: (text) => {
            s.typed.watches = text;
          },
          marks: true,
          choices: (text) => {
            const kinds = WATCHES.filter(([kind, detail]) =>
              matchesWords(`${kind} ${detail}`, text),
            );
            const pick = (kind: string, hint: string) => () => {
              s.watch = kind;
              s.hint = hint;
              k.done();
            };
            return kinds.length || !text.trim()
              ? kinds.map(([kind, detail]) => ({
                  label: kind,
                  detail,
                  take: pick(kind, ""),
                }))
              : [
                  {
                    pre: "Your hint for the keeper:",
                    label: text.trim(),
                    detail: "the keeper starts from it",
                    take: pick("something else", text.trim()),
                  },
                ];
          },
        },
        [["RET", "take"]],
      );
    case "review":
      return reviewQuestion(s, k);
  }
}

/** The whole routine before it starts: a row per answer, with its step's digit to go back to it. */
function reviewQuestion(s: Start, k: Asking): Question {
  const keeper = byKeeper(s);
  const steps = stepsOf(s).filter((step) => step !== "review");
  return question(
    k,
    {
      id: "review",
      prompt: keeper ? `Start ${s.name} with a keeper?` : `Start ${s.name}?`,
      sub: "RET starts; a digit goes back to a step",
      choices: () => {
        const form = s.setup.form;
        const over = keeper || s.repeats === "reminder" ? null : overLimit(s);
        const out: Choice[] = [];
        if (over)
          out.push({
            label: `Allow ${over.n} runs a day, and start`,
            detail: `${whenWords(form)} is ${over.n} runs a day, and the limit is ${over.limit}`,
            tone: "fix",
            take: () => {
              allowRuns(s, over.n);
              void startIt();
            },
          });
        out.push({
          label: keeper ? "Start the routine and its keeper" : "Start routine",
          detail: over
            ? `It waits: ${whenWords(form)} is ${over.n} runs a day, past its limit of ${over.limit}.`
            : keeper
              ? "The keeper talks it through with you, writes the trigger, and proposes the limits and how often it looks. The routine stays off until you turn it on."
              : "It turns on at once, and each due time wakes a run.",
          tone: over ? "warn" : "go",
          aside: "C-c C-c",
          take: () => void startIt(),
        });
        for (const [i, step] of steps.entries()) {
          const words =
            step === "task"
              ? form.task
              : step === "name"
                ? `${s.name} on ${s.machine}`
                : step === "when"
                  ? whenWords({ ...form, by: null })
                  : step === "by"
                    ? (form.by ?? "")
                    : step === "watches"
                      ? s.hint || s.watch
                      : step === "repeats" || step === "trigger"
                        ? startValue(s, step)
                        : (SETTINGS.find((x) => x.step === step)?.words(
                            s.setup,
                          ) ?? "");
          const value = step === "when" ? scheduleOfForm(form) : null;
          const next = value ? dueTimes(value, new Date(), 3) : [];
          out.push({
            num: String(i + 1),
            name: STEP_LABELS[step],
            label: words || "…",
            detail: next.length
              ? `next ${next.map((d) => clock(d.getTime(), Date.now())).join(" · ")}`
              : undefined,
            tone:
              (step === "when" || step === "limits") && over
                ? "warn"
                : undefined,
            take: () => showStart(step),
          });
        }
        if (keeper)
          out.push({
            name: "keeper",
            label: keeperWords(),
            detail: "routines.keeper of config.yaml",
            take: () =>
              askSay("config.yaml's routines.keeper picks the keeper's model."),
          });
        else
          out.push({
            num: "t",
            name: "trial",
            label:
              SETTINGS.find((x) => x.step === "trial")?.words(s.setup) ?? "",
            take: () => {
              s.setup.trial = !s.setup.trial;
              askAgain();
            },
          });
        out.push({
          num: "m",
          name: "memory",
          label: tidyWords(s.setup.tidy),
          detail: keeper
            ? "it holds while the routine is off; change it on its page once it is on"
            : undefined,
          take: () =>
            keeper
              ? askSay(
                  "The routine stays off until you turn it on: change its tidy on its page then.",
                )
              : showStart("memory"),
        });
        out.push({
          label: "Drop the answers",
          aside: "C-c C-k",
          take: startFlow.drop,
        });
        return out;
      },
    },
    [
      ["RET", "start"],
      ["1–9", "go back to a step"],
      ...(keeper ? [] : [["t", "trial"] as [string, string]]),
      ["C-c C-k", "drop the answers"],
    ],
  );
}

/** Starts the routine of the answers. What it lacks takes him to its question; the machine's refusal shows in the box, with every answer kept. */
async function startIt(): Promise<void> {
  const s = start;
  if (!s || s.busy) return;
  const form = s.setup.form;
  const keeper = byKeeper(s);
  const schedule = s.repeats === "reminder" ? "" : scheduleText(form);
  const by = s.repeats === "schedule" ? null : form.by;
  const missing: [StartStep, string] | null = !form.task.trim()
    ? ["task", "Say what it should do first: a run starts from this text."]
    : nameProblem(s.name, s.machine)
      ? ["name", `The name: ${nameProblem(s.name, s.machine)}`]
      : keeper && !s.watch && !s.hint
        ? ["watches", "Say what the trigger should watch: RET takes one."]
        : s.repeats !== "reminder" && !schedule
          ? ["when", "Give it a schedule: RET takes the selected one."]
          : s.repeats !== "schedule" && !by
            ? ["by", "Give it a date and time."]
            : null;
  if (missing) {
    showStart(missing[0]);
    return askSay(missing[1]);
  }
  const bad = stepsOf(s).includes("limits") ? takeLimits(s) : null;
  if (bad) {
    showStart("limits");
    return askSay(limitRefusal(s, bad));
  }
  const { sandbox } = form;
  const tidy = clone(s.setup.tidy);
  const task = form.task;
  const { workspace } = form;
  // What the trigger should watch goes to the keeper as its hint, with
  // the schedule as how often it looks.
  const watches = WATCHES.find(([kind]) => kind === s.watch);
  const trigger = s.hint || (watches ? `${watches[0]}: ${watches[1]}` : "");
  const body = keeper
    ? { sandbox, task, workspace, trigger, schedule, by }
    : {
        sandbox,
        task,
        workspace,
        schedule: schedule || null,
        by,
        domains: sandbox ? form.domains : [],
        trial: s.setup.trial,
        profile: form.profile,
        model: form.model,
        effort: form.effort,
        limits: form.limits,
      };
  const { name, machine } = s;
  const url = `/api/routines/${encodeURIComponent(machine)}/${encodeURIComponent(name)}`;
  s.busy = true;
  showStart(s.at);
  echo(`Starting the routine ${name} on ${machine}…`);
  // The page goes to the routine only while the box still waits for it:
  // after a leave, he is elsewhere.
  const go = (address: string) => {
    if (shown !== s) return;
    close();
    s.show(address);
  };
  try {
    const { keeper: id } = await postJson<{ keeper: string | null }>(
      `${url}/start`,
      body,
    );
    if (start === s) start = null;
    if (id !== null) {
      echo(`Started ${name}: its keeper ${id} builds it with you`);
      go(conversationAddress(machine, id));
      return;
    }
    // The tidy is the record's, which the routine has once it is on.
    const untidy = same(tidy, TIDY_DEFAULT)
      ? null
      : await postJson(`${url}/memory`, tidy).then(
          () => null,
          (err) => errorMessage(err),
        );
    if (untidy)
      echo(
        `Started ${name}, without a keeper; its tidy stays every 7 days: ${untidy}`,
        true,
      );
    else echo(`Started ${name}, without a keeper`);
    go(routineAddress({ machine, name }));
  } catch (err) {
    echo("");
    s.busy = false;
    const why = `Could not start ${name}: ${errorMessage(err)}`;
    if (shown === s && askOpen()) {
      showStart(s.at);
      askSay(why);
    } else echo(why, true);
  } finally {
    s.busy = false;
  }
}

/**
 * Asks for a new routine, from its task to its review. `show` shows the
 * conversation of the keeper that the server started, or the page of a
 * routine that started without a keeper. The answers of a start that he
 * left come back. `workspace` is the default of the step "Which
 * workspace?" (D79): the workspace of the Ledger's cursor or of the opened
 * routine, or none for NO_WORKSPACE.
 */
export function askStartRoutine(
  show: (address: string) => void,
  workspace?: string,
): void {
  // Answers that come back keep their workspace.
  if (start) {
    start.show = show;
    echo(
      start.busy
        ? stillStarting(start)
        : `Your answers came back${start.name ? `: ${start.name}` : ""}, at ${STEP_LABELS[start.at]}. C-c C-k drops them.`,
    );
    showStart(start.at);
    return;
  }
  const fresh = store.config?.routines.fresh;
  const form: RoutineForm = {
    task: "",
    every: null,
    cron: [],
    by: null,
    profile: null,
    model: fresh?.model ?? null,
    effort: fresh?.effort ?? null,
    // The limits show as the routine would get them, so that none is news
    // to him later, and each is his to change.
    limits: fresh
      ? Object.fromEntries(
          Object.entries(ROUTINE_LIMITS).map(([limit, key]) => [
            limit,
            fresh[key],
          ]),
        )
      : {},
    sandbox: true,
    workspace: workspace === NO_WORKSPACE ? null : (workspace ?? null),
    domains: [],
  };
  const machine = [...store.targets.values()][0]?.info.label ?? "local";
  start = {
    setup: {
      form,
      trial: true,
      soft: false,
      approver: null,
      tidy: clone(TIDY_DEFAULT),
    },
    keep: null,
    machine,
    checks: false,
    typed: {},
    limits: limitTexts(form),
    built: null,
    segments: null,
    sandbox: true,
    name: "",
    named: false,
    repeats: "schedule",
    trigger: false,
    watch: "",
    hint: "",
    at: "task",
    seen: new Set(),
    show,
    busy: false,
  };
  modelsOf(machine);
  showStart("task");
}

// ---------------------------------------------------------------------------
// Change routine

interface Change extends Answers {
  view: RoutineView;
  signal: AbortSignal;
  at: ChangeStep | "list";
  busy: boolean;
}

/** The changes that he left unsaved, by routine: e brings them back. */
const changes = new Map<string, Change>();

/** The Change that the box shows, or null. */
const changing = (): Change | null => (shown && "view" in shown ? shown : null);

/** Forgets the draft `c`, unless a newer one of its routine took its place. */
function forget(c: Change): void {
  const key = routineKey(c.view);
  if (changes.get(key) === c) changes.delete(key);
}

/** What he typed in the questions and the limits' fields, and built in the segments, which a setting may not hold yet. */
const rawOf = (c: Change) =>
  clone({ typed: c.typed, limits: c.limits, built: c.built });

/** Whether `c` holds something of his: a change, or a half answer, as a limit's field that is no number yet. */
const unsaved = (c: Change, keep: Setup) =>
  changeWords(keep, c.setup).length > 0 ||
  badLimit(c) !== null ||
  Object.values(c.typed).some((t) => t.trim()) ||
  c.built !== null;

/** His `now` where it differs from `was`, else `then`: one setting of a draft over the routine's settings now. */
const onTop = <T>(now: T, was: T, then: T): T =>
  clone(same(now, was) ? then : now);

// every and cron exclude each other, so they move as one; a run may move
// the deadline (by) on its own.
const cadenceFields = (f: RoutineForm) => ({ every: f.every, cron: f.cron });
const runsOnFields = (f: RoutineForm): RunsOn => ({
  profile: f.profile,
  model: f.model,
  effort: f.effort,
});

/**
 * Puts his changes of `c` on top of `before`, the routine's settings now,
 * as after a save of an older draft or a t t on its page. Each setting
 * moves whole: the cadence (every or cron), and the profile with its
 * model and effort, since half of one over half of another does not run.
 */
function rebase(c: Change, keep: Setup, before: Setup): void {
  const d = c.setup.form;
  const k = keep.form;
  const b = before.form;
  const limits: RoutineForm["limits"] = {};
  for (const limit of LIMITS) {
    const n = onTop(d.limits[limit], k.limits[limit], b.limits[limit]);
    if (n !== undefined) limits[limit] = n;
    c.limits[limit] = onTop(
      c.limits[limit],
      limitTexts(k)[limit],
      limitTexts(b)[limit],
    );
  }
  c.setup = {
    form: {
      task: onTop(d.task, k.task, b.task),
      ...onTop(cadenceFields(d), cadenceFields(k), cadenceFields(b)),
      by: onTop(d.by, k.by, b.by),
      ...onTop(runsOnFields(d), runsOnFields(k), runsOnFields(b)),
      limits,
      sandbox: b.sandbox,
      domains: onTop(d.domains, k.domains, b.domains),
      workspace: onTop(d.workspace, k.workspace, b.workspace),
    },
    trial: onTop(c.setup.trial, keep.trial, before.trial),
    soft: onTop(c.setup.soft, keep.soft, before.soft),
    approver: onTop(c.setup.approver, keep.approver, before.approver),
    tidy: {
      mode: onTop(c.setup.tidy.mode, keep.tidy.mode, before.tidy.mode),
      schedule: onTop(
        c.setup.tidy.schedule,
        keep.tidy.schedule,
        before.tidy.schedule,
      ),
    },
  };
  c.sandbox = onTop(c.sandbox, k.sandbox, b.sandbox);
  c.keep = before;
  fitSandbox(c, false);
}

/** A routine's settings from its view: its ROUTINE.md and SANDBOX.yaml, and its record's switches. */
const setupOf = (view: RoutineView, form: RoutineForm): Setup => ({
  // A machine whose ama predates D79 sends no workspace: null, as the
  // form's "No workspace" sets, so that only a name is a change it gets.
  form: { ...clone(form), workspace: form.workspace ?? null },
  trial: view.record?.trial != null,
  soft: view.record?.soft === true,
  approver: view.record?.approver ?? null,
  tidy: clone(tidyOf(view)),
});

/** The settings that only a routine that is on has: its record's. */
const RECORD_STEPS: ChangeStep[] = [
  "trial",
  "limits-mode",
  "approver",
  "memory",
];

const changeFlow: Flow = {
  trail: () => {
    const c = changing();
    if (!c?.keep) return [];
    const keep = c.keep;
    return [
      { id: "list", label: `change ${c.view.name}`, now: c.at === "list" },
      ...SETTINGS.filter((s) => s.step !== "task").map((s) => ({
        id: s.step,
        label: s.name,
        value: s.short(c.setup),
        now: c.at === s.step || (s.step === "when" && c.at === "by"),
        changed: s.differs(keep, c.setup),
        warn: s.step === "when" && overLimit(c) !== null,
      })),
    ];
  },
  go: (id) => showChange(id as ChangeStep | "list"),
  move: () => {
    if (changing()?.at !== "list") showChange("list");
  },
  commit: () => {
    const c = changing();
    if (c && c.segments?.() !== false) void save(c);
  },
  drop: () => {
    const c = changing();
    if (!c) return;
    forget(c);
    close();
    echo(`Dropped the changes of ${c.view.name}`, false, c.signal);
  },
  leave: () => {
    const c = changing();
    close();
    if (!c?.keep) return;
    if (unsaved(c, c.keep))
      echo(
        `Your changes of ${c.view.name} stay: e brings them back, and C-c C-k there drops them`,
        false,
        c.signal,
      );
    else forget(c);
  },
};

function showChange(at: ChangeStep | "list"): void {
  const c = changing();
  if (!c?.keep) return;
  if (RECORD_STEPS.includes(at as ChangeStep) && !c.view.record) {
    if (!askOpen()) showChange("list");
    askSay(
      `${c.view.name} is off: P on its page turns it on, and then its ${at} changes here.`,
    );
    return;
  }
  c.at = at;
  shown = c;
  c.segments = null;
  const toList = () => showChange("list");
  const k: Asking = {
    flow: changeFlow,
    answers: c,
    // A taken answer leaves no half answer behind, and the deadline comes
    // after the schedule.
    done: () => {
      delete c.typed[at];
      if (at === "when" && c.setup.form.by) showChange("by");
      else toList();
    },
    again: () => showChange(at),
    back: at === "list" ? undefined : toList,
    hints: [
      ["C-c C-c", "save"],
      ["C-g", at === "list" ? "close (changes stay)" : "back to the list"],
    ],
  };
  const setup = c.setup;
  ask(
    changeFlow,
    at === "list"
      ? listQuestion(c, k)
      : at === "task"
        ? taskQuestion(k)
        : at === "when"
          ? whenQuestion(
              k,
              `When should ${c.view.name} ${c.checks ? "check" : "run"}?`,
            )
          : at === "by"
            ? byQuestion(
                k,
                "By when?",
                "it ends after its first run that is not quiet, or then",
              )
            : at === "runs-on"
              ? runsOnQuestion(k)
              : at === "limits"
                ? limitsQuestion(k)
                : at === "access"
                  ? accessQuestion(k, false)
                  : at === "trial"
                    ? switchQuestion(
                        k,
                        "trial",
                        `Should ${c.view.name} be on trial?`,
                        setup.trial,
                        [
                          { label: "On: quiet runs show in the log book too" },
                          { label: "Off: quiet runs stay out of the log book" },
                        ],
                        (on) => {
                          setup.trial = on;
                        },
                      )
                    : at === "limits-mode"
                      ? switchQuestion(
                          k,
                          "limits-mode",
                          `What should ${c.view.name} do past a limit?`,
                          setup.soft,
                          [
                            { label: "Soft: it warns, and its runs go on" },
                            { label: "Hard: the limit holds the routine" },
                          ],
                          (soft) => {
                            setup.soft = soft;
                          },
                        )
                      : at === "approver"
                        ? approverQuestion(k, c.view)
                        : at === "workspace"
                          ? workspaceQuestion(k)
                          : memoryQuestion(k, {
                              view: c.view,
                              signal: c.signal,
                            }),
  );
}

/** Change's list: Save and Drop once something changed, then each setting with its value, and what it was. */
function listQuestion(c: Change, k: Asking): Question {
  return question(
    k,
    {
      id: "list",
      prompt: `Change ${c.view.name}:`,
      sub: "pick a setting; its question comes up, and RET brings you back here",
      field: "line",
      text: "",
      marks: true,
      choices: (text) => {
        const keep = c.keep;
        if (!keep) return [];
        const out: Choice[] = [];
        const words = changeWords(keep, c.setup);
        if (words.length) {
          const over = overLimit(c);
          const what = `Save ${plural(words.length, "change")}: ${words.join(", ")}`;
          const form = c.setup.form;
          // The machine refuses the save then only when the schedule or
          // the runs a day change: Allow N comes first only then.
          const refused =
            form.every !== keep.form.every ||
            !same(form.cron, keep.form.cron) ||
            form.limits["runs-per-day"] !== keep.form.limits["runs-per-day"];
          const allow: Choice[] = over
            ? [
                {
                  label: `Allow ${over.n} runs a day, and save`,
                  detail: `${whenWords(form)} is ${over.n} runs a day; the limit is ${over.limit}`,
                  tone: "fix",
                  take: () => {
                    allowRuns(c, over.n);
                    void save(c);
                  },
                },
              ]
            : [];
          if (refused) out.push(...allow);
          out.push({
            label: what,
            detail: over
              ? `It may wait: ${whenWords(c.setup.form)} is ${over.n} runs a day, past its limit of ${over.limit}.`
              : "They hold from the next check and run on.",
            tone: over ? "warn" : "go",
            aside: "C-c C-c",
            take: () => void save(c),
          });
          if (!refused) out.push(...allow);
          out.push({
            label: "Drop the changes",
            aside: "C-c C-k",
            take: changeFlow.drop,
          });
        }
        for (const s of SETTINGS) {
          const changed = s.differs(keep, c.setup);
          const off = RECORD_STEPS.includes(s.step) && !c.view.record;
          out.push({
            name: s.name,
            label: s.words(c.setup, c.view),
            detail: changed
              ? `was ${s.words(keep, c.view)}`
              : off
                ? "it is off: P on its page turns it on"
                : undefined,
            tone: changed ? "changed" : undefined,
            take: () => showChange(s.step),
          });
        }
        return out.filter((choice) =>
          matchesWords(`${choice.name ?? ""} ${choice.label}`, text),
        );
      },
    },
    [
      ["↑/↓", "move"],
      ["RET", "take"],
    ],
  );
}

/**
 * Sends what changed to the routine's machine: `ama routine set` for its
 * ROUTINE.md and SANDBOX.yaml, which change those lines in a commit that
 * the log book shows, and an action for each switch of its record. The box
 * closes once the machine took them all; a refusal shows in it, with the
 * changes that it did not take yet. It sends the settings as they were at
 * the save: what he changes while it waits stays to save next.
 */
async function save(c: Change): Promise<void> {
  const keep = c.keep;
  if (!keep || c.busy) return;
  const { name, machine } = c.view;
  const bad = takeLimits(c);
  if (bad) {
    showChange("limits");
    return askSay(limitRefusal(c, bad));
  }
  const words = changeWords(keep, c.setup);
  if (!words.length) {
    forget(c);
    close();
    echo(`${name}: nothing changed`, false, c.signal);
    return;
  }
  const url = (action: string) =>
    `/api/routines/${encodeURIComponent(machine)}/${encodeURIComponent(name)}/${action}`;
  const after = clone(c.setup);
  const raw = rawOf(c);
  const memory = {
    ...(keep.tidy.mode !== after.tidy.mode && { mode: after.tidy.mode }),
    ...(!same(keep.tidy.schedule, after.tidy.schedule) && {
      schedule: after.tidy.schedule,
    }),
  };
  // Each post, and what it makes of the settings that the routine has.
  const posts: [string, object, () => void][] = [
    ...(Object.keys(formDelta(keep.form, after.form)).length
      ? [
          [
            "set",
            { change: formDelta(keep.form, after.form) },
            () => {
              keep.form = clone(after.form);
            },
          ] as [string, object, () => void],
        ]
      : []),
    ...(keep.trial !== after.trial
      ? [
          [
            "trial",
            { on: after.trial },
            () => {
              keep.trial = after.trial;
            },
          ] as [string, object, () => void],
        ]
      : []),
    ...(keep.soft !== after.soft
      ? [
          [
            "limits",
            { soft: after.soft },
            () => {
              keep.soft = after.soft;
            },
          ] as [string, object, () => void],
        ]
      : []),
    ...(!same(keep.approver, after.approver)
      ? [
          [
            "approver",
            after.approver ?? { model: null, effort: null },
            () => {
              keep.approver = clone(after.approver);
            },
          ] as [string, object, () => void],
        ]
      : []),
    ...(Object.keys(memory).length
      ? [
          [
            "memory",
            memory,
            () => {
              keep.tidy = clone(after.tidy);
            },
          ] as [string, object, () => void],
        ]
      : []),
  ];
  c.busy = true;
  askSay("");
  echo(`Changing ${name}…`, false, c.signal);
  try {
    for (const [action, body, took] of posts) {
      const json = await postJson<RoutinesJson>(url(action), body, c.signal);
      took();
      apply({ type: "routines", routines: json });
    }
    // The segments that show are his to finish too.
    if (!same(c.setup, after) || !same(rawOf(c), raw) || c.segments) {
      const why = `Changed ${name}: ${words.join(", ")}. What you changed or typed meanwhile stays.`;
      if (shown === c && askOpen()) {
        askSay(why);
        askAgain();
      } else echo(why, false, c.signal);
      return;
    }
    forget(c);
    if (shown === c) close();
    echo(`Changed ${name}: ${words.join(", ")}`, false, c.signal);
  } catch (err) {
    echo("", false, c.signal);
    const why = `Could not change ${name}: ${errorMessage(err)}`;
    if (shown === c && askOpen()) {
      askSay(why);
      askAgain();
    } else echo(why, true, c.signal);
  } finally {
    c.busy = false;
  }
}

/**
 * Asks how to change the routine: the list of its settings with their
 * values, or, with `step`, that setting's question at once; RET comes back
 * to the list. Changes that he left unsaved come back, on top of what the
 * routine's settings became meanwhile.
 */
export function changeRoutine(
  view: RoutineView,
  signal: AbortSignal,
  step?: ChangeStep,
): void {
  const form = view.form;
  if (!form) {
    echo(
      form === null
        ? `${view.name}'s ROUTINE.md does not parse: its keeper or a hand mends it first`
        : `${view.machine}'s ama sends no settings yet: its next live sync brings them`,
      false,
      signal,
    );
    return;
  }
  const key = routineKey(view);
  const before = setupOf(view, form);
  let c = changes.get(key);
  const moved = !!c?.keep && !same(c.keep, before);
  if (c?.keep && moved) rebase(c, c.keep, before);
  // The page may have made his changes meanwhile: then nothing comes back.
  if (c && !c.busy && !unsaved(c, before)) {
    forget(c);
    c = undefined;
  }
  if (c)
    echo(
      `Your changes of ${view.name} came back${moved ? `, on top of its settings now` : ""}: C-c C-k drops them`,
      false,
      signal,
    );
  c ??= {
    view,
    signal,
    setup: clone(before),
    keep: before,
    machine: view.machine,
    checks: triggerOf(view) === "on",
    typed: {},
    limits: limitTexts(form),
    built: null,
    segments: null,
    sandbox: form.sandbox,
    at: "list",
    busy: false,
  };
  c.view = view;
  c.signal = signal;
  changes.set(key, c);
  shown = c;
  modelsOf(view.machine);
  signal.addEventListener(
    "abort",
    () => {
      if (shown === c && c.signal === signal) close();
    },
    { once: true },
  );
  showChange(step ?? "list");
}
