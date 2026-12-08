// The action "Start meta agent" (BRIEF.org, "Meta agents"): POST
// /api/meta-agents {id, workspaceId, profile?}. A meta agent changes this app
// while it runs. It gets a git worktree of config.yaml's meta-repo at the head
// of the branch live, a meta profile (meta by default, or meta-<x>), and its
// instructions: the section "Changing the running app" of the repo's AGENTS.md,
// which every harness reads in the worktree, and the app's skill live, which
// that section has it read through `ama skill live`.
//
// The worktree goes next to the repo, as <repo>.meta-<id>, on a new branch
// meta-<id>, by the agent's ID. Every meta agent starts in the workspace
// "ama meta", named "meta <n>" with the next number. The first one makes the
// workspace, at the end, with the repo as its folder. The action works for
// this machine only, since the repo and its branch live are here. When a
// meta agent closes on request, the worktree and the branch go
// (removeMetaWorktree).
//
// direnv has not allowed a new worktree's .envrc, and a start refuses such a
// folder (src/runner/environment.ts). The .envrc is the one of the code that
// already runs live as Robert, so the action allows it.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { LiveError, liveHead } from "../live/apply.ts";
import { git, tryRun } from "../live/code.ts";
import { type Env, isName } from "../runner/paths.ts";
import { isMetaProfile, META_PROFILE } from "../runner/profiles.ts";
import type { AgentRecord } from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import { errorResponse } from "./checks.ts";
import type { MachineClient, Target } from "./machine.ts";
import { started } from "./resume.ts";
import { startAgent } from "./start.ts";
import type { Store } from "./state.ts";

/** The workspace of every meta agent. */
const WORKSPACE = "ama meta";

/** Answers a start of a meta agent. The caller has checked the request. */
export async function startMetaAgent(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
): Promise<Response> {
  const { metaRepo: repo, profiles } = store.getConfig();
  const here = targets.find((t) => t.ssh === null);
  const machine = here && machines.get(here.id);
  if (!repo || !profiles.meta || !machine) {
    return errorResponse(
      400,
      "config.yaml names no meta-repo, so the dashboard starts no meta agent",
    );
  }
  const body = await req.json().catch(() => undefined);
  const { id, workspaceId, profile = META_PROFILE } = body ?? {};
  if (![id, workspaceId].every((v) => typeof v === "string" && isName(v))) {
    return errorResponse(
      400,
      "id and workspaceId must be 1 to 32 lowercase letters, digits, and -",
    );
  }
  if (
    typeof profile !== "string" ||
    !isMetaProfile(profile) ||
    !Object.hasOwn(profiles, profile)
  ) {
    return errorResponse(
      400,
      "profile must name a meta profile of config.yaml",
    );
  }
  // The worktree, the start, and the runner's first state can take longer
  // than Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  const branch = `meta-${id}`;
  const folder = `${repo}.${branch}`;
  // A start that is sent again finds its worktree.
  if (!existsSync(folder)) {
    try {
      const live = await liveHead(repo, process.env);
      const add = ["worktree", "add", "--quiet", "-b", branch, folder, live];
      await git(repo, add, process.env);
    } catch (err) {
      const status = err instanceof LiveError ? 400 : 502;
      return errorResponse(status, `${repo}: ${errorMessage(err)}`);
    }
  }
  // Also at a start that is sent again, whose first try may have ended here.
  await allowEnvrc(folder, process.env);
  const target = store.state().targets.find((t) => t.id === here.id);
  const shared = target?.workspaces.find((w) => w.label === WORKSPACE);
  const workspace = shared?.id ?? workspaceId;
  const answer = await startAgent(machine, store, {
    id,
    name: profile,
    profile: profiles[profile] as (typeof profiles)[string],
    cwd: folder,
    workspace,
    agentName: nextName("meta", target?.agents ?? []),
    ...(!shared && { create: { name: WORKSPACE, folder: repo } }),
  });
  // Every page opens the conversation from the answer (src/page/agent-starts.ts).
  return answer.ok ? started(store, here, workspace, id) : answer;
}

/**
 * The name of the next meta or scratch agent: "<kind> <n>", with n one more
 * than the highest of the open agents that have such a name, or "<kind> 1".
 * A start that is sent again keeps its agent's name, since it starts none.
 * lessismore: two starts within the seconds before the store lists the
 * first agent get the same name. Revisit when Robert starts them that
 * quickly.
 */
export function nextName(
  kind: "meta" | "scratch",
  agents: { record: { name?: string } }[],
): string {
  const pattern = new RegExp(`^${kind} (\\d+)$`);
  const numbers = agents.map((agent) =>
    Number(pattern.exec(agent.record.name ?? "")?.[1] ?? 0),
  );
  return `${kind} ${Math.max(0, ...numbers) + 1}`;
}

/**
 * Lets direnv load the folder's .envrc, when it has one. A failure shows in
 * the start, which names the file that is not allowed.
 */
export async function allowEnvrc(folder: string, env: Env): Promise<void> {
  if (!existsSync(join(folder, ".envrc"))) return;
  const direnv = Bun.which("direnv", { PATH: env.PATH ?? "" });
  if (direnv) await tryRun([direnv, "allow"], folder, env);
}

/**
 * Whether a close on request removes the meta agent's worktree
 * <repo>.meta-<id>: when nothing of it gets lost, as the worktree holds no
 * changes, and live holds each commit of its branch meta-<id>, as after an
 * apply.
 */
export async function metaWorktreeGoes(
  repo: string,
  record: Pick<AgentRecord, "id" | "cwd">,
  env: Env,
): Promise<boolean> {
  const branch = `meta-${record.id}`;
  const folder = `${repo}.${branch}`;
  if (record.cwd !== folder || !existsSync(folder)) return false;
  const changes = await git(folder, ["status", "--porcelain"], env);
  const ancestor = ["merge-base", "--is-ancestor", branch, "live"];
  const merged = (await tryRun(["git", ...ancestor], repo, env)).code === 0;
  return !changes.trim() && merged;
}

/**
 * Removes the worktree and the branch of a meta agent that closed on
 * request, when metaWorktreeGoes; else both stay. An agent that closed in
 * another way, such as by a machine's restart, keeps them, since its resume
 * needs the folder. `endWaits` runs first, since a wait could not resume
 * the agent without its folder (S28); when it fails, the worktree stays. A
 * failure only shows in the log: the folder stays as it was.
 */
export async function removeMetaWorktree(
  repo: string,
  record: Pick<AgentRecord, "id" | "cwd" | "closed">,
  env: Env,
  endWaits: () => Promise<void>,
): Promise<void> {
  if (record.closed?.by !== "request") return;
  const branch = `meta-${record.id}`;
  const folder = `${repo}.${branch}`;
  try {
    if (!(await metaWorktreeGoes(repo, record, env))) return;
    await endWaits();
    await git(repo, ["worktree", "remove", folder], env);
    await git(repo, ["branch", "-D", branch], env);
  } catch (err) {
    console.error(`removing ${folder}: ${errorMessage(err)}`);
  }
}
