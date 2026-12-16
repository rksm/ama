// The routines of the machines, for the Routines pages (ROUTINES.org, "The
// pages"): GET /api/routines and the routes of the pages' actions.
//
// For a machine whose feed sends the `routines` table (DATA-FEED.org,
// "Routines"), the server keeps the machine's slim indicator rows from its
// feed copy and builds the pages' "routines" change from them without a
// minute poll. While a Routines page holds a detail lease (POST
// /api/routines/watch), the server fetches full RoutineViews once with
// `list --if-changed` and then refreshes only changed routines with
// `show`, dropping back to rows when the lease ends. For an older machine
// whose feed lacks the table, it keeps reading `ama routine list` each
// minute while a frame page is open. The backend is the one seam to the
// machine: machineRoutines runs `ama routine` there, and tests pass
// fixtureRoutinesBackend (fixtures/routines.ts).

import { errorMessage } from "../shared/errors.ts";
import {
  asRoutineChange,
  type EventLine,
  HOST_NAME,
  isCommitId,
  type ModelEffort,
  type RemovedRoutine,
  ROUTINE_LIMITS,
  type RoutineChange,
  type RoutineFeedRow,
  type RoutineLimit,
  type RoutineView,
  removedFeedKey,
  routineNameError,
  routineRowFromView,
  routineRowState,
  routineViewFromRow,
  runAgentId,
  scheduleOf,
  type TidySetting,
  type TriggerChange,
  workspaceProblem,
} from "../view/routines.ts";
import type {
  RoutineStatsJson,
  RoutinesStatsJson,
} from "../view/stats-routines.ts";
import { findMachine } from "../view/view.ts";
import { parseDuration } from "../view/waits.ts";
import { errorResponse } from "./checks.ts";
import { approverChoice } from "./config.ts";
import {
  CommandFailed,
  type MachineClient,
  type Target,
  Unreachable,
} from "./machine.ts";
import type { Store } from "./state.ts";

/** What GET /api/routines answers, and the change "routines" carries. */
export interface RoutinesJson {
  /** The routines of every machine that answered, each with its machine's label. */
  routines: RoutineView[];
  /**
   * The machines whose routines the server could not read, with why, and
   * when it read the routines that it still shows of each, or null for none.
   */
  errors: { machine: string; error: string; since: number | null }[];
  /** The routines that Robert removed, of the same machines, whose pages say so. */
  removed: RemovedRoutine[];
  /** When the server read them, or 0 before the first read. */
  at: number;
}

/**
 * The machine's side of the pages: one function per read and per action.
 * Each action names the routine by its name on the target's machine.
 */
/** A machine's routines, and those that Robert removed there. */
type RoutineList = { routines: RoutineView[]; removed: RemovedRoutine[] };

/** Events forwarded from a machine's feed (records.ts) to Routines. */
export type RoutineFeedEvent =
  | { type: "snapshot"; facts: boolean }
  | { type: "routines-ready"; rows: [string, RoutineFeedRow][] }
  | { type: "routine"; key: string; row: RoutineFeedRow | null }
  | { type: "offline"; reason: string };

export interface RoutinesBackend {
  list(target: Target): Promise<RoutineList>;
  /** Full view of one routine (`ama routine show NAME`), for on-demand detail and post-action refresh. */
  show(target: Target, name: string): Promise<RoutineView>;
  /** The line of one event as the script or the inbox gave it, which the list leaves out. */
  event(target: Target, name: string, id: string): Promise<EventLine>;
  /** The diff of a commit in the routine's folder, for the log book's change entries. */
  diff(target: Target, name: string, commit: string): Promise<string>;
  /** Each routine's rows for the stats page (src/view/stats-routines.ts). */
  stats(target: Target): Promise<RoutineStatsJson[]>;
  /** Robert's silence: trigger scripts and listeners still run (with AMA_ROUTINE_SILENT=1), no triage, runs, or external alerts. */
  silent(target: Target, name: string, until: number | null): Promise<void>;
  /** Robert's pause: stops everything immediately until a time or for good with null. */
  pause(target: Target, name: string, until: number | null): Promise<void>;
  /** The end of silence or pause, with or without a catch-up of the events that waited. */
  resume(target: Target, name: string, catchUp: boolean): Promise<void>;
  /** A run now, with the events that wait, or a scheduled one. */
  run(target: Target, name: string): Promise<void>;
  /** The trial's switch (D26). */
  trial(target: Target, name: string, on: boolean): Promise<void>;
  /** The switch of the limits between runs: soft ones warn, hard ones hold (limits.ts). */
  limits(target: Target, name: string, soft: boolean): Promise<void>;
  /** The routine's own approver of its script changes, or null to clear it (P25). */
  approver(
    target: Target,
    name: string,
    approver: ModelEffort | null,
  ): Promise<void>;
  /** Robert's answer to a script change that waits for him (P21, P25). */
  answer(
    target: Target,
    name: string,
    change: string,
    apply: boolean,
  ): Promise<void>;
  /** Robert read the routine's log book up to `until`. */
  read(target: Target, name: string, until: number): Promise<void>;
  /** A new routine: its keeper's agent ID (D2), or null for one that ama made from a schedule and a task. */
  start(
    target: Target,
    name: string,
    routine: NewRoutine,
  ): Promise<{ keeper: string | null }>;
  /**
   * Robert talks to the routine's keeper: it resumes, or starts when it is
   * missing. With addTrigger, what the new trigger should watch (D83): the
   * machine turns the trigger off first, and the keeper builds it.
   */
  keeper(
    target: Target,
    name: string,
    addTrigger: string | null,
  ): Promise<{ keeper: string }>;
  /** Robert's switch of the trigger, or its removal (D83). */
  trigger(target: Target, name: string, change: TriggerChange): Promise<void>;
  /** Robert's correction of a run's result (D6, D7, D19). */
  correct(target: Target, name: string, correction: Correction): Promise<void>;
  /** The undo of a change of the routine's folder by its commit: a Learned entry's, the approver's, or the keeper's (P21, D33). */
  undo(target: Target, name: string, commit: string): Promise<void>;
  /**
   * "Allow for this routine" (P10): yes to the permission request of the
   * run's agent `agent`, whose command goes into may.run.
   */
  allow(
    target: Target,
    name: string,
    agent: string,
    request: string,
  ): Promise<void>;
  /** A new name for the routine (`ama routine rename`): its folder, its record, its SANDBOX.yaml entry, and its listener. */
  rename(target: Target, name: string, to: string): Promise<void>;
  /** The removal of the routine (`ama routine remove`): its folder in one commit, and its record aside. */
  remove(target: Target, name: string): Promise<void>;
  /**
   * The move of the routine from `target`'s machine to `to`'s (moveRoutine):
   * resolves once `to` runs it, and throws with which machine holds it
   * otherwise.
   */
  move(target: Target, name: string, to: Target): Promise<void>;
  /** Takes a rule out of may.run (P10). */
  disallow(target: Target, name: string, rule: string): Promise<void>;
  /** Puts a rule into may.run, as Robert types it on the opened routine (`ama routine may NAME RULE`). */
  may(target: Target, name: string, rule: string): Promise<void>;
  /** "Change routine": the settings of its form that change (`ama routine set`). */
  set(target: Target, name: string, change: RoutineChange): Promise<void>;
  /** Robert's word on an outside action that may have run (P8): it happened, or it did not. */
  mark(target: Target, name: string, key: string, done: boolean): Promise<void>;
  /** "Tidy now" (D75): a tidy of memory.md at once, as Robert's word (`ama routine tidy`). */
  tidy(target: Target, name: string): Promise<TidyOutcome>;
  /** The mode or the schedule of the routine's tidy that Robert changes (`ama routine memory`). */
  memory(
    target: Target,
    name: string,
    change: Partial<TidySetting>,
  ): Promise<void>;
}

