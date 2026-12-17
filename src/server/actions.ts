// What the agent routes share: the agent that a path names, and the checks
// of the names and folders in a request. Every input is checked at the edge.
// The machine and the pane must name an agent that the page lists.

import { runScript, shellQuote } from "../conversation/read.ts";
import { isName } from "../runner/paths.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  closedAddress,
  conversationAddress,
  findMachine,
} from "../view/view.ts";
import { errorResponse } from "./checks.ts";
import type { ClosedList } from "./closed.ts";
import type { MachineClient, Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import type { AgentView, Store } from "./state.ts";

/** The answer of GET close: what the confirmation shows. */
export interface ClosePlan {
  /** The agent's harness. */
  agent: string | null;
  session: string | null;
  agentId: string;
  name: string | null;
  /** The work line of the agent's summary, as the page shows it. */
  work: string | null;
  workspaceLabel: string | null;
  /** How many waits the agent has open (src/view/waits.ts). */
  waits: number;
  /** Whether the close removes the agent's folder, and so ends its waits (S28). */
  waitsEnd: boolean;
}

export interface AgentPath {
  machine: string;
  pane: string;
  action: string;
}

export const MAX_LABEL_LENGTH = 100;

/**
 * The machine, by its ID or its label, and the agent in the pane, if the page
 * lists it. Every agent route looks up its agent here.
 */
export function findAgent(
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  worker?: boolean,
): { target: Target; agent: AgentView } | undefined {
  const target = findMachine(targets, path.machine);
  // A Workers link opts into one conversation. Its panel and transcript
  // requests may address that worker for the lifetime of the live stream.
  const agent =
    target &&
    (store.agent(target.id, path.pane) ??
      ((worker ?? store.inspecting(target.id, path.pane))
        ? store.worker(target.id, path.pane)
        : undefined));
  return target && agent ? { target, agent } : undefined;
}

/** Where an agent lives now, as locateAgent finds it, with its names. */
export interface Located {
  target: Target;
  /** The page that shows the agent: its conversation, or its closed entry's. */
  address: string;
  name: string | null;
  workspace: string | null;
}

/** Finds an agent by its ID, its machine first when given (locateAgent). */
export type Locate = (id: string, machine?: string) => Located | undefined;

/**
 * The agent with ID `id`, while its machine lists it, also while the store
 * hides it, or else as a closed agent. The machine that `machine` names
 * comes first, then the others: an agent's ID is unique in practice, and
 * the agent that wrote a link may not know its machine's name here.
 */
export function locateAgent(
  id: string,
  machine: string | undefined,
  store: Store,
  closed: ClosedList,
  targets: Target[],
): Located | undefined {
  const named =
    machine === undefined ? undefined : findMachine(targets, machine);
  const order = named
    ? [named, ...targets.filter((t) => t !== named)]
    : targets;
  for (const target of order) {
    const record = store.record(target.id, id);
    if (record) {
      const { name, workspace } = store.labels(target.id, record);
      return {
        target,
        address: conversationAddress(target.label, id),
        name,
        workspace,
      };
    }
    const entry = closed.find(target.id, id);
    if (entry) {
      return {
        target,
        address: closedAddress(target.label, entry.record.id),
        name: entry.record.name ?? null,
        workspace: entry.workspaceLabel,
      };
    }
  }
  return undefined;
}

/**
 * GET /api/agents/<machine>/<agent>/address: the page that shows the agent
 * that an agent link names (src/page/agent-links.ts), as {address}, as
 * locateAgent finds it.
 */
export function agentAddress(
  path: { machine: string; pane: string },
  store: Store,
  closed: ClosedList,
  targets: Target[],
): Response {
  const id = path.pane;
  if (!isName(id)) return errorResponse(400, "bad agent ID");
  const found = locateAgent(id, path.machine, store, closed, targets);
  return found
    ? Response.json({ address: found.address })
    : errorResponse(404, `no agent ${id} on any machine`);
}

/** A name from a dialog's field, such as a new tab's, or none. */
export function isLabel(label: unknown): label is string | undefined {
  return (
    label === undefined ||
    (typeof label === "string" &&
      label.length <= MAX_LABEL_LENGTH &&
      // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds control characters
      !/[\x00-\x1f\x7f]/.test(label))
  );
}

/** An absolute path, or one in the home folder: ~ or ~/<path>. */
export function isFolder(folder: unknown): folder is string {
  return (
    typeof folder === "string" &&
    folder.length <= 4096 &&
    /^(\/|~$|~\/)/.test(folder) &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds control characters
    !/[\x00-\x1f\x7f]/.test(folder)
  );
}

/**
 * The folder as an absolute path on the target's machine, or null when the
 * machine has no such folder. A start takes an absolute folder.
 */
export async function findFolder(
  target: Target,
  folder: string,
): Promise<string | null> {
  // The first cd goes home, where ./<path> stands for ~/<path>.
  const path = folder.replace(/^~/, ".");
  const script = `cd && cd -- ${shellQuote(path)} 2>/dev/null || exit 1\npwd\n`;
  const output = await runScript(
    script,
    target.ssh,
    undefined,
    `checking the folder on ${target.label}`,
  );
  return output === null ? null : output.replace(/\n$/, "");
}

/**
 * POST cancel-wait of an open or a closed agent, with {wait: ID}: cancels
 * one of the agent's waits on its machine (`ama wait cancel`). The watch
 * then shows the agent without it.
 */
export async function cancelWait(
  record: RecordView,
  machine: MachineClient,
  body: unknown,
): Promise<Response> {
  const id = (body as { wait?: unknown } | null)?.wait;
  if (
    typeof id !== "string" ||
    !(record.runner.waits ?? []).some((w) => w.id === id)
  )
    return errorResponse(404, `${record.id} has no such wait`);
  try {
    await machine.run(["wait", "cancel", id]);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  return Response.json({ ok: true });
}
