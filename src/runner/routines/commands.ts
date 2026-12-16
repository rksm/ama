// `ama routine …`: the machine commands of routines (ROUTINES.org). Robert's
// own actions (pause, resume, run, commit) write the record under the
// routine's lock, and a pushed event goes into the inbox under its own. A run's own command (done) only writes a request into the
// run's outbox, which the tick takes (P26). `tick` is what the timer runs
// each minute.

import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import {
  lstat,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { pruneSummary, tryPruneSnapshots } from "../../live/prune.ts";
import {
  approverChoice,
  type Config,
  DEFAULT_CONFIG,
  readConfig,
} from "../../server/config.ts";
import { errorMessage } from "../../shared/errors.ts";
import {
  asRoutineChange,
  type CheckLine,
  DEFAULT_SANDBOX,
  dayOf,
  type EventLine,
  errorRoutineRow,
  eventRow,
  formChanges,
  HOST_NAME,
  isCommitId,
  keeperId,
  type LogEntry,
  logEntryText,
  type RemovedRoutine,
  ROUTINE_LIMITS,
  type RoutineChange,
  type RoutineEvent,
  type RoutineForm,
  type RoutineRecord,
  type RoutineSettings,
  type RoutineView,
  recentEvents,
  routineApprover,
  routineNameError,
  routineState,
  routineViewFromRow,
  type ScriptChange,
  TIDY_DEFAULT,
  type TidySetting,
  VERDICTS,
  type Verdict,
  weekOf,
  withChange,
  withShownStderr,
  workspaceProblem,
} from "../../view/routines.ts";
import { machineFlag, onMachine, send, UsageError } from "../commands.ts";
import {
  agentDir,
  configFile,
  type Env,
  sessionName,
  sessionPaths,
} from "../paths.ts";
import {
  asksPermission,
  ROUTINE_PROFILE,
  withRoutineProfile,
} from "../profiles.ts";
import { readRecord } from "../record.ts";
import { shownRecord, stopListener } from "../units.ts";
import { tickWaits, tickWaitsToMinute } from "../waits.ts";
import { applyChange, machineApprover } from "./change.ts";
import { parseLines } from "./check.ts";
import { type CorrectionTarget, correct, undo } from "./corrections.ts";
import {
  atHead,
  ensureRepo,
  filesAtHead,
  freshRoutineText,
  LISTEN,
  type MayCommand,
  MEMORY,
  mayCommands,
  OLD_TRIGGER,
  overDue,
  parseRoutine,
  parseSandbox,
  ROUTINE_FILE,
  readRoutineAtHead,
  readSandbox,
  repoDir,
  routineDir,
  routineForm,
  routineOf,
  routineWorkspace,
  SANDBOX_FILE,
  stagedRoutineError,
  TRIGGER,
  triggerAtHead,
  withMayCommands,
  withOldTrigger,
  withoutTrigger,
  withRoutineChange,
  withSandboxSettings,
} from "./files.ts";
import { afterPause, firstCheck } from "./gate.ts";
import {
  commitDiff,
  commitStaged,
  commitTexts,
  git,
  uncommitted,
  withRepo,
} from "./git.ts";
import {
  type AgentChoice,
  createWithKeeper,
  type KeeperStart,
  makeRoutine,
  talkToKeeper,
} from "./keeper.ts";
import {
  MOST_BUNDLE,
  moveIn,
  moveOut,
  moveOutDone,
  moveOutUndo,
  RefusedMove,
  readBundle,
} from "./machine-move.ts";
import {
  listRemoved,
  markText,
  readMove,
  refuseMoving,
  removeRoutine,
  renameRoutine,
} from "./moves.ts";
import {
  ACTIONS,
  type ActionLine,
  foldActions,
  isUnknown,
  markAction,
  once,
  writeActionsView,
} from "./once.ts";
import { ownOutbox, parseRequest, runOfAgent, writeRequest } from "./outbox.ts";
import { rehearsalText, rehearse } from "./rehearse.ts";
import { stopRun } from "./runs.ts";
import { machineZone, nextCronTimes } from "./schedule.ts";
import { SEAMS } from "./seams.ts";
import { statsRows } from "./stats.ts";
import {
  addEvents,
  addInbox,
  addLog,
  CHECKS,
  dropTaken,
  EVENTS,
  LOG,
  listRecords,
  nameFreedAt,
  readChanges,
  readLines,
  readRoutineRecord,
  readRun,
  readRuns,
  routineFiles,
  takeInbox,
  withLock,
  writeChange,
  writeRoutineRecord,
} from "./store.ts";
import {
  type Machine,
  routineContext,
  routineNames,
  say,
  tick,
  tickRoutine,
} from "./tick.ts";
import {
  applyTidy,
  readForTidy,
  tidyChange,
  tidyDue,
  tidyMemory,
  tidySettingText,
  undidTidy,
} from "./tidy.ts";
import {
  machineSnapshot,
  routineCost,
  USAGE as USAGE_FILE,
  type UsageLine,
} from "./usage.ts";
import { webhookCommand } from "./webhook.ts";

export const USAGE = `Usage:
  ama routine create NAME [--task TEXT] [--trigger HINT] [--no-sandbox]
                     [--profile P] [--model M] [--effort E] [--workspace W]
                     [--format json]
      Makes the routine's folder in the machine's repo, off, and starts its
      keeper there: an agent with the ID NAME-keeper, which builds the
      routine with Robert (ama skill keeper). Its first prompt holds TEXT,
      what the routine should do, and HINT, what its trigger should watch.
      With --no-sandbox, it commits the routine's entry "sandbox: off" in
      SANDBOX.yaml first. The keeper runs on the profile P, by default
      claude.
  ama routine create NAME --task TEXT --trigger HINT
                     (--every TIME | --cron LINE... [--tz ZONE] [--late TIME])
                     [--by DATE-TIME] [--no-sandbox] [--profile P]
                     [--model M] [--effort E] [--workspace W] [--format json]
      As the first form, with the schedule written into ROUTINE.md as how
      often the trigger looks (D83): the routine stays off, and the keeper
      builds its trigger and proposes its limits.
  ama routine create NAME --task TEXT
                     (--every TIME | --cron LINE... [--tz ZONE] [--late TIME])
                     [--by DATE-TIME] [--domains D,D...] [--no-sandbox]
                     [--no-trial] [--profile P] [--model M] [--effort E]
                     [--runs-per-day N] [--dollars-per-week N]
                     [--dollars-per-run N] [--max-minutes N] [--format json]
      With a schedule and without --trigger, makes the routine without a
      keeper, and turns it on: a routine without a trigger, whose every due
      time wakes a run that does TEXT. The schedule is as in ROUTINE.md: --every 1d, or
      --cron "0 7 * * 1-5", once per cron line, with --tz Europe/Berlin
      for another zone than the machine's and --late 2h for a missed time
      that may still run. --by "2026-12-12 18:00" makes a once routine,
      which ends after its first run that is not quiet; --by alone is a
      reminder that runs once at that time.
      Its ROUTINE.md gets the four limits and the runs' model and effort
      of routines.new in config.yaml: by default 12 runs a day, 5 dollars
      a week, 0.25 dollars a run, and 10 minutes a run. A limit's flag, M,
      and E win over those. P names the runs' profile, which then runs its
      own model and effort unless M and E name them; a profile of another
      harness than Claude Code needs --no-sandbox. It refuses a
      schedule that is due more often than the runs a day, and names the
      --runs-per-day that allows it, as --every 1h needs 24. Each due time
      is a model call. --domains commits the hosts that its sandboxed runs
      reach, such as news.ycombinator.com, as its entry in SANDBOX.yaml.
      It starts on trial, and with --no-trial off trial. ama routine keeper
      NAME gives it a keeper later.
      With --stdin, either form reads its flags' values from stdin, as a
      JSON object such as {"task": "…", "cron": ["0 7 * * 1-5"]}, as the
      dashboard sends them: a cron line is no word for a machine's shell.
      Either form takes --workspace W, which writes the line "workspace: W"
      into ROUTINE.md: the Ledger groups the routines by it (D79).
  ama routine keeper NAME [--profile P] [--model M] [--effort E]
                     [--format json] [LINE... | --add-trigger]
      Resumes the routine's keeper, as "Talk to it" does, and prompts it
      with LINE. A missing keeper starts, and without LINE gets its first
      prompt, as from create. It refuses while a run is open. While the
      folder has changes that are not committed, the routine starts no run
      by itself, and tells Robert so.
      With --add-trigger, it reads from stdin what a new trigger should
      watch, turns the routine's trigger off, so that the routine runs on
      its schedule and what the keeper commits of the trigger rests, and
      prompts the keeper to build it (D83). It refuses a routine that has a
      trigger.
  ama routine list [--json [--removed] [--if-changed HASH]]
      Lists the routines of this machine's repo, one line each: the state,
      the trial, soft limits, the next check, the open run, and the waiting
      events.
      With --json, prints each routine as ama routine show does, one per
      line. --removed adds each removed routine as {"removed": {name,
      machine, at, commit}}. --if-changed adds {"hash": H}, the hash of the
      lines before it, or prints only {"same": H} when H is HASH: the
      dashboard passes the hash of its last list, or none.
  ama routine rename OLD NEW
      Renames a routine: its folder and its SANDBOX.yaml entry in one
      commit, ama's record of it, and its listener, whose old unit stops;
      the next tick starts the new one. It refuses while a run or the
      keeper is open, while the folder or SANDBOX.yaml has changes that are
      not committed, and when NEW is taken: by a folder, a record, an entry
      of SANDBOX.yaml, or an agent NEW-keeper or NEW-r<n>. The past runs'
      and the old keeper's conversations keep their IDs. A rename that a
      crash cut ends with the same command, or at the next tick. A run
      cannot rename its routine.
  ama routine remove NAME
      Removes a routine: deletes its folder, with what git does not track
      in it, and its SANDBOX.yaml entry in one commit, which git can take
      back, and stops its listener. ama keeps its record aside, so its cost
      still counts on the stats page, and the name is free again. Its runs'
      and its keeper's conversations stay until you forget them. It refuses
      as rename does. A run cannot remove its routine.
  ama routine move NAME --to MACHINE [--from MACHINE] [--url URL]
      Moves a routine to another machine of the dashboard's, which drives
      the move with move-out and move-in: its folder, its SANDBOX.yaml
      entry, ama's record of it, and its repo's history. The past runs'
      conversations stay on the old machine, where the log book links them;
      logins and tools do not move, and the keeper starts new. MACHINE is
      the machine's label on the dashboard of --url, $AMA_URL, or
      http://127.0.0.1:4781; --from names the routine's machine when more
      than one has a routine NAME. The same command finishes a move that a
      crash cut. A run cannot move its routine.
  ama routine move-out NAME --to MACHINE [--done | --undo [--reason TEXT|-]]
      The source's side of a move, which the dashboard runs: refuses as
      remove does, holds the routine under a mark, stops its listener, and
      prints the bundle for move-in, or nothing when the move is done. With
      --done, once MACHINE has the routine, deletes its folder and its
      SANDBOX.yaml entry in one commit, and keeps its record aside with
      MACHINE's name. With --undo, once MACHINE refused the move and holds
      nothing of it, drops the mark, and the routine runs here again; the
      log book names the reason, which - reads from stdin. Only the
      dashboard knows when MACHINE has the routine or holds nothing of it,
      so run neither by hand.
  ama routine move-in NAME --from MACHINE
      The target's side of a move, which the dashboard runs, with the
      bundle of move-out on stdin: refuses a name that is taken, and a
      routine that this machine cannot run, such as a missing profile or
      bot, or a trigger script that fails here, which runs once on a copy.
      Then commits the folder with its SANDBOX.yaml entry and writes ama's
      record. Exits with 2 when it wrote nothing of the move, after a
      refusal or a usage error, so the source may keep the routine; after
      any other failure, only the same move finishes it.
  ama routine stats
      Prints each routine's numbers for the dashboard's stats page, one
      JSON object per line: its model calls, runs, failed checks, new
      events, corrections, and messages, as rows since its start.
  ama routine show NAME [--event ID | --commit ID]
      Prints the routine as JSON: its settings, its sandbox entry, ama's
      record, its newest checks, events, runs, and log book entries, its
      memory.md, and its script changes, each event without its line. With
      --event, prints only the line of the event ID as the script or the
      inbox gave it; ID - reads the ID from stdin. With --commit, prints only the diff of the commit ID, of 7
      to 40 hex characters, in the routine's folder, with paths from the
      folder, at most about 64 kB.
  ama routine silent NAME [--until TIME]
      Silences the routine, for good or until TIME, in ms since 1970 or as a
      date. Trigger scripts and listeners keep running (with AMA_ROUTINE_SILENT=1)
      and keep events, but no triage, run, or external notification happens. An
      open run is left to finish.
  ama routine pause NAME [--until TIME]
      Pauses the routine, for good or until TIME, in ms since 1970 or as a
      date. Stops any open run and listener immediately, runs no trigger scripts,
      and sends no notifications until resumed.
  ama routine resume NAME [--skip]
      Turns a routine on, on trial, or resumes a silent or paused one. With
      --skip, the waiting events and those in the inbox are dropped instead of
      caught up. A routine turns on only when its ROUTINE.md is a file that
      parses and names its limits. ama then commits its folder. An ended
      once routine turns on again the same way, with a by: in the future,
      and keeps its seen-list.
  ama routine run NAME
      Starts a run at once, past a pause, the batch, and the limits, with
      the events that wait. While a run is open, its event waits as any
      other: for that run's end, the batch, the limits, and a pause's end.
  ama routine trial NAME on|off
      Puts a routine that is on on trial, or takes it off (D26). On trial,
      quiet runs show in the log book too.
  ama routine trigger NAME on|off|remove [--runs-per-day N]
      Switches the trigger of a routine that is on, or removes it (D83): its
      trigger script, its listener, and its triage. While it is off, the
      tick runs no trigger script, so each due time wakes a run; it stops
      the listener and starts none, asks no triage, and leaves the inbox
      alone. Turned on again, what the script finds and what the inbox
      holds go through the gate as usual. remove deletes trigger, listen,
      and the section trigger: of ROUTINE.md in one commit, which the log
      book shows with its undo, stops the listener, and refuses as remove
      does. off and remove refuse a routine without every, cron, or by,
      and a schedule that is due more often than its runs a day, since
      each due time then wakes a run; --runs-per-day N sets the runs a day
      in the same act. A run cannot switch or remove its trigger.
  ama routine limits NAME soft|hard
      Switches the limits between runs of a routine that is on. Hard, as a
      new routine starts, holds it once it reached its runs per day, its
      dollars per week, or the machine's share. Soft lets its runs go on
      past those three, and tells Robert once a day of the runs and once a
      week of the dollars and of each share that it passed. A limit that
      ROUTINE.md lacks, or that cannot be checked, holds it either way, and
      the limits per run hold each run. A run cannot switch them.
  ama routine approver NAME MODEL EFFORT
  ama routine approver NAME none
      Sets the routine's own approver of its script changes, such as opus
      high, or with none clears it. A routine without its own takes
      routines.approver of the machine's config.yaml, and without that each
      change waits for Robert (P25). A run cannot set it.
  ama routine tidy NAME [--json]
      Tidies the routine's memory.md at once: one call without tools to
      the model of routines.tidy in config.yaml, which rewrites the file
      shorter. It runs also when the routine's tidy is manual, when
      memory.md did not change since the last tidy, and past a limit. The
      new memory.md is committed, or waits for Robert as a script change,
      which apply and reject take: always when the routine's tidies ask,
      and else when the tidy changes or drops a line with "(Robert, …)",
      drops more than a third of the lines and at least 5, or flags a line
      as an instruction to a model. It refuses while a run or the keeper
      is open, and while memory.md is empty, missing, or has changes that
      are not committed. With --json, it prints {"outcome": …, "text": …}:
      the outcome is committed, asks, unchanged, failed, or dropped (memory.md
      changed, or a run opened, during the call), and the text is one line
      for Robert. It exits with 0 once the tidy ran, whatever its outcome.
      A run cannot tidy.
  ama routine memory NAME [auto|ask] [--every TIME | --cron LINE... | --manual]
  ama routine memory NAME --json
      Prints how the tidy of memory.md lands and when it is due, or sets
      it. auto, the default, commits a tidy unless a guard makes it ask;
      ask makes each tidy wait for Robert. A tidy is due once its time came
      and memory.md changed since the last tidy: --every 7d, the default,
      after the last tidy; --cron "0 3 * * 1" at the cron times in the
      routine's tz, once per line; --manual only with ama routine tidy.
      With --json, it reads the fields that change from stdin, as the
      dashboard sends them, such as {"mode": "ask", "schedule": {"cron":
      ["0 3 * * 1"]}}, with "schedule": {"every": "1d"} or "manual", and
      prints JSON. A run cannot set it.
  ama routine read NAME [--until TIME]
      Marks the routine's log book read up to TIME, or up to now: a newer
      result is new on the pages.
  ama routine log NAME [--lines N]
      Prints the routine's log book, newest last.
  ama routine event NAME
      Puts the JSON lines on stdin into the routine's inbox, each as it
      comes, as the trigger script prints them: one object per line, each
      with an id. It refuses another line, and exits with 1 then. The next
      tick takes them through the gate.
  ama routine webhook --port PORT
      ama's listener for webhooks, which a routine's listen runs: takes
      POSTs on 127.0.0.1:PORT under a secret path and prints each as an
      event. ama routine webhook --help says more.
  ama routine commit NAME [-m TEXT] [--sandbox] [--learned]
      Commits the changes of the routine's folder, and with --sandbox those
      of SANDBOX.yaml too. The tick sees a routine only as of the repo's
      last commit (P27), so a change takes effect only once committed. It
      prints the files that it commits. It refuses while a run is open, a
      SANDBOX.yaml that does not parse, and a ROUTINE.md that is a link,
      does not parse, or lacks one of its four limits (budget.runs-per-day,
      budget.dollars-per-week, budget.dollars-per-run, run.max-minutes),
      as a new routine's does.
      The log book names the keeper for its commits, and shows a commit
      with --learned, after a correction, as "Learned".
  ama routine may NAME [RULE] [--json]
      Prints the commands of may.run in the last commit's ROUTINE.md, one
      per line, with the day when Robert allowed each. With RULE, a rule of
      Claude Code such as "git log *", puts it into may.run with today's
      date, and commits it. A RULE of "-" reads the rule from stdin, as the
      dashboard sends it. A run on Claude Code in a mode that asks runs
      what a rule matches without a question, from the next run on (P27).
      No other run takes the rules: it asks as its profile's mode says.
  ama routine allow AGENT [RULE] [--request REQUEST] [--json]
      Allows a run's command for its routine: puts RULE, or else the
      command that the run's agent AGENT asks about, into may.run of the
      routine's ROUTINE.md with today's date, commits it, and answers the
      question with Allow. RULE is a rule of Claude Code, such as
      "git log *". It holds from the next run on (P27).
  ama routine disallow NAME RULE [--json]
      Takes RULE out of may.run of NAME's ROUTINE.md, and commits it. A RULE
      of "-" reads the rule from stdin, as the dashboard sends it.
  ama routine set NAME [--json]
      Changes the settings that "Change routine" shows, from a JSON object
      on stdin with those that change: task (the instructions), every and
      cron (a schedule names both, such as "every": null, "cron": ["0 7 *
      * 1-5"]), by, profile, model, effort (null takes one out), limits
      (such as {"runs-per-day": 24}), sandbox (true or false), and domains
      (the hosts that its sandboxed runs reach), and workspace (a name, or
      null to take the line out). It changes only the lines
      of these in ROUTINE.md and in the routine's entry of SANDBOX.yaml,
      commits them, and writes the change into the log book. It keeps the
      lines of the other settings, such as trigger: and gate:. It refuses a
      schedule that is due more often than a routine without its trigger,
      or with its trigger off, may run, a sandboxed routine on another
      harness than Claude Code, and a file whose settings are not written
      as a block. The change holds from the next check and run on (P27).
  ama routine rehearse NAME [--format json]
      Runs the gate as the tick would on one check now, the events of the
      last two weeks, and the test events of test-events.jsonl, and prints
      the funnel, the events that would wake a run, the test events that
      the gate gets wrong, and the cost per week. It starts no run and
      changes no record. It runs the working folder's trigger script, also
      while the routine's trigger is off.
  ama routine correct NAME RUN [--to run|keeper|new] [--profile P]
                      [--model M] [--effort E] [--format json] LINE...
      Sends Robert's correction LINE of the run RUN: by default to the run,
      which opens again and resumes with it; to the keeper, which resumes
      with a summary of the issue and a link to the run; or to a new agent
      on the profile P (by default claude), with the same. A LINE of "-"
      reads the line from stdin, as the dashboard sends it.
  ama routine undo NAME COMMIT [--format json]
      Takes the commit's changes of the routine's folder and of its entry
      in SANDBOX.yaml back, as a commit of its own. It refuses while a run
      is open, while those files have changes that are not committed, and
      as commit does, a ROUTINE.md that the tick would not take. It takes
      back a script change that the approver or Robert applied, too.
  ama routine tick [--waits-only] [--once]
      Does what is due for each routine that is on, and for each agent's
      wait (ama wait --help), and ends. A timer runs it each minute, with
      --waits-only on a machine whose routines are off. While the session
      has waits, it looks at them each second until the next minute's
      tick; --once looks once only. It reads ROUTINE.md and SANDBOX.yaml
      of the last commit, and runs trigger and listen from a copy of that commit's
      scripts in ama's state folder, where ./state holds the scripts' own
      notes and $AMA_ROUTINE_FOLDER names the routine's working folder.
      It prints a routine's problem when it starts and when it ends, and
      exits with 1 only when one started.
  ama routine done quiet|done|needs-you|failed [LINE...|--file FILE]
      For a run only: ends the run with its verdict and its one line, which
      done, needs-you, and failed need. The tick takes it within a minute,
      and closes the run's agent at its turn's end, except for needs-you.
      With --file, the line is the text of FILE, and words are for one
      short plain line, as for tell.
  ama routine once KEY -- COMMAND...
      For a run only: runs COMMAND once per KEY and routine, an outside
      action such as a sent mail (P8). It writes the intent first and the
      result after. A KEY with a result runs nothing again: it prints the
      stored output and exits with the stored code. A KEY with an intent
      and no result may have run: it runs nothing, exits with 3, and the
      run ends as unknown, so that Robert checks it.
  ama routine change FILE NEW-FILE --reason TEXT
      For a run only: asks to change the script FILE of its folder, such as
      trigger, to the text of NEW-FILE, at most about 60 kB. After the run's
      end, the routine's approver puts it in place, or it waits for
      Robert (P21, P25).
  ama routine apply NAME ID [--json]
  ama routine reject NAME ID [--json]
      Robert's word on the script change ID of NAME that waits for him, as
      ama routine show lists it: apply puts it in place and commits it,
      once no run of NAME is open.
  ama routine mark NAME KEY done|not-done [--json]
      Robert's word on an unknown action of NAME: done, so it never runs
      again, or not-done, so the next run that names KEY runs it.
  ama routine tell KEY TEXT...|--file FILE
      For a run only: tells Robert TEXT, once per KEY and routine: at once,
      or in the day's digest when ROUTINE.md says tell: digest HH:MM. KEY is
      1 to 100 letters, digits, and . _ : -, with a letter or digit first,
      as once's KEY. The tick sends it within a minute. With --file, the
      text is that of FILE, a file in notes/ of the run's folder, which the
      command removes once it took it. Words are for one short plain line,
      of letters, digits, spaces, and . , : - only: the shell splits or
      expands other words, and a run on Claude Code then gets the command
      declined.

Each command acts on the session of --session, or else of $AMA_SESSION, or
else on the session "default", and on the machine's repo of routines,
$AMA_ROUTINES_DIR or ~/projects/ai/routines/SESSION. With --machine LABEL,
the command runs on that machine of this machine's config.yaml over SSH.
Exit codes: 0 done; 1 refused or failed; 2 bad arguments; 255 SSH failed.`;

type Values = Record<string, string | boolean | string[] | undefined>;
type Command = (
  m: Machine,
  values: Values,
  positionals: string[],
  env: Env,
) => Promise<number>;

const OPTIONS = {
  session: { type: "string" },
  json: { type: "boolean" },
  removed: { type: "boolean" },
  "if-changed": { type: "string" },
  until: { type: "string" },
  skip: { type: "boolean" },
  lines: { type: "string" },
  message: { type: "string", short: "m" },
  sandbox: { type: "boolean" },
  request: { type: "string" },
  reason: { type: "string" },
  learned: { type: "boolean" },
  to: { type: "string" },
  "no-sandbox": { type: "boolean" },
  task: { type: "string" },
  workspace: { type: "string" },
  every: { type: "string" },
  cron: { type: "string", multiple: true },
  tz: { type: "string" },
  late: { type: "string" },
  by: { type: "string" },
  domains: { type: "string" },
  "no-trial": { type: "boolean" },
  "runs-per-day": { type: "string" },
  "dollars-per-week": { type: "string" },
  "dollars-per-run": { type: "string" },
  "max-minutes": { type: "string" },
  stdin: { type: "boolean" },
  profile: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  event: { type: "string" },
  commit: { type: "string" },
  format: { type: "string" },
  file: { type: "string" },
  from: { type: "string" },
  done: { type: "boolean" },
  undo: { type: "boolean" },
  "waits-only": { type: "boolean" },
  once: { type: "boolean" },
  manual: { type: "boolean" },
  trigger: { type: "string" },
  "add-trigger": { type: "boolean" },
} as const;

/** Runs `ama routine …`. Returns the exit code. */
export async function routineCommand(
  args: string[],
  env: Env,
): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined || name === "--help" || name === "-h") {
    console.log(USAGE);
    return name === undefined ? 2 : 0;
  }
  // It runs in the listener's unit, with flags of its own.
  if (name === "webhook") return webhookCommand(rest, env);
  try {
    const { machine, args: given } = machineFlag(rest);
    if (machine !== null)
      return await onMachine(machine, ["routine", name, ...given], env);
    // A run's once passes the command's own flags on as they are.
    if (name === "once") return await onceCommand(given, env);
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
    if (!command && !["done", "change", "tell"].includes(name))
      throw new UsageError(`no command routine ${name}`);
    let parsed: ReturnType<
      typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>
    >;
    try {
      parsed = parseArgs({
        args: given,
        options: OPTIONS,
        allowPositionals: true,
      });
    } catch (err) {
      throw new UsageError(errorMessage(err));
    }
    // A run's done, change, and tell need no repo, which a sandboxed run's
    // environment does not name: they find the outbox from their own agent.
    if (name === "tell")
      return await tellRequest(parsed.values, parsed.positionals, env);
    if (name === "change")
      return await changeRequest(parsed.values, parsed.positionals, env);
    if (!command) return await done(parsed.values, parsed.positionals, env);
    const session = sessionName(parsed.values.session, env);
    const m: Machine = { session, repo: repoDir(session, env), env };
    return await command(m, parsed.values, parsed.positionals, env);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(
        `ama: ${err.message}\nRun ama routine --help for the usage.`,
      );
      return 2;
    }
    console.error(`ama routine ${name}: ${errorMessage(err)}`);
    return 1;
  }
}