/** What a tidy at Robert's word came to (D75). */
export const TIDY_OUTCOMES = [
  "committed",
  "asks",
  "unchanged",
  "failed",
  "dropped",
] as const;

/** What a tidy at Robert's word came to, and one line for him, as `ama routine tidy NAME --json` prints it. */
export interface TidyOutcome {
  outcome: (typeof TIDY_OUTCOMES)[number];
  text: string;
}

/**
 * A new routine as "Start routine" asks for it (`ama routine create`): in
 * the sandbox or not (D9), and what it should do. Without a schedule, a
 * keeper builds it, and gets the task. With one, ama makes it from the
 * schedule and the task and turns it on, without a keeper.
 */
export interface NewRoutine {
  sandbox: boolean;
  task: string | null;
  /**
   * What its trigger should watch, a hint for the keeper (D83), or null for
   * a routine without a trigger. With it, ama starts the keeper, also for a
   * routine with a schedule, which then stays off until Robert turns it on;
   * of the schedule, the keeper gets only every, cron, late, and by.
   */
  trigger: string | null;
  /** The workspace that ROUTINE.md names (D79), or null for none. */
  workspace: string | null;
  schedule: {
    /** As ROUTINE.md takes each: every, such as 1d, or cron lines, and how late a missed cron time may run. */
    every: string | null;
    cron: string[];
    late: string | null;
    /** A once routine's deadline, such as 2026-12-12 18:00, or null. */
    by: string | null;
    /** The hosts that its sandboxed runs reach. */
    domains: string[];
    trial: boolean;
    /** The runs' profile, or null for the routines' own lean one. */
    profile: string | null;
    /** The runs' model and effort, or null for those of routines.new, or of the profile that he named. */
    model: string | null;
    effort: string | null;
    /** Each limit that he set; routines.new of the machine's config.yaml has the others. */
    limits: Partial<Record<RoutineLimit, number>>;
  } | null;
}

/** Where Robert sends a correction (D7): the run that erred, the keeper, or a new agent (D19). */
export type CorrectionTarget =
  | { kind: "run" }
  | { kind: "keeper" }
  | {
      kind: "new";
      profile: string;
      model: string | null;
      effort: string | null;
    };

/** Robert's correction of a run's result: his one line, and its target (D6, D7). */
export interface Correction {
  run: number;
  line: string;
  to: CorrectionTarget;
}

/**
 * How long a command that starts or resumes an agent may take: the keeper's
 * or a run's program takes up to two minutes to start, after the routine's
 * lock, which a tick may hold meanwhile. A tidy's model call takes as long.
 */
const AGENT_MS = 300_000;

/**
 * The fields that a machine whose ama predates them leaves out, until its
 * live sync brings them: no outside action waits there, its cost is not
 * known yet, "o" offers only the routine's folder, and the opened routine
 * lists only the events that wait.
 */
const OLDER: Pick<RoutineView, "unknown" | "cost" | "files" | "events"> = {
  unknown: [],
  events: [],
  files: [],
  cost: {
    since: null,
    dollars: { run: 0, triage: 0, approver: 0, tidy: 0 },
    triageCalls: 0,
    unpriced: [],
    week: 0,
    weekUnpriced: [],
  },
};

/** What a machine whose ama predates `ama routine list --if-changed` says to it. */
const OLDER_LIST = "Unknown option '--if-changed'";

/** What a machine whose ama predates `ama routine stats` says to it: it then has no rows. */
const OLDER_STATS = "no command routine stats";

/**
 * The machines' routines through their `ama routine` commands, which each
 * machine's client runs (machine.ts, run): `list --json` prints a
 * RoutineView per line. Over SSH, the machine's shell parses each word
 * again, so only words go as arguments: a routine's name, which act allows
 * only for a name that the machine printed or a new one that
 * routineNameError allows, and the checked words of the other actions.
 * Robert's own text goes on stdin.
 */
