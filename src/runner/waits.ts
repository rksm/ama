// Agent waits (BRIEF.org, "Agent waits"): `ama wait`, the waits'
// files, and their part of the machine's routine tick.
//
// An agent sets a wait on itself, never on another agent: `ama wait` takes
// the agent from $AMA_AGENT, and refuses a routine's run and an agent under
// a guard, since the tick runs a wait's check outside every sandbox. Each
// wait is one file, waits/<id>.json in the session's folder, so the tick,
// `ama wait cancel`, and the watch (watch.ts, which shows them with their
// agents' records) need nothing but the folder. A change of a file that
// exists takes the folder's lock, so a cancel and the tick's fire cannot
// cross.
//
// Each pass of the tick (tickWaits), a wait whose deadline came fires; else
// its check runs when it is due, in the agent's folder, for 60 s at most: exit 0
// fires the wait, exit 1 checks again after `every`, and any other end
// fires it with the error (S18). Firing writes why into the file, then
// prompts the agent, after a resume when it is closed, and then removes the
// file. One agent's waits go one after another, so that two never resume
// it at once. The tick makes a pass at its start each minute, and then one
// each second until the next minute's tick while the session has waits
// (tickWaitsToMinute), so a deadline and a check's pace keep their second.
//
// Each try of a prompt has its own request ID, which the file keeps
// (`sent`) before the prompt goes out. A crash between the prompt and the
// removal makes the next tick send the prompt again under the same ID: the
// runner answers a repeat of the last ten minutes without a second prompt,
// and the tick sends a new try after that. A refusal of the runner, such as
// a harness that failed to take the prompt, makes the next tick send a new
// try too. So a crash costs at worst a second prompt, never a lost wake: an
// agent that waits for a wake that never comes waits for good, while a
// second prompt only tells it again. Once the runner took the prompt, its
// queue holds it as any other prompt.

import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { errorMessage } from "../shared/errors.ts";
import { randomId } from "../shared/ids.ts";
import {
  type AgentPolicy,
  checkWaitPolicy,
  violatingWaits,
} from "../view/policy.ts";
import {
  byText,
  DEFAULT_EVERY,
  everyText,
  firedPrompt,
  parseBy,
  parseDuration,
  type Wait,
  waitLine,
} from "../view/waits.ts";
import { CODEX_ASKS_NOTHING } from "./codex.ts";
import { machineFlag, onMachine, send, UsageError } from "./commands.ts";
import {
  agentFolder,
  type Env,
  isName,
  sessionName,
  sessionPaths,
  sessionsDir,
} from "./paths.ts";
import {
  type AgentRecord,
  isObject,
  readRecord,
  writeWhole,
} from "./record.ts";
import { amaCommand } from "./routines/runs.ts";
import { withLock } from "./routines/store.ts";
import { say } from "./routines/tick.ts";
import { shownRecord, type TickStatus, tickStatus } from "./units.ts";

/** A wait as its file holds it, with what only the tick reads. */
export interface StoredWait extends Wait {
  /** The PATH of the agent that set it, which its check runs with. */
  path: string | null;
  /** When the check runs next. */
  nextCheck: number;
  /** The time and so the ID of the last try of its prompt, while its outcome is open; else null. */
  sent: number | null;
}

/** How long a check may run (S18), as a trigger script. */
export const CHECK_MS = 60_000;
/** How much of a check's output the prompt gives. */
const OUTPUT_KEPT = 2000;
/** How long the runner keeps a request's answer for a repeat (runner.ts), less a minute. */
const REPEAT_MS = 9 * 60_000;

/** The folder of the session's waits. */
export function waitsDir(session: string, env: Env): string {
  return join(sessionsDir(env), session, "waits");
}

/** The session's waits, oldest first. A file that is no wait is left out. */
export async function readWaits(
  session: string,
  env: Env,
): Promise<StoredWait[]> {
  const dir = waitsDir(session, env);
  const waits: StoredWait[] = [];
  for (const name of await readdir(dir).catch(() => [])) {
    if (!name.endsWith(".json")) continue;
    const data = await Bun.file(join(dir, name))
      .json()
      .catch(() => null);
    if (isWait(data) && `${data.id}.json` === name) waits.push(data);
  }
  return waits.sort((a, b) => a.setAt - b.setAt || a.id.localeCompare(b.id));
}