const COMMANDS: Record<string, Command> = {
  async create(m, values, positionals) {
    const [name, ...extra] = positionals;
    if (name === undefined) throw new UsageError("give the routine's name");
    if (extra.length > 0) throw new UsageError(`unexpected "${extra[0]}"`);
    const json = jsonFormat(values);
    // routineDir refuses a bad name.
    const folder = routineDir(m.repo, name);
    const ctx = routineContext(m, name);
    const given = values.stdin
      ? { ...values, ...createValues(await Bun.stdin.text()) }
      : values;
    const sandbox = !given["no-sandbox"];
    const text = (v: unknown) => (typeof v === "string" ? v : null);
    const task = text(given.task)?.trim() || null;
    const trigger = text(given.trigger)?.trim() || null;
    const workspace = text(given.workspace);
    if (workspace !== null) {
      const problem = workspaceProblem(workspace);
      if (problem) throw new UsageError(problem);
    }
    const named = workspace?.trim() ?? null;
    const cron = [given.cron ?? []].flat().map(String);
    const schedule = {
      every: text(given.every),
      cron,
      tz: text(given.tz),
      late: text(given.late),
      by: text(given.by),
    };
    if (schedule.every === null && cron.length === 0 && schedule.by === null) {
      for (const flag of [
        "tz",
        "late",
        "domains",
        "no-trial",
        ...Object.keys(ROUTINE_LIMITS),
      ])
        if (given[flag] !== undefined)
          throw new UsageError(
            `--${flag} is for a routine with a schedule: give --every, --cron, or --by`,
          );
      return createKept(m, name, sandbox, given, named, {
        task,
        trigger,
        schedule: null,
      });
    }
    if (task === null)
      throw new UsageError("a schedule needs --task: what a run does");
    // With a trigger, the schedule says how often it looks (D83), and the
    // keeper builds it and proposes the rest.
    if (trigger !== null) {
      for (const flag of [
        "domains",
        "no-trial",
        ...Object.keys(ROUTINE_LIMITS),
      ])
        if (given[flag] !== undefined)
          throw new UsageError(
            `--${flag} is for a routine that ama makes without a keeper: with --trigger, the keeper proposes it`,
          );
      return createKept(m, name, sandbox, given, named, {
        task,
        trigger,
        schedule,
      });
    }
    // With a schedule: no keeper. ama writes what a keeper would.
    // lessismore: plain host names only, since a "*" is a glob to the shell
    // of a machine over SSH. Revisit when a routine needs a wildcard, which
    // SANDBOX.yaml takes by hand.
    const domains = (text(given.domains) ?? "").split(",").filter(Boolean);
    const bad = domains.find((d) => !HOST_NAME.test(d));
    if (bad !== undefined)
      throw new UsageError(`${bad} is no host name, such as api.example.com`);
    if (!sandbox && domains.length > 0)
      throw new UsageError(
        "--domains is for a routine in the sandbox: outside it, a run reaches every host",
      );
    const trial = !given["no-trial"];
    // The sandbox is Claude Code's own (D13). Without this, the routine
    // would be made, and its first run would break on its profile.
    const profile = text(given.profile);
    if (profile !== null) {
      const profiles = withRoutineProfile(machineConfig(m.env).profiles);
      const harness = profiles[profile]?.harness;
      if (harness === undefined)
        throw new UsageError(`config.yaml has no profile ${profile}`);
      if (sandbox && harness !== "claude")
        throw new UsageError(
          `a sandboxed routine runs on Claude Code, and the profile ${profile} runs ${harness}: start it outside the sandbox, with --no-sandbox`,
        );
    }
    const fresh = { ...routinesConfig(m.env).fresh };
    for (const [flag, key] of Object.entries(ROUTINE_LIMITS)) {
      if (given[flag] === undefined) continue;
      const amount = Number(text(given[flag]) || Number.NaN);
      if (!(amount > 0))
        throw new UsageError(
          `--${flag} must be a number above 0, not ${given[flag]}`,
        );
      fresh[key] = amount;
    }
    const file = freshRoutineText(
      {
        ...fresh,
        ...schedule,
        task,
        workspace: named,
        profile,
        // routines.new's model and effort are for the routines' own lean
        // profile. Another profile runs its own, unless a flag names one.
        model: text(given.model) ?? (profile === null ? fresh.model : null),
        effort: text(given.effort) ?? (profile === null ? fresh.effort : null),
      },
      Date.now(),
    );
    await makeRoutine(ctx, sandbox ? { sandbox, domains } : { sandbox }, file);
    const on = await turnOn(m, name, trial);
    if (json)
      console.log(JSON.stringify({ name, folder, sandbox, domains, trial }));
    else
      console.log(
        `${name}: made in ${folder}${sandbox ? "" : ", outside the sandbox"}, without a keeper. ${on}`,
      );
    return 0;
  },

  async keeper(m, values, positionals) {
    const [name = "", ...words] = positionals;
    await oneName(m, [name]);
    const json = jsonFormat(values);
    const ctx = routineContext(m, name);
    // The hint is no word for a machine's shell, so it comes on stdin.
    const hint = values["add-trigger"] ? (await Bun.stdin.text()).trim() : null;
    if (hint !== null && (hint === "" || words.length > 0))
      throw new UsageError(
        "--add-trigger reads what the trigger should watch from stdin, and takes no LINE",
      );
    const text =
      hint === null
        ? words.join(" ").trim() || null
        : addTriggerPrompt(name, hint);
    // A keeper that edits while a run is open would hand its changes to
    // that run (commitRun); the lock keeps a run from starting meanwhile.
    // It also holds the tick, which takes routines one at a time, while the
    // keeper's program starts, up to two minutes.
    const keeper = await withLock(ctx.state, async () => {
      const record = await readRoutineRecord(ctx.state);
      const open = record?.openRun ?? null;
      if (open !== null)
        throw new Error(
          `run ${open} of ${name} is open: talk to the keeper after its end`,
        );
      if (hint !== null) {
        const { settings } = await readRoutineAtHead(m.repo, name, m.env);
        if (await triggerAtHead(m.repo, name, settings, m.env))
          throw new Error(
            `${name} has a trigger: talk to its keeper to change it, or remove it first with ama routine trigger ${name} remove`,
          );
        // What the keeper commits of the trigger rests until Robert's word.
        // A routine that is off runs nothing anyway.
        if (record && !record.triggerOff) {
          const now = Date.now();
          await writeRoutineRecord(ctx.state, {
            ...record,
            triggerOff: { since: now },
          });
          await addLog(ctx.state, [
            {
              at: now,
              routine: name,
              kind: "you",
              action: "trigger-off",
              text: "Turned the trigger off while the keeper builds it: the routine runs on its schedule meanwhile.",
            },
          ]);
        }
      }
      const id = await talkToKeeper(ctx, text, keeperChoice(values, m.env));
      // A routine that Robert made without a keeper has one from now on.
      const after = await readRoutineRecord(ctx.state);
      if (after && after.keeper !== id)
        await writeRoutineRecord(ctx.state, { ...after, keeper: id });
      return id;
    });
    console.log(
      json ? JSON.stringify({ name, keeper }) : `${name}: ${keeper} got it`,
    );
    return 0;
  },

  async rename(m, _values, positionals, env) {
    const [from, to, ...extra] = positionals;
    if (from === undefined || to === undefined)
      throw new UsageError("give the routine's name and its new name");
    if (extra.length > 0) throw new UsageError(`unexpected "${extra[0]}"`);
    for (const name of [from, to]) {
      const bad = routineNameError(name);
      if (bad) throw new UsageError(bad);
    }
    // Only Robert renames a routine: its runs' walls name its folder.
    refuseRun(env, "rename its routine");
    const moved = await renameRoutine(m, from, to);
    const kept = [...moved.runs, ...(moved.keeper ? [moved.keeper] : [])];
    console.log(
      [
        `${to}: renamed from ${from}${moved.commit ? ` in ${moved.commit}` : ""}. Its record, its ${SANDBOX_FILE} entry, and its webhook's address moved with it, and the next tick starts its listener under the new name.`,
        `${kept.length ? `The conversations of its past runs and of its old keeper keep their IDs (${agentsText(kept)}). ` : ""}Talking to its keeper starts ${keeperId(to)}${moved.keeper ? `, and ${moved.keeper} stays as it is` : ""}.`,
        `Change by hand what names ${from} outside ama: a program that calls ama routine event ${from}, and a path to ${join(m.repo, from)}, also in the routine's own scripts.`,
      ].join("\n"),
    );
    return 0;
  },

  async remove(m, _values, positionals, env) {
    const name = positionals[0];
    if (name === undefined) throw new UsageError("give the routine's name");
    if (positionals.length > 1)
      throw new UsageError(`unexpected "${positionals[1]}"`);
    const bad = routineNameError(name);
    if (bad) throw new UsageError(bad);
    refuseRun(env, "remove its routine");
    const moved = await removeRoutine(m, name);
    console.log(
      [
        `${name}: removed${moved.commit ? ` in ${moved.commit}` : ""}, and its listener stopped. Its folder is gone, with what git does not track in it, such as state/.${moved.commit ? ` git -C ${m.repo} revert ${moved.commit} brings back what git tracked.` : ""}`,
        `ama keeps its record aside in ${moved.record}: its cost still counts on the stats page, and the name ${name} is free.`,
        ...(moved.runs.length || moved.keeper
          ? [
              `The conversations of its runs and of its keeper stay until you forget them with ama agent forget, since ama no longer forgets them by the routine's keep times: ${agentsText([...moved.runs, ...(moved.keeper ? [moved.keeper] : [])])}.${moved.keeper ? ` A new routine ${name} needs ${moved.keeper} forgotten first.` : ""}`,
            ]
          : []),
        `A program that calls ama routine event ${name} now fails.`,
      ].join("\n"),
    );
    return 0;
  },

  async "move-out"(m, values, positionals, env) {
    const name = routineArgument(positionals);
    const to = machineArgument(values.to, "--to");
    // Only Robert moves a routine.
    refuseRun(env, "move its routine");
    if (values.done && values.undo)
      throw new UsageError("give --done or --undo, not both");
    if (values.done) {
      const { commit, record } = await moveOutDone(m, name, to);
      console.log(
        `${name}: moved to ${to}${commit ? `, gone here in ${commit}` : ""}. ama keeps its record aside in ${record}.`,
      );
      return 0;
    }
    if (values.undo) {
      // The dashboard sends the target's refusal on stdin.
      const given =
        values.reason === "-" ? await Bun.stdin.text() : values.reason;
      const why =
        typeof given === "string" && given.trim()
          ? given.replace(/\s+/g, " ").trim().slice(0, 1000)
          : null;
      await moveOutUndo(m, name, to, why);
      console.log(`${name}: stays here, and its next tick runs it.`);
      return 0;
    }
    const bundle = await moveOut(m, name, to);
    if (bundle !== null) await Bun.write(Bun.stdout, bundle);
    return 0;
  },

  async "move-in"(m, values, positionals, env) {
    const name = routineArgument(positionals);
    const from = machineArgument(values.from, "--from");
    refuseRun(env, "move a routine");
    const bundle = readBundle(await stdinUpTo(MOST_BUNDLE), name);
    try {
      const { commit, already } = await moveIn(m, from, bundle);
      console.log(
        already
          ? `${name}: moved in from ${from} already.`
          : `${name}: moved in from ${from}${commit ? ` in ${commit}` : ""}. Its next tick runs it here.`,
      );
      return 0;
    } catch (err) {
      if (!(err instanceof RefusedMove)) throw err;
      console.error(`ama routine move-in: ${err.message}`);
      return 2;
    }
  },

  async list(m, values) {
    const now = Date.now();
    const { names, refused } = await routineNames(m);
    for (const error of refused) console.error(`ama routine list: ${error}`);
    const lines: string[] = [];
    for (const name of names) {
      let view: RoutineView;
      try {
        view = await routineView(m, name, now);
      } catch (err) {
        const { indicator: _, ...broken } = routineViewFromRow(
          errorRoutineRow(name, join(m.repo, name), errorMessage(err)),
          m.session,
          now,
        );
        view = broken;
      }
      if (values.json) {
        lines.push(JSON.stringify(view));
        continue;
      }
      const r = view.record;
      const parts = [
        view.name.padEnd(24),
        view.state.padEnd(8),
        r?.trial ? "trial" : "",
        r?.soft ? "soft" : "",
        r?.nextCheck ? `next ${new Date(r.nextCheck).toLocaleString()}` : "",
        r?.openRun ? `run ${r.openRun} open` : "",
        r?.waiting.length ? `${r.waiting.length} waiting` : "",
        view.error ?? "",
      ];
      console.log(parts.filter(Boolean).join("  "));
    }
    // The pages say what became of a removed routine's address. Only on
    // request: a dashboard from before removals would read its line as a
    // routine's.
    if (values.json && values.removed)
      for (const r of await listRemoved(m.session, m.env)) {
        const to = r.record?.removed?.to;
        const removed: RemovedRoutine = {
          name: r.name,
          machine: m.session,
          at: r.at,
          commit: r.record?.removed?.commit ?? null,
          ...(to && { to }),
        };
        lines.push(JSON.stringify({ removed }));
      }
    // The dashboard reads the list each minute, and it seldom changes: with
    // the hash of its last answer, an unchanged list costs one short line
    // instead of 80 kB on the wire.
    const last = values.json ? values["if-changed"] : undefined;
    const hash =
      typeof last === "string"
        ? createHash("sha256")
            .update(lines.join("\n"))
            .digest("hex")
            .slice(0, 16)
        : null;
    if (hash !== null && hash === last) {
      console.log(JSON.stringify({ same: hash }));
      return 0;
    }
    for (const line of lines) console.log(line);
    if (hash !== null) console.log(JSON.stringify({ hash }));
    return 0;
  },

  async stats(m) {
    const now = Date.now();
    const { names } = await routineNames(m);
    const snapshot = await machineSnapshot(m.session, m.env);
    for (const name of names) {
      const { state } = await routineView(m, name, now);
      const dir = routineContext(m, name).state;
      const [usage, runs, checks, events, log] = await Promise.all([
        readLines<UsageLine>(dir, USAGE_FILE),
        readRuns(dir, Infinity),
        readLines<CheckLine>(dir, CHECKS),
        readLines<RoutineEvent>(dir, EVENTS),
        readLines<LogEntry>(dir, LOG),
      ]);
      const routine = { name, machine: m.session, state };
      const files = { usage, runs, checks, events, log };
      console.log(JSON.stringify(statsRows(routine, files, snapshot)));
    }
    // A removed routine's cost still counts (stats-routines.ts). A moved
    // one's counts where it is now, whose record holds all of it.
    for (const r of await listRemoved(m.session, m.env)) {
      if (r.record?.removed?.to) continue;
      const [usage, runs, checks, events, log] = await Promise.all([
        readLines<UsageLine>(r.dir, USAGE_FILE),
        readRuns(r.dir, Infinity),
        readLines<CheckLine>(r.dir, CHECKS),
        readLines<RoutineEvent>(r.dir, EVENTS),
        readLines<LogEntry>(r.dir, LOG),
      ]);
      const routine = {
        name: r.name,
        machine: m.session,
        state: "removed" as const,
        removed: r.at,
      };
      const files = { usage, runs, checks, events, log };
      console.log(JSON.stringify(statsRows(routine, files, snapshot)));
    }
    return 0;
  },

  async show(m, values, positionals) {
    const name = await oneName(m, positionals);
    if (typeof values.commit === "string") {
      if (values.event !== undefined)
        throw new UsageError("give --event or --commit, not both");
      if (!isCommitId(values.commit))
        throw new UsageError("give the commit as 7 to 40 hex characters");
      const record = await readRoutineRecord(routineContext(m, name).state);
      const former = (record?.formerNames ?? []).map((f) => f.name).reverse();
      const diff = await commitDiff(
        m.repo,
        [name, ...former],
        values.commit,
        m.env,
      );
      console.log(diff.replace(/\n$/, ""));
      return 0;
    }
    if (typeof values.event === "string") {
      // An event's ID is the script's text, so the dashboard sends it on stdin.
      const id =
        values.event === "-"
          ? (await Bun.stdin.text()).replace(/\n$/, "")
          : values.event;
      const line = await eventLine(routineContext(m, name).state, id);
      if (!line) throw new Error(`${name} has no event ${JSON.stringify(id)}`);
      console.log(JSON.stringify(line));
      return 0;
    }
    console.log(
      JSON.stringify(await routineView(m, name, Date.now()), null, 1),
    );
    return 0;
  },

  async silent(m, values, positionals) {
    const name = await oneName(m, positionals);
    const until =
      values.until === undefined ? null : timeOf(String(values.until));
    return change(m, name, "silent", (record, now) => {
      if (record.ended)
        throw new Error(`${name} ended, and an ended routine runs nothing`);
      record.silent = { since: now, until };
      record.paused = null;
      const span =
        until === null ? "for good" : `until ${new Date(until).toISOString()}`;
      const running =
        record.openRun !== null
          ? ` (run ${record.openRun} is still running and will finish)`
          : "";
      return `Silenced ${span} (checking only, no runs or alerts)${running}.`;
    });
  },

  async pause(m, values, positionals) {
    const name = await oneName(m, positionals);
    const ctx = routineContext(m, name);
    const until =
      values.until === undefined ? null : timeOf(String(values.until));
    return change(m, name, "pause", async (record, now) => {
      if (record.ended)
        throw new Error(`${name} ended, and an ended routine runs nothing`);
      record.paused = { since: now, until };
      record.silent = null;
      await stopListener(m.session, name, ctx.state, m.env);
      const stopped = await stopRun(ctx, record, SEAMS, now);
      // A run that had finished closes in stopRun, and may end a once routine.
      const ended = (record as RoutineRecord).ended;
      if (ended)
        return `Run ${stopped} had finished, and ${name} ended: ${ended.reason}.`;
      const span =
        until === null ? "for good" : `until ${new Date(until).toISOString()}`;
      const note = stopped !== null ? ` (stopped run ${stopped})` : "";
      return `Paused ${span}${note}.`;
    });
  },

  async resume(m, values, positionals) {
    const name = await oneName(m, positionals);
    const ctx = routineContext(m, name);
    if (!(await readRoutineRecord(ctx.state))) {
      console.log(`${name}: ${await turnOn(m, name, true)}`);
      return 0;
    }
    return change(m, name, "resume", async (r) => {
      const wasEnded = r.ended != null;
      // An ended once routine turns on again with its folder as it is, as
      // a new routine does, and keeps its seen-list (S16). A correction's
      // run must end first: its edits are its own commit's.
      if (wasEnded && r.openRun !== null)
        throw new Error(
          `${name} does not turn on: run ${r.openRun} is open, a correction`,
        );
      if (wasEnded)
        await commitChecked(m, name, [name], `Turn ${name} on again`).catch(
          (err) => {
            throw new Error(`${name} does not turn on: ${errorMessage(err)}`);
          },
        );
      const { settings } = await readRoutineAtHead(m.repo, name, m.env);
      // The commit may have waited for the repo's lock.
      const now = Date.now();
      const wasPaused = r.paused !== null;
      const wasSilent = r.silent != null;
      if (!wasEnded && !wasPaused && !wasSilent)
        throw new Error(`${name} is not paused or silent`);
      if (wasEnded) {
        const refused = deadlineRefusal(name, settings, now);
        if (refused) throw new Error(refused);
        r.ended = null;
        r.nextCheck = firstCheck(settings, now);
      } else if (wasPaused)
        r.nextCheck = afterPause(r.nextCheck, settings, now);
      r.paused = null;
      r.silent = null;
      const from = wasEnded
        ? "its end"
        : wasSilent
          ? "silent mode"
          : "the pause";
      if (!values.skip)
        return `${wasEnded ? `Turned ${name} on again` : "Resumed"}, and catches up on the events kept during ${from}.`;
      const dropped = [...r.pending, ...r.waiting].map((e) => ({
        ...e,
        at: now,
        fate: { kind: "dropped" as const, reason: `skipped after ${from}` },
      }));
      r.pending = [];
      r.waiting = [];
      await addEvents(ctx.state, dropped);
      // The inbox's events have not passed the gate, so they leave no event line.
      const inbox = await takeInbox(ctx.state);
      await dropTaken(ctx.state);
      return `${wasEnded ? `Turned ${name} on again` : "Resumed"}, and dropped the ${dropped.length + inbox.length} events kept during ${from}.`;
    });
  },

  async run(m, _values, positionals, env) {
    const name = await oneName(m, positionals);
    const record = await readRoutineRecord(routineContext(m, name).state);
    if (!record)
      throw new Error(
        `${name} is off: turn it on with ama routine resume ${name}`,
      );
    if (record.ended)
      throw new Error(
        `${name} ended: give it a new by:, and turn it on with ama routine resume ${name}`,
      );
    const at = new Date().toISOString();
    await tickRoutine(m, name, undefined, {
      id: `run-${at}`,
      title: "Robert started this run",
      by: env.AMA_AGENT ?? "robert",
    });
    const after = await readRoutineRecord(routineContext(m, name).state);
    // The tick may have closed a run that ended the routine.
    if (after?.ended) throw new Error(`${name} ended: ${after.ended.reason}`);
    console.log(`${name}: run ${after?.openRun ?? "none"} is open`);
    return 0;
  },

  async trial(m, _values, positionals) {
    const [given, mode, ...extra] = positionals;
    if (mode !== "on" && mode !== "off")
      throw new UsageError("give on or off after the routine's name");
    const name = await oneName(m, [given ?? "", ...extra]);
    return change(m, name, `trial-${mode}`, (record, now) => {
      if (mode === "off") record.trial = null;
      else record.trial ??= { since: now };
      return mode === "on"
        ? "On trial: quiet runs show in the log book too."
        : "Off trial.";
    });
  },

  async trigger(m, values, positionals, env) {
    const [given, act, ...extra] = positionals;
    if (act !== "on" && act !== "off" && act !== "remove")
      throw new UsageError("give on, off, or remove after the routine's name");
    const name = await oneName(m, [given ?? "", ...extra]);
    const flag = values["runs-per-day"];
    const runsPerDay = flag === undefined ? null : Number(flag);
    if (
      runsPerDay !== null &&
      !(Number.isInteger(runsPerDay) && runsPerDay > 0)
    )
      throw new UsageError(
        `--runs-per-day must be a whole number above 0, not ${flag}`,
      );
    if (runsPerDay !== null && act === "on")
      throw new UsageError("--runs-per-day goes with off or remove");
    // Without its trigger each due time wakes a run: Robert's to decide.
    refuseRun(env, "switch or remove its routine's trigger");
    if (act === "remove") {
      console.log(`${name}: ${await removeTrigger(m, name, runsPerDay)}`);
      return 0;
    }
    return change(m, name, `trigger-${act}`, async (record, now) => {
      if (act === "on") {
        record.triggerOff = null;
        return "Turned the trigger on: the next due time runs its script, the listener starts, and what they find goes through the gate.";
      }
      const { settings, error } = await readRoutineAtHead(m.repo, name, m.env);
      if (!settings)
        throw new Error(`${name} does not turn its trigger off: ${error}`);
      if (!(await triggerAtHead(m.repo, name, settings, m.env)))
        throw new Error(`${name} has no trigger`);
      const refused = withoutTriggerRefusal(name, settings, runsPerDay, now);
      if (refused) throw new Error(refused);
      const set =
        runsPerDay !== null && runsPerDay !== settings.budget.runsPerDay;
      if (set)
        await changeSettings(
          m,
          name,
          { limits: { "runs-per-day": runsPerDay } },
          now,
        );
      record.triggerOff ??= { since: now };
      await stopListener(m.session, name, routineContext(m, name).state, m.env);
      return `Turned the trigger off${set ? `, with ${runsPerDay} runs a day` : ""}: each due time wakes a run, without the trigger script, the listener, or the triage.`;
    });
  },

  async limits(m, _values, positionals, env) {
    const [given, mode, ...extra] = positionals;
    if (mode !== "soft" && mode !== "hard")
      throw new UsageError("give soft or hard after the routine's name");
    const name = await oneName(m, [given ?? "", ...extra]);
    // A run must not loosen the limits on its own routine.
    refuseRun(env, "switch its routine's limits");
    return change(m, name, `limits-${mode}`, (record) => {
      record.soft = mode === "soft";
      // The next tick holds a hard routine that passed a limit; until then it warns no more.
      if (mode === "hard") record.over = [];
      return mode === "soft"
        ? "Soft limits: past its runs per day, its dollars per week, or the machine's share, its runs go on, and you hear of each once a day for the runs, once a week for the rest."
        : "Hard limits: its runs per day, its dollars per week, and the machine's share hold it.";
    });
  },

  async approver(m, _values, positionals, env) {
    const [given, ...words] = positionals;
    const clear = words.join(" ") === "none";
    const chosen =
      words.length === 2 && words[0] !== "none"
        ? approverChoice(words[0], words[1])
        : null;
    if (!clear && !chosen)
      throw new UsageError(
        "give a model and an effort, such as opus high, or none, after the routine's name",
      );
    const name = await oneName(m, [given ?? ""]);
    // A run must not pick who approves its own script changes.
    refuseRun(env, "set its routine's approver");
    return change(m, name, "approver", (record) => {
      record.approver = chosen;
      return chosen
        ? `Approver: ${chosen.model} · ${chosen.effort}.`
        : "No approver of its own: the machine's config.yaml names the approver, or without one each script change asks you.";
    });
  },

  async tidy(m, values, positionals, env) {
    const name = await oneName(m, positionals);
    // A run must not rewrite its own memory past the guards' schedule.
    refuseRun(env, "tidy its routine's memory.md");
    const ctx = routineContext(m, name);
    const read = await withLock(ctx.state, async () => {
      const record = await readRoutineRecord(ctx.state);
      if (!record)
        throw new Error(
          `${name} is off: turn it on with ama routine resume ${name}`,
        );
      const read = await readForTidy(ctx, record);
      if (typeof read === "string")
        throw new Error(`${name} does not tidy now: ${read}`);
      return read;
    });
    // Robert asked for it and reads the result, so no message goes out.
    const result = await tidyMemory(ctx, read, SEAMS.tidier(ctx), null);
    console.log(
      values.json ? JSON.stringify(result) : `${name}: ${result.text}`,
    );
    return 0;
  },

  async memory(m, values, positionals, env) {
    const [given, ...words] = positionals;
    const name = await oneName(m, given === undefined ? [] : [given]);
    let asked: Partial<TidySetting>;
    try {
      const flags = [values.every, values.cron, values.manual];
      if (
        values.json &&
        (words.length > 0 || flags.some((v) => v !== undefined))
      )
        throw new Error("with --json, give the changes on stdin");
      asked = values.json
        ? tidyChange(JSON.parse((await Bun.stdin.text()) || "{}"))
        : tidyFlags(words, values);
    } catch (err) {
      throw new UsageError(errorMessage(err));
    }
    if (Object.keys(asked).length === 0) {
      const record = await readRoutineRecord(routineContext(m, name).state);
      if (!record)
        throw new Error(
          `${name} is off: turn it on with ama routine resume ${name}`,
        );
      const text = tidySettingText(record.tidy ?? TIDY_DEFAULT);
      console.log(
        values.json
          ? JSON.stringify({ routine: name, text })
          : `${name}: ${text}`,
      );
      return 0;
    }
    // The schedule and the guards are Robert's, out of a run's reach.
    refuseRun(env, "set its routine's tidy of memory.md");
    return change(
      m,
      name,
      "memory",
      (record) => {
        const next = { ...(record.tidy ?? TIDY_DEFAULT), ...asked };
        if (JSON.stringify(next) === JSON.stringify(TIDY_DEFAULT))
          delete record.tidy;
        else record.tidy = next;
        return tidySettingText(next);
      },
      values.json === true,
    );
  },

  async read(m, values, positionals) {
    const name = await oneName(m, positionals);
    const until =
      values.until === undefined ? Date.now() : timeOf(String(values.until));
    const ctx = routineContext(m, name);
    // Robert's reading is no action of the log book's: it adds no entry.
    return withLock(ctx.state, async () => {
      const record = await readRoutineRecord(ctx.state);
      if (!record) throw new Error(`${name} is off`);
      // A record from before readUntil has none.
      record.readUntil = Math.max(record.readUntil ?? 0, until);
      await writeRoutineRecord(ctx.state, record);
      return 0;
    });
  },
  async log(m, values, positionals) {
    const name = await oneName(m, positionals);
    const lines = values.lines === undefined ? 50 : Number(values.lines);
    if (!Number.isSafeInteger(lines) || lines < 1)
      throw new UsageError("--lines needs a number");
    const entries = await readLines<LogEntry>(
      routineContext(m, name).state,
      LOG,
      lines,
    );
    for (const entry of entries) console.log(logText(entry));
    return 0;
  },

  async event(m, _values, positionals) {
    const name = await oneName(m, positionals);
    const ctx = routineContext(m, name);
    // Each line goes into the inbox as it comes, since a listener's unit
    // pipes its lines here for as long as it runs.
    let taken = 0;
    let refused = 0;
    let rest = "";
    const take = async (text: string) => {
      if (!text.trim()) return;
      const lines = parseLines(text);
      if (!Array.isArray(lines)) {
        refused++;
        console.error(`ama routine event: ${lines.detail}`);
        return;
      }
      await addInbox(ctx.state, lines);
      taken += lines.length;
    };
    for await (const chunk of Bun.stdin
      .stream()
      .pipeThrough(new TextDecoderStream())) {
      rest += chunk;
      for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
        await take(rest.slice(0, end));
        rest = rest.slice(end + 1);
      }
    }
    await take(rest);
    console.log(
      `${name}: ${taken} events in the inbox${refused ? `, ${refused} lines refused` : ""}`,
    );
    return refused > 0 ? 1 : 0;
  },

  async commit(m, values, positionals) {
    const name = await oneName(m, positionals);
    const ctx = routineContext(m, name);
    return withLock(ctx.state, async () => {
      // A run's changes are its own until its end, when ama commits or undoes them (P18).
      const record = await readRoutineRecord(ctx.state);
      if (record?.openRun)
        throw new Error(
          `run ${record.openRun} of ${name} is open. Commit after its end. Its end undoes uncommitted changes outside ROUTINE.md, memory.md, and notes/, and files each as a change request of the run's, with its diff.`,
        );
      const paths = [name];
      if (values.sandbox) {
        const sandbox = await Bun.file(join(m.repo, SANDBOX_FILE))
          .text()
          .catch(() => null);
        if (sandbox !== null) {
          try {
            parseSandbox(sandbox);
          } catch (err) {
            throw new Error(
              `${SANDBOX_FILE} is not committed: ${errorMessage(err)}`,
            );
          }
        }
        // A deleted SANDBOX.yaml is a change too, while the last commit has one.
        if (
          sandbox !== null ||
          (await atHead(m.repo, SANDBOX_FILE, m.env)) !== null
        )
          paths.push(SANDBOX_FILE);
      }
      const text = values.message === undefined ? null : String(values.message);
      const { commit, files } = await commitChecked(
        m,
        name,
        paths,
        text ?? `Change ${name}`,
      ).catch((err) => {
        throw new Error(`${name} is not committed: ${errorMessage(err)}`);
      });
      if (!commit) {
        console.log(`${name}: nothing to commit`);
        return 0;
      }
      for (const file of files) console.log(`  ${file}`);
      const now = Date.now();
      await addLog(ctx.state, [
        {
          at: now,
          routine: name,
          kind: "change",
          // What a correction taught shows as "Learned", and the keeper's
          // other changes as its own (D33).
          by: values.learned
            ? "correction"
            : m.env.AMA_AGENT === keeperId(name)
              ? "keeper"
              : "you",
          run: null,
          files: files.map((f) => relative(name, f)),
          commit,
          text,
        },
      ]);
      console.log(`${name}: committed ${files.length} files in ${commit}`);
      return 0;
    });
  },

  async may(m, values, positionals) {
    const [given, ...words] = positionals;
    const name = await oneName(m, given === undefined ? [] : [given]);
    if (words.length > 0) {
      const rule = await ruleOf(words);
      const date = new Date().toISOString().slice(0, 10);
      const result = await changeMay(
        m,
        name,
        (may) => {
          if (may.some((c) => c.rule === rule))
            throw new Error(
              `may.run of ${name} has ${JSON.stringify(rule)} already`,
            );
          return [...may, { rule, date }];
        },
        `Allow ${JSON.stringify(rule)} for ${name}`,
      );
      if (values.json) console.log(JSON.stringify({ ...result, rule }));
      else
        console.log(
          `${name}: allowed ${JSON.stringify(rule)} in ${result.commit}. It holds from the next run on (P27).`,
        );
      return 0;
    }
    const text = await atHead(m.repo, join(name, ROUTINE_FILE), m.env);
    if (text === null) throw new Error(`${name} has no committed ROUTINE.md`);
    const may = mayCommands(text);
    if (values.json) console.log(JSON.stringify({ routine: name, may }));
    for (const { rule, date } of values.json ? [] : may)
      console.log(date ? `${rule}  (allowed ${date})` : rule);
    return 0;
  },

  async allow(m, values, positionals, env) {
    const [agent, ...words] = positionals;
    const run = runOfAgent(agent ?? "");
    if (!agent || !run)
      throw new UsageError("give a run's agent, such as mail-filer-r3");
    // A run from before a rename names the routine's former name.
    const name = await oneName(m, [
      (await routineOfRun(m, agent, run.run)) ?? run.name,
    ]);
    const paths = sessionPaths(m.session, env);
    const asked = (await readRecord(agentDir(paths, agent)))?.requests.find(
      (r) => values.request === undefined || r.id === values.request,
    );
    if (asked?.kind !== "permission")
      throw new Error(`${agent} asks for no permission`);
    // Claude Code's question about a command shows the command after its title.
    const command =
      asked.question.tool === "Bash"
        ? asked.question.questions[0]?.question
            .split("\n\n")
            .slice(1)
            .join("\n\n")
        : "";
    const rule = words.join(" ").trim() || (command ?? "").trim();
    if (!rule || rule.includes("\n")) throw new UsageError(ONE_LINE_RULE);
    const date = new Date().toISOString().slice(0, 10);
    const result = await changeMay(
      m,
      name,
      (may) => [...may.filter((c) => c.rule !== rule), { rule, date }],
      `Allow ${JSON.stringify(rule)} for ${name}`,
    );
    // The line holds before the answer, so a failed answer loses no rule.
    const answer = await send(paths, agent, {
      type: "answer",
      request: asked.id,
      answers: [{ picks: [0], text: "" }],
    });
    const holds = `It holds from ${name}'s next run on (P27).`;
    if (values.json)
      console.log(JSON.stringify({ ...result, rule, holds, answer }));
    else
      console.log(
        `${name}: allowed ${JSON.stringify(rule)} in ${result.commit ?? "no new commit"}. ${holds}`,
      );
    // On stderr, which the dashboard shows of a command that failed.
    if (!answer.ok)
      console.error(
        `ama: the rule holds, but the question got no answer: ${String(answer.message)}`,
      );
    return answer.ok ? 0 : 1;
  },

  async disallow(m, values, positionals) {
    const [given, ...words] = positionals;
    const name = await oneName(m, given === undefined ? [] : [given]);
    const rule = await ruleOf(words);
    const result = await changeMay(
      m,
      name,
      (may) => {
        if (!may.some((c) => c.rule === rule))
          throw new Error(`may.run of ${name} has no ${JSON.stringify(rule)}`);
        return may.filter((c) => c.rule !== rule);
      },
      `Disallow ${JSON.stringify(rule)} for ${name}`,
    );
    if (values.json) console.log(JSON.stringify({ ...result, rule }));
    else
      console.log(
        `${name}: took ${JSON.stringify(rule)} out of may.run in ${result.commit}`,
      );
    return 0;
  },

  async set(m, values, positionals) {
    const name = await oneName(m, positionals);
    let data: unknown;
    try {
      data = JSON.parse(await Bun.stdin.text());
    } catch {
      throw new UsageError(
        'give the changes as JSON on stdin, such as {"model": "sonnet"}',
      );
    }
    const change = asRoutineChange(data);
    if (typeof change === "string") throw new UsageError(change);
    const result = await changeSettings(m, name, change, Date.now());
    if (values.json) console.log(JSON.stringify({ routine: name, ...result }));
    else
      console.log(
        result.commit
          ? `${name}: ${result.changes.join(", ")} in ${result.commit}. It holds from the next check and run on (P27).`
          : `${name}: nothing to change`,
      );
    return 0;
  },

  async apply(m, values, positionals) {
    return decide(m, values, positionals, "apply");
  },

  async reject(m, values, positionals) {
    return decide(m, values, positionals, "reject");
  },

  async mark(m, values, positionals) {
    const [given, key, marked, ...extra] = positionals;
    const name = await oneName(m, given === undefined ? [] : [given]);
    if (!key || (marked !== "done" && marked !== "not-done") || extra.length)
      throw new UsageError("give the routine, the key, and done or not-done");
    const ctx = routineContext(m, name);
    const action = await withLock(ctx.state, async () => {
      const action = await markAction(ctx.state, key, marked);
      // An open run's once reads the actions from its outbox.
      const open = (await readRoutineRecord(ctx.state))?.openRun;
      if (open) await writeActionsView(ctx.state, open);
      return action;
    });
    const text = `marked ${key} as ${marked}`;
    await addLog(ctx.state, [
      { at: Date.now(), routine: name, kind: "you", action: "mark", text },
    ]);
    if (values.json) console.log(JSON.stringify({ routine: name, action }));
    else
      console.log(
        `${name}: ${text}. ${marked === "done" ? "It does not run again." : "The next run that names it runs it."}`,
      );
    return 0;
  },

  async rehearse(m, values, positionals) {
    const name = await oneName(m, positionals);
    const json = jsonFormat(values);
    const result = await rehearse(routineContext(m, name), SEAMS);
    console.log(json ? JSON.stringify(result) : rehearsalText(result));
    return 0;
  },

  async correct(m, values, positionals) {
    const [name = "", runText = "", ...words] = positionals;
    await oneName(m, [name]);
    const n = Number(runText);
    if (!Number.isSafeInteger(n) || n < 1)
      throw new UsageError("give the run's number");
    const line = (
      words.join(" ") === "-" ? await Bun.stdin.text() : words.join(" ")
    ).trim();
    if (!line) throw new UsageError("give Robert's line");
    const json = jsonFormat(values);
    const to = values.to ?? "run";
    if (to !== "run" && to !== "keeper" && to !== "new")
      throw new UsageError("--to is run, keeper, or new");
    // routines.keeper is for keepers only: a new agent starts as named.
    const target: CorrectionTarget =
      to === "run"
        ? { to }
        : to === "keeper"
          ? { to, choice: keeperChoice(values, m.env) }
          : { to, choice: agentChoice(values) };
    const agent = await correct(routineContext(m, name), n, line, target);
    console.log(
      json
        ? JSON.stringify({ name, run: n, to, agent })
        : `${name}: the correction of run ${n} went to ${agent}`,
    );
    return 0;
  },

  async undo(m, values, positionals) {
    const [name = "", commit = "", ...extra] = positionals;
    await oneName(m, [name]);
    if (!/^[0-9a-f]{4,40}$/.test(commit))
      throw new UsageError("give the commit to undo");
    if (extra.length > 0) throw new UsageError(`unexpected "${extra[0]}"`);
    const json = jsonFormat(values);
    const ctx = routineContext(m, name);
    const done = await undo(ctx, commit);
    // A script change that the commit put in place is taken back.
    const full = (await git(m.repo, ["rev-parse", commit], m.env)).trim();
    await withLock(ctx.state, async () => {
      let tidy = false;
      for (const change of await readChanges(ctx.state))
        if (
          change.state === "applied" &&
          full.startsWith(change.commit ?? "-")
        ) {
          await writeChange(ctx.state, { ...change, state: "undone" });
          tidy ||= change.tidy !== undefined;
        }
      // A tidy's commit, its own or one that Robert applied.
      const log = await readLines<LogEntry>(ctx.state, LOG);
      if (
        tidy ||
        log.some(
          (e) =>
            e.kind === "change" && e.by === "tidy" && full.startsWith(e.commit),
        )
      )
        await undidTidy(ctx, Date.now());
    });
    console.log(
      json
        ? JSON.stringify({ name, undone: commit, ...done })
        : `${name}: undid ${commit} in ${done.commit}`,
    );
    return 0;
  },

  async tick(m, values) {
    // The tick printed each problem that started; one that lasts is no new failure.
    // The agents' waits (src/runner/waits.ts), also on a machine without
    // routines, and beside the routines, so that neither holds up the other.
    // The timer starts a tick at each full minute: the waits' passes end
    // a second before the next one.
    const now = Date.now();
    const until = now - (now % 60_000) + 59_000;
    const started = await Promise.all([
      values.once
        ? tickWaits(m.session, m.env)
        : tickWaitsToMinute(m.session, m.env, until),
      values["waits-only"] ? [] : tick(m),
      tickPruneSnapshots(m.env),
    ]);
    return started.flat().length > 0 ? 1 : 0;
  },
};

