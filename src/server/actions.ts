// What the agent routes share: the agent that a path names, and the checks
// of the names and folders in a request. Every input is checked at the edge.
// The machine and the pane must name an agent that the page lists.

import { runScript, shellQuote } from "../conversation/read.ts";
import { findMachine } from "../view/view.ts";
import type { Target } from "./machine.ts";
import type { AgentView, Store } from "./state.ts";

/**
 * The answer of GET close: what the confirmation shows. Its JSON keeps the
 * fields of a close through Herdr, which an agent no longer has: `tab`,
 * `workspace`, and `title` are null, and `runner` is true.
 */
export interface ClosePlan {
  runner: true;
  /** The agent's harness. */
  agent: string | null;
  session: string | null;
  tab: null;
  workspace: null;
  pane: string;
  name: string | null;
  /** The work line of the agent's summary, as the page shows it. */
  work: string | null;
  title: null;
  tabLabel: string | null;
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
 * machine has no such folder. Herdr would start a shell in the home folder
 * instead, and it does not know ~.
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
