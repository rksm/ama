// Starting and changing a routine, and the forms of the Routines pages
// (ROUTINES.org, "The pages"):
//
// - "Start routine" (the palette's routine-start, c on the Ledger) is a
//   short run of questions in the question box (routine-ask.ts), each with
//   a default, so RET walks the quick path: the task, the name and the
//   machine, how it wakes, when, what its runs use, its limits, what they
//   reach, and a review of the whole routine before it starts. ama makes a
//   routine from a schedule or a deadline and the task, and turns it on
//   without a keeper (D69); or the server makes the routine and its keeper
//   (D2), who gets the task, and whose conversation then shows. Leaving
//   keeps the answers, and routine-start brings them back.
// - "Change routine" (e on a routine) lists its settings with their values;
//   picking one asks its question, and RET comes back to the list, which
//   then offers to save what changed. Save sends only that: `ama routine
//   set` for ROUTINE.md and SANDBOX.yaml, and the actions of the switches
//   that its record holds (trial, soft limits, approver, and the tidy of
//   memory.md, D75), so a setting that he left alone keeps its line.
// - "Rename routine": its new name, by the same rule. The machine moves
//   the routine (`ama routine rename`), and the window shows it at its new
//   address.
// - A correction of a run's result, from the log book's "wrong": Robert's
//   one line, and where it goes (D6, D7): the run that erred, by default,
//   the keeper, or a new agent with a profile, a model, and an effort that
//   he picks (D19).
//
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
  maySays,
  ROUTINE_LIMITS,
  type RoutineForm,
  type RoutineLimit,
  type RoutineView,
  routineAddress,
  routineKey,
  routineNameError,
  scheduleOf,
  scheduleText,
  TIDY_DEFAULT,
  type TidySetting,
} from "../view/routines.ts";
import { conversationAddress } from "../view/view.ts";
import { getJson, postJson } from "./agent-panel.ts";
import { go } from "./frame.ts";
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
import { routineAction, tidyNow } from "./routines-actions.ts";
import { clock, tidyOf, tidySchedule } from "./routines-text.ts";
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
  /** Whether a watch script makes its events: a due time is a check then, which the runs a day do not hold back. */
  checks: boolean;
  /** What he typed in each question, kept when he leaves. */
  typed: Record<string, string>;
  /** The limits' fields as he typed them. */
  limits: Record<RoutineLimit, string>;
  /** The schedule that the segments built last, which the "When" question offers. */
  built: ScheduleValue | null;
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

/** What a schedule writes into ROUTINE.md. */
const writes = (value: ScheduleValue) =>
  value.every ? `every: ${value.every}` : `cron: ${value.cron.join("; ")}`;

function whenWords(form: RoutineForm): string {
  const value = scheduleOfForm(form);
  const words = value ? scheduleWords(value) : "";
  if (!form.by) return words || "no schedule";
  return words
    ? `${words}, until a run that is not quiet, by ${form.by}`
    : `once, at ${form.by}`;
}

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
  const harness = harnessOf(form.profile);
  if (form.sandbox && harness !== "claude")
    return `outside the sandbox: only Claude Code has one, and its runs are on ${harness}`;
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

/** The settings that Change lists, each with its question's step. */
export type ChangeStep =
  | "task"
  | "when"
  | "runs-on"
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