/** Prunes old live code snapshots during the tick (including --waits-only hosts). */
async function tickPruneSnapshots(env: Env): Promise<string[]> {
  try {
    const result = await tryPruneSnapshots(env);
    if (result && (result.snapshots.length > 0 || result.modules.length > 0)) {
      say(env, `live snapshots: ${pruneSummary(result)}`);
    }
  } catch (err) {
    say(env, `live snapshots: ${errorMessage(err)}`, true);
  }
  return [];
}

/** `ama routine tell KEY TEXT...|--file FILE`: a run's message to Robert, into its outbox. */
async function tellRequest(
  values: Values,
  positionals: string[],
  env: Env,
): Promise<number> {
  const [key, ...words] = positionals;
  const given = await givenText(values, words, env);
  let request: ReturnType<typeof parseRequest>;
  try {
    request = parseRequest({
      kind: "tell",
      at: Date.now(),
      key,
      text: given.text,
    });
  } catch (err) {
    throw new UsageError(errorMessage(err));
  }
  await writeRequest(ownOutbox(env), request);
  await given.take();
  console.log(
    "ama takes it within a minute, once for this key: to Robert at once, or into the day's digest under tell: digest.",
  );
  return 0;
}

/** `ama routine change FILE NEW-FILE --reason TEXT`: a run's request to change a script (P21). */
async function changeRequest(
  values: Values,
  positionals: string[],
  env: Env,
): Promise<number> {
  const [file, from, ...extra] = positionals;
  if (extra.length > 0) throw new UsageError(`unexpected "${extra[0]}"`);
  if (from === undefined)
    throw new UsageError("give the file and the file of its new version");
  // Read here, with the run's rights: a sandboxed run reads only what its
  // walls let it.
  const text = await Bun.file(from).text();
  let request: ReturnType<typeof parseRequest>;
  try {
    request = parseRequest({
      kind: "change",
      at: Date.now(),
      file,
      text,
      reason: values.reason,
    });
  } catch (err) {
    throw new UsageError(errorMessage(err));
  }
  await writeRequest(ownOutbox(env), request);
  console.log(
    "ama takes the request within a minute. After your run's end, the approver puts the change in place, or it waits for Robert. Go on with the run; the change holds from a later check on.",
  );
  return 0;
}

