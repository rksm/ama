// Robert's corrections of a routine's runs, and the undo of a commit
// (ROUTINES.org, "Memory and corrections"; D6, D7, D19, P16). A correction
// goes to one of three targets: the run that erred, which opens again, the
// keeper, or a new agent. What it changes in the routine's folder shows in
// the log book as "Learned" (a change by "correction"), with its diff and
// an undo.

import { rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { errorMessage } from "../../shared/errors.ts";
import type {
  LogEntry,
  RoutineRecord,
  RoutineRun,
} from "../../view/routines.ts";
import { shownRecord } from "../units.ts";
import { commitPaths, git, withRepo } from "./git.ts";
import { type AgentChoice, startAgent, talkToKeeper } from "./keeper.ts";
import { amaCommand } from "./runs.ts";
import type { RoutineContext } from "./seams.ts";
import {
  addLog,
  readRoutineRecord,
  readRun,
  withLock,
  writeRoutineRecord,
  writeRun,
} from "./store.ts";

/** Where a correction goes (D7): the run that erred, the keeper, or a new agent (D19). */
export type CorrectionTarget =
  | { to: "run" }
  | { to: "keeper"; choice: AgentChoice }
  | { to: "new"; choice: AgentChoice };

/**
 * Sends Robert's correction of run `n` to its target, and writes the log
 * book's entry. The run that erred opens again, so that the tick takes its
 * new verdict and commits what it learned. Returns the ID of the agent
 * that got it.
 */
export async function correct(
  ctx: RoutineContext,
  n: number,
  line: string,
  target: CorrectionTarget,
): Promise<string> {
  return withLock(ctx.state, async () => {
    const record = await readRoutineRecord(ctx.state);
    const run = await readRun(ctx.state, n);
    if (!record || !run) throw new Error(`${ctx.name} has no run ${n}`);
    const now = Date.now();
    let agent: string;
    if (target.to === "run") {
      if (record.openRun !== null)
        throw new Error(
          `run ${record.openRun} of ${ctx.name} is open: correct after its end`,
        );
      agent = await reopen(ctx, record, run, line, now);
    } else {
      const text = `${issueSummary(ctx.name, run, line)}\n\n${fixNote(ctx.name)}`;
      agent =
        target.to === "keeper"
          ? await talkToKeeper(ctx, text, target.choice)
          : await startAgent(
              ctx,
              null,
              `${ctx.name} run ${n}: correction`,
              target.choice,
            );
      if (target.to === "new")
        await amaCommand(ctx, ["agent", "prompt", agent], text);
    }
    const entry: LogEntry = {
      at: now,
      routine: ctx.name,
      kind: "you",
      action: "correct",
      text: `Corrected run ${n} through ${agent}: ${line}`,
    };
    await addLog(ctx.state, [entry]);
    return agent;
  });
}

/**
 * Opens the run that erred again with Robert's line (D6): its agent, which
 * still has the run's context, resumes with it. Call it under the routine's
 * lock, with no run open. Returns the run's agent.
 */
async function reopen(
  ctx: RoutineContext,
  record: RoutineRecord,
  run: RoutineRun,
  line: string,
  now: number,
): Promise<string> {
  if (run.forgotten !== null)
    throw new Error(
      `ama forgot the agent of run ${run.n}: send the correction to the keeper or a new agent`,
    );
  const before = { ...run };
  Object.assign(run, {
    verdict: null,
    line: null,
    endedAt: null,
    workSince: now,
    resumes: 0,
    reminded: null,
    askedSeq: null,
    correction: line,
  });
  // The run opens before its agent resumes. lessismore: a crash between the
  // two leaves the run open with its agent closed, which the tick then
  // fails as an agent that closed without a verdict. Revisit when that
  // shows up.
  await writeRun(ctx.state, run);
  await writeRoutineRecord(ctx.state, { ...record, openRun: run.n });
  try {
    const agent = await shownRecord(ctx.session, run.agent, ctx.env);
    if (agent?.closed) await amaCommand(ctx, ["agent", "resume", run.agent]);
    await amaCommand(
      ctx,
      ["agent", "prompt", run.agent],
      `Robert corrects this run: "${line}"\n\nRepair what you did where you can, and write the rule into memory.md, so that later runs do not make the same mistake. Then end the run again with ama routine done quiet|done|needs-you|failed "LINE".`,
    );
  } catch (err) {
    await writeRun(ctx.state, before);
    await writeRoutineRecord(ctx.state, record);
    throw err;
  }
  return run.agent;
}

/**
 * The summary of an issue (P16), from ama's own data and without a model:
 * the routine, the run with a link to its conversation, the events that
 * woke it, its verdict and line, and Robert's words.
 */
export function issueSummary(
  name: string,
  run: RoutineRun,
  line: string,
): string {
  const events = run.events.map((e) => `- ${e.title} (${e.source}, ${e.id})`);
  return `Robert corrects run ${run.n} of the routine ${name}: "${line}"

- The run's conversation: [run ${run.n}](ama:${run.agent})
- Its verdict: ${run.verdict ?? "none"}${run.line ? `: ${run.line}` : ""}
- The events that woke it:
${events.join("\n") || "- none"}`;
}

function fixNote(name: string): string {
  return `Find the fault: in the routine's scripts, its ROUTINE.md, or its memory.md. Fix it, check the fix with \`ama routine rehearse ${name}\`, and commit it with \`ama routine commit ${name} --learned -m "WHAT THE ROUTINE LEARNED"\`, which the log book shows as "Learned". If the fault is ama's and not the routine's, say so in your reply and change nothing in the routine.`;
}

/**
 * Takes one commit back in the routine's folder only, as a commit of its
 * own, with the log book's entry. Refuses while a run is open, and while
 * the folder has changes that are not committed, which the undo's commit
 * would take along. Returns the new commit and its files, named from the
 * routine's folder.
 */
export async function undo(
  ctx: RoutineContext,
  commit: string,
): Promise<{ commit: string; files: string[] }> {
  const repo = join(ctx.folder, "..");
  const name = ctx.name;
  return withLock(ctx.state, async () => {
    const record = await readRoutineRecord(ctx.state);
    if (record?.openRun)
      throw new Error(
        `run ${record.openRun} of ${name} is open: undo after its end`,
      );
    const done = await withRepo(repo, async () => {
      const dirty = await git(
        repo,
        ["status", "--porcelain", "--untracked-files=all", "--", name],
        ctx.env,
      );
      if (dirty.trim())
        throw new Error(
          `${name} has changes that are not committed: commit them with ama routine commit ${name} first`,
        );
      const patch = await git(
        repo,
        ["diff", "--binary", `${commit}^`, commit, "--", name],
        ctx.env,
      );
      if (!patch.trim())
        throw new Error(`${commit} changed nothing in ${name}`);
      // git apply takes the patch from a file; .git holds it out of the tree.
      const file = join(repo, ".git", `ama-undo-${process.pid}.patch`);
      await writeFile(file, patch);
      try {
        await git(repo, ["apply", "-R", "--index", file], ctx.env);
      } catch (err) {
        throw new Error(
          `a later change of the same lines stands in the way: ${errorMessage(err)}`,
        );
      } finally {
        await rm(file, { force: true });
      }
      return commitPaths(repo, [name], `Undo ${commit} in ${name}`, ctx.env);
    });
    if (!done.commit) throw new Error(`the undo of ${commit} changed nothing`);
    const files = done.files.map((f) => relative(name, f));
    await addLog(ctx.state, [
      {
        at: Date.now(),
        routine: name,
        kind: "change",
        by: "you",
        run: null,
        files,
        commit: done.commit,
        text: `Undid ${commit}`,
      },
    ]);
    return { commit: done.commit, files };
  });
}
