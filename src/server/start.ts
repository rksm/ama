// The Start dialog's routes: they start an agent with `ama agent start`
// through the machine's client (machine.ts). RUNTIME.org, "Profiles and the
// environment", is the design.
//
// - POST /api/workspaces/<machine>/<workspace>/agents {profile, id, folder,
//   name, labels}: in the workspace
// - POST /api/workspaces/<machine> {profile, id, workspaceId, folder, after,
//   workspaceLabel, name, labels}: in a new workspace, right after the
//   workspace `after`, or at the end when `after` is null or gone
//
// The page names the agent's ID and a new workspace's ID, so a start that is
// tried again starts no second agent and makes no second workspace.
// `name` names the agent. The
// start sends the whole profile of config.yaml, with its permission mode
// and the model and effort of config.yaml's agent-models. Both routes
// answer {workspace, agentId}, or the reason of a failed start with the end of
// the runner's log.

import { basename } from "node:path";
import { isName } from "../runner/paths.ts";
import type { ProfileConfig } from "../runner/profiles.ts";
import { errorMessage } from "../shared/errors.ts";
import { findMachine, labelError } from "../view/view.ts";
import { findFolder, isFolder, isLabel, MAX_LABEL_LENGTH } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { MachineClient, Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import { lineKey, type Store } from "./state.ts";

/** Answers a start. The caller has checked the request. */
export async function startRoute(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; workspace?: string },
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
  save: () => void,
): Promise<Response> {
  const target = findMachine(targets, path.machine);
  const machine = target && machines.get(target.id);
  if (!target || !machine) return errorResponse(404, "no such machine");
  const body = await req.json().catch(() => undefined);
  const { profiles } = store.getConfig();
  const name = body?.profile;
  const profile =
    typeof name === "string" && Object.hasOwn(profiles, name)
      ? profiles[name]
      : undefined;
  if (!profile) {
    return errorResponse(
      400,
      `profile must be ${Object.keys(profiles).join(", ")}`,
    );
  }
  const { id, workspaceId, workspaceLabel, folder, after } = body;
  const agentName = body.name;
  const newWorkspace = path.workspace === undefined;
  const badId = [id, ...(newWorkspace ? [workspaceId] : [])].find(
    (v) => typeof v !== "string" || !isName(v),
  );
  if (badId !== undefined) {
    return errorResponse(
      400,
      "id and workspaceId must be 1 to 32 lowercase letters, digits, and -",
    );
  }
  if (!isLabel(agentName) || !isLabel(workspaceLabel)) {
    return errorResponse(
      400,
      `name and workspaceLabel must be at most ${MAX_LABEL_LENGTH} characters, without control characters`,
    );
  }
  const labels: unknown = body.labels ?? [];
  if (!Array.isArray(labels)) {
    return errorResponse(400, "labels must be a list of labels");
  }
  const labelProblem = labels.map(labelError).find((e) => e !== null);
  if (labelProblem) return errorResponse(400, labelProblem);
  if (!isFolder(folder)) {
    return errorResponse(
      400,
      "folder must be an absolute path, or ~ or a path that starts with ~/",
    );
  }
  const listed =
    store.state().targets.find((t) => t.id === target.id)?.workspaces ?? [];
  if (!newWorkspace && !listed.some((w) => w.id === path.workspace)) {
    return errorResponse(404, "no such workspace");
  }
  if (newWorkspace && after !== null && typeof after !== "string") {
    return errorResponse(400, "after must be a workspace ID or null");
  }

  // The folder check, the start, and the runner's first state can take
  // longer than Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  let cwd: string | null;
  try {
    cwd = await findFolder(target, folder);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  if (cwd === null) {
    return errorResponse(400, `${target.label} has no folder ${folder}`);
  }
  const workspace: string = newWorkspace ? workspaceId : path.workspace;
  // The labels go on before the start: the watch can list the new agent,
  // and with it its workspace, before the start answers, and a quiet agent
  // brings no later snapshot that would take an agent's labels.
  if (labels.length > 0 && newWorkspace) {
    store.changeLabels(lineKey(target.id, workspace), labels, []);
    save();
  } else if (labels.length > 0) {
    store.labelStarted(target.id, id, labels);
  }
  return startAgent(machine, store, {
    id,
    name,
    profile,
    cwd,
    workspace,
    agentName,
    ...(newWorkspace && {
      create: {
        name: workspaceLabel?.trim() || basename(cwd) || cwd,
        // A workspace that went in the meantime leaves the new one last.
        ...(listed.some((w) => w.id === after) && { after }),
      },
    }),
  });
}

/**
 * Starts the agent in the workspace, and makes the workspace first when
 * `create` names it. Answers {workspace, pane}, or the reason of a failed
 * start with the end of the runner's log.
 */
export async function startAgent(
  machine: MachineClient,
  store: Store,
  start: {
    id: string;
    /** The profile's name in config.yaml. */
    name: string;
    profile: ProfileConfig;
    cwd: string;
    workspace: string;
    /** The agent's own name. Without one, the machine names it. */
    agentName?: string;
    /** A new workspace's name, the workspace that it goes after, and its folder, by default the agent's. */
    create?: { name: string; after?: string; folder?: string };
  },
): Promise<Response> {
  const { id, name, profile, cwd, workspace, agentName, create } = start;
  // Words with any text go on stdin, which the machine client passes as it is.
  const json = (options: object) => JSON.stringify(options);
  try {
    if (create) {
      await machine.run(
        ["workspace", "create", "--json"],
        json({ id: workspace, folder: cwd, ...create }),
      );
    }
    const models =
      profile.harness === "fake"
        ? null
        : store.getConfig().agentModels[profile.harness];
    await machine.run(
      ["agent", "start", "--json"],
      json({
        id,
        profile: runnerProfile(name, profile),
        folder: cwd,
        workspace,
        ...(agentName?.trim() && { name: agentName.trim() }),
        ...(models?.model && { model: models.model }),
        ...(models?.effort && { effort: models.effort }),
        ...(profile.permissionMode && {
          "permission-mode": profile.permissionMode,
        }),
      }),
    );
  } catch (err) {
    return failedStart(machine, id, err);
  }
  return Response.json({ workspace, agentId: id });
}

/**
 * The profile of a runner's agent as config.yaml has it now, or undefined
 * when config.yaml no longer names it for the agent's harness: a profile of
 * another harness cannot go on with the conversation.
 */
export function currentProfile(
  agent: RecordView,
  profiles: Record<string, ProfileConfig>,
): ProfileConfig | undefined {
  const name = agent.runner.profile;
  const profile = Object.hasOwn(profiles, name) ? profiles[name] : undefined;
  return profile?.harness === agent.harness ? profile : undefined;
}

/** The whole profile, as `ama agent start --json` and `--profile -` take it. */
export function runnerProfile(name: string, profile: ProfileConfig) {
  const { harness, command, args, env } = profile;
  return { harness, name, command, args, env };
}

/**
 * The answer to a start, a resume, or a restart that failed. It fails with
 * the record's closed reason or the runner's journal, and the runner's log
 * says what the harness did.
 */
export async function failedStart(
  machine: MachineClient,
  id: string,
  err: unknown,
): Promise<Response> {
  const log = await machine.run(["agent", "log", id]).catch(() => "");
  const tail = log.trim() ? `\n\nThe end of the runner's log:\n${log}` : "";
  return errorResponse(502, `${explain(errorMessage(err))}${tail}`);
}

/**
 * The reason of a failed start, with what it means for a refusal that
 * Codex words in its own terms. Codex refuses to continue a thread under
 * another model provider than the one that recorded it, as a profile with
 * a proxy has for Robert's threads from before Codex 0.150 (RUNTIME.org,
 * "Facts", Codex).
 */
function explain(reason: string): string {
  return /Cannot change this thread's model provider/.test(reason)
    ? `This profile cannot continue the Codex thread: the thread was recorded with another model provider, and Codex refuses to switch it. Continue it in a terminal with the provider it names.\n\n${reason}`
    : reason;
}
