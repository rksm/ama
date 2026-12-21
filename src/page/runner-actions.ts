// The commands of a runner's agent that the overview and the conversation
// page share: Restart, a new conversation, the agent's folder, name, and
// workspace, and its permission mode. The overview
// also renames and moves a workspace, restarts every agent that needs a
// Restart, and resumes the agents that a reboot closed. Each asks in the palette and sends one request; the live state
// then shows the change. A failure shows in the notice that the calling
// page passes. BRIEF.org, "Closed agents, Resume, Restart, and a
// reboot" and "The machine commands", is the design.

import type { AgentView, TargetInfo, WorkspaceView } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import { isKeepingWarm, keepWarmUnsupportedReason } from "../view/keep-warm.ts";
import { agentUrl, post, postJson } from "./agent-panel.ts";
import { askAllowEnvrc, envrcOf } from "./envrc-dialog.ts";
import {
  openKeepWarmDialog,
  openKeepWarmDialogForAgents,
} from "./keep-warm-dialog.ts";
import { echo } from "./keyboard.ts";
import { openPalette } from "./palette.ts";
import { askFolder } from "./resume.ts";

/** The agents whose restart runs, so a second one waits for the first. */
const restarting = new Set<string>();

/**
 * Restarts the agent's runner with the current code, also one that hangs.
 * A failure shows in `notice`, with the end of the runner's log. The echo
 * area says nothing more after the buffer's `signal` aborted.
 */
export async function restartAgent(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  agent: AgentView,
): Promise<void> {
  const pane = agent.record.id;
  const key = `${machine}/${pane}`;
  if (restarting.has(key)) return echo("The restart runs already");
  restarting.add(key);
  const url = agentUrl(machine, pane, "restart");
  const send = async (allowEnvrc = false): Promise<void> => {
    echo(
      allowEnvrc
        ? `Allowing .envrc and restarting ${agent.record.name ?? pane}…`
        : `Restarting ${agent.record.name ?? pane}…`,
      true,
      signal,
    );
    try {
      await postJson(url, allowEnvrc ? { allowEnvrc: true } : {});
      echo("Restarted", false, signal);
    } catch (err) {
      const envrc = !allowEnvrc && !signal.aborted ? envrcOf(err) : null;
      if (envrc) {
        echo("", false, signal);
        if (await askAllowEnvrc(envrc, "restart", signal)) return send(true);
        return;
      }
      echo("", false, signal);
      notice(`Restart failed: ${errorMessage(err)}`);
    }
  };
  try {
    await send();
  } finally {
    restarting.delete(key);
  }
}

/**
 * Starts a new conversation for the agent with its harness's own command,
 * as Claude's /clear. The runner refuses during a turn and while the queue
 * holds a prompt. A failure shows in `notice`.
 */
export async function newConversation(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  agent: AgentView,
): Promise<void> {
  const pane = agent.record.id;
  echo("Starting a new conversation…", true, signal);
  const error = await post(agentUrl(machine, pane, "clear"), {});
  echo(error ? "" : "Started a new conversation", false, signal);
  if (error) notice(`The new conversation failed: ${error}`);
}

/**
 * Asks in the palette for a folder on the agent's machine, and moves the
 * agent there: its runner restarts in that folder once its turn ended, on
 * the same conversation, in the same workspace. A failure shows in `notice`.
 */
export function changeFolder(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  agent: AgentView,
): Promise<void> {
  const pane = agent.record.id;
  const name = agent.record.name ?? pane;
  const title = `Move ${name} from ${agent.record.cwd ?? "its folder"} to`;
  return askFolder(machine, title, "Move to", signal, async (folder) => {
    const key = `${machine}/${pane}`;
    if (restarting.has(key)) return echo("A restart of the agent runs already");
    restarting.add(key);
    const url = agentUrl(machine, pane, "cd");
    const send = async (allowEnvrc = false): Promise<void> => {
      echo(
        allowEnvrc
          ? `Allowing .envrc and moving ${name} to ${folder}…`
          : `${name} moves to ${folder} once its turn ended`,
        false,
        signal,
      );
      try {
        await postJson(
          url,
          allowEnvrc ? { folder, allowEnvrc: true } : { folder },
        );
        echo(`Moved ${name} to ${folder}`, false, signal);
      } catch (err) {
        const envrc = !allowEnvrc && !signal.aborted ? envrcOf(err) : null;
        if (envrc) {
          echo("", false, signal);
          if (await askAllowEnvrc(envrc, "move", signal)) return send(true);
          return;
        }
        echo("", false, signal);
        notice(`The move to ${folder} failed: ${errorMessage(err)}`);
      }
    };
    try {
      await send();
    } finally {
      restarting.delete(key);
    }
  });
}

