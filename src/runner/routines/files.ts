// The machine's repo of routines and a routine's folder (D12, P1): where the
// repo is, its start, a new routine's subfolder, and the readers of
// ROUTINE.md and SANDBOX.yaml, whose errors name the line.

import { existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SANDBOX,
  durationMs,
  missingLimits,
  type RoutineChange,
  type RoutineForm,
  type RoutineLimit,
  type RoutineSettings,
  routineNameError,
  type SandboxEntry,
  SETTING_WORD,
  VERDICTS,
  type Verdict,
  withChange,
  workspaceProblem,
} from "../../view/routines.ts";
import type { Env } from "../paths.ts";
import { ROUTINE_PROFILE } from "../profiles.ts";
import { commitStaged, git } from "./git.ts";
import { cronLineError, cronTimes, deadlineOf, zoneOf } from "./schedule.ts";

/**
 * The machine's repo of routines: $AMA_ROUTINES_DIR, or else
 * ~/projects/ai/routines/<session>, since a machine's session carries the
 * machine's name (D12).
 */
export function repoDir(session: string, env: Env): string {
  if (env.AMA_ROUTINES_DIR) return env.AMA_ROUTINES_DIR;
  // Syncthing carries the default folder to every machine, so a test's
  // session never falls back to it.
  if (session.startsWith("ama-test-")) {
    throw new Error(`the test session ${session} needs AMA_ROUTINES_DIR`);
  }
  return join(env.HOME || homedir(), "projects", "ai", "routines", session);
}

/** A routine's folder in the repo. */
export function routineDir(repo: string, name: string): string {
  const error = routineNameError(name);
  if (error) throw new Error(error);
  return join(repo, name);
}

/** The file names that a routine's folder holds (P1). */
export const ROUTINE_FILE = "ROUTINE.md";
/** The trigger script (D83), which the tick runs at each due time. */
export const TRIGGER = "trigger";
/** The listener, a part of the trigger too. */
export const LISTEN = "listen";
/**
 * The trigger script's name before D83. The tick renamed it once in each
 * routine (renameOldTrigger in tick.ts). After that, a routine with a file
 * of this name is broken, with OLD_TRIGGER_ERROR, which names the fix.
 */
export const OLD_TRIGGER = "watch";
const OLD_TRIGGER_ERROR = `the file ${OLD_TRIGGER} is the trigger script's name from before D83: rename it to ${TRIGGER}, and commit it`;
export const MEMORY = "memory.md";
export const SANDBOX_FILE = "SANDBOX.yaml";

export const NOTES = "notes";

/** The entries of a routine's folder that a run may write (D10, P18): two files and a folder. */
export const RUN_WRITABLE_ENTRIES = [ROUTINE_FILE, MEMORY, NOTES];

/**
 * Makes the repo when it does not exist. The scripts' own notes are not in
 * it: they are in ama's state folder (scriptCopy).
 */
export async function ensureRepo(repo: string, env: Env): Promise<void> {
  if (existsSync(join(repo, ".git"))) return;
  await mkdir(repo, { recursive: true });
  await git(repo, ["init", "--quiet"], env);
  await git(
    repo,
    ["commit", "--quiet", "--allow-empty", "-m", "Start the routines"],
    env,
  );
}

/** A file of the repo as of its last commit, or null when that commit has none. */
export async function atHead(
  repo: string,
  path: string,
  env: Env,
): Promise<string | null> {
  try {
    return await git(repo, ["show", `HEAD:${path}`], env);
  } catch {
    return null;
  }
}

/** Which of `files` of the routine's folder the repo's last commit has. */
export async function filesAtHead(
  repo: string,
  name: string,
  files: string[],
  env: Env,
): Promise<string[]> {
  const listed = await git(
    repo,
    [
      "ls-tree",
      "-z",
      "--name-only",
      "HEAD",
      "--",
      ...files.map((f) => `${name}/${f}`),
    ],
    env,
  ).catch(() => "");
  return listed
    .split("\0")
    .filter(Boolean)
    .map((path) => path.slice(name.length + 1));
}

/**
 * Whether the routine has a trigger as of the repo's last commit (D83): its
 * trigger script, its listener, or the triage of `settings`, which are the
 * settings there.
 */
export async function triggerAtHead(
  repo: string,
  name: string,
  settings: RoutineSettings | null,
  env: Env,
): Promise<boolean> {
  if (settings?.gate.triage) return true;
  return (await filesAtHead(repo, name, [TRIGGER, LISTEN], env)).length > 0;
}

/**
 * The copy of a routine's scripts as of the repo's last commit (P27), in
 * the routine's record folder, or null when that commit has no such
 * routine. The tick runs `trigger` and `listen` only from here: a file that
 * a run plants in the working folder runs nowhere before Robert commits
 * it. The copy leaves out what a run may write, so a run's commit does not
 * move it; a change of a script or a helper file does. Its `state` is a
 * link to the scripts' own notes in the record folder, which outlive the
 * copies. Old copies stay until dropOldCopies.
 *
 * lessismore: `git archive` leaves out a file that a .gitattributes of
 * Robert's marks export-ignore. Revisit when a routine's folder has one.
 */
export async function scriptCopy(
  repo: string,
  name: string,
  record: string,
  env: Env,
): Promise<string | null> {
  let listing: string;
  try {
    listing = await git(repo, ["ls-tree", "-z", `HEAD:${name}`], env);
  } catch {
    return null;
  }
  // Each entry is "<mode> <type> <hash>\t<name>".
  const entries = listing
    .split("\0")
    .filter(Boolean)
    .filter(
      (e) => !RUN_WRITABLE_ENTRIES.includes(e.slice(e.indexOf("\t") + 1)),
    );
  const key = new Bun.CryptoHasher("sha256")
    .update(entries.join("\0"))
    .digest("hex")
    .slice(0, 16);
  const copies = join(record, "copy");
  const copy = join(copies, key);
  if (!existsSync(copy)) {
    // The copy appears with one rename, so no script runs half of one.
    const part = `${copy}.part`;
    await rm(part, { recursive: true, force: true });
    await mkdir(part, { recursive: true });
    const paths = entries.map((e) => e.slice(e.indexOf("\t") + 1));
    if (paths.length > 0) {
      const tarball = `${copy}.tar`;
      await git(
        repo,
        [
          "archive",
          "--format=tar",
          "-o",
          tarball,
          `HEAD:${name}`,
          "--",
          ...paths,
        ],
        env,
      );
      const tar = Bun.spawnSync(["tar", "-x", "-f", tarball, "-C", part], {
        stderr: "pipe",
      });
      await rm(tarball, { force: true });
      if (tar.exitCode !== 0)
        throw new Error(`tar: ${tar.stderr.toString().trim()}`);
    }
    const notes = join(record, "state");
    await mkdir(notes, { recursive: true });
    await rm(join(part, "state"), { recursive: true, force: true });
    await symlink(notes, join(part, "state"));
    await rename(part, copy);
  }
  return copy;
}

