// A stand-in for the machines' routines (routines.ts, RoutinesBackend): the
// made-up routines of src/view/fixtures/routines.ts, with their triggers
// (D83), on the first machine
// that the dashboard follows, and none on the others until a move brings
// one there. Its actions change the routines in memory and write a "you"
// line into the log book, as the machine's commands will, so a check sees
// the page follow them. Its tidy of memory.md drops the lines that say
// "(as of" and the lines that repeat one above, in place of a model's call.
// It reaches no machine.

import {
  fixtureEvents,
  record as fixtureRecord,
  fixtureRoutines,
  MACHINE_APPROVER,
} from "../../view/fixtures/routines.ts";
import { fixtureRoutineStats } from "../../view/fixtures/stats-routines.ts";
import {
  formChanges,
  type LogEntry,
  type RemovedRoutine,
  type RoutineRecord,
  type RoutineView,
  routineApprover,
  routineState,
  TIDY_DEFAULT,
  withChange,
  type YouAction,
} from "../../view/routines.ts";
import { parseDuration } from "../../view/waits.ts";
import type { Target } from "../machine.ts";
import type { RoutinesBackend } from "../routines.ts";

export function fixtureRoutinesBackend(
  now: number = Date.now(),
): RoutinesBackend & {
  views: RoutineView[];
  sent: { action: string; name: string; args: unknown[] }[];
  /** Set, each read of the machine fails with this text. */
  fails: string | null;
  /** Set, the target of a move refuses it with this text. */
  refuses: string | null;
} {
  const views = fixtureRoutines(now);
  // Each routine's trigger (D83): the script is "trigger", and a routine
  // without a trigger has no script. morning-brief's is off.
  const triggers: Record<string, "none" | "off"> = {
    "morning-brief": "off",
    "backup-check": "none",
    "photo-sorter": "none",
  };
  for (const view of views) {
    const trigger = triggers[view.name] ?? "on";
    view.trigger = trigger;
    view.files = view.files.flatMap((f) =>
      !f.endsWith("/watch")
        ? [f]
        : trigger === "none"
          ? []
          : [f.replace(/watch$/, "trigger")],
    );
    if (trigger === "off" && view.record)
      view.record.triggerOff = { since: now - 2 * 86_400_000 };
  }
  const removed: RemovedRoutine[] = [];
  /** The routines and the removed ones of the other machines, by their IDs. */
  const others = new Map<
    string,
    { views: RoutineView[]; removed: RemovedRoutine[] }
  >();
  const machine = (target: Target) => {
    if (target.id === first) return { views, removed };
    const own = others.get(target.id) ?? { views: [], removed: [] };
    others.set(target.id, own);
    return own;
  };
  let refuses: string | null = null;
  const sent: { action: string; name: string; args: unknown[] }[] = [];
  let first: string | null = null;
  let fails: string | null = null;

  /** The routine `name`, on the first machine that asked only; one that is off only with `off`. */
  function find(target: Target, name: string, off = false): RoutineView {
    const view = machine(target).views.find((v) => v.name === name);
    if (!view || (!view.record && !off)) throw new Error(`${name} is off`);
    return view;
  }

  /** Writes Robert's line into the log book and computes the state again. */
  function did(view: RoutineView, action: YouAction, text: string): void {
    const entry: LogEntry = {
      at: Date.now(),
      routine: view.name,
      kind: "you",
      action,
      text,
    };
    view.log = [...view.log, entry];
    restate(view);
  }

  function restate(view: RoutineView): void {
    const open = view.runs.find((r) => r.n === view.record?.openRun);
    view.state = routineState(
      view.record,
      view.settings,
      Date.now(),
      open?.verdict ?? null,
      view.changes.filter((c) => c.state === "asks").length +
        view.unknown.length,
    );
  }

  return {
    views,
    sent,
    get fails() {
      return fails;
    },
    set fails(text) {
      fails = text;
    },
    get refuses() {
      return refuses;
    },
    set refuses(text) {
      refuses = text;
    },
    list: async (target) => {
      if (fails) throw new Error(fails);
      first ??= target.id;
      const own = machine(target);
      return {
        routines: structuredClone(own.views),
        removed: structuredClone(own.removed),
      };
    },
    show: async (target, name) => {
      if (fails) throw new Error(fails);
      return structuredClone(find(target, name, true));
    },
    // As the machine: an event that waits, or else its newest line. The
    // made-up views keep their records whole, with the lines.
    event: async (target, name, id) => {
      const record = find(target, name).record as RoutineRecord | null;
      const found =
        [...(record?.waiting ?? []), ...(record?.pending ?? [])].find(
          (e) => e.id === id,
        ) ?? (fixtureEvents(now)[name] ?? []).findLast((e) => e.id === id);
      if (!found) throw new Error(`${name} has no event ${JSON.stringify(id)}`);
      return found.line;
    },
    // As the machine: the diff of a change entry's commit, made up from its
    // files, or the diff that the entry carries.
    diff: async (target, name, commit) => {
      if (fails) throw new Error(fails);
      const view = find(target, name);
      const entry = view.log.find(
        (e) => e.kind === "change" && e.commit === commit,
      );
      if (entry?.kind !== "change")
        throw new Error(`no commit ${commit} in the routines' repo`);
      return (
        entry.diff ??
        entry.files
          .map(
            (f) =>
              `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1,3 +1,3 @@\n # ${f}\n-- Run ${entry.run ?? 0} read the old rule.\n+- Run ${entry.run ?? 0} wrote the new rule.\n  The rest stays.\n`,
          )
          .join("")
      );
    },
    // A few weeks of made-up rows, with each routine's state of now.
    stats: async (target) => {
      if (fails) throw new Error(fails);
      first ??= target.id;
      if (target.id !== first) return [];
      return fixtureRoutineStats(now).map((rows) => ({
        ...rows,
        state: views.find((v) => v.name === rows.name)?.state ?? rows.state,
      }));
    },
    silent: async (target, name, until) => {
      const view = find(target, name);
      if (view.record) {
        view.record.silent = { since: Date.now(), until };
        view.record.paused = null;
      }
      sent.push({ action: "silent", name, args: [until] });
      did(
        view,
        "silent",
        until === null
          ? "Silenced for good (checking only, no runs or alerts)."
          : "Silenced (checking only, no runs or alerts).",
      );
    },
    pause: async (target, name, until) => {
      const view = find(target, name);
      let stopped: number | null = null;
      if (view.record) {
        view.record.paused = { since: Date.now(), until };
        view.record.silent = null;
        if (view.record.openRun !== null) {
          stopped = view.record.openRun;
          view.record.openRun = null;
        }
      }
      sent.push({ action: "pause", name, args: [until] });
      const note = stopped !== null ? ` (stopped run ${stopped})` : "";
      did(
        view,
        "pause",
        until === null ? `Paused for good${note}.` : `Paused${note}.`,
      );
    },
    // On the machine, a resume turns an off routine on; the stand-in only
    // writes it down.
    resume: async (target, name, catchUp) => {
      const view = find(target, name, true);
      sent.push({ action: "resume", name, args: [catchUp] });
      if (view.record) {
        view.record.paused = null;
        view.record.silent = null;
      }
      did(
        view,
        "resume",
        catchUp ? "Resumed, and caught up." : "Resumed, without a catch-up.",
      );
    },
    run: async (target, name) => {
      did(find(target, name), "run", "Asked for a run now.");
    },
    trial: async (target, name, on) => {
      const view = find(target, name);
      if (view.record) view.record.trial = on ? { since: Date.now() } : null;
      did(
        view,
        on ? "trial-on" : "trial-off",
        on ? "Turned the trial on." : "Turned the trial off.",
      );
    },
    limits: async (target, name, soft) => {
      const view = find(target, name);
      if (view.record) {
        view.record.soft = soft;
        if (!soft) view.record.over = [];
      }
      did(
        view,
        soft ? "limits-soft" : "limits-hard",
        soft ? "Soft limits." : "Hard limits.",
      );
    },
    approver: async (target, name, approver) => {
      const view = find(target, name);
      sent.push({ action: "approver", name, args: [approver] });
      if (view.record) view.record.approver = approver;
      view.approver = routineApprover(approver, MACHINE_APPROVER);
      did(
        view,
        "approver",
        approver
          ? `Approver: ${approver.model} · ${approver.effort}.`
          : "No approver of its own.",
      );
    },
    answer: async (target, name, change, apply) => {
      const view = find(target, name);
      const asked = view.changes.find(
        (c) => c.id === change && c.state === "asks",
      );
      if (!asked) throw new Error(`no change ${change} waits`);
      asked.state = apply ? "applied" : "rejected";
      // An applied tidy lands as the tick's tidy does.
      if (apply && asked.tidy) {
        view.memory = afterDiff(asked.diff);
        tidyLanded(view, asked.reason, asked.diff);
      }
      did(
        view,
        "mark",
        `${apply ? "Applied" : "Rejected"} the change ${change}.`,
      );
    },
    read: async (target, name, until) => {
      const view = find(target, name);
      if (view.record)
        view.record.readUntil = Math.max(view.record.readUntil, until);
    },
    // The actions beyond the record's switches: each writes
    // down what the page sent, and changes the fixtures as little as a
    // check needs.
    start: async (target, name, routine) => {
      sent.push({ action: "start", name, args: [routine] });
      const off = views.find((v) => !v.record);
      if (target.id !== first || !off) throw new Error("no machine for it");
      const { workspace } = routine;
      const made = structuredClone(off);
      // As the machine: one with a schedule and no trigger turns on at once.
      const on = routine.schedule !== null && routine.trigger === null;
      const view: RoutineView = {
        ...made,
        name,
        folder: `${name}/`,
        workspace,
        form: made.form && { ...made.form, workspace },
        record: on
          ? fixtureRecord(name, Date.now(), {
              trial: routine.schedule?.trial ? { since: Date.now() } : null,
              keeper: null,
            })
          : null,
      };
      restate(view);
      views.push(view);
      return {
        keeper:
          routine.schedule && routine.trigger === null
            ? null
            : `${name}-keeper`,
      };
    },
    keeper: async (target, name, addTrigger) => {
      sent.push({
        action: "keeper",
        name,
        args: addTrigger === null ? [] : [addTrigger],
      });
      if (target.id !== first) throw new Error(`no routine ${name}`);
      if (addTrigger !== null) {
        const view = find(target, name, true);
        if (view.record) view.record.triggerOff = { since: Date.now() };
        view.trigger = "off";
      }
      return { keeper: `${name}-keeper` };
    },
    // As the machine: off and remove refuse a routine without due times,
    // and a schedule due more often than its runs a day, which runsPerDay
    // raises in the same act. A cron line counts as once a day here.
    trigger: async (target, name, change) => {
      const view = find(target, name, true);
      sent.push({ action: "trigger", name, args: [change] });
      const s = view.settings;
      if (change.do !== "on" && s) {
        const perDay = s.every
          ? Math.ceil(86_400_000 / s.every)
          : s.cron?.length || null;
        if (perDay === null && s.by === null)
          throw new Error(
            `${name} has no every, cron, or by: without its trigger, nothing would wake a run. Give it a schedule first`,
          );
        const most = change.runsPerDay ?? s.budget.runsPerDay;
        if (perDay !== null && most !== null && perDay > most)
          throw new Error(
            `without its trigger, each due time wakes a run, and the schedule is due ${perDay} times a day, above the ${most} runs a day that ${name} gets: allow ${perDay} with --runs-per-day ${perDay}, or change the schedule first`,
          );
        if (change.runsPerDay !== null) {
          s.budget.runsPerDay = change.runsPerDay;
          if (view.form) view.form.limits["runs-per-day"] = change.runsPerDay;
        }
      }
      if (view.record)
        view.record.triggerOff =
          change.do === "off" ? { since: Date.now() } : null;
      view.trigger =
        change.do === "remove" ? "none" : change.do === "on" ? "on" : "off";
      did(
        view,
        `trigger-${change.do}`,
        change.do === "remove"
          ? "Removed the trigger."
          : `Turned the trigger ${change.do}.`,
      );
    },
    correct: async (target, name, correction) => {
      sent.push({ action: "correct", name, args: [correction] });
      did(
        find(target, name),
        "mark",
        `Sent a correction of run ${correction.run}.`,
      );
    },
    undo: async (target, name, commit) => {
      sent.push({ action: "undo", name, args: [commit] });
      did(find(target, name), "mark", `Undid ${commit}.`);
    },
    allow: async (target, name, agent, request) => {
      sent.push({ action: "allow", name, args: [agent, request] });
      find(target, name);
    },
    disallow: async (target, name, rule) => {
      sent.push({ action: "disallow", name, args: [rule] });
      const may = find(target, name).settings?.may;
      if (!may?.run.includes(rule))
        throw new Error(`may.run of ${name} has no ${JSON.stringify(rule)}`);
      may.run = may.run.filter((r) => r !== rule);
    },
    may: async (target, name, rule) => {
      sent.push({ action: "may", name, args: [rule] });
      const may = find(target, name).settings?.may;
      if (!may) throw new Error(`${name}'s ROUTINE.md does not parse`);
      if (may.run.includes(rule))
        throw new Error(
          `may.run of ${name} has ${JSON.stringify(rule)} already`,
        );
      may.run = [...may.run, rule];
    },
    // As the machine: the form takes the change, and the log book its text.
    set: async (target, name, change) => {
      sent.push({ action: "set", name, args: [change] });
      const view = find(target, name, true);
      if (!view.form) throw new Error(`${name}'s ROUTINE.md does not parse`);
      const before = view.form;
      view.form = withChange(before, change);
      // As the machine reads ROUTINE.md again: the runs a day that a
      // switch of the trigger checks.
      const runs = view.form.limits["runs-per-day"];
      if (view.settings && runs !== undefined)
        view.settings.budget.runsPerDay = runs;
      view.workspace = view.form.workspace;
      view.sandbox = {
        ...view.sandbox,
        sandbox: view.form.sandbox,
        domains: view.form.domains,
      };
      view.log = [
        ...view.log,
        {
          at: Date.now(),
          routine: name,
          kind: "change",
          by: "you",
          run: null,
          files: ["ROUTINE.md"],
          commit: "5e77125",
          text: formChanges(before, view.form).join(", "),
        },
      ];
    },
    rename: async (target, name, to) => {
      sent.push({ action: "rename", name, args: [to] });
      const view = find(target, name, true);
      if (views.some((v) => v.name === to))
        throw new Error(`the repo has a folder ${to}`);
      const runs = view.record?.runs ?? 0;
      view.name = to;
      view.folder = `${to}/`;
      if (view.record)
        view.record = {
          ...view.record,
          name: to,
          formerNames: [
            ...(view.record.formerNames ?? []),
            { name, runs, until: Date.now() },
          ],
          keeper: null,
        };
      did(view, "rename", `Renamed from ${name} to ${to}.`);
    },
    remove: async (target, name) => {
      sent.push({ action: "remove", name, args: [] });
      const view = find(target, name, true);
      const own = machine(target);
      own.views.splice(own.views.indexOf(view), 1);
      own.removed.push({
        name,
        machine: "",
        at: Date.now(),
        commit: "5e1f0a2",
      });
    },
    // As moveRoutine: a target that refuses leaves the routine where it is.
    move: async (target, name, to) => {
      sent.push({ action: "move", name, args: [to.label] });
      const view = find(target, name, true);
      if (refuses)
        throw new Error(
          `${to.label} refused ${name}, which stays on ${target.label}: ${refuses}`,
        );
      const from = machine(target);
      from.views.splice(from.views.indexOf(view), 1);
      const at = Date.now();
      from.removed.push({
        name,
        machine: "",
        at,
        commit: "7a3c9e1",
        to: to.label,
      });
      if (view.record)
        view.record = {
          ...view.record,
          formerNames: [
            ...(view.record.formerNames ?? []),
            { name, runs: view.record.runs, until: at, machine: target.label },
          ],
          keeper: null,
        };
      did(view, "move", `Moved in from ${target.label} in 7a3c9e1.`);
      machine(to).views.push(view);
    },
    // As the machine: at once, also on manual and with an unchanged file,
    // but not while a run is open or without a memory.md.
    tidy: async (target, name) => {
      sent.push({ action: "tidy", name, args: [] });
      const view = find(target, name);
      const record = view.record as RoutineRecord;
      if (record.openRun !== null)
        throw new Error(
          `run ${record.openRun} of ${name} is open: tidy after it`,
        );
      if (!view.memory?.trim())
        throw new Error(`${name}'s memory.md is empty or missing`);
      const at = Date.now();
      const lines = view.memory.trimEnd().split("\n");
      const keeps = lines.map((_, i) => keepsLine(lines, i));
      const kept = lines.filter((_, i) => keeps[i]);
      record.tidied = { at, blob: `${at.toString(16)}0000` };
      view.tidyDue = tidyDueOf(record);
      if (kept.length === lines.length)
        return {
          outcome: "unchanged",
          text: `${name}'s memory.md needs no tidy: it stays as it is.`,
        };
      const after = `${kept.join("\n")}\n`;
      const summary = `${lines.length} → ${kept.length} lines. Dropped what aged and what repeated.`;
      const diff = [
        "--- a/memory.md",
        "+++ b/memory.md",
        `@@ -1,${lines.length} +1,${kept.length} @@`,
        ...lines.map((line, i) => `${keeps[i] ? " " : "-"}${line}`),
        "",
      ].join("\n");
      if ((record.tidy ?? TIDY_DEFAULT).mode === "ask") {
        const id = `t-${at}-${view.changes.length}`;
        view.changes.push({
          id,
          run: null,
          file: "memory.md",
          reason: summary,
          diff,
          at,
          approver: null,
          state: "asks",
          commit: null,
          tidy: {
            why: "Its mode is ask.",
            flagged: [],
            base: record.tidied.blob,
          },
        });
        view.log = [
          ...view.log,
          {
            at,
            routine: name,
            kind: "asks",
            change: id,
            file: "memory.md",
            reason: summary,
          },
        ];
        restate(view);
        return {
          outcome: "asks",
          text: `The tidy of ${name}'s memory.md waits for you: ${summary}`,
        };
      }
      view.memory = after;
      tidyLanded(view, summary, diff);
      restate(view);
      return {
        outcome: "committed",
        text: `Tidied ${name}'s memory.md: ${summary}`,
      };
    },
    memory: async (target, name, change) => {
      sent.push({ action: "memory", name, args: [change] });
      const view = find(target, name);
      const record = view.record as RoutineRecord;
      record.tidy = { ...(record.tidy ?? TIDY_DEFAULT), ...change };
      view.tidyDue = tidyDueOf(record);
      // As the machine's ama routine memory logs it, in fewer words.
      const { mode, schedule } = record.tidy;
      const when =
        schedule === "manual"
          ? "only on your word"
          : "every" in schedule
            ? `every ${schedule.every}`
            : `at ${schedule.cron.join(" and ")}`;
      did(view, "memory", `The tidy of memory.md: ${mode}, ${when}.`);
    },
    mark: async (target, name, key, done) => {
      sent.push({ action: "mark", name, args: [key, done] });
      const view = find(target, name);
      if (!view.unknown.some((a) => a.key === key))
        throw new Error(`no action ${key} waits for a mark`);
      view.unknown = view.unknown.filter((a) => a.key !== key);
      did(view, "mark", `marked ${key} as ${done ? "done" : "not-done"}`);
    },
  };
}

