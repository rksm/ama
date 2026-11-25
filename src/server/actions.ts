// What the agent routes share: the agent that a path names, and the checks
// of the names and folders in a request. Every input is checked at the edge.
// The machine and the pane must name an agent that the page lists.

import { runScript, shellQuote } from "../conversation/read.ts";
import { isName } from "../runner/paths.ts";
import { conversationAddress, findMachine } from "../view/view.ts";
import { errorResponse } from "./checks.ts";
import type { ClosedList } from "./closed.ts";
import type { Target } from "./machine.ts";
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
): { target: Target; agent: AgentView } | undefined {
  const target = findMachine(targets, path.machine);
  const agent = target && store.agent(target.id, path.pane);
  return target && agent ? { target, agent } : undefined;
}

/**
 * GET /api/agents/<machine>/<agent>/address: the page that shows the agent
 * that an agent link names (src/page/agent-links.ts), as {address}: its
 * conversation while its machine lists it, also while the store hides it,
 * or else its entry on the Recently closed page. The named machine comes
 * first, then the others: an agent's ID is unique in practice, and the agent
 * that wrote the link may not know its machine's name here.
 */
export function agentAddress(
  path: { machine: string; pane: string },
  store: Store,
  closed: ClosedList,
  targets: Target[],
): Response {
  const id = path.pane;
  if (!isName(id)) return errorResponse(400, "bad agent ID");
  const named = findMachine(targets, path.machine);
  const order = named
    ? [named, ...targets.filter((t) => t !== named)]
    : targets;
  const open = order.find(
    (t) => store.agent(t.id, id) || store.hides(t.id, id),
  );
  if (open) {
    return Response.json({ address: conversationAddress(open.label, id) });
  }
  for (const target of order) {
    const entry = closed.ofMachine(target.id).find((e) => e.record.id === id);
    if (entry) {
      return Response.json({
        address: `/closed/${encodeURIComponent(entry.id)}`,
      });
    }
  }
  return errorResponse(404, `no agent ${id} on any machine`);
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
