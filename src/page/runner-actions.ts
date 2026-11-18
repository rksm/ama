// The commands of a runner's agent that the overview and the conversation
// page share: Restart. RUNTIME.org, "Closed agents, Resume, Restart, and a
// reboot", is the design.

import type { AgentView } from "../server/state.ts";
import { agentUrl, post } from "./agent-panel.ts";
import { echo } from "./keyboard.ts";

/** The agents whose restart runs, so a second one waits for the first. */
const restarting = new Set<string>();

/**
 * Restarts the agent's runner with the current code, also one that hangs.
 * A failure shows in the page's notice, with the end of the runner's log.
 */
export async function restartAgent(
  machine: string,
  agent: AgentView,
): Promise<void> {
  const pane = agent.herdr.pane_id;
  if (!agent.herdr.runner) return echo("Only an agent of a runner restarts");
  const key = `${machine}/${pane}`;
  if (restarting.has(key)) return echo("The restart runs already");
  restarting.add(key);
  echo(`Restarting ${agent.herdr.name ?? pane}…`, true);
  const error = await post(agentUrl(machine, pane, "restart"), {});
  restarting.delete(key);
  echo(error ? "" : "Restarted");
  if (error) notice(`Restart failed: ${error}`);
}

function notice(text: string): void {
  const element = document.getElementById("notice");
  if (element) element.textContent = text;
}