/** `ama routine done`: a run's verdict, as a request in its outbox (P26). */
async function done(
  values: Values,
  positionals: string[],
  env: Env,
): Promise<number> {
  const [verdict, ...words] = positionals;
  if (!VERDICTS.includes(verdict as Verdict) || verdict === "unknown")
    throw new UsageError("give the verdict quiet, done, needs-you, or failed");
  const given = await givenText(values, words, env);
  // A verdict has one line, also from a file of several.
  const line = given.text.replace(/\s+/g, " ").trim() || null;
  if (verdict !== "quiet" && line === null)
    throw new UsageError(`the verdict ${verdict} needs its one line`);
  let request: ReturnType<typeof parseRequest>;
  try {
    request = parseRequest({ kind: "done", at: Date.now(), verdict, line });
  } catch (err) {
    throw new UsageError(errorMessage(err));
  }
  await writeRequest(ownOutbox(env), request);
  await given.take();
  console.log(
    verdict === "needs-you"
      ? "ama takes the verdict within a minute and tells Robert. End your turn now, and wait for his answer."
      : "ama takes the verdict within a minute, and closes you at your turn's end. End your turn now.",
  );
  return 0;
}

/**
 * The text of tell and done: their words, or with --file the text of a
 * file that the run wrote, with `take`, which removes the file once its
 * request is in the outbox, so that it leaves nothing for the run's commit
 * (P18). A file keeps the command line one short line: Claude Code asks
 * before a command whose quoted text has a line that starts with #, which
 * no allow rule passes. The file must lie in notes/ of the run's folder,
 * which the runner names in AMA_ROUTINE_FOLDER, also after .. and links:
 * the command reads and removes nothing else.
 */
