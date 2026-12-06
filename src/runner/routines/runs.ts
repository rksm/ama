// A run: one wake of a routine (ROUTINES.org, "A run"). The tick starts it
// as an ordinary agent with the fixed ID <routine>-r<n>, in the routine's
// folder, with the routine's profile, model, and effort, and looks at it at
// each tick until it has its verdict and its agent closed. Then ama commits
// what the run changed, and undoes a change to a closed file (P18).
//
// The run's file comes first, then the agent's start with its fixed ID,
// then the first prompt: each step can run again after a crash, since a
// start with an ID that exists starts nothing (F1), and the prompt goes
// only to an idle agent that has had no turn.

import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { errorMessage } from "../../shared/errors.ts";
import {
  dayOf,
  type LogEntry,
  type RoutineEvent,
  type RoutineRecord,
  type RoutineRun,
  type RoutineSettings,
  runAgentId,
  type SandboxEntry,
  type ScriptChange,
  type Verdict,
  weekOf,
} from "../../view/routines.ts";
import { send } from "../commands.ts";
import { type Env, sessionPaths } from "../paths.ts";
import type { AgentRecord } from "../record.ts";
import { writeWhole } from "../record.ts";
import { SELF, shownRecord } from "../units.ts";
import { git } from "./git.ts";
import { outboxDir, readOutbox } from "./outbox.ts";
import type { RoutineContext, Seams } from "./seams.ts";
import {
  addLog,
  crashPoint,
  readRun,
  writeRoutineRecord,
  writeRun,
} from "./store.ts";

/** The workspace of every routine's runs. */
export const WORKSPACE = "routines";

/**
 * Starts the run of the waiting events: its file, the record, and its
 * agent. Returns the record with the run open.
 */
export async function startRun(
  ctx: RoutineContext,
  record: RoutineRecord,
  settings: RoutineSettings,
  sandbox: SandboxEntry,
  seams: Seams,
  now: number,
): Promise<RoutineRecord> {
  const n = record.runs + 1;
  const events: RoutineEvent[] = record.waiting.map((e) => ({
    ...e,
    fate: {
      kind: "woke",
      run: n,
      label: e.fate.kind === "waits" ? e.fate.label : null,
    },
  }));
  const first = events[0];
  const run: RoutineRun = {
    n,
    agent: runAgentId(ctx.name, n),
    events,
    planned: first
      ? ((first.line.planned as number | undefined) ?? first.at)
      : now,
    checked: first?.at ?? now,
    startedAt: now,
    endedAt: null,
    verdict: null,
    line: null,
    dollars: null,
    resumes: 0,
    reminded: null,
    askedSeq: null,
    commit: null,
    forgotten: null,
  };
  await writeRun(ctx.state, run);
  // The one folder outside its own that the run writes (P26).
  await mkdir(outboxDir(ctx.state, n), { recursive: true });
  const day = dayOf(now);
  const week = weekOf(now);
  const opened: RoutineRecord = {
    ...record,
    runs: n,
    openRun: n,
    waiting: [],
    use: {
      day,
      runs: (record.use.day === day ? record.use.runs : 0) + 1,
      week,
      dollars: record.use.week === week ? record.use.dollars : 0,
    },
  };
  crashPoint(ctx.env, "run-file");
  await writeRoutineRecord(ctx.state, opened);
  return lookAtRun(ctx, opened, settings, sandbox, seams, now);
}

/**
 * Looks at the open run and its agent, and does what the run needs
 * (ROUTINES.org, "What the tick does with an open run"). Returns the record,
 * with no open run once the run has its verdict and its agent closed.
 */
