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
//
// A fork starts a new agent on a copy of an open agent's conversation, in
// the agent's workspace, with its profile, model, and effort.

import { basename } from "node:path";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import type { AgentRecord } from "../runner/record.ts";
import { findFolder } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { ClosedEntry } from "./closed.ts";
import type { ConversationReader } from "./conversation.ts";
import type { MachineClient } from "./machine.ts";
import { currentProfile, failedStart, runnerProfile } from "./start.ts";
import { type Store, summaryKey } from "./state.ts";
import { machineWorkspaces } from "./workspaces.ts";

/** How long a resume waits for the watch to list the agent. */
const LISTED_WAIT_MS = 10_000;
/** The harnesses that a closed agent from before the cutover can continue in, and the fake of the checks. */
export const CONTINUED = ["claude", "codex", "pi", "fake"];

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
  // Without one, the record's own profile stays.
  const current = currentProfile(agent, store.getConfig().profiles);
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
    // Before the start: the watch can list the agent before it answers.
    if (entry.labels.length) store.labelStarted(target.id, id, entry.labels);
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
    return started(store, target, workspace, id);
  } catch (err) {
    return failedStart(machine, id, err);
  }
}

/**
 * Starts a new agent on a fork of the agent's conversation, named `name` or
 * after its folder. The profile is the agent's as config.yaml has it now,
 * with that profile's permission mode.
 * lessismore: a fork of a Claude agent with a rewind that no turn followed
 * yet forks the whole conversation. Revisit when Robert forks such an agent.
 */
export async function forkRunner(
  agent: HerdrAgent,
  name: string | null,
  target: Target,
  machine: MachineClient,
  store: Store,
): Promise<Response> {
  const conversation = agent.agent_session?.value;
  if (!conversation || !agent.cwd) {
    return errorResponse(409, "the agent names no conversation to fork yet");
  }
  const profileName = agent.runner?.profile ?? "";
  const profile = currentProfile(agent, store.getConfig().profiles);
  if (!profile) {
    return errorResponse(
      409,
      `config.yaml no longer names the profile ${profileName} for ${agent.agent}`,
    );
  }
  const id = newId();
  const { model, effort } = agent.runner ?? {};
  try {
    await machine.run(
      ["agent", "start", "--json"],
      JSON.stringify({
        id,
        profile: runnerProfile(profileName, profile),
        folder: agent.cwd,
        workspace: agent.workspace_id,
        ...(name && { name }),
        fork: conversation,
        ...(model && { model }),
        ...(effort && { effort }),
        ...(profile.permissionMode && {
          "permission-mode": profile.permissionMode,
        }),
      }),
    );
  } catch (err) {
    return failedStart(machine, id, err);
  }
  return started(store, target, agent.workspace_id, id);
}

/** The ID of the machine's first workspace of the name, or of a new one at the end. */
async function workspaceNamed(
  machine: MachineClient,
  name: string,
  folder: string,
): Promise<string> {
  const found = (await machineWorkspaces(machine)).find((w) => w.name === name);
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