/**
 * A wait as the watch and the dashboard show it: without the agent's PATH,
 * and without the times of its checks, which would make each check a change.
 */
export function shownWait({
  path: _,
  nextCheck: __,
  sent: ___,
  ...wait
}: StoredWait): Wait {
  return wait;
}

function isWait(v: unknown): v is StoredWait {
  if (!isObject(v)) return false;
  const time = (x: unknown) => Number.isInteger(x);
  const text = (x: unknown) => typeof x === "string";
  const fired = v.fired;
  return (
    text(v.id) &&
    isName(v.id as string) &&
    text(v.agent) &&
    isName(v.agent as string) &&
    time(v.setAt) &&
    time(v.by) &&
    (v.check === null || text(v.check)) &&
    time(v.every) &&
    text(v.prompt) &&
    time(v.nextCheck) &&
    (fired === null ||
      (isObject(fired) && time(fired.at) && text(fired.why))) &&
    (v.error === null || text(v.error)) &&
    (v.path === null || text(v.path)) &&
    (v.sent === null || time(v.sent))
  );
}

/**
 * Changes the wait with the ID under the folder's lock, and returns it as
 * written, or null when it is gone, as after a cancel. `change` returns
 * null to remove it.
 */
async function changeWait(
  session: string,
  env: Env,
  id: string,
  change: (wait: StoredWait) => StoredWait | null,
): Promise<StoredWait | null> {
  const dir = waitsDir(session, env);
  return withLock(dir, async () => {
    const file = join(dir, `${id}.json`);
    const data = await Bun.file(file)
      .json()
      .catch(() => null);
    if (!isWait(data)) return null;
    const next = change(data);
    if (next) await writeWhole(file, next);
    else await rm(file, { force: true });
    return next;
  });
}

// ---------------------------------------------------------------------------
// ama wait

export const USAGE = `Usage:
  ama wait --by TIME|DURATION [--check CMD] [--every DURATION] PROMPT...
      Sets a wait on the agent that runs it, by $AMA_AGENT. When the wait
      fires, ama prompts the agent with PROMPT, why the wait fired, and when
      the agent set it: into its queue while it works, and after a resume
      while it is closed. Use a wait instead of a loop that polls or
      sleeps: end your turn, and the prompt comes.
      --by is the deadline, in this machine's time zone: a time today, such
      as 18:00, a date and time, such as 2026-12-12 18:00, or a duration
      from now, such as 90m, 2h, or 1h30m. At the deadline the wait fires,
      also when the machine was off then and its tick comes later.
      --check runs CMD with sh in the agent's folder, with the agent's PATH,
      every DURATION (2m by default, 1s at least), for 60 s at most. Exit 0
      fires the wait, with the end of CMD's output. Exit 1 means not yet.
      Any other exit, or a timeout, fires the wait at once with the error.
      A check costs no turn, however often it runs, but each fire costs the
      agent one: make CMD pass only when there is work to do, such as when
      CI failed or finished, not whenever its state changed. --by is the
      latest time to look anyway, not a pace.
      Without --check, the wait is a reminder that fires at --by.
      A run of a routine, an agent under a guard, and a Codex agent in a
      mode with a sandbox cannot set a wait, since its check runs outside
      every sandbox. Setting a wait also fails when this machine's tick
      timer (ama-routine-tick.timer) is missing or inactive. An agent may
      have several waits, and keeps them when it closes, except at a
      close-and-cleanup and at a close that removes its folder, as of a
      scratch agent. It prints the wait's ID.
  ama wait list [--all] [--json]
      Lists the waits of the agent that runs it, or with --all or outside
      an agent all waits of the session.
  ama wait cancel ID... | --agent ID [--if-closed]
      Cancels the waits, or all waits of the agent. With --if-closed, it
      cancels none and fails unless the agent closed on request, and when
      one of its waits fired, since the tick then resumes the agent: a
      close that removes the agent's folder asks so.

This machine's routine tick runs the waits: each minute, and each second
while the session has waits, so a wait set while the session had none gets
its first look at the next minute's tick. A wait is set in
$AMA_SESSION; list and cancel act on the session of --session, or else of
$AMA_SESSION, or else on the session "default". With --machine LABEL, list
and cancel run on that machine of this machine's config.yaml, over SSH.
Exit codes: 0 done; 1 refused or failed; 2 bad arguments.`;

