// The Start dialog's routes: they start an agent with `ama agent start`
// through the machine's client (machine.ts). BRIEF.org, "Profiles and the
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
// A start in a new workspace can name a `session` in place of the profile
// and the folder: the ID of a Claude, Codex, Pi, or Antigravity session, such
// as one that a terminal started, or a Pi session file's path. The new agent
// continues it with the profile whose config folder holds it, in the folder
// that it ran in (findSession); for Antigravity, the new agent continues a
// copy in its own data folder so the source stays untouched.
// `name` names the agent. The
// start sends the whole profile of config.yaml, with its permission mode
// and the model and effort of config.yaml's agent-models. Both routes
// answer {workspace, agentId}, or the reason of a failed start with the end of
// the runner's log.

import { basename } from "node:path";
import { type ModelSetting, readModel } from "../conversation/model.ts";
import { onMachine } from "../conversation/query.ts";
import {
  CONFIG_VARIABLES,
  findTranscript,
  runScript,
} from "../conversation/read.ts";
import { geminiDirFlag } from "../runner/antigravity.ts";
import { isName } from "../runner/paths.ts";
import type { ProfileConfig } from "../runner/profiles.ts";
import type { Conversation } from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import { findMachine, labelError } from "../view/view.ts";
import { findFolder, isFolder, isLabel, MAX_LABEL_LENGTH } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import { checkEnvrc } from "./direnv.ts";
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
  const newWorkspace = path.workspace === undefined;
  const session: unknown = body?.session;
  const resume = session !== undefined;
  if (resume && !(newWorkspace && isSession(session))) {
    return errorResponse(
      400,
      "session must be the ID of a session or the path of a Pi session file, in a new workspace",
    );
  }
  const name = body?.profile;
  const profile =
    typeof name === "string" && Object.hasOwn(profiles, name)
      ? profiles[name]
      : undefined;
  if (!resume && !profile) {
    return errorResponse(
      400,
      `profile must be ${Object.keys(profiles).join(", ")}`,
    );
  }
  const { id, workspaceId, workspaceLabel, folder, after } = body;
  const agentName = body.name;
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
  if (!resume && !isFolder(folder)) {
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
  let found: FoundSession | null = null;
  let cwd: string | null;
  try {
    found = resume ? await findSession(target, machine, session, store) : null;
    cwd = found ? found.cwd : resume ? null : await findFolder(target, folder);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  if (cwd === null) {
    return errorResponse(
      400,
      resume
        ? `no profile of ${target.label} has the session ${session}`
        : `${target.label} has no folder ${folder}`,
    );
  }
  const blocked = await checkEnvrc(target, cwd, body?.allowEnvrc === true);
  if (blocked) return blocked;
  const workspace: string = newWorkspace ? workspaceId : path.workspace;
  const machineMeta = store.isMetaCapable(target.id);
  // For older machines without machine-side metadata, keep labels in the
  // dashboard store before the start (the watch can list the agent before the
  // start answers). For meta-capable machines, pass labels directly to the
  // machine's `workspace create` / `agent start`.
  if (!machineMeta && labels.length > 0 && newWorkspace) {
    store.changeLabels(lineKey(target.id, workspace), labels, []);
    save();
  } else if (!machineMeta && labels.length > 0) {
    store.labelStarted(target.id, id, labels);
  }
  return startAgent(machine, store, {
    id,
    // A start without a session has the profile.
    name: found?.name ?? name,
    profile: found?.profile ?? (profile as ProfileConfig),
    cwd,
    workspace,
    agentName,
    ...(machineMeta && !newWorkspace && labels.length > 0 && { labels }),
    ...(found &&
      (found.fork
        ? { fork: found.conversation }
        : { continue: found.conversation })),
    ...(found?.model && { model: found.model }),
    ...(newWorkspace && {
      create: {
        name: workspaceLabel?.trim() || basename(cwd) || cwd,
        // A workspace that went in the meantime leaves the new one last.
        ...(listed.some((w) => w.id === after) && { after }),
        ...(machineMeta && labels.length > 0 && { labels }),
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
    /** Hand-set labels to attach to the new agent on meta-capable machines. */
    labels?: string[];
    /** A new workspace's name, the workspace that it goes after, and its folder, by default the agent's. */
    create?: {
      name: string;
      after?: string;
      folder?: string;
      labels?: string[];
    };
    /** The conversation to continue, as `ama agent start --continue` takes it. */
    continue?: string | Conversation;
    /** The conversation to fork, as `ama agent start --fork` takes it. */
    fork?: string | Conversation;
    /** The model and effort that the conversation used, when the harness forgets them. */
    model?: ModelSetting;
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
    // A conversation keeps the model that it has, as a worker's does.
    const models =
      start.model ??
      (profile.harness === "fake" || start.continue || start.fork
        ? null
        : store.getConfig().agentModels[profile.harness]);
    await machine.run(
      ["agent", "start", "--json"],
      json({
        id,
        profile: runnerProfile(name, profile),
        folder: cwd,
        workspace,
        ...(start.continue && { continue: start.continue }),
        ...(start.fork && { fork: start.fork }),
        ...(agentName?.trim() && { name: agentName.trim() }),
        ...(start.labels?.length && { labels: start.labels }),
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

/** A session's ID, or the absolute path of a Pi session file. */
function isSession(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(value) ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds control characters
      /^\/[^\x00-\x1f\x7f]*\.jsonl$/.test(value))
  );
}

/** What a start continues, as findSession finds it. */
interface FoundSession {
  /** The profile's name in config.yaml. */
  name: string;
  profile: ProfileConfig;
  /** The folder that the session ran in. */
  cwd: string;
  /** The session as `ama agent start --continue` or `--fork` takes it. */
  conversation: string | Conversation;
  /** Antigravity continues a copy in the new agent's own data folder. */
  fork?: boolean;
  /**
   * The model and effort that an Antigravity session used last: agy resumes
   * a conversation in a new process with its default model (E1).
   */
  model?: ModelSetting;
}

/**
 * The transcript's first "cwd" field: Claude writes it on each line, Codex
 * in its session_meta line, and Pi in its header line. A quote or a
 * backslash in the folder's name comes escaped.
 */
const CWD_FIELD = String.raw`grep -m 1 -o -E '"cwd":"([^"\\]|\\.)*"' "$f" || true`;

/**
 * Finds the session in the config folder of each profile, config.yaml's
 * default-agent first, as the Start dialog orders them, and reads the
 * folder that it ran in from its transcript (or, for Antigravity, from its
 * read-only SQLite store in `antigravity-cli` or `ama/<agent ID>`). Null when
 * no profile's folder holds the session.
 * lessismore: a Pi session file's path goes to the first Pi profile, also
 * when it lies in another Pi profile's folder. Revisit when Robert has two
 * Pi profiles.
 */
async function findSession(
  target: Target,
  machine: MachineClient,
  session: string,
  store: Store,
): Promise<FoundSession | null> {
  const { profiles, defaultAgent } = store.getConfig();
  const names = Object.keys(profiles).sort(
    (a, b) => Number(b === defaultAgent) - Number(a === defaultAgent),
  );
  const isPath = session.startsWith("/");
  const checkedGemini = new Set<string>();
  for (const name of names) {
    const profile = profiles[name] as ProfileConfig;
    if (isPath && profile.harness !== "pi") continue;
    if (profile.harness === "antigravity") {
      const geminiDir = geminiDirFlag(profile.args);
      const key = geminiDir ?? "";
      if (checkedGemini.has(key)) continue;
      checkedGemini.add(key);
      const result = JSON.parse(
        await machine.run(
          ["agent", "find-antigravity"],
          JSON.stringify({ session, geminiDir }),
        ),
      ) as { found?: { configDir: string; cwd: string } | null };
      if (!result.found) continue;
      const conversation: Conversation = {
        source: "ama:antigravity",
        agent: "antigravity",
        kind: "id",
        value: session,
        configDir: result.found.configDir,
      };
      return {
        name,
        profile,
        cwd: result.found.cwd,
        conversation,
        fork: true,
        model: await onMachine(target.ssh, "model", { conversation }, () =>
          readModel({ conversation }, target.ssh),
        ),
      };
    }
    const variable = CONFIG_VARIABLES[profile.harness];
    const find = findTranscript({
      agent: profile.harness,
      kind: isPath ? "path" : "id",
      value: session,
      configDir: (variable && profile.env[variable]) || "",
    });
    if (!find) continue;
    const output = await runScript(
      `${find}\nprintf '%s\\n' "$f"\n${CWD_FIELD}\n`,
      target.ssh,
      undefined,
      `looking for the session on ${target.label}`,
    );
    if (output === null) continue;
    const [file = "", field] = output.split("\n");
    const cwd = field ? JSON.parse(`{${field}}`).cwd : null;
    if (typeof cwd !== "string") throw new Error(`${file} names no folder`);
    const conversation = profile.harness === "pi" ? file : session;
    return { name, profile, cwd, conversation };
  }
  return null;
}

/**
 * The machine that a start of a meta or scratch agent names in its body's
 * `machine`, by ID or label, or this machine without one, with its client;
 * or the error answer.
 */
export function startMachine(
  name: unknown,
  targets: Target[],
  machines: Map<string, MachineClient>,
): { target: Target; machine: MachineClient } | Response {
  if (name !== undefined && typeof name !== "string") {
    return errorResponse(400, "machine must be a machine's ID or label");
  }
  const target =
    name !== undefined
      ? findMachine(targets, name)
      : targets.find((t) => t.ssh === null);
  if (!target) return errorResponse(404, "no such machine");
  const machine = machines.get(target.id);
  if (!machine) return errorResponse(502, `${target.label} has no client`);
  return { target, machine };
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
 * a proxy has for Robert's threads from before Codex 0.150 (BRIEF.org,
 * "Codex's app-server").
 */
function explain(reason: string): string {
  return /Cannot change this thread's model provider/.test(reason)
    ? `This profile cannot continue the Codex thread: the thread was recorded with another model provider, and Codex refuses to switch it. Continue it in a terminal with the provider it names.\n\n${reason}`
    : reason;
}
