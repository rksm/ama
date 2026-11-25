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
// byte offset of the block's transcript line, its place in the line, and the
// stamp of the line, as ama:storm:quiet-otter-k7m2x#81234.0.1kx9f2. A quote
// into a prompt writes such a link (quote.ts). The conversation page opens at
// the block that the hash #block=81234.0.1kx9f2 names, also on a closed
// agent's page. An offset names a line only in one transcript: after Claude's
// /clear, a harness switch, or a Codex rewind that reuses offsets, another
// line can sit there. So the stamp, a hash of the line's time, has to match
// too, and the page says that the block is gone where it does not.
//
// markdown.ts makes such a link an <a>, and the frame follows a click on it
// (frame.ts), as o does (conversation.ts). No DOM code here.

import { splitName } from "../view/view.ts";

/** An agent's ID, as src/runner/paths.ts takes it. */
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** A block's part of an agent link, after the "#": the offset of its line, its place in the line, and the line's stamp. */
const BLOCK = /^(\d+)\.(\d+)\.([0-9a-z]{1,7})$/;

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

/**
 * The stamp of a transcript line: a hash (FNV-1a) of its time, in base 36,
 * or "0" for a line without a time, which any line then matches.
 * lessismore: a line without a time, or a large line whose time comes after
 * the reader's first 600 bytes (largeItem), stamps no line apart. Revisit
 * when a link to such a line lands on another one in use.
 */
function stamp(time: string | null): string {
  if (!time) return "0";
  let hash = 0x811c9dc5;
  for (let i = 0; i < time.length; i++)
    hash = Math.imul(hash ^ time.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(36);
}

/** The block's part of a link to the block that starts with `entry`, which a page keeps on the block's node. */
export const blockPart = (entry: {
  at: number;
  n: number;
  time: string | null;
}) => `${entry.at}.${entry.n}.${stamp(entry.time)}`;

/** The agent link to a block of agent `name`, with its blockPart, or to the agent alone without one. */
export function blockLink(name: string, part?: string): string {
  return `ama:${name}${part === undefined ? "" : `#${part}`}`;
}

/**
 * The block that a conversation's hash #block=<block part> names: the
 * page's key of its entry (keyOf in blocks.ts), and whether `entry`, the
 * page's entry of that key, is the same line. Null for another hash.
 */
export function blockOfHash(hash: string): {
  key: string;
  same: (entry: { time: string | null }) => boolean;
} | null {
  const [, at, n, mark] =
    hash.match(/^#block=(\d+)\.(\d+)\.([0-9a-z]{1,7})$/) ?? [];
  if (at === undefined) return null;
  return {
    key: `${at} ${n}`,
    same: ({ time }) => mark === "0" || [mark, "0"].includes(stamp(time)),
  };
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