async function givenText(
  values: Values,
  words: string[],
  env: Env,
): Promise<{ text: string; take: () => Promise<void> }> {
  const file = values.file;
  if (typeof file !== "string")
    return { text: words.join(" "), take: async () => {} };
  if (words.length > 0)
    throw new UsageError("give the text as words or with --file, not both");
  const folder = env.AMA_ROUTINE_FOLDER;
  if (!folder || !isAbsolute(folder))
    throw new Error(
      "only a routine's run has notes/: $AMA_ROUTINE_FOLDER names none",
    );
  const notes = await realpath(join(folder, "notes")).catch(() => null);
  const real = await realpath(file).catch(() => null);
  if (!notes || !real?.startsWith(`${notes}/`) || !(await stat(real)).isFile())
    throw new Error(`${file} is no file in ${join(folder, "notes")}/`);
  const text = await readFile(real, "utf8");
  if (!text.trim()) throw new UsageError(`${file} is empty`);
  return { text, take: () => rm(real, { force: true }) };
}

/**
 * Robert's word on a script change that asks (P25): apply or reject it.
 * `ama routine undo` takes back an applied one by its commit.
 */
async function decide(
  m: Machine,
  values: Values,
  positionals: string[],
  how: "apply" | "reject",
): Promise<number> {
  const [given, id, ...extra] = positionals;
  const name = await oneName(m, given === undefined ? [] : [given]);
  if (!id || extra.length)
    throw new UsageError("give the routine and the change's ID");
  const ctx = routineContext(m, name);
  const change = await withLock(ctx.state, async () => {
    const found = (await readChanges(ctx.state)).find((c) => c.id === id);
    if (!found) throw new Error(`${name} has no change ${id}`);
    if (found.state !== "asks")
      throw new Error(`the change ${id} is ${found.state}, not asks`);
    if (how === "apply") {
      // The commit takes the working file, which an open run may write.
      const open = (await readRoutineRecord(ctx.state))?.openRun;
      if (open)
        throw new Error(`run ${open} of ${name} is open: apply after its end`);
      if (found.tidy) return applyTidy(ctx, { ...found, tidy: found.tidy });
      return applyChange(ctx, found, { by: "you", text: `applied ${id}` });
    }
    const rejected: ScriptChange = { ...found, state: "rejected" };
    await writeChange(ctx.state, rejected);
    await addLog(ctx.state, [
      {
        at: Date.now(),
        routine: name,
        kind: "you",
        action: "reject",
        text: `rejected ${id}`,
      },
    ]);
    return rejected;
  });
  if (values.json) console.log(JSON.stringify({ routine: name, change }));
  else
    console.log(
      `${name}: the change ${id} of ${change.file} is ${change.state}${change.commit && how !== "reject" ? ` in ${change.commit}` : ""}.`,
    );
  return 0;
}