/** Removes the copies of scripts other than `keep`, once no listener runs from them. */
export async function dropOldCopies(
  record: string,
  keep: string,
): Promise<void> {
  const copies = join(record, "copy");
  for (const old of await readdir(copies).catch(() => [])) {
    const path = join(copies, old);
    if (path !== keep) await rm(path, { recursive: true, force: true });
  }
}

/**
 * Makes a routine's subfolder with an empty memory, notes/, and a
 * ROUTINE.md that names no limits yet (D27), and commits it.
 */
export async function createRoutine(
  repo: string,
  name: string,
  env: Env,
  text = unwrittenText(),
): Promise<string> {
  const dir = routineDir(repo, name);
  if (existsSync(dir)) throw new Error(`the routine ${name} exists`);
  await ensureRepo(repo, env);
  await mkdir(join(dir, "notes"), { recursive: true });
  await writeFile(join(dir, "notes", ".keep"), "");
  await writeFile(join(dir, MEMORY), "");
  await writeFile(join(dir, ROUTINE_FILE), text);
  await git(repo, ["add", "-A", "--", name], env);
  await commitStaged(repo, [name], `New routine ${name}`, env);
  return dir;
}

/**
 * The subfolders of the repo's last commit with a ROUTINE.md (P27), also
 * those whose name is no routine's name.
 */
export async function listRoutines(repo: string, env: Env): Promise<string[]> {
  let files: string;
  try {
    files = await git(
      repo,
      ["ls-tree", "-r", "-z", "--name-only", "HEAD"],
      env,
    );
  } catch {
    return [];
  }
  return files
    .split("\0")
    .map((f) => /^([^/]+)\/ROUTINE\.md$/.exec(f)?.[1])
    .filter((n): n is string => n !== undefined)
    .sort();
}

/**
 * A new routine's ROUTINE.md until its keeper writes it, with the workspace
 * that Robert started it in (D79), or none, and the schedule that Robert
 * gave a routine with a trigger (D83), which says how often the trigger
 * looks, or else a placeholder. Throws what is wrong with the schedule, and
 * for a deadline that has passed at `now`.
 */
export function unwrittenText(
  workspace: string | null = null,
  schedule: Schedule | null = null,
  now = Date.now(),
): string {
  const settings = [
    ...(schedule === null ? ["every: 1h"] : scheduleLines(schedule)),
    ...(workspace === null ? [] : [workspaceLine(workspace)]),
  ];
  const text = `---\n${settings.join("\n")}\n---\n\nWhat a run of this routine does.\n`;
  writtenSettings(text, schedule?.by ?? null, now);
  return text;
}

/** A routine's schedule as ROUTINE.md takes it: every, such as 1d, or cron lines, with their tz and late; and a once routine's deadline. */
export interface Schedule {
  every: string | null;
  cron: string[];
  tz: string | null;
  late: string | null;
  /** A once routine's deadline, such as 2026-12-12 18:00, or null for a routine that goes on. */
  by: string | null;
}

/** ROUTINE.md's lines of the schedule. Throws when it has none, and for a value that adds a line. */
export function scheduleLines(given: Schedule): string[] {
  for (const key of ["every", "tz", "late"] as const) {
    const value = given[key];
    if (value !== null && !SETTING_WORD.test(value))
      throw new Error(`${key} must be one word, not ${JSON.stringify(value)}`);
  }
  if (given.every === null && given.cron.length === 0 && given.by === null)
    throw new Error("give a schedule: every, cron, or by");
  // The cron lines and the deadline go in quotes.
  return [
    given.every && `every: ${given.every}`,
    given.cron.length > 0 &&
      `cron:\n${given.cron.map((l) => `  - ${JSON.stringify(l)}`).join("\n")}`,
    given.tz && `tz: ${given.tz}`,
    given.late && `late: ${given.late}`,
    given.by && `once: true\nby: ${JSON.stringify(given.by)}`,
  ].filter((line): line is string => typeof line === "string" && line !== "");
}

/**
 * The settings of a ROUTINE.md that ama wrote. Throws what is wrong with a
 * value, without the line of a file that nobody wrote, and for a deadline
 * `by` that has passed at `now`.
 */
function writtenSettings(
  text: string,
  by: string | null,
  now: number,
): RoutineSettings {
  let read: RoutineSettings;
  try {
    read = parseRoutine(text).settings;
  } catch (err) {
    throw new Error((err as Error).message.replace(/^line \d+: /, ""));
  }
  if (read.by !== null && read.by <= now)
    throw new Error(`by has passed: ${by}`);
  return read;
}

/** ROUTINE.md's line of the workspace `name` (D79), quoted as YAML needs. */
function workspaceLine(name: string): string {
  return `workspace: ${yamlText(name)}`;
}

/**
 * `text` as a YAML value: as it is where YAML reads it back so, else quoted.
 * Text with `#`, `'`, or `"` is quoted too, so that COMMENT still finds a
 * comment after it on its line.
 */