const OPTIONS = {
  by: { type: "string" },
  check: { type: "string" },
  every: { type: "string" },
  all: { type: "boolean" },
  json: { type: "boolean" },
  agent: { type: "string" },
  "if-closed": { type: "boolean" },
  session: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

/** Runs `ama wait …`. Returns the exit code. */
export async function waitCommand(
  args: string[],
  env: Env,
  checkTick?: () => Promise<TickStatus | null>,
): Promise<number> {
  try {
    const { machine, args: given } = machineFlag(args);
    const [first] = given;
    const sub = first === "list" || first === "cancel" ? first : null;
    if (machine !== null) {
      if (!sub) throw new UsageError("--machine takes list and cancel only");
      return await onMachine(machine, ["wait", ...given], env);
    }
    let parsed: ReturnType<
      typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>
    >;
    try {
      parsed = parseArgs({
        args: sub ? given.slice(1) : given,
        options: OPTIONS,
        allowPositionals: true,
      });
    } catch (err) {
      throw new UsageError(errorMessage(err));
    }
    const { values, positionals } = parsed;
    if (values.help || given.length === 0) {
      console.log(USAGE);
      return given.length === 0 ? 2 : 0;
    }
    const session = sessionName(values.session, env);
    const flags = (allowed: string[]) => {
      const other = Object.keys(values).find(
        (key) => key !== "session" && !allowed.includes(key),
      );
      if (other) throw new UsageError(`${sub ?? "a wait"} takes no --${other}`);
    };
    if (sub === "list") {
      flags(["all", "json"]);
      if (positionals.length > 0)
        throw new UsageError(`list takes no ${JSON.stringify(positionals[0])}`);
      return await listCommand(session, values, env);
    }
    if (sub === "cancel") {
      flags(["agent", "if-closed"]);
      return await cancelCommand(session, values, positionals, env);
    }
    flags(["by", "check", "every", "json"]);
    if (values.session !== undefined)
      throw new UsageError(
        "a wait is for the agent that sets it, in $AMA_SESSION: give no --session",
      );
    return await setCommand(session, values, positionals, env, checkTick);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`ama: ${err.message}\nRun ama wait --help for the usage.`);
      return 2;
    }
    console.error(`ama wait: ${errorMessage(err)}`);
    return 1;
  }
}

type Values = {
  by?: string;
  check?: string;
  every?: string;
  all?: boolean;
  json?: boolean;
  agent?: string;
  "if-closed"?: boolean;
};

async function setCommand(
  session: string,
  values: Values,
  positionals: string[],
  env: Env,
  checkTick?: () => Promise<TickStatus | null>,
): Promise<number> {
  const prompt = positionals.join(" ").trim();
  if (!prompt) throw new UsageError("give the prompt");
  if (values.by === undefined) throw new UsageError("--by is required");
  const now = Date.now();
  let by: number;
  try {
    by = parseBy(values.by, now);
  } catch (err) {
    throw new UsageError(errorMessage(err));
  }
  let every = DEFAULT_EVERY;
  if (values.every !== undefined) {
    if (values.check === undefined)
      throw new UsageError("--every needs --check");
    // parseDuration takes whole seconds, so 1s is the shortest: the pace of
    // the tick's passes.
    const given = parseDuration(values.every);
    if (given === null)
      throw new UsageError(
        `--every takes a duration, such as 10s or 5m, not ${JSON.stringify(values.every)}`,
      );
    every = given;
  }
  const check = values.check?.trim() || null;
  if (values.check !== undefined && !check)
    throw new UsageError("--check needs a command");

  const agent = env.AMA_AGENT;
  if (!agent)
    throw new Error(
      "a wait is for the agent that sets it, and $AMA_AGENT names no agent here",
    );
  const refusal = setRefusal(
    await readRecord(agentFolder(session, agent, env)),
    agent,
    session,
    env,
  );
  if (refusal) throw new Error(refusal);
  if (checkTick || !session.startsWith("ama-test-")) {
    const timer = await (checkTick ? checkTick() : tickStatus(env));
    if (!timer) {
      throw new Error(
        "this machine has no tick timer (ama-routine-tick.timer), so a wait would never fire. Enable services.all-my-agents.agents.enable (or enable / routines.enable) in home-manager; see docs/deploying.md",
      );
    }
    if (!timer.active) {
      const unit = timer.unit.replace(/\.service$/, ".timer");
      throw new Error(
        `this machine's tick timer (${unit}) is inactive, so a wait would never fire. Start it before setting a wait`,
      );
    }
  }

  const dir = waitsDir(session, env);
  const wait: StoredWait = {
    id: "",
    agent,
    setAt: now,
    by,
    check,
    every,
    prompt,
    // The first check runs at the tick's next pass.
    nextCheck: now,
    fired: null,
    error: null,
    path: env.PATH ?? null,
    sent: null,
  };
  await withLock(dir, async () => {
    const all = await readWaits(session, env);
    // Re-read the agent's record under the lock so concurrent waits and live
    // policy updates cannot race past maxWaits or minWaitInterval.
    const latest = await readRecord(agentFolder(session, agent, env));
    const decision = checkWaitPolicy({
      policy: latest?.policy,
      activeWaits: all.filter((w) => w.agent === agent && w.fired === null),
      check,
      every,
      by,
      now,
    });
    if (!decision.allowed) throw new Error(decision.reason);
    const taken = new Set(all.map((w) => w.id));
    do wait.id = randomId().slice(0, 6);
    while (taken.has(wait.id));
    await writeWhole(join(dir, `${wait.id}.json`), wait);
  });
  if (values.json) console.log(JSON.stringify(shownWait(wait)));
  else
    console.log(
      `Wait ${wait.id} set: it fires at ${byText(by, now)}${check ? `, or when its check passes, which runs every ${everyText(every)}` : ""}. Then ama prompts you with your text. ama wait cancel ${wait.id} cancels it.`,
    );
  return 0;
}

