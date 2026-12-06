// `ama routine …`: the machine commands of routines (ROUTINES.org). Robert's
// own actions (pause, resume, run, commit) write the record under the
// routine's lock, and a pushed event goes into the inbox under its own. A run's own command (done) only writes a request into the
// run's outbox, which the tick takes (P26). `tick` is what the timer runs
// each minute.

import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { errorMessage } from "../../shared/errors.ts";
import {
  dayOf,
  keeperId,
  type LogEntry,
  type RoutineRecord,
  type RoutineView,
  routineState,
  VERDICTS,
  type Verdict,
  weekOf,
} from "../../view/routines.ts";
import { machineFlag, onMachine, UsageError } from "../commands.ts";
import { type Env, sessionName } from "../paths.ts";
import { shownRecord } from "../units.ts";
import { parseLines } from "./check.ts";
import { type CorrectionTarget, correct, undo } from "./corrections.ts";
import {
  atHead,
  ensureRepo,
  MEMORY,
  parseSandbox,
  readRoutineAtHead,
  readSandbox,
  repoDir,
  routineDir,
  SANDBOX_FILE,
  stagedRoutineError,
} from "./files.ts";
import { commitStaged, git, withRepo } from "./git.ts";
import { type AgentChoice, createWithKeeper, talkToKeeper } from "./keeper.ts";
import { ownOutbox, parseRequest, writeRequest } from "./outbox.ts";
import { rehearsalText, rehearse } from "./rehearse.ts";
import { SEAMS } from "./seams.ts";
import {
  addEvents,
  addInbox,
  addLog,
  CHECKS,
  dropTaken,
  LOG,
  readChanges,
  readLines,
  readRoutineRecord,
  readRuns,
  takeInbox,
  withLock,
  writeRoutineRecord,
} from "./store.ts";
import {
  type Machine,
  routineContext,
  routineNames,
  tick,
  tickRoutine,
} from "./tick.ts";
import { webhookCommand } from "./webhook.ts";

export const USAGE = `Usage:
  ama routine create NAME [--no-sandbox] [--profile P] [--model M]
                     [--effort E] [--format json]
      Makes the routine's folder in the machine's repo, off, and starts its
      keeper there: an agent with the ID NAME-keeper, which builds the
      routine with Robert (ama skill keeper). With --no-sandbox, it commits
      the routine's entry "sandbox: off" in SANDBOX.yaml first. The keeper
      runs on the profile P, by default claude.
  ama routine keeper NAME [--profile P] [--model M] [--effort E]
                     [--format json] [LINE...]
      Resumes the routine's keeper, as "Talk to it" does, and prompts it
      with LINE. A missing keeper starts, and without LINE gets its first
      prompt, as from create. It refuses while a run is open. While the
      keeper is open, the routine starts no run by itself, and tells
      Robert so.
  ama routine list [--json]
      Lists the routines of this machine's repo, one line each: the state,
      the trial, the next check, the open run, and the waiting events.
      With --json, prints each routine as ama routine show does, one per line.
  ama routine show NAME
      Prints the routine as JSON: its settings, its sandbox entry, ama's
      record, its newest checks, runs, and log book entries, its memory.md,
      and its script changes.
  ama routine pause NAME [--until TIME]
      Pauses the routine, for good or until TIME, in ms since 1970 or as a
      date. It still checks and keeps the events, but asks no model and
      starts no run (P9).
  ama routine resume NAME [--skip]
      Turns a routine on, on trial, or resumes a paused one. With --skip,
      the events that the pause kept, and those in the inbox, are dropped
      instead of caught up. A routine turns on only when its ROUTINE.md is
      a file that parses and names its limits. ama then commits its folder.
  ama routine run NAME
      Starts a run at once, past a pause, the batch, and the limits, with
      the events that wait. While a run is open, its event waits as any
      other: for that run's end, the batch, the limits, and a pause's end.
  ama routine trial NAME on|off
      Puts a routine that is on on trial, or takes it off (D26). On trial,
      quiet runs show in the log book, and every outside action asks first.
  ama routine read NAME [--until TIME]
      Marks the routine's log book read up to TIME, or up to now: a newer
      result is new on the pages.
  ama routine log NAME [--lines N]
      Prints the routine's log book, newest last.
  ama routine event NAME
      Puts the JSON lines on stdin into the routine's inbox, each as it
      comes, as the watch script prints them: one object per line, each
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
  ama routine rehearse NAME [--format json]
      Runs the gate as the tick would on one check now, the events of the
      last two weeks, and the test events of test-events.jsonl, and prints
      the funnel, the events that would wake a run, the test events that
      the gate gets wrong, and the cost per week. It starts no run and
      changes no record. It runs the working folder's watch script.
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
      as commit does, a ROUTINE.md that the tick would not take.
  ama routine tick
      Does what is due for each routine that is on, and ends. A timer runs
      it each minute. It reads ROUTINE.md and SANDBOX.yaml of the last
      commit, and runs watch and listen from a copy of that commit's
      scripts in ama's state folder, where ./state holds the scripts' own
      notes and $AMA_ROUTINE_FOLDER names the routine's working folder.
      It prints a routine's problem when it starts and when it ends, and
      exits with 1 only when one started.
  ama routine done quiet|done|needs-you|failed [LINE...]
      For a run only: ends the run with its verdict and its one line, which
      done, needs-you, and failed need. The tick takes it within a minute,
      and closes the run's agent at its turn's end, except for needs-you.
  ama routine tell KEY TEXT...
      For a run only: tells Robert TEXT, once per KEY and routine: at once,
      or in the day's digest when ROUTINE.md says tell: digest HH:MM. KEY is
      1 to 100 letters, digits, and . _ : -. The tick sends it within a minute.

Each command acts on the session of --session, or else of $AMA_SESSION, or
else on the session "default", and on the machine's repo of routines,
$AMA_ROUTINES_DIR or ~/projects/ai/routines/SESSION. With --machine LABEL,
the command runs on that machine of this machine's config.yaml over SSH.
Exit codes: 0 done; 1 refused or failed; 2 bad arguments; 255 SSH failed.`;