export function machineRoutines(
  machines: ReadonlyMap<string, MachineClient>,
): RoutinesBackend {
  const routine = (
    target: Target,
    args: string[],
    stdin = "",
    timeoutMs?: number,
  ) => {
    const machine = machines.get(target.id);
    if (!machine)
      throw new Error(`the machine ${target.label} is not followed`);
    return machine.run(["routine", ...args], stdin, timeoutMs);
  };
  /** The keeper that a command with --format json names. */
  const keeperOf = async (target: Target, args: string[], stdin = "") => {
    const { keeper } = JSON.parse(
      await routine(target, [...args, "--format", "json"], stdin, AGENT_MS),
    ) as { keeper: string };
    return { keeper };
  };
  const action = async (target: Target, args: string[]) => {
    await routine(target, args);
  };
  /** Each machine's last list, with the hash that the machine gave it. */
  const lists = new Map<string, { hash: string; list: RoutineList }>();
  return {
    async list(target) {
      const last = lists.get(target.id);
      const args = ["list", "--json", "--removed"];
      let out: string;
      try {
        out = await routine(target, [
          ...args,
          "--if-changed",
          last?.hash ?? "none",
        ]);
      } catch (err) {
        // A machine whose ama predates the flag lists them all each time.
        if (!errorMessage(err).includes(OLDER_LIST)) throw err;
        out = await routine(target, args);
      }
      const routines: RoutineView[] = [];
      const removed: RemovedRoutine[] = [];
      let hash: string | null = null;
      for (const line of out.split("\n").filter((l) => l.trim())) {
        const json = JSON.parse(line);
        // The machine says "same" only to the hash that it was given.
        if (json.same !== undefined) {
          if (!last || json.same !== last.hash)
            throw new Error(
              `${target.label} says that its routines are the same as a list that the dashboard does not have`,
            );
          return last.list;
        }
        if (json.hash !== undefined) {
          hash = json.hash;
          continue;
        }
        // A removed routine's line holds only that (listRemoved).
        if (json.removed) {
          removed.push(json.removed as RemovedRoutine);
          continue;
        }
        const view = { ...OLDER, ...json } as RoutineView;
        // A machine whose ama predates the tidy (D75) counts no tidy's dollars.
        view.cost = {
          ...view.cost,
          dollars: { ...OLDER.cost.dollars, ...view.cost.dollars },
        };
        routines.push(view);
      }
      const list = { routines, removed };
      if (hash === null) lists.delete(target.id);
      else lists.set(target.id, { hash, list });
      return list;
    },
    async show(target, name) {
      const json = JSON.parse(await routine(target, ["show", name]));
      const view = { ...OLDER, ...json } as RoutineView;
      view.cost = {
        ...view.cost,
        dollars: { ...OLDER.cost.dollars, ...view.cost.dollars },
      };
      return view;
    },
    // The ID is the script's text, so it goes on stdin.
    event: async (target, name, id) =>
      JSON.parse(
        await routine(target, ["show", name, "--event", "-"], id),
      ) as EventLine,
    // The commit is checked hex, a word that the machine's shell keeps.
    diff: (target, name, commit) =>
      routine(target, ["show", name, "--commit", commit]),
    async stats(target) {
      let out: string;
      try {
        out = await routine(target, ["stats"]);
      } catch (err) {
        // A machine whose ama predates the command has no rows yet.
        if (errorMessage(err).includes(OLDER_STATS)) return [];
        throw err;
      }
      return out
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as RoutineStatsJson);
    },
    silent: (target, name, until) =>
      action(target, [
        "silent",
        name,
        ...(until === null ? [] : ["--until", String(until)]),
      ]),
    pause: (target, name, until) =>
      action(target, [
        "pause",
        name,
        ...(until === null ? [] : ["--until", String(until)]),
      ]),
    resume: (target, name, catchUp) =>
      action(target, ["resume", name, ...(catchUp ? [] : ["--skip"])]),
    run: (target, name) => action(target, ["run", name]),
    trial: (target, name, on) =>
      action(target, ["trial", name, on ? "on" : "off"]),
    limits: (target, name, soft) =>
      action(target, ["limits", name, soft ? "soft" : "hard"]),
    approver: (target, name, approver) =>
      action(target, [
        "approver",
        name,
        ...(approver ? [approver.model, approver.effort] : ["none"]),
      ]),
    read: (target, name, until) =>
      action(target, ["read", name, "--until", String(until)]),
    start: async (
      target,
      name,
      { sandbox, task, workspace, trigger, schedule },
    ) => {
      // A task and a cron line are no words for a machine's shell, so the
      // flags' values go on stdin.
      const args = ["create", name, "--stdin"];
      const values = {
        ...(sandbox ? {} : { "no-sandbox": true }),
        ...(task === null ? {} : { task }),
        ...(workspace === null ? {} : { workspace }),
      };
      if (schedule === null)
        return keeperOf(target, args, JSON.stringify(values));
      if (trigger !== null) {
        const { every, cron, late, by } = schedule;
        return keeperOf(
          target,
          args,
          JSON.stringify({
            ...values,
            trigger,
            ...(every === null ? {} : { every }),
            ...(cron.length > 0 ? { cron } : {}),
            ...(late === null ? {} : { late }),
            ...(by === null ? {} : { by }),
          }),
        );
      }
      const { every, cron, late, by, domains, trial, model, effort } = schedule;
      const { profile } = schedule;
      // A flag's value is text.
      const limits = Object.fromEntries(
        Object.entries(schedule.limits).map(([k, v]) => [k, String(v)]),
      );
      await routine(
        target,
        args,
        JSON.stringify({
          ...values,
          ...(every === null ? {} : { every }),
          ...(cron.length > 0 ? { cron } : {}),
          ...(late === null ? {} : { late }),
          ...(by === null ? {} : { by }),
          ...(domains.length > 0 ? { domains: domains.join(",") } : {}),
          ...(trial ? {} : { "no-trial": true }),
          ...(profile === null ? {} : { profile }),
          ...(model === null ? {} : { model }),
          ...(effort === null ? {} : { effort }),
          ...limits,
        }),
      );
      return { keeper: null };
    },
    keeper: (target, name, addTrigger) =>
      addTrigger === null
        ? keeperOf(target, ["keeper", name])
        : // The hint is no word for a machine's shell, so it goes on stdin.
          keeperOf(target, ["keeper", name, "--add-trigger"], addTrigger),
    trigger: (target, name, change) =>
      action(target, [
        "trigger",
        name,
        change.do,
        ...(change.runsPerDay === null
          ? []
          : ["--runs-per-day", String(change.runsPerDay)]),
      ]),
    correct: async (target, name, { run, line, to }) => {
      const agent =
        to.kind === "new"
          ? [
              "--profile",
              to.profile,
              ...(to.model === null ? [] : ["--model", to.model]),
              ...(to.effort === null ? [] : ["--effort", to.effort]),
            ]
          : [];
      await routine(
        target,
        ["correct", name, String(run), "--to", to.kind, ...agent, "-"],
        line,
        AGENT_MS,
      );
    },
    undo: (target, name, commit) => action(target, ["undo", name, commit]),
    answer: (target, name, change, apply) =>
      action(target, [apply ? "apply" : "reject", name, change]),
    // The machine takes the command that the run's agent asks about.
    allow: (target, _name, agent, request) =>
      action(target, ["allow", agent, "--request", request]),
    disallow: async (target, name, rule) => {
      await routine(target, ["disallow", name, "-"], rule);
    },
    may: async (target, name, rule) => {
      await routine(target, ["may", name, "-"], rule);
    },
    // The texts go on stdin, as none is a word of a command.
    set: async (target, name, change) => {
      await routine(target, ["set", name], JSON.stringify(change));
    },
    rename: (target, name, to) => action(target, ["rename", name, to]),
    remove: (target, name) => action(target, ["remove", name]),
    move: (target, name, to) =>
      moveRoutine(
        (on, args, stdin, timeoutMs) => routine(on, args, stdin, timeoutMs),
        target,
        name,
        to,
      ),
    mark: (target, name, key, done) =>
      action(target, ["mark", name, key, done ? "done" : "not-done"]),
    async tidy(target, name) {
      const out = await routine(target, ["tidy", name, "--json"], "", AGENT_MS);
      const answer = JSON.parse(out) as Partial<TidyOutcome> | null;
      if (
        !TIDY_OUTCOMES.some((o) => o === answer?.outcome) ||
        typeof answer?.text !== "string"
      )
        throw new Error(`the tidy answered no outcome: ${out.slice(0, 200)}`);
      return answer as TidyOutcome;
    },
    // A cron line is no word for a machine's shell, so the change goes on stdin.
    memory: async (target, name, change) => {
      await routine(target, ["memory", name, "--json"], JSON.stringify(change));
    },
  };
}

/** Runs `ama routine ARGS` on a machine and returns its output, as machineRoutines does. */
type RoutineRun = (
  target: Target,
  args: string[],
  stdin?: string,
  timeoutMs?: number,
) => Promise<string>;

/**
 * Moves the routine `name` from the source's machine to the target's
 * (src/runner/routines/machine-move.ts): `move-out` on the source holds the
 * routine and prints its bundle, `move-in` on the target takes it, and
 * `move-out --done` lets the source go. A target that refuses before it
 * writes anything ends with 2, and the source takes the routine back with
 * `move-out --undo`. Any other failure leaves the routine held where the
 * error says, and the same move finishes it. An empty bundle is a move
 * that is done on the source's side.
 */