function yamlText(text: string): string {
  if (/[#'"]/.test(text)) return JSON.stringify(text);
  try {
    const read = Bun.YAML.parse(`k: ${text}`) as { k?: unknown } | null;
    if (read?.k === text) return text;
  } catch {}
  // JSON's string is one of YAML's double-quoted ones.
  return JSON.stringify(text);
}

/** What ama makes a routine from without a keeper (`ama routine create` with a schedule). */
export interface FreshRoutine extends Schedule {
  /** What a run does: the file's instructions. */
  task: string;
  /** The workspace that groups it on the Ledger (D79), or null for none. */
  workspace: string | null;
  /** The runs' profile, model, and effort, or null for the routine's default. */
  profile: string | null;
  model: string | null;
  effort: string | null;
  /** The four limits (D27): those of routines.new in config.yaml, or what Robert gave instead. */
  runsPerDay: number;
  dollarsPerWeek: number;
  dollarsPerRun: number;
  maxMinutes: number;
}

/**
 * The ROUTINE.md of a routine without a trigger, whose every due time
 * wakes a run (scheduleEvent): the settings that a keeper would write, and
 * the task as the instructions. Throws what is wrong with a value, for a
 * deadline that has passed at `now`, and for a schedule that is due more
 * often than runsPerDay, with the way to allow it: each due time is a
 * model call, and past the limit the routine's runs would wait each day.
 */
export function freshRoutineText(given: FreshRoutine, now: number): string {
  // Each of these is one word, so that none adds a line to the settings.
  for (const key of ["profile", "model", "effort"] as const) {
    const value = given[key];
    if (value !== null && !SETTING_WORD.test(value))
      throw new Error(`${key} must be one word, not ${JSON.stringify(value)}`);
  }
  const task = given.task.trim();
  if (task === "") throw new Error("the task is empty");
  const settings = [
    ...scheduleLines(given),
    "run:",
    given.profile && `  profile: ${given.profile}`,
    given.model && `  model: ${given.model}`,
    given.effort && `  effort: ${given.effort}`,
    `  max-minutes: ${given.maxMinutes}`,
    "tell: now",
    "budget:",
    `  runs-per-day: ${given.runsPerDay}`,
    `  dollars-per-week: ${given.dollarsPerWeek}`,
    `  dollars-per-run: ${given.dollarsPerRun}`,
    given.workspace !== null && workspaceLine(given.workspace),
  ].filter(Boolean);
  const text = `---
${settings.join("\n")}
---

${task}

Tell Robert the result with \`ama routine tell\`, unless the lines above name another place for it.
`;
  const read = writtenSettings(text, given.by, now);
  const perDay = overDue(read, now);
  if (perDay !== null)
    throw new Error(
      `the schedule is due ${perDay} times a day, above the ${given.runsPerDay} runs a day that the routine gets: allow ${perDay} with "Runs a day" in the form, or --runs-per-day ${perDay}, or change the schedule`,
    );
  return text;
}

/**
 * How often a day the schedule is due at `now`, when that is above the
 * settings' runs a day, or else null. For a routine without its trigger
 * each due time wakes a run, which is a model call, and past its runs a
 * day they would wait each day.
 */
export function overDue(settings: RoutineSettings, now: number): number | null {
  const perDay = busiestDay(settings, now);
  const most = settings.budget.runsPerDay;
  return most !== null && perDay > most ? perDay : null;
}

/** How often the schedule is due on the busiest of the 7 days after `now`. */
function busiestDay(settings: RoutineSettings, now: number): number {
  const DAY = 24 * 3_600_000;
  if (settings.every !== null) return Math.ceil(DAY / settings.every);
  const cron = settings.cron;
  if (cron === null) return 0;
  // A day's count beyond a minute's times is as good as any other.
  return Math.max(
    ...[0, 1, 2, 3, 4, 5, 6].map(
      (d) =>
        cronTimes(cron, settings.tz, now + d * DAY, now + (d + 1) * DAY, 1441)
          .length,
    ),
  );
}

/** A workspace's name as ROUTINE.md has it (D79), trimmed, or null for none or one that is no name. */
function workspaceIn(value: unknown): string | null {
  return typeof value === "string" && workspaceProblem(value) === null
    ? value.trim()
    : null;
}

/**
 * The workspace that ROUTINE.md's `text` names (D79), also when another of
 * its settings is wrong, so that a broken routine stays in its workspace on
 * the Ledger. Null without the line, for a line that is no name, and for
 * settings that are no YAML.
 */
export function routineWorkspace(text: string | null): string | null {
  const lines = text?.split("\n") ?? [];
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (lines[0]?.trim() !== "---" || end < 0) return null;
  try {
    const data = Bun.YAML.parse(lines.slice(1, end).join("\n"));
    return typeof data === "object" && data !== null && !Array.isArray(data)
      ? workspaceIn((data as Record<string, unknown>).workspace)
      : null;
  } catch {
    return null;
  }
}

/** A routine's settings and instructions, or why its file does not parse. */
export type ReadRoutine =
  | { settings: RoutineSettings; instructions: string; error: null }
  | { settings: null; instructions: string; error: string };

/**
 * The ROUTINE.md of a routine's working folder, as Robert or a run left it,
 * or the error of a folder with the trigger script's old name.
 */
export async function readRoutine(dir: string): Promise<ReadRoutine> {
  const text = await readFile(join(dir, ROUTINE_FILE), "utf8").catch(
    () => null,
  );
  return withOldTrigger(routineOf(text), existsSync(join(dir, OLD_TRIGGER)));
}

/**
 * The ROUTINE.md of the repo's last commit: the one in effect (P27), or the
 * error of a commit with the trigger script's old name.
 */
export async function readRoutineAtHead(
  repo: string,
  name: string,
  env: Env,
): Promise<ReadRoutine> {
  const [text, old] = await Promise.all([
    atHead(repo, `${name}/${ROUTINE_FILE}`, env),
    filesAtHead(repo, name, [OLD_TRIGGER], env),
  ]);
  return withOldTrigger(routineOf(text), old.length > 0);
}

/** The routine as `read` has it, or broken when its folder has the trigger script's old name. */
export function withOldTrigger(read: ReadRoutine, old: boolean): ReadRoutine {
  return old && read.settings
    ? { settings: null, instructions: "", error: OLD_TRIGGER_ERROR }
    : read;
}

/**
 * Why the routine's ROUTINE.md in git's index, or in the index `own`
 * names, is not one that the tick would take once committed, or null: it
 * must be a file, not a link, and parse and name its limits (D27), and the
 * folder must not have the trigger script's old name.
 */
export async function stagedRoutineError(
  repo: string,
  name: string,
  env: Env,
  own: { index?: string } = {},
): Promise<string | null> {
  const path = `${name}/${ROUTINE_FILE}`;
  // Each entry is "<mode> <hash> <stage>\t<path>"; a folder of that name
  // shows the paths under it.
  const entries = (
    await git(repo, ["ls-files", "-s", "-z", "--", path], env, own)
  )
    .split("\0")
    .filter(Boolean);
  const [entry] = entries;
  if (
    entries.length !== 1 ||
    !entry?.endsWith(`\t${path}`) ||
    !/^100(644|755) /.test(entry)
  )
    return `${ROUTINE_FILE} is no file`;
  const old = await git(
    repo,
    ["ls-files", "-z", "--", `${name}/${OLD_TRIGGER}`],
    env,
    own,
  );
  const read = withOldTrigger(
    routineOf(
      await git(repo, ["show", `:${path}`], env, own).catch(() => null),
    ),
    old !== "",
  );
  if (!read.settings) return read.error;
  const missing = missingLimits(read.settings);
  return missing.length > 0
    ? `${ROUTINE_FILE} names no ${missing.join(", ")}`
    : null;
}

/** What `text` holds as a ROUTINE.md, with null for a file that is missing. */
export function routineOf(text: string | null): ReadRoutine {
  if (text === null) {
    return {
      settings: null,
      instructions: "",
      error: `${ROUTINE_FILE} is missing`,
    };
  }
  try {
    return { ...parseRoutine(text), error: null };
  } catch (err) {
    return {
      settings: null,
      instructions: "",
      error: `${ROUTINE_FILE}, ${(err as Error).message}`,
    };
  }
}

/** A once routine's `by:`, as YAML gives it: a date and a time of day. */
const BY = /^\d{4}-\d{2}-\d{2}[ T]([01]\d|2[0-3]):[0-5]\d$/;

/** A problem in a file, at a line counted from 1. */
class LineError extends Error {
  constructor(line: number, message: string) {
    super(`line ${line}: ${message}`);
  }
}

/**
 * Parses ROUTINE.md: YAML settings between "---" lines, then the
 * instructions. Throws a LineError for the first problem.
 */
export function parseRoutine(text: string): {
  settings: RoutineSettings;
  instructions: string;
} {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") {
    throw new LineError(
      1,
      'the file starts with the settings, after a "---" line',
    );
  }
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) {
    throw new LineError(lines.length, 'the settings end with a "---" line');
  }
  // The YAML's line 1 is the file's line 2.
  const yaml = lines.slice(1, end);
  const data = parseYaml(yaml, 1);
  const at = (...path: string[]) => keyLine(yaml, path) + 1;
  const settings = readSettings(data, at);
  return {
    settings,
    instructions: lines
      .slice(end + 1)
      .join("\n")
      .trim(),
  };
}

