// The commands of a runner's agent that the overview and the conversation
// page share: Restart, the agent's name and workspace, and its permission
// mode. The overview
// also renames and moves a workspace, and resumes the agents that a reboot
// closed. Each asks in the palette and sends one request; the live state
// then shows the change. RUNTIME.org, "Closed agents, Resume, Restart, and a
// reboot" and "The machine commands", is the design.

import type { AgentView, WorkspaceView } from "../server/state.ts";
import { agentUrl, post, postJson } from "./agent-panel.ts";
import { echo } from "./keyboard.ts";
import { openPalette } from "./palette.ts";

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

/**
 * Resumes on every machine the agents that its last reboot closed and that
 * are still closed. The overview then lists them again.
 */
export async function resumeAfterRestart(): Promise<void> {
  echo("Resuming the agents that the restart closed…", true);
  type Result = { label: string; resumed: string[]; error: string | null };
  let machines: Result[];
  try {
    ({ machines } = await postJson<{ machines: Result[] }>(
      "/api/resume-after-restart",
      {},
    ));
  } catch (err) {
    echo("");
    return notice(`Resume failed: ${message(err)}`);
  }
  const resumed = machines.reduce((n, m) => n + m.resumed.length, 0);
  echo(`Resumed ${resumed} ${resumed === 1 ? "agent" : "agents"}`);
  const failed = machines.filter((m) => m.error);
  if (failed.length) {
    notice(failed.map((m) => `${m.label}: ${m.error}`).join("; "));
  }
}

/** Asks for the agent's new name in the palette, and sends it. */
export function renameAgent(machine: string, agent: AgentView): void {
  if (!agent.herdr.runner) {
    echo("Only an agent of a runner renames");
    return;
  }
  const now = agent.herdr.name ?? agent.herdr.pane_id;
  askName(`Rename the agent (now ${now})`, "Rename the agent to", (name) =>
    send(agentUrl(machine, agent.herdr.pane_id, "rename"), { name }, "Rename"),
  );
}

/** Lists the machine's other workspaces in the palette, and moves the agent to the picked one. */
export async function moveAgent(
  machine: string,
  agent: AgentView,
): Promise<void> {
  if (!agent.herdr.runner) return echo("Only an agent of a runner moves");
  const { pane_id: pane, workspace_id: current } = agent.herdr;
  let workspaces: { id: string; name: string }[];
  try {
    const res = await fetch(agentUrl(machine, pane, "move"));
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    workspaces = reply.workspaces;
  } catch (err) {
    return echo(`Listing the workspaces failed: ${message(err)}`);
  }
  const others = workspaces.filter((w) => w.id !== current);
  if (!others.length) return echo("The machine has no other workspace");
  openPalette(
    others.map((w) => ({
      label: w.name,
      detail: w.id,
      run: () =>
        send(
          agentUrl(machine, pane, "move"),
          { workspace: w.id },
          `Move to ${w.name}`,
        ),
    })),
    "Move the agent to the workspace",
  );
}

/**
 * Lists the permission modes of the agent's harness in the palette, and
 * switches the agent to the picked one.
 */
export async function switchMode(
  machine: string,
  agent: AgentView,
): Promise<void> {
  if (!agent.herdr.runner) {
    return echo("Only an agent of a runner switches its permission mode");
  }
  const pane = agent.herdr.pane_id;
  let modes: { current: string | null; modes: string[]; asksNothing: string };
  try {
    const res = await fetch(agentUrl(machine, pane, "mode"));
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    modes = reply;
  } catch (err) {
    return echo(`Listing the permission modes failed: ${message(err)}`);
  }
  const { current, asksNothing } = modes;
  openPalette(
    modes.modes.map((mode) => ({
      label: mode === current ? `${mode} · current` : mode,
      detail: mode === asksNothing ? "asks nothing" : "may ask",
      run: () =>
        send(agentUrl(machine, pane, "mode"), { mode }, `Switch to ${mode}`),
    })),
    "Switch the agent's permission mode",
    { start: Math.max(0, modes.modes.indexOf(current ?? "")) },
  );
}

/** Asks for the workspace's new name in the palette, and sends it. */
export function renameWorkspace(
  machine: string,
  workspace: WorkspaceView,
): void {
  askName(
    `Rename the workspace (now ${workspace.label})`,
    "Rename the workspace to",
    (name) =>
      send(workspaceUrl(machine, workspace.id, "rename"), { name }, "Rename"),
  );
}

/**
 * Lists the places of the workspace in the order of the machine's
 * `workspaces` in the palette, and moves it to the picked one.
 */
export function moveWorkspace(
  machine: string,
  workspace: WorkspaceView,
  workspaces: WorkspaceView[],
): void {
  const others = workspaces.filter((w) => w.id !== workspace.id);
  if (!others.length) {
    echo("The machine shows no other workspace");
    return;
  }
  const move = (after: string | null, label: string) => ({
    label,
    run: () =>
      send(workspaceUrl(machine, workspace.id, "move"), { after }, "Move"),
  });
  openPalette(
    [move(null, "First"), ...others.map((w) => move(w.id, `After ${w.label}`))],
    `Move the workspace ${workspace.label}`,
  );
}

/** Opens the palette for a name: the typed text becomes the entry that runs `done`. */
function askName(
  placeholder: string,
  action: string,
  done: (name: string) => void,
): void {
  openPalette([], placeholder, {
    forTyped: (typed) => {
      const name = typed.trim();
      return name
        ? { label: `${action} ${name}`, run: () => done(name) }
        : undefined;
    },
  });
}

/** Sends the change. A failure shows in the page's notice. */
async function send(url: string, body: object, what: string): Promise<void> {
  const error = await post(url, body);
  if (error) notice(`${what} failed: ${error}`);
}

function workspaceUrl(machine: string, workspace: string, action: string) {
  return `/api/workspaces/${encodeURIComponent(machine)}/${encodeURIComponent(workspace)}/${action}`;
}

function notice(text: string): void {
  const element = document.getElementById("notice");
  if (element) element.textContent = text;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