/** Why the agent cannot set a wait, or null when it can. */
function setRefusal(
  record: AgentRecord | null,
  agent: string,
  session: string,
  env: Env,
): string | null {
  if (!record) return `no agent ${agent} in the session ${session}`;
  if (record.closed) return `the agent ${agent} is closed`;
  if (record.routine || env.AMA_ROUTINE_OUTBOX)
    return "a run of a routine cannot set a wait: the tick runs a wait's check outside every sandbox. Use a once routine instead";
  if (record.guard)
    return "an agent in a sandbox or under a guard cannot set a wait: the tick runs a wait's check outside every sandbox";
  // Codex's other modes run commands in its sandbox (codex.ts).
  if (
    record.harness === "codex" &&
    record.permissionMode !== CODEX_ASKS_NOTHING
  )
    return `a Codex agent in a mode with a sandbox cannot set a wait: the tick runs a wait's check outside every sandbox. Only the mode ${CODEX_ASKS_NOTHING} can`;
  return null;
}

async function listCommand(
  session: string,
  values: Values,
  env: Env,
): Promise<number> {
  const own = !values.all && env.AMA_AGENT;
  const waits = (await readWaits(session, env))
    .filter((w) => !own || w.agent === own)
    .map(shownWait);
  if (values.json) {
    console.log(JSON.stringify(waits));
    return 0;
  }
  if (waits.length === 0) console.log("No waits.");
  const now = Date.now();
  for (const w of waits)
    console.log(
      `${w.id}  ${w.agent}  ${waitLine(w, now)}${w.check ? `\n        check every ${everyText(w.every)}: ${w.check}` : ""}${w.error ? `\n        its last prompt failed: ${w.error}` : ""}`,
    );
  return 0;
}

async function cancelCommand(
  session: string,
  values: Values,
  ids: string[],
  env: Env,
): Promise<number> {
  const { agent } = values;
  if ((agent === undefined) === (ids.length === 0))
    throw new UsageError("give the IDs of the waits, or --agent ID");
  if (values["if-closed"] && agent === undefined)
    throw new UsageError("--if-closed goes with --agent");
  if (agent !== undefined) {
    const gone = await cancelAgentWaits(
      session,
      env,
      agent,
      values["if-closed"],
    );
    for (const id of gone) console.log(`Cancelled wait ${id}.`);
    if (gone.length === 0) console.log(`${agent} has no waits.`);
    return 0;
  }
  let failed = false;
  for (const id of ids) {
    const gone = isName(id)
      ? await withLock(waitsDir(session, env), async () => {
          const file = join(waitsDir(session, env), `${id}.json`);
          if (!(await Bun.file(file).exists())) return false;
          await rm(file, { force: true });
          return true;
        })
      : false;
    if (gone) console.log(`Cancelled wait ${id}.`);
    else {
      console.error(`ama wait cancel: no wait ${id}`);
      failed = true;
    }
  }
  return failed ? 1 : 0;
}

