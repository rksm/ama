// Resume and Restart of an agent through the machine client (machine.ts).
// BRIEF.org, "Closed agents, Resume, Restart, and a reboot", is the design.
//
// An agent comes back under its ID, so its labels, its summary, its silence,
// and its workspace hang on it as before. Its runner counts no change for its
// close and its resume, so a summary that was up to date stays so. Resume and
// Restart send the profile as config.yaml has it now, unless config.yaml no
// longer names it.
//
// A fork starts a branch: a new agent on a copy of an open agent's
// conversation, in the agent's workspace, with its profile, model, and
// effort, whose record names the agent as its parent.

import { withRoutineProfile } from "../runner/profiles.ts";
import type { AgentRecord } from "../runner/record.ts";
import { conversationAddress } from "../view/view.ts";
import { errorResponse } from "./checks.ts";
import { checkEnvrc } from "./direnv.ts";
import type { MachineClient, Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import { currentProfile, failedStart, runnerProfile } from "./start.ts";
import { type Store, summaryKey } from "./state.ts";

/** How long a resume waits for the watch to list the agent. */
const LISTED_WAIT_MS = 10_000;
/**
 * Starts the runner of the agent again: `resume` for a closed agent,
 * `restart` for an open one, whose runner may hang or be too old, and `cd`
 * for an open one that moves to `folder` once its turn ended. Answers
 * where the agent runs, with its conversation page's path, or the reason
 * with the end of the runner's log. `summaryCurrent` says whether the
 * agent's summary was up to date.
 */
export async function reopenRunner(
  how: "resume" | "restart" | "cd",
  agent: RecordView,
  summaryCurrent: boolean,
  target: Target,
  machine: MachineClient,
  store: Store,
  save: () => void,
  /** The agent's new folder: for a resume whose old one is gone, and for cd. */
  folder?: string,
  /** Whether the user confirmed allowing an unallowed .envrc in the target folder. */
  allowEnvrc = false,
): Promise<Response> {
  const dir = folder ?? agent.cwd;
  if (dir) {
    const blocked = await checkEnvrc(target, dir, allowEnvrc);
    if (blocked) return blocked;
  }
  const id = agent.id;
  const key = summaryKey(target.id, agent);
  const silence = store.silenceOf(key);
  const name = agent.runner.profile;
  // Without one, the record's own profile stays.
  const current = currentProfile(agent, store.getConfig().profiles);
  let record: AgentRecord;
  try {
    const output = await machine.run(
      [
        "agent",
        how,
        id,
        ...(current ? ["--profile", "-"] : []),
        ...(folder ? (how === "cd" ? [folder] : ["--folder", folder]) : []),
      ],
      current ? JSON.stringify(runnerProfile(name, current)) : "",
    );
    record = JSON.parse(output);
  } catch (err) {
    return failedStart(machine, id, err);
  }
  // Only for the old runners of agent-1 and tuxedo: goes after their next deploy.
  if (target.ssh !== null) {
    if (store.isMetaCapable(target.id)) {
      if (silence) {
        await machine
          .run(
            ["agent", "meta", "set", id],
            JSON.stringify({
              action: "silence",
              silence: { ...silence, stateChangeSeq: record.seq },
            }),
          )
          .catch(() => {});
        store.carrySilence(key, silence, record.seq);
      }
      if (summaryCurrent) {
        await machine
          .run(
            ["agent", "meta", "set", id],
            JSON.stringify({
              action: "carrySummary",
              stateChangeSeq: record.seq,
            }),
          )
          .catch(() => {});
        store.carrySummary(key, record.seq);
      }
    } else {
      if (silence) store.carrySilence(key, silence, record.seq);
      if (summaryCurrent) store.carrySummary(key, record.seq);
      if (silence || summaryCurrent) save();
    }
  }
  return started(store, target, record.workspace.id, id);
}

/**
 * Starts a branch of the agent: a new agent on a fork of its conversation,
 * named `name` or after its folder, whose record names the agent as its
 * parent (BRIEF.org, "Branches"). With `at`, the byte offset of an entry of the
 * agent's conversation as its page names it, the branch keeps the
 * conversation up to the end of that entry's turn. The profile is the
 * agent's as config.yaml has it now, with that profile's permission mode. A
 * start with the ID `id` of an agent that exists starts nothing, so a fork
 * that the page sends again under one ID starts one agent.
 */
export async function forkRunner(
  agent: RecordView,
  name: string | null,
  at: number | null,
  target: Target,
  machine: MachineClient,
  store: Store,
  id: string,
  allowEnvrc = false,
): Promise<Response> {
  if (!agent.conversation?.value || !agent.cwd) {
    return errorResponse(409, "the agent names no conversation to fork yet");
  }
  const blocked = await checkEnvrc(target, agent.cwd, allowEnvrc);
  if (blocked) return blocked;
  const profileName = agent.runner.profile;
  // A fork must name a profile, also for a routine's run, whose lean profile
  // needs no line in config.yaml. A resume keeps the record's own instead.
  const profiles = withRoutineProfile(store.getConfig().profiles);
  const profile = currentProfile(agent, profiles);
  if (!profile) {
    return errorResponse(
      409,
      `config.yaml no longer names the profile ${profileName} for ${agent.harness}`,
    );
  }
  const { model, effort } = agent.runner;
  try {
    await machine.run(
      ["agent", "start", "--json"],
      JSON.stringify({
        id,
        profile: runnerProfile(profileName, profile),
        folder: agent.cwd,
        workspace: agent.workspaceId,
        ...(name && { name }),
        // The machine forks the conversation that the agent's record names,
        // with its chain and Antigravity's data folder.
        "branch-of": agent.id,
        ...(at !== null && { at: String(at) }),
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
  return started(store, target, agent.workspaceId, id);
}

/**
 * Answers where the agent runs, once the watch lists it, so that its
 * conversation page finds it. An agent that closed at once has no page, so
 * the answer then names none.
 */
export async function started(
  store: Store,
  target: Target,
  workspace: string,
  id: string,
): Promise<Response> {
  const shown = await listed(store, target.id, id, LISTED_WAIT_MS);
  return Response.json({
    workspace,
    agentId: id,
    conversation: shown ? conversationAddress(target.label, id) : null,
  });
}

/** Whether the store lists an agent in the pane within `ms`. */
function listed(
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