/** A schedule that is due more often than the runs a day, for a routine whose due times are runs. */
function overLimit(
  a: Answers,
  value = scheduleOfForm(a.setup.form),
): { n: number; limit: number } | null {
  const n = value && perDay(value);
  const limit = a.setup.form.limits["runs-per-day"];
  return !a.checks && n && limit && n > limit ? { n, limit } : null;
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
    const limit = a.setup.form.limits["runs-per-day"];
    count.className = over ? "warn" : "dim";
    count.textContent = a.checks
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

function whenQuestion(k: Asking, prompt: string): Question {
  const a = k.answers;
  const form = a.setup.form;
  const take = (value: ScheduleValue) => {
    form.every = value.every;
    form.cron = value.cron;
    k.done();
  };
  const build = (value: ScheduleValue) => {
    a.built = clone(value);
    const builder = scheduleBuilder({
      value: a.built,
      onChange: (next) => {
        a.built = next;
        askAgain();
      },
    });
    ask(
      k.flow,
      question(
        k,
        {
          id: "when-builder",
          prompt,
          sub: "in segments: ←/→ between them, ↑/↓ change one, 1–7 the days, + a time",
          body: builder,
          foot: () => (a.built ? schedulePreview(a, a.built) : null),
          enter: () => {
            if (a.built) take(a.built);
          },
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
      aside: n === null ? undefined : `${n}${a.checks ? " checks" : ""} a day`,
      preview: () => schedulePreview(a, value),
      take: () => take(value),
      tab: () => build(value),
    };
  };
  return question(
    k,
    {
      id: "when",
      prompt,
      sub: "type 7, 7:30, 9 12 19, weekdays 7, 2h, 7am, or a cron line",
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
          out.push(offer("Your reading:", read.value, read.words));
          const over = overLimit(a, read.value);
          if (over)
            out.push({
              ...offer(undefined, read.value),
              label: `Allow ${over.n} runs a day`,
              detail: `and take ${read.words}: the limit is ${over.limit} now`,
              aside: undefined,
              tone: "fix",
              take: () => {
                allowRuns(a, over.n);
                take(read.value);
              },
            });
        }
        const now = scheduleOfForm(form);
        const kept = a.keep && scheduleOfForm(a.keep.form);
        if (a.built) out.push(offer("Built:", a.built));
        if (now) out.push(offer("Now:", now));
        if (kept) out.push(offer("Keep:", kept));
        // Presets that the typed words name, as "weekdays"; digits are a reading.
        const words = text.replace(/[^a-z\s]/gi, " ");
        for (const preset of SCHEDULE_PRESETS)
          if (matchesWords(preset.label, words))
            out.push(offer(undefined, preset.value, preset.label));
        // One choice per schedule: the first that offers it.
        return out.filter(
          (c, i) =>
            c.tone ||
            !out.slice(0, i).some((d) => !d.tone && d.detail === c.detail),
        );
      },
      start: (choices, text) => {
        if (text.trim()) return 0;
        const now = scheduleOfForm(form);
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
 * ("lean", "lean codex", or one of config.yaml's), an effort, and a model.
 * Another harness than the base's takes its own model and effort, unless
 * he names them.
 */
function readRunsOn(text: string, base: RunsOn): RunsOn | null {
  const words = text
    .toLowerCase()
    .split(/[\s·,]+/)
    .filter(Boolean);
  if (!words.length) return null;
  const own = Object.keys(store.config?.profiles ?? {});
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  let profile: string | null | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  for (const word of words) {
    if (word === "lean" || word === "routine") profile ??= null;
    else if (word === "routine-codex") profile = "routine-codex";
    else if (own.includes(word)) profile = word;
    else if (efforts.includes(word)) effort = word;
    else model = word;
  }
  if (words.includes("lean"))
    profile = words.includes("codex") ? "routine-codex" : null;
  const fresh = store.config?.routines.fresh;
  const next = profile === undefined ? base.profile : profile;
  const moved = harnessOf(next) !== harnessOf(base.profile);
  const own_ = (lean: string | null | undefined) =>
    next === null ? (lean ?? null) : null;
  return {
    profile: next,
    model: model ?? (moved ? own_(fresh?.model) : base.model),
    effort: effort ?? (moved || model ? own_(fresh?.effort) : base.effort),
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
        const choice = (pre: string | undefined, r: RunsOn): Choice => {
          const warning = modelWarning(r, lists);
          return {
            pre,
            label: runsOnWords(r),
            detail: warning ?? profileNote(r.profile),
            tone: warning ? "warn" : undefined,
            take: () => {
              Object.assign(form, r);
              k.done();
            },
            tab: () => askType(runsOnTyping(r)),
          };
        };
        const read = readRunsOn(text, form);
        const named = presets.filter((r) => matchesWords(runsOnWords(r), text));
        return [
          ...(read ? [choice("Your reading:", read)] : []),
          ...(read && !named.length ? presets : named).map((r) =>
            choice(
              same(r, pick(form))
                ? "Now:"
                : a.keep && same(r, pick(a.keep.form))
                  ? "Keep:"
                  : undefined,
              r,
            ),
          ),
        ];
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

/** The limits' names on the pages. */
const LIMIT_WORDS: Record<RoutineLimit, string> = {
  "runs-per-day": "runs a day",
  "dollars-per-week": "dollars a week",
  "dollars-per-run": "dollars a run",
  "max-minutes": "minutes a run",
};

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
        : a.checks
          ? `This schedule checks ${plural(n, "time")} a day; a run wakes only when events pass the gate.`
          : `This schedule wakes ${plural(n, "time")} a day.`;
    const runs = Number(a.limits["runs-per-day"]);
    const over = !a.checks && n !== null && runs > 0 && n > runs;
    warn.hidden = !over;
    (warn.firstElementChild as HTMLElement).textContent =
      `${value ? scheduleWords(value) : ""} is ${n} runs a day, and the limit is ${runs}.`;
    allow.textContent = `Allow ${n}`;
  };
  element.addEventListener("input", (e) => {
    const target = e.target as HTMLInputElement;
    a.limits[target.name as RoutineLimit] = target.value;
    show();
  });
  allow.addEventListener("click", () => {
    if (n === null) return;
    input("runs-per-day").value = String(n);
    a.limits["runs-per-day"] = String(n);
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
        focus: () => input("runs-per-day").select(),
      },
      enter: () => {
        const limits = { ...form.limits };
        for (const limit of Object.keys(LIMIT_WORDS) as RoutineLimit[]) {
          const text = a.limits[limit].trim();
          if (text === "") {
            const kept = a.keep?.form.limits[limit];
            if (kept === undefined) delete limits[limit];
            else limits[limit] = kept;
          } else if (Number(text) > 0) limits[limit] = Number(text);
          else {
            input(limit).focus();
            return askSay(`A limit is a number above 0, not ${text}.`);
          }
        }
        form.limits = limits;
        k.done();
      },
    },
    [
      ["TAB", "next field"],
      ["RET", "take all"],
    ],
  );
}

function accessQuestion(k: Asking, keeper: boolean): Question {
  const form = k.answers.setup.form;
  const keep = k.answers.keep?.form;
  const set = (sandbox: boolean, domains: string[]) => () => {
    form.sandbox = sandbox;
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
            "its commands write only its own files; the keeper adds the hosts that its watch needs",
          take: set(true, []),
        },
        { ...outside, num: "2" },
      ],
      start: () => (form.sandbox ? 0 : 1),
    });
  const harness = harnessOf(form.profile);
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
      text: k.answers.typed.access ?? form.domains.join(" "),
      typed: (text) => {
        k.answers.typed.access = text;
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
      start: (choices, text) =>
        form.sandbox || text.trim() ? 0 : choices.length - 1,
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
        // A time or cron lines: no word of the choices is all digits.
        if (/\d/.test(text)) {
          const { every, cron } = scheduleOf(text);
          const schedule = every ? { every } : { cron };
          out.push({
            pre: "Your reading:",
            name: "when",
            label: tidySchedule(schedule),
            detail: every ? `every ${every}` : cron.join("; "),
            take: () => {
              tidy.schedule = schedule;
              k.done();
            },
          });
          return out;
        }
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
                ? "by itself, with an undo (default)"
                : "after your Apply",
            detail: `${mode === tidy.mode ? "now · " : ""}${mode === "auto" ? "it asks you when it changes your lines, drops over a third, or flags a line" : "each tidy waits for you in the routine's Now"}`,
            take: () => {
              tidy.mode = mode;
              k.done();
            },
          });
        return out.filter((c) =>
          matchesWords(`${c.name ?? ""} ${c.label}`, text),
        );
      },
      start: (choices) =>
        Math.max(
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

type Wakes = "schedule" | "watch" | "reminder" | "until";
type StartStep =
  | "task"
  | "name"
  | "wakes"
  | "when"
  | "by"
  | "runs-on"
  | "limits"
  | "access"
  | "watches"
  | "review"
  | "memory";

const WAKES: { id: Wakes; label: string; detail: string; words: string }[] = [
  {
    id: "schedule",
    label: "On a schedule",
    detail: "ama runs the task at set times; it turns on at once",
    words: "on a schedule",
  },
  {
    id: "watch",
    label: "When something happens",
    detail:
      "a keeper writes a watch with you, as of mail, Slack, or a web page; it stays off until you turn it on",
    words: "when something happens",
  },
  {
    id: "reminder",
    label: "Once, at a time",
    detail: "a reminder: one run at that time",
    words: "once",
  },
  {
    id: "until",
    label: "Until something happens, by a deadline",
    detail:
      "it checks on a schedule until its first run that is not quiet, or the deadline",
    words: "until, by a deadline",
  },
];

const WATCHES: [string, string][] = [
  ["mail", "new mails in your inboxes"],
  ["Slack", "channels and direct messages"],
  ["a web page", "a page that changes, as a shop or a tracking page"],
  ["a command's output", "a command it runs, as kubectl get pods"],
  ["something else", "you tell the keeper"],
];

const STEP_LABELS: Record<StartStep, string> = {
  task: "task",
  name: "name",
  wakes: "wakes",
  when: "when",
  by: "by",
  "runs-on": "runs on",
  limits: "limits",
  access: "access",
  watches: "watches",
  review: "review",
  memory: "memory",
};

interface Start extends Answers {
  name: string;
  /** Whether he gave the name; else it follows the task. */
  named: boolean;
  wakes: Wakes;
  /** What a keeper's routine watches, and his hint for the keeper. */
  watch: string;
  hint: string;
  at: StartStep;
  seen: Set<StartStep>;
  /** Shows the new routine's page, or its keeper's conversation. */
  show: (address: string) => void;
  busy: boolean;
}

/** The answers of the routine that he started last, which a leave keeps for the next routine-start. */
let start: Start | null = null;

const stepsOf = (wakes: Wakes): StartStep[] =>
  wakes === "watch"
    ? ["task", "name", "wakes", "watches", "access", "review"]
    : wakes === "reminder"
      ? ["task", "name", "wakes", "by", "runs-on", "access", "review"]
      : wakes === "until"
        ? [
            "task",
            "name",
            "wakes",
            "when",
            "by",
            "runs-on",
            "limits",
            "access",
            "review",
          ]
        : [
            "task",
            "name",
            "wakes",
            "when",
            "runs-on",
            "limits",
            "access",
            "review",
          ];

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
  if (step === "wakes") return WAKES.find((w) => w.id === s.wakes)?.words ?? "";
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
    return stepsOf(s.wakes).map((step) => ({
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
    const steps = stepsOf(s.wakes);
    const next = steps[steps.indexOf(s.at) + by];
    if (!next) return;
    if (by > 0 && !s.seen.has(next))
      return askSay("Answer this one first: RET takes the selected answer.");
    showStart(next);
  },
  commit: () => void startIt(),
  drop: () => {
    start = null;
    closeAsk();
    echo("Dropped the answers of the routine you started");
  },
  leave: () => {
    closeAsk();
    if (start)
      echo(
        `Your answers stay: routine-start brings them back, and C-c C-k there drops them`,
      );
  },
};

/** After an answer: the next step, or the review after one that the review opened. */
function nextStep(): void {
  const s = start;
  if (!s) return;
  const steps = stepsOf(s.wakes);
  const at = steps.indexOf(s.at);
  showStart(
    at < 0 || s.seen.has("review") ? "review" : (steps[at + 1] ?? "review"),
  );
}

function showStart(step: StartStep): void {
  const s = start;
  if (!s) return;
  s.at = step;
  s.seen.add(step);
  const k: Asking = {
    flow: startFlow,
    answers: s,
    done: nextStep,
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
    case "wakes":
      return question(k, {
        id: "wakes",
        prompt: "How does it wake?",
        sub: "1–4 pick one",
        choices: () =>
          WAKES.map((w, i) => ({
            num: String(i + 1),
            label: w.label,
            detail: w.detail,
            take: () => {
              s.wakes = w.id;
              s.checks = false;
              k.done();
            },
          })),
        start: () => WAKES.findIndex((w) => w.id === s.wakes),
      });
    case "when":
      return whenQuestion(
        k,
        s.wakes === "until"
          ? "How often should it check until the deadline?"
          : "When should it run?",
      );
    case "by":
      return s.wakes === "reminder"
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
      return accessQuestion(k, s.wakes === "watch");
    case "memory":
      return memoryQuestion(k, null);
    case "watches":
      return question(
        k,
        {
          id: "watches",
          prompt: "What does it watch?",
          sub: "the keeper writes the watch with you; what you type goes to it as a hint",
          field: "line",
          text: s.typed.watches ?? "",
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
  const keeper = s.wakes === "watch";
  const steps = stepsOf(s.wakes).filter((step) => step !== "review");
  return question(
    k,
    {
      id: "review",
      prompt: keeper ? `Start ${s.name} with a keeper?` : `Start ${s.name}?`,
      sub: "RET starts; a digit goes back to a step",
      choices: () => {
        const form = s.setup.form;
        const over = keeper || s.wakes === "reminder" ? null : overLimit(s);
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
              ? "The keeper talks it through with you, writes the watch, and proposes the limits. The routine stays off until you turn it on."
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
                      : step === "wakes"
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
  const keeper = s.wakes === "watch";
  const schedule =
    s.wakes === "schedule" || s.wakes === "until" ? scheduleText(form) : "";
  const by = s.wakes === "reminder" || s.wakes === "until" ? form.by : null;
  const missing: [StartStep, string] | null = !form.task.trim()
    ? ["task", "Say what it should do first: a run starts from this text."]
    : nameProblem(s.name, s.machine)
      ? ["name", `The name: ${nameProblem(s.name, s.machine)}`]
      : !keeper && s.wakes !== "reminder" && !schedule
        ? ["when", "Give it a schedule: RET takes the selected one."]
        : !keeper && s.wakes !== "schedule" && !by
          ? ["by", "Give it a date and time."]
          : null;
  if (missing) {
    showStart(missing[0]);
    return askSay(missing[1]);
  }
  // The sandbox is Claude Code's own (D13).
  const sandbox =
    form.sandbox && (keeper || harnessOf(form.profile) === "claude");
  const task = keeper
    ? `${form.task}${s.watch && s.watch !== "something else" ? `\n\nIt watches ${s.watch}.` : ""}${s.hint ? `\n\nA hint: ${s.hint}` : ""}`
    : form.task;
  const body = keeper
    ? { sandbox, task }
    : {
        sandbox,
        task,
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
  askSay("");
  echo(`Starting the routine ${name} on ${machine}…`);
  try {
    const { keeper: id } = await postJson<{ keeper: string | null }>(
      `${url}/start`,
      body,
    );
    if (start === s) start = null;
    closeAsk();
    if (id !== null) {
      echo(`Started ${name}: its keeper ${id} builds it with you`);
      s.show(conversationAddress(machine, id));
      return;
    }
    // The tidy is the record's, which the routine has once it is on.
    if (!same(s.setup.tidy, TIDY_DEFAULT))
      await postJson(`${url}/memory`, s.setup.tidy).catch((err) =>
        echo(
          `${name}: its tidy stays every 7 days: ${errorMessage(err)}`,
          true,
        ),
      );
    echo(`Started ${name}, without a keeper`);
    s.show(routineAddress({ machine, name }));
  } catch (err) {
    echo("");
    const why = `Could not start ${name}: ${errorMessage(err)}`;
    if (start === s && askOpen()) askSay(why);
    else echo(why, true);
  } finally {
    s.busy = false;
  }
}

/**
 * Asks for a new routine, from its task to its review. `show` shows the
 * conversation of the keeper that the server started, or the page of a
 * routine that started without a keeper. The answers of a start that he
 * left come back.
 */
export function askStartRoutine(show: (address: string) => void): void {
  if (start) {
    start.show = show;
    echo(
      `Your answers came back${start.name ? `: ${start.name}` : ""}, at ${STEP_LABELS[start.at]}. C-c C-k drops them.`,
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
    name: "",
    named: false,
    wakes: "schedule",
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
  at: ChangeStep | "list" | "by";
  busy: boolean;
}

/** The changes that he left unsaved, by routine: e brings them back. */
const changes = new Map<string, Change>();
let changing: Change | null = null;

/** A routine's settings from its view: its ROUTINE.md and SANDBOX.yaml, and its record's switches. */
const setupOf = (view: RoutineView, form: RoutineForm): Setup => ({
  form: clone(form),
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
    const c = changing;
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
    if (changing?.at !== "list") showChange("list");
  },
  commit: () => {
    if (changing) void save(changing);
  },
  drop: () => {
    const c = changing;
    if (!c) return;
    changes.delete(routineKey(c.view));
    changing = null;
    closeAsk();
    echo(`Dropped the changes of ${c.view.name}`, false, c.signal);
  },
  leave: () => {
    const c = changing;
    closeAsk();
    if (!c?.keep) return;
    if (changeWords(c.keep, c.setup).length)
      echo(
        `Your changes of ${c.view.name} stay: e brings them back, and C-c C-k there drops them`,
        false,
        c.signal,
      );
    else changes.delete(routineKey(c.view));
  },
};

function showChange(at: ChangeStep | "list" | "by"): void {
  const c = changing;
  if (!c?.keep) return;
  if (RECORD_STEPS.includes(at as ChangeStep) && !c.view.record) {
    if (!askOpen()) showChange("list");
    askSay(
      `${c.view.name} is off: P on its page turns it on, and then its ${at} changes here.`,
    );
    return;
  }
  c.at = at;
  const toList = () => showChange("list");
  const k: Asking = {
    flow: changeFlow,
    answers: c,
    // A once routine's deadline comes after its schedule.
    done: () =>
      at === "when" && c.setup.form.by ? showChange("by") : toList(),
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
                        : memoryQuestion(k, { view: c.view, signal: c.signal }),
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
          if (over)
            out.push({
              label: `Allow ${over.n} runs a day, and save`,
              detail: `${whenWords(c.setup.form)} is ${over.n} runs a day; the limit is ${over.limit}`,
              tone: "fix",
              take: () => {
                allowRuns(c, over.n);
                void save(c);
              },
            });
          out.push({
            label: what,
            detail: over
              ? `It may wait: ${whenWords(c.setup.form)} is ${over.n} runs a day, past its limit of ${over.limit}.`
              : "They hold from the next check and run on.",
            tone: over ? "warn" : "go",
            aside: "C-c C-c",
            take: () => void save(c),
          });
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
 * changes that it did not take yet.
 */
async function save(c: Change): Promise<void> {
  const keep = c.keep;
  if (!keep || c.busy) return;
  const { name, machine } = c.view;
  const words = changeWords(keep, c.setup);
  if (!words.length) {
    changes.delete(routineKey(c.view));
    closeAsk();
    echo(`${name}: nothing changed`, false, c.signal);
    return;
  }
  const url = (action: string) =>
    `/api/routines/${encodeURIComponent(machine)}/${encodeURIComponent(name)}/${action}`;
  const after = c.setup;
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
    changes.delete(routineKey(c.view));
    if (changing === c) {
      changing = null;
      closeAsk();
    }
    echo(`Changed ${name}: ${words.join(", ")}`, false, c.signal);
  } catch (err) {
    echo("", false, c.signal);
    askSay(`Could not change ${name}: ${errorMessage(err)}`);
    askAgain();
  } finally {
    c.busy = false;
  }
}

/**
 * Asks how to change the routine: the list of its settings with their
 * values, or, with `step`, that setting's question at once; RET comes back
 * to the list. Changes that he left unsaved come back, while the routine's
 * settings are still those that they started from.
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
  if (c?.keep && !same(c.keep, before)) c = undefined;
  if (c)
    echo(
      `Your changes of ${view.name} came back: C-c C-k drops them`,
      false,
      signal,
    );
  c ??= {
    view,
    signal,
    setup: clone(before),
    keep: before,
    machine: view.machine,
    checks: view.files.some((f) =>
      [`${view.folder}/watch`, `${view.folder}/listen`].includes(f),
    ),
    typed: {},
    limits: limitTexts(form),
    built: null,
    at: "list",
    busy: false,
  };
  c.view = view;
  c.signal = signal;
  changes.set(key, c);
  changing = c;
  modelsOf(view.machine);
  signal.addEventListener(
    "abort",
    () => {
      if (changing === c) {
        changing = null;
        closeAsk();
      }
    },
    { once: true },
  );
  showChange(step ?? "list");
}

// ---------------------------------------------------------------------------
// Rename, allow a command, and correct a result: dialogs

function dialog(id: string, html: string): HTMLDialogElement {
  const node = document.createElement("dialog");
  node.id = id;
  node.className = "modal confirm routine-form";
  node.innerHTML = `<form method="dialog">${html}</form>`;
  // C-g closes the form as ESC does. The page's key handler on document
  // leaves a key that a dialog took.
  node.addEventListener("keydown", (e) => {
    if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === "g") {
      e.preventDefault();
      node.close();
      // The dialog gives the focus back, and after a close inside a keydown
      // Chrome on Linux types nothing into that field until it gets the
      // focus anew (docs/lessons.md), as closePalette does.
      const back = document.activeElement;
      if (back instanceof HTMLElement && back !== document.body) {
        back.blur();
        back.focus();
      }
    }
  });
  document.body.append(node);
  return node;
}

const field = <T extends HTMLElement>(node: HTMLElement, name: string) =>
  node.querySelector(`[name="${name}"]`) as T;

/** The rule of a routine's name, as the rename form shows it. */
const NAME_RULE = `1 to 24 lowercase letters, digits, and "-", not "-" first.`;

const renameDialog = dialog(
  "routine-rename-dialog",
  `<strong>Rename routine</strong>
  <p class="muted">ama moves its folder, its SANDBOX.yaml entry, and its record to the new name in one commit, and its listener starts again under it. Its past runs and its keeper keep their old names. It refuses while a run or the keeper is open.</p>
  <label>Name <input type="text" name="name" maxlength="24" spellcheck="false" autocomplete="off" /></label>
  <p class="muted" data-hint></p>
  <div class="panel-row">
    <button type="submit" value="rename">Rename</button>
    <button type="submit" value="cancel">Cancel</button>
  </div>`,
);
const renameHint = renameDialog.querySelector("[data-hint]") as HTMLElement;

const allowDialog = dialog(
  "routine-allow-dialog",
  `<strong data-title></strong>
  <p class="muted">A run runs a command that the rule matches without asking you, from the next run on. A rule is a command as Claude Code's rules read it, and a * in it stands for any text: <code>git log *</code> is git log with any arguments.</p>
  <label>Rule <input type="text" name="rule" maxlength="2000" spellcheck="false" autocomplete="off" /></label>
  <p class="muted" data-hint></p>
  <div class="panel-row">
    <button type="submit" value="allow">Allow</button>
    <button type="submit" value="cancel">Cancel</button>
  </div>`,
);
const allowHint = allowDialog.querySelector("[data-hint]") as HTMLElement;

const correctDialog = dialog(
  "routine-correct-dialog",
  `<strong>Correct a result</strong>
  <p data-run></p>
  <label>What was wrong <textarea name="line" rows="2" maxlength="2000" placeholder="such as: Kfz letters go to Auto/Versicherung"></textarea></label>
  <fieldset>
    <legend>Send it to</legend>
    <label><input type="radio" name="to" value="run" checked /> The run that erred</label>
    <small>It still has its context, repairs what it did, and writes the rule into memory.md.</small>
    <label><input type="radio" name="to" value="keeper" /> The keeper</label>
    <small data-keeper></small>
    <label><input type="radio" name="to" value="new" /> A new agent</label>
    <small>It gets a summary of the issue and a link to the run's conversation.</small>
    <div class="agent-fields">
      <label>Profile <select name="profile"></select></label>
      <label>Model <input type="text" name="model" placeholder="the profile's" spellcheck="false" autocomplete="off" /></label>
      <label>Effort <input type="text" name="effort" placeholder="the model's" spellcheck="false" autocomplete="off" /></label>
    </div>
  </fieldset>
  <div class="panel-row">
    <button type="submit" value="send">Send</button>
    <button type="submit" value="cancel">Cancel</button>
  </div>`,
);

/** The rename that the open form asks for: its routine, and the window that shows it after. */
let renaming: {
  root: HTMLElement;
  view: RoutineView;
  signal: AbortSignal;
} | null = null;

/**
 * Asks for a new name of the routine, with its name filled in, renames it
 * on its machine, and shows it at its new address in the window of `root`.
 * A refusal of the machine shows as the action's error.
 */
export function renameRoutine(
  root: HTMLElement,
  view: RoutineView,
  signal: AbortSignal,
): void {
  const name = field<HTMLInputElement>(renameDialog, "name");
  name.value = view.name;
  renameHint.textContent = NAME_RULE;
  renaming = { root, view, signal };
  signal.addEventListener("abort", () => {
    if (renaming?.signal === signal) renameDialog.close();
  });
  renameDialog.showModal();
  name.select();
}

renameDialog.querySelector("form")?.addEventListener("submit", (e) => {
  const ask = renaming;
  if ((e.submitter as HTMLButtonElement | null)?.value !== "rename" || !ask)
    return;
  const to = field<HTMLInputElement>(renameDialog, "name").value.trim();
  const bad =
    to === ask.view.name ? `${to} is its name already.` : routineNameError(to);
  if (bad) {
    // The dialog stays open with what is wrong.
    e.preventDefault();
    renameHint.textContent = bad;
    return;
  }
  void (async () => {
    const { root, view, signal } = ask;
    echo(`Renaming ${view.name} to ${to}…`, false, signal);
    try {
      const json = await postJson<RoutinesJson>(
        `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/rename`,
        { to },
        signal,
      );
      // The new address finds the routine at once, before the stream
      // brings the routines to every view.
      apply({ type: "routines", routines: json });
      echo(`Renamed ${view.name} to ${to}`, false, signal);
      go(root, routineAddress({ machine: view.machine, name: to }));
    } catch (err) {
      echo(`${view.name}: ${errorMessage(err)}`, false, signal);
    }
  })();
});

/** The routine that the open form allows a command for. */
let allowing: { view: RoutineView; signal: AbortSignal } | null = null;

/**
 * Asks for a rule and puts it into may.run of the routine's ROUTINE.md.
 * Where the routine's runs do not take the rules, the form says so and
 * still takes the rule. It stays open, with the machine's refusal, until
 * the machine took the rule.
 */
export function allowCommand(view: RoutineView, signal: AbortSignal): void {
  const rule = field<HTMLInputElement>(allowDialog, "rule");
  rule.value = "";
  (allowDialog.querySelector("[data-title]") as HTMLElement).textContent =
    `Allow a command for ${view.name}`;
  const says = maySays(view);
  allowHint.textContent =
    says === "nothing"
      ? `${view.name}'s runs ask nothing now, so the rule changes nothing until they run on a profile that asks, such as lean (Claude Code).`
      : says === "own"
        ? `${view.name}'s runs are on ${view.asks?.harness}, which takes no rules: the rule changes nothing until they run on Claude Code.`
        : "";
  allowing = { view, signal };
  signal.addEventListener("abort", () => {
    if (allowing?.signal === signal) allowDialog.close();
  });
  allowDialog.showModal();
  rule.focus();
}

allowDialog.querySelector("form")?.addEventListener("submit", (e) => {
  const ask = allowing;
  if ((e.submitter as HTMLButtonElement | null)?.value !== "allow" || !ask)
    return;
  e.preventDefault();
  const rule = field<HTMLInputElement>(allowDialog, "rule").value.trim();
  if (!rule) {
    allowHint.textContent = "Give a command, such as git log *.";
    return;
  }
  void (async () => {
    const { view, signal } = ask;
    try {
      const json = await postJson<RoutinesJson>(
        `/api/routines/${encodeURIComponent(view.machine)}/${encodeURIComponent(view.name)}/may`,
        { rule },
        signal,
      );
      apply({ type: "routines", routines: json });
      allowDialog.close();
      echo(
        `Allowed ${rule} for ${view.name}: from its next run on`,
        false,
        signal,
      );
    } catch (err) {
      allowHint.textContent = `Could not allow ${rule}: ${errorMessage(err)}`;
    }
  })();
});

/** The correction that the open form sends. */
let correcting: { view: RoutineView; run: number; signal: AbortSignal } | null =
  null;

/** Opens the correction of run `run` of `view`, with the run that erred as the target (D6). */
export function askCorrection(
  view: RoutineView,
  run: number,
  signal: AbortSignal,
): void {
  const found = view.runs.find((r) => r.n === run);
  (correctDialog.querySelector("[data-run]") as HTMLElement).innerHTML =
    `Run ${run} of <b>${esc(view.name)}</b>${found?.line ? `: ${esc(found.line)}` : ""}`;
  field<HTMLTextAreaElement>(correctDialog, "line").value = "";
  const keeper = view.record?.keeper ?? null;
  const toKeeper = correctDialog.querySelector(
    'input[value="keeper"]',
  ) as HTMLInputElement;
  toKeeper.disabled = keeper === null;
  (correctDialog.querySelector("[data-keeper]") as HTMLElement).textContent =
    keeper
      ? `${keeper} gets a summary of the issue and a link to the run's conversation, and can change the scripts and the settings.`
      : "The routine has no keeper.";
  (
    correctDialog.querySelector('input[value="run"]') as HTMLInputElement
  ).checked = true;
  const profiles = Object.keys(store.config?.profiles ?? {});
  field<HTMLSelectElement>(correctDialog, "profile").innerHTML = profiles
    .map((p) => `<option>${esc(p)}</option>`)
    .join("");
  field<HTMLInputElement>(correctDialog, "model").value = "";
  field<HTMLInputElement>(correctDialog, "effort").value = "";
  correcting = { view, run, signal };
  signal.addEventListener("abort", () => {
    if (correcting?.signal === signal) correctDialog.close();
  });
  correctDialog.showModal();
  field<HTMLTextAreaElement>(correctDialog, "line").focus();
}

correctDialog.querySelector("form")?.addEventListener("submit", (e) => {
  const ask = correcting;
  if ((e.submitter as HTMLButtonElement | null)?.value !== "send" || !ask)
    return;
  const line = field<HTMLTextAreaElement>(correctDialog, "line").value.trim();
  if (!line) {
    e.preventDefault();
    field<HTMLTextAreaElement>(correctDialog, "line").focus();
    return;
  }
  const kind = (
    correctDialog.querySelector('input[name="to"]:checked') as HTMLInputElement
  ).value;
  const text = (name: string) =>
    field<HTMLInputElement>(correctDialog, name).value.trim() || null;
  const to =
    kind === "new"
      ? {
          kind,
          profile: field<HTMLSelectElement>(correctDialog, "profile").value,
          model: text("model"),
          effort: text("effort"),
        }
      : { kind };
  void routineAction(
    ask.view,
    "correct",
    { run: ask.run, line, to },
    `Sent the correction of run ${ask.run}`,
    ask.signal,
  );
});