export async function lookAtRun(
  ctx: RoutineContext,
  record: RoutineRecord,
  settings: RoutineSettings | null,
  sandbox: SandboxEntry,
  seams: Seams,
  now: number,
): Promise<RoutineRecord> {
  if (record.openRun === null) return record;
  const run = await readRun(ctx.state, record.openRun);
  if (!run) return { ...record, openRun: null };
  const taken = await takeOutbox(ctx, run, seams, now);
  const done = await lookAt(ctx, run, settings, sandbox, seams, now);
  await writeRun(ctx.state, run);
  // Only now, with the run's file written, do the requests go.
  for (const remove of taken) await remove();
  return done ? { ...record, openRun: null } : record;
}

/**
 * Acts on the requests in the run's outbox (P26): a verdict goes into the
 * run, and its close at the turn's end; the rest go to their seams. Returns
 * the removes of the requests' files, which the caller runs once it wrote
 * the run.
 */
async function takeOutbox(
  ctx: RoutineContext,
  run: RoutineRun,
  seams: Seams,
  now: number,
): Promise<(() => Promise<void>)[]> {
  const { requests, problems } = await readOutbox(outboxDir(ctx.state, run.n));
  for (const problem of problems) {
    console.error(
      `${ctx.name} run ${run.n}: a request that ama refused: ${problem}`,
    );
  }
  const removes: (() => Promise<void>)[] = [];
  for (const { request, done } of requests) {
    if (request.kind === "done") {
      // A run that ended keeps its verdict.
      if (run.verdict === null || run.verdict === "needs-you") {
        await setVerdict(
          ctx,
          run,
          request.verdict,
          request.line,
          seams,
          now,
          `${request.verdict} r${run.n} ${request.at}`,
        );
        if (request.verdict !== "needs-you") {
          await send(sessionPaths(ctx.session, ctx.env), run.agent, {
            type: "close",
            atTurnEnd: true,
          }).catch(() => null);
        }
      }
    } else if (request.kind === "tell") {
      await seams.tell(ctx, {
        why: "tell",
        text: request.text,
        run: run.n,
        key: request.key,
      });
    } else if (request.kind === "change") {
      await seams.change(ctx, run.n, request);
    } else {
      await seams.action(ctx, run.n, request);
    }
    removes.push(done);
  }
  return removes;
}

/** Changes `run` as its agent needs. Returns true once the run is over. */
async function lookAt(
  ctx: RoutineContext,
  run: RoutineRun,
  settings: RoutineSettings | null,
  sandbox: SandboxEntry,
  seams: Seams,
  now: number,
): Promise<boolean> {
  const agent = await shownRecord(ctx.session, run.agent, ctx.env);
  const ended = run.verdict !== null && run.verdict !== "needs-you";
  const fail = async (line: string) => {
    await setVerdict(ctx, run, "failed", line, seams, now);
    if (agent && !agent.closed) await closeAgent(ctx, run.agent);
  };

  if (ended) {
    if (agent && !agent.closed) {
      // The run closes itself at its turn's end; one that stays open closes now.
      if (isIdle(agent)) await closeAgent(ctx, run.agent);
      return false;
    }
    await finishRun(ctx, run, now);
    return true;
  }
  if (!agent) {
    if (!settings) {
      await fail(
        "its routine's file does not parse, so its agent cannot start",
      );
      await finishRun(ctx, run, now);
      return true;
    }
    try {
      await startAgent(ctx, run, settings, sandbox);
    } catch (err) {
      await setVerdict(
        ctx,
        run,
        "failed",
        `its agent did not start: ${errorMessage(err)}`,
        seams,
        now,
      );
      await finishRun(ctx, run, now);
      return true;
    }
    crashPoint(ctx.env, "start");
    return lookAt(ctx, run, settings, sandbox, seams, now);
  }
  if (agent.closed) {
    if (agent.closed.by === "request") {
      await fail("its agent closed without a verdict");
    } else if (run.resumes === 0) {
      run.resumes = 1;
      try {
        await amaCommand(ctx, ["agent", "resume", run.agent]);
        await prompt(ctx, run.agent, resumeNote(ctx.name, run.n));
      } catch (err) {
        await fail(`its agent did not resume: ${errorMessage(err)}`);
      }
      return false;
    } else {
      await fail(
        `its agent ended twice without a verdict: ${agent.closed.reason}`,
      );
    }
    return false;
  }
  const maxMinutes = settings?.run.maxMinutes ?? null;
  if (maxMinutes !== null && now - run.startedAt > maxMinutes * 60_000) {
    await send(sessionPaths(ctx.session, ctx.env), run.agent, {
      type: "interrupt",
    });
    await fail(`it ran longer than its ${maxMinutes} minutes`);
    return false;
  }
  if (agent.requests.length > 0) {
    if (run.verdict !== "needs-you") {
      const question = agent.requests[0]?.question.questions[0]?.question;
      await setVerdict(
        ctx,
        run,
        "needs-you",
        `waits on a ${agent.requests[0]?.kind} request: ${question ?? ""}`.trim(),
        seams,
        now,
        `needs-you r${run.n} ${agent.requests[0]?.id}`,
      );
    }
    run.askedSeq = agent.seq;
    return false;
  }
  if (run.verdict === "needs-you") {
    if (run.askedSeq === null) {
      if (isIdle(agent)) run.askedSeq = agent.seq;
      return false;
    }
    if (agent.seq === run.askedSeq) return false;
    // Robert answered, and the run goes on.
    run.verdict = null;
    run.line = null;
    run.askedSeq = null;
    run.reminded = null;
  }
  if (!isIdle(agent)) return false;
  if (agent.turns === 0) {
    await prompt(ctx, run.agent, firstPrompt(ctx, run));
  } else if (run.reminded === null) {
    run.reminded = now;
    await prompt(ctx, run.agent, REMINDER);
  } else {
    await fail("it ended its turn without a verdict, also after a reminder");
  }
  return false;
}

