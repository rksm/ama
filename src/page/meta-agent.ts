// "Start meta agent" in the palette of every page (BRIEF.org, "Meta
// agents"). The server starts the agent on this machine, in a worktree of
// config.yaml's meta-repo, and answers once the store lists it
// (src/server/meta.ts). The window then shows its conversation.

import { errorMessage } from "../shared/errors.ts";
import { agentId, randomId } from "../shared/ids.ts";
import { postJson } from "./agent-panel.ts";
import { go } from "./frame.ts";
import { echo } from "./keyboard.ts";
import type { PaletteEntry } from "./palette.ts";
import { store } from "./store.ts";

/**
 * The palette's entry, while config.yaml names a meta-repo. A failure shows
 * in `notice`, the calling page's. After the view's `signal` aborted, the
 * window stays where it went.
 */
export function metaAgentEntries(
  root: HTMLElement,
  notice: (text: string) => void,
  signal: AbortSignal,
): PaletteEntry[] {
  if (!store.config?.metaRepo) return [];
  return [
    {
      label: "Start meta agent",
      run: () => void startMetaAgent(root, notice, signal),
    },
  ];
}

async function startMetaAgent(
  root: HTMLElement,
  notice: (text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  echo("Starting a meta agent…", true, signal);
  try {
    const { conversation } = await postJson<{ conversation: string | null }>(
      "/api/meta-agents",
      { id: agentId("", { meta: true }), workspaceId: randomId() },
    );
    echo(
      conversation ? "" : "Started a meta agent. The overview lists it soon.",
      false,
      signal,
    );
    // The hash tells the page that the agent is new, so its prompt box takes
    // the focus (conversation.ts).
    if (conversation && !signal.aborted) go(root, `${conversation}#started`);
  } catch (err) {
    echo("", false, signal);
    notice(`Starting a meta agent failed: ${errorMessage(err)}`);
  }
}
