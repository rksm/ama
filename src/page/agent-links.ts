// Agent links: a link in a conversation to another agent of ama, as
// [the reviewer](ama:quiet-otter-k7m2x), which every agent learns to write
// (INSTRUCTIONS in src/runner/skills.ts, BRIEF.org, "Agent links"). It names
// the agent by its ID, and may name its machine first, as the dashboard's
// names do: ama:storm:quiet-otter-k7m2x. The server finds the page that shows
// the agent now: its conversation while it is open, or its entry on the
// Recently closed page (agentAddress in src/server/actions.ts). So an agent
// needs to know no machine's name in the dashboard.
//
// A link may also name a block of the agent's conversation, after a "#": the
// byte offset of the block's transcript line and its place in the line, as
// ama:storm:quiet-otter-k7m2x#81234.0. A quote into a prompt writes such a
// link (quote.ts). Transcripts only grow, so the offset names the block for
// good, and the conversation page opens at the block that the hash
// #block=81234.0 names, also on a closed agent's page.
// lessismore: the link names no session, so after the agent's conversation
// moved to another file, as by Claude's /clear, it selects the block at the
// same offset there, if one is. Revisit when such a link lands wrong in use.
//
// markdown.ts makes such a link an <a>, and the frame follows a click on it
// (frame.ts), as o does (conversation.ts). No DOM code here.

import { splitName } from "../view/view.ts";

/** An agent's ID, as src/runner/paths.ts takes it. */
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** A block's part of an agent link, after the "#": the offset of its line and its place in the line. */
const BLOCK = /^(\d+)\.(\d+)$/;

/**
 * The dashboard's name of the agent that an agent link names, as
 * "machine:ID" or "ID", with "#<block>" when it names a block, or null for
 * another link.
 */
export function agentName(url: string): string | null {
  const [, name, block] = url.match(/^ama:([^#]+)(?:#(.*))?$/) ?? [];
  if (!name || (block !== undefined && !BLOCK.test(block))) return null;
  const id = splitName(name)?.[1] ?? name;
  return ID.test(id) ? url.slice("ama:".length) : null;
}

/** The agent link to the block with the page's key `key` (keyOf in blocks.ts) of agent `name`, or to the agent alone without a key. */
export function blockLink(name: string, key?: string): string {
  return `ama:${name}${key === undefined ? "" : `#${key.replace(" ", ".")}`}`;
}

/** The page's key of the block that a conversation's hash #block=<block> names, or null for another hash. */
export function blockOfHash(hash: string): string | null {
  const [, at, n] = hash.match(/^#block=(\d+)\.(\d+)$/) ?? [];
  return at === undefined ? null : `${at} ${n}`;
}

/** The agent's name and the hash of its conversation page, #block=<block> or "". */
function parts(name: string): { agent: string; hash: string } {
  const [agent = name, block] = name.split("#");
  return { agent, hash: block ? `#block=${block}` : "" };
}

/**
 * The address that the link's <a> names, for a click with a modifier key,
 * which opens a tab: the agent's conversation on its machine, or on the
 * dashboard's own machine, "local", when the link names none.
 */
export function agentHref(name: string): string {
  const { agent, hash } = parts(name);
  const [machine, id] = splitName(agent) ?? ["local", agent];
  return `/agents/${encodeURIComponent(machine)}/${encodeURIComponent(id)}${hash}`;
}

/**
 * Where the dashboard shows the agent now, from the server, with the hash of
 * the block that the name names. Throws with the server's reason.
 */
export async function agentAddress(name: string): Promise<string> {
  const { agent, hash } = parts(name);
  const [machine, id] = splitName(agent) ?? ["local", agent];
  const res = await fetch(
    `/api/agents/${encodeURIComponent(machine)}/${encodeURIComponent(id)}/address`,
  );
  const body = (await res.json().catch(() => ({}))) as {
    address?: string;
    error?: string;
  };
  if (!res.ok || !body.address)
    throw new Error(body.error ?? `no agent ${agent}`);
  return body.address + hash;
}