/** `ama routine once KEY -- COMMAND...`: a run's outside action (P8). */
async function onceCommand(args: string[], env: Env): Promise<number> {
  const [key, dashes, ...command] = args;
  if (dashes !== "--" || command.length === 0)
    throw new UsageError("give the key, --, and the command");
  try {
    parseRequest({ kind: "intent", at: 0, key, command });
  } catch (err) {
    throw new UsageError(errorMessage(err));
  }
  return once(key as string, command, env);
}

/**
 * Refuses a run's call of a switch that only Robert flips, such as its
 * routine's approver or limits. The record is out of a sandboxed run's
 * reach, as the trial's switch is; this stops a run outside the sandbox too.
 * lessismore: a run that clears the variable, or goes through --machine,
 * passes. Revisit when a run outside the sandbox gets a guard of its own
 * commands.
 */
function refuseRun(env: Env, what: string): void {
  if (env.AMA_ROUTINE_OUTBOX) throw new Error(`a run cannot ${what}`);
}

/**
 * The routine whose run `n` has the agent `agent`, also from before a
 * rename, or null: its run's file names the agent, which a number that the
 * run's start skipped does not.
 */
async function routineOfRun(
  m: Machine,
  agent: string,
  n: number,
): Promise<string | null> {
  for (const name of await listRecords(m.session, m.env)) {
    const run = await readRun(routineContext(m, name).state, n);
    if (run?.agent === agent) return name;
  }
  return null;
}

/** Agents' IDs in a line, with a long row of runs shortened to its ends. */
function agentsText(ids: string[]): string {
  const runs = ids.filter((id) => /-r\d+$/.test(id));
  const rest = ids.filter((id) => !runs.includes(id));
  const shown = runs.length > 3 ? [`${runs[0]} … ${runs.at(-1)}`] : runs;
  return [...shown, ...rest].join(", ");
}

/** The routine's name of a command that takes only it, checked. */
function routineArgument(positionals: string[]): string {
  const [name, ...extra] = positionals;
  if (name === undefined) throw new UsageError("give the routine's name");
  if (extra.length > 0) throw new UsageError(`unexpected "${extra[0]}"`);
  const bad = routineNameError(name);
  if (bad) throw new UsageError(bad);
  return name;
}

/** A machine's label from a flag, as the dashboard names it: one word, which the target's shell keeps. */
function machineArgument(value: unknown, flag: string): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)
  )
    throw new UsageError(
      `give ${flag} MACHINE, the machine's label on the dashboard`,
    );
  return value;
}

