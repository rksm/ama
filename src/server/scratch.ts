// The action "Start scratch agent" (BRIEF.org, "Scratch agents"): POST
// /api/scratch-agents {id, workspaceId, profile}. A scratch agent is a
// throwaway agent for a quick question. It starts on this machine, with the
// profile that Robert picks, in a new folder <scratch-dir>/<id>, in the
// workspace "*scratch*", named "scratch <n>" with the next number. The
// first one makes the workspace, at the end, with scratch-dir as its
// folder. The store labels each agent whose folder is under scratch-dir
// scratch (Store.ruleLabels). When a scratch agent closes on request, its
// folder goes (removeScratchFolder).

import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isName } from "../runner/paths.ts";
import type { AgentRecord } from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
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

/** Answers a start of a scratch agent. The caller has checked the request. */
export async function startScratchAgent(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
): Promise<Response> {
  const { scratchDir, profiles } = store.getConfig();
  const here = targets.find((t) => t.ssh === null);
  const machine = here && machines.get(here.id);
  if (!machine) return errorResponse(502, "this machine has no client");
  const body = await req.json().catch(() => undefined);
  const { id, workspaceId, profile } = body ?? {};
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
  const base = scratchFolder(scratchDir);
  const folder = join(base, id);
  // A start that is sent again finds its folder.
  try {
    await mkdir(folder, { recursive: true });
  } catch (err) {
    return errorResponse(502, `${folder}: ${errorMessage(err)}`);
  }
  const target = store.state().targets.find((t) => t.id === here.id);
  const shared = target?.workspaces.find((w) => w.label === WORKSPACE);
  const workspace = shared?.id ?? workspaceId;
  const answer = await startAgent(machine, store, {
    id,
    name: profile,
    profile: profiles[profile] as (typeof profiles)[string],
    cwd: folder,
    workspace,
    agentName: nextName("scratch", target?.agents ?? []),
    ...(!shared && { create: { name: WORKSPACE, folder: base } }),
  });
  // Every page opens the conversation from the answer (src/page/agent-starts.ts).
  return answer.ok ? started(store, here, workspace, id) : answer;
}

/**
 * Removes the folder <scratch-dir>/<id> of a scratch agent that closed on
 * request, with all that the agent left in it. An agent that closed in
 * another way, such as by a machine's restart, keeps it, since its resume
 * needs the folder. A failure only shows in the log.
 */
export async function removeScratchFolder(
  scratchDir: string,
  record: Pick<AgentRecord, "id" | "cwd" | "closed">,
): Promise<void> {
  const folder = join(scratchFolder(scratchDir), record.id);
  if (record.closed?.by !== "request" || record.cwd !== folder) return;
  await rm(folder, { recursive: true, force: true }).catch((err) =>
    console.error(`removing ${folder}: ${errorMessage(err)}`),
  );
}
