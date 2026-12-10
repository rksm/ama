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
import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import { errorMessage } from "../../shared/errors.ts";
import {
  dayOf,
  type LogEntry,
  ROUTINES_WORKSPACE,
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
import { readProfile, send } from "../commands.ts";
import { agentDir, type Env, sessionPaths } from "../paths.ts";
import type { AgentRecord } from "../record.ts";
import skill from "../skills/routine/SKILL.md" with { type: "text" };
import { SELF, shownRecord } from "../units.ts";
import { approverOfRoutine, decideChanges } from "./change.ts";
import {
  MEMORY,
  NOTES,
  ROUTINE_FILE,
  RUN_WRITABLE_ENTRIES,
  stagedRoutineError,
} from "./files.ts";
import { onceEnd } from "./gate.ts";
import { commitStaged, git, withRepo } from "./git.ts";
import { unknownOfRun, writeActionsView } from "./once.ts";
import { type OutboxRequest, outboxDir, readOutbox } from "./outbox.ts";
import {
  harnessRefusal,
  loadedOrHiding,
  runStart,
  secretCache,
} from "./sandbox.ts";
import type { RoutineContext, Seams } from "./seams.ts";
import {
  addEvents,
  addLog,
  crashPoint,
  readRun,
  writeChange,
  writeRoutineRecord,
  writeRun,
} from "./store.ts";
import { dropWaitingTidies } from "./tidy.ts";

/** The workspace of every routine's runs. */
export const WORKSPACE = ROUTINES_WORKSPACE;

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
  let n = record.runs + 1;
  // A number whose agent exists without the run's file belongs to an older
  // agent, such as one from before a lost state folder: the run skips it.
  // The run's file comes first, so a start that a crash cut keeps its number.
  while (
    !(await readRun(ctx.state, n)) &&
    existsSync(
      agentDir(
        sessionPaths(ctx.session, ctx.env),
        runAgentId({ ...record, name: ctx.name }, n),
      ),
    )
  ) {
    n++;
  }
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
    agent: runAgentId({ ...record, name: ctx.name }, n),
    events,
    planned: first?.planned ?? now,
    checked: first?.at ?? now,
    startedAt: now,
    workSince: now,
    endedAt: null,
    commitError: null,
    verdict: null,
    line: null,
    dollars: null,
    resumes: 0,
    reminded: null,
    askedSeq: null,
    commit: null,
    forgotten: null,
    ...(settings.once && { endsOnce: true }),
  };
  await writeRun(ctx.state, run);
  // The one folder outside its own that the run writes (P26), with the
  // routine's outside actions for its `once` (P8).
  await mkdir(outboxDir(ctx.state, n), { recursive: true });
  await writeActionsView(ctx.state, n);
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
 * Stops the routine's open run immediately when Robert pauses the routine:
 * marks it failed without sending an alert, interrupts and closes its live
 * agent, and finishes committing if the agent is already closed. Returns the
 * stopped run's number, or null when no run was open.
 */
export async function stopRun(
  ctx: RoutineContext,
  record: RoutineRecord,
  seams: Seams,
  now: number,
): Promise<number | null> {
  if (record.openRun === null) return null;
  const n = record.openRun;
  const run = await readRun(ctx.state, n);
  if (!run) {
    record.openRun = null;
    return null;
  }
  const quiet: Seams = { ...seams, tell: async () => {} };
  if (run.verdict === null || run.verdict === "needs-you") {
    // Robert's pause, not the run, ends it: its once routine waits on.
    run.endsOnce = undefined;
    await setVerdict(
      ctx,
      run,
      "failed",
      "stopped when Robert paused the routine",
      quiet,
      now,
    );
  }
  const agent = await shownRecord(ctx.session, run.agent, ctx.env);
  if (agent && !agent.closed) {
    await send(sessionPaths(ctx.session, ctx.env), run.agent, {
      type: "interrupt",
    }).catch(() => null);
    await closeAgent(ctx, run.agent);
    await writeRun(ctx.state, run);
  } else {
    const done = await finishRun(ctx, run, quiet, now);
    await writeRun(ctx.state, run);
    if (done) Object.assign(record, await afterRun(ctx, record, run, now));
  }
  return n;
}

/**
 * The record once its open run `run` closed: no open run, and its once
 * routine ended when the run ends it (onceEnd), with the log book's entry.
 * An ended routine has no next check, pause, or silence, and the events
 * that wait go. A crash before the record's write may add the entry twice.
 */
