// The block part of an agent link, and the links themselves, as the pages
// and the server share them: the session search names the blocks of its
// matches the way a quote does (src/page/agent-links.ts, BRIEF.org, "Agent
// links"). A block part is the byte offset of the block's transcript line,
// its place in the line, and the line's stamp, as 81234.0.mif3k2l9. A note
// link, as ama:note:relay-plan-wen8j, names one of Robert's notes
// (BRIEF.org, "Note links").
//
// The page bundle imports this file, so it uses no server, Bun, or DOM APIs.

import {
  type RunnerLogSource,
  type ServerLogSource,
  type StatusSubsystemName,
  SUBSYSTEM_NAMES,
} from "../shared/status.ts";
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
 * apart, or that the reader made without a place of its own in its line (a
 * cache miss's divider, `n` -1): a quote then links the agent alone.
 */
export function blockPart(entry: Linked): string | undefined {
  const mark = stamp(entry);
  return mark === null || entry.n < 0
    ? undefined
    : `${entry.at}.${entry.n}.${mark}`;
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

/**
 * The link to the note `id` with the text `title` that C-c n i inserts
 * (D10): an id: link in org source, and a note link in Markdown. An org
 * link's text cannot hold brackets, so they become braces.
 */
export function noteLinkText(id: string, title: string, org: boolean): string {
  if (!org) return markdownLink(title, noteLink(id));
  const text = title.replaceAll("[", "{").replaceAll("]", "}");
  return `[[id:${id}][${text}]]`;
}

/** The ID of the note that a note link names, or null for another link. */
export function noteOfLink(url: string): string | null {
  const [, id] = url.match(/^ama:note:([^\s#?/]+)$/) ?? [];
  try {
    return id ? decodeURIComponent(id) : null;
  } catch {
    return null;
  }
}

/** The notes page at the note `id`, where a note link (noteLink) leads: the page finds the note's file by its ID. */
export const noteHref = (id: string) =>
  `/notes#heading=id:${encodeURIComponent(id)}`;

/** An agent's ID, as src/runner/paths.ts takes it. */
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** An app or browser page ID, matching streamId in src/server/page-streams.ts. */
const CLIENT_ID = /^[a-z0-9-]{1,36}$/;

const RUNNER_SOURCES = new Set<RunnerLogSource>(["runner", "unit", "merged"]);
const SERVER_SOURCES = new Set<ServerLogSource>(["ring", "journal"]);
const SUBSYSTEMS = new Set<string>(SUBSYSTEM_NAMES);

/** Addressable log target named by an `ama:log:...` link (STATUS.org, "Log links"). */
export type LogLinkSpec =
  | {
      kind: "runner";
      machine: string;
      id: string;
      source?: RunnerLogSource;
    }
  | {
      kind: "server";
      machine: string;
      source?: ServerLogSource;
    }
  /** The routines' timer: the tick's log of the machine (ROUTINES.org, "The tick's log"). */
  | { kind: "routines"; machine: string }
  | { kind: "watch"; machine: string }
  | { kind: "live"; machine: string }
  | { kind: "app"; id: string }
  | { kind: "page"; id: string }
  | { kind: "subsystem"; name: StatusSubsystemName };

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Rejects empty strings, "." / "..", path separators, colons, query/hash chars, and control chars. */
function isSafeSegment(value: string): boolean {
  if (!value || value.length > 128) return false;
  if (value === "." || value === "..") return false;
  if (value !== value.trim()) return false;
  if (hasControlChar(value)) return false;
  return !/[\\/:?#]/.test(value);
}

function decodeSegment(raw: string): string | null {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function logQuery(spec: LogLinkSpec): string {
  if (spec.kind === "runner") {
    return spec.source && spec.source !== "runner"
      ? `?source=${spec.source}`
      : "";
  }
  if (spec.kind === "server") {
    return spec.source ? `?source=${spec.source}` : "";
  }
  return "";
}

function logSubpath(spec: LogLinkSpec): string {
  const enc = encodeURIComponent;
  switch (spec.kind) {
    case "runner":
      return `runner/${enc(spec.machine)}/${enc(spec.id)}`;
    case "server":
      return `server/${enc(spec.machine)}`;
    case "routines":
      return `routines/${enc(spec.machine)}`;
    case "watch":
      return `watch/${enc(spec.machine)}`;
    case "live":
      return `live/${enc(spec.machine)}`;
    case "app":
      return `app/${enc(spec.id)}`;
    case "page":
      return `page/${enc(spec.id)}`;
    case "subsystem":
      return `subsystem/${enc(spec.name)}`;
  }
}

/** The `ama:log:...` URL for a log target (STATUS.org, "Log links"). */
export function logLink(spec: LogLinkSpec): string {
  // encodeURIComponent encodes both "/" and ":", so path and link differ only in separator.
  return `ama:log:${logSubpath(spec).replaceAll("/", ":")}${logQuery(spec)}`;
}

/** The Markdown link `[label](ama:log:...)` for a log target. */
export function logMarkdownLink(label: string, spec: LogLinkSpec): string {
  return markdownLink(label, logLink(spec));
}

/** The HTTP API path `/api/status/logs/...` for a log target. */
export function logApiPath(spec: LogLinkSpec): string {
  return `/api/status/logs/${logSubpath(spec)}${logQuery(spec)}`;
}

/** The standalone dashboard buffer path `/status/log/...` for a log target. */
export function logBufferPath(spec: LogLinkSpec): string {
  return `/status/log/${logSubpath(spec)}${logQuery(spec)}`;
}

/** Parses an `ama:log:...` link into its `LogLinkSpec`, or returns null if invalid. */
export function logOfLink(url: string): LogLinkSpec | null {
  if (!url.startsWith("ama:log:")) return null;
  if (/[\s#]/.test(url) || hasControlChar(url)) return null;
  const body = url.slice("ama:log:".length);
  const qIndex = body.indexOf("?");
  let rawPath = body;
  let sourceParam: string | undefined;
  if (qIndex !== -1) {
    rawPath = body.slice(0, qIndex);
    const rawQuery = body.slice(qIndex + 1);
    if (!rawQuery || rawQuery.includes("?")) return null;
    const pairs = rawQuery.split("&");
    if (pairs.length !== 1) return null;
    const eq = pairs[0]?.indexOf("=") ?? -1;
    if (eq <= 0) return null;
    const key = pairs[0]?.slice(0, eq);
    const val = pairs[0]?.slice(eq + 1);
    if (key !== "source" || !val) return null;
    const decoded = decodeSegment(val);
    if (!decoded) return null;
    sourceParam = decoded;
  }

  const parts = rawPath.split(":");
  const kind = parts[0];
  if (kind === "runner") {
    if (parts.length !== 3) return null;
    const machine = decodeSegment(parts[1] ?? "");
    const id = decodeSegment(parts[2] ?? "");
    if (!machine || !isSafeSegment(machine) || !id || !ID.test(id)) return null;
    if (sourceParam !== undefined) {
      if (!RUNNER_SOURCES.has(sourceParam as RunnerLogSource)) return null;
      return {
        kind: "runner",
        machine,
        id,
        source: sourceParam as RunnerLogSource,
      };
    }
    return { kind: "runner", machine, id };
  }

  if (parts.length !== 2) return null;
  const target = decodeSegment(parts[1] ?? "");
  if (!target) return null;

  if (kind === "server") {
    if (!isSafeSegment(target)) return null;
    if (sourceParam !== undefined) {
      if (!SERVER_SOURCES.has(sourceParam as ServerLogSource)) return null;
      return {
        kind: "server",
        machine: target,
        source: sourceParam as ServerLogSource,
      };
    }
    return { kind: "server", machine: target };
  }

  if (sourceParam !== undefined) return null;

  if (kind === "routines" || kind === "watch" || kind === "live") {
    return isSafeSegment(target) ? { kind, machine: target } : null;
  }
  if (kind === "app" || kind === "page") {
    return CLIENT_ID.test(target) ? { kind, id: target } : null;
  }
  if (kind === "subsystem") {
    return SUBSYSTEMS.has(target)
      ? { kind, name: target as StatusSubsystemName }
      : null;
  }
  return null;
}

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
  // A note or log link names no agent, so no machine may be called "note" or "log".
  if (url.startsWith("ama:note:") || url.startsWith("ama:log:")) return null;
  const [, name, block] = url.match(/^ama:([^#]+)(?:#(.*))?$/) ?? [];
  if (!name || (block !== undefined && !BLOCK.test(block))) return null;
  const split = splitName(name);
  const id = split?.[1] ?? name;
  if (!ID.test(id)) return null;
  const full = !split && machine ? `${machine}:${id}` : name;
  return block === undefined ? full : `${full}#${block}`;
}

/**
 * The parts of a name that agentName gives: the agent's machine, or the
 * dashboard's own, "local", when the name has none, its ID, and the hash of
 * its conversation page, #block=<block> or "".
 */
export function agentParts(name: string): {
  machine: string;
  id: string;
  hash: string;
} {
  const [agent = name, block] = name.split("#");
  const [machine, id] = splitName(agent) ?? ["local", agent];
  return { machine, id, hash: block ? `#block=${block}` : "" };
}