/**
 * Restarts every agent whose row offers Restart, on each online machine, all
 * at once. A Restart cuts a turn, so when some of them work, the palette
 * first asks whether to restart those too.
 */
export function restartAllThatNeedIt(
  notice: (text: string) => void,
  signal: AbortSignal,
  targets: Iterable<{ info: TargetInfo; agents: Map<string, AgentView> }>,
): void {
  const due = [...targets]
    .filter((t) => t.info.status === "online")
    .flatMap(({ info, agents }) =>
      [...agents.values()]
        .filter((agent) => agent.restart)
        .map((agent) => ({ machine: info.id, agent })),
    );
  if (!due.length) {
    echo("No agent needs a Restart");
    return;
  }
  const working = due.filter((d) => d.agent.record.status === "working");
  const restart = async (list: typeof due) => {
    echo(`Restarting ${agents(list.length)}…`, true, signal);
    const failed = await Promise.all(
      list.map(async ({ machine, agent }) => {
        const key = `${machine}/${agent.record.id}`;
        if (restarting.has(key)) return undefined;
        restarting.add(key);
        const error = await post(
          agentUrl(machine, agent.record.id, "restart"),
          {},
        );
        restarting.delete(key);
        return error && `${agent.record.name ?? agent.record.id}: ${error}`;
      }),
    ).then((errors) => errors.filter((e) => e !== undefined));
    echo(`Restarted ${agents(list.length - failed.length)}`, false, signal);
    if (failed.length) notice(`Restart failed: ${failed.join("; ")}`);
  };
  if (!working.length) {
    void restart(due);
    return;
  }
  const names = working.map((d) => d.agent.record.name ?? d.agent.record.id);
  const idle = due.filter((d) => !working.includes(d));
  openPalette(
    [
      {
        label: `Restart all ${due.length}, also the working ones`,
        detail: `cuts the turns of ${names.join(", ")}`,
        run: () => void restart(due),
      },
      ...(idle.length
        ? [
            {
              label: `Restart only the ${idle.length} that do not work`,
              detail: "the working ones keep their old runner",
              run: () => void restart(idle),
            },
          ]
        : []),
    ],
    `${working.length} of the ${agents(due.length)} that need a Restart work on a turn`,
    { signal },
  );
}