type Values = Record<string, string | boolean | undefined>;
type Command = (
  m: Machine,
  values: Values,
  positionals: string[],
  env: Env,
) => Promise<number>;

const OPTIONS = {
  session: { type: "string" },
  json: { type: "boolean" },
  until: { type: "string" },
  skip: { type: "boolean" },
  lines: { type: "string" },
  message: { type: "string", short: "m" },
  sandbox: { type: "boolean" },
  learned: { type: "boolean" },
  to: { type: "string" },
  "no-sandbox": { type: "boolean" },
  profile: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  format: { type: "string" },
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
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
    if (!command && name !== "done")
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
    // A run's done needs no repo: it finds its outbox from its own agent.
    if (!command) return await done(parsed.positionals, env);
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
    const sandbox = !values["no-sandbox"];
    const keeper = await createWithKeeper(
      routineContext(m, name),
      sandbox,
      agentChoice(values),
    );
    if (json) console.log(JSON.stringify({ name, folder, sandbox, keeper }));
    else
      console.log(
        `${name}: made in ${folder}${sandbox ? "" : ", outside the sandbox"}; its keeper ${keeper} starts`,
      );
    return 0;
  },

  async keeper(m, values, positionals) {
    const [name = "", ...words] = positionals;
    oneName(m, [name]);
    const json = jsonFormat(values);
    const ctx = routineContext(m, name);
    const text = words.join(" ").trim() || null;
    // A keeper that edits while a run is open would hand its changes to
    // that run (commitRun); the lock keeps a run from starting meanwhile.
    // It also holds the tick, which takes routines one at a time, while the
    // keeper's program starts, up to two minutes.
    const keeper = await withLock(ctx.state, async () => {
      const open = (await readRoutineRecord(ctx.state))?.openRun ?? null;
      if (open !== null)
        throw new Error(
          `run ${open} of ${name} is open: talk to the keeper after its end`,
        );
      return talkToKeeper(ctx, text, agentChoice(values));
    });
    console.log(
      json ? JSON.stringify({ name, keeper }) : `${name}: ${keeper} got it`,
    );
    return 0;
  },

  async list(m, values) {
    const now = Date.now();
    const { names, refused } = await routineNames(m);
    for (const error of refused) console.error(`ama routine list: ${error}`);
    for (const name of names) {
      const view = await routineView(m, name, now);
      if (values.json) {
        console.log(JSON.stringify(view));
        continue;
      }
      const r = view.record;
      const parts = [
        view.name.padEnd(24),
        view.state.padEnd(8),
        r?.trial ? "trial" : "",
        r?.nextCheck ? `next ${new Date(r.nextCheck).toLocaleString()}` : "",
        r?.openRun ? `run ${r.openRun} open` : "",
        r?.waiting.length ? `${r.waiting.length} waiting` : "",
        view.error ?? "",
      ];
      console.log(parts.filter(Boolean).join("  "));
    }
    return 0;
  },

  async show(m, _values, positionals) {
    const name = oneName(m, positionals);
    console.log(
      JSON.stringify(await routineView(m, name, Date.now()), null, 1),
    );
    return 0;
  },

  async pause(m, values, positionals) {
    const name = oneName(m, positionals);
    const until =
      values.until === undefined ? null : timeOf(String(values.until));
    return change(m, name, "pause", (record, now) => {
      record.paused = { since: now, until };
      return `Paused ${until === null ? "for good" : `until ${new Date(until).toISOString()}`}.`;
    });
  },

  async resume(m, values, positionals) {
    const name = oneName(m, positionals);
    const ctx = routineContext(m, name);
    const record = await readRoutineRecord(ctx.state);
    if (!record) return turnOn(m, name);
    return change(m, name, "resume", async (r, now) => {
      if (!r.paused) throw new Error(`${name} is not paused`);
      r.paused = null;
      if (!values.skip)
        return "Resumed, and catches up on the events that the pause kept.";
      const dropped = [...r.pending, ...r.waiting].map((e) => ({
        ...e,
        at: now,
        fate: { kind: "dropped" as const, reason: "skipped after the pause" },
      }));
      r.pending = [];
      r.waiting = [];
      await addEvents(ctx.state, dropped);
      // The inbox's events have not passed the gate, so they leave no event line.
      const inbox = await takeInbox(ctx.state);
      await dropTaken(ctx.state);
      return `Resumed, and dropped the ${dropped.length + inbox.length} events that the pause kept.`;
    });
  },

  async run(m, _values, positionals, env) {
    const name = oneName(m, positionals);
    if (!(await readRoutineRecord(routineContext(m, name).state)))
      throw new Error(
        `${name} is off: turn it on with ama routine resume ${name}`,
      );
    const at = new Date().toISOString();
    await tickRoutine(m, name, undefined, {
      id: `run-${at}`,
      title: "Robert started this run",
      by: env.AMA_AGENT ?? "robert",
    });
    const record = await readRoutineRecord(routineContext(m, name).state);
    console.log(`${name}: run ${record?.openRun ?? "none"} is open`);
    return 0;
  },

  async trial(m, _values, positionals) {
    const [given, mode, ...extra] = positionals;
    if (mode !== "on" && mode !== "off")
      throw new UsageError("give on or off after the routine's name");
    const name = oneName(m, [given ?? "", ...extra]);
    return change(m, name, `trial-${mode}`, (record, now) => {
      if (mode === "off") record.trial = null;
      else record.trial ??= { since: now };
      return mode === "on"
        ? "On trial: quiet runs show in the log book, and every outside action asks first."
        : "Off trial.";
    });
  },
  async read(m, values, positionals) {
    const name = oneName(m, positionals);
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
    const name = oneName(m, positionals);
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
    const name = oneName(m, positionals);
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
    const name = oneName(m, positionals);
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

  async rehearse(m, values, positionals) {
    const name = oneName(m, positionals);
    const json = jsonFormat(values);
    const result = await rehearse(routineContext(m, name), SEAMS);
    console.log(json ? JSON.stringify(result) : rehearsalText(result));
    return 0;
  },

  async correct(m, values, positionals) {
    const [name = "", runText = "", ...words] = positionals;
    oneName(m, [name]);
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
    const target: CorrectionTarget =
      to === "run" ? { to } : { to, choice: agentChoice(values) };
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
    oneName(m, [name]);
    if (!/^[0-9a-f]{4,40}$/.test(commit))
      throw new UsageError("give the commit to undo");
    if (extra.length > 0) throw new UsageError(`unexpected "${extra[0]}"`);
    const json = jsonFormat(values);
    const done = await undo(routineContext(m, name), commit);
    console.log(
      json
        ? JSON.stringify({ name, undone: commit, ...done })
        : `${name}: undid ${commit} in ${done.commit}`,
    );
    return 0;
  },

  async tick(m) {
    // The tick printed each problem that started; one that lasts is no new failure.
    const started = await tick(m);
    return started.length > 0 ? 1 : 0;
  },

  async tell(_m, _values, positionals, env) {
    const [key, ...words] = positionals;
    let request: ReturnType<typeof parseRequest>;
    try {
      request = parseRequest({
        kind: "tell",
        at: Date.now(),
        key,
        text: words.join(" "),
      });
    } catch (err) {
      throw new UsageError(errorMessage(err));
    }
    await writeRequest(ownOutbox(env), request);
    console.log(
      "ama takes it within a minute, once for this key: to Robert at once, or into the day's digest under tell: digest.",
    );
    return 0;
  },
};