/** Stdin's text, or a refusal when it holds more than `most` bytes. */
async function stdinUpTo(most: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of Bun.stdin.stream()) {
    size += chunk.length;
    if (size > most)
      throw new Error(
        `stdin holds more than ${most} bytes, more than a move takes`,
      );
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The one routine that the positionals name, which must have its folder. */
async function oneName(m: Machine, positionals: string[]): Promise<string> {
  const [name, ...extra] = positionals;
  if (name === undefined) throw new UsageError("give the routine's name");
  if (extra.length > 0) throw new UsageError(`unexpected "${extra[0]}"`);
  if (!existsSync(routineDir(m.repo, name)))
    throw new Error(`no routine ${name} in ${m.repo}`);
  await refuseMoving(m.session, m.env, name);
  return name;
}

/** Changes the record of a routine that is on, under its lock, with the log book's entry of Robert's action. */
async function change(
  m: Machine,
  name: string,
  action:
    | "silent"
    | "pause"
    | "resume"
    | "trial-on"
    | "trial-off"
    | "trigger-on"
    | "trigger-off"
    | "limits-soft"
    | "limits-hard"
    | "approver"
    | "memory",
  edit: (record: RoutineRecord, now: number) => string | Promise<string>,
  /** Prints {"routine", "text"} in place of the line. */
  json = false,
): Promise<number> {
  const ctx = routineContext(m, name);
  return withLock(ctx.state, async () => {
    const record = await readRoutineRecord(ctx.state);
    if (!record)
      throw new Error(
        `${name} is off: turn it on with ama routine resume ${name}`,
      );
    const now = Date.now();
    const text = await edit(record, now);
    await writeRoutineRecord(ctx.state, record);
    await addLog(ctx.state, [
      { at: now, routine: name, kind: "you", action, text },
    ]);
    console.log(
      json ? JSON.stringify({ routine: name, text }) : `${name}: ${text}`,
    );
    return 0;
  });
}

/**
 * The tidy setting of `ama routine memory NAME [auto|ask] [--every TIME |
 * --cron LINE... | --manual]`, checked as the dashboard's JSON is.
 */
function tidyFlags(words: string[], values: Values): Partial<TidySetting> {
  const [mode, ...extra] = words;
  if (extra.length > 0) throw new Error(`unexpected "${extra[0]}"`);
  const given = [values.every, values.cron, values.manual].filter(
    (v) => v !== undefined,
  );
  if (given.length > 1)
    throw new Error("give one of --every, --cron, and --manual");
  return tidyChange({
    ...(mode !== undefined && { mode }),
    ...(values.every !== undefined && { schedule: { every: values.every } }),
    ...(values.cron !== undefined && { schedule: { cron: values.cron } }),
    ...(values.manual && { schedule: "manual" }),
  });
}

const ONE_LINE_RULE = "give the rule on one line, such as 'git log *'";

/** A rule of may.run from a command's words, or from stdin for "-", as the dashboard sends it. */
async function ruleOf(words: string[]): Promise<string> {
  const rule = (
    words.join(" ") === "-" ? await Bun.stdin.text() : words.join(" ")
  ).trim();
  if (!rule || rule.includes("\n")) throw new UsageError(ONE_LINE_RULE);
  return rule;
}

/** Changes may.run of the routine's ROUTINE.md, and commits and logs it (commitEdit). */
async function changeMay(
  m: Machine,
  name: string,
  edit: (may: MayCommand[]) => MayCommand[],
  text: string,
): Promise<{ routine: string; commit: string | null; may: MayCommand[] }> {
  const made = await withRepo(m.repo, () =>
    commitEdit(
      m,
      name,
      (file) => withMayCommands(file, edit(mayCommands(file))),
      text,
      text,
    ),
  );
  return { routine: name, commit: made.commit, may: mayCommands(made.text) };
}

/**
 * Changes the settings of the routine that the forms hold (RoutineForm):
 * the lines of ROUTINE.md and of the routine's entry in SANDBOX.yaml that
 * get another value, in one commit that the log book shows. Each setting
 * holds from the next check or run on (P27). Refuses a change that the
 * routine could not run with, and says how it could.
 */
async function changeSettings(
  m: Machine,
  name: string,
  change: RoutineChange,
  now: number,
): Promise<{ commit: string | null; changes: string[] }> {
  const file = join(name, ROUTINE_FILE);
  return withRepo(m.repo, async () => {
    const head = await atHead(m.repo, file, m.env);
    if (head === null) throw new Error(`${name} has no committed ROUTINE.md`);
    const sandboxHead = (await atHead(m.repo, SANDBOX_FILE, m.env)) ?? "";
    const before = routineForm(
      head,
      parseSandbox(sandboxHead)[name] ?? DEFAULT_SANDBOX,
    );
    const after = withChange(before, change);
    const changes = formChanges(before, after);
    if (changes.length === 0) return { commit: null, changes };
    const moved = (...keys: (keyof RoutineForm)[]) =>
      keys.some((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));

    const old = parseRoutine(head).settings;
    const settings = parseRoutine(withRoutineChange(head, change)).settings;
    if (moved("by") && settings.by !== null && settings.by <= now)
      throw new Error(`by has passed: ${after.by}`);
    // The sandbox is Claude Code's own (D13): the next run would break.
    if (moved("profile", "sandbox")) {
      const profile = after.profile ?? ROUTINE_PROFILE;
      const harness = withRoutineProfile(machineConfig(m.env).profiles)[profile]
        ?.harness;
      if (harness === undefined)
        throw new Error(`config.yaml has no profile ${profile}`);
      if (after.sandbox && harness !== "claude")
        throw new Error(
          `a sandboxed routine runs on Claude Code, and the profile ${profile} runs ${harness}: take the routine out of the sandbox too`,
        );
    }
    // Without its trigger, or with it off, each due time wakes a run.
    const record = await readRoutineRecord(routineContext(m, name).state);
    const perDay = overDue(settings, now);
    if (
      perDay !== null &&
      (moved("every", "cron") || "runs-per-day" in (change.limits ?? {})) &&
      (record?.triggerOff ||
        !(await triggerAtHead(m.repo, name, settings, m.env)))
    )
      throw new Error(
        `the schedule is due ${perDay} times a day, above the ${settings.budget.runsPerDay} runs a day that the routine gets: allow ${perDay} with "Runs a day", or change the schedule`,
      );
    if (old.late !== null && settings.late === null)
      changes.push("late dropped, which goes with cron lines only");

    const others: Record<string, string> = {};
    if (moved("sandbox", "domains")) {
      const path = join(m.repo, SANDBOX_FILE);
      // The write would go where a link in the file's place points, and the
      // commit takes the whole file, which holds only what HEAD has.
      if ((await lstat(path).catch(() => null))?.isFile() === false)
        throw new Error(`${SANDBOX_FILE} is no file`);
      const working = await readFile(path, "utf8").catch(() => "");
      if (working !== sandboxHead)
        throw new Error(
          `${SANDBOX_FILE} has changes that are not committed: commit them with ama routine commit ${name} --sandbox first`,
        );
      others[SANDBOX_FILE] = withSandboxSettings(
        sandboxHead,
        name,
        after.sandbox,
        after.domains,
      );
    }
    const text = changes.join(", ");
    const { commit } = await commitEdit(
      m,
      name,
      (file) => withRoutineChange(file, change),
      `Change ${name}: ${text}`,
      text,
      others,
    );
    return { commit, changes };
  });
}

/**
 * Commits the routine's ROUTINE.md with `edit`, and `others`, files of the
 * repo with their new texts, and only those, also while a run is open: the
 * commit takes the last commit's ROUTINE.md with the edit, and the folder's
 * file gets the edit too and keeps its other changes, such as a run's, for
 * their own commit. A folder's file that cannot take the edit refuses it.
 * The log book gets the change with `text`. Returns the commit and its
 * ROUTINE.md. Call it under withRepo.
 */
async function commitEdit(
  m: Machine,
  name: string,
  edit: (text: string) => string,
  message: string,
  text: string,
  others: Record<string, string> = {},
): Promise<{ commit: string | null; text: string }> {
  const file = join(name, ROUTINE_FILE);
  const path = join(m.repo, file);
  // A run outside the sandbox may have put links in place of its folder or
  // file: ama writes through none.
  if (!(await lstat(join(m.repo, name))).isDirectory())
    throw new Error(`${name}'s folder is a link or a file`);
  const head = await atHead(m.repo, file, m.env);
  if (head === null) throw new Error(`${name} has no committed ROUTINE.md`);
  const edited = edit(head);
  // The working file must take the edit too, or the run's end, or the
  // keeper's next commit, would commit it without.
  // lessismore: a run's edit between this read and the write is lost.
  // Revisit when a run's edit of ROUTINE.md goes missing.
  const working = await readFile(path, {
    encoding: "utf8",
    flag: constants.O_RDONLY | constants.O_NOFOLLOW,
  });
  let kept: string;
  try {
    kept = edit(working);
  } catch (err) {
    throw new Error(
      `${name}'s ROUTINE.md in its folder cannot take the change, so ama commits none: ${errorMessage(err)}. After a run's end its folder holds the committed file again.`,
    );
  }
  // An open run may write its ROUTINE.md: the commit takes none of it.
  const commit = await commitTexts(
    m.repo,
    { [file]: edited, ...others },
    message,
    m.env,
  );
  // Logged before the writes, which may fail, so no commit goes unseen.
  if (commit)
    await addLog(routineContext(m, name).state, [
      {
        at: Date.now(),
        routine: name,
        kind: "change",
        by: "you",
        run: null,
        files: [
          ...(edited === head ? [] : [ROUTINE_FILE]),
          ...Object.keys(others).map((other) => relative(name, other)),
        ],
        commit,
        text,
      },
    ]);
  await writeFile(path, kept, {
    flag: constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW,
  });
  for (const [other, otherText] of Object.entries(others))
    await writeFile(join(m.repo, other), otherText);
  return { commit, text: edited };
}

/**
 * Makes a routine with its keeper, off (createWithKeeper), and prints
 * what it did, for ama routine create.
 */
async function createKept(
  m: Machine,
  name: string,
  sandbox: boolean,
  given: Values,
  workspace: string | null,
  start: KeeperStart,
): Promise<number> {
  const folder = routineDir(m.repo, name);
  const keeper = await createWithKeeper(
    routineContext(m, name),
    sandbox,
    keeperChoice(given, m.env),
    start,
    workspace,
  );
  if (jsonFormat(given))
    console.log(JSON.stringify({ name, folder, sandbox, keeper }));
  else
    console.log(
      `${name}: made in ${folder}${sandbox ? "" : ", outside the sandbox"}; its keeper ${keeper} starts`,
    );
  return 0;
}

/** The keeper's prompt to build a trigger that should watch for `hint` (D83). */
function addTriggerPrompt(name: string, hint: string): string {
  return `Robert wants a trigger for the routine ${name}, which should watch for this:

${hint}

ama turned the trigger off, so the routine runs on its schedule meanwhile, and what you commit of the trigger rests. Build it as \`ama skill keeper\` says: the trigger script \`trigger\` or the listener \`listen\`, and the triage under \`trigger:\` in ROUTINE.md. Rehearse them, and propose the limits and how often the trigger should look. On Robert's word, turn the trigger on first with \`ama routine trigger ${name} on\`, and only then change the schedule, so that the routine never runs a new, dense schedule without its trigger.`;
}

/**
 * Why the routine may not run without its trigger at `now` (D83), or null:
 * each due time then wakes a run, so it needs due times, and no more of
 * them a day than its runs a day, or than `runsPerDay`, which Robert sets in
 * the same act. The count is create's and set's (overDue).
 */
function withoutTriggerRefusal(
  name: string,
  settings: RoutineSettings,
  runsPerDay: number | null,
  now: number,
): string | null {
  if (settings.every === null && settings.cron === null && settings.by === null)
    return `${name} has no every, cron, or by: without its trigger, nothing would wake a run. Give it a schedule first`;
  const most = runsPerDay ?? settings.budget.runsPerDay;
  const perDay = overDue(
    { ...settings, budget: { ...settings.budget, runsPerDay: most } },
    now,
  );
  return perDay === null
    ? null
    : `without its trigger, each due time wakes a run, and the schedule is due ${perDay} times a day, above the ${most} runs a day that ${name} gets: allow ${perDay} with --runs-per-day ${perDay}, or change the schedule first`;
}

/**
 * Removes the routine's trigger (D83): deletes its trigger script, its
 * listener, and the section trigger: of ROUTINE.md, with `runsPerDay` when
 * Robert sets it, in one commit that the log book shows with its diff and
 * its undo. Clears the switch and stops the listener. Refuses as a removal
 * of the routine does (refuseMove), and as turning the trigger off does.
 * Returns what it did.
 */
async function removeTrigger(
  m: Machine,
  name: string,
  runsPerDay: number | null,
): Promise<string> {
  const ctx = routineContext(m, name);
  return withLock(ctx.state, async () => {
    const record = await readRoutineRecord(ctx.state);
    if (record?.openRun)
      throw new Error(
        `run ${record.openRun} of ${name} is open: remove its trigger after the run's end`,
      );
    // An open keeper may be at work on the trigger.
    const keeper = await shownRecord(m.session, keeperId(name), m.env);
    if (keeper && !keeper.closed)
      throw new Error(
        `its keeper ${keeperId(name)} is open: remove the trigger once the keeper is closed`,
      );
    const now = Date.now();
    const made = await withRepo(m.repo, async () => {
      // The commit takes the working folder, which must be the last commit's.
      if ((await uncommitted(m.repo, name, m.env)).length > 0)
        throw new Error(
          `${name}'s folder has changes that are not committed: commit them with ama routine commit ${name}, or take them back, first`,
        );
      const { settings, error } = await readRoutineAtHead(m.repo, name, m.env);
      if (!settings) throw new Error(`${name} keeps its trigger: ${error}`);
      const scripts = await filesAtHead(m.repo, name, [TRIGGER, LISTEN], m.env);
      if (scripts.length === 0 && settings.gate.triage === null)
        throw new Error(`${name} has no trigger`);
      const refused = withoutTriggerRefusal(name, settings, runsPerDay, now);
      if (refused) throw new Error(refused);
      const file = join(m.repo, name, ROUTINE_FILE);
      const before = await readFile(file, "utf8");
      let after = withoutTrigger(before);
      if (runsPerDay !== null)
        after = withRoutineChange(after, {
          limits: { "runs-per-day": runsPerDay },
        });
      if (scripts.length > 0)
        await git(
          m.repo,
          ["rm", "--quiet", "--", ...scripts.map((f) => join(name, f))],
          m.env,
        );
      if (after !== before) {
        await writeFile(file, after);
        await git(m.repo, ["add", "--", join(name, ROUTINE_FILE)], m.env);
      }
      return commitStaged(
        m.repo,
        [name],
        `Remove the trigger of ${name}`,
        m.env,
      );
    });
    const done = `removed its trigger${made.commit ? ` in ${made.commit}` : ""}`;
    const set =
      runsPerDay === null ? "" : `, and set its runs a day to ${runsPerDay}`;
    if (made.commit)
      await addLog(ctx.state, [
        {
          at: now,
          routine: name,
          kind: "change",
          by: "you",
          run: null,
          files: made.files.map((f) => relative(name, f)),
          commit: made.commit,
          text: `removed the trigger${set}`,
        },
      ]);
    await addLog(ctx.state, [
      {
        at: now,
        routine: name,
        kind: "you",
        action: "trigger-remove",
        text: `Removed the trigger${made.commit ? ` in ${made.commit}` : ""}: each due time wakes a run.`,
      },
    ]);
    if (record?.triggerOff)
      await writeRoutineRecord(ctx.state, { ...record, triggerOff: null });
    await stopListener(m.session, name, ctx.state, m.env);
    return `${done}. Each due time wakes a run from now on.${made.commit ? ` git -C ${m.repo} revert ${made.commit} brings it back.` : ""}`;
  });
}

/**
 * Why a once routine does not turn on at `now`, or null: its deadline has
 * passed, and would wake its run at once (S16).
 */
function deadlineRefusal(
  name: string,
  settings: RoutineSettings | null,
  now: number,
): string | null {
  return settings?.by != null && settings.by <= now
    ? `${name} does not turn on: its by: has passed. Give it one in the future, and turn it on again.`
    : null;
}

/**
 * Turns a routine on, on trial (D26) unless Robert made it off trial: only
 * when its file parses and names its limits (D27). ama commits its folder
 * as it is, so that a run's changes stand apart. Returns what it did.
 */
async function turnOn(
  m: Machine,
  name: string,
  trial: boolean,
): Promise<string> {
  const ctx = routineContext(m, name);
  await ensureRepo(m.repo, m.env);
  await commitChecked(m, name, [name], `Turn ${name} on`).catch((err) => {
    throw new Error(`${name} does not turn on: ${errorMessage(err)}`);
  });
  const read = await readRoutineAtHead(m.repo, name, m.env);
  return withLock(ctx.state, async () => {
    if (await readRoutineRecord(ctx.state)) throw new Error(`${name} is on`);
    const now = Date.now();
    const refused = deadlineRefusal(name, read.settings, now);
    if (refused) throw new Error(refused);
    const runs = await readRuns(ctx.state, 1);
    const record: RoutineRecord = {
      name,
      createdAt: now,
      namedSince: (await nameFreedAt(m.session, name, m.env)) ?? undefined,
      trial: trial ? { since: now } : null,
      paused: null,
      nextCheck: firstCheck(read.settings, now),
      lastCheck: null,
      failures: 0,
      broken: null,
      waiting: [],
      pending: [],
      unseen: [],
      openRun: null,
      runs: runs.at(-1)?.n ?? 0,
      keeper: (await shownRecord(m.session, keeperId(name), m.env))
        ? keeperId(name)
        : null,
      keeperTold: null,
      use: { day: dayOf(now), runs: 0, week: weekOf(now), dollars: 0 },
      readUntil: now,
      limit: null,
    };
    await writeRoutineRecord(ctx.state, record);
    const text = `Turned ${name} on, ${trial ? "on" : "off"} trial.`;
    await addLog(ctx.state, [
      { at: now, routine: name, kind: "you", action: "on", text },
    ]);
    return text;
  });
}

/**
 * Commits Robert's changes in `paths`, when the routine's ROUTINE.md, as
 * the tick will read it once committed, is a file that parses and names
 * its limits (D27, P27). Throws why not, and leaves the index as it was.
 */
async function commitChecked(
  m: Machine,
  name: string,
  paths: string[],
  message: string,
): Promise<{ commit: string | null; files: string[] }> {
  return withRepo(m.repo, async () => {
    await git(m.repo, ["add", "-A", "--", ...paths], m.env);
    const error = await stagedRoutineError(m.repo, name, m.env);
    if (error) {
      await git(m.repo, ["reset", "--quiet", "--", ...paths], m.env);
      throw new Error(error);
    }
    return commitStaged(m.repo, paths, message, m.env);
  });
}

/**
 * The line of the event `id` as the script or the inbox gave it: of one
 * that waits, from the record, or else from its newest line in
 * events.jsonl. Null for an ID that the routine does not know.
 */
async function eventLine(state: string, id: string): Promise<EventLine | null> {
  const record = await readRoutineRecord(state);
  const waits = [...(record?.waiting ?? []), ...(record?.pending ?? [])];
  const found =
    waits.find((e) => e.id === id) ??
    (await readLines<RoutineEvent>(state, EVENTS)).findLast((e) => e.id === id);
  return found?.line ?? null;
}

/** A routine as a machine prints it, for the pages and `show`. */
export async function routineView(
  m: Machine,
  name: string,
  now: number,
  prefetchedSnapshot?: Awaited<ReturnType<typeof machineSnapshot>>,
): Promise<RoutineView> {
  const ctx = routineContext(m, name);
  const [
    head,
    sandbox,
    changed,
    record,
    checks,
    events,
    runs,
    log,
    memory,
    changes,
    actions,
    usage,
    snapshot,
    files,
    move,
    scripts,
  ] = await Promise.all([
    atHead(m.repo, join(name, ROUTINE_FILE), m.env),
    readSandbox(m.repo, name, m.env),
    git(
      m.repo,
      [
        "status",
        "--porcelain",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        "--",
        name,
        SANDBOX_FILE,
      ],
      m.env,
    ).catch(() => ""),
    readRoutineRecord(ctx.state),
    readLines<RoutineView["checks"][number]>(ctx.state, CHECKS, 200),
    // The newest lines, which hold the events of the view's rows and more:
    // an event can have several lines, and those that wait are left out.
    // lessismore: 200 or more events that wait hide every decided one.
    // Revisit when a routine holds that many.
    readLines<RoutineEvent>(ctx.state, EVENTS, 200),
    readRuns(ctx.state, 20),
    readLines<LogEntry>(ctx.state, LOG, 200),
    // As of the last commit, as the tick and the runs see it (P27).
    atHead(m.repo, join(name, MEMORY), m.env),
    // Those that wait, and a few others: the list moves few diffs.
    readChanges(ctx.state, 5),
    readLines<ActionLine>(ctx.state, ACTIONS),
    readLines<UsageLine>(ctx.state, USAGE_FILE),
    prefetchedSnapshot !== undefined
      ? prefetchedSnapshot
      : machineSnapshot(m.session, m.env),
    routineFiles(ctx.folder, join(m.repo, SANDBOX_FILE), ctx.state),
    readMove(ctx.state).catch(() => null),
    filesAtHead(m.repo, name, [TRIGGER, LISTEN, OLD_TRIGGER], m.env),
  ]);
  const read = withOldTrigger(routineOf(head), scripts.includes(OLD_TRIGGER));
  const triggered =
    scripts.includes(TRIGGER) ||
    scripts.includes(LISTEN) ||
    Boolean(read.settings?.gate.triage);
  const profiles = withRoutineProfile(machineConfig(m.env).profiles);
  const profile =
    read.settings && Object.hasOwn(profiles, read.settings.run.profile)
      ? profiles[read.settings.run.profile]
      : undefined;
  const open = runs.find((r) => r.n === record?.openRun);
  // An unknown action waits for Robert's mark as a change does (P8); the
  // open run's may still run.
  const unknown = Object.values(foldActions(actions)).filter(
    (a) => isUnknown(a) && a.run !== record?.openRun,
  );
  // A move that a crash cut says what is left, before what it left broken.
  const error = move ? markText(move) : (read.error ?? sandbox.error);
  return {
    name,
    machine: m.session,
    folder: ctx.folder,
    state: routineState(
      record,
      read.settings,
      now,
      open?.verdict ?? null,
      changes.filter((c) => c.state === "asks").length + unknown.length,
      error,
    ),
    settings: read.settings,
    // Each entry is "XY path".
    changed: changed
      .split("\0")
      .filter(Boolean)
      .map((e) => e.slice(3)),
    error,
    sandbox: sandbox.sandbox,
    record: record && {
      ...record,
      waiting: record.waiting.map(eventRow),
      pending: record.pending.map(eventRow),
    },
    tidyDue: record ? tidyDue(record, read.settings?.tz ?? null) : null,
    approver: routineApprover(record?.approver, machineApprover(ctx)),
    ...((read.settings?.cron || read.settings?.by != null) && {
      schedule: {
        zone: read.settings.tz ?? machineZone(),
        next: read.settings.cron
          ? nextCronTimes(read.settings.cron, read.settings.tz, now)
          : [],
      },
    }),
    checks: withShownStderr(checks),
    events: recentEvents(events, runs, record),
    runs: runs.map((run) => ({ ...run, events: run.events.map(eventRow) })),
    log,
    memory,
    changes,
    unknown,
    cost: routineCost(usage, snapshot, now),
    files,
    form:
      head !== null && read.settings
        ? routineForm(head, sandbox.sandbox)
        : null,
    workspace: routineWorkspace(head),
    trigger: triggered ? (record?.triggerOff ? "off" : "on") : "none",
    asks: profile
      ? {
          harness: profile.harness,
          // A sandboxed run starts in the mode that asks (runStart).
          asks:
            sandbox.sandbox.sandbox ||
            asksPermission(profile.harness, profile.permissionMode),
        }
      : null,
  };
}

/** A log book entry as one line of text. */
export function logText(entry: LogEntry): string {
  const at = new Date(entry.at).toISOString().slice(0, 16).replace("T", " ");
  return `${at}  ${logEntryText(entry)}`;
}

/** Whether --format asks for JSON, for a page that reads the result. */
function jsonFormat(values: Values): boolean {
  if (values.format === undefined || values.format === "text") return false;
  if (values.format === "json") return true;
  throw new UsageError("--format is json or text");
}

/** The flags of `ama routine create` that --stdin may name, with the type of each. */
const CREATE_FLAGS: Record<string, "string" | "boolean" | "strings"> = {
  task: "string",
  trigger: "string",
  workspace: "string",
  every: "string",
  cron: "strings",
  tz: "string",
  late: "string",
  by: "string",
  domains: "string",
  profile: "string",
  model: "string",
  effort: "string",
  "no-sandbox": "boolean",
  "no-trial": "boolean",
  "runs-per-day": "string",
  "dollars-per-week": "string",
  "dollars-per-run": "string",
  "max-minutes": "string",
};

/** The values of create's flags in the JSON object `text`, as --stdin reads them. Throws a UsageError for anything else. */
function createValues(text: string): Values {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (data === null || typeof data !== "object" || Array.isArray(data))
    throw new UsageError("--stdin reads a JSON object of the flags' values");
  const values: Values = {};
  for (const [key, value] of Object.entries(data)) {
    const type = Object.hasOwn(CREATE_FLAGS, key) ? CREATE_FLAGS[key] : null;
    const fits =
      type === "strings"
        ? Array.isArray(value) && value.every((v) => typeof v === "string")
        : type !== null && typeof value === type;
    if (!fits) throw new UsageError(`--stdin: no flag's value: ${key}`);
    values[key] = value as string | boolean | string[];
  }
  return values;
}

/**
 * How an agent that a routine's command starts runs: each of --profile,
 * --model, and --effort that the command names, else its value in
 * `defaults`, else the profile claude with the profile's own model and effort.
 */
function agentChoice(
  values: Values,
  defaults: Config["routines"]["keeper"] = DEFAULT_CONFIG.routines.keeper,
): AgentChoice {
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    profile: text(values.profile) ?? defaults.profile ?? "claude",
    model: text(values.model) ?? defaults.model,
    effort: text(values.effort) ?? defaults.effort,
  };
}

/**
 * How a new keeper starts: agentChoice over config.yaml's routines.keeper.
 * A config that does not parse fails the command, as it fails the start
 * and the resume of the keeper's agent, which read its profile there.
 */
export function keeperChoice(values: Values, env: Env): AgentChoice {
  return agentChoice(values, routinesConfig(env).keeper);
}

/** The machine's config.yaml, or its defaults without the file. */
function machineConfig(env: Env): Config {
  const file = configFile(env);
  try {
    return readConfig(file);
  } catch (err) {
    throw new Error(`${file}: ${errorMessage(err)}`);
  }
}

/** The section routines of the machine's config.yaml. */
const routinesConfig = (env: Env) => machineConfig(env).routines;

/** A time in ms since 1970 or as a date. */
function timeOf(value: string): number {
  const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(time)) throw new UsageError(`no time ${value}`);
  return time;
}
