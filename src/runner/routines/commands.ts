// `ama routine …`: the machine commands of routines (ROUTINES.org). Robert's
// own actions (pause, resume, run, event) write the record under the
// routine's lock. A run's own command (done) only writes a request into the
// run's outbox, which the tick takes (P26). `tick` is what the timer runs
// each minute.

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { errorMessage } from "../../shared/errors.ts";
import {
  dayOf,
  type LogEntry,
  missingLimits,
  type RoutineRecord,
  type RoutineView,
  routineState,
  VERDICTS,
  type Verdict,
  weekOf,
} from "../../view/routines.ts";
import { machineFlag, onMachine, UsageError } from "../commands.ts";
import { type Env, sessionName } from "../paths.ts";
import { parseLines } from "./check.ts";
import {
  ensureRepo,
  listRoutines,
  readRoutine,
  readSandbox,
  repoDir,
  routineDir,
} from "./files.ts";
import { git } from "./git.ts";
import { ownOutbox, parseRequest, writeRequest } from "./outbox.ts";
import {
  addEvents,
  addLines,
  addLog,
  CHECKS,
  INBOX,
  LOG,
  readLines,
  readRoutineRecord,
  readRuns,
  withLock,
  writeRoutineRecord,
} from "./store.ts";
import { type Machine, routineContext, tick, tickRoutine } from "./tick.ts";

export const USAGE = `Usage:
  ama routine list [--json]
      Lists the routines of this machine's repo, one line each: the state,
      the trial, the next check, the open run, and the waiting events.
      With --json, prints each routine as ama routine show does, one per line.
  ama routine show NAME
      Prints the routine as JSON: its settings, its sandbox entry, ama's
      record, and its newest checks, runs, and log book entries.
  ama routine pause NAME [--until TIME]
      Pauses the routine, for good or until TIME, in ms since 1970 or as a
      date. It still checks and keeps the events, but asks no model and
      starts no run (P9).
  ama routine resume NAME [--skip]
      Turns a routine on, on trial, or resumes a paused one. With --skip,
      the events that the pause kept are dropped instead of caught up. A
      routine turns on only when its ROUTINE.md parses and names its limits.
  ama routine run NAME
      Starts a run at once, past a pause, the batch, and the limits, with
      the events that wait. While a run is open, it waits for that run's end.
  ama routine log NAME [--lines N]
      Prints the routine's log book, newest last.
  ama routine event NAME
      Puts the JSON lines on stdin into the routine's inbox, each as it
      comes, as the watch script prints them: one object per line, each
      with an id. It refuses another line, and exits with 1 then. The next
      tick takes them through the gate.
  ama routine tick
      Does what is due for each routine that is on, and ends. A timer runs
      it each minute.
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
  try {
    const { machine, args: given } = machineFlag(rest);
    if (machine !== null)
      return await onMachine(machine, ["routine", name, ...given], env);
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
    if (!command) throw new UsageError(`no command routine ${name}`);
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
  async list(m, values) {
    const now = Date.now();
    for (const name of await listRoutines(m.repo)) {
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
      return `Resumed, and dropped the ${dropped.length} events that the pause kept.`;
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
      await withLock(ctx.state, () => addLines(ctx.state, INBOX, lines));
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

  async tick(m) {
    const problems = await tick(m);
    for (const problem of problems) console.error(problem);
    return problems.length > 0 ? 1 : 0;
  },

  async done(_m, _values, positionals, env) {
    const [verdict, ...words] = positionals;
    if (!VERDICTS.includes(verdict as Verdict) || verdict === "unknown")
      throw new UsageError(
        "give the verdict quiet, done, needs-you, or failed",
      );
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
  action: "pause" | "resume",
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
  const read = await readRoutine(ctx.folder);
  if (!read.settings)
    throw new Error(`${name} does not turn on: ${read.error}`);
  const missing = missingLimits(read.settings);
  if (missing.length > 0)
    throw new Error(
      `${name} does not turn on: its ROUTINE.md names no ${missing.join(", ")}`,
    );
  await ensureRepo(m.repo, m.env);
  await git(m.repo, ["add", "-A", "--", name], m.env);
  const staged = await git(
    m.repo,
    ["diff", "--cached", "--name-only", "--", name],
    m.env,
  );
  if (staged.trim()) {
    await git(
      m.repo,
      ["commit", "--quiet", "-m", `Turn ${name} on`, "--", name],
      m.env,
    );
  }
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
      openRun: null,
      runs: runs.at(-1)?.n ?? 0,
      keeper: null,
      use: { day: dayOf(now), runs: 0, week: weekOf(now), dollars: 0 },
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

/** A routine as a machine prints it, for the pages and `show`. */
export async function routineView(
  m: Machine,
  name: string,
  now: number,
): Promise<RoutineView> {
  const ctx = routineContext(m, name);
  const [read, sandbox, record, checks, runs, log] = await Promise.all([
    readRoutine(ctx.folder),
    readSandbox(m.repo, name),
    readRoutineRecord(ctx.state),
    readLines<RoutineView["checks"][number]>(ctx.state, CHECKS, 200),
    readRuns(ctx.state, 20),
    readLines<LogEntry>(ctx.state, LOG, 200),
  ]);
  const open = runs.find((r) => r.n === record?.openRun);
  return {
    name,
    machine: m.session,
    folder: ctx.folder,
    state: routineState(record, read.settings, now, open?.verdict ?? null),
    settings: read.settings,
    error: read.error ?? sandbox.error,
    sandbox: sandbox.sandbox,
    record,
    checks,
    runs,
    log,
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

/** A time in ms since 1970 or as a date. */
function timeOf(value: string): number {
  const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(time)) throw new UsageError(`no time ${value}`);
  return time;
}