/**
 * Removes all waits of the agent, under one lock, and returns their IDs:
 * for a close-and-cleanup, a close that removes the agent's folder, and a
 * forget.
 *
 * With `ifClosed`, for a close that removes the folder (S28), it throws
 * when the agent is not closed on request, or one of its waits fired, so that the removal
 * cannot cross a wait's resume: the tick marks a wait fired under the
 * same lock before it resumes the agent, and removes the wait only after
 * the runner wrote its record as open.
 */
export async function cancelAgentWaits(
  session: string,
  env: Env,
  agent: string,
  ifClosed = false,
): Promise<string[]> {
  const dir = waitsDir(session, env);
  const closed = async () => {
    // Only a close on request removes the folder; another keeps it for
    // the resume.
    if (
      ifClosed &&
      (await shownRecord(session, agent, env))?.closed?.by !== "request"
    )
      throw new Error(`the agent ${agent} is open, or closed not on request`);
  };
  // An agent without waits, as most, needs no lock.
  const any = (await readWaits(session, env)).some((w) => w.agent === agent);
  if (!any) {
    await closed();
    return [];
  }
  return withLock(dir, async () => {
    await closed();
    const gone = (await readWaits(session, env)).filter(
      (w) => w.agent === agent,
    );
    if (ifClosed && gone.some((w) => w.fired))
      throw new Error(
        `a wait of ${agent} fired, and the tick resumes the agent for it`,
      );
    for (const w of gone) await rm(join(dir, `${w.id}.json`), { force: true });
    return gone.map((w) => w.id);
  });
}

/**
 * Cancels any active (unfired) waits of `agent` that violate `policy`,
 * under the waits folder lock, and returns the cancelled wait IDs.
 */
export async function pruneViolatingWaits(
  session: string,
  agent: string,
  policy: AgentPolicy | null,
  env: Env,
): Promise<string[]> {
  if (!policy) return [];
  const dir = waitsDir(session, env);
  const current = (await readWaits(session, env)).filter(
    (w) => w.agent === agent && w.fired === null,
  );
  if (violatingWaits(current, policy).length === 0) return [];
  return withLock(dir, async () => {
    const fresh = (await readWaits(session, env)).filter(
      (w) => w.agent === agent && w.fired === null,
    );
    const ids = violatingWaits(fresh, policy);
    for (const id of ids) await rm(join(dir, `${id}.json`), { force: true });
    return ids;
  });
}

// ---------------------------------------------------------------------------
// The tick

/** What the tick does outside itself, which a test replaces. */
export interface WaitSeams {
  /** The agent's record as a reader shows it: closed also when its runner died. */
  record(session: string, agent: string, env: Env): Promise<AgentRecord | null>;
  resume(session: string, agent: string, env: Env): Promise<void>;
  /**
   * Puts the prompt into the agent's queue, under the request's ID and time.
   * Returns null when the runner took it, and the runner's refusal when it
   * did not; throws when the outcome is not known.
   */
  prompt(
    session: string,
    agent: string,
    env: Env,
    request: { id: string; at: number; text: string },
  ): Promise<string | null>;
  /** Runs the check in `cwd`. */
  check(
    command: string,
    cwd: string,
    env: Env,
  ): Promise<{ code: number | null; output: string; timedOut: boolean }>;
}

/** How long the tick waits for a runner's answer to a prompt. */
const PROMPT_MS = 30_000;