export async function moveRoutine(
  run: RoutineRun,
  source: Target,
  name: string,
  target: Target,
): Promise<void> {
  const to = target.label;
  const again = "The same move finishes it.";
  let bundle: string;
  try {
    bundle = await run(source, ["move-out", name, "--to", to]);
  } catch (err) {
    throw new Error(
      `${source.label} did not let ${name} go: ${errorMessage(err)}`,
    );
  }
  if (bundle) {
    try {
      await run(
        target,
        ["move-in", name, "--from", source.label],
        bundle,
        MOVE_IN_MS,
      );
    } catch (err) {
      const why = errorMessage(err);
      // move-in ends with 2 only when it wrote nothing of the move.
      const refused =
        err instanceof CommandFailed &&
        !(err instanceof Unreachable) &&
        err.code === 2;
      if (!refused)
        throw new Error(
          `the move of ${name} to ${to} is cut: ${why}. ${source.label} holds ${name}, and ${to} may hold part of it. ${again}`,
        );
      try {
        await run(
          source,
          ["move-out", name, "--to", to, "--undo", "--reason", "-"],
          why,
        );
      } catch (undo) {
        throw new Error(
          `${to} refused ${name}: ${why}. ${source.label} still holds it, since its undo failed: ${errorMessage(undo)}. On ${source.label}, ama routine move-out ${name} --to ${to} --undo takes it back.`,
        );
      }
      throw new Error(
        `${to} refused ${name}, which stays on ${source.label}: ${why}`,
      );
    }
  }
  try {
    await run(source, ["move-out", name, "--to", to, "--done"]);
  } catch (err) {
    throw new Error(
      `${to} runs ${name} now, and ${source.label} still holds its old folder under a mark: ${errorMessage(err)}. ${again}`,
    );
  }
}

/**
 * How long the target's move-in may take: it runs the routine's trigger
 * script once, for up to 60 s, beside the git fetch and the writes.
 */
const MOVE_IN_MS = 300_000;

/** A time from a request's body: whole ms from 0 up, since the machine reads only digits as ms, and JSON reads 1e999 as Infinity. */
const isTime = (v: unknown): v is number =>
  Number.isSafeInteger(v) && (v as number) >= 0;

/** How often the server polls non-fed machines and checks time-based state boundaries. */
const READ_MS = 60_000;

/** How long a Routines page's detail lease holds before renewal (ms). */
const DETAIL_LEASE_MS = 90_000;

/**
 * How long GET /api/routines/stats waits for a machine's rows before it
 * answers with the machine's last ones. The stats page shows its rows only
 * once these came, so an offline machine must not hold them up for ssh's
 * 10 s.
 */
const STATS_WAIT_MS = 2_000;

export const ROUTINE_ACTIONS = [
  "silent",
  "pause",
  "resume",
  "run",
  "trial",
  "trigger",
  "limits",
  "approver",
  "answer",
  "read",
  "start",
  "keeper",
  "correct",
  "undo",
  "allow",
  "disallow",
  "may",
  "set",
  "mark",
  "rename",
  "remove",
  "move",
  "tidy",
  "memory",
] as const;

/** A text from a request's body, of at most `max` characters. */
const isText = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.trim() !== "" && v.length <= max;
const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
/**
 * A name or an ID, such as a profile's or a change's, which goes to the
 * machine as a word of a command: over SSH, its shell parses the words again, so it
 * holds no space, quote, or glob, and starts with no "-" of a flag.
 */
const isWord = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/.test(v);
const WORD = `one word of letters, digits, and . _ : / @ + -`;

/**
 * The new routine in a start's body, or what is wrong with it. The form
 * has one field for the schedule: a time such as 1d is `every`, and
 * anything else is cron lines, one per line or between ";". The machine
 * says what is wrong with a schedule's value.
 */
function newRoutineOf(body: Record<string, unknown>): NewRoutine | string {
  const {
    sandbox,
    task = null,
    schedule = null,
    by = null,
    workspace = null,
    trigger = null,
  } = body;
  if (typeof sandbox !== "boolean") return "sandbox must be true or false";
  if (trigger !== null && !isText(trigger, 2000))
    return "trigger must be a text of at most 2000 characters, or null";
  if (workspace !== null) {
    if (typeof workspace !== "string")
      return "workspace must be a name or null";
    const problem = workspaceProblem(workspace);
    if (problem) return problem;
  }
  const named = workspace === null ? null : workspace.trim();
  if (task !== null && !isText(task, 4000))
    return "the task must be a text of at most 4000 characters, or null";
  if (schedule !== null && !isText(schedule, 500))
    return "the schedule must be a time such as 1d, or cron lines, or null";
  if (by !== null && !isText(by, 40))
    return "by must be a date and time such as 2026-12-12 18:00, or null";
  if (schedule === null && by === null)
    return { sandbox, task, workspace: named, trigger, schedule: null };
  if (task === null) return "a routine with a schedule needs its task";
  const {
    late = null,
    domains = [],
    trial = true,
    profile = null,
    model = null,
    effort = null,
    limits = {},
  } = body;
  if (
    !Array.isArray(domains) ||
    !domains.every((d) => typeof d === "string" && HOST_NAME.test(d))
  )
    return "domains must be host names, such as api.example.com";
  if (domains.length > 0 && !sandbox)
    return "domains are for a routine in the sandbox";
  if (typeof trial !== "boolean") return "trial must be true or false";
  if (limits === null || typeof limits !== "object" || Array.isArray(limits))
    return "limits must hold limits, such as runs-per-day: 24";
  for (const [k, v] of Object.entries(limits)) {
    if (!Object.hasOwn(ROUTINE_LIMITS, k)) return `no limit: ${k}`;
    if (!(typeof v === "number" && v > 0))
      return `${k} must be a number above 0`;
  }
  for (const [key, value] of Object.entries({ late, profile, model, effort }))
    if (value !== null && !isWord(value)) return `${key} must be ${WORD}`;
  return {
    sandbox,
    task,
    workspace: named,
    trigger,
    schedule: {
      ...scheduleOf(schedule ?? ""),
      late: late as string | null,
      by,
      domains,
      trial,
      profile: profile as string | null,
      model: model as string | null,
      effort: effort as string | null,
      limits: limits as Partial<Record<RoutineLimit, number>>,
    },
  };
}

/**
 * What changes of a routine's tidy (D75), from a request's body, or what is
 * wrong with it: the mode, the schedule, or both. The machine checks the
 * cron lines, which go to it on stdin, each trimmed.
 */
function tidyChangeOf(
  body: Record<string, unknown>,
): Partial<TidySetting> | string {
  const { mode, schedule } = body;
  const change: Partial<TidySetting> = {};
  if (mode !== undefined) {
    if (mode !== "auto" && mode !== "ask") return "mode must be auto or ask";
    change.mode = mode;
  }
  if (schedule !== undefined) {
    // An object with one key: every or cron.
    const s = (schedule ?? {}) as Record<string, unknown>;
    const one = !Array.isArray(schedule) && Object.keys(s).length === 1;
    if (schedule === "manual") change.schedule = "manual";
    else if (
      one &&
      typeof s.every === "string" &&
      parseDuration(s.every) !== null
    )
      change.schedule = { every: s.every };
    else if (
      one &&
      Array.isArray(s.cron) &&
      s.cron.length > 0 &&
      s.cron.length <= 20 &&
      s.cron.every((line) => isText(line, 200) && !/[\n\r]/.test(line))
    )
      change.schedule = { cron: s.cron.map((line: string) => line.trim()) };
    else
      return 'schedule must be {"every": TIME}, {"cron": [LINE, …]}, or "manual"';
  }
  if (!change.mode && !change.schedule)
    return "memory needs a mode, a schedule, or both";
  return change;
}

