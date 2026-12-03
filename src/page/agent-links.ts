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
// stamp of the line, as ama:storm:quiet-otter-k7m2x#81234.0.mif3k2l9. A quote
// into a prompt writes such a link (quote.ts). The conversation page opens at
// the block that the hash #block=81234.0.mif3k2l9 names, also on a closed
// agent's page. An offset names a line only in one transcript: after Claude's
// /clear or a Codex rewind that reuses offsets, another
// line can sit there. So the stamp has to match too, and the page says that
// the block is gone where it does not.
//
// markdown.ts makes such a link an <a>, and the frame follows a click on it
// (frame.ts), as o does (conversation.ts). No DOM code here.

import { splitName } from "../view/view.ts";

/** An agent's ID, as src/runner/paths.ts takes it. */
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** A block's part of an agent link, after the "#": the offset of its line, its place in the line, and the line's stamp. */
const BLOCK = /^(\d+)\.(\d+)\.([0-9a-z]{1,9})$/;

/**
 * The dashboard's name of the agent that an agent link names, as
 * "machine:ID" or "ID", with "#<block>" when it names a block, or null for
 * another link. When `machine` is given, a bare link without a machine takes
 * that machine (the conversation's own), so Ctrl-clicks and lookups target
 * the right host.
 */
export function agentName(url: string, machine?: string): string | null {
  const [, name, block] = url.match(/^ama:([^#]+)(?:#(.*))?$/) ?? [];
  if (!name || (block !== undefined && !BLOCK.test(block))) return null;
  const split = splitName(name);
  const id = split?.[1] ?? name;
  if (!ID.test(id)) return null;
  const full = !split && machine ? `${machine}:${id}` : name;
  return block === undefined ? full : `${full}#${block}`;
}

/** What a block link reads of an entry (Entry in src/conversation/entries.ts). */
interface Linked {
  at: number;
  n: number;
  time: string | null;
  id?: string;
  text?: string;
}
/** What an entry's stamp reads. */
type Held = Omit<Linked, "at" | "n">;

/**
 * The stamp that tells an entry's line from another line at the same
 * offset: the line's time in milliseconds, in base 36. For a line without a
 * time, "c" and a hash (FNV-1a) of what the entry holds for good: its ID,
 * or else the start of its text, which the page never clips. Null for an
 * entry with none of them, which no link can name apart.
 */
function stamp({ time, id, text }: Held): string | null {
  const ms = time ? Date.parse(time) : Number.NaN;
  if (!Number.isNaN(ms)) return ms.toString(36);
  const held = id ?? text?.slice(0, 200);
  if (!held) return null;
  let hash = 0x811c9dc5;
  for (let i = 0; i < held.length; i++)
    hash = Math.imul(hash ^ held.charCodeAt(i), 0x01000193) >>> 0;
  return `c${hash.toString(36)}`;
}

/**
 * The block's part of a link to the block that starts with `entry`, which a
 * page keeps on the block's node, or undefined when no stamp names its line
 * apart: a quote then links the agent alone.
 */
export function blockPart(entry: Linked): string | undefined {
  const mark = stamp(entry);
  return mark === null ? undefined : `${entry.at}.${entry.n}.${mark}`;
}

/** The agent link to a block of agent `name`, with its blockPart, or to the agent alone without one. */
export function blockLink(name: string, part?: string): string {
  return `ama:${name}${part === undefined ? "" : `#${part}`}`;
}

/** The Markdown link with the text `label` to `url`, such as a blockLink. */
export function markdownLink(label: string, url: string): string {
  return `[${label.replace(/[[\]\\]/g, "\\$&")}](${url})`;
}

/**
 * The block that a conversation's hash #block=<block part> names: the
 * page's key of its entry (keyOf in blocks.ts), and whether `entry`, the
 * page's entry of that key, is the same line. Null for another hash.
 */
export function blockOfHash(hash: string): {
  key: string;
  same: (entry: Held) => boolean;
} | null {
  const [, at, n, mark] =
    hash.match(/^#block=(\d+)\.(\d+)\.([0-9a-z]{1,9})$/) ?? [];
  if (at === undefined) return null;
  return {
    key: `${at} ${n}`,
    same: (entry) => stamp(entry) === mark,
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
