// The action "Start scratch agent" (BRIEF.org, "Scratch agents"): POST
// /api/scratch-agents {id, workspaceId, profile, machine?}. A scratch agent is
// a throwaway agent for a quick question. It starts on the named machine (or
// this machine when omitted), with the profile that Robert picks, in a new
// folder <scratch-dir>/<id>, in the workspace "*scratch*", named "scratch <n>"
// with the next number. The first one makes the workspace, at the end, with
// scratch-dir as its folder. The store labels each agent whose folder is under
// scratch-dir scratch (Store.ruleLabels). When a scratch agent closes on
// request, its folder goes (removeScratchFolder), and its waits with it.

import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { runScript, shellQuote } from "../conversation/read.ts";
import { isName } from "../runner/paths.ts";
import type { AgentRecord } from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import { findMachine } from "../view/view.ts";
import { errorResponse } from "./checks.ts";
import type { MachineClient, Target } from "./machine.ts";
import { nextName } from "./meta.ts";
import { started } from "./resume.ts";
import { startAgent } from "./start.ts";
import type { Store } from "./state.ts";

/** The workspace of every scratch agent. */
const WORKSPACE = "*scratch*";

/** config.yaml's scratch-dir as a path on this machine, with "~/" from the home folder. */
export const scratchFolder = (dir: string) =>
  dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir;

/** A shell expression for config.yaml's scratch-dir on a remote machine. */
function remoteScratchBase(dir: string): string {
  const trimmed = dir.replace(/\/+$/, "");
  if (trimmed === "~") return '"$HOME"';
  if (trimmed.startsWith("~/"))
    return `"$HOME"/${shellQuote(trimmed.slice(2))}`;
  return shellQuote(trimmed);
}

/** Creates the scratch folder on `target`, returning the resolved base and folder paths. */
async function makeScratchFolder(
  scratchDir: string,
  id: string,
  target: Target,
): Promise<{ base: string; folder: string }> {
  if (target.ssh === null) {
    const base = scratchFolder(scratchDir);
    const folder = join(base, id);
    // A start that is sent again finds its folder.
    await mkdir(folder, { recursive: true });
    return { base, folder };
  }
  const baseExpr = remoteScratchBase(scratchDir);
  const script = `base=${baseExpr}\nfolder="$base"/${shellQuote(id)}\nmkdir -p -- "$folder" || exit 1\nprintf '%s\\n%s\\n' "$base" "$folder"\n`;
  const output = await runScript(
    script,
    target.ssh,
    undefined,
    `creating scratch folder on ${target.label}`,
  );
  const [base = "", folder = ""] = (output ?? "").split("\n");
  if (!base || !folder) {
    throw new Error(`could not create scratch folder on ${target.label}`);
  }
  return { base, folder };
}

/** Answers a start of a scratch agent. The caller has checked the request. */
export async function startScratchAgent(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
): Promise<Response> {
  const { scratchDir, profiles } = store.getConfig();
  const body = await req.json().catch(() => undefined);
  const { id, workspaceId, profile, machine: machineName } = body ?? {};
  if (machineName !== undefined && typeof machineName !== "string") {
    return errorResponse(400, "machine must be a machine's ID or label");
  }
  const target =
    machineName !== undefined
      ? findMachine(targets, machineName)
      : targets.find((t) => t.ssh === null);
  const machine = target && machines.get(target.id);
  if (!target) return errorResponse(404, "no such machine");
  if (!machine) return errorResponse(502, `${target.label} has no client`);
  if (![id, workspaceId].every((v) => typeof v === "string" && isName(v))) {
    return errorResponse(
      400,
      "id and workspaceId must be 1 to 32 lowercase letters, digits, and -",
    );
  }
  if (typeof profile !== "string" || !Object.hasOwn(profiles, profile)) {
    return errorResponse(400, "profile must name a profile of config.yaml");
  }
  // The start and the runner's first state can take longer than Bun's 10 s
  // limit for a request without traffic.
  server.timeout(req, 0);
  let base: string;
  let folder: string;
  try {
    ({ base, folder } = await makeScratchFolder(scratchDir, id, target));
  } catch (err) {
    return errorResponse(502, `${scratchDir}: ${errorMessage(err)}`);
  }
  const targetState = store.state().targets.find((t) => t.id === target.id);
  const shared = targetState?.workspaces.find((w) => w.label === WORKSPACE);
  const workspace = shared?.id ?? workspaceId;
  const answer = await startAgent(machine, store, {
    id,
    name: profile,
    profile: profiles[profile] as (typeof profiles)[string],
    cwd: folder,
    workspace,
    agentName: nextName("scratch", targetState?.agents ?? []),
    ...(!shared && { create: { name: WORKSPACE, folder: base } }),
  });
  // Every page opens the conversation from the answer (src/page/agent-starts.ts).
  return answer.ok ? started(store, target, workspace, id) : answer;
}

/** Whether the agent works in its scratch folder <scratch-dir>/<id> on its machine. */
export function inScratchFolder(
  scratchDir: string,
  record: Pick<AgentRecord, "id" | "cwd">,
  ssh: string[] | null,
): boolean {
  if (!record.cwd) return false;
  if (ssh === null)
    return record.cwd === join(scratchFolder(scratchDir), record.id);
  const trimmed = scratchDir.replace(/\/+$/, "");
  const matches =
    trimmed === "~"
      ? record.cwd.endsWith(`/${record.id}`)
      : trimmed.startsWith("~/")
        ? record.cwd.endsWith(`/${trimmed.slice(2)}/${record.id}`)
        : record.cwd === `${trimmed}/${record.id}`;
  return matches && isName(record.id);
}

/**
 * Removes the folder <scratch-dir>/<id> of a scratch agent that closed on
 * request, with all that the agent left in it. An agent that closed in
 * another way, such as by a machine's restart, keeps it, since its resume
 * needs the folder. `endWaits` runs first, since a wait could not resume
 * the agent without its folder (S28); when it fails, the folder stays. A
 * failure only shows in the log.
 */
export async function removeScratchFolder(
  scratchDir: string,
  record: Pick<AgentRecord, "id" | "cwd" | "closed">,
  ssh: string[] | null,
  endWaits: () => Promise<void>,
): Promise<void> {
  if (
    record.closed?.by !== "request" ||
    !inScratchFolder(scratchDir, record, ssh)
  )
    return;
  const folder = `folder=${remoteScratchBase(scratchDir)}/${shellQuote(record.id)}\n[ "$folder" = ${shellQuote(record.cwd)} ] || exit 1\n`;
  try {
    if (ssh === null) {
      if (!existsSync(record.cwd)) return;
      await endWaits();
      await rm(record.cwd, { recursive: true, force: true });
      return;
    }
    const there = await runScript(
      `${folder}[ -d "$folder" ] && echo yes\n`,
      ssh,
      undefined,
      `looking at ${record.cwd}`,
    ).catch(() => null);
    if (there?.trim() !== "yes") return;
    await endWaits();
    await runScript(
      `${folder}rm -rf -- "$folder"\n`,
      ssh,
      undefined,
      `removing ${record.cwd}`,
    );
  } catch (err) {
    console.error(`removing ${record.cwd}: ${errorMessage(err)}`);
  }
}
