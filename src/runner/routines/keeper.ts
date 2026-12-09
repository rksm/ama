// A routine's keeper (ROUTINES.org, "The keeper and the rehearsal"). The
// keeper is an ordinary agent in the routine's working folder, with the fixed ID <routine>-keeper
// (keeperId), so a second start starts nothing (F1) and the pages find it
// without a record. It builds the routine with Robert (D2), in its harness's
// mode that asks nothing (D33), and commits through `ama routine commit` (P27), whose
// entries in the log book name the keeper.

import { existsSync } from "node:fs";
import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { keeperId, type RoutineRecord } from "../../view/routines.ts";
import { readProfile } from "../commands.ts";
import { PERMISSION_MODES } from "../profiles.ts";
import type { Harness } from "../record.ts";
import { shownRecord } from "../units.ts";
import {
  atHead,
  createRoutine,
  ensureRepo,
  parseSandbox,
  readSandbox,
  SANDBOX_FILE,
  unwrittenText,
  withAddedEntry,
} from "./files.ts";
import { commitStaged, git, withRepo } from "./git.ts";
import { refuseMoving } from "./moves.ts";
import { amaCommand, ensureWorkspace, WORKSPACE } from "./runs.ts";
import type { RoutineContext, Seams } from "./seams.ts";
import { noRecord } from "./store.ts";

/** How an agent of a routine's starts: as `ama agent start` takes it. */
export interface AgentChoice {
  profile: string;
  model: string | null;
  effort: string | null;
}

/** A new routine's wall (D9): outside the sandbox, or inside it with the domains that its runs reach. */
export type Wall = { sandbox: false } | { sandbox: true; domains: string[] };

/**
 * Makes the routine's subfolder (createRoutine) with `text` as its
 * ROUTINE.md, or the one that a keeper fills, after it commits the entry
 * in SANDBOX.yaml that `wall` needs: `sandbox: off` (D9), or its domains.
 */
export async function makeRoutine(
  ctx: RoutineContext,
  wall: Wall,
  text?: string,
): Promise<void> {
  const entry = !wall.sandbox
    ? "sandbox: off"
    : wall.domains.length > 0
      ? `domains: [${wall.domains.join(", ")}]`
      : null;
  const repo = join(ctx.folder, "..");
  await ensureRepo(repo, ctx.env);
  await withRepo(repo, async () => {
    // Every check before the first write: an entry of another routine of
    // the same name would change how that routine runs.
    if (existsSync(ctx.folder))
      throw new Error(
        `the routine ${ctx.name} exists: start or resume its keeper with ama routine keeper ${ctx.name}`,
      );
    // An old keeper would resume with what it knew of the old routine.
    if (await shownRecord(ctx.session, keeperId(ctx.name), ctx.env))
      throw new Error(
        `the agent ${keeperId(ctx.name)} of an old routine ${ctx.name} exists: forget it first with ama agent forget ${keeperId(ctx.name)}`,
      );
    // A cut rename or removal that names it holds the name until it ends.
    await refuseMoving(ctx.session, ctx.env, ctx.name);
    // An old routine's record would turn the new one on at once. A folder
    // of lock files only holds none (noRecord).
    if (!(await noRecord(ctx.state)))
      throw new Error(
        `ama keeps the state of an old routine ${ctx.name} in ${ctx.state}: remove it first`,
      );
    const file = join(repo, SANDBOX_FILE);
    // The write below would go where a link in the file's place points.
    if ((await lstat(file).catch(() => null))?.isFile() === false)
      throw new Error(`${SANDBOX_FILE} is no file`);
    const sandboxText = await Bun.file(file)
      .text()
      .catch(() => "");
    const head = (await atHead(repo, SANDBOX_FILE, ctx.env)) ?? "";
    if (
      [sandboxText, head].some((t) => Object.hasOwn(parseSandbox(t), ctx.name))
    )
      throw new Error(`${SANDBOX_FILE} has an entry for ${ctx.name} already`);
    if (entry !== null) {
      // Its commit takes the whole file, which holds only what HEAD has.
      if (sandboxText !== head)
        throw new Error(
          `${SANDBOX_FILE} has changes that are not committed: commit them with ama routine commit NAME --sandbox first`,
        );
      // The entry goes first: a routine whose create stops before its entry
      // would run in the sandbox that Robert did not want.
      await writeFile(
        file,
        withAddedEntry(sandboxText, ctx.name, `${ctx.name}:\n  ${entry}\n`),
      );
      await git(repo, ["add", "--", SANDBOX_FILE], ctx.env);
      await commitStaged(
        repo,
        [SANDBOX_FILE],
        wall.sandbox
          ? `Let ${ctx.name} reach ${wall.domains.join(", ")}`
          : `Take ${ctx.name} out of the sandbox`,
        ctx.env,
      );
    }
    await createRoutine(repo, ctx.name, ctx.env, text);
  });
}

/**
 * Makes the routine (makeRoutine), in the sandbox or not, with the line of
 * its `workspace` (D79), and starts its keeper with its first prompt, which
 * holds Robert's `task` for the routine when he gave one. Returns the
 * keeper's ID.
 */
export async function createWithKeeper(
  ctx: RoutineContext,
  sandbox: boolean,
  choice: AgentChoice,
  task: string | null,
  workspace: string | null,
): Promise<string> {
  await makeRoutine(
    ctx,
    sandbox ? { sandbox, domains: [] } : { sandbox },
    unwrittenText(workspace),
  );
  return talkToKeeper(ctx, null, choice, task);
}