/** The correction in a request's body, or what is wrong with it. */
function correctionOf(body: Record<string, unknown>): Correction | string {
  const to = body.to as Record<string, unknown> | null | undefined;
  if (!isCount(body.run) || !isText(body.line, 2000) || !to)
    return "a correction needs a run, a line, and a target: the run, the keeper, or a new agent";
  if (to.kind === "run" || to.kind === "keeper")
    return { run: body.run, line: body.line, to: { kind: to.kind } };
  if (to.kind !== "new") return "the target is the run, the keeper, or new";
  for (const field of ["profile", "model", "effort"] as const)
    if (!isWord(to[field]) && (field === "profile" || to[field] !== null))
      return `the ${field} must be ${WORD}`;
  return {
    run: body.run,
    line: body.line,
    to: {
      kind: "new",
      profile: to.profile as string,
      model: to.model as string | null,
      effort: to.effort as string | null,
    },
  };
}
export type RoutineAction = (typeof ROUTINE_ACTIONS)[number];

interface PolledMachine {
  views: RoutineView[];
  removed: RemovedRoutine[];
  error: string;
  at: number | null;
}

interface FedMachine {
  /** True only once the current connection sent `ready` for the routines table. */
  ready: boolean;
  rows: Map<string, RoutineFeedRow>;
  /** Full views fetched at each routine's current row sequence (never stale hybrids). */
  full: Map<string, RoutineView>;
  /** Monotonic per-routine sequence bumped on every row update, ready, and action refresh. */
  seq: Map<string, number>;
  /** Whether a full `list` has succeeded for the current lease and connection. */
  fullLoaded: boolean;
  /** Non-zero in-flight loadFull token, or 0 when none is running. */
  loadingFull: number;
  error: { error: string; since: number | null } | null;
  at: number;
}

export class Routines {
  private json: RoutinesJson = {
    routines: [],
    errors: [],
    removed: [],
    at: 0,
  };
  private readonly timer: ReturnType<typeof setInterval>;
  /** The number of the last polled read that started. */
  private started = 0;
  /** Each polled machine's last applied read number and answer time. */
  private readonly reads = new Map<string, { n: number; at: number | null }>();
  /** Latest polled list per non-fed machine, by target.id. */
  private readonly polled = new Map<string, PolledMachine>();
  /** Machines whose feed has delivered the `routines` table, by target.id. */
  private readonly fed = new Map<string, FedMachine>();
  /** Active detail leases from open Routines pages: leaseId -> expiry ms. */
  private readonly leases = new Map<string, number>();
  /** Incremented each time a lease starts or ends, to drop late full fetches. */
  private fullGen = 0;
  /** Monotonic sequence for per-routine show/list ordering and loadFull guards. */
  private nextSeq = 0;
  /** Last broadcast payload (excluding `at`) so identical rebuilds send no change. */
  private lastSent = JSON.stringify({
    routines: [],
    removed: [],
    errors: [],
    loaded: false,
  });
  /** Each machine's last rows for the stats page, by its label. */
  private readonly statsRows = new Map<string, RoutineStatsJson[]>();
  /** Each machine's stats read that runs, by its label: its error, or empty. */
  private readonly statsReads = new Map<string, Promise<string>>();