/** `ama routine done`: a run's verdict, as a request in its outbox (P26). */
async function done(positionals: string[], env: Env): Promise<number> {
  const [verdict, ...words] = positionals;
  if (!VERDICTS.includes(verdict as Verdict) || verdict === "unknown")
    throw new UsageError("give the verdict quiet, done, needs-you, or failed");
  const line = words.join(" ").trim() || null;
  if (verdict !== "quiet" && line === null)
    throw new UsageError(`the verdict ${verdict} needs its one line`);
  await writeRequest(ownOutbox(env), {
    kind: "done",
    at: Date.now(),
    verdict: verdict as Exclude<Verdict, "unknown">,
    line,
  });
  console.log(
    verdict === "needs-you"
      ? "ama takes the verdict within a minute and tells Robert. End your turn now, and wait for his answer."
      : "ama takes the verdict within a minute, and closes you at your turn's end. End your turn now.",
  );
  return 0;
}

/** The one routine that the positionals name, which must have its folder. */
function oneName(m: Machine, positionals: string[]): string {
  const [name, ...extra] = positionals;
  if (name === undefined) throw new UsageError("give the routine's name");
  if (extra.length > 0) throw new UsageError(`unexpected "${extra[0]}"`);
  if (!existsSync(routineDir(m.repo, name)))
    throw new Error(`no routine ${name} in ${m.repo}`);
  return name;
}