/** A command of may.run, with the day when "Allow for this routine" added it (P10), or null. */
export interface MayCommand {
  rule: string;
  date: string | null;
}

/** The comment on a line of may.run that "Allow for this routine" wrote. */
const ALLOWED = /#\s*allowed (\d{4}-\d{2}-\d{2})\s*$/;

/** may.run of ROUTINE.md's text, each command with its day. Throws as parseRoutine does. */
export function mayCommands(text: string): MayCommand[] {
  const { settings } = parseRoutine(text);
  const yaml = text.split("\n");
  const dates = new Map<string, string>();
  const run = runBlock(yaml);
  for (const line of run ? yaml.slice(run.start + 1, run.end) : []) {
    const date = ALLOWED.exec(line)?.[1];
    const item = /^\s*-\s*(.*)$/.exec(line)?.[1];
    if (!date || item === undefined) continue;
    const rule = Bun.YAML.parse(item);
    if (typeof rule === "string") dates.set(rule, date);
  }
  return settings.may.run.map((rule) => ({
    rule,
    date: dates.get(rule) ?? null,
  }));
}

/**
 * ROUTINE.md's text with may.run set to `commands`, as a block list with
 * each one's day as a comment. The rest of the text stays as it is. Throws
 * when the text does not parse, or writes `may` on one line.
 */