async function afterRun(
  ctx: RoutineContext,
  record: RoutineRecord,
  run: RoutineRun,
  now: number,
): Promise<RoutineRecord> {
  const reason = record.ended ? null : onceEnd(run);
  if (!reason) return { ...record, openRun: null };
  await addLog(ctx.state, [
    { at: now, routine: ctx.name, kind: "ended", reason },
  ]);
  await addEvents(
    ctx.state,
    [...record.pending, ...record.waiting].map((e) => ({
      ...e,
      at: now,
      fate: { kind: "dropped", reason: "the routine ended" },
    })),
  );
  return {
    ...record,
    openRun: null,
    ended: { at: now, reason },
    nextCheck: null,
    paused: null,
    silent: null,
    pending: [],
    waiting: [],
  };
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
  // The agent first, then the outbox: a verdict that the run wrote before
  // its turn's end is then always seen with that end.
  const agent = await shownRecord(ctx.session, run.agent, ctx.env);
  const { removes, held } = await takeOutbox(ctx, run, seams, now);
  try {
    // A problem with the outbox stops no look at the run, so its limits
    // hold, but it keeps the run open: the tick reads only an open run's outbox.
    const done = await lookAt(
      ctx,
      run,
      agent,
      settings,
      sandbox,
      seams,
      now,
      held,
    );
    return done ? await afterRun(ctx, record, run, now) : record;
  } finally {
    // Also after a problem: the run's file keeps what the outbox gave.
    await writeRun(ctx.state, run);
    // Only now, with the run's file written, do the requests go.
    for (const remove of removes)
      await remove().catch((err) =>
        ctx.problems.push(`run ${run.n}: its outbox: ${errorMessage(err)}`),
      );
  }
}

/**
 * Acts on the requests in the run's outbox (P26): a verdict goes into the
 * run, and its close at the turn's end; the rest go to their seams. Returns
 * the removes of the files of the requests that worked, which the caller
 * runs once it wrote the run, and whether a request failed, which stays
 * for the next tick.
 */
async function takeOutbox(
  ctx: RoutineContext,
  run: RoutineRun,
  seams: Seams,
  now: number,
): Promise<{ removes: (() => Promise<void>)[]; held: boolean }> {
  const problem = (text: string) => ctx.problems.push(`run ${run.n}: ${text}`);
  let read: Awaited<ReturnType<typeof readOutbox>>;
  try {
    read = await readOutbox(outboxDir(ctx.state, run.n));
  } catch (err) {
    problem(`its outbox: ${errorMessage(err)}`);
    return { removes: [], held: true };
  }
  for (const refused of read.problems) {
    problem(`a request that ama refused: ${refused}`);
  }
  const removes: (() => Promise<void>)[] = [];
  let held = false;
  for (const { request, done } of read.requests) {
    try {
      await takeRequest(ctx, run, request, seams, now);
      removes.push(done);
    } catch (err) {
      problem(`its ${request.kind} request: ${errorMessage(err)}`);
      held = true;
    }
  }
  return { removes, held };
}

async function takeRequest(
  ctx: RoutineContext,
  run: RoutineRun,
  request: OutboxRequest,
  seams: Seams,
  now: number,
): Promise<void> {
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
}

/**
 * Changes `run` as its agent, read just before, needs. Returns true once
 * the run is over and its changes are committed.
 */