  /**
   * `watched` says whether a frame page is open, which the minute's read needs.
   * When `waitForFeed` is true (live server with followMachine), the constructor
   * skips an immediate `list` so fed machines deliver `routines-ready` first.
   */
  constructor(
    private readonly store: Store,
    private readonly targets: readonly Target[],
    private readonly backend: RoutinesBackend,
    watched: () => boolean = () => true,
    waitForFeed = false,
  ) {
    this.timer = setInterval(() => {
      if (
        !this.hasLease() &&
        [...this.fed.values()].some((m) => m.full.size || m.fullLoaded)
      ) {
        this.dropFull();
      }
      if (!watched()) return;
      void this.load();
      this.refreshFedStates();
    }, READ_MS);
    if (!waitForFeed) void this.load();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** The last answer, as the stream sends it at a page's connect. */
  change(): { type: "routines"; routines: RoutinesJson } {
    this.refreshFedStates();
    return { type: "routines", routines: this.json };
  }

  private isFed(id: string): boolean {
    return this.fed.get(id)?.ready === true;
  }

  private hasActiveRows(m: FedMachine): boolean {
    for (const row of m.rows.values()) {
      if (!("removed" in row)) return true;
    }
    return false;
  }

  private fedOf(id: string): FedMachine {
    let m = this.fed.get(id);
    if (!m) {
      m = {
        ready: false,
        rows: new Map(),
        full: new Map(),
        seq: new Map(),
        fullLoaded: false,
        loadingFull: 0,
        error: null,
        at: 0,
      };
      this.fed.set(id, m);
    }
    return m;
  }

  /** Handles a machine's feed event from records.ts. */
  feedEvent(target: Target, event: RoutineFeedEvent): void {
    const now = Date.now();
    switch (event.type) {
      case "snapshot": {
        // A new connection is not routine-fed until it sends `routines-ready`.
        // Keep any previous fed rows until `routines-ready` or a poll replaces them.
        const m = this.fed.get(target.id);
        if (m) m.ready = false;
        // A watch connection (facts: false) can never send `routines-ready`.
        if (!event.facts && !this.polled.has(target.id)) {
          void this.load(target);
        }
        return;
      }
      case "routines-ready": {
        const m = this.fedOf(target.id);
        m.ready = true;
        m.rows = new Map(event.rows);
        m.full.clear();
        m.fullLoaded = false;
        m.loadingFull = 0;
        m.error = null;
        m.at = now;
        this.polled.delete(target.id);
        m.seq.clear();
        for (const [key, row] of m.rows) {
          if (!("removed" in row)) m.seq.set(key, ++this.nextSeq);
        }
        this.rebuild(now);
        if (this.hasLease(now)) void this.loadFull(target, this.fullGen);
        return;
      }
      case "routine": {
        const m = this.fed.get(target.id);
        if (!m?.ready) return;
        if (event.row === null) {
          m.rows.delete(event.key);
          m.full.delete(event.key);
          m.seq.delete(event.key);
          m.at = now;
          this.rebuild(now);
          return;
        }
        m.rows.set(event.key, event.row);
        m.at = now;
        if ("removed" in event.row) {
          this.rebuild(now);
          return;
        }
        const seq = ++this.nextSeq;
        m.seq.set(event.row.name, seq);
        // Drop any cached full view for this routine until a fresh show returns,
        // so pages never see a hybrid of an old full view and a new row.
        m.full.delete(event.row.name);
        this.rebuild(now);
        if (this.hasLease(now)) {
          void this.refreshOneFull(target, event.row.name, this.fullGen, seq);
        }
        return;
      }
      case "offline": {
        const m = this.fed.get(target.id);
        if (m) {
          m.ready = false;
          m.fullLoaded = false;
          m.loadingFull = 0;
          m.error = {
            error: event.reason,
            since: this.hasActiveRows(m) ? m.at : null,
          };
          this.rebuild(now);
        }
        return;
      }
    }
  }

  /**
   * POST /api/routines/watch: a Routines page holds or releases a detail lease
   * `{ id, hold }`. While any lease is held, fed machines keep full views (one
   * `list --if-changed` on start, then `show` on row changes) and drop back to
   * slim rows when the last lease ends.
   */
  async watch(req: Request): Promise<Response> {
    if (req.method !== "POST") return errorResponse(405, "Method not allowed");
    const body = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (
      !body ||
      typeof body !== "object" ||
      typeof body.id !== "string" ||
      !body.id ||
      body.id.length > 100 ||
      typeof body.hold !== "boolean"
    ) {
      return errorResponse(400, "watch needs { id: string, hold: boolean }");
    }
    const now = Date.now();
    const wasActive = this.hasLease(now);
    if (body.hold) this.leases.set(body.id, now + DETAIL_LEASE_MS);
    else this.leases.delete(body.id);
    const active = this.hasLease(now);
    if (!wasActive && active) {
      const gen = ++this.fullGen;
      let hadStale = false;
      for (const m of this.fed.values()) {
        if (m.full.size) hadStale = true;
        m.full.clear();
        m.fullLoaded = false;
        m.loadingFull = 0;
      }
      if (hadStale) this.rebuild(now);
      for (const target of this.targets) {
        if (this.isFed(target.id)) void this.loadFull(target, gen);
      }
    } else if (wasActive && !active) {
      this.dropFull(now);
    } else if (active && body.hold) {
      // Retry full fetch on lease renewal for fed machines with no full views yet.
      for (const target of this.targets) {
        const m = this.fed.get(target.id);
        if (m?.ready && !m.fullLoaded && !m.loadingFull) {
          void this.loadFull(target, this.fullGen);
        }
      }
    }
    return Response.json({ ok: true, active });
  }

  private hasLease(now = Date.now()): boolean {
    for (const [id, until] of this.leases) {
      if (until <= now) this.leases.delete(id);
    }
    return this.leases.size > 0;
  }

  private dropFull(now = Date.now()): void {
    this.fullGen++;
    for (const m of this.fed.values()) {
      m.full.clear();
      m.fullLoaded = false;
      m.loadingFull = 0;
    }
    this.rebuild(now);
  }

  private async loadFull(target: Target, gen: number): Promise<void> {
    const m = this.fed.get(target.id);
    if (!m?.ready || m.loadingFull) return;
    const loadId = ++this.nextSeq;
    m.loadingFull = loadId;
    const startedSeq = new Map(m.seq);
    try {
      const { routines } = await this.backend.list(target);
      const cur = this.fed.get(target.id);
      if (
        gen !== this.fullGen ||
        !cur?.ready ||
        cur.loadingFull !== loadId ||
        !this.hasLease()
      ) {
        return;
      }
      for (const v of routines) {
        const row = cur.rows.get(v.name);
        if (!row || "removed" in row) continue;
        // Fill in only routines whose sequence did not move since loadFull started.
        if (cur.seq.get(v.name) !== startedSeq.get(v.name)) continue;
        cur.full.set(v.name, { ...v, machine: target.label });
      }
      cur.fullLoaded = true;
      this.rebuild();
    } catch {
      // Feed rows stay shown if full fetch fails; next lease renewal retries.
    } finally {
      const cur = this.fed.get(target.id);
      if (cur && cur.loadingFull === loadId) cur.loadingFull = 0;
    }
  }

  private async refreshOneFull(
    target: Target,
    name: string,
    gen: number,
    seq: number,
  ): Promise<void> {
    try {
      const view = await this.backend.show(target, name);
      const m = this.fed.get(target.id);
      if (
        gen !== this.fullGen ||
        !m?.ready ||
        !this.hasLease() ||
        !m.rows.has(name) ||
        m.seq.get(name) !== seq
      ) {
        return;
      }
      m.full.set(name, { ...view, machine: target.label });
      this.rebuild();
    } catch {
      const m = this.fed.get(target.id);
      if (m && m.seq.get(name) === seq && m.full.delete(name)) {
        this.rebuild();
      }
    }
  }

  /** Re-checks time-driven states (paused/silent expiry, late grace) on fed machines. */
  private refreshFedStates(now = Date.now()): void {
    const stale = this.targets.some((target) => {
      const m = this.fed.get(target.id);
      return (
        m?.ready &&
        [...m.rows.values()].some((row) => {
          if ("removed" in row) return false;
          const cur = this.json.routines.find(
            (r) => r.machine === target.label && r.name === row.name,
          );
          return cur !== undefined && cur.state !== routineRowState(row, now);
        })
      );
    });
    if (stale) this.rebuild(now);
  }

  /** Assembles `this.json` from fed machines (rows + optional full cache) and polled machines. */
  private rebuild(now = Date.now()): RoutinesJson {
    const leased = this.hasLease(now);
    const routines: RoutineView[] = [];
    const removed: RemovedRoutine[] = [];
    const errors: RoutinesJson["errors"] = [];
    let anyAt = false;
    for (const target of this.targets) {
      const { label } = target;
      const m = this.fed.get(target.id);
      if (m) {
        if (m.at) anyAt = true;
        const active: RoutineView[] = [];
        const rem: RemovedRoutine[] = [];
        for (const row of m.rows.values()) {
          if ("removed" in row) {
            rem.push({ ...row.removed, machine: label });
          } else {
            const cached = leased ? m.full.get(row.name) : undefined;
            active.push(
              cached
                ? { ...cached, state: routineRowState(row, now) }
                : routineViewFromRow(row, label, now),
            );
          }
        }
        active.sort((a, b) => a.name.localeCompare(b.name));
        rem.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
        routines.push(...active);
        removed.push(...rem);
        if (m.error) errors.push({ machine: label, ...m.error });
      } else {
        const p = this.polled.get(target.id);
        if (!p) continue;
        anyAt = true;
        routines.push(...p.views);
        removed.push(...p.removed);
        if (p.error) {
          errors.push({
            machine: label,
            error: p.error,
            since: p.views.length ? p.at : null,
          });
        }
      }
    }
    const next: RoutinesJson = {
      routines,
      removed,
      errors,
      at: anyAt ? now : this.json.at,
    };
    const key = JSON.stringify({
      routines,
      removed,
      errors,
      loaded: next.at > 0,
    });
    this.json = next;
    if (key !== this.lastSent) {
      this.lastSent = key;
      this.store.routinesChanged(this.json);
    }
    return this.json;
  }

  /**
   * Reads every non-fed machine's routines, or only `only`'s after an action
   * there, so an offline machine does not hold up the action's answer. Fed
   * machines are skipped.
   */
  async load(only?: Target): Promise<RoutinesJson> {
    const list = (only ? [only] : this.targets).filter(
      (t) => !this.isFed(t.id),
    );
    if (list.length === 0) return this.json;
    const n = ++this.started;
    const read = await Promise.all(
      list.map(async (target) => {
        const { id, label } = target;
        try {
          const { routines, removed } = await this.backend.list(target);
          return {
            id,
            label,
            views: routines.map((v) => ({ ...v, machine: label })),
            removed: removed.map((r) => ({ ...r, machine: label })),
            error: "",
            at: Date.now() as number | null,
          };
        } catch (err) {
          return {
            id,
            label,
            views: null,
            removed: null,
            error: errorMessage(err),
            at: null,
          };
        }
      }),
    );
    const now = Date.now();
    let anyFresh = false;
    for (const r of read) {
      if (this.isFed(r.id)) continue;
      if ((this.reads.get(r.label)?.n ?? 0) > n) continue;
      const fed = this.fed.get(r.id);
      if (!r.views && fed) {
        // Keep last fed rows while offline until a poll succeeds or routines-ready returns.
        fed.error = {
          error: r.error,
          since: this.hasActiveRows(fed) ? fed.at : null,
        };
        anyFresh = true;
        continue;
      }
      this.fed.delete(r.id);
      const at = r.at ?? this.reads.get(r.label)?.at ?? null;
      this.reads.set(r.label, { n, at });
      const prev = this.polled.get(r.id);
      this.polled.set(r.id, {
        views: r.views ?? prev?.views ?? [],
        removed: r.removed ?? prev?.removed ?? [],
        error: r.views ? "" : r.error,
        at,
      });
      anyFresh = true;
    }
    return anyFresh ? this.rebuild(now) : this.json;
  }

  /** Refreshes one routine via `show` on a fed machine, or falls back to `load(target)`. */
  private async refreshAfterAction(
    target: Target,
    name: string,
    action: RoutineAction,
    body: Record<string, unknown>,
    succeeded: boolean,
  ): Promise<RoutinesJson> {
    const m = this.fed.get(target.id);
    if (!m?.ready) return this.load(target);
    const now = Date.now();
    if (succeeded && (action === "remove" || action === "move")) {
      m.rows.delete(name);
      m.full.delete(name);
      m.seq.delete(name);
      m.at = now;
      return this.rebuild(now);
    }
    const targetName =
      succeeded && action === "rename" && typeof body.to === "string"
        ? body.to
        : name;
    if (succeeded && action === "rename" && targetName !== name) {
      m.rows.delete(name);
      m.full.delete(name);
      m.seq.delete(name);
    }
    const seq = ++this.nextSeq;
    m.seq.set(targetName, seq);
    try {
      const view = {
        ...(await this.backend.show(target, targetName)),
        machine: target.label,
      };
      if (m.ready && m.seq.get(targetName) === seq) {
        m.rows.set(targetName, routineRowFromView(view, now));
        if (this.hasLease(now)) m.full.set(targetName, view);
        else m.full.delete(targetName);
        m.at = now;
      }
    } catch {
      if (succeeded && m.seq.get(targetName) === seq) {
        m.full.delete(targetName);
      }
    }
    return this.rebuild(now);
  }

  /**
   * GET /api/routines/stats: each machine's routines' rows for the stats
   * page, read anew at each request, as the page asks when it opens and at
   * its reload. A machine that fails, or that takes longer than
   * STATS_WAIT_MS, keeps the rows of its last read; a late read still
   * keeps its rows for the next request. A request joins a machine's read
   * that runs, so a machine that hangs gets one read at a time.
   */
  async respondStats(req: Request, waitMs = STATS_WAIT_MS): Promise<Response> {
    if (req.method !== "GET") return errorResponse(405, "Method not allowed");
    const errors: RoutinesStatsJson["errors"] = [];
    await Promise.all(
      this.targets.map(async (target) => {
        const { label } = target;
        let read = this.statsReads.get(label);
        if (!read) {
          read = this.backend
            .stats(target)
            .then(
              (rows) => {
                this.statsRows.set(
                  label,
                  rows.map((r) => ({ ...r, machine: label })),
                );
                return "";
              },
              (err) => errorMessage(err),
            )
            .finally(() => this.statsReads.delete(label));
          this.statsReads.set(label, read);
        }
        const late = Bun.sleep(waitMs).then(
          () => "still reading; a reload shows what it read",
        );
        const error = await Promise.race([read, late]);
        if (error) errors.push({ machine: target.label, error });
      }),
    );
    const json: RoutinesStatsJson = {
      routines: this.targets.flatMap((t) => this.statsRows.get(t.label) ?? []),
      errors,
    };
    return Response.json(json);
  }

  /**
   * Explicit on-demand refresh of one fed machine via `list` (only called by
   * `GET /api/routines`, never on a timer). Updates `m.rows` immediately (and
   * `m.full` while a detail lease is held) and returns the fresh full views.
   */
  private async refreshFed(
    target: Target,
  ): Promise<Map<string, RoutineView> | null> {
    const m = this.fed.get(target.id);
    if (!m?.ready) return null;
    try {
      const { routines, removed } = await this.backend.list(target);
      const cur = this.fed.get(target.id);
      if (!cur?.ready) return null;
      const now = Date.now();
      const full = new Map<string, RoutineView>();
      const rows = new Map<string, RoutineFeedRow>();
      cur.seq.clear();
      for (const v of routines) {
        const labeled = { ...v, machine: target.label };
        full.set(v.name, labeled);
        rows.set(v.name, routineRowFromView(labeled, now));
        cur.seq.set(v.name, ++this.nextSeq);
      }
      for (const r of removed) {
        const entry = { ...r, machine: target.label };
        rows.set(removedFeedKey(entry), { removed: entry });
      }
      cur.rows = rows;
      cur.at = now;
      cur.error = null;
      if (this.hasLease(now)) {
        cur.full = full;
        cur.fullLoaded = true;
      } else {
        cur.full.clear();
        cur.fullLoaded = false;
      }
      return full;
    } catch {
      return null;
    }
  }

  /** GET /api/routines: reads anew on explicit request, refreshing fed rows and answering full views. */
  async respond(req: Request): Promise<Response> {
    if (req.method !== "GET") return errorResponse(405, "Method not allowed");
    const fedTargets = this.targets.filter((t) => this.isFed(t.id));
    const [, refreshed] = await Promise.all([
      this.load(),
      Promise.all(
        fedTargets.map(
          async (t) => [t.label, await this.refreshFed(t)] as const,
        ),
      ),
    ]);
    const now = Date.now();
    if (refreshed.some(([, full]) => full !== null)) this.rebuild(now);
    const fullByMachine = new Map(
      refreshed.filter(
        (entry): entry is readonly [string, Map<string, RoutineView>] =>
          entry[1] !== null,
      ),
    );
    if (!this.hasLease(now) && fullByMachine.size > 0) {
      const routines = this.json.routines.map(
        (v) => fullByMachine.get(v.machine)?.get(v.name) ?? v,
      );
      return Response.json({ ...this.json, routines });
    }
    return Response.json(this.json);
  }

  /** GET /api/routines/:machine/:name/event?id=ID: the line of one event of a routine, as { line }. */
  async event(
    req: Request,
    params: { machine: string; name: string },
  ): Promise<Response> {
    if (req.method !== "GET") return errorResponse(405, "Method not allowed");
    const target = findMachine(this.targets, params.machine);
    if (!target) return errorResponse(404, `No machine ${params.machine}`);
    if (
      !this.json.routines.some(
        (r) => r.machine === target.label && r.name === params.name,
      )
    )
      return errorResponse(404, `No routine ${params.name} on ${target.label}`);
    // An ID of the trigger script is one line (check.ts, parseLines).
    const id = new URL(req.url).searchParams.get("id") ?? "";
    if (!id || /[\n\r]/.test(id))
      return errorResponse(400, "id must be an event's ID");
    try {
      return Response.json({
        line: await this.backend.event(target, params.name, id),
      });
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }

  /** GET /api/routines/:machine/:name/diff?commit=ID: the diff of a commit in a routine's folder, as { diff }. */
  async diff(
    req: Request,
    params: { machine: string; name: string },
  ): Promise<Response> {
    if (req.method !== "GET") return errorResponse(405, "Method not allowed");
    const target = findMachine(this.targets, params.machine);
    if (!target) return errorResponse(404, `No machine ${params.machine}`);
    if (
      !this.json.routines.some(
        (r) => r.machine === target.label && r.name === params.name,
      )
    )
      return errorResponse(404, `No routine ${params.name} on ${target.label}`);
    const commit = new URL(req.url).searchParams.get("commit") ?? "";
    if (!isCommitId(commit))
      return errorResponse(400, "commit must be 7 to 40 hex characters");
    try {
      return Response.json({
        diff: await this.backend.diff(target, params.name, commit),
      });
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }

  /** POST /api/routines/:machine/:name/:action, with the action's fields in the body, after checkAction. */
  async act(
    req: Request,
    params: { machine: string; name: string; action: string },
  ): Promise<Response> {
    const target = findMachine(this.targets, params.machine);
    if (!target) return errorResponse(404, `No machine ${params.machine}`);
    const action = ROUTINE_ACTIONS.find((a) => a === params.action);
    if (!action) return errorResponse(404, `No action ${params.action}`);
    const exists = this.view(target, params.name) !== undefined;
    // A new routine's name goes to the machine as a word of a command.
    if (action === "start") {
      const bad = routineNameError(params.name);
      if (bad) return errorResponse(400, bad);
      if (exists)
        return errorResponse(
          409,
          `${target.label} has a routine ${params.name}`,
        );
    } else if (!exists)
      return errorResponse(404, `No routine ${params.name} on ${target.label}`);
    const body = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== "object")
      return errorResponse(400, "The body must be a JSON object");
    const call = this.call(target, params.name, action, body);
    if (typeof call === "string") return errorResponse(400, call);
    let answer: unknown;
    try {
      answer = await call;
    } catch (err) {
      // A failed action may have changed the routine too, as an allow
      // whose rule holds while its answer failed, or a move that is cut.
      if (action === "move" && typeof body.to === "string") {
        const to = findMachine(this.targets, body.to);
        if (to && to.id !== target.id) {
          await this.refreshAfterAction(to, params.name, "start", {}, false);
        }
      }
      await this.refreshAfterAction(target, params.name, action, body, false);
      return errorResponse(502, errorMessage(err));
    }
    // A start and a talk to the keeper answer the keeper too, whose
    // conversation the page shows: null for a routine without one. A tidy
    // answers what it came to, which the page echoes.
    return Response.json({
      ...(await this.refreshAfterAction(
        target,
        params.name,
        action,
        body,
        true,
      )),
      ...(answer as { keeper: string | null } | TidyOutcome | undefined),
    });
  }

  /** The routine `name` of the target's machine, as the last read gave it. */
  private view(target: Target, name: string): RoutineView | undefined {
    return this.json.routines.find(
      (r) => r.machine === target.label && r.name === name,
    );
  }

  /** The backend's call for an action, or what the body lacks. */
  private call(
    target: Target,
    name: string,
    action: RoutineAction,
    body: Record<string, unknown>,
  ): Promise<unknown> | string {
    const b = this.backend;
    switch (action) {
      case "silent":
        if (body.until !== null && !isTime(body.until))
          return "until must be a time in ms or null";
        return b.silent(target, name, body.until);
      case "pause":
        if (body.until !== null && !isTime(body.until))
          return "until must be a time in ms or null";
        return b.pause(target, name, body.until);
      case "resume":
        return b.resume(target, name, body.catchUp === true);
      case "run":
        return b.run(target, name);
      case "trial":
        if (typeof body.on !== "boolean") return "on must be true or false";
        return b.trial(target, name, body.on);
      case "limits":
        if (typeof body.soft !== "boolean") return "soft must be true or false";
        return b.limits(target, name, body.soft);
      case "approver": {
        // config.yaml's rule keeps each a word for the machine's command line.
        const chosen = approverChoice(body.model, body.effort);
        if (!chosen && (body.model !== null || body.effort !== null))
          return "model and effort must each be one word, such as opus and high, or both null";
        return b.approver(target, name, chosen);
      }
      case "answer":
        if (!isWord(body.change) || typeof body.apply !== "boolean")
          return `change must be ${WORD}, and apply true or false`;
        return b.answer(target, name, body.change, body.apply);
      case "read":
        if (!isTime(body.until)) return "until must be a time in ms";
        return b.read(target, name, body.until);
      case "start": {
        const routine = newRoutineOf(body);
        if (typeof routine === "string") return routine;
        return b.start(target, name, routine);
      }
      case "keeper": {
        const { addTrigger = null } = body;
        if (addTrigger !== null && !isText(addTrigger, 2000))
          return "addTrigger must be a text of at most 2000 characters, or null";
        return b.keeper(target, name, addTrigger);
      }
      case "trigger": {
        const { do: act, runsPerDay = null } = body;
        if (act !== "on" && act !== "off" && act !== "remove")
          return "do must be on, off, or remove";
        if (
          runsPerDay !== null &&
          !(Number.isInteger(runsPerDay) && (runsPerDay as number) > 0)
        )
          return "runsPerDay must be a whole number above 0, or null";
        if (runsPerDay !== null && act === "on")
          return "runsPerDay goes with off or remove";
        return b.trigger(target, name, {
          do: act,
          runsPerDay: runsPerDay as number | null,
        });
      }
      case "correct": {
        const correction = correctionOf(body);
        if (typeof correction === "string") return correction;
        return b.correct(target, name, correction);
      }
      case "undo":
        if (
          typeof body.commit !== "string" ||
          !/^[0-9a-f]{4,40}$/.test(body.commit)
        )
          return "commit must be a commit's hash";
        return b.undo(target, name, body.commit);
      case "allow":
        if (!isCount(body.run) || !isWord(body.request))
          return `allow needs a run, and a request that is ${WORD}`;
        // The agent's ID keeps the name of the run's time.
        return b.allow(
          target,
          name,
          runAgentId(this.view(target, name)?.record ?? { name }, body.run),
          body.request,
        );
      case "disallow":
      case "may":
        if (!isText(body.rule, 2000) || body.rule.includes("\n"))
          return `${action} needs a rule of one line`;
        return b[action](target, name, body.rule);
      case "set": {
        // The body holds the request's ID too, which is no setting.
        const change = asRoutineChange(body.change);
        if (typeof change === "string") return change;
        return b.set(target, name, change);
      }
      case "mark":
        if (!isWord(body.key) || typeof body.done !== "boolean")
          return `mark needs a key that is ${WORD}, and done true or false`;
        return b.mark(target, name, body.key, body.done);
      case "rename": {
        // The new name goes to the machine as a word of a command.
        if (typeof body.to !== "string") return "to must be the new name";
        const bad = routineNameError(body.to);
        if (bad) return bad;
        if (this.view(target, body.to))
          return `${target.label} has a routine ${body.to}`;
        return b.rename(target, name, body.to);
      }
      case "remove":
        return b.remove(target, name);
      case "move": {
        const to =
          typeof body.to === "string"
            ? findMachine(this.targets, body.to)
            : null;
        if (!to) return "to must be one of the dashboard's machines";
        if (to.id === target.id) return `${name} is on ${target.label} already`;
        return b.move(target, name, to).then(async () => {
          await this.refreshAfterAction(to, name, "start", {}, true);
        });
      }
      case "tidy":
        return b.tidy(target, name);
      case "memory": {
        const change = tidyChangeOf(body);
        if (typeof change === "string") return change;
        return b.memory(target, name, change);
      }
    }
  }
}
