// Agent links: a link in a conversation to another agent of ama, as
// [the reviewer](ama:quiet-otter-k7m2x), which every agent learns to write
// (INSTRUCTIONS in src/runner/skills.ts, BRIEF.org, "Agent links"). It names
// the agent by its ID, and may name its machine first, as the dashboard's
// names do: ama:storm:quiet-otter-k7m2x. The server finds the page that shows
// the agent now: its conversation while it is open, or its entry on the
// Recently closed page (agentAddress in src/server/actions.ts). So an agent
// needs to know no machine's name in the dashboard.
//
// markdown.ts makes such a link an <a>, and the frame follows a click on it
// (frame.ts), as o does (conversation.ts). No DOM code here.

import { splitName } from "../view/view.ts";

/** An agent's ID, as src/runner/paths.ts takes it. */
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The dashboard's name of the agent that an agent link names, as "machine:ID" or "ID", or null for another link. */
export function agentName(url: string): string | null {
  const name = url.match(/^ama:(.+)$/)?.[1];
  if (!name) return null;
  const id = splitName(name)?.[1] ?? name;
  return ID.test(id) ? name : null;
}

/**
 * The address that the link's <a> names, for a click with a modifier key,
 * which opens a tab: the agent's conversation on its machine, or on the
 * dashboard's own machine, "local", when the link names none.
 */
export function agentHref(name: string): string {
  const [machine, id] = splitName(name) ?? ["local", name];
  return `/agents/${encodeURIComponent(machine)}/${encodeURIComponent(id)}`;
}

/** Where the dashboard shows the agent now, from the server. Throws with the server's reason. */
export async function agentAddress(name: string): Promise<string> {
  const [machine, id] = splitName(name) ?? ["local", name];
  const res = await fetch(
    `/api/agents/${encodeURIComponent(machine)}/${encodeURIComponent(id)}/address`,
  );
  const body = (await res.json().catch(() => ({}))) as {
    address?: string;
    error?: string;
  };
  if (!res.ok || !body.address)
    throw new Error(body.error ?? `no agent ${name}`);
  return body.address;
}