/** Whether the agent waits for a prompt: idle, with no prompt queued and no task in the background. */
function isIdle(agent: AgentRecord): boolean {
  return (
    agent.activity === "idle" &&
    agent.queue.length === 0 &&
    (agent.background ?? []).length === 0
  );
}

/**
 * Gives the run its verdict and line, with the log book's entry, and tells
 * Robert of a question and of a failure (ROUTINES.org, the verdicts' table).
 */
export async function setVerdict(
  ctx: RoutineContext,
  run: RoutineRun,
  verdict: Verdict,
  line: string | null,
  seams: Seams,
  now: number,
  /** What caused a question, so that the tick tells it once also when it takes it again after a crash. */
  key?: string,
): Promise<void> {
  run.verdict = verdict;
  run.line = line;
  run.endedAt = verdict === "needs-you" ? null : now;
  run.askedSeq = null;
  await addLog(ctx.state, [
    {
      at: now,
      routine: ctx.name,
      kind: "run",
      run: run.n,
      verdict,
      line,
      dollars: run.dollars,
    },
  ]);
  if (verdict === "needs-you" || verdict === "failed") {
    const text = `${ctx.name} run ${run.n} ${verdict === "failed" ? "failed" : "asks"}: ${line ?? ""}`;
    await seams.tell(ctx, {
      why: verdict,
      text: text.trim(),
      run: run.n,
      ...(key !== undefined && { key }),
    });
  }
}

/** Starts the run's agent, which starts nothing when it exists (F1). */
async function startAgent(
  ctx: RoutineContext,
  run: RoutineRun,
  settings: RoutineSettings,
  sandbox: SandboxEntry,
): Promise<void> {
  const repo = join(ctx.folder, "..");
  await amaCommand(ctx, [
    "workspace",
    "create",
    "--id",
    WORKSPACE,
    "--name",
    WORKSPACE,
    "--folder",
    repo,
  ]);
  const options = {
    id: run.agent,
    name: `${ctx.name} run ${run.n}`,
    folder: ctx.folder,
    profile: settings.run.profile,
    workspace: WORKSPACE,
    ...(settings.run.model && { model: settings.run.model }),
    ...(settings.run.effort && { effort: settings.run.effort }),
    routine: { name: ctx.name, run: run.n },
    sandbox,
  };
  await amaCommand(ctx, ["agent", "start", "--json"], JSON.stringify(options));
}

