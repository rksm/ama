// The block part of an agent link, and the links themselves, as the pages
// and the server share them: the session search names the blocks of its
// matches the way a quote does (src/page/agent-links.ts, BRIEF.org, "Agent
// links"). A block part is the byte offset of the block's transcript line,
// its place in the line, and the line's stamp, as 81234.0.mif3k2l9. A note
// link, as ama:note:relay-plan-wen8j, names one of Robert's notes
// (BRIEF.org, "Note links").
//
// The page bundle imports this file, so it uses no server, Bun, or DOM APIs.

import { splitName } from "./view.ts";

/** What a block link reads of an entry (Entry in src/conversation/entries.ts). */
export interface Linked {
  at: number;
  n: number;
  time: string | null;
  id?: string;
  text?: string;
}
/** What an entry's stamp reads. */
export type Held = Omit<Linked, "at" | "n">;

/**
 * The stamp that tells an entry's line from another line at the same
 * offset: the line's time in milliseconds, in base 36. For a line without a
 * time, "c" and a hash (FNV-1a) of what the entry holds for good: its ID,
 * or else the start of its text, which the page never clips. Null for an
 * entry with none of them, which no link can name apart.
 */
export function stamp({ time, id, text }: Held): string | null {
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
 * The full Markdown agent link, as C-x i inserts and w I copies:
 * "[workspace · name](ama:machine:id)", omitting the workspace when absent
 * and falling back to the ID when the agent has no name.
 */
export function agentMarkdownLink(agent: {
  machine: string;
  id: string;
  workspace?: string | null;
  name?: string | null;
}): string {
  const label = [agent.workspace, agent.name || agent.id]
    .filter(Boolean)
    .join(" · ");
  return markdownLink(label, blockLink(`${agent.machine}:${agent.id}`));
}

/** The link to the note `id`, as ama:note:relay-plan-wen8j. */
export const noteLink = (id: string) => `ama:note:${encodeURIComponent(id)}`;

/** The ID of the note that a note link names, or null for another link. */
export function noteOfLink(url: string): string | null {
  const [, id] = url.match(/^ama:note:([^\s#?/]+)$/) ?? [];
  try {
    return id ? decodeURIComponent(id) : null;
  } catch {
    return null;
  }
}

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
  // A note link names no agent, so no machine may be called "note".
  if (url.startsWith("ama:note:")) return null;
  const [, name, block] = url.match(/^ama:([^#]+)(?:#(.*))?$/) ?? [];
  if (!name || (block !== undefined && !BLOCK.test(block))) return null;
  const split = splitName(name);
  const id = split?.[1] ?? name;
  if (!ID.test(id)) return null;
  const full = !split && machine ? `${machine}:${id}` : name;
  return block === undefined ? full : `${full}#${block}`;
}
