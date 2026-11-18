// Forking an agent: a second agent that starts from a copy of the first
// one's conversation, so both can go on from there.
//
// - POST /api/agents/<machine>/<pane>/fork {tabLabel}: forks the agent's
//   session in a new tab of its workspace, and shows the new agent in Herdr.
//   Answers {workspace, pane, conversation} once Herdr lists the new agent,
//   with the path of its conversation page.
//
// Each program forks a session from its command line (sessionLine in
// closed.ts), so the server only starts that line in a new shell, as Resume
// on the Recently closed page does. The fork goes on with the agent's model
// and effort (sessionModelArgs). It never types into the forked agent,
// which may work or wait at a dialog meanwhile. The fork holds what the
// program has saved of the session by then.
//
// lessismore: the fork copies the session that Herdr reports. A Claude
// terminal attached to a background job (BRIEF.org, "Agent sessions and
// transcripts") forks its own session, not the job's. Revisit when Robert
// forks such an agent.

import { errorMessage, type Target } from "../herdr/client.ts";
import {
  type ActionClient,
  callHerdr,
  findAgent,
  findFolder,
  isLabel,
  MAX_LABEL_LENGTH,
} from "./actions.ts";
import { errorResponse } from "./checks.ts";
import { sessionLine, sessionModelArgs, startListed } from "./closed.ts";
import type { ConversationReader } from "./conversation.ts";
import type { Store } from "./state.ts";

/** Handles POST fork {tabLabel}. The caller has checked the request's Host and Origin. */
export async function forkAgent(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
  reader: Pick<ConversationReader, "readModel">,
): Promise<Response> {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const { target, agent } = found;
  const body = await req.json().catch(() => undefined);
  const tabLabel = body?.tabLabel;
  if (!isLabel(tabLabel)) {
    return errorResponse(
      400,
      `tabLabel must be at most ${MAX_LABEL_LENGTH} characters, without control characters`,
    );
  }
  const { herdr } = agent;
  if (!herdr.agent_session) {
    return errorResponse(409, "Herdr knows no session of this agent to fork");
  }
  const line = sessionLine(herdr, store.getConfig().agentCommands, "fork");
  if (!line || !herdr.cwd) {
    return errorResponse(
      409,
      herdr.cwd
        ? `the dashboard forks only the agents of config.yaml's agent-commands, not ${herdr.agent_session.agent}`
        : "Herdr names no folder for the agent",
    );
  }
  let cwd: string | null;
  try {
    cwd = await findFolder(target, herdr.cwd);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  if (cwd === null)
    return errorResponse(409, `${target.label} has no folder ${herdr.cwd}`);
  // The answer waits for the new agent, past Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  return callHerdr(async () => {
    const started = await startListed(
      client,
      store,
      target,
      { workspace: herdr.workspace_id },
      cwd,
      tabLabel?.trim() || null,
      line + (await sessionModelArgs(herdr, target.ssh, reader)),
    );
    await client.revealAgent(target, started.pane);
    return started;
  });
}