/**
 * Prompts the routine's keeper: it starts when it does not exist, and
 * resumes when it closed. Without a text, a keeper that exists only
 * resumes. A new one gets its first prompt, before the text, with Robert's
 * `task` for a routine that he starts. Returns its ID.
 */
export async function talkToKeeper(
  ctx: RoutineContext,
  text: string | null,
  choice: AgentChoice,
  task: string | null = null,
): Promise<string> {
  const id = keeperId(ctx.name);
  const agent = await shownRecord(ctx.session, id, ctx.env);
  if (!agent) await startAgent(ctx, id, `${ctx.name} keeper`, choice);
  else if (agent.closed) {
    await amaCommand(ctx, ["agent", "resume", id]);
    const yolo = PERMISSION_MODES[agent.harness]?.asksNothing ?? null;
    if (
      yolo &&
      agent.permissionMode !== yolo &&
      agent.permissionMode !== "plan"
    ) {
      await amaCommand(
        ctx,
        ["agent", "call", id],
        JSON.stringify({ type: "set", permissionMode: yolo }),
      );
    }
  }
  // A new keeper learns first what it is, since its skill is out of the plugin.
  let prompt = text;
  if (!agent) {
    const repo = join(ctx.folder, "..");
    const { sandbox } = await readSandbox(repo, ctx.name, ctx.env);
    const first = keeperPrompt(ctx, sandbox.sandbox, task);
    prompt = text === null ? first : `${first}\n\n${text}`;
  }
  if (prompt !== null) await amaCommand(ctx, ["agent", "prompt", id], prompt);
  return id;
}

/** Whether the routine's keeper is open: it works in the routine's folder. */
export async function keeperOpen(
  ctx: Pick<RoutineContext, "name" | "session" | "env">,
): Promise<boolean> {
  const agent = await shownRecord(ctx.session, keeperId(ctx.name), ctx.env);
  return agent !== null && agent.closed === null;
}

/**
 * Whether the routine's keeper is open, during which no run starts by
 * itself (tick.ts). It tells Robert once per wait why the events wait: a
 * keeper that nobody closed would hold the routine back for good. A wait
 * ends when a run takes the events, so the first waiting event names it;
 * the caller writes the record.
 */
export async function keeperHolds(
  ctx: RoutineContext,
  record: RoutineRecord,
  seams: Seams,
): Promise<boolean> {
  if (!(await keeperOpen(ctx))) return false;
  const id = keeperId(ctx.name);
  const wait = record.waiting[0]?.id ?? null;
  if (record.keeperTold !== wait) {
    const text = `${ctx.name}'s events wait while its keeper ${id} is open: no run starts until the keeper closes.`;
    await seams.tell(ctx, { why: "tell", text, run: null });
    record.keeperTold = wait;
  }
  return true;
}

/**
 * The JSON options of `ama agent start --json` for a keeper or a correction's
 * new agent. Always starts in the harness's mode that asks nothing (yolo),
 * regardless of the profile's own permission mode, and with no guard.
 */
export function keeperStartOptions(
  folder: string,
  id: string | null,
  name: string,
  choice: AgentChoice,
  harness: Harness,
): Record<string, unknown> {
  const permissionMode = PERMISSION_MODES[harness]?.asksNothing ?? null;
  return {
    ...(id && { id }),
    name,
    folder,
    profile: choice.profile,
    workspace: WORKSPACE,
    ...(choice.model && { model: choice.model }),
    ...(choice.effort && { effort: choice.effort }),
    ...(permissionMode && { "permission-mode": permissionMode }),
  };
}

/**
 * Starts an agent in the routine's folder, in the routines' workspace: the
 * keeper, or a correction's new agent. Always starts in the harness's mode
 * that asks nothing (yolo), with no guard. Returns its ID.
 */
export async function startAgent(
  ctx: RoutineContext,
  id: string | null,
  name: string,
  choice: AgentChoice,
): Promise<string> {
  const { harness } = await readProfile(choice.profile, ctx.env);
  await ensureWorkspace(ctx);
  const options = keeperStartOptions(ctx.folder, id, name, choice, harness);
  const out = await amaCommand(
    ctx,
    ["agent", "start", "--json"],
    JSON.stringify(options),
  );
  return (JSON.parse(out) as { id: string }).id;
}

/** The keeper's first prompt. Its instructions are the skill `keeper`. */
function keeperPrompt(
  ctx: RoutineContext,
  sandbox: boolean,
  task: string | null,
): string {
  const start =
    task === null
      ? `If the routine is new, start by asking him what it should watch for and do. If it runs already, as one that he made without a keeper, read its files and its log book (\`ama routine log ${ctx.name}\`) first, and ask him what he wants from you.`
      : `He said what it should do:

${task}

Find out first what you can by yourself, such as which tools and logins this machine has for it. Then ask him only what is left.`;
  return `You are the keeper of the routine ${ctx.name}: you build it with Robert, rehearse it, hand it to him to turn on, and fix it when he asks. Your folder is the routine's folder, ${ctx.folder}, in the machine's repo of routines.

Run \`ama skill keeper\` first, and read all of it: it says how a routine works, what you write, and in which order.

Robert made the routine ${sandbox ? "in the sandbox: its runs write only their own files and reach no domain, unless SANDBOX.yaml adds some" : "outside the sandbox: its runs have all of his rights, and may use any harness"}. ${start}`;
}