const agents = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`;

/**
 * Resumes on every machine the agents that its last reboot closed and that
 * are still closed. The overview then lists them again.
 */
export async function resumeAfterRestart(
  notice: (text: string) => void,
): Promise<void> {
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
    return notice(`Resume failed: ${errorMessage(err)}`);
  }
  const resumed = machines.reduce((n, m) => n + m.resumed.length, 0);
  echo(`Resumed ${resumed} ${resumed === 1 ? "agent" : "agents"}`);
  const failed = machines.filter((m) => m.error);
  if (failed.length) {
    notice(failed.map((m) => `${m.label}: ${m.error}`).join("; "));
  }
}

/** Asks for the agent's new name in the palette, and sends it. */
export function renameAgent(
  notice: (text: string) => void,
  machine: string,
  agent: AgentView,
): void {
  const now = agent.record.name ?? agent.record.id;
  askName(`Rename the agent (now ${now})`, "Rename the agent to", now, (name) =>
    send(
      notice,
      agentUrl(machine, agent.record.id, "rename"),
      { name },
      "Rename",
    ),
  );
}

/**
 * Lists the machine's other workspaces in the palette, and moves the agent
 * to the picked one. After the buffer's `signal` aborted, the list does not
 * open.
 */
export async function moveAgent(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  agent: AgentView,
): Promise<void> {
  const { id: pane, workspaceId: current } = agent.record;
  let workspaces: { id: string; name: string }[];
  try {
    const res = await fetch(agentUrl(machine, pane, "move"));
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    workspaces = reply.workspaces;
  } catch (err) {
    const why = errorMessage(err);
    return echo(`Listing the workspaces failed: ${why}`, false, signal);
  }
  const others = workspaces.filter((w) => w.id !== current);
  if (!others.length)
    return echo("The machine has no other workspace", false, signal);
  openPalette(
    others.map((w) => ({
      label: w.name,
      detail: w.id,
      run: () =>
        send(
          notice,
          agentUrl(machine, pane, "move"),
          { workspace: w.id },
          `Move to ${w.name}`,
        ),
    })),
    "Move the agent to the workspace",
    { signal },
  );
}

/**
 * Lists the permission modes of the agent's harness in the palette, and
 * switches the agent to the picked one. After the buffer's `signal`
 * aborted, the list does not open.
 */
export async function switchMode(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  agent: AgentView,
): Promise<void> {
  const pane = agent.record.id;
  let modes: { current: string | null; modes: string[]; asksNothing: string };
  try {
    const res = await fetch(agentUrl(machine, pane, "mode"));
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    modes = reply;
  } catch (err) {
    const why = errorMessage(err);
    return echo(`Listing the permission modes failed: ${why}`, false, signal);
  }
  const { current, asksNothing } = modes;
  openPalette(
    modes.modes.map((mode) => ({
      label: mode === current ? `${mode} · current` : mode,
      detail: mode === asksNothing ? "asks nothing" : "may ask",
      run: () =>
        send(
          notice,
          agentUrl(machine, pane, "mode"),
          { mode },
          `Switch to ${mode}`,
        ),
    })),
    "Switch the agent's permission mode",
    { start: Math.max(0, modes.modes.indexOf(current ?? "")), signal },
  );
}

/** Asks for the workspace's new name in the palette, and sends it. */
export function renameWorkspace(
  notice: (text: string) => void,
  machine: string,
  workspace: WorkspaceView,
): void {
  askName(
    `Rename the workspace (now ${workspace.label})`,
    "Rename the workspace to",
    workspace.label,
    (name) =>
      send(
        notice,
        workspaceUrl(machine, workspace.id, "rename"),
        { name },
        "Rename",
      ),
  );
}

/**
 * Lists the places of the workspace in the order of the machine's
 * `workspaces` in the palette, and moves it to the picked one.
 */
export function moveWorkspace(
  notice: (text: string) => void,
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
      send(
        notice,
        workspaceUrl(machine, workspace.id, "move"),
        { after },
        "Move",
      ),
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
  now: string,
  done: (name: string) => void,
): void {
  openPalette([], placeholder, {
    value: now,
    forTyped: (typed) => {
      const name = typed.trim();
      return name
        ? { label: `${action} ${name}`, run: () => done(name) }
        : undefined;
    },
  });
}

/**
 * Opens the Keep cache warm dialog for an agent with a warm cache
 * (or an active keep-warm schedule). On other harnesses it warns in the echo
 * area that keep-warm is not supported.
 */
export function keepWarmAgent(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  agent: AgentView,
): void {
  const reason = keepWarmUnsupportedReason(
    agent.record.harness,
    agent.model?.model ?? agent.record.runner.model,
  );
  if (reason) {
    echo(reason, false, signal);
    return;
  }
  const { cache, closed, keepWarm } = agent.record.runner;
  if (closed) {
    echo("Only a running agent's cache can be kept warm", false, signal);
    return;
  }
  const now = Date.now();
  const keeping = isKeepingWarm(keepWarm, now);
  if (!keeping) {
    if (!cache || cache.life === null) {
      echo("This agent has no warm prompt cache yet", false, signal);
      return;
    }
    if (
      agent.record.status !== "working" &&
      cache.at + cache.life * 1000 <= now
    ) {
      echo("The prompt cache is already cold", false, signal);
      return;
    }
  }
  openKeepWarmDialog(notice, signal, machine, agent);
}

export interface AgentTarget {
  machine: string;
  agent: AgentView;
}

/**
 * Restarts all marked agents, asking first in the palette if any of them are
 * currently working on a turn.
 */
export function restartAgents(
  notice: (text: string) => void,
  signal: AbortSignal,
  targets: readonly AgentTarget[],
): void {
  if (!targets.length) return;
  const working = targets.filter((t) => t.agent.record.status === "working");
  const runBatch = async (list: readonly AgentTarget[]) => {
    echo(`Restarting ${agents(list.length)}…`, true, signal);
    const failed = await Promise.all(
      list.map(async ({ machine, agent }) => {
        const key = `${machine}/${agent.record.id}`;
        if (restarting.has(key)) return undefined;
        restarting.add(key);
        const error = await post(
          agentUrl(machine, agent.record.id, "restart"),
          {},
        );
        restarting.delete(key);
        return error && `${agent.record.name ?? agent.record.id}: ${error}`;
      }),
    ).then((errors) => errors.filter((e) => e !== undefined));
    if (signal.aborted) return;
    echo(`Restarted ${agents(list.length - failed.length)}`, false, signal);
    if (failed.length) notice(`Restart failed: ${failed.join("; ")}`);
  };
  if (!working.length) {
    void runBatch(targets);
    return;
  }
  const names = working.map((t) => t.agent.record.name ?? t.agent.record.id);
  const idle = targets.filter((t) => t.agent.record.status !== "working");
  openPalette(
    [
      {
        label: `Restart all ${targets.length} marked, also the working ones`,
        detail: `cuts the turns of ${names.join(", ")}`,
        run: () => void runBatch(targets),
      },
      ...(idle.length
        ? [
            {
              label: `Restart only the ${idle.length} that do not work`,
              detail: "the working ones keep running",
              run: () => void runBatch(idle),
            },
          ]
        : []),
    ],
    `${working.length} of the ${agents(targets.length)} marked work on a turn`,
    { signal },
  );
}

/**
 * Moves multiple marked agents on the same machine to another workspace.
 */
export async function moveAgents(
  notice: (text: string) => void,
  signal: AbortSignal,
  targets: readonly AgentTarget[],
): Promise<void> {
  if (!targets.length) return;
  const machines = new Set(targets.map((t) => t.machine));
  if (machines.size > 1) {
    echo(
      "Marked agents are on different machines — mark agents on one machine to move",
      false,
      signal,
    );
    return;
  }
  const first = targets[0];
  if (!first) return;
  const machine = first.machine;
  let workspaces: { id: string; name: string }[];
  try {
    const res = await fetch(agentUrl(machine, first.agent.record.id, "move"));
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    workspaces = reply.workspaces;
  } catch (err) {
    return echo(
      `Listing the workspaces failed: ${errorMessage(err)}`,
      false,
      signal,
    );
  }
  if (signal.aborted) return;
  const choices = workspaces.filter(
    (w) => !targets.every((t) => t.agent.record.workspaceId === w.id),
  );
  if (!choices.length) {
    return echo("The machine has no other workspace", false, signal);
  }
  openPalette(
    choices.map((w) => ({
      label: w.name,
      detail: w.id,
      run: async () => {
        const toMove = targets.filter(
          (t) => t.agent.record.workspaceId !== w.id,
        );
        const results = await Promise.all(
          toMove.map(async ({ agent }) => {
            const error = await post(
              agentUrl(machine, agent.record.id, "move"),
              {
                workspace: w.id,
              },
            );
            return error && `${agent.record.name ?? agent.record.id}: ${error}`;
          }),
        );
        if (signal.aborted) return;
        const failed = results.filter((e): e is string => Boolean(e));
        const ok = toMove.length - failed.length;
        const skipped = targets.length - toMove.length;
        if (failed.length)
          notice(`Move to ${w.name} failed: ${failed.join("; ")}`);
        if (ok > 0) {
          const extra = skipped > 0 ? ` (${skipped} already there)` : "";
          echo(`Moved ${agents(ok)} to ${w.name}${extra}`, false, signal);
        }
      },
    })),
    `Move ${agents(targets.length)} to workspace`,
    { signal },
  );
}

/**
 * Changes the working directory of multiple marked agents on the same machine.
 */
export function changeFolderAgents(
  notice: (text: string) => void,
  signal: AbortSignal,
  targets: readonly AgentTarget[],
): Promise<void> {
  if (!targets.length) return Promise.resolve();
  const machines = new Set(targets.map((t) => t.machine));
  if (machines.size > 1) {
    echo(
      "Marked agents are on different machines — mark agents on one machine to change folder",
      false,
      signal,
    );
    return Promise.resolve();
  }
  const machine = targets[0]?.machine ?? "";
  return askFolder(
    machine,
    `Move ${agents(targets.length)} to folder`,
    "Move to",
    signal,
    async (folder) => {
      echo(`Moving ${agents(targets.length)} to ${folder}…`, true, signal);
      const results = await Promise.all(
        targets.map(async ({ agent }) => {
          const key = `${machine}/${agent.record.id}`;
          if (restarting.has(key))
            return `${agent.record.name ?? agent.record.id}: restart running`;
          restarting.add(key);
          try {
            await postJson(agentUrl(machine, agent.record.id, "cd"), {
              folder,
            });
            return undefined;
          } catch (err) {
            return `${agent.record.name ?? agent.record.id}: ${errorMessage(err)}`;
          } finally {
            restarting.delete(key);
          }
        }),
      );
      if (signal.aborted) return;
      const failed = results.filter((e): e is string => Boolean(e));
      const ok = targets.length - failed.length;
      if (failed.length)
        notice(`Move to ${folder} failed: ${failed.join("; ")}`);
      if (ok > 0) {
        echo(`Moved ${agents(ok)} to ${folder}`, false, signal);
      } else {
        echo("", false, signal);
      }
    },
  );
}

/**
 * Switches the permission mode of multiple marked agents that share a harness.
 */
export async function switchModeAgents(
  notice: (text: string) => void,
  signal: AbortSignal,
  targets: readonly AgentTarget[],
): Promise<void> {
  if (!targets.length) return;
  const harnesses = new Set(targets.map((t) => t.agent.record.harness));
  if (harnesses.size > 1) {
    echo(
      "Marked agents use different harnesses — mark agents of one harness to switch mode",
      false,
      signal,
    );
    return;
  }
  const first = targets[0];
  if (!first) return;
  let modes: { current: string | null; modes: string[]; asksNothing: string };
  try {
    const res = await fetch(
      agentUrl(first.machine, first.agent.record.id, "mode"),
    );
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    modes = reply;
  } catch (err) {
    return echo(
      `Listing the permission modes failed: ${errorMessage(err)}`,
      false,
      signal,
    );
  }
  if (signal.aborted) return;
  const { asksNothing } = modes;
  openPalette(
    modes.modes.map((mode) => ({
      label: mode,
      detail: mode === asksNothing ? "asks nothing" : "may ask",
      run: async () => {
        const results = await Promise.all(
          targets.map(async ({ machine, agent }) => {
            const error = await post(
              agentUrl(machine, agent.record.id, "mode"),
              {
                mode,
              },
            );
            return error && `${agent.record.name ?? agent.record.id}: ${error}`;
          }),
        );
        if (signal.aborted) return;
        const failed = results.filter((e): e is string => Boolean(e));
        const ok = targets.length - failed.length;
        if (failed.length)
          notice(`Switch to ${mode} failed: ${failed.join("; ")}`);
        if (ok > 0) {
          echo(
            `Switched ${agents(ok)} to permission mode ${mode}`,
            false,
            signal,
          );
        }
      },
    })),
    `Switch permission mode for ${agents(targets.length)}`,
    { signal },
  );
}

/**
 * Opens Keep cache warm for all eligible marked agents, skipping any that are
 * cold or on an unsupported harness/model.
 */
export function keepWarmAgents(
  notice: (text: string) => void,
  signal: AbortSignal,
  targets: readonly AgentTarget[],
): void {
  if (!targets.length) return;
  const now = Date.now();
  const eligible: AgentTarget[] = [];
  for (const target of targets) {
    const { agent } = target;
    if (
      keepWarmUnsupportedReason(
        agent.record.harness,
        agent.model?.model ?? agent.record.runner.model,
      )
    )
      continue;
    const { cache, closed, keepWarm } = agent.record.runner;
    if (closed) continue;
    const keeping = isKeepingWarm(keepWarm, now);
    if (!keeping) {
      if (!cache || cache.life === null) continue;
      if (
        agent.record.status !== "working" &&
        cache.at + cache.life * 1000 <= now
      )
        continue;
    }
    eligible.push(target);
  }
  if (!eligible.length) {
    echo(
      `None of the ${agents(targets.length)} marked have a warm supported cache`,
      false,
      signal,
    );
    return;
  }
  openKeepWarmDialogForAgents(
    notice,
    signal,
    eligible,
    targets.length - eligible.length,
  );
}

/** Sends the change. A failure shows in `notice`. */
async function send(
  notice: (text: string) => void,
  url: string,
  body: object,
  what: string,
): Promise<void> {
  const error = await post(url, body);
  if (error) notice(`${what} failed: ${error}`);
}

function workspaceUrl(machine: string, workspace: string, action: string) {
  return `/api/workspaces/${encodeURIComponent(machine)}/${encodeURIComponent(workspace)}/${action}`;
}