async function lookAt(
  ctx: RoutineContext,
  run: RoutineRun,
  agent: AgentRecord | null,
  settings: RoutineSettings | null,
  sandbox: SandboxEntry,
  seams: Seams,
  now: number,
  held: boolean,
): Promise<boolean> {
  const ended = run.verdict !== null && run.verdict !== "needs-you";
  const fail = async (line: string) => {
    await setVerdict(ctx, run, "failed", line, seams, now);
    if (agent && !agent.closed) await closeAgent(ctx, run.agent);
  };
  // The run stays open until its requests and its commit work, which the
  // next tick tries again.
  const finish = async () => !held && (await finishRun(ctx, run, seams, now));
  const maxMinutes = settings?.run.maxMinutes ?? null;
  const overTime =
    maxMinutes !== null && now - run.workSince > maxMinutes * 60_000;

  if (ended) {
    if (agent && !agent.closed) {
      // The run closes itself at its turn's end; one that stays open, or
      // works on past its minutes, closes now. Not in the tick that took
      // its verdict: the agent was read before, and closes at once then.
      if (run.endedAt !== now && (isIdle(agent) || overTime))
        await closeAgent(ctx, run.agent);
      return false;
    }
    return finish();
  }
  if (!agent) {
    if (!settings) {
      await fail(
        "its routine's file does not parse, so its agent cannot start",
      );
      return finish();
    }
    try {
      await startAgent(ctx, run, settings, sandbox);
    } catch (err) {
      await fail(`its agent did not start: ${errorMessage(err)}`);
      return finish();
    }
    crashPoint(ctx.env, "start");
    const started = await shownRecord(ctx.session, run.agent, ctx.env);
    if (started?.routine?.name !== ctx.name || started.routine.run !== run.n) {
      // A start with an ID that exists starts nothing (F1): an agent of
      // that ID that is not this run stays as it is.
      await setVerdict(
        ctx,
        run,
        "failed",
        `the agent ${run.agent} is not this run`,
        seams,
        now,
      );
      return finish();
    }
    return lookAt(ctx, run, started, settings, sandbox, seams, now, held);
  }
  if (agent.closed) {
    if (agent.closed.by === "request") {
      await fail("its agent closed without a verdict");
    } else if (run.resumes === 0) {
      // Written before the resume, so a crash in it resumes no second time.
      run.resumes = 1;
      run.workSince = now;
      await writeRun(ctx.state, run);
      try {
        await amaCommand(ctx, ["agent", "resume", run.agent]);
        await prompt(
          ctx,
          run.agent,
          agent.turns === 0
            ? firstPrompt(ctx, run)
            : resumeNote(ctx.name, run.n),
        );
      } catch (err) {
        await fail(`its agent did not resume: ${errorMessage(err)}`);
      }
    } else {
      await fail(
        `its agent ended twice without a verdict: ${agent.closed.reason}`,
      );
    }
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
    // lessismore: a request that follows an answer before the next tick
    // counts as the same question, its wait from the first one's ask.
    // Revisit when the stats need each question's own wait.
    run.askedSeq = agent.seq;
    return false;
  }
  const stop = async () => {
    await send(sessionPaths(ctx.session, ctx.env), run.agent, {
      type: "interrupt",
    }).catch(() => null);
    await fail(`it ran longer than its ${maxMinutes} minutes`);
    return false;
  };
  if (run.verdict === "needs-you") {
    if (run.askedSeq === null) {
      // Only the wait for Robert after the turn's end is free of the limit.
      if (isIdle(agent)) run.askedSeq = agent.seq;
      else if (overTime) return stop();
      return false;
    }
    if (agent.seq === run.askedSeq) return false;
    // Robert answered, and the run goes on.
    endWait(run, now);
    run.verdict = null;
    run.line = null;
    run.askedSeq = null;
    run.reminded = null;
    run.workSince = now;
    return false;
  }
  if (overTime) return stop();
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

/** Ends the run's wait for Robert's answer at `now`, when it waits: the wait goes into waited and waits. */
function endWait(run: RoutineRun, now: number): void {
  if (run.askedAt === undefined) return;
  run.waited = (run.waited ?? 0) + now - run.askedAt;
  run.waits = [...(run.waits ?? []), [run.askedAt, now]];
  delete run.askedAt;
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
  // Robert's answer and the run's next verdict can come in one tick, before
  // the tick saw the answer: the wait so far counts then.
  endWait(run, now);
  if (verdict === "needs-you") run.askedAt = now;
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
  if (
    verdict === "needs-you" ||
    verdict === "failed" ||
    verdict === "unknown"
  ) {
    const text = `${ctx.name} run ${run.n} ${verdict === "needs-you" ? "asks" : verdict}: ${line ?? ""}`;
    await seams.tell(ctx, {
      why: verdict,
      text: text.trim(),
      run: run.n,
      ...(key !== undefined && { key }),
    });
  }
}

/**
 * Starts the run's agent, which starts nothing when it exists (F1), with its
 * guard: the sandbox and its limits (ROUTINES.org, "The sandbox"). Throws
 * when its harness cannot keep its sandbox (P19).
 */
async function startAgent(
  ctx: RoutineContext,
  run: RoutineRun,
  settings: RoutineSettings,
  sandbox: SandboxEntry,
): Promise<void> {
  const { harness } = await readProfile(settings.run.profile, ctx.env);
  const refusal = harnessRefusal(sandbox, harness);
  if (refusal) throw new Error(refusal);
  const { guard, permissionMode } = runStart(
    {
      folder: ctx.folder,
      entries: await readdir(ctx.folder),
      outbox: outboxDir(ctx.state, run.n),
      agentDir: agentDir(sessionPaths(ctx.session, ctx.env), run.agent),
      home: homedir(),
      secretCache: secretCache(ctx.env),
    },
    sandbox,
    settings,
    harness,
  );
  await ensureWorkspace(ctx);
  const options = {
    id: run.agent,
    name: `${ctx.name} run ${run.n}`,
    folder: ctx.folder,
    profile: settings.run.profile,
    workspace: WORKSPACE,
    ...(settings.run.model && { model: settings.run.model }),
    ...(settings.run.effort && { effort: settings.run.effort }),
    ...(permissionMode && { "permission-mode": permissionMode }),
    routine: { name: ctx.name, run: run.n },
    ...(guard && { guard }),
  };
  await amaCommand(ctx, ["agent", "start", "--json"], JSON.stringify(options));
}

/** Makes the workspace of the routines' agents, in the repo, when it is missing. */
export async function ensureWorkspace(ctx: RoutineContext): Promise<void> {
  await amaCommand(ctx, [
    "workspace",
    "create",
    "--id",
    WORKSPACE,
    "--name",
    WORKSPACE,
    "--folder",
    join(ctx.folder, ".."),
  ]);
}

/**
 * Ends the run: ama commits what it changed in the routine's folder, and
 * undoes a change of a closed file, which becomes a request (P18). Returns
 * whether that worked.
 */
async function finishRun(
  ctx: RoutineContext,
  run: RoutineRun,
  seams: Seams,
  now: number,
): Promise<boolean> {
  try {
    // An action that the run met may have run, and nobody knows (P8).
    const unknown = await unknownOfRun(ctx.state, run.n);
    if (unknown.length > 0 && run.verdict !== "unknown") {
      await addLog(
        ctx.state,
        unknown.map(({ key, command }) => ({
          at: now,
          routine: ctx.name,
          kind: "unknown" as const,
          run: run.n,
          key,
          command,
        })),
      );
      const keys = unknown.map((a) => a.key).join(", ");
      await setVerdict(
        ctx,
        run,
        "unknown",
        `${keys} may have run, and has no result: check it, and mark it with ama routine mark ${ctx.name} KEY done or not-done`,
        seams,
        now,
        `unknown r${run.n}`,
      );
    }
    const repo = join(ctx.folder, "..");
    // A run outside the sandbox can swap its folder, a child of the repo,
    // for a link, which the commit's chmod and undo would follow out of the
    // repo: the run then fails, and ama touches nothing.
    const info = await lstat(ctx.folder).catch(() => null);
    if (!info?.isDirectory()) {
      const why = `its folder is ${info ? "a link or a file" : "gone"}, so ama commits nothing of it`;
      if (run.line !== why)
        await setVerdict(ctx, run, "failed", why, seams, now);
      // Its requests wait for Robert, with no approver; a failed message
      // keeps the run open, as below.
      try {
        await decideChanges(
          ctx,
          run.n,
          async () => null,
          seams.tell,
          "the routine's folder is a link or gone",
        );
      } catch (err) {
        ctx.problems.push(`run ${run.n}: its changes: ${errorMessage(err)}`);
        return false;
      }
      return true;
    }
    const { commit, log } = await withRepo(repo, () =>
      commitRun(ctx, run, now),
    );
    run.commit = commit ?? run.commit;
    run.commitError = null;
    await addLog(ctx.state, log);
  } catch (err) {
    const error = errorMessage(err);
    ctx.problems.push(`run ${run.n}: no commit: ${error}`);
    // Also a run's file from before the field, which lacks it.
    if (run.commitError == null) {
      const text = `${ctx.name} run ${run.n} stays open: ama cannot commit its changes: ${error}`;
      await seams.tell(ctx, { why: "failed", text, run: run.n });
    }
    run.commitError = error;
    return false;
  }
  // The run's requests and the scripts that it changed itself (P18) wait
  // for the approver or Robert, now that nothing of the run writes.
  try {
    await decideChanges(ctx, run.n, () => approverOfRoutine(ctx), seams.tell);
  } catch (err) {
    // The next tick decides again.
    ctx.problems.push(`run ${run.n}: its changes: ${errorMessage(err)}`);
    return false;
  }
  return true;
}

/**
 * Whether a run may change the file (D10, P18), as git names it from the
 * repo: none that a harness loads, also deep in notes/, since an agent that
 * runs in the folder without the sandbox would load it.
 */
function writable(routine: string, path: string): boolean {
  const own = relative(routine, path);
  if (loadedOrHiding(own)) return false;
  // A folder's entry, such as notes, covers the paths under it.
  return RUN_WRITABLE_ENTRIES.some(
    (entry) =>
      own === entry || (entry === NOTES && own.startsWith(`${entry}/`)),
  );
}

/**
 * Commits the run's changes of ROUTINE.md, memory.md, and notes/, and
 * undoes its changes of every other file, each of which becomes a script
 * change that waits for Robert (D14, P25). Returns the commit, or null when
 * the run changed nothing that stays.
 *
 * lessismore: every change in the working folder counts as the run's, also
 * one that Robert or the keeper made while the run was open (`ama routine
 * commit`): a script change becomes a request with its diff, and a
 * memory.md change goes into the run's commit. No run starts by itself on
 * a folder with such changes (tick.ts, changesHold). Revisit when the
 * keeper edits while runs are open.
 */
export async function commitRun(
  ctx: RoutineContext,
  run: RoutineRun,
  now: number,
): Promise<{ commit: string | null; log: LogEntry[] }> {
  const repo = join(ctx.folder, "..");
  if (!existsSync(join(repo, ".git"))) return { commit: null, log: [] };
  const name = ctx.name;
  // A file that git cannot read would fail each add for good.
  Bun.spawnSync(["chmod", "-R", "u+rwX", ctx.folder]);
  const routineFile = join(name, ROUTINE_FILE);
  const log: LogEntry[] = [];
  let kept: string[] = [];
  // A .gitignore that the run wrote, also one that names itself, goes in
  // first: its undo then shows what it hid to a second look. The repo's
  // own .gitignore holds:
  // lessismore: a file that a run plants under a name that Robert's
  // .gitignore names stays, and runs nowhere (P27). Revisit when a
  // routine's folder ignores a harness's folder, such as .claude/.
  const ignoreFiles = (
    await git(repo, ["ls-files", "--others", "-z", "--", name], ctx.env)
  )
    .split("\0")
    .filter((p) => basename(p) === ".gitignore");
  if (ignoreFiles.length > 0)
    await git(repo, ["add", "-f", "--", ...ignoreFiles], ctx.env);
  for (let look = 0; look < 3; look++) {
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
    // A ROUTINE.md that the tick would not take stops the routine: it goes
    // back as a closed file does, and waits for Robert as a change.
    const routineOk =
      !changed.includes(routineFile) ||
      (await stagedRoutineError(repo, name, ctx.env)) === null;
    const stays = (path: string) =>
      writable(name, path) && (path !== routineFile || routineOk);
    kept = changed.filter(stays);
    const closed = changed.filter((p) => !stays(p));
    if (closed.length === 0) break;
    await undo(closed);
  }
  // lessismore: a tick that crashes between the commit and the run's file
  // loses run.commit and the change entry; the commit stays in git.
  // Revisit when the log book's undo (P25) needs every run's commit.
  if (kept.length === 0) return { commit: null, log };
  const message = `${name} run ${run.n}: ${run.verdict}${run.line ? `: ${run.line}` : ""}`;
  const { commit } = await commitStaged(repo, kept, message, ctx.env);
  if (!commit) return { commit: null, log };
  // A tidy that waits read the memory.md before this commit (D75).
  if (kept.includes(join(name, MEMORY)))
    await dropWaitingTidies(ctx.state, `run ${run.n} changed memory.md`);
  // After Robert's correction, what the run changed is what it learned.
  log.push({
    at: now,
    routine: name,
    kind: "change",
    by: run.correction === undefined ? "run" : "correction",
    run: run.n,
    files: kept.map((p) => relative(name, p)),
    commit,
    text: run.correction ?? null,
  });
  return { commit, log };

  async function undo(closed: string[]): Promise<void> {
    // Each diff first: the reset of a folder's path, such as a ROUTINE.md
    // that a run made a folder, unstages the paths under it.
    for (const path of closed) {
      const diff = await git(repo, ["diff", "--cached", "--", path], ctx.env);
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
      // The change's file first, so a crash before the undo loses no change.
      await writeChange(ctx.state, change);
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
    // The deepest paths first, so that no file has taken a folder's place yet.
    const deepest = [...closed].sort(
      (a, b) => b.split("/").length - a.split("/").length,
    );
    for (const path of deepest) {
      await git(repo, ["reset", "--quiet", "--", path], ctx.env);
      const tracked = await git(
        repo,
        ["ls-tree", "--name-only", "HEAD", "--", path],
        ctx.env,
      );
      // Git's checkout replaces a link, a file, or a folder in a tracked
      // path's way, and writes through no link.
      // lessismore: a nested repo that the routine tracks (a gitlink) keeps
      // the commit that a run moved it to, and each run's end asks again;
      // ama does not delete the nested repo, which may hold Robert's work.
      // Revisit when a routine tracks a submodule.
      if (tracked.trim())
        await git(repo, ["checkout", "HEAD", "--", path], ctx.env);
      else await removeInside(repo, path);
    }
  }
}

/**
 * Removes `path`, named from `root`, unless a link or a file stands in for
 * one of the folders above it: then the path is gone already, and the rm
 * would follow a link that a run made, out of the repo. The rm itself
 * removes a link, not what it points to.
 *
 * lessismore: a process that swaps a folder for a link between the look
 * and the rm gets through. Revisit when an unsandboxed run leaves a
 * process behind (step 6 closes it).
 */
async function removeInside(root: string, path: string): Promise<void> {
  let dir = root;
  for (const part of path.split("/").slice(0, -1)) {
    dir = join(dir, part);
    const info = await lstat(dir).catch(() => null);
    if (!info?.isDirectory()) return;
  }
  await rm(join(root, path), { recursive: true, force: true });
}

/**
 * Forgets the agents of closed runs after the time that `keep` names for
 * their verdict (D24, D81). The run's file and its line stay.
 */
export async function forgetOldRuns(
  ctx: RoutineContext,
  keeps: RoutineSettings["keep"],
  runs: RoutineRun[],
  now: number,
): Promise<number[]> {
  const forgotten: number[] = [];
  for (const run of runs) {
    const keep = run.verdict ? keeps[run.verdict] : undefined;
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

/**
 * The skill `routine` without its front matter. A run gets it in its first
 * prompt, and no other agent lists it (`ama skill routine` prints it).
 */
const SKILL_TEXT = skill.replace(/^---\n[\s\S]*?\n---\n+/, "").trim();

/**
 * `value` as JSON in a fenced Markdown block, which the conversation page
 * indents and highlights. An event's text comes from outside and may hold
 * backticks, so the fence is longer than its longest run of them.
 */
export function jsonBlock(value: unknown): string {
  const json = JSON.stringify(value, null, 2);
  const longest = Math.max(
    0,
    ...(json.match(/`+/g) ?? []).map((r) => r.length),
  );
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}json\n${json}\n${fence}`;
}

/** The first prompt of a run (ROUTINES.org, "A run"). */
export function firstPrompt(
  ctx: Pick<RoutineContext, "name" | "folder">,
  run: RoutineRun,
): string {
  const events = run.events.map((e) => e.line);
  const time = (t: number) => new Date(t).toISOString();
  return `You are run ${run.n} of the routine ${ctx.name}, a standing task that ama starts without a prompt from Robert. Your folder is the routine's folder, ${ctx.folder}.

${SKILL_TEXT}

# The events that woke you, as JSON

${jsonBlock(events)}

The check that found the first of them was planned for ${time(run.planned)} and ran at ${time(run.checked)}.

End the run with its verdict and its one line, as "End the run" above says: ama routine done quiet|done|needs-you|failed, with the line in a file of notes/ (--file), or as words when it holds only letters, digits, spaces, and . , : -.`;
}

const REMINDER =
  "You ended your turn without a verdict. End the run with ama routine done quiet|done|needs-you|failed and its line, as `ama skill routine` says.";

function resumeNote(name: string, n: number): string {
  return `Your agent ended before run ${n} of ${name} had its verdict, by a crash or a restart. Before you act again, check what this run already did outside its folder: an action of \`ama routine once\` has its result, or it is unknown and must not run again. Then finish the run and end it with ama routine done quiet|done|needs-you|failed and its line, as the skill routine says.`;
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

/**
 * Closes the agent. A close that fails, such as of an agent that closes
 * at the same time, runs again at the next tick while the agent is open.
 */
async function closeAgent(ctx: RoutineContext, id: string): Promise<void> {
  await send(sessionPaths(ctx.session, ctx.env), id, { type: "close" }).catch(
    (err) =>
      ctx.problems.push(`the close of ${id} failed: ${errorMessage(err)}`),
  );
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
