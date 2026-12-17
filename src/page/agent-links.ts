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

import {
  agentParts,
  type Held,
  type LogLinkSpec,
  logBufferPath,
  logOfLink,
  stamp,
} from "../view/agent-links.ts";
import { buildSearchRegex, parseSearchQuery } from "../view/search.ts";
import type { TeamSource } from "../view/team-digest.ts";

// The block part, the links, and their names moved to
// src/view/agent-links.ts, which the server shares; the pages keep importing
// them from here.
export {
  agentMarkdownLink,
  agentName,
  blockLink,
  blockPart,
  type Held,
  type Linked,
  type LogLinkSpec,
  logApiPath,
  logBufferPath,
  logLink,
  logMarkdownLink,
  logOfLink,
  markdownLink,
  noteHref,
  noteLink,
  noteOfLink,
  stamp,
} from "../view/agent-links.ts";

/** The standalone log buffer path `/status/log/...`, where an `ama:log:...` link leads. */
export const logHref = logBufferPath;

/**
 * Parses a standalone log buffer path (`/status/log/...`, with optional
 * `?source=...`) back into its `LogLinkSpec`, or null when invalid.
 */
export function logSpecOfBufferPath(path: string): LogLinkSpec | null {
  const noHash = path.split("#")[0] ?? path;
  const qIndex = noHash.indexOf("?");
  const pathname = qIndex === -1 ? noHash : noHash.slice(0, qIndex);
  const rawQuery = qIndex === -1 ? undefined : noHash.slice(qIndex + 1);
  if (!pathname.startsWith("/status/log/")) return null;
  const rest = pathname.slice("/status/log/".length);
  if (!rest) return null;
  const rawSegments = rest.split("/");
  const encoded: string[] = [];
  for (const segment of rawSegments) {
    if (!segment) return null;
    try {
      encoded.push(encodeURIComponent(decodeURIComponent(segment)));
    } catch {
      return null;
    }
  }
  const query = rawQuery !== undefined ? `?${rawQuery}` : "";
  return logOfLink(`ama:log:${encoded.join(":")}${query}`);
}

/** A readable short label for a `LogLinkSpec`, used in menus, titles, and link pickers. */
export function logTargetLabel(spec: LogLinkSpec): string {
  switch (spec.kind) {
    case "runner": {
      const src =
        spec.source === "unit"
          ? " · unit journal"
          : spec.source === "merged"
            ? " · merged"
            : "";
      return `${spec.machine}:${spec.id}${src}`;
    }
    case "server": {
      const src =
        spec.source === "journal"
          ? " · OS service log"
          : spec.source === "ring"
            ? " · server ring"
            : "";
      return `${spec.machine} server${src}`;
    }
    case "routines":
      return `${spec.machine} routines' timer`;
    case "watch":
      return `${spec.machine} SSH watch`;
    case "live":
      return `${spec.machine} live history`;
    case "app":
      return `Ama app ${spec.id}`;
    case "page":
      return `Browser page ${spec.id}`;
    case "subsystem":
      return `${spec.name} subsystem`;
  }
}

/**
 * The block that a conversation's hash #block=<block part> names: the
 * page's key of its entry (keyOf in blocks.ts), and whether `entry`, the
 * page's entry of that key, is the same line. Null for another hash.
 *
 * A match of the search page (search.ts) adds its query after the block
 * part, as #block=<block part>&q=…&regex=1, with the parameters of
 * src/view/search.ts. `match` is the query's regex then, which the page
 * puts the text cursor on, and else null.
 */
export function blockOfHash(hash: string): {
  key: string;
  same: (entry: Held) => boolean;
  match: RegExp | null;
} | null {
  const [, at, n, mark, query] =
    hash.match(/^#block=(\d+)\.(\d+)\.([0-9a-z]{1,9})(?:&(.*))?$/) ?? [];
  if (at === undefined) return null;
  const parsed =
    query === undefined ? null : parseSearchQuery(new URLSearchParams(query));
  return {
    key: `${at} ${n}`,
    same: (entry) => stamp(entry) === mark,
    match: parsed?.ok ? buildSearchRegex(parsed.query) : null,
  };
}

/**
 * The address that the link's <a> names, for a click with a modifier key,
 * which opens a tab: the agent's conversation on its machine, or on the
 * dashboard's own machine, "local", when the link names none.
 */
export function agentHref(name: string): string {
  const { machine, id, hash } = agentParts(name);
  return `/agents/${encodeURIComponent(machine)}/${encodeURIComponent(id)}${hash}`;
}

/** A worker citation can open a hidden agent. The frame resolves it again on click. */
export function workerSource({ worker, block }: TeamSource) {
  return {
    name: `${worker}#${block}`,
    href: `${agentHref(worker)}?worker=1#block=${encodeURIComponent(block)}`,
  };
}

/**
 * Where the dashboard shows the agent now, from the server, with the hash of
 * the block that the name names. Throws with the server's reason.
 */
export async function agentAddress(
  name: string,
  worker = false,
): Promise<string> {
  const { machine, id, hash } = agentParts(name);
  const res = await fetch(
    `/api/agents/${encodeURIComponent(machine)}/${encodeURIComponent(id)}/address`,
  );
  const body = (await res.json().catch(() => ({}))) as {
    address?: string;
    error?: string;
  };
  if (!res.ok || !body.address) throw new Error(body.error ?? `no agent ${id}`);
  const inspect = worker && body.address.startsWith("/agents/");
  return body.address + (inspect ? "?worker=1" : "") + hash;
}