export function withMayCommands(text: string, commands: MayCommand[]): string {
  parseRoutine(text);
  const lines = text.split("\n");
  const run = runBlock(lines);
  const block = (indent: string) =>
    commands.length === 0
      ? [`${indent}run: []`]
      : [
          `${indent}run:`,
          ...commands.map(
            ({ rule, date }) =>
              `${indent}  - ${JSON.stringify(rule)}${date ? `  # allowed ${date}` : ""}`,
          ),
        ];
  if (run) {
    lines.splice(run.start, run.end - run.start, ...block(run.indent));
  } else {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
    const may = lines.findIndex((l, i) => i < end && /^may\s*:/.test(l));
    if (may < 0) lines.splice(end, 0, "may:", ...block("  "));
    else if (!/^may\s*:\s*(#.*)?$/.test(lines[may] ?? ""))
      throw new Error("may is written on one line: write it as a block");
    else lines.splice(may + 1, 0, ...block(childIndent(lines, may)));
  }
  const changed = lines.join("\n");
  const got = parseRoutine(changed).settings.may.run;
  if (JSON.stringify(got) !== JSON.stringify(commands.map((c) => c.rule)))
    throw new Error("may.run did not take the change: write it as a block");
  return changed;
}

/**
 * ROUTINE.md's settings as the forms hold them (RoutineForm), with the
 * routine's entry of SANDBOX.yaml. Throws as parseRoutine does.
 */
export function routineForm(
  text: string,
  entry: SandboxEntry = DEFAULT_SANDBOX,
): RoutineForm {
  const { settings, instructions } = parseRoutine(text);
  const lines = text.split("\n");
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  // The schedule's two texts as the file has them: 90m stays 90m.
  const data = (parseYaml(lines.slice(1, end), 1) ?? {}) as Record<
    string,
    unknown
  >;
  const { run, budget } = settings;
  const limits: RoutineForm["limits"] = {};
  if (budget.runsPerDay !== null) limits["runs-per-day"] = budget.runsPerDay;
  if (budget.dollarsPerWeek !== null)
    limits["dollars-per-week"] = budget.dollarsPerWeek;
  if (budget.dollarsPerRun !== null)
    limits["dollars-per-run"] = budget.dollarsPerRun;
  if (run.maxMinutes !== null) limits["max-minutes"] = run.maxMinutes;
  return {
    task: instructions,
    every:
      typeof data.every === "string" ? data.every.replace(/\s/g, "") : null,
    cron: settings.cron ?? [],
    by: typeof data.by === "string" ? data.by.replace("T", " ") : null,
    profile: run.profile === ROUTINE_PROFILE ? null : run.profile,
    model: run.model,
    effort: run.effort,
    limits,
    sandbox: entry.sandbox,
    domains: entry.domains,
    // parseRoutine took it, so it is a name.
    workspace: workspaceIn(data.workspace),
  };
}

/**
 * ROUTINE.md's text with the change of its settings: the lines of each
 * setting that gets another value, and no other line. A schedule without
 * cron lines takes out `late`, which goes with them only. Throws when the
 * text does not parse before or after, or when the result holds other
 * settings than the change asks for, such as for settings in YAML's flow
 * style: Robert or the keeper then changes the file.
 *
 * lessismore: a comment on a line of a list that changes, such as a cron
 * line's, goes with the list. Revisit when one goes missing.
 */
export function withRoutineChange(text: string, change: RoutineChange): string {
  const before = routineForm(text);
  // The sandbox's two settings are another file's.
  const { sandbox, domains, ...own } = change;
  const want = withChange(before, own);
  const lines = text.split("\n");
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  let yaml = lines.slice(1, end);
  const fail = (why: string) =>
    new Error(
      `${ROUTINE_FILE} cannot take the change (${why}): change the file by hand, or with the routine's keeper`,
    );
  const set = (path: string[], value: Value, at?: number) => {
    try {
      yaml = withKey(yaml, path, value, at);
    } catch (err) {
      throw fail((err as Error).message);
    }
  };
  const differs = (a: unknown, b: unknown) =>
    JSON.stringify(a) !== JSON.stringify(b);
  if (differs([before.every, before.cron], [want.every, want.cron])) {
    // The new schedule takes the old one's place.
    const old = ["every", "cron"]
      .map((key) => blockOf(yaml, key, "", 0, yaml.length)?.start)
      .filter((start) => start !== undefined);
    const at = old.length > 0 ? Math.min(...old) : 0;
    set(["every"], null);
    set(["cron"], null);
    if (want.every !== null) set(["every"], want.every, at);
    else if (want.cron.length > 0) set(["cron"], want.cron, at);
    if (want.cron.length === 0) set(["late"], null);
  }
  if (before.by !== want.by) {
    set(["once"], want.by === null ? null : "true");
    set(["by"], want.by === null ? null : JSON.stringify(want.by));
  }
  for (const key of ["profile", "model", "effort"] as const)
    if (before[key] !== want[key]) set(["run", key], want[key]);
  if (before.workspace !== want.workspace)
    set(
      ["workspace"],
      want.workspace === null ? null : yamlText(want.workspace),
    );
  for (const limit of Object.keys(change.limits ?? {}) as RoutineLimit[])
    if (before.limits[limit] !== want.limits[limit])
      set(
        [limit === "max-minutes" ? "run" : "budget", limit],
        String(want.limits[limit]),
      );
  const rest =
    before.task === want.task ? lines.slice(end + 1) : ["", want.task, ""];
  const result = [lines[0], ...yaml, lines[end], ...rest].join("\n");
  let got: RoutineForm;
  try {
    got = routineForm(result);
  } catch (err) {
    throw fail((err as Error).message);
  }
  if (differs(got, want)) throw fail("its settings are not written as a block");
  // What the forms do not hold stays as it was.
  const others = (t: string) => {
    const { gate, may, tell, keep, tz, late } = parseRoutine(t).settings;
    return { gate, may, tell, keep, tz, late: want.cron.length > 0 && late };
  };
  if (differs(others(text), others(result)))
    throw fail("it would change another setting");
  return result;
}

/**
 * ROUTINE.md's text without its section trigger: (D83), and every other
 * line as it is. Throws when the text does not parse, or when the result
 * would change another setting than the triage.
 */
export function withoutTrigger(text: string): string {
  const before = parseRoutine(text).settings;
  const lines = text.split("\n");
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  const yaml = withKey(lines.slice(1, end), ["trigger"], null);
  const result = [lines[0], ...yaml, ...lines.slice(end)].join("\n");
  const want = { ...before, gate: { ...before.gate, triage: null } };
  let after: RoutineSettings | null = null;
  try {
    after = parseRoutine(result).settings;
  } catch {}
  if (!Bun.deepEquals(after, want))
    throw new Error(
      `ama cannot take the section trigger: out of ${ROUTINE_FILE}: take it out by hand, and commit it`,
    );
  return result;
}

/**
 * ROUTINE.md's text with gate.triage moved to trigger.triage (D83), or the
 * text as it is without gate.triage. The triage's lines stay as they are,
 * under a new section trigger: in gate's place, and gate goes when nothing
 * is left in it. Throws when the result would not hold the same settings,
 * such as for a gate in YAML's flow style: Robert then moves it by hand.
 *
 * lessismore: a part of the tick's one-time rename (renameOldTrigger in
 * tick.ts). Revisit when storm's and agent-1's routines have moved.
 */
export function movedTriage(text: string): string {
  const lines = text.split("\n");
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (lines[0]?.trim() !== "---" || end < 0) return text;
  const yaml = lines.slice(1, end);
  const data = asMap(yamlOf(yaml));
  const gate = asMap(data?.gate);
  if (!data || !gate || !Object.hasOwn(gate, "triage")) return text;
  const fail = (why: string) =>
    new Error(
      `ama cannot move gate.triage to trigger.triage (${why}): move it by hand, and commit it`,
    );
  if (Object.hasOwn(data, "trigger"))
    throw fail("the file has a section trigger: already");
  const parent = blockOf(yaml, "gate", "", 0, yaml.length);
  if (!parent || !/^gate\s*:\s*(#.*)?$/.test(yaml[parent.start] ?? ""))
    throw fail("gate is written on one line");
  const own = blockOf(
    yaml,
    "triage",
    childIndent(yaml, parent.start),
    parent.start + 1,
    parent.end,
  );
  if (!own) throw fail("its triage is not written as a block");
  const { triage, ...left } = gate;
  const keeps = Object.keys(left).length > 0;
  const moved = [
    ...yaml.slice(0, parent.start),
    "trigger:",
    ...yaml.slice(own.start, own.end),
    ...(keeps
      ? [
          ...yaml.slice(parent.start, own.start),
          ...yaml.slice(own.end, parent.end),
        ]
      : []),
    ...yaml.slice(parent.end),
  ];
  const { gate: _gate, ...rest } = data;
  const want = { ...rest, ...(keeps && { gate: left }), trigger: { triage } };
  if (!Bun.deepEquals(yamlOf(moved), want))
    throw fail("its lines did not take it");
  return [lines[0], ...moved, ...lines.slice(end)].join("\n");
}

/** The value of YAML's `lines`, or null for lines that do not parse. */
function yamlOf(lines: string[]): unknown {
  try {
    return Bun.YAML.parse(lines.join("\n"));
  } catch {
    return null;
  }
}

/** `value` when it is a map, or else null. */
function asMap(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * SANDBOX.yaml's text with the routine's `sandbox` and `domains` set, and
 * every other line as it is. An entry that is left without a line goes.
 * Throws when the result would not hold these and the text's other
 * entries, such as for an entry in YAML's flow style.
 */
export function withSandboxSettings(
  text: string,
  name: string,
  sandbox: boolean,
  domains: string[],
): string {
  const before = parseSandbox(text);
  const old = before[name] ?? DEFAULT_SANDBOX;
  const body = text.replace(/\n*$/, "");
  let lines = body === "" ? [] : body.split("\n");
  try {
    if (old.sandbox !== sandbox)
      lines = withKey(lines, [name, "sandbox"], sandbox ? null : "off");
    if (JSON.stringify(old.domains) !== JSON.stringify(domains))
      lines = withKey(
        lines,
        [name, "domains"],
        domains.length > 0 ? `[${domains.join(", ")}]` : null,
      );
    const result = lines.length > 0 ? `${lines.join("\n")}\n` : "";
    // An entry that opens nothing is as good as none.
    const open = (entries: Record<string, SandboxEntry>) =>
      Object.fromEntries(
        Object.entries(entries).filter(
          ([, entry]) => !sameEntries(entry, DEFAULT_SANDBOX),
        ),
      );
    const want = { ...before, [name]: { ...old, sandbox, domains } };
    if (!sameEntries(open(parseSandbox(result)), open(want)))
      throw new Error("its lines did not take it");
    return result;
  } catch (err) {
    throw new Error(
      `ama cannot change the entry ${name} of ${SANDBOX_FILE} (${(err as Error).message}): change it by hand, and commit it with ama routine commit ${name} --sandbox`,
    );
  }
}

/** A key's value for withKey: a word, a list's items, or null for no key. */
type Value = string | string[] | null;

/** A comment after a key's value on its line. */
const COMMENT =
  /^\s*[\w.-]+\s*:\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^'"#]*?)(\s+#.*)$/;

/**
 * Block YAML's `lines` with the key at `path`, one or two keys deep, set to
 * `value`, or without the key, and with it without a parent that it leaves
 * empty. Every other line stays, and a word's line keeps its comment. A new
 * key goes to the line `at`, or else to the end of its parent or of the
 * lines. Throws for a parent that is written on one line. This knows block
 * style only, so the caller reads the result again.
 */
function withKey(
  lines: string[],
  path: string[],
  value: Value,
  at?: number,
): string[] {
  const out = [...lines];
  const [top = "", child] = path;
  let from = 0;
  let to = out.length;
  let indent = "";
  let parent: Block | null = null;
  if (child !== undefined) {
    parent = blockOf(out, top, "", 0, out.length);
    if (parent === null) {
      if (value === null) return out;
      out.push(`${top}:`);
      parent = { start: out.length - 1, end: out.length };
    } else if (!/^[^:]+:\s*(#.*)?$/.test(out[parent.start] ?? "")) {
      throw new Error(`${top} is written on one line: write it as a block`);
    }
    from = parent.start + 1;
    to = parent.end;
    indent = childIndent(out, parent.start);
  }
  const key = child ?? top;
  const old = blockOf(out, key, indent, from, to);
  const comment =
    old && old.end === old.start + 1
      ? (COMMENT.exec(out[old.start] ?? "")?.[1] ?? "")
      : "";
  const written =
    value === null
      ? []
      : typeof value === "string"
        ? [`${indent}${key}: ${value}${comment}`]
        : [
            `${indent}${key}:`,
            ...value.map((item) => `${indent}  - ${JSON.stringify(item)}`),
          ];
  if (old) out.splice(old.start, old.end - old.start, ...written);
  else out.splice(at ?? to, 0, ...written);
  // A parent without a key under it is no map to the parser.
  if (parent && value === null && old) {
    const left = blockOf(out, top, "", 0, out.length);
    if (
      left &&
      out.slice(left.start + 1, left.end).every((l) => /^\s*(#.*)?$/.test(l))
    )
      out.splice(left.start, left.end - left.start);
  }
  return out;
}

/** A key's lines in block YAML: its own at `start`, and those under it up to `end`. */
interface Block {
  start: number;
  end: number;
}

/**
 * The block of `key` at the indent `indent`, among the lines from `from` up
 * to `to`, or null. The blank lines and comments ahead of the next key stay
 * with that one.
 */
function blockOf(
  lines: string[],
  key: string,
  indent: string,
  from: number,
  to: number,
): Block | null {
  // A setting's key and a routine's name need no escape in a pattern.
  const own = new RegExp(`^${indent}${key}\\s*:`);
  const start = lines.findIndex((l, i) => i >= from && i < to && own.test(l));
  if (start < 0) return null;
  let end = start + 1;
  while (end < to) {
    const line = lines[end] ?? "";
    const depth = /^\s*/.exec(line)?.[0].length ?? 0;
    const under =
      depth > indent.length ||
      (depth === indent.length && /^\s*-(\s|$)/.test(line));
    if (!under && !/^\s*(#.*)?$/.test(line)) break;
    end++;
  }
  while (end > start + 1 && /^\s*(#.*)?$/.test(lines[end - 1] ?? "")) end--;
  return { start, end };
}

/** The indent of the first line below `at` that has one, or two spaces. */
function childIndent(lines: string[], at: number): string {
  const next = lines.slice(at + 1).find((l) => l.trim() !== "");
  return /^(\s+)\S/.exec(next ?? "")?.[1] ?? "  ";
}

/**
 * The lines of may.run in ROUTINE.md's settings, counted in `lines`: its key
 * at start, its list up to end. Null when may has no run.
 */
function runBlock(
  lines: string[],
): { start: number; end: number; indent: string } | null {
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  const may = lines.findIndex((l, i) => i < end && /^may\s*:/.test(l));
  if (may < 0) return null;
  for (let i = may + 1; i < end && /^(\s|$)/.test(lines[i] ?? ""); i++) {
    const m = /^(\s+)run\s*:/.exec(lines[i] ?? "");
    if (!m?.[1]) continue;
    const indent = m[1];
    let last = i + 1;
    while (last < end) {
      const line = lines[last] ?? "";
      const own = /^(\s*)/.exec(line)?.[1]?.length ?? 0;
      const item = own === indent.length && /^\s*-/.test(line);
      if (line.trim() !== "" && own <= indent.length && !item) break;
      last++;
    }
    // Blank lines after the list belong to what follows.
    while (last > i + 1 && (lines[last - 1] ?? "").trim() === "") last--;
    return { start: i, end: last, indent };
  }
  return null;
}

/**
 * Parses SANDBOX.yaml: one entry per routine (D10). A routine without an
 * entry gets the default (P20). Throws a LineError for the first problem.
 */
export function parseSandbox(text: string): Record<string, SandboxEntry> {
  const yaml = text.split("\n");
  const data = parseYaml(yaml, 0);
  const at = (...path: string[]) => keyLine(yaml, path);
  if (data === null) return {};
  const entries: Record<string, SandboxEntry> = {};
  for (const [name, value] of Object.entries(map(data, at))) {
    const entry = map(value ?? {}, () => at(name));
    const sandbox = { ...DEFAULT_SANDBOX };
    for (const [key, v] of Object.entries(entry)) {
      if (key === "sandbox") {
        if (v === "off" || v === false) sandbox.sandbox = false;
        else if (v === "on" || v === true) sandbox.sandbox = true;
        else throw new LineError(at(name, key), "sandbox is on or off");
      } else if (key === "write" || key === "domains") {
        sandbox[key] = texts(v, at(name, key), key);
      } else {
        throw new LineError(
          at(name, key),
          `no setting ${key}: use sandbox, write, or domains`,
        );
      }
    }
    entries[name] = sandbox;
  }
  return entries;
}

/**
 * SANDBOX.yaml's text with the entry of `from` renamed to `to`, or removed
 * with `to` null: its key's line, and for a removal the lines under it, up
 * to the next line that starts at the margin. A text without the entry
 * comes back as it is. Throws when the result would not hold the same
 * entries under the new name, such as for an entry that YAML's flow style
 * writes on one line with others: Robert then edits the file by hand.
 */
export function withSandboxEntry(
  text: string,
  from: string,
  to: string | null,
): string {
  const before = parseSandbox(text);
  if (!Object.hasOwn(before, from)) return text;
  const lines = text.split("\n");
  // A routine's name needs no escape in a pattern (routineNameError).
  const key = new RegExp(`^${from}\\s*:`);
  const at = lines.findIndex((l) => key.test(l));
  const fail = () =>
    new Error(
      `ama cannot ${to === null ? "take out" : "rename"} the entry ${from} of ${SANDBOX_FILE}: change it by hand, and commit it with ama routine commit ${from} --sandbox`,
    );
  if (at < 0) throw fail();
  if (to === null) lines.splice(at, entryEnd(lines, at) - at);
  else lines[at] = to + (lines[at] ?? "").slice(from.length);
  const result = lines.join("\n");
  const after = parseSandbox(result);
  const { [from]: entry, ...rest } = before;
  const want = to === null ? rest : { ...rest, [to]: entry };
  if (!sameEntries(after, want)) throw fail();
  return result;
}

/**
 * The lines of the entry `name` in SANDBOX.yaml's text, as Robert wrote
 * them, for a move to another machine (machine-move.ts), or null for a text
 * without it. Throws as withSandboxEntry does for an entry that its own
 * lines do not hold.
 */
export function sandboxEntryText(text: string, name: string): string | null {
  const entry = parseSandbox(text)[name];
  if (!entry) return null;
  const lines = text.split("\n");
  const at = lines.findIndex((l) => new RegExp(`^${name}\\s*:`).test(l));
  const own = at < 0 ? "" : lines.slice(at, entryEnd(lines, at)).join("\n");
  if (at < 0 || !sameEntries(parseSandbox(own), { [name]: entry }))
    throw new Error(
      `ama cannot take the entry ${name} out of ${SANDBOX_FILE}: change it by hand, and commit it with ama routine commit ${name} --sandbox`,
    );
  return own;
}

/**
 * SANDBOX.yaml's text with the entry `name`, whose own lines are `entry`
 * (sandboxEntryText), added at its end. Throws when the text has the entry
 * already, or when the result would not hold the text's entries and that
 * one.
 */
export function withAddedEntry(
  text: string,
  name: string,
  entry: string,
): string {
  const before = parseSandbox(text);
  if (Object.hasOwn(before, name))
    throw new Error(`${SANDBOX_FILE} has an entry ${name}`);
  const added = parseSandbox(entry);
  const body = text.replace(/\n*$/, "");
  const result = `${body}${body ? "\n" : ""}${entry.replace(/\n*$/, "")}\n`;
  if (
    Object.keys(added).join() !== name ||
    !sameEntries(parseSandbox(result), { ...before, ...added })
  )
    throw new Error(`the entry ${name} does not fit into ${SANDBOX_FILE}`);
  return result;
}

/**
 * Where the entry whose key's line is `at` ends: before the next line that
 * starts at the margin, and before the blank lines and comments ahead of
 * it, which stay with the next entry.
 */
function entryEnd(lines: string[], at: number): number {
  let end = at + 1;
  while (end < lines.length && /^(\s|#|$)/.test(lines[end] ?? "")) end++;
  while (end > at + 1 && /^(#|\s*$)/.test(lines[end - 1] ?? "")) end--;
  return end;
}

const sameEntries = (a: object, b: object) =>
  JSON.stringify(Object.entries(a).sort()) ===
  JSON.stringify(Object.entries(b).sort());

/**
 * The routine's entry of the repo's SANDBOX.yaml as of its last commit
 * (P27), or why the file does not parse.
 */
export async function readSandbox(
  repo: string,
  name: string,
  env: Env,
): Promise<{ sandbox: SandboxEntry; error: string | null }> {
  const text = await atHead(repo, SANDBOX_FILE, env);
  if (text === null) return { sandbox: DEFAULT_SANDBOX, error: null };
  try {
    return {
      sandbox: parseSandbox(text)[name] ?? DEFAULT_SANDBOX,
      error: null,
    };
  } catch (err) {
    // A file that does not parse opens nothing: the default holds.
    return {
      sandbox: DEFAULT_SANDBOX,
      error: `${SANDBOX_FILE}, ${(err as Error).message}`,
    };
  }
}

// ---------------------------------------------------------------------------

type At = (...path: string[]) => number;

function readSettings(data: unknown, at: At): RoutineSettings {
  const top = map(data ?? {}, () => 1);
  const settings: RoutineSettings = {
    every: null,
    cron: null,
    late: null,
    tz: null,
    once: false,
    by: null,
    gate: { triage: null, batch: 0 },
    run: { profile: "routine", model: null, effort: null, maxMinutes: null },
    may: { write: [], run: [], askFirst: [] },
    tell: { at: "now" },
    budget: { runsPerDay: null, dollarsPerWeek: null, dollarsPerRun: null },
    keep: {},
  };
  let by: string | null = null;
  for (const [key, value] of Object.entries(top)) {
    const line = at(key);
    if (key === "every") {
      settings.every = duration(value, line, "every");
      if (settings.every < 60_000)
        throw new LineError(line, "every is a minute or longer");
    } else if (key === "cron") {
      const lines = typeof value === "string" ? [value] : value;
      if (
        !Array.isArray(lines) ||
        lines.length === 0 ||
        !lines.every((l) => typeof l === "string")
      )
        throw new LineError(
          line,
          "cron is a cron line or a list of them, such as 0 7 * * 1-5",
        );
      settings.cron = lines.map((l) => l.trim());
      for (const l of settings.cron) {
        const error = cronLineError(l);
        if (error) throw new LineError(line, error);
      }
    } else if (key === "late") {
      settings.late = duration(value, line, "late");
    } else if (key === "tz") {
      const zone = typeof value === "string" ? zoneOf(value) : null;
      if (zone === null)
        throw new LineError(
          line,
          `tz must be a time zone, such as Europe/Berlin, not ${JSON.stringify(value)}`,
        );
      settings.tz = zone;
    } else if (key === "once") {
      if (typeof value !== "boolean")
        throw new LineError(line, "once is true or false");
      settings.once = value;
    } else if (key === "by") {
      // Its zone may come later in the file: the end reads it.
      if (typeof value !== "string" || !BY.test(value))
        throw new LineError(
          line,
          `by must be a date and time such as 2026-12-12 18:00, not ${JSON.stringify(value)}`,
        );
      by = value;
    } else if (key === "gate") {
      for (const [k, v] of Object.entries(map(value, () => line))) {
        if (k === "batch") settings.gate.batch = duration(v, at(key, k), k);
        else if (k === "triage")
          throw new LineError(
            at(key, k),
            "gate.triage is trigger.triage since D83: move triage under a section trigger:",
          );
        else throw new LineError(at(key, k), `no setting gate.${k}: use batch`);
      }
    } else if (key === "trigger") {
      // The trigger's triage (D83), which the gate asks between the
      // script's rules and the batch, so the settings keep it in gate.
      for (const [k, v] of Object.entries(map(value, () => line))) {
        if (k === "triage") settings.gate.triage = triage(v, at);
        else
          throw new LineError(
            at(key, k),
            `no setting trigger.${k}: use triage`,
          );
      }
    } else if (key === "run") {
      for (const [k, v] of Object.entries(map(value, () => line))) {
        const l = at(key, k);
        if (k === "profile") settings.run.profile = word(v, l, k);
        else if (k === "model") settings.run.model = word(v, l, k);
        else if (k === "effort") settings.run.effort = word(v, l, k);
        else if (k === "max-minutes")
          settings.run.maxMinutes = positive(v, l, k);
        else
          throw new LineError(
            l,
            `no setting run.${k}: use profile, model, effort, or max-minutes`,
          );
      }
    } else if (key === "may") {
      for (const [k, v] of Object.entries(map(value, () => line))) {
        const l = at(key, k);
        if (k === "write") settings.may.write = texts(v, l, k);
        else if (k === "run") settings.may.run = texts(v, l, k);
        else if (k === "ask-first") settings.may.askFirst = texts(v, l, k);
        else
          throw new LineError(
            l,
            `no setting may.${k}: use write, run, or ask-first`,
          );
      }
    } else if (key === "tell") {
      const m =
        typeof value === "string"
          ? /^digest (([01]\d|2[0-3]):[0-5]\d)$/.exec(value)
          : null;
      if (value === "now") settings.tell = { at: "now" };
      else if (m?.[1]) settings.tell = { at: "digest", time: m[1] };
      else
        throw new LineError(
          line,
          'tell is "now" or "digest HH:MM", a time from 00:00 to 23:59',
        );
    } else if (key === "budget") {
      for (const [k, v] of Object.entries(map(value, () => line))) {
        const l = at(key, k);
        if (k === "runs-per-day")
          settings.budget.runsPerDay = positive(v, l, k);
        else if (k === "dollars-per-week")
          settings.budget.dollarsPerWeek = positive(v, l, k);
        else if (k === "dollars-per-run")
          settings.budget.dollarsPerRun = positive(v, l, k);
        else
          throw new LineError(
            l,
            `no setting budget.${k}: use runs-per-day, dollars-per-week, or dollars-per-run`,
          );
      }
    } else if (key === "keep") {
      for (const [k, v] of Object.entries(map(value, () => line))) {
        if (!VERDICTS.includes(k as Verdict))
          throw new LineError(
            at(key, k),
            `keep names a verdict: ${VERDICTS.join(", ")}`,
          );
        settings.keep[k as Verdict] = duration(v, at(key, k), k);
      }
    } else if (key === "workspace") {
      // Only the Ledger reads it (D79): settings hold no workspace.
      const problem =
        typeof value === "string"
          ? workspaceProblem(value)
          : `workspace must be a name, in quotes where YAML reads another value, not ${JSON.stringify(value)}`;
      if (problem) throw new LineError(line, problem);
    } else {
      throw new LineError(
        line,
        `no setting ${key}: use every, cron, late, tz, once, by, trigger, gate, run, may, tell, budget, keep, or workspace`,
      );
    }
  }
  // A routine's checks go by one schedule (S2), and late: applies to cron
  // times only (S7).
  if (settings.every !== null && settings.cron !== null)
    throw new LineError(at("cron"), "give every or cron, not both");
  if (settings.late !== null && settings.cron === null)
    throw new LineError(
      at("late"),
      "late goes with cron only: after a time off, every runs one check",
    );
  // A once routine needs its deadline (S14), and only it has one.
  if (settings.once && by === null)
    throw new LineError(
      at("once"),
      "once needs by: its deadline, such as 2026-12-12 18:00",
    );
  if (by !== null && !settings.once)
    throw new LineError(at("by"), "by goes with once: true");
  if (by !== null) {
    try {
      settings.by = deadlineOf(by, settings.tz);
    } catch {
      throw new LineError(at("by"), `by names no day: ${by}`);
    }
  }
  return settings;

  function triage(v: unknown, at: At): { ask: string; wakeOn: string[] } {
    const t = map(v, () => at("trigger", "triage"));
    const line = at("trigger", "triage");
    for (const k of Object.keys(t)) {
      if (k !== "ask" && k !== "wake-on")
        throw new LineError(
          at("trigger", "triage", k),
          `no setting trigger.triage.${k}: use ask or wake-on`,
        );
    }
    if (typeof t.ask !== "string" || !t.ask.trim())
      throw new LineError(line, "the triage needs ask: its question");
    const wakeOn = texts(
      t["wake-on"],
      at("trigger", "triage", "wake-on"),
      "wake-on",
    );
    if (wakeOn.length === 0)
      throw new LineError(
        line,
        "the triage needs wake-on: the labels that wake a run",
      );
    // The triage answers "none" for an event that fits no label (P24).
    if (wakeOn.includes("none"))
      throw new LineError(
        at("trigger", "triage", "wake-on"),
        'wake-on cannot hold "none", the answer for an event that fits no label',
      );
    return { ask: t.ask.trim(), wakeOn };
  }
}

/**
 * Parses the YAML of `lines`, whose first line is the file's line
 * `offset + 1`. Bun's parser names no line, so a syntax error's line is the
 * first one up to which the text fails to parse.
 */
function parseYaml(lines: string[], offset: number): unknown {
  try {
    return Bun.YAML.parse(lines.join("\n"));
  } catch (err) {
    let line = lines.length;
    for (let n = 1; n <= lines.length; n++) {
      try {
        Bun.YAML.parse(lines.slice(0, n).join("\n"));
      } catch {
        line = n;
        break;
      }
    }
    const message = (err as Error).message.replace(/^YAML Parse error: /, "");
    throw new LineError(line + offset, message);
  }
}

/**
 * The line, counted from 1, of the key at `path` in block YAML, or else of
 * its nearest parent that the text has, or 1.
 */
function keyLine(lines: string[], path: string[]): number {
  const stack: { indent: number; key: string }[] = [];
  let best = 1;
  let depth = 0;
  for (const [i, line] of lines.entries()) {
    const m = /^(\s*)([A-Za-z0-9_.-]+)\s*:/.exec(line);
    if (!m?.[2]) continue;
    const indent = m[1]?.length ?? 0;
    while (stack.length > 0 && (stack.at(-1)?.indent ?? 0) >= indent)
      stack.pop();
    stack.push({ indent, key: m[2] });
    const matched = stack.every((s, j) => s.key === path[j]);
    if (matched && stack.length > depth) {
      depth = stack.length;
      best = i + 1;
      if (depth === path.length) return best;
    }
  }
  return best;
}

function map(value: unknown, at: () => number): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new LineError(at(), "this needs keys, such as every: 5m");
  }
  return value as Record<string, unknown>;
}

/** A duration of a setting in ms, or throws with the line. */
function duration(value: unknown, line: number, key: string): number {
  const ms = durationMs(value);
  if (ms === null) {
    throw new LineError(
      line,
      `${key} must be a duration such as 5m, 2h, or 14d, not ${JSON.stringify(value)}`,
    );
  }
  return ms;
}

function positive(value: unknown, line: number, key: string): number {
  if (typeof value !== "number" || !(value > 0))
    throw new LineError(line, `${key} must be a number above 0`);
  return value;
}

function word(value: unknown, line: number, key: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new LineError(line, `${key} must be a name`);
  return value.trim();
}

function texts(value: unknown, line: number, key: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
    throw new LineError(line, `${key} must be a list, such as [a, b]`);
  // Trimmed, as ama routine disallow and allow compare a rule trimmed.
  return value.map((v) => v.trim());
}