export const WAIT_SEAMS: WaitSeams = {
  // Called late, as each seam: the watch imports this module, and the
  // machine commands import the watch.
  record: (session, agent, env) => shownRecord(session, agent, env),
  async resume(session, agent, env) {
    await amaCommand({ session, env }, ["agent", "resume", agent]);
  },
  async prompt(session, agent, env, { id, at, text }) {
    // A runner that hangs must not hold up the tick; the socket's end
    // comes with the tick's.
    let timer: Timer | undefined;
    const answer = await Promise.race([
      send(sessionPaths(session, env), agent, {
        id,
        at,
        type: "prompt",
        text,
        mode: "queue",
        images: [],
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`the runner gave no answer in ${PROMPT_MS / 1000} s`),
            ),
          PROMPT_MS,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    const failed = `the prompt failed: ${String(answer.message ?? answer.error)}`;
    if (answer.ok) return null;
    // No runner answered, so its answer to an earlier try may stand.
    if (answer.error === "not_open") throw new Error(failed);
    return failed;
  },
  check: (command, cwd, env) => runWaitCheck(command, cwd, env),
};

/** How often the tick makes a pass over the waits within its minute. */
const PASS_MS = 1000;

/**
 * Runs the session's waits in a pass now, and then in a pass each second
 * while the session has waits that did not fire, until a second before
 * `until`, the next minute's tick, which starts no second tick while this
 * one runs. A pass runs after the one before it ended, so a slow check
 * holds back the others' passes, as it holds back the tick. Returns the
 * problems that started, as tickWaits.
 */
export async function tickWaitsToMinute(
  session: string,
  env: Env,
  until: number,
  seams: WaitSeams = WAIT_SEAMS,
): Promise<string[]> {
  const started = await tickWaits(session, env, seams);
  while (Date.now() + PASS_MS < until) {
    if ((await readWaits(session, env)).every((w) => w.fired)) break;
    // On the whole second, so a check every 5 s runs on its second.
    await Bun.sleep(PASS_MS - (Date.now() % PASS_MS));
    started.push(...(await tickWaits(session, env, seams, false)));
  }
  return started;
}

/**
 * Runs the session's waits once: fires those whose deadline came or whose
 * check ended other than with 1, and prompts their agents. Returns the
 * problems that started at this tick, which it printed: a prompt or a
 * resume that failed, and which the next tick tries again.
 *
 * The tick's first pass in a minute looks at every wait. A later pass
 * (`first` false) looks only at waits that are due and did not fire, so it
 * reads no record for the others, and tries a failed prompt again only at
 * the next minute, not each second.
 */
export async function tickWaits(
  session: string,
  env: Env,
  seams: WaitSeams = WAIT_SEAMS,
  first = true,
): Promise<string[]> {
  const now = Date.now();
  const agents = new Map<string, StoredWait[]>();
  for (const w of await readWaits(session, env)) {
    const due = now >= w.by || (w.check !== null && now >= w.nextCheck);
    if (first || (due && !w.fired))
      agents.set(w.agent, [...(agents.get(w.agent) ?? []), w]);
  }
  // One agent's waits go in turn; other agents' waits do not wait for them.
  const started = await Promise.all(
    [...agents.values()].map(async (own) => {
      const lines: string[] = [];
      for (const w of own) {
        // Cancelled while an earlier wait of its agent ran.
        if (
          !(await Bun.file(
            join(waitsDir(session, env), `${w.id}.json`),
          ).exists())
        )
          continue;
        const line = await tickWait(session, env, seams, w).catch((err) => {
          const line = `wait ${w.id} of ${w.agent}: ${errorMessage(err)}`;
          say(env, line, true);
          return line;
        });
        if (line !== null) lines.push(line);
      }
      return lines;
    }),
  );
  return started.flat();
}

/** Ticks one wait. Returns the problem that started, or null. */
async function tickWait(
  session: string,
  env: Env,
  seams: WaitSeams,
  first: StoredWait,
): Promise<string | null> {
  const name = `wait ${first.id} of ${first.agent}`;
  let record = await seams.record(session, first.agent, env);
  if (!record) {
    // A forget took the agent's folder: nothing is left to prompt.
    await changeWait(session, env, first.id, () => null);
    say(env, `${name}: its agent is gone, so the wait went`);
    return null;
  }
  let wait: StoredWait | null = first;
  if (!wait.fired) {
    const why = await whyFire(session, wait, record.cwd, env, seams);
    if (why === null) return null;
    // Another tick that ran at the same time may have fired it already.
    wait = await changeWait(session, env, wait.id, (w) =>
      w.fired ? w : { ...w, fired: { at: Date.now(), why } },
    );
    if (!wait) return null; // cancelled during its check
    say(env, `${name}: fired: ${why.split("\n")[0]}`);
    // The agent may have closed or opened during the check.
    record = await seams.record(session, wait.agent, env);
    if (!record) return null; // the next tick removes the wait
  }
  const fired = wait.fired as NonNullable<StoredWait["fired"]>;
  const { id } = wait;
  try {
    if (record.closed) {
      if (
        session.startsWith("ama-test-") &&
        record.harness !== "fake" &&
        env.AMA_TEST_REAL_HARNESS !== "1"
      )
        throw new Error(
          `the test session ${session} resumes only agents on the fake harness: set AMA_TEST_REAL_HARNESS=1 for a real one`,
        );
      // A cancel since the wait fired stops it before the resume.
      if (!(await changeWait(session, env, id, (w) => w))) return null;
      await seams.resume(session, wait.agent, env);
    }
    // A try within the runner's ten minutes repeats the last one (see the
    // head of this file); the file's lock also catches a cancel.
    const trying = await changeWait(session, env, id, (w) => ({
      ...w,
      sent:
        w.sent !== null && Date.now() - w.sent < REPEAT_MS
          ? w.sent
          : Date.now(),
    }));
    if (!trying?.sent) return null;
    const refusal = await seams.prompt(session, wait.agent, env, {
      id: `wait ${id} ${trying.sent}`,
      at: trying.sent,
      text: firedPrompt(wait, fired.why),
    });
    if (refusal !== null) {
      // The runner keeps its refusal for the ID: the next tick tries anew.
      await changeWait(session, env, id, (w) => ({ ...w, sent: null }));
      throw new Error(refusal);
    }
  } catch (err) {
    const error = errorMessage(err);
    const before = wait.error;
    await changeWait(session, env, id, (w) => ({ ...w, error }));
    if (error === before) return null;
    say(env, `${name}: ${error}`, true);
    return `${name}: ${error}`;
  }
  await changeWait(session, env, id, () => null);
  say(
    env,
    `${name}: ${record.closed ? "resumed and prompted" : "prompted"} its agent`,
  );
  return null;
}

/**
 * Why the wait fires now, or null when it waits on: its deadline, else its
 * check's end when the check is due. A check that says "not yet" sets its
 * next time, from the time it was due, so that a slow check keeps its pace.
 */
async function whyFire(
  session: string,
  wait: StoredWait,
  cwd: string,
  env: Env,
  seams: WaitSeams,
): Promise<string | null> {
  const now = Date.now();
  if (now >= wait.by) {
    // A tick may come a minute late, so a few minutes late is on time.
    const late = now - wait.by;
    return `its deadline ${byText(wait.by, wait.setAt)} came${late >= 5 * 60_000 ? `, ${lateText(late)} late, as the machine was off or asleep then` : ""}.`;
  }
  if (!wait.check || now < wait.nextCheck) return null;
  const ran = await seams.check(
    wait.check,
    cwd,
    wait.path ? { ...env, PATH: wait.path } : env,
  );
  const output = ran.output.trim()
    ? `\nThe end of its output:\n\n${ran.output.trimEnd()}`
    : "\nIt printed nothing.";
  if (ran.timedOut)
    return `its check ran longer than ${CHECK_MS / 1000} s, so it failed.${output}`;
  if (ran.code === 0) return `its check passed (exit 0).${output}`;
  if (ran.code !== 1)
    return `its check failed with ${ran.code === null ? "a signal" : `exit ${ran.code}`}.${output}`;
  const next = wait.nextCheck + wait.every;
  await changeWait(session, env, wait.id, (w) => ({
    ...w,
    nextCheck: next > now ? next : now + w.every,
  }));
  return null;
}

function lateText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

/**
 * Runs a wait's check with sh in `cwd`, its stderr into its stdout, and
 * keeps the end of what it printed. A check that runs longer than `ms` is
 * killed.
 */
export async function runWaitCheck(
  command: string,
  cwd: string,
  env: Env,
  ms = CHECK_MS,
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  let child: Bun.Subprocess<"ignore", "pipe", "inherit">;
  try {
    child = Bun.spawn(["sh", "-c", `exec 2>&1\n${command}`], {
      cwd,
      env: env as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
  } catch (err) {
    // Such as an agent's folder that is gone.
    return { code: null, output: errorMessage(err), timedOut: false };
  }
  let output = "";
  const decoder = new TextDecoder();
  const reader = child.stdout.getReader();
  let timedOut = false;
  // lessismore: the kill ends sh, not the programs that it started, as a
  // trigger script's. Revisit when a check leaves such programs.
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
    void reader.cancel();
  }, ms);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      output = (output + decoder.decode(value, { stream: true })).slice(
        -OUTPUT_KEPT,
      );
    }
  } catch {
    // The timeout's cancel ends the read.
  }
  const code = timedOut ? null : await child.exited;
  clearTimeout(timer);
  return { code, output, timedOut };
}