/**
 * Ends the run: ama commits what it changed in the routine's folder, and
 * undoes a change of a closed file, which becomes a request (P18).
 */
async function finishRun(
  ctx: RoutineContext,
  run: RoutineRun,
  now: number,
): Promise<void> {
  try {
    const { commit, log } = await commitRun(ctx, run, now);
    run.commit = commit;
    await addLog(ctx.state, log);
  } catch (err) {
    console.error(`${ctx.name} run ${run.n}: no commit: ${errorMessage(err)}`);
  }
}

/** The files of its folder that a run may change (D10, P18), as git names them from the repo. */
function writable(routine: string, path: string): boolean {
  const own = relative(routine, path);
  return (
    own === "ROUTINE.md" || own === "memory.md" || own.startsWith("notes/")
  );
}

/**
 * Commits the run's changes of ROUTINE.md, memory.md, and notes/, and
 * undoes its changes of every other file, each of which becomes a script
 * change that waits for Robert (D14, P25). Returns the commit, or null when
 * the run changed nothing that stays.
 */
export async function commitRun(
  ctx: RoutineContext,
  run: RoutineRun,
  now: number,
): Promise<{ commit: string | null; log: LogEntry[] }> {
  const repo = join(ctx.folder, "..");
  if (!existsSync(join(repo, ".git"))) return { commit: null, log: [] };
  const name = ctx.name;
  await git(repo, ["add", "-A", "--", name], ctx.env);
  const changed = (
    await git(
      repo,
      ["diff", "--cached", "--no-renames", "--name-only", "-z", "--", name],
      ctx.env,
    )
  )
    .split("\0")
    .filter(Boolean);
  const log: LogEntry[] = [];
  for (const path of changed.filter((p) => !writable(name, p))) {
    const diff = await git(repo, ["diff", "--cached", "--", path], ctx.env);
    await git(repo, ["reset", "--quiet", "--", path], ctx.env);
    const tracked = await git(
      repo,
      ["ls-tree", "--name-only", "HEAD", "--", path],
      ctx.env,
    );
    if (tracked.trim())
      await git(repo, ["checkout", "HEAD", "--", path], ctx.env);
    else await rm(join(repo, path), { force: true, recursive: true });
    const file = relative(name, path);
    const change: ScriptChange = {
      id: `r${run.n}-${crypto.randomUUID().slice(0, 8)}`,
      run: run.n,
      file,
      reason: `run ${run.n} changed ${file}, which a run may not change`,
      diff,
      at: now,
      approver: null,
      state: "asks",
      commit: null,
    };
    await mkdir(join(ctx.state, "changes"), { recursive: true });
    await writeWhole(join(ctx.state, "changes", `${change.id}.json`), change);
    log.push(
      {
        at: now,
        routine: name,
        kind: "undone",
        run: run.n,
        file,
        change: change.id,
      },
      {
        at: now,
        routine: name,
        kind: "asks",
        change: change.id,
        file,
        reason: change.reason,
      },
    );
  }
  const kept = changed.filter((p) => writable(name, p));
  if (kept.length === 0) return { commit: null, log };
  const message = `${name} run ${run.n}: ${run.verdict}${run.line ? `: ${run.line}` : ""}`;
  await git(repo, ["commit", "--quiet", "-m", message, "--", ...kept], ctx.env);
  const commit = (
    await git(repo, ["rev-parse", "--short", "HEAD"], ctx.env)
  ).trim();
  log.push({
    at: now,
    routine: name,
    kind: "change",
    by: "run",
    run: run.n,
    files: kept.map((p) => relative(name, p)),
    commit,
    text: null,
  });
  return { commit, log };
}