/**
 * Whether the stand-in's tidy keeps line `i` of memory.md: a blank line, or
 * one that says no "(as of", which it takes as aged, and repeats no line
 * above it.
 */
function keepsLine(lines: string[], i: number): boolean {
  const line = lines[i] ?? "";
  if (!line.trim()) return true;
  return !line.includes("(as of") && lines.indexOf(line) === i;
}

/** The file after a diff of the whole file: its context and its added lines. */
function afterDiff(diff: string): string {
  const body = diff.split("\n").filter((l) => !/^(---|\+\+\+|@@) /.test(l));
  return `${body
    .filter((l) => l.startsWith(" ") || l.startsWith("+"))
    .map((l) => l.slice(1))
    .join("\n")}\n`;
}

/** A tidy that landed: its commit in the log book, with its diff and its summary. */
function tidyLanded(view: RoutineView, summary: string, diff: string): void {
  const at = Date.now();
  // memory.md changed, so a tidy that waits read an older file.
  for (const c of view.changes)
    if (c.tidy && c.state === "asks") c.state = "dropped";
  view.log = [
    ...view.log,
    {
      at,
      routine: view.name,
      kind: "change",
      by: "tidy",
      run: null,
      files: ["memory.md"],
      commit: at.toString(16).slice(-7),
      text: summary,
      diff,
    },
  ];
}

/** When the next tidy is due after the last one, with a made-up next time for cron lines, which the machine reckons. */
function tidyDueOf(record: RoutineRecord): number | null {
  const { schedule } = record.tidy ?? TIDY_DEFAULT;
  if (schedule === "manual") return null;
  if ("cron" in schedule) return Date.now() + 86_400_000;
  const from = record.tidied?.at ?? record.createdAt;
  return from + (parseDuration(schedule.every) ?? 0);
}