/** Changes the record of a routine that is on, under its lock, with the log book's entry of Robert's action. */
async function change(
  m: Machine,
  name: string,
  action: "pause" | "resume" | "trial-on" | "trial-off",
  edit: (record: RoutineRecord, now: number) => string | Promise<string>,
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
    console.log(`${name}: ${text}`);
    return 0;
  });
}

/**
 * Turns a routine on, on trial (D26): only when its file parses and names
 * its limits (D27). ama commits its folder as it is, so that a run's
 * changes stand apart.
 */
async function turnOn(m: Machine, name: string): Promise<number> {
  const ctx = routineContext(m, name);
  await ensureRepo(m.repo, m.env);
  await commitChecked(m, name, [name], `Turn ${name} on`).catch((err) => {
    throw new Error(`${name} does not turn on: ${errorMessage(err)}`);
  });
  const read = await readRoutineAtHead(m.repo, name, m.env);
  return withLock(ctx.state, async () => {
    if (await readRoutineRecord(ctx.state)) throw new Error(`${name} is on`);
    const now = Date.now();
    const runs = await readRuns(ctx.state, 1);
    const record: RoutineRecord = {
      name,
      createdAt: now,
      trial: { since: now },
      paused: null,
      nextCheck: read.settings?.every === null ? null : now,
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
    const text = `Turned ${name} on, on trial.`;
    await addLog(ctx.state, [
      { at: now, routine: name, kind: "you", action: "on", text },
    ]);
    console.log(`${name}: ${text}`);
    return 0;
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

/** A routine as a machine prints it, for the pages and `show`. */
export async function routineView(
  m: Machine,
  name: string,
  now: number,
): Promise<RoutineView> {
  const ctx = routineContext(m, name);
  const [read, sandbox, changed, record, checks, runs, log, memory, changes] =
    await Promise.all([
      readRoutineAtHead(m.repo, name, m.env),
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
      readRuns(ctx.state, 20),
      readLines<LogEntry>(ctx.state, LOG, 200),
      // As of the last commit, as the tick and the runs see it (P27).
      atHead(m.repo, join(name, MEMORY), m.env),
      readChanges(ctx.state),
    ]);
  const open = runs.find((r) => r.n === record?.openRun);
  return {
    name,
    machine: m.session,
    folder: ctx.folder,
    state: routineState(
      record,
      read.settings,
      now,
      open?.verdict ?? null,
      changes.filter((c) => c.state === "asks").length,
    ),
    settings: read.settings,
    // Each entry is "XY path".
    changed: changed
      .split("\0")
      .filter(Boolean)
      .map((e) => e.slice(3)),
    error: read.error ?? sandbox.error,
    sandbox: sandbox.sandbox,
    record,
    checks,
    runs,
    log,
    memory,
    changes,
  };
}

/** A log book entry as one line of text. */
export function logText(entry: LogEntry): string {
  const at = new Date(entry.at).toISOString().slice(0, 16).replace("T", " ");
  const what = (() => {
    switch (entry.kind) {
      case "run":
        return `run ${entry.run} ${entry.verdict}${entry.line ? `: ${entry.line}` : ""}`;
      case "you":
        return `you: ${entry.text}`;
      case "told":
        return `told Robert (${entry.why}): ${entry.text}`;
      case "broken":
        return `broken: ${entry.reason}`;
      case "works":
        return `works again after ${entry.failures} failed checks`;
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
  })();
  return `${at}  ${what}`;
}

/** Whether --format asks for JSON, for a page that reads the result. */
function jsonFormat(values: Values): boolean {
  if (values.format === undefined || values.format === "text") return false;
  if (values.format === "json") return true;
  throw new UsageError("--format is json or text");
}

/** How an agent that a routine's command starts runs: the profile claude by default. */
function agentChoice(values: Values): AgentChoice {
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    profile: text(values.profile) ?? "claude",
    model: text(values.model),
    effort: text(values.effort),
  };
}

/** A time in ms since 1970 or as a date. */
function timeOf(value: string): number {
  const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(time)) throw new UsageError(`no time ${value}`);
  return time;
}