/**
 * Forgets the agents of closed runs after the time that the routine's keep
 * names for their verdict (D24). The run's file and its line stay.
 */
export async function forgetOldRuns(
  ctx: RoutineContext,
  settings: RoutineSettings,
  runs: RoutineRun[],
  now: number,
): Promise<number[]> {
  const forgotten: number[] = [];
  for (const run of runs) {
    const keep = run.verdict ? settings.keep[run.verdict] : undefined;
    if (keep === undefined || run.forgotten !== null || run.endedAt === null)
      continue;
    if (now < run.endedAt + keep || run.verdict === "needs-you") continue;
    const agent = await shownRecord(ctx.session, run.agent, ctx.env);
    if (agent && !agent.closed) continue;
    if (agent) await amaCommand(ctx, ["agent", "forget", run.agent]);
    run.forgotten = now;
    await writeRun(ctx.state, run);
    forgotten.push(run.n);
  }
  if (forgotten.length > 0) {
    await addLog(ctx.state, [
      { at: now, routine: ctx.name, kind: "forgot", runs: forgotten },
    ]);
  }
  return forgotten;
}

/** The first prompt of a run (ROUTINES.org, "A run"). */
export function firstPrompt(
  ctx: Pick<RoutineContext, "name" | "folder">,
  run: RoutineRun,
): string {
  const events = run.events.map((e) => e.line);
  const time = (t: number) => new Date(t).toISOString();
  return `You are run ${run.n} of the routine ${ctx.name}, a standing task that ama starts without a prompt from Robert. Your folder is the routine's folder, ${ctx.folder}.

Read ROUTINE.md, whose text below the settings holds your instructions, and memory.md, before you act. The skill \`routine\` lists your commands.

The events that woke you, as JSON:

${JSON.stringify(events, null, 1)}

The check that found the first of them was planned for ${time(run.planned)} and ran at ${time(run.checked)}.

You may change ROUTINE.md, memory.md, and the files in notes/. ama undoes a change to any other file of the folder after the run.

End the run with its verdict and one line: ama routine done quiet|done|needs-you|failed "LINE"`;
}

const REMINDER =
  'You ended your turn without a verdict. End the run with ama routine done quiet|done|needs-you|failed "LINE", as the skill `routine` says.';

function resumeNote(name: string, n: number): string {
  return `Your agent ended before run ${n} of ${name} had its verdict, by a crash or a restart. Before you act again, check what this run already did outside its folder: an action of \`ama routine once\` has its result, or it is unknown and must not run again. Then finish the run and end it with ama routine done quiet|done|needs-you|failed "LINE".`;
}

async function prompt(
  ctx: RoutineContext,
  id: string,
  text: string,
): Promise<void> {
  const answer = await send(sessionPaths(ctx.session, ctx.env), id, {
    type: "prompt",
    text,
    mode: "queue",
    images: [],
  });
  if (!answer.ok)
    throw new Error(
      `the prompt to ${id} failed: ${String(answer.message ?? answer.error)}`,
    );
}

async function closeAgent(ctx: RoutineContext, id: string): Promise<void> {
  await send(sessionPaths(ctx.session, ctx.env), id, { type: "close" });
}

/**
 * Runs ama's own command in the routine's session, without the variables of
 * an agent that calls, which would make the run its worker.
 */
export async function amaCommand(
  ctx: { session: string; env: Env },
  args: string[],
  stdin = "",
): Promise<string> {
  const { AMA_AGENT: _agent, AMA_WORKSPACE: _workspace, ...env } = ctx.env;
  const child = Bun.spawn([...SELF, ...args, "--session", ctx.session], {
    env: env as Record<string, string>,
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(
      `ama ${args.slice(0, 2).join(" ")}: ${err.trim() || `exit ${code}`}`,
    );
  }
  return out;
}
