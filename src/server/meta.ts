// The action "Start meta agent" (BRIEF.org, "Meta agents"): POST
// /api/meta-agents {id, workspaceId, profile?, machine?}. A meta agent
// changes this app while it runs. It gets a git worktree of config.yaml's
// meta-repo at the head of the branch live, a meta profile (meta by
// default, or meta-<x>), and its instructions: the section "Changing the
// running app" of the repo's AGENTS.md, which every harness reads in the
// worktree, and the app's skill live, which that section has it read
// through `ama skill live`.
//
// It starts on the named machine (or this machine when omitted), in that
// machine's own checkout of the repo: meta-repo, or on another machine the
// same path under its home folder, since Syncthing keeps ~/projects/ai at
// the same place on each machine. The worktree goes next to the repo, as
// <repo>.meta-<id>, on a new branch meta-<id>, by the agent's ID. Every
// meta agent starts in its machine's workspace "ama meta", named "meta <n>"
// with the next number. The first one makes the workspace, at the end, with
// the repo as its folder. When a meta agent closes on request, the
// dashboard of its machine, where one runs, removes the worktree and the
// branch (removeMetaWorktree).
//
// direnv has not allowed a new worktree's .envrc, and a start refuses such a
// folder (src/runner/environment.ts). The .envrc is the one of the code that
// already runs live as Robert, so the action allows it.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { runScript, shellQuote } from "../conversation/read.ts";
import { git, tryRun } from "../live/code.ts";
import { type Env, isName } from "../runner/paths.ts";
import { isMetaProfile, META_PROFILE } from "../runner/profiles.ts";
import type { AgentRecord } from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import { errorResponse } from "./checks.ts";
import { checkEnvrc } from "./direnv.ts";
import type { MachineClient, Target } from "./machine.ts";
import { started } from "./resume.ts";
import { startAgent, startMachine } from "./start.ts";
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
  const { metaRepo, profiles } = store.getConfig();
  if (!metaRepo || !profiles.meta) {
    return errorResponse(
      400,
      "config.yaml names no meta-repo, so the dashboard starts no meta agent",
    );
  }
  const body = await req.json().catch(() => undefined);
  const { id, workspaceId, profile = META_PROFILE } = body ?? {};
  const picked = startMachine(body?.machine, targets, machines);
  if (picked instanceof Response) return picked;
  const { target, machine } = picked;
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
  let repo: string;
  let folder: string;
  try {
    ({ repo, folder } = await makeWorktree(metaRepo, `meta-${id}`, target));
  } catch (err) {
    return errorResponse(502, `${metaRepo}: ${errorMessage(err)}`);
  }
  // Also at a start that is sent again, whose first try may have ended here.
  const blocked = await checkEnvrc(target, folder, true);
  if (blocked) return blocked;
  const targetState = store.state().targets.find((t) => t.id === target.id);
  const shared = targetState?.workspaces.find((w) => w.label === WORKSPACE);
  const workspace = shared?.id ?? workspaceId;
  const answer = await startAgent(machine, store, {
    id,
    name: profile,
    profile: profiles[profile] as (typeof profiles)[string],
    cwd: folder,
    workspace,
    agentName: nextName("meta", targetState?.agents ?? []),
    ...(!shared && { create: { name: WORKSPACE, folder: repo } }),
  });
  // Every page opens the conversation from the answer (src/page/agent-starts.ts).
  return answer.ok ? started(store, target, workspace, id) : answer;
}

/**
 * Makes the worktree <repo>.<branch> on `target` from live's head, on a new
 * branch, unless it is there already, as for a start that is sent again.
 * Answers the repo and the worktree as paths on that machine. On another
 * machine, a meta-repo under this machine's home folder lies under that
 * machine's home folder.
 * lessismore: git runs in a checkout that Syncthing shares between the
 * machines, which can leave conflict copies in .git; Robert keeps the meta
 * agents of different machines apart. Revisit when conflict copies show up.
 */
async function makeWorktree(
  metaRepo: string,
  branch: string,
  target: Target,
): Promise<{ repo: string; folder: string }> {
  const home = `${homedir()}/`;
  const repo =
    target.ssh !== null && metaRepo.startsWith(home)
      ? `"$HOME"/${shellQuote(metaRepo.slice(home.length))}`
      : shellQuote(metaRepo);
  const noLive =
    "the repo has no branch live; run a first ama live apply on a detached HEAD at main";
  const script = [
    `repo=${repo}`,
    `folder="$repo".${shellQuote(branch)}`,
    'if [ ! -e "$folder" ]; then',
    `  git -C "$repo" rev-parse --verify --quiet 'refs/heads/live^{commit}' >/dev/null || { echo ${shellQuote(noLive)} >&2; exit 2; }`,
    `  git -C "$repo" worktree add --quiet -b ${shellQuote(branch)} "$folder" live >&2 || exit 2`,
    "fi",
    `printf '%s\n%s\n' "$repo" "$folder"`,
    "",
  ].join("\n");
  const output = await runScript(
    script,
    target.ssh,
    undefined,
    `making the worktree on ${target.label}`,
  );
  const [path = "", folder = ""] = (output ?? "").split("\n");
  if (!path || !folder) throw new Error(`no worktree on ${target.label}`);
  return { repo: path, folder };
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
