// Resume and Restart of a runner's agent, and the Resume of a closed agent
// from before the cutover, through the machine client (machine.ts), in
// place of the Herdr calls of resumeClosed in closed.ts. RUNTIME.org,
// "Closed agents, Resume, Restart, and a reboot", is the design.
//
// A runner's agent comes back under its ID, so its labels, its summary, and
// its workspace hang on it as before. Its runner counts its resume as a
// status change, which would end a silence, so the silence moves to the
// resumed record's count. Resume and Restart send the profile as
// config.yaml has it now, unless config.yaml no longer names it.
//
// A closed agent from before the cutover has no folder on the machine. Its
// Resume starts a new agent on its conversation, with the default profile
// of its harness, in the first workspace of its old name, or in a new one.

import { basename } from "node:path";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import type { AgentRecord, Workspace } from "../runner/record.ts";
import { findFolder } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { ClosedEntry } from "./closed.ts";
import type { ConversationReader } from "./conversation.ts";
import type { MachineClient } from "./machine.ts";
import { failedStart, runnerProfile } from "./start.ts";
import { type Store, summaryKey } from "./state.ts";

/** How long a resume waits for the watch to list the agent. */
const LISTED_WAIT_MS = 10_000;
/** The harnesses that a closed agent from before the cutover can continue in. */
export const CONTINUED = ["claude", "codex", "pi"];

/**
 * Starts the runner of the agent again: `resume` for a closed agent, and
 * `restart` for an open one, whose runner may hang or be too old. Answers
 * where the agent runs, with its conversation page's path, or the reason
 * with the end of the runner's log.
 */
export async function reopenRunner(
  how: "resume" | "restart",
  agent: HerdrAgent,
  target: Target,
  machine: MachineClient,
  store: Store,
  save: () => void,
): Promise<Response> {
  const id = agent.pane_id;
  const key = summaryKey(target.id, agent);
  const silence = store.silenceOf(key);
  const name = agent.runner?.profile ?? "";
  const { profiles } = store.getConfig();
  const profile = Object.hasOwn(profiles, name) ? profiles[name] : undefined;
  // A profile of another harness cannot go on with the conversation, so
  // the record's own profile stays then.
  const current = profile?.harness === agent.agent ? profile : undefined;
  let record: AgentRecord;
  try {
    const output = await machine.run(
      ["agent", how, id, ...(current ? ["--profile", "-"] : [])],
      current ? JSON.stringify(runnerProfile(name, current)) : "",
    );
    record = JSON.parse(output);
  } catch (err) {
    return failedStart(machine, id, err);
  }
  if (silence) {
    store.carrySilence(key, silence, record.seq);
    save();
  }
  return started(store, target, record.workspace.id, id);
}

/**
 * Starts a new agent on the conversation of a closed agent from before the
 * cutover, with the default profile of its harness and the model and effort
 * that its transcript names last. Its labels go with it.
 */
export async function continueClosed(
  entry: ClosedEntry,
  target: Target,
  machine: MachineClient,
  store: Store,
  reader: Pick<ConversationReader, "readModel">,
): Promise<Response> {
  const { herdr } = entry;
  const session = herdr.agent_session;
  const { profiles } = store.getConfig();
  if (!session || !herdr.cwd || !CONTINUED.includes(session.agent)) {
    return errorResponse(409, "the dashboard cannot resume this agent");
  }
  const harness = session.agent;
  const profile = profiles[harness];
  if (profile?.harness !== harness) {
    return errorResponse(
      409,
      `config.yaml's profile ${harness} runs ${profile?.harness}, not ${harness}`,
    );
  }
  let cwd: string | null;
  try {
    cwd = await findFolder(target, herdr.cwd);
  } catch (err) {
    return errorResponse(502, message(err));
  }
  if (cwd === null) {
    return errorResponse(409, `${target.label} has no folder ${herdr.cwd}`);
  }
  const id = newId();
  try {
    const workspace = await workspaceNamed(
      machine,
      entry.workspaceLabel ?? basename(cwd),
      cwd,
    );
    // config.yaml's agent-models are for new agents only, as for Resume in Herdr.
    const { model, effort } = await reader.readModel(herdr, target.ssh);
    await machine.run(
      ["agent", "start", "--json"],
      JSON.stringify({
        id,
        profile: runnerProfile(harness, profile),
        folder: cwd,
        workspace,
        name: entry.tabLabel,
        continue: session.value,
        ...(model && { model }),
        ...(effort && { effort }),
        ...(profile.permissionMode && {
          "permission-mode": profile.permissionMode,
        }),
      }),
    );
    if (entry.labels.length) store.labelStarted(target.id, id, entry.labels);
    return started(store, target, workspace, id);
  } catch (err) {
    return failedStart(machine, id, err);
  }
}

/** The ID of the machine's first workspace of the name, or of a new one at the end. */
async function workspaceNamed(
  machine: MachineClient,
  name: string,
  folder: string,
): Promise<string> {
  const { workspaces } = JSON.parse(await machine.run(["agent", "list"])) as {
    workspaces: Workspace[];
  };
  const found = workspaces
    .toSorted((a, b) => a.order - b.order)
    .find((w) => w.name === name);
  if (found) return found.id;
  const id = newId();
  await machine.run(
    ["workspace", "create", "--json"],
    JSON.stringify({ id, name, folder }),
  );
  return id;
}

/**
 * Answers where the agent runs, once the watch lists it, so that its
 * conversation page finds it. An agent that closed at once has no page, so
 * the answer then names none.
 */
async function started(
  store: Store,
  target: Target,
  workspace: string,
  id: string,
): Promise<Response> {
  const shown = await listed(store, target.id, id, LISTED_WAIT_MS);
  return Response.json({
    workspace,
    pane: id,
    conversation: shown
      ? `/agents/${encodeURIComponent(target.label)}/${encodeURIComponent(id)}`
      : null,
  });
}

/** Whether the store lists an agent in the pane within `ms`. */
export function listed(
  store: Store,
  targetId: string,
  pane: string,
  ms: number,
): Promise<boolean> {
  if (store.agent(targetId, pane)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (found: boolean) => {
      clearTimeout(timer);
      stop();
      resolve(found);
    };
    const timer = setTimeout(() => done(false), ms);
    const stop = store.listen(() => {
      if (store.agent(targetId, pane)) done(true);
    });
  });
}

/** An agent's or a workspace's ID, as the pages make them. */
const newId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
